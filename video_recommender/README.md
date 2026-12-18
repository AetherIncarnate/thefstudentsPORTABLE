# Video Recommendation Engine Starter

An educational, first-party recommendation architecture modeled on common large-scale video recommender patterns. It is **not YouTube's proprietary code, weights, data, or exact algorithm**. The included model/demo is a synthetic-data starter, not production-ready ranking or a claim of equivalent quality.

## Multi-stage architecture

```mermaid
flowchart LR
  E[Impression / watch / search / like / share / survey / feedback events] --> F[Event validation & consent / retention]
  F --> FS[(Feature store\nusers · videos · sessions · co-watch)]
  FS --> UT[User tower\nhistory + searches + user context]
  FS --> VT[Video tower\nvideo + creator + category + freshness]
  VT --> ANN[(FAISS vector index\nHNSW / inner product)]
  UT --> ANN
  ANN --> CG[Candidate generation\n~500 ANN + co-watch candidates]
  FS --> CG
  CG --> CF[Candidate / context feature join]
  CF --> MM[MMoE ranker\nshared experts + task-specific gates]
  MM --> MT[Predictions\npCTR · watch time · completion\nlike/share · survey · negative feedback]
  MT --> RR[Surface scalarizer + quality gates\ncreator diversity + exploration]
  RR --> SF{Surface}
  SF --> HF[Home feed]
  SF --> UN[Up Next / Suggested]
  SF --> SH[Short-form feed]
  HF --> EV[Impressions & delayed outcomes]
  UN --> EV
  SH --> EV
  EV --> F
```

### Stage 1: two-tower retrieval

`models.TwoTower` maps user ID + pooled watch-history video IDs + pooled search tokens to a normalized vector. Its video tower maps video, creator, category, duration, and upload age to the same vector space. Train with symmetric in-batch contrastive loss (`retrieval_loss`); positive pairs come from qualified impressions/watches and negatives from other in-batch items. In production, add hard negatives, impression-position correction, and time-aware train/validation splits.

`retrieval.FaissVideoIndex` wraps FAISS HNSW inner-product search for ANN retrieval and falls back to exact NumPy dot products when FAISS is not installed. `generate_candidates` merges ANN results with co-watch and current-session neighbors, removes unavailable items, and applies explicit user exclusions. A catalog of 500 candidates is a target budget, not a guarantee; latency and recall must be measured at real scale.

### Stage 2: MMoE multi-task ranking

`models.MMoERanker` has shared expert networks and an independent softmax gate per objective. Its heads predict:

- Engagement: `pctr`, `watch_time`, `completion`
- Satisfaction: `like_share`, `survey_score` (1–5)
- Negative outcomes: `negative_feedback` (Not Interested / Don't Recommend Channel / negative survey / early exits)

`multitask_loss` masks unobserved survey/like labels instead of treating missing feedback as negative. Production labels should distinguish **not exposed** from **exposed but not clicked**, use a fixed delayed outcome window, and correct for exposure/position bias. Do not train survey scores as if every view supplied a survey.

### Re-ranking and surfaces

`rerank.rerank` combines calibrated predictions using `ReRankConfig`, removes low-quality or high-negative-feedback candidates, limits duplicate creators in the initial diversity window, and reserves periodic slots for recent, quality-qualified uploads. Satisfaction and expected watch value outweigh CTR. Configure each surface independently:

- **Home:** broad, longer-term and recent user interests.
- **Up Next:** increase current-video similarity and session/co-watch affinity.
- **Shorts:** factor swipe velocity and loop rate, but penalize fast swipes and keep explicit satisfaction/negative feedback in the objective.

These weights are examples only. Tune with randomized experiments, guardrails, calibration, and long-term satisfaction measures; never optimize watch time alone.

## Feature store schema

See [`schema.sql`](schema.sql). Core entities:

- `users`: pseudonymous ID, locale, device preferences, personalization consent and feature version.
- `videos`: creator/category, duration, upload time, availability, quality score and versioned embedding.
- `interaction_events`: timestamped, sessionized impressions, clicks, watch seconds, completion, likes, shares, survey score, negative feedback, device, surface, impression position, and label-window end.
- `user_video_features`: recency/frequency aggregates with 7/90-day windows and EWMA completion.
- `co_watch_edges`: weighted, directed transitions from videos co-consumed in the same session.

Use a privacy-reviewed ID mapping, explicit consent, data minimization, bounded retention, deletion propagation, and feature/model versioning in any real service. Avoid storing raw search text or direct identifiers in training datasets unless strictly necessary and consented.

## Run the synthetic demo

Python 3.10+ is recommended. Install dependencies (FAISS is optional):

```sh
python -m pip install -r video_recommender/requirements.txt
python -m video_recommender.synthetic_demo
```

The demo trains tiny models on **random synthetic data** to exercise the APIs, retrieves up to 500 candidates, runs masked multi-task loss, and prints Home / Up Next / Shorts examples. It does not learn meaningful user preferences or estimate calibrated business metrics.

### Model/serving caveats

- The starter vocabularies use integer IDs, reserve zero for padding, and are intentionally small. Production requires stable ID/token maps, OOV handling, padding/truncation policy, normalization statistics, model registry, batched online inference, caching, ANN refreshes, and offline/online feature parity.
- Watch history/search/co-watch features require user-consented first-party events. This app's browser-local library is not a shared recommendation feature store; this module is a separate Python reference architecture and does not upload or export that library.
- Quality/safety thresholds should be designed with policy and human review. The demo's single synthetic `quality_score` is only a placeholder.
- Evaluate retrieval recall@K, ranking NDCG/PR-AUC and calibration, creator/category concentration, fresh-item coverage, negative-feedback rate, user satisfaction, and device/surface parity. Use interleaving or randomized experiments with guardrail metrics before rollout.
