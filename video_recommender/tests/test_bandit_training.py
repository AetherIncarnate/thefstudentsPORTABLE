from __future__ import annotations
import unittest
from video_recommender.bandit import ThompsonSampler
from video_recommender.training_data import build_training_rows, position_propensity

class BanditAndDataTests(unittest.TestCase):
    def test_bandit_updates_posterior_and_caps_exposure(self):
        bandit = ThompsonSampler(seed=7, max_impressions_per_pocket=1)
        before = bandit.posterior("sports", 42)
        bandit.observe("sports", 42, 1)
        after = bandit.posterior("sports", 42)
        self.assertGreater(after.alpha, before.alpha)
        self.assertTrue(bandit.record_impression("sports", 42))
        self.assertFalse(bandit.record_impression("sports", 42))
        self.assertNotIn(42, bandit.rank("music", [41]))

    def test_event_join_and_ips_weight(self):
        events = [
            {"request_id":"r", "user_id":"u", "video_id":"v", "session_id":"s", "occurred_at":"1", "event_type":"impression", "impression_position":"4"},
            {"request_id":"r", "user_id":"u", "video_id":"v", "session_id":"s", "occurred_at":"2", "event_type":"click"},
            {"request_id":"r", "user_id":"u", "video_id":"v", "session_id":"s", "occurred_at":"3", "event_type":"heartbeat", "watch_seconds":"8"},
        ]
        row = build_training_rows(events)[0]
        self.assertEqual(row["clicked"], 1)
        self.assertEqual(row["watch_seconds"], 8)
        self.assertEqual(row["ips_weight"], 2)
        self.assertAlmostEqual(position_propensity(4), .5)

if __name__ == "__main__": unittest.main()
