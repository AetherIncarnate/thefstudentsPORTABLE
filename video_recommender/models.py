"""PyTorch Two-Tower retrieval and MMoE multi-task ranking models.

The code intentionally keeps feature tensors explicit; production systems should
replace the small embeddings and synthetic labels with versioned feature-store
schemas and train/serve parity tests.
"""

from __future__ import annotations

from typing import Mapping

import torch
from torch import Tensor, nn
import torch.nn.functional as F


class TwoTower(nn.Module):
    """Learn user/video vectors with a sampled-softmax contrastive objective."""

    def __init__(
        self,
        num_users: int,
        num_videos: int,
        num_creators: int,
        num_categories: int,
        num_search_tokens: int,
        embedding_dim: int = 64,
        hidden_dim: int = 128,
        max_history: int = 50,
        max_search_tokens: int = 20,
    ) -> None:
        super().__init__()
        self.num_videos = num_videos
        self.max_history = max_history
        self.max_search_tokens = max_search_tokens
        self.max_session_events = 10
        self.user_id_embedding = nn.Embedding(num_users + 1, embedding_dim, padding_idx=0)
        self.video_id_embedding = nn.Embedding(num_videos + 1, embedding_dim, padding_idx=0)
        self.creator_embedding = nn.Embedding(num_creators + 1, embedding_dim, padding_idx=0)
        self.category_embedding = nn.Embedding(num_categories + 1, embedding_dim, padding_idx=0)
        self.search_embedding = nn.Embedding(num_search_tokens + 1, embedding_dim, padding_idx=0)
        self.session_action_embedding = nn.Embedding(5, embedding_dim, padding_idx=0)
        self.session_encoder = nn.GRU(embedding_dim, embedding_dim, batch_first=True)
        user_input_dim = embedding_dim * 4 + 3  # user, long-term history, search, session + lengths
        video_input_dim = embedding_dim * 3 + 2  # video, creator, category + duration, age
        self.user_tower = nn.Sequential(
            nn.Linear(user_input_dim, hidden_dim), nn.ReLU(), nn.Linear(hidden_dim, embedding_dim)
        )
        self.video_tower = nn.Sequential(
            nn.Linear(video_input_dim, hidden_dim), nn.ReLU(), nn.Linear(hidden_dim, embedding_dim)
        )

    @staticmethod
    def _masked_mean(embedding: Tensor, ids: Tensor) -> Tensor:
        mask = ids.ne(0).unsqueeze(-1).to(embedding.dtype)
        return (embedding * mask).sum(dim=1) / mask.sum(dim=1).clamp_min(1.0)

    def encode_user(
        self,
        user_ids: Tensor,
        history_video_ids: Tensor,
        search_token_ids: Tensor,
        session_video_ids: Tensor | None = None,
        session_action_ids: Tensor | None = None,
    ) -> Tensor:
        history_video_ids = history_video_ids[:, : self.max_history]
        search_token_ids = search_token_ids[:, : self.max_search_tokens]
        history_emb = self.video_id_embedding(history_video_ids)
        search_emb = self.search_embedding(search_token_ids)
        history_pool = self._masked_mean(history_emb, history_video_ids)
        search_pool = self._masked_mean(search_emb, search_token_ids)
        history_len = history_video_ids.ne(0).sum(dim=1, keepdim=True).float()
        search_len = search_token_ids.ne(0).sum(dim=1, keepdim=True).float()
        if session_video_ids is None:
            session_video_ids = user_ids.new_zeros((user_ids.shape[0], 0))
        session_video_ids = session_video_ids[:, -self.max_session_events:]
        if session_action_ids is None:
            session_action_ids = torch.zeros_like(session_video_ids)
        else:
            session_action_ids = session_action_ids[:, -self.max_session_events:]
        if session_video_ids.shape[1]:
            session_len = session_video_ids.ne(0).sum(dim=1, keepdim=True).float()
            session_input = self.video_id_embedding(session_video_ids) + self.session_action_embedding(session_action_ids)
            session_output, _ = self.session_encoder(session_input)
            last_index = (session_len.squeeze(1).long() - 1).clamp_min(0)
            session_pool = session_output[torch.arange(user_ids.shape[0], device=user_ids.device), last_index]
            session_pool = session_pool * session_len.gt(0).to(session_pool.dtype)
        else:
            session_len = history_len.new_zeros(history_len.shape)
            session_pool = history_pool.new_zeros(history_pool.shape)
        vector = self.user_tower(
            torch.cat((self.user_id_embedding(user_ids), history_pool, search_pool, session_pool,
                       torch.log1p(history_len), torch.log1p(search_len), torch.log1p(session_len)), dim=1)
        )
        return F.normalize(vector, p=2, dim=1)

    def encode_video(
        self,
        video_ids: Tensor,
        creator_ids: Tensor,
        category_ids: Tensor,
        duration_seconds: Tensor,
        age_hours: Tensor,
    ) -> Tensor:
        duration = torch.log1p(duration_seconds.clamp_min(0)).unsqueeze(-1)
        age = torch.log1p(age_hours.clamp_min(0)).unsqueeze(-1)
        vector = self.video_tower(
            torch.cat((self.video_id_embedding(video_ids), self.creator_embedding(creator_ids),
                       self.category_embedding(category_ids), duration, age), dim=1)
        )
        return F.normalize(vector, p=2, dim=1)

    def forward(self, user_batch: Mapping[str, Tensor], video_batch: Mapping[str, Tensor]) -> Tensor:
        users = self.encode_user(**user_batch)
        videos = self.encode_video(**video_batch)
        # In-batch negatives: diagonal entries are observed user/video pairs.
        return users @ videos.T


