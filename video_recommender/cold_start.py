"""Adapter for frozen multimodal embeddings and cold-start vector retrieval.

Supply embeddings from external pretrained models (for example, text and image
encoders); this module does not download models or store raw media. Align the
projected output with the Two-Tower video vectors before serving it in the same
FAISS index space.
"""

from __future__ import annotations

import torch
from torch import Tensor, nn
import torch.nn.functional as F


class MultimodalColdStartEncoder(nn.Module):
    """Fuse title/description/transcript and thumbnail feature vectors."""

    def __init__(self, text_dim: int, image_dim: int, output_dim: int = 64,
                 hidden_dim: int = 128) -> None:
        super().__init__()
        self.text_projection = nn.Sequential(nn.Linear(text_dim, hidden_dim), nn.GELU(),
                                             nn.Linear(hidden_dim, output_dim))
        self.image_projection = nn.Sequential(nn.Linear(image_dim, hidden_dim), nn.GELU(),
                                              nn.Linear(hidden_dim, output_dim))
        self.gate = nn.Sequential(nn.Linear(output_dim * 2 + 2, hidden_dim), nn.GELU(),
                                  nn.Linear(hidden_dim, 2))

    def forward(
        self,
        text_embedding: Tensor,
        thumbnail_embedding: Tensor,
        text_present: Tensor | None = None,
        thumbnail_present: Tensor | None = None,
    ) -> Tensor:
        batch = text_embedding.shape[0]
        device = text_embedding.device
        text_present = (torch.ones(batch, device=device, dtype=torch.bool) if text_present is None
                        else text_present.bool())
        thumbnail_present = (torch.ones(batch, device=device, dtype=torch.bool)
                             if thumbnail_present is None else thumbnail_present.bool())
        if torch.any(~(text_present | thumbnail_present)):
            raise ValueError("Each cold-start item needs text or thumbnail features")
        text = self.text_projection(text_embedding)
        image = self.image_projection(thumbnail_embedding)
        mask = torch.stack((text_present, thumbnail_present), dim=1)
        logits = self.gate(torch.cat((text, image, mask.float()), dim=1)).masked_fill(~mask, -1e4)
        weights = torch.softmax(logits, dim=1)
        fused = weights[:, :1] * text + weights[:, 1:] * image
        return F.normalize(fused, p=2, dim=1)


def multimodal_alignment_loss(cold_vectors: Tensor, collaborative_vectors: Tensor) -> Tensor:
    """Align cold-start vectors with the collaborative vector space on warm items."""
    if cold_vectors.shape != collaborative_vectors.shape:
        raise ValueError("cold and collaborative vectors must have matching shapes")
    return (1.0 - F.cosine_similarity(cold_vectors, collaborative_vectors, dim=-1)).mean()
