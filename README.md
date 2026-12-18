# TheFStudents Portable — project and architecture guide

## What this repository is

TheFStudents Portable is a browser-first, YouTube-style video discovery and watching application delivered as a static site. The live application is the `index.html` document plus its static assets. It runs on Vercel's static hosting, can be downloaded and opened as a portable HTML app, and has **no required application backend**: no Python server, FastAPI service, database server, Redis instance, model-serving service, or server-side user account is part of the live recommendation path.

User-specific library and recommendation data stay in the user's browser. The application can use public video information providers and playback/media hosts to search, resolve, and play videos; those optional content sources are not this application's backend and are not necessary to compute recommendations from content already known to the local app. If the browser is offline, network-loaded catalogs, search, thumbnails, and playback may be unavailable; previously stored profile data and the local recommender remain local. “Offline-capable” does not mean that YouTube's remote catalog or streams are bundled into the project.

The UI is intentionally bundled/minified into `index.html`. The client recommendation implementation is kept readable in [`recommendation-engine.js`](recommendation-engine.js), loaded by the static HTML before its application bundle. No frontend code should call `/recommend`, `/events`, localhost, or a recommendation server. The code under `video_recommender/` is an **optional offline research/reference package only**; it is not imported or needed by the static site.

## Live browser architecture

```text
Static index.html + recommendation-engine.js
         │
         ├─ Home candidates: locally obtained public feed/search results
         ├─ Up Next candidates: current video's related results / local fallback
         ├─ local profile: IndexedDB, localStorage compatibility fallback
         └─ PortableRecommendations
              ├─ real video ID catalog observed by this browser
              ├─ TF-IDF word, word-bigram and character-trigram vectors
              ├─ optional quantized MiniLM dense vectors in embedding-worker.js
              ├─ content / creator similarity retrieval
              ├─ long-term decayed preference profile
              ├─ last-ten-event session momentum
              ├─ completion, likes, repeat watches, bounces and explicit dislikes
              ├─ Beta-Bernoulli Thompson exploration
              └─ surface weights, negative suppression and creator diversity
```

### Catalog and candidate retrieval

There is no shipped synthetic catalog and no generated integer surrogate for a video's identity in the live engine. Candidates use the real IDs supplied by the active feed, related-video rail, search results, watch history, and imported local profile. The engine caches safe display metadata observed in the browser. For available candidates it builds weighted word, bigram, and character-trigram vectors from title, description, topic/tag fields, and creator metadata. When a browser supports module workers, `embedding-worker.js` may lazily import Transformers.js from jsDelivr and quantized `Xenova/all-MiniLM-L6-v2` from its model host. It computes normalized dense vectors away from the UI thread and stores them in a separate IndexedDB object store. If Worker support, the CDN, model download, or inference is unavailable, that ranking request falls back to local lexical/tag similarity after a short bounded wait (up to 1.2 seconds); failed model state is cached by the worker for subsequent requests. The model and weights are not bundled with the HTML, so the semantic first-run path needs network access; lexical recommendations remain on-device/offline. It is not a claim that the browser has the complete YouTube catalog or YouTube's private embeddings.

### Ranking objectives and surfaces

`PortableRecommendationEngine.rank(candidates, options)` scores each candidate with distinct Home and Up Next settings:

- **Home** emphasizes longer-term interests, decayed watch history, tags/topics, creators, satisfaction, and measured exploration.
- **Up Next** emphasizes the current video's title/creator similarity and recent sequence continuity, while retaining long-term preference and satisfaction signals.
- Positive watch/completion/like signals and repeat history improve topic/creator interest. Short watches under ten seconds are treated as bounce evidence. Skips and “Not interested” add penalties; “Don't recommend channel” suppresses the creator. Explicit local blocks take precedence over all positive and exploration scores.
- The first 20 ranked slots limit a creator to two items when other eligible creators exist. Low-exposure and not-yet-watched items receive a bounded Thompson-sampling opportunity score; actual exposure counts and observed outcomes update local Beta posteriors.

The objective is intended as a transparent, tunable local ranking baseline. It is not a copy of YouTube's proprietary algorithm, and sparse local history naturally produces less personalized results. With sparse history, content similarity and a small uncertainty-based exploration term dominate; source order is retained only as a stable final tie-break.

### Search, topic chips, and score transparency

Search results are locally reranked using query TF-IDF relevance (plus dense query relevance when the worker has cached/loaded embeddings), then blended with channel/topic affinity, watch completion, likes, repeat watches, and negative-feedback penalties. The search box combines recent local searches with personalized topic and creator suggestions. Submitted search phrases are saved in the local profile only.

The Home filter row includes All, New to you, Watched, the existing topic filters, and dynamic topic/creator chips derived from local history and likes. New to you filters out watched items and increases the uncertain/unwatched Thompson exploration component while retaining adjacent-topic affinity. Selecting a chip reranks or filters the current candidate set without a recommendation-server request.

Settings includes **Show Recommendation Inspector**. When enabled, eligible Home/Search and Up Next cards show an expandable local explanation with semantic/tag similarity, query relevance, session momentum, creator affinity, satisfaction, exploration bonus, negative penalty, and the strongest matched local signals. The breakdown is explanatory evidence for this baseline, not a guarantee of causal attribution.

### Feedback and browser persistence

