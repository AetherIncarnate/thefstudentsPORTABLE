"""Offline event joins, delayed labels, and position-propensity correction.

Input is an impression-level CSV with impression_position, click, watch_seconds,
like/share/dismissal and optional logged propensity. Keep train/validation splits
time-based and user-consent/retention aware; never infer negatives for unexposed items.
"""
from __future__ import annotations

import csv
import math
from collections import defaultdict
from pathlib import Path
from typing import Iterable, Mapping


REQUIRED = {"user_id", "video_id", "session_id", "occurred_at", "event_type", "impression_position"}


def position_propensity(position: int, supplied: float | None = None, floor: float = 0.02) -> float:
    """Use logged randomized propensity if present, otherwise a conservative estimate."""
    if supplied is not None and math.isfinite(supplied) and 0 < supplied <= 1:
        return max(floor, supplied)
    # Replace with calibrated examination probabilities from randomized position swaps.
    return max(floor, 1.0 / math.sqrt(max(1, int(position))))


def build_training_rows(events: Iterable[Mapping[str, object]], max_ips: float = 20.0) -> list[dict[str, object]]:
    """Join impression rows with later outcomes by request/impression key.

    Events should carry request_id (or session_id + video_id) and timestamps;
    heartbeat duration is summed, dismissals become explicit negatives.
    """
    buckets: dict[tuple[str, str, str], list[Mapping[str, object]]] = defaultdict(list)
    for event in events:
        key = (str(event.get("request_id") or event.get("session_id", "")),
               str(event.get("user_id", "")), str(event.get("video_id", "")))
        buckets[key].append(event)
    output: list[dict[str, object]] = []
    for key, rows in buckets.items():
        impressions = [r for r in rows if str(r.get("event_type", "")).lower() == "impression"]
        if not impressions:
            continue
        impression = min(impressions, key=lambda r: str(r.get("occurred_at", "")))
        clicks = [r for r in rows if str(r.get("event_type", "")).lower() in {"click", "play"}]
        heartbeats = [r for r in rows if str(r.get("event_type", "")).lower() in {"heartbeat", "watch"}]
        dismissals = [r for r in rows if str(r.get("event_type", "")).lower() in {"dismiss", "not_interested", "skip"}]
        watch_seconds = sum(max(0.0, float(r.get("watch_seconds", 0) or 0)) for r in heartbeats)
        position = max(1, int(impression.get("impression_position", 1) or 1))
        propensity_value = impression.get("propensity")
        try:
            propensity = position_propensity(position, float(propensity_value) if propensity_value is not None else None)
        except (ValueError, TypeError):
            propensity = position_propensity(position)
        output.append({"request_id": key[0], "user_id": key[1], "video_id": key[2],
                       "position": position, "propensity": propensity,
                       "ips_weight": min(max_ips, 1.0 / propensity), "clicked": int(bool(clicks)),
                       "watch_seconds": watch_seconds, "dismissed": int(bool(dismissals)),
                       "position_feature": math.log1p(position),
                       "outcome_observed": bool(clicks or heartbeats or dismissals)})
    return output


def convert_csv(source: str | Path, destination: str | Path) -> int:
    """Convert raw event CSV to impression/outcome training CSV."""
    with open(source, newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        missing = REQUIRED - set(reader.fieldnames or ())
        if missing:
            raise ValueError(f"missing required event columns: {sorted(missing)}")
        rows = build_training_rows(reader)
    with open(destination, "w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]) if rows else
                                ["request_id", "user_id", "video_id", "position", "propensity", "ips_weight", "clicked", "watch_seconds", "dismissed", "position_feature", "outcome_observed"])
        writer.writeheader()
        writer.writerows(rows)
    return len(rows)
