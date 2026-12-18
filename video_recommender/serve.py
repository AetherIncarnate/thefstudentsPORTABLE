"""Runnable local FastAPI recommender reference service (synthetic catalog only)."""
from __future__ import annotations

import os
import time
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from typing import Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field
import numpy as np
import torch

from .bandit import ThompsonSampler
from .features import RequestContext, UserFeatures, VideoFeatures, ranking_feature_vector
from .models import MMoERanker, TwoTower
from .rerank import rerank
from .retrieval import FaissVideoIndex, encode_catalog, encode_user, generate_candidates

LATENCY_BUDGET_MS = float(os.getenv("RECOMMEND_LATENCY_BUDGET_MS", "200"))
app = FastAPI(title="Video recommender reference API", version="0.2.0")

class SessionEvent(BaseModel):
    video_id: int = Field(gt=0)
    action: Literal["watch", "skip", "like", "dislike"] = "watch"

class EventItem(BaseModel):
    event_type: Literal["impression", "click", "heartbeat", "pause", "seek", "complete", "not_interested", "dont_recommend_channel"]
    video_id: int = Field(gt=0)
    occurred_at: float | None = None
    slot_position: int | None = Field(default=None, ge=0)
    watch_seconds: float = Field(default=0, ge=0)
    creator_id: int | None = None
    surface: str = "home"

class EventBatch(BaseModel):
    user_id: int = Field(ge=0, lt=1000)
    events: list[EventItem] = Field(min_length=1, max_length=100)

class RecommendRequest(BaseModel):
    user_id: int = Field(default=1, ge=0)
    count: int = Field(default=10, ge=1, le=50)
    surface: Literal["home", "up_next", "shorts"] = "home"
    device_type: str = "desktop"
    current_video_id: int | None = Field(default=None, gt=0)
    session_events: list[SessionEvent] = Field(default_factory=list, max_length=10)
    liked_video_ids: list[int] = Field(default_factory=list)
    disliked_video_ids: list[int] = Field(default_factory=list)
    not_interested_video_ids: list[int] = Field(default_factory=list)
    blocked_creator_ids: list[int] = Field(default_factory=list)

class Recommendation(BaseModel):
    video_id: int
    creator_id: int
    score: float
    explored: bool
    explanation: str

class RecommendResponse(BaseModel):
    recommendations: list[Recommendation]
    latency_ms: float
    budget_ms: float
    budget_exceeded: bool

# Mock Redis state is explicitly bounded to a single-process local demo.
MOCK_REDIS: dict[int, dict[str, list[int]]] = {}
MOCK_EVENTS: list[dict[str, object]] = []
NOW = datetime.now(timezone.utc)
CATALOG = [VideoFeatures(i, (i % 9) + 1, (i % 6) + 1, 90 + i * 7,
                         NOW - timedelta(hours=(i * 13) % 160), quality_score=0.35 + (i % 6) * 0.1)
           for i in range(1, 121)]
CATALOG_BY_ID = {v.video_id: v for v in CATALOG}
TOWER = TwoTower(1000, 500, 30, 20, 100, embedding_dim=32, hidden_dim=64)
RANKER = MMoERanker(input_dim=5 + 3 + 8, num_experts=3, expert_dim=32, tower_dim=16)
TOWER.eval(); RANKER.eval()
INDEX = FaissVideoIndex(encode_catalog(TOWER, CATALOG), [v.video_id for v in CATALOG])
BANDIT = ThompsonSampler(seed=17)
AUDIENCE_SALT = os.getenv("AUDIENCE_POCKET_SALT", "local-demo")

@app.get("/health")
def health() -> dict[str, str]:
    return {"status": "ok", "mode": "synthetic-reference"}

@app.post("/events")
def ingest_events(batch: EventBatch) -> dict[str, int]:
    """Accept batched first-party telemetry and update the bounded mock session store."""
    state = MOCK_REDIS.setdefault(batch.user_id, {"video_ids": [], "actions": [], "blocked_creator_ids": [], "not_interested_video_ids": []})
    for event in batch.events:
        row = event.model_dump() if hasattr(event, "model_dump") else event.dict()
        row["user_id"] = batch.user_id
        MOCK_EVENTS.append(row)
        if event.event_type in {"click", "heartbeat", "complete"}:
            action = "like" if event.event_type == "complete" else "watch"
            if event.video_id in CATALOG_BY_ID:
                state["video_ids"].append(event.video_id)
                state["actions"].append(action)
        elif event.event_type == "not_interested":
            if event.video_id not in state["not_interested_video_ids"]:
                state["not_interested_video_ids"].append(event.video_id)
        elif event.event_type == "dont_recommend_channel" and event.creator_id:
            if event.creator_id not in state["blocked_creator_ids"]:
                state["blocked_creator_ids"].append(event.creator_id)
        # Keep only the most recent 10 sequence elements and bounded feedback lists.
    state["video_ids"] = state["video_ids"][-10:]
    state["actions"] = state["actions"][-10:]
    state["not_interested_video_ids"] = state["not_interested_video_ids"][-500:]
    state["blocked_creator_ids"] = state["blocked_creator_ids"][-200:]
    return {"accepted": len(batch.events), "session_events": len(state["video_ids"])}

