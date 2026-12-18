"""Top-K candidate generation using Two-Tower vectors and FAISS ANN."""

from __future__ import annotations

from typing import Mapping, Sequence

import numpy as np
import torch
from torch import Tensor

from .features import Candidate, UserFeatures, VideoFeatures
from .models import TwoTower


class FaissVideoIndex:
    """Small mock vector store; prefers HNSW and falls back to exact inner product.

    Vectors are normalized by the tower, so inner product is cosine similarity.
    The fallback keeps the demo runnable when FAISS isn't installed.
    """

    def __init__(self, vectors: np.ndarray, video_ids: Sequence[int], use_hnsw: bool = True) -> None:
        if vectors.ndim != 2 or vectors.shape[0] != len(video_ids):
            raise ValueError("vectors must be [number_of_videos, embedding_dim]")
        self.video_ids = np.asarray(video_ids, dtype=np.int64)
        self.dimension = int(vectors.shape[1])
        self.index = None
        self._vectors = np.asarray(vectors, dtype=np.float32)
        try:
            import faiss  # type: ignore[import-not-found]

            if use_hnsw and len(video_ids) > 32:
                self.index = faiss.IndexHNSWFlat(self.dimension, 32, faiss.METRIC_INNER_PRODUCT)
                self.index.hnsw.efConstruction = 80
                self.index.hnsw.efSearch = 64
            else:
                self.index = faiss.IndexFlatIP(self.dimension)
            self.index.add(self._vectors)
        except ImportError:
            self.index = None

    def search(self, query_vectors: np.ndarray, k: int = 500) -> list[list[tuple[int, float]]]:
        queries = np.asarray(query_vectors, dtype=np.float32)
        if queries.ndim == 1:
            queries = queries[None, :]
        if queries.shape[1] != self.dimension:
            raise ValueError("query embedding dimension doesn't match index")
        k = min(max(0, k), len(self.video_ids))
        if not k:
            return [[] for _ in range(len(queries))]
        if self.index is not None:
            scores, positions = self.index.search(queries, k)
            return [[(int(self.video_ids[j]), float(score)) for j, score in zip(row, vals) if j >= 0]
                    for row, vals in zip(positions, scores)]
        # Exact cosine/IP fallback; production should use an ANN index at catalog scale.
        scores = queries @ self._vectors.T
        positions = np.argpartition(-scores, kth=k - 1, axis=1)[:, :k]
        positions = [row[np.argsort(-scores[i, row])] for i, row in enumerate(positions)]
        return [[(int(self.video_ids[j]), float(scores[i, j])) for j in row]
                for i, row in enumerate(positions)]


def encode_catalog(model: TwoTower, catalog: Sequence[VideoFeatures], device: str = "cpu") -> np.ndarray:
    if not catalog:
        return np.empty((0, model.video_id_embedding.embedding_dim), dtype=np.float32)
    model.eval()
    with torch.no_grad():
        vectors = model.encode_video(
            video_ids=torch.tensor([v.video_id for v in catalog], dtype=torch.long, device=device),
            creator_ids=torch.tensor([v.creator_id for v in catalog], dtype=torch.long, device=device),
            category_ids=torch.tensor([v.category_id for v in catalog], dtype=torch.long, device=device),
            duration_seconds=torch.tensor([v.duration_seconds for v in catalog], dtype=torch.float32, device=device),
            age_hours=torch.tensor([v.age_hours() for v in catalog], dtype=torch.float32, device=device),
        )
    return vectors.cpu().numpy().astype(np.float32)


def encode_user(model: TwoTower, user: UserFeatures, device: str = "cpu") -> np.ndarray:
    # Zero is reserved for padding. Callers should map raw ids to bounded vocab ids.
    session_ids = list(user.session_video_ids[-10:])
    session_actions = list(user.session_action_ids[-10:])
    if len(session_actions) != len(session_ids):
        session_actions = [0] * len(session_ids)
    with torch.no_grad():
        vector = model.encode_user(
            user_ids=torch.tensor([user.user_id], dtype=torch.long, device=device),
            history_video_ids=torch.tensor([list(user.history_video_ids)], dtype=torch.long, device=device),
            search_token_ids=torch.tensor([list(user.search_token_ids)], dtype=torch.long, device=device),
            session_video_ids=torch.tensor([session_ids], dtype=torch.long, device=device),
            session_action_ids=torch.tensor([session_actions], dtype=torch.long, device=device),
        )
    return vector.cpu().numpy().astype(np.float32)


