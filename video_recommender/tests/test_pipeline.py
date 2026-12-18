from __future__ import annotations

from datetime import datetime, timedelta, timezone
import unittest

try:
    import numpy as np
    import torch
    from video_recommender.features import UserFeatures, VideoFeatures
    from video_recommender.models import MMoERanker, TwoTower, multitask_loss, retrieval_loss
    from video_recommender.rerank import ReRankConfig, rerank
    from video_recommender.retrieval import Candidate, FaissVideoIndex, generate_candidates
except ImportError:  # Keep the app repo's base environment lightweight.
    np = torch = None


@unittest.skipIf(torch is None, "Install video_recommender/requirements.txt to run model tests")
class PipelineTests(unittest.TestCase):
    def test_tower_shapes_and_objective_bounds(self) -> None:
        model = TwoTower(4, 20, 5, 3, 10, embedding_dim=8, hidden_dim=16)
        users = {
            "user_ids": torch.tensor([1, 2]),
            "history_video_ids": torch.tensor([[2, 3, 0], [4, 0, 0]]),
            "search_token_ids": torch.tensor([[1, 0], [2, 3]]),
        }
        videos = {
            "video_ids": torch.tensor([5, 6]), "creator_ids": torch.tensor([1, 2]),
            "category_ids": torch.tensor([1, 2]), "duration_seconds": torch.tensor([60.0, 90.0]),
            "age_hours": torch.tensor([2.0, 4.0]),
        }
        logits = model(users, videos)
        self.assertEqual(tuple(logits.shape), (2, 2))
        self.assertTrue(torch.isfinite(retrieval_loss(logits)).item())
        ranker = MMoERanker(input_dim=16, num_experts=3, expert_dim=12, tower_dim=8)
        pred = ranker(torch.rand(4, 16))
        self.assertEqual(set(pred), set(MMoERanker.TASKS))
        self.assertTrue(torch.all((pred["survey_score"] >= 1) & (pred["survey_score"] <= 5)).item())
        loss = multitask_loss(pred, {
            "pctr": torch.rand(4), "watch_time": torch.rand(4) * 100,
            "completion": torch.rand(4), "like_share": torch.rand(4),
            "survey_score": torch.ones(4) * 4, "negative_feedback": torch.rand(4),
        }, {"survey_score": torch.tensor([True, False, True, False])})
        self.assertTrue(torch.isfinite(loss).item())

    def test_ann_candidate_generation_and_exclusions(self) -> None:
        vectors = np.array([[1.0, 0.0], [0.0, 1.0], [-1.0, 0.0]], dtype=np.float32)
        index = FaissVideoIndex(vectors, [1, 2, 3], use_hnsw=False)
        self.assertEqual(index.search(np.array([1.0, 0.0]), 2)[0][0][0], 1)
        now = datetime.now(timezone.utc)
        catalog = {i: VideoFeatures(i, i, 1, 100, now - timedelta(hours=5)) for i in (1, 2, 3)}
        user = UserFeatures(1, disliked_video_ids=(1,), not_interested_video_ids=(3,))
        candidates = generate_candidates(user, np.array([1.0, 0.0]), index, catalog, {2: [(3, 1.0)]})
        self.assertEqual([candidate.video.video_id for candidate in candidates], [2])

    def test_reranking_suppresses_feedback_and_limits_creators(self) -> None:
        now = datetime.now(timezone.utc)
        catalog = [VideoFeatures(i, 1 if i < 5 else i, 1, 120,
                                 now - timedelta(hours=2), quality_score=0.9) for i in range(1, 8)]
        candidates = [Candidate(video, 0.5) for video in catalog]
        predictions = {video.video_id: {
            "pctr": 0.2, "watch_time": 100, "completion": 0.7,
            "like_share": 0.4, "survey_score": 4, "negative_feedback": 0.1,
        } for video in catalog}
        predictions[1]["negative_feedback"] = 0.99
        user = UserFeatures(1, not_interested_video_ids=(2,), blocked_creator_ids=(7,))
        ranked = rerank(candidates, predictions, user, config=ReRankConfig(exploration_every=0), now=now)
        ids = [row.video.video_id for row in ranked]
        self.assertNotIn(1, ids)
        self.assertNotIn(2, ids)
        self.assertNotIn(7, ids)
        self.assertLessEqual(sum(row.video.creator_id == 1 for row in ranked[:20]), 2)
        self.assertTrue(all(row.score > 0 for row in ranked))


if __name__ == "__main__":
    unittest.main()
