"""Typed feature contracts and context featurization for the demo pipeline."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
from math import cos, log1p, pi, sin
from typing import Any, Mapping, Sequence


@dataclass(frozen=True)
class UserFeatures:
    user_id: int
    history_video_ids: tuple[int, ...] = ()
    search_token_ids: tuple[int, ...] = ()
    liked_video_ids: tuple[int, ...] = ()
    disliked_video_ids: tuple[int, ...] = ()
    not_interested_video_ids: tuple[int, ...] = ()
    blocked_creator_ids: tuple[int, ...] = ()
    # (video_id, affinity) learned from co-watch/session transitions.
    co_watch_video_ids: tuple[tuple[int, float], ...] = ()
    # Current-session events, oldest-to-newest; action ids: watch=1, skip=2, like=3, dislike=4.
    session_video_ids: tuple[int, ...] = ()
    session_action_ids: tuple[int, ...] = ()
    session_depth: int = 0


@dataclass(frozen=True)
class VideoFeatures:
    video_id: int
    creator_id: int
    category_id: int
    duration_seconds: float
    uploaded_at: datetime
    quality_score: float = 0.5
    is_available: bool = True
    # Short-form behavioral evidence; zero for surfaces where it is unknown.
    swipe_velocity: float = 0.0
    loop_rate: float = 0.0
    current_video_similarity: float = 0.0
    co_watch_affinity: float = 0.0

    def age_hours(self, now: datetime | None = None) -> float:
        now = now or datetime.now(timezone.utc)
        uploaded = self.uploaded_at
        if uploaded.tzinfo is None:
            uploaded = uploaded.replace(tzinfo=timezone.utc)
        return max(0.0, (now - uploaded).total_seconds() / 3600.0)


@dataclass(frozen=True)
class Candidate:
    video: VideoFeatures
    retrieval_score: float
    retrieval_sources: tuple[str, ...] = ()


@dataclass(frozen=True)
class InteractionEvent:
    user_id: int
    video_id: int
    event_type: str
    occurred_at: datetime
    session_id: str
    watch_seconds: float = 0.0
    video_duration_seconds: float = 0.0
    clicked: bool | None = None
    liked: bool | None = None
    shared: bool | None = None
    survey_score: int | None = None
    feedback: str | None = None
    device_type: str = "unknown"

    @property
    def completion_ratio(self) -> float:
        if self.video_duration_seconds <= 0:
            return 0.0
        return min(1.0, max(0.0, self.watch_seconds / self.video_duration_seconds))


@dataclass(frozen=True)
class RequestContext:
    device_type: str = "desktop"
    requested_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    session_depth: int = 0
    surface: str = "home"

    def as_vector(self) -> list[float]:
        """Small, stable context vector. Continuous values are bounded/log-scaled."""
        devices = ("mobile", "tablet", "desktop", "tv", "unknown")
        device_one_hot = [float(self.device_type == name) for name in devices]
        when = self.requested_at
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        hour = when.hour + when.minute / 60.0
        return [
            *device_one_hot,
            sin(2 * pi * hour / 24),
            cos(2 * pi * hour / 24),
            min(1.0, log1p(max(0, self.session_depth)) / log1p(100)),
        ]


def event_to_training_record(event: InteractionEvent) -> dict[str, Any]:
    """Convert raw events to independently observed labels; None means unobserved."""
    bounce = event.event_type == "impression" and event.watch_seconds < 3
    like_share_observed = event.liked is not None and event.shared is not None
    like_share = (1.0 if event.liked is True or event.shared is True else 0.0) if like_share_observed else None
    negative_feedback = event.feedback in {"not_interested", "dont_recommend_channel"} or bounce
    return {
        "user_id": event.user_id,
        "video_id": event.video_id,
        "clicked": event.clicked,
        "watch_seconds": max(0.0, event.watch_seconds),
        "completion_ratio": event.completion_ratio,
        "like_share": like_share,
        "like_share_observed": like_share_observed,
        "survey_score": event.survey_score,
        "negative_feedback": float(negative_feedback),
        "bounce": float(bounce),
        "occurred_at": event.occurred_at,
        "session_id": event.session_id,
        "device_type": event.device_type,
    }


def history_sequence(events: Sequence[InteractionEvent], user_id: int) -> list[int]:
    """Return unique recently watched ids ordered newest first for tower inputs."""
    rows = [e for e in events if e.user_id == user_id and e.watch_seconds > 0]
    rows.sort(key=lambda e: e.occurred_at, reverse=True)
    seen: set[int] = set()
    result: list[int] = []
    for event in rows:
        if event.video_id not in seen:
            result.append(event.video_id)
            seen.add(event.video_id)
    return result


def ranking_feature_vector(user: UserFeatures, video: VideoFeatures, context: RequestContext, retrieval_score: float = 0.0) -> list[float]:
    """Serve-time candidate/context vector; keep ordering in sync with the model."""
    return [
        float(retrieval_score),
        log1p(max(0.0, video.duration_seconds)),
        log1p(video.age_hours(context.requested_at)),
        min(1.0, max(0.0, video.quality_score)),
        min(1.0, max(0.0, video.current_video_similarity)),
        min(1.0, max(0.0, video.co_watch_affinity)),
        min(1.0, max(0.0, video.swipe_velocity)),
        min(1.0, max(0.0, video.loop_rate)),
        *context.as_vector(),
    ]


def infer_co_watch(events: Sequence[InteractionEvent], user_id: int, window_seconds: int = 1800) -> dict[int, float]:
    """Count positively consumed videos appearing near one another in a session."""
    rows = [e for e in events if e.user_id == user_id and e.watch_seconds >= 10]
    rows.sort(key=lambda e: e.occurred_at)
    counts: dict[int, float] = {}
    for i, current in enumerate(rows):
        for following in rows[i + 1 :]:
            if following.session_id != current.session_id:
                continue
            gap = (following.occurred_at - current.occurred_at).total_seconds()
            if gap < 0 or gap > window_seconds:
                if gap > window_seconds:
                    break
                continue
            weight = max(0.0, 1.0 - gap / window_seconds) * min(1.0, following.completion_ratio)
            counts[following.video_id] = counts.get(following.video_id, 0.0) + weight
    maximum = max(counts.values(), default=1.0)
    return {video_id: weight / maximum for video_id, weight in counts.items()}
