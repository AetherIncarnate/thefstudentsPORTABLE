"""End-to-end feedback loop test: events -> session -> contextual slate."""
try:
    from fastapi.testclient import TestClient
    from video_recommender import serve
except ImportError as exc:
    import unittest
    raise unittest.SkipTest(f"Install video_recommender/requirements.txt for API integration tests: {exc}")


def test_three_watches_shift_recommendations_toward_topic_pocket():
    user_id = 997
    serve.MOCK_REDIS.pop(user_id, None)
    serve.MOCK_EVENTS.clear()
    client = TestClient(serve.app)
    baseline = client.post("/recommend", json={"user_id": user_id, "surface": "home", "count": 12})
    assert baseline.status_code == 200
    baseline_ids = [item["video_id"] for item in baseline.json()["recommendations"]]
    assert baseline_ids

    # Catalog IDs 6/12/18 share the same generated topic category (category 1).
    events = [{"event_type": "heartbeat", "video_id": video_id,
               "slot_position": position, "watch_seconds": 9, "surface": "home"}
              for position, video_id in enumerate((6, 12, 18))]
    accepted = client.post("/events", json={"user_id": user_id, "events": events})
    assert accepted.status_code == 200
    assert accepted.json()["session_events"] == 3

    followed = client.post("/recommend", json={"user_id": user_id, "surface": "home", "count": 12})
    assert followed.status_code == 200
    ids = [item["video_id"] for item in followed.json()["recommendations"]]
    assert ids
    # Verify a real shift into the three-watch category pocket.
    category = lambda video_id: serve.CATALOG_BY_ID[video_id].category_id
    baseline_share = sum(category(i) == 1 for i in baseline_ids) / len(baseline_ids)
    followed_share = sum(category(i) == 1 for i in ids) / len(ids)
    assert followed_share > baseline_share
    assert [row["video_id"] for row in serve.MOCK_EVENTS[-3:]] == [6, 12, 18]
