"""Dependency-free safety/reranking contract tests."""

from datetime import datetime, timedelta, timezone
import unittest

from video_recommender.features import Candidate, UserFeatures, VideoFeatures
from video_recommender.rerank import ReRankConfig, rerank


class ReRankTests(unittest.TestCase):
    def test_feedback_quality_and_creator_cap(self) -> None:
        now = datetime.now(timezone.utc)
        videos = [VideoFeatures(i, 1 if i <= 4 else i, 1, 100,
                                now - timedelta(hours=2), quality_score=0.8)
                  for i in range(1, 8)]
        candidates = [Candidate(video, 0.5) for video in videos]
        predictions = {video.video_id: {
            "pctr": 0.2, "watch_time": 100.0, "completion": 0.7,
            "like_share": 0.3, "survey_score": 4.0, "negative_feedback": 0.1,
        } for video in videos}
        predictions[1]["negative_feedback"] = 0.99
        predictions[5]["survey_score"] = 5.0
        user = UserFeatures(9, disliked_video_ids=(2,), blocked_creator_ids=(7,))
        ranked = rerank(candidates, predictions, user, config=ReRankConfig(exploration_every=0), now=now)
        ids = [row.video.video_id for row in ranked]
        self.assertNotIn(1, ids)
        self.assertNotIn(2, ids)
        self.assertNotIn(7, ids)
        self.assertLessEqual(sum(row.video.creator_id == 1 for row in ranked[:20]), 2)
        self.assertEqual(ids[0], 5)

    def test_low_quality_suppression_and_surface_specific_inputs(self) -> None:
        now = datetime.now(timezone.utc)
        high = VideoFeatures(1, 1, 1, 60, now - timedelta(hours=1), quality_score=0.8,
                             loop_rate=0.9, swipe_velocity=0.1)
        low = VideoFeatures(2, 2, 1, 60, now - timedelta(hours=1), quality_score=0.1)
        preds = {i: {"pctr": .2, "watch_time": 90, "completion": .7,
                     "like_share": .3, "survey_score": 4, "negative_feedback": .1}
                 for i in (1, 2)}
        shorts = rerank([Candidate(high, .5), Candidate(low, .8)], preds, UserFeatures(3), "shorts", now=now)
        up_next = rerank([Candidate(high, .5)], preds, UserFeatures(3), "up_next", now=now)
        self.assertEqual([r.video.video_id for r in shorts], [1])
        self.assertTrue(shorts[0].score > 0)
        self.assertEqual(len(up_next), 1)


if __name__ == "__main__":
    unittest.main()