def generate_candidates(
    user: UserFeatures,
    user_vector: np.ndarray,
    index: FaissVideoIndex,
    catalog_by_id: Mapping[int, VideoFeatures],
    co_watch: Mapping[int, Sequence[tuple[int, float]]] | None = None,
    top_k: int = 500,
    exploration_k: int = 50,
    cold_start_index: FaissVideoIndex | None = None,
) -> list[Candidate]:
    """Blend ANN retrieval with co-watch neighbors; filters explicit exclusions."""
    co_watch = co_watch or {}
    retrieved = index.search(user_vector, k=min(top_k, len(index.video_ids)))[0]
    cold_retrieved = (cold_start_index.search(user_vector, k=min(exploration_k, len(cold_start_index.video_ids)))[0]
                      if cold_start_index is not None else [])
    pool: dict[int, tuple[float, set[str]]] = {}

    def add(video_id: int, score: float, source: str) -> None:
        video = catalog_by_id.get(video_id)
        if video is None or not video.is_available:
            return
        if video_id in user.disliked_video_ids or video_id in user.not_interested_video_ids:
            return
        if video.creator_id in user.blocked_creator_ids:
            return
        old_score, sources = pool.get(video_id, (-1e9, set()))
        sources.add(source)
        pool[video_id] = (max(old_score, score), sources)

    for video_id, score in retrieved:
        add(video_id, score, "two_tower_ann")
    for video_id, score in cold_retrieved:
        add(video_id, score, "multimodal_cold_start")
    # Add co-watch neighbors from recent history; decay the signal by rank/affinity.
    seeds = list(user.history_video_ids[:10])
    seeds.extend(video_id for video_id, _ in sorted(user.co_watch_video_ids, key=lambda x: -x[1])[:5])
    for seed_rank, seed_id in enumerate(seeds):
        for neighbor_id, affinity in co_watch.get(seed_id, ())[:100]:
            add(neighbor_id, float(affinity) * (0.8 ** seed_rank), "co_watch")
    # User-side co-watch features can include candidates from online session context.
    for video_id, affinity in user.co_watch_video_ids:
        add(video_id, float(affinity), "session_co_watch")
    # Reserve a bounded slice for fresh cold-start items so ANN popularity bias
    # cannot erase every new upload before the ranking/exploration layer sees it.
    from datetime import datetime, timezone
    now = datetime.now(timezone.utc)
    fresh = sorted(
        (video for video in catalog_by_id.values()
         if video.is_available and video.quality_score >= 0.20 and 0 < video.age_hours(now) <= 72
         and video.video_id not in user.disliked_video_ids
         and video.video_id not in user.not_interested_video_ids
         and video.creator_id not in user.blocked_creator_ids),
        key=lambda video: (video.quality_score, -video.age_hours(now)), reverse=True,
    )[:max(0, exploration_k)]
    for video in fresh:
        add(video.video_id, 0.0, "fresh_upload_exploration")
    ordered = sorted(pool.items(), key=lambda item: -item[1][0])
    fresh_ids = {video.video_id for video in fresh if video.video_id in pool}
    exploration_budget = min(len(fresh_ids), max(0, min(exploration_k, top_k)))
    exploration_rows = [item for item in ordered if item[0] in fresh_ids][:exploration_budget]
    exploration_set = {item[0] for item in exploration_rows}
    regular_rows = [item for item in ordered if item[0] not in exploration_set]
    chosen = regular_rows[:max(0, top_k - len(exploration_rows))] + exploration_rows
    if len(chosen) < top_k:
        chosen_ids = {item[0] for item in chosen}
        chosen.extend(item for item in regular_rows[len(regular_rows[:max(0, top_k - len(exploration_rows))]):]
                      if item[0] not in chosen_ids)
        chosen = chosen[:top_k]
    return [Candidate(catalog_by_id[video_id], score, tuple(sorted(sources)))
            for video_id, (score, sources) in chosen]