@app.post("/recommend", response_model=RecommendResponse)
def recommend(request: RecommendRequest) -> RecommendResponse:
    started = time.perf_counter()
    if request.user_id >= 1000:
        raise HTTPException(status_code=422, detail="demo user_id must be below 1000")
    # Real deployment replaces this dictionary with a Redis MGET of recent session state.
    cached = MOCK_REDIS.get(request.user_id, {})
    events = request.session_events[-10:]
    if not events and cached.get("video_ids"):
        actions = cached.get("actions", [])
        events = [SessionEvent(video_id=v, action=actions[i] if i < len(actions) else "watch")
                  for i, v in enumerate(cached["video_ids"][-10:])]
    if request.current_video_id in CATALOG_BY_ID and (not events or events[-1].video_id != request.current_video_id):
        events = (events + [SessionEvent(video_id=request.current_video_id, action="watch")])[-10:]
    MOCK_REDIS[request.user_id] = {"video_ids": [e.video_id for e in events],
                                   "actions": [e.action for e in events],
                                   "not_interested_video_ids": cached.get("not_interested_video_ids", []),
                                   "blocked_creator_ids": cached.get("blocked_creator_ids", [])}
    action_ids = [{"watch": 1, "skip": 2, "like": 3, "dislike": 4}[e.action] for e in events]
    user = UserFeatures(user_id=request.user_id + 1,
                        history_video_ids=tuple(e.video_id for e in events if e.action in {"watch", "like"}),
                        liked_video_ids=tuple(request.liked_video_ids),
                        disliked_video_ids=tuple(request.disliked_video_ids),
                        not_interested_video_ids=tuple(set(request.not_interested_video_ids) | set(cached.get("not_interested_video_ids", []))),
                        blocked_creator_ids=tuple(set(request.blocked_creator_ids) | set(cached.get("blocked_creator_ids", []))),
                        session_video_ids=tuple(e.video_id for e in events),
                        session_action_ids=tuple(action_ids), session_depth=len(events))
    user_vector = encode_user(TOWER, user)
    candidates = generate_candidates(user, user_vector, INDEX, CATALOG_BY_ID,
                                     top_k=100, exploration_k=20)
    session_categories = [CATALOG_BY_ID[v].category_id for v in user.session_video_ids if v in CATALOG_BY_ID]
    if session_categories:
        # Explicit context affinity feature makes the session signal testable and
        # useful even before this synthetic demo has learned collaborative weights.
        from collections import Counter
        counts = Counter(session_categories)
        total = max(1, len(session_categories))
        candidates = [replace(c, video=replace(c.video, co_watch_affinity=counts[c.video.category_id] / total,
                                                current_video_similarity=counts[c.video.category_id] / total))
                      for c in candidates]
    context = RequestContext(device_type=request.device_type, session_depth=len(events), surface=request.surface)
    if candidates:
        batch = torch.tensor([ranking_feature_vector(user, c.video, context, c.retrieval_score)
                              for c in candidates], dtype=torch.float32)
        # MMoE inference is one batched forward pass, not one model call per item.
        with torch.inference_mode():
            outputs = RANKER(batch)
        predictions = {candidate.video.video_id: {key: float(value[i].item()) for key, value in outputs.items()}
                       for i, candidate in enumerate(candidates)}
    else:
        predictions = {}
    pocket = f"{AUDIENCE_SALT}:{request.surface}:{request.device_type}"
    ranked = rerank(candidates, predictions, user, surface=request.surface,
                    bandit=BANDIT, audience_pocket=pocket)[:request.count]
    elapsed = (time.perf_counter() - started) * 1000
    # Explicitly report overruns; never silently claim a hard real-time guarantee.
    return RecommendResponse(recommendations=[Recommendation(video_id=row.video.video_id,
        creator_id=row.video.creator_id, score=row.score, explored=row.explored,
        explanation=row.explanation) for row in ranked], latency_ms=round(elapsed, 3),
        budget_ms=LATENCY_BUDGET_MS, budget_exceeded=elapsed > LATENCY_BUDGET_MS)
