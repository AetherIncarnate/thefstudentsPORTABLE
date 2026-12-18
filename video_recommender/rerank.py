"""Surface-aware scalarization, safety/business filters, and MMR-style diversity."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from math import log1p
from typing import Mapping, Sequence

from .bandit import ThompsonSampler
from .features import Candidate, UserFeatures, VideoFeatures


@dataclass(frozen=True)
class ReRankConfig:
    # Satisfaction and expected value are deliberately weighted above raw clicks.
    surface_weights: Mapping[str, Mapping[str, float]] = field(default_factory=lambda: {
        "home": {"pctr": 0.05, "watch_time": 0.27, "completion": 0.10,
                 "like_share": 0.20, "survey_score": 0.30, "negative_feedback": -0.55,
                 "co_watch_affinity": 0.45},
        "up_next": {"pctr": 0.04, "watch_time": 0.28, "completion": 0.12,
                    "like_share": 0.18, "survey_score": 0.27, "negative_feedback": -0.60,
                    "current_video_similarity": 0.17, "co_watch_affinity": 0.16},
        "shorts": {"pctr": 0.03, "watch_time": 0.16, "completion": 0.12,
                   "like_share": 0.16, "survey_score": 0.25, "negative_feedback": -0.60,
                   "swipe_velocity": -0.12, "loop_rate": 0.18},
    })
    max_creator_in_top20: int = 2
    creator_diversity_window: int = 20
    exploration_every: int = 10
    max_exploration_age_hours: float = 72.0
    min_quality_score: float = 0.20
    max_negative_feedback: float = 0.88
    freshness_half_life_hours: float = 96.0
    max_candidates: int = 500
    watch_time_scale_seconds: float = 1800.0
    min_exploration_relevance: float = 0.05


@dataclass(frozen=True)
class RankedVideo:
    video: VideoFeatures
    score: float
    predictions: Mapping[str, float]
    explanation: str
    explored: bool = False
    retrieval_score: float = 0.0
    retrieval_sources: tuple[str, ...] = ()


def _freshness(video: VideoFeatures, config: ReRankConfig, now: datetime) -> float:
    age = video.age_hours(now)
    # Bounded, small prior: freshness is an opportunity boost, never a quality substitute.
    return 0.08 * (0.5 ** (age / max(1.0, config.freshness_half_life_hours)))


def _scalar_score(
    video: VideoFeatures,
    predictions: Mapping[str, float],
    weights: Mapping[str, float],
    config: ReRankConfig,
    now: datetime,
) -> float:
    watch_time = max(0.0, float(predictions.get("watch_time", 0.0)))
    watch_value = min(1.0, log1p(watch_time) / log1p(max(1.0, config.watch_time_scale_seconds)))
    survey_value = min(1.0, max(0.0, (float(predictions.get("survey_score", 1.0)) - 1.0) / 4.0))
    normalized = {
        "pctr": min(1.0, max(0.0, float(predictions.get("pctr", 0.0)))),
        "watch_time": watch_value,
        "completion": min(1.0, max(0.0, float(predictions.get("completion", 0.0)))),
        "like_share": min(1.0, max(0.0, float(predictions.get("like_share", 0.0)))),
        "survey_score": survey_value,
        "negative_feedback": min(1.0, max(0.0, float(predictions.get("negative_feedback", 0.0)))),
    }
    score = sum(float(weights.get(name, 0.0)) * value for name, value in normalized.items())
    score += float(weights.get("current_video_similarity", 0.0)) * video.current_video_similarity
    score += float(weights.get("co_watch_affinity", 0.0)) * video.co_watch_affinity
    score += float(weights.get("swipe_velocity", 0.0)) * video.swipe_velocity
    score += float(weights.get("loop_rate", 0.0)) * video.loop_rate
    score += _freshness(video, config, now)
    # Quality confidence is a gate plus a mild multiplier, not a popularity proxy.
    score *= max(0.0, min(1.0, video.quality_score))
    return score


def rerank(
    candidates: Sequence[Candidate],
    predictions: Mapping[int, Mapping[str, float]],
    user: UserFeatures,
    surface: str = "home",
    config: ReRankConfig | None = None,
    now: datetime | None = None,
    bandit: ThompsonSampler | None = None,
    audience_pocket: str = "global",
) -> list[RankedVideo]:
    """Apply explicit negative suppression, surface weights, diversity and exploration."""
    config = config or ReRankConfig()
    now = now or datetime.now(timezone.utc)
    weights = config.surface_weights.get(surface, config.surface_weights["home"])
    excluded = set(user.disliked_video_ids) | set(user.not_interested_video_ids)
    scored: list[RankedVideo] = []
    for candidate in candidates:
        video = candidate.video
        pred = predictions.get(video.video_id)
        if not pred or not video.is_available:
            continue
        if video.video_id in excluded or video.creator_id in user.blocked_creator_ids:
            continue
        if video.quality_score < config.min_quality_score:
            continue
        if pred.get("negative_feedback", 0.0) >= config.max_negative_feedback:
            continue
        score = _scalar_score(video, pred, weights, config, now)
        scored.append(RankedVideo(video, score, pred, "personalized ranking", False,
                                  float(candidate.retrieval_score), candidate.retrieval_sources))
    scored.sort(key=lambda row: row.score, reverse=True)

    # Fresh, quality-qualified candidates form a small exploration reservoir.
    exploration = [row for row in scored
                   if 0 < row.video.age_hours(now) <= config.max_exploration_age_hours
                   and (row.retrieval_score >= config.min_exploration_relevance
                        or row.video.current_video_similarity >= config.min_exploration_relevance
                        or row.video.co_watch_affinity >= config.min_exploration_relevance)]
    exploration.sort(key=lambda row: (row.video.quality_score, row.score), reverse=True)
    creators: dict[int, int] = {}
    selected: list[RankedVideo] = []
    pending = list(scored)
    explore_cursor = 0
    target = min(config.max_candidates, len(pending))
    while pending and len(selected) < target:
        slot = config.exploration_every > 0 and (len(selected) + 1) % config.exploration_every == 0
        chosen_index = -1
        within_diversity_window = len(selected) < config.creator_diversity_window
        if slot and within_diversity_window:
            available = [row for row in exploration if row in pending
                         and creators.get(row.video.creator_id, 0) < config.max_creator_in_top20]
            if bandit is not None and available:
                for video_id, _sample in bandit.rank(audience_pocket, [row.video.video_id for row in available]):
                    row = next(item for item in available if item.video.video_id == video_id)
                    if bandit.record_impression(audience_pocket, video_id):
                        chosen_index = pending.index(row)
                        break
            else:
                for fresh_row in exploration[explore_cursor:]:
                    explore_cursor += 1
                    if fresh_row in pending and creators.get(fresh_row.video.creator_id, 0) < config.max_creator_in_top20:
                        chosen_index = pending.index(fresh_row)
                        break
        if chosen_index < 0:
            limit = config.creator_diversity_window if within_diversity_window else len(pending)
            for i, row in enumerate(pending[:limit]):
                if not within_diversity_window or creators.get(row.video.creator_id, 0) < config.max_creator_in_top20:
                    chosen_index = i
                    break
        if chosen_index < 0:
            # If the pool lacks enough distinct creators, preserve the top-window
            # cap and return a shorter slate rather than violating it.
            if within_diversity_window:
                break
            chosen_index = 0
        row = pending.pop(chosen_index)
        creator_count = creators.get(row.video.creator_id, 0)
        creators[row.video.creator_id] = creator_count + 1
        selected.append(RankedVideo(row.video, row.score, row.predictions,
                                    "fresh upload exploration" if slot and row in exploration else row.explanation,
                                    explored=slot and row in exploration,
                                    retrieval_score=row.retrieval_score,
                                    retrieval_sources=row.retrieval_sources))
    return selected