Card impressions are recorded only after at least half of a card has remained visible for one second. Each impression stores its zero-based slot position and surface. Clicks, watch heartbeats, pauses, seeks, completions, likes, skips, bounces, and explicit negative-feedback actions update the local recommendation profile. Heartbeats are derived from the existing playback progress callbacks; exact playback position, duration, completion state, and watched seconds are also maintained by the app's library.

When Up Next recommendations are computed for a currently watched video, the app may retrieve that video's available caption transcript from the same user-configured/public Piped or Invidious providers used by the transcript viewer. It extracts repeated terms locally, adds those transcript-derived topics to the local watched-video profile, and compares them with candidate titles, descriptions, and tags. Raw transcript cues remain in the existing local cache; the recommendation profile stores only extracted terms and their source/update metadata. Transcript availability is provider-dependent; absent captions or network failures simply leave ranking on its existing metadata/history signals. No third-party recommendation API is called.

Discovery pages are cached in IndexedDB for seven minutes, including successful empty results, and their cache identity includes the active source/proxy configuration so changing providers does not reuse mismatched results. JSON GET requests are deduplicated while in flight and briefly cached in memory according to endpoint type. Comment pages are persisted locally for 90 seconds and may be reused as stale fallback for up to one day if a source fails. This avoids re-fetching the same loaded pages during navigation while still allowing explicit feed refreshes and cache expiry.

The primary profile store is IndexedDB. A `localStorage` fallback supports browsers where IndexedDB is blocked or unavailable; an in-memory fallback keeps the current page session usable if both persistent stores fail or exceed quota. Existing video history, exact progress, completion, likes, notes, and library features are persisted in the app's browser library store. Recommendation events, impression positions, local creator/video feedback, session sequence, and bandit posteriors are persisted by `recommendation-engine.js`. Data is bounded to avoid unbounded event growth. The browser's own storage-clearing policy can still remove it.

In Settings → **Portable Customization Pack**, users can export/import a JSON recommendation profile. The recommendation profile includes the local engine state and selected portable library data: playback history/progress, video/Shorts likes, disliked IDs, not-interested IDs, and blocked channels. It is user-controlled: the profile is not transmitted to a server. Treat exported JSON as private because it can reveal viewing interests.

### Static deployment and offline behavior

Vercel serves `index.html`, `recommendation-engine.js`, `relative-time.js`, `fail-backup.js`, `embedding-worker.js`, and other static files directly. `vercel.json` contains only client-side route rewrites so deep links such as `/watch`, `/channel/...`, `/playlist`, and `/shorts/...` resolve to the same HTML app. There are **zero recommendation-backend requests**: no `/recommend`, `/events`, Vercel function, API route, proxy route, or hosted ranking service. The optional semantic worker can download the model/runtime from its public CDN on first use; when that network path is offline or blocked, local TF-IDF ranking remains available. Existing public content-provider requests elsewhere in the app are unrelated to ranking and may be unavailable offline.

## Repository map

- `index.html` — minified static application shell and UI bundle. It loads the local recommendation, timestamp, and backup modules, adapts Home and Up Next candidate lists, and logs local browser events.
- `relative-time.js` and `fail-backup.js` — shared timestamp formatter and validated `.fail` ZIP import/export helpers.
- `recommendation-engine.js` — readable, self-contained client engine, browser storage adapter, local feedback model, semantic-vector cache, topic/search helpers, score explanations, and profile export/import primitives. Also exports CommonJS for Node tests.
- `embedding-worker.js` — optional module Web Worker for Transformers.js MiniLM embeddings; model-load/inference errors fall back to the engine's lexical ranker.
- `tests-js/` — Node tests for IndexedDB/localStorage persistence, surface differentiation, search personalization, topic/autocomplete generation, negative suppression, embedding fallback, and static no-API wiring.
- `.github/workflows/recommender-tests.yml` — JavaScript syntax/unit tests and the optional Python research-package tests.
- `vercel.json` — static hosting route rewrites, not an API/backend configuration.
- `video_recommender/` — offline educational Python models, feature contracts, FAISS retrieval, synthetic data/demo, and a reference API. These examples can help researchers compare server-side approaches, but none are required or invoked by the deployed browser app. Do not configure the static frontend to call `serve.py`.

## Development and checks

The browser engine has no npm runtime dependencies. With Node.js 20 or newer:

```sh
node --check recommendation-engine.js
node --test tests-js/*.test.js
```

Check the minified app's inline JavaScript after editing it:

```sh
python3 - <<'PY'
import re
source = open('index.html', encoding='utf-8').read()
for number, script in enumerate(re.findall(r'<script[^>]*>(.*?)</script>', source, re.S)):
    open(f'/tmp/thefstudents-inline-{number}.js', 'w', encoding='utf-8').write(script)
PY
for script in /tmp/thefstudents-inline-*.js; do node --check "$script"; done
```

For optional offline Python research only, install `video_recommender/requirements.txt` and run:

```sh
python3 -m compileall -q video_recommender
python3 -m unittest discover -s video_recommender/tests -v
```

Do not start or deploy the Python FastAPI example to exercise the live app. A pull request or CI run may execute the Python reference suite independently from the static browser application.

## Design boundaries and privacy

Recommendations use only information locally available to this browser profile and the current candidate metadata. There is no cross-device identity or shared global user model unless the user explicitly exports and imports a profile. Clearing browser storage resets local personalization. Imported profiles are version-checked and bounded; inspect exports before sharing them. This architecture favors portability, user control, and a small static deployment over server-scale catalog coverage, collaborative filtering, multi-device synchronization, or globally trained models.
