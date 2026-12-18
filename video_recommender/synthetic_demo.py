"""Train a tiny synthetic two-tower/MMoE pipeline and print surface examples.

Run: python -m video_recommender.synthetic_demo
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import random

import numpy as np
import torch

from .features import RequestContext, UserFeatures, VideoFeatures, ranking_feature_vector
from .models import MMoERanker, TwoTower, multitask_loss, retrieval_loss
from .rerank import rerank
from .retrieval import Candidate, FaissVideoIndex, encode_catalog, encode_user, generate_candidates


def main() -> None:
    random.seed(7)
    np.random.seed(7)
    torch.manual_seed(7)
    device = "cuda" if torch.cuda.is_available() else "cpu"
    user_count, video_count, creator_count, category_count, token_count = 64, 600, 60, 12, 128
    now = datetime.now(timezone.utc)
    catalog = [
        VideoFeatures(
            video_id=i + 1,
            creator_id=(i % creator_count) + 1,
            category_id=(i % category_count) + 1,
            duration_seconds=float(random.randint(30, 1800)),
            uploaded_at=now - timedelta(hours=random.randint(1, 24 * 120)),
            quality_score=random.uniform(0.25, 1.0),
            swipe_velocity=random.random(),
            loop_rate=random.random(),
            current_video_similarity=random.random(),
            co_watch_affinity=random.random(),
        )
        for i in range(video_count)
    ]
    by_id = {video.video_id: video for video in catalog}
    tower = TwoTower(user_count, video_count, creator_count, category_count, token_count).to(device)
    optimizer = torch.optim.AdamW(tower.parameters(), lr=2e-3)

    # Synthetic clicked pairs plus in-batch negatives. Production training should
    # use impression logs with position-bias correction and delayed-label windows.
    for _ in range(12):
        user_ids = torch.randint(1, user_count + 1, (64,), device=device)
        positive_video_ids = torch.randint(1, video_count + 1, (64,), device=device)
        users = {
            "user_ids": user_ids,
            "history_video_ids": torch.randint(1, video_count + 1, (64, 8), device=device),
            "search_token_ids": torch.randint(1, token_count + 1, (64, 5), device=device),
        }
        vids = {
            "video_ids": positive_video_ids,
            "creator_ids": (positive_video_ids % creator_count) + 1,
            "category_ids": (positive_video_ids % category_count) + 1,
            "duration_seconds": torch.rand(64, device=device) * 1800,
            "age_hours": torch.rand(64, device=device) * 24 * 90,
        }
        optimizer.zero_grad(set_to_none=True)
        loss = retrieval_loss(tower(users, vids))
        loss.backward()
        optimizer.step()

    user_id = 3
    user = UserFeatures(
        user_id=user_id,
        history_video_ids=(5, 15, 25, 35),
        search_token_ids=(2, 9, 31),
        co_watch_video_ids=((36, 0.9), (46, 0.6)),
        session_depth=4,
    )
    video_vectors = encode_catalog(tower, catalog, device)
    index = FaissVideoIndex(video_vectors, [v.video_id for v in catalog])
    user_vector = encode_user(tower, user, device)
    co_watch = {5: [(6, 0.96), (16, 0.83), (26, 0.72)], 15: [(16, 0.91), (46, 0.7)]}
    candidates = generate_candidates(user, user_vector, index, by_id, co_watch, top_k=500)
    if not candidates:
        raise RuntimeError("Synthetic retrieval returned no candidates")

    context = RequestContext(device_type="mobile", session_depth=user.session_depth, surface="home")
    rank_features = torch.tensor(
        [ranking_feature_vector(user, c.video, context, c.retrieval_score) for c in candidates],
        dtype=torch.float32,
        device=device,
    )
    ranker = MMoERanker(input_dim=rank_features.shape[1]).to(device)
    # One synthetic optimization step demonstrates masked multi-task supervision.
    rank_optimizer = torch.optim.AdamW(ranker.parameters(), lr=1e-3)
    labels = {
        "pctr": torch.rand(len(candidates), device=device),
        "watch_time": torch.rand(len(candidates), device=device) * 600,
        "completion": torch.rand(len(candidates), device=device),
        "like_share": torch.rand(len(candidates), device=device),
        "survey_score": 1 + torch.rand(len(candidates), device=device) * 4,
        "negative_feedback": torch.rand(len(candidates), device=device),
    }
    masks = {"survey_score": torch.rand(len(candidates), device=device) > 0.8}
    rank_optimizer.zero_grad(set_to_none=True)
    predictions = ranker(rank_features)
    rank_loss = multitask_loss(predictions, labels, masks)
    rank_loss.backward()
    rank_optimizer.step()
    pred_by_id = {candidate.video.video_id: {k: float(v[i].detach().cpu()) for k, v in predictions.items()}
                  for i, candidate in enumerate(candidates)}

    for surface in ("home", "up_next", "shorts"):
        ranked = rerank(candidates, pred_by_id, user, surface=surface)
        print(f"\\n{surface}: {len(ranked)} results")
        for row in ranked[:5]:
            print(f"  video={row.video.video_id:>3} creator={row.video.creator_id:>2} "
                  f"score={row.score:.3f} explore={row.explored} {row.explanation}")
    print("\\nbackend:", "FAISS" if index.index is not None else "NumPy exact fallback", "retrieved:", len(candidates))
    print("synthetic losses:", f"retrieval={loss.item():.3f}", f"mmoe={rank_loss.item():.3f}")


if __name__ == "__main__":
    main()
