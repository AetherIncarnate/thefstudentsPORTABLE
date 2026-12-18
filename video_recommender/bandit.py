"""Contextual-pocket Thompson sampler for controlled cold-start exposure."""

from __future__ import annotations

from dataclasses import dataclass
import random
from threading import Lock
from typing import Mapping


@dataclass
class BetaPosterior:
    alpha: float = 1.0
    beta: float = 1.0
    impressions: int = 0


class ThompsonSampler:
    """Beta-Bernoulli bandit per (audience pocket, video).

    Keep the audience pocket small/relevant (for example category × locale ×
    device bucket), cap exposure, and update with delayed satisfaction rewards.
    This in-memory implementation is a drop-in interface for a Redis-backed store.
    """

    def __init__(self, seed: int | None = None, prior_alpha: float = 1.0,
                 prior_beta: float = 1.0, max_impressions_per_pocket: int = 500) -> None:
        self._rng = random.Random(seed)
        self._prior = (max(0.1, prior_alpha), max(0.1, prior_beta))
        self._max_impressions = max(1, max_impressions_per_pocket)
        self._states: dict[tuple[str, int], BetaPosterior] = {}
        self._lock = Lock()

    def posterior(self, pocket: str, video_id: int) -> BetaPosterior:
        state = self._states.get((pocket, video_id))
        return BetaPosterior(state.alpha, state.beta, state.impressions) if state else BetaPosterior(*self._prior)

    def sample(self, pocket: str, video_id: int) -> float:
        with self._lock:
            state = self._states.get((pocket, video_id))
            alpha, beta = (state.alpha, state.beta) if state else self._prior
            return self._rng.betavariate(alpha, beta)

    def rank(self, pocket: str, video_ids: list[int]) -> list[tuple[int, float]]:
        return sorted(((video_id, self.sample(pocket, video_id)) for video_id in video_ids),
                      key=lambda item: item[1], reverse=True)

    def record_impression(self, pocket: str, video_id: int) -> bool:
        """Increment exposure count; False once the pocket cap is reached."""
        with self._lock:
            key = (pocket, video_id)
            state = self._states.setdefault(key, BetaPosterior(*self._prior))
            if state.impressions >= self._max_impressions:
                return False
            state.impressions += 1
            return True

    def observe(self, pocket: str, video_id: int, reward: float) -> None:
        """Update posterior with a delayed satisfaction reward in [0, 1]."""
        reward = min(1.0, max(0.0, float(reward)))
        with self._lock:
            state = self._states.setdefault((pocket, video_id), BetaPosterior(*self._prior))
            state.alpha += reward
            state.beta += 1.0 - reward

    def snapshot(self) -> dict[str, dict[int, tuple[float, float, int]]]:
        with self._lock:
            result: dict[str, dict[int, tuple[float, float, int]]] = {}
            for (pocket, video_id), state in self._states.items():
                result.setdefault(pocket, {})[video_id] = (state.alpha, state.beta, state.impressions)
            return result

    def restore(self, data: Mapping[str, Mapping[int, tuple[float, float, int]]]) -> None:
        with self._lock:
            for pocket, videos in data.items():
                for video_id, values in videos.items():
                    alpha, beta, impressions = values
                    self._states[(str(pocket), int(video_id))] = BetaPosterior(
                        max(0.1, float(alpha)), max(0.1, float(beta)), max(0, int(impressions))
                    )
