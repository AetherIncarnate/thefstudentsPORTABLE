# Video Recommendation Engine Starter

An educational, first-party recommendation architecture modeled on common large-scale video recommender patterns. It is **not YouTube's proprietary code, weights, data, or exact algorithm**. The included model/demo is a synthetic-data starter, not production-ready ranking or a claim of equivalent quality. This directory is an **optional offline research/reference tool only**: the live portable app is the static `index.html` plus `recommendation-engine.js`, uses no backend server, and does not call this FastAPI example. See the repository-level [`.readme`](../.readme) for the shipped static architecture.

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

### Cold-start multimodal routing, exploration, and sessions

`cold_start.MultimodalColdStartEncoder` fuses externally generated pretrained title/description/transcript embeddings with thumbnail embeddings, handling missing modalities and normalizing the result. Train its projection/alignment loss on warm videos, then add new-video vectors to a distinct FAISS index in the shared collaborative vector space; `generate_candidates(..., cold_start_index=...)` reserves candidate budget and tags source provenance. The demo deliberately does not download or ship pretrained weights. New items still pass quality, availability, block, and relevance checks before any exposure.

`bandit.ThompsonSampler` maintains Beta-Bernoulli posteriors by audience pocket × video, ranks exploration candidates using sampled reward, limits impressions per pocket, and supports snapshot/restore for a Redis-backed state store. Pocket definitions should be coarse and privacy-safe (e.g. category × locale/device bucket), with global fallback for sparse pockets. Update delayed rewards from qualified watch/satisfaction and penalize dismissals; avoid treating a click as satisfaction. The reranker invokes it only for freshness- and relevance-qualified periodic exploration slots.

Long-term history/search/user embeddings remain daily/offline features; `UserFeatures.session_video_ids` and `session_action_ids` carry up to the latest 10 events into a GRU session encoder. The online API demonstrates a mocked Redis session dictionary; production should replace it with a bounded Redis read/write and expire state quickly. Session actions encode watch, skip, like, and dislike, with explicit exclusions taking precedence.

### Offline impression training pipeline and position bias

`training_data.py` converts impression-level event CSVs joined to clicks, watch-time heartbeats, and dismissals into one row per exposed item. Required columns include user/video/session, event type, timestamp, and impression position; preferably provide a request ID and logged randomized examination propensity. Outcomes are delayed joins, missing outcomes remain unobserved, and dismissals become explicit negatives. The output supplies clipped inverse-propensity weights (`1 / propensity`) and a log-position feature. If logged propensities are unavailable, the module uses a clearly marked conservative position proxy; calibrate it from randomized position swaps rather than treating the proxy as causal truth. Weight losses by `ips_weight` or add a shallow position tower with randomized calibration; split chronologically, preserve exposure logs, and evaluate with counterfactual estimators plus randomized online experiments.

Example conversion:

```sh
python -c 'from video_recommender.training_data import convert_csv; print(convert_csv("events.csv", "training.csv"))'
```

### Local API

Install requirements, then run `uvicorn video_recommender.serve:app --host 0.0.0.0 --port 8000`. The frontend's Home and Up Next paths call `POST /recommend` and reorder matching local feed results; timeout, unavailable API, or a reported latency-budget overrun leaves the existing feed/related results intact. Set `window.RECOMMENDER_API_BASE` before the app bundle when the API is hosted behind a same-origin proxy or an explicitly CORS-enabled origin. The tracker posts batched `POST /events`: visible cards use a 50% / one-second impression threshold and retain zero-based slot position; playback reports click, 5-second watch heartbeats, pause/seek/completion, and immediate negative-feedback events. A local pseudonymous user key is persisted in local storage.

`POST /recommend` accepts a user ID, up to 10 session events, exclusions, surface, device, optional current video, and count. It reads mocked Redis state, encodes the user, queries FAISS (or exact NumPy fallback), batch-runs the MMoE, reranks with business gates/diversity and the bandit, and returns per-request latency plus whether the configured 200 ms budget was exceeded. The browser adapter hashes opaque YouTube IDs into the demo's bounded synthetic integer catalog solely to exercise the reference flow; this is **not** a content-ID mapping for production. Replace it with real catalog IDs and persistent, consent-aware identity/session storage before using real content. Set `RECOMMEND_LATENCY_BUDGET_MS` to override. The process reports overruns rather than guaranteeing a hard bound; real deployment needs load tests, timeouts, admission control, warmed models, production Redis/FAISS and telemetry.

### Model/serving caveats

- The starter vocabularies use integer IDs, reserve zero for padding, and are intentionally small. Production requires stable ID/token maps, OOV handling, padding/truncation policy, normalization statistics, model registry, batched online inference, caching, ANN refreshes, and offline/online feature parity.
- Watch history/search/co-watch features require user-consented first-party events. This app's browser-local library is not a shared recommendation feature store; this module is a separate Python reference architecture and does not upload or export that library.
- Quality/safety thresholds should be designed with policy and human review. The demo's single synthetic `quality_score` is only a placeholder.
- Evaluate retrieval recall@K, ranking NDCG/PR-AUC and calibration, creator/category concentration, fresh-item coverage, negative-feedback rate, user satisfaction, and device/surface parity. Use interleaving or randomized experiments with guardrail metrics before rollout.
