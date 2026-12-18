"""Runnable local FastAPI recommender reference service (synthetic catalog only)."""
from __future__ import annotations

import os
import time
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

class RecommendRequest(BaseModel):
    user_id: int = Field(default=1, ge=0)
    count: int = Field(default=10, ge=1, le=50)
    surface: Literal["home", "up_next", "shorts"] = "home"
    device_type: str = "desktop"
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

@app.post("/recommend", response_model=RecommendResponse)
def recommend(request: RecommendRequest) -> RecommendResponse:
    started = time.perf_counter()
    if request.user_id >= 1000:
        raise HTTPException(status_code=422, detail="demo user_id must be below 1000")
    # Real deployment replaces this dictionary with a Redis MGET of recent session state.
    cached = MOCK_REDIS.get(request.user_id, {})
    events = request.session_events[-10:]
    if not events and cached.get("video_ids"):
        events = [SessionEvent(video_id=v, action="watch") for v in cached["video_ids"][-10:]]
    MOCK_REDIS[request.user_id] = {"video_ids": [e.video_id for e in events]}
    action_ids = [{"watch": 1, "skip": 2, "like": 3, "dislike": 4}[e.action] for e in events]
    user = UserFeatures(user_id=request.user_id + 1,
                        history_video_ids=tuple(e.video_id for e in events if e.action in {"watch", "like"}),
                        liked_video_ids=tuple(request.liked_video_ids),
                        disliked_video_ids=tuple(request.disliked_video_ids),
                        not_interested_video_ids=tuple(request.not_interested_video_ids),
                        blocked_creator_ids=tuple(request.blocked_creator_ids),
                        session_video_ids=tuple(e.video_id for e in events),
                        session_action_ids=tuple(action_ids), session_depth=len(events))
    user_vector = encode_user(TOWER, user)
    candidates = generate_candidates(user, user_vector, INDEX, CATALOG_BY_ID,
                                     top_k=100, exploration_k=20)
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