def retrieval_loss(similarity_logits: Tensor, temperature: float = 0.07) -> Tensor:
    """Symmetric in-batch contrastive loss, with each diagonal as a positive."""
    if similarity_logits.ndim != 2 or similarity_logits.shape[0] != similarity_logits.shape[1]:
        raise ValueError("similarity_logits must be a square [batch, batch] matrix")
    labels = torch.arange(similarity_logits.shape[0], device=similarity_logits.device)
    logits = similarity_logits / max(temperature, 1e-4)
    return (F.cross_entropy(logits, labels) + F.cross_entropy(logits.T, labels)) / 2


class MMoERanker(nn.Module):
    """Shared experts with task-specific gates and six objective heads."""

    TASKS = ("pctr", "watch_time", "completion", "like_share", "survey_score", "negative_feedback")

    def __init__(
        self,
        input_dim: int,
        num_experts: int = 4,
        expert_dim: int = 96,
        tower_dim: int = 48,
    ) -> None:
        super().__init__()
        self.experts = nn.ModuleList(
            nn.Sequential(nn.Linear(input_dim, expert_dim), nn.ReLU(), nn.Linear(expert_dim, expert_dim), nn.ReLU())
            for _ in range(num_experts)
        )
        self.gates = nn.ModuleDict({task: nn.Linear(input_dim, num_experts) for task in self.TASKS})
        self.heads = nn.ModuleDict({
            task: nn.Sequential(nn.Linear(expert_dim, tower_dim), nn.ReLU(), nn.Linear(tower_dim, 1))
            for task in self.TASKS
        })

    def forward(self, features: Tensor) -> dict[str, Tensor]:
        expert_stack = torch.stack([expert(features) for expert in self.experts], dim=1)
        raw: dict[str, Tensor] = {}
        for task in self.TASKS:
            gate = torch.softmax(self.gates[task](features), dim=1).unsqueeze(-1)
            mixture = (expert_stack * gate).sum(dim=1)
            raw[task] = self.heads[task](mixture).squeeze(-1)
        return {
            "pctr": torch.sigmoid(raw["pctr"]),
            "watch_time": F.softplus(raw["watch_time"]),
            "completion": torch.sigmoid(raw["completion"]),
            "like_share": torch.sigmoid(raw["like_share"]),
            "survey_score": 1.0 + 4.0 * torch.sigmoid(raw["survey_score"]),
            "negative_feedback": torch.sigmoid(raw["negative_feedback"]),
        }


def multitask_loss(
    predictions: Mapping[str, Tensor],
    labels: Mapping[str, Tensor],
    masks: Mapping[str, Tensor] | None = None,
    task_weights: Mapping[str, float] | None = None,
) -> Tensor:
    """Masked objective losses allow surveys/likes to be missing, not negative."""
    masks = masks or {}
    weights = task_weights or {}
    losses: list[Tensor] = []
    for task, prediction in predictions.items():
        if task not in labels:
            continue
        target = labels[task].to(prediction.dtype)
        if task == "watch_time":
            per_example = F.smooth_l1_loss(torch.log1p(prediction), torch.log1p(target.clamp_min(0)), reduction="none")
        elif task == "survey_score":
            per_example = F.smooth_l1_loss(prediction, target, reduction="none")
        else:
            per_example = F.binary_cross_entropy(prediction.clamp(1e-6, 1 - 1e-6), target, reduction="none")
        mask = masks.get(task)
        if mask is not None:
            mask = mask.to(per_example.dtype)
            per_example = per_example * mask
            loss = per_example.sum() / mask.sum().clamp_min(1.0)
        else:
            loss = per_example.mean()
        losses.append(loss * float(weights.get(task, 1.0)))
    if not losses:
        raise ValueError("No labels matched model outputs")
    return torch.stack(losses).sum()
