/*
 * Portable, first-party browser recommendation engine.
 * No fetches, servers, credentials, third-party analytics, or network state.
 * Catalog items are only the real videos already present in the user's feed,
 * search results, history, related rail, or imported local profile.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PortableRecommendations = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const DB_NAME = "thefstudents-portable-recommendations";
  const DB_VERSION = 2;
  const STORE_NAME = "profile";
  const SEMANTIC_STORE = "semantic-vectors";
  const PROFILE_KEY = "v1";
  const PROFILE_LOCAL_KEY = "thefstudents.recommendations.profile.v1";
  const MAX_EVENTS = 3000;
  const SESSION_LIMIT = 10;
  const DAY = 86400000;
  const RANKING_WEIGHTS = {
    // Weights are relevance-first; exploration and feed-quality priors are bounded tie-breakers.
    home: { content: 0.16, longTerm: 0.28, session: 0.12, satisfaction: 0.14, exploration: 0.07, creator: 0.09, query: 0, freshness: 0.06, popularity: 0.02, durationFit: 0.03, novelty: 0.03 },
    recommended: { content: 0.20, longTerm: 0.28, session: 0.07, satisfaction: 0.17, exploration: 0.12, creator: 0.09, query: 0, freshness: 0.03, popularity: 0.01, durationFit: 0.01, novelty: 0.08 },
    up_next: { content: 0.26, longTerm: 0.12, session: 0.23, satisfaction: 0.12, exploration: 0.04, creator: 0.08, query: 0, freshness: 0.03, popularity: 0.01, durationFit: 0.06, novelty: 0.05 },
    search: { content: 0.04, longTerm: 0.09, session: 0.02, satisfaction: 0.10, exploration: 0.02, creator: 0.04, query: 0.56, freshness: 0.03, popularity: 0.03, durationFit: 0.04, novelty: 0.03 },
    new_to_you: { content: 0.12, longTerm: 0.20, session: 0.10, satisfaction: 0.10, exploration: 0.20, creator: 0.08, query: 0, freshness: 0.08, popularity: 0.03, durationFit: 0.04, novelty: 0.05 }
  };
  const ALGORITHM_VERSION = "portable-ranker-3";

  function emptyProfile() {
    return { version: 1, catalog: {}, events: [], impressions: {}, beta: {}, session: [],
      notInterested: [], disliked: [], blockedCreators: [], skippedIds: [], completedIds: [], likes: [], searches: [], updatedAt: Date.now() };
  }
  function safeClone(value) { return JSON.parse(JSON.stringify(value)); }
  function normalizedText(value) {
    return String(value || "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }
  const TOKEN_STOPWORDS = new Set(["a", "an", "and", "are", "as", "at", "be", "but", "by", "for", "from", "how", "in", "into", "is", "it", "of", "on", "or", "the", "this", "to", "was", "were", "what", "when", "where", "which", "with", "you", "your"]);
  function wordTokens(value) { return normalizedText(value).split(/\s+/).filter(word => word && !TOKEN_STOPWORDS.has(word)); }
  function tokensFor(item) {
    // Field-aware term boosts keep titles and explicit tags more informative than boilerplate descriptions.
    const title = wordTokens([item.title, item.name].filter(Boolean).join(" ")).slice(0, 40);
    const tags = wordTokens([...(Array.isArray(item.tags) ? item.tags : []), ...(Array.isArray(item.topicTags) ? item.topicTags : [])].join(" ")).slice(0, 50);
    const creator = wordTokens([item.channel, item.creator].filter(Boolean).join(" ")).slice(0, 12);
    const description = wordTokens(String(item.description || "").slice(0, 700)).slice(0, 90);
    const result = [...title, ...title, ...title, ...tags, ...tags, ...creator, ...description];
    for (const words of [title, tags]) for (let i = 0; i < words.length - 1; i++) result.push(`${words[i]}_${words[i + 1]}`, `${words[i]}_${words[i + 1]}`);
    // Character shingles use titles/tags only: resistant to spelling variants without letting long descriptions dominate.
    const compact = `  ${[...title, ...tags].join(" ")}  `;
    for (let i = 0; i + 3 <= compact.length; i++) result.push(`~${compact.slice(i, i + 3)}`);
    return result;
  }
  function vectorize(items) {
    const docs = items.map(tokensFor);
    const df = new Map();
    for (const doc of docs) for (const term of new Set(doc)) df.set(term, (df.get(term) || 0) + 1);
    const n = Math.max(1, docs.length);
    return docs.map(doc => {
      const counts = new Map();
      for (const term of doc) counts.set(term, (counts.get(term) || 0) + 1);
      const vec = new Map(); let norm = 0;
      for (const [term, count] of counts) {
        const tf = 1 + Math.log(count);
        const idf = Math.log(1 + n / (1 + (df.get(term) || 0)));
        const weight = tf * idf;
        vec.set(term, weight); norm += weight * weight;
      }
      return { vec, norm: Math.sqrt(norm) || 1 };
    });
  }
  function cosine(a, b) {
    if (!a || !b || !a.norm || !b.norm) return 0;
    const [small, large] = a.vec.size < b.vec.size ? [a, b] : [b, a];
    let dot = 0;
    for (const [term, value] of small.vec) dot += value * (large.vec.get(term) || 0);
    return Math.max(0, Math.min(1, dot / (a.norm * b.norm)));
  }
  function denseCosine(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
    let dot = 0, an = 0, bn = 0;
    for (let i = 0; i < a.length; i++) { const x = Number(a[i]) || 0, y = Number(b[i]) || 0; dot += x * y; an += x * x; bn += y * y; }
    return an && bn ? Math.max(0, Math.min(1, dot / Math.sqrt(an * bn))) : 0;
  }
  function semanticText(item) {
    return [item.title, item.name, item.description, item.channel, item.creator,
      ...(Array.isArray(item.tags) ? item.tags : []), ...(Array.isArray(item.topicTags) ? item.topicTags : [])]
      .filter(Boolean).join(". ").slice(0, 900);
  }
  function creatorId(item) { return String(item.channelId || item.creatorId || item.channel || item.creator || "").trim().toLowerCase(); }
  function videoId(item) { return String(item.id || item.videoId || "").trim(); }
  const MUSIC_CATEGORY_IDS = new Set(["10", "music"]);
  const MUSIC_TITLE_PATTERNS = [
    /\b(?:official\s+)?(?:music\s+video|lyric\s+video|audio\s+only|official\s+audio)\b/i,
    /\b(?:full\s+)?(?:album|ep|soundtrack|mixtape)\b/i,
    /\b(?:live\s+)?concert\b/i,
    /\b(?:official\s+)?(?:single|track)\s*(?:\(|$)/i
  ];
  function isMusicRecommendation(item) {
    if (!item || typeof item !== "object") return false;
    const category = String(item.categoryId ?? item.category ?? item.videoCategory ?? "").trim().toLowerCase();
    if (MUSIC_CATEGORY_IDS.has(category)) return true;
    const title = normalizedText(item.title || item.name || "");
    const tags = normalizedText([...(Array.isArray(item.tags) ? item.tags : []), ...(Array.isArray(item.topicTags) ? item.topicTags : [])].join(" "));
    const metadata = normalizedText([item.genre, item.type, item.contentType, item.mediaType].join(" "));
    if (/\b(?:music|song|songs|soundtrack|album|concert|music video)\b/.test(metadata)) return true;
    if (MUSIC_TITLE_PATTERNS.some(pattern => pattern.test(title))) return true;
    // Only high-confidence signals: don't remove tutorials or reviews merely because they mention music.
    return /\b(?:music video|official audio|lyric video|full album|live concert|cover song|karaoke)\b/.test(`${title} ${tags}`);
  }
  function parseCount(value) {
    if (Number.isFinite(value)) return Math.max(0, value);
    const text = String(value || "").trim().replace(/,/g, "");
    const match = text.match(/(\d+(?:\.\d+)?)\s*([kmb])?/i);
    if (!match) return 0;
    return Number(match[1]) * ({ k: 1e3, m: 1e6, b: 1e9 }[String(match[2] || "").toLowerCase()] || 1);
  }
  function sigmoid(value) { return 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, value)))); }
  function validItem(item) { return item && videoId(item) && (item.title || item.name || item.channel || item.tags); }
  function mergeCandidateSources(sourceRows = []) {
    const merged = new Map();
    for (const row of sourceRows) {
      const source = String(row?.source || "Discovery Feed");
      for (const candidate of row?.videos || []) {
        if (!validItem(candidate)) continue;
        const id = videoId(candidate), existing = merged.get(id);
        if (!existing) merged.set(id, { ...candidate, candidateSource: source, candidateSources: [source] });
        else {
          existing.candidateSources = [...new Set([...(existing.candidateSources || [existing.candidateSource]), source])];
          // Keep the richest record while preserving the original source as the primary provenance.
          if (Object.keys(candidate).length > Object.keys(existing).length) Object.assign(existing, candidate);
          existing.candidateSource ||= source;
        }
      }
    }
    return [...merged.values()];
  }
  function betaSample(alpha, beta, random) {
    function gamma(shape) {
      if (shape < 1) return gamma(shape + 1) * Math.pow(Math.max(1e-12, random()), 1 / shape);
      const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
      for (let i = 0; i < 20; i++) {
        let x = 0, v = 0;
        do { const u1 = Math.max(1e-12, random()), u2 = Math.max(1e-12, random());
          x = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2); v = 1 + c * x;
        } while (v <= 0);
        v = v * v * v; const u = random();
        if (u < 1 - 0.0331 * x ** 4 || Math.log(Math.max(u, 1e-12)) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
      }
      return shape;
    }
    const x = gamma(alpha), y = gamma(beta);
    return x + y ? x / (x + y) : 0.5;
  }

  class BrowserSemanticProvider {
    constructor({ workerFactory } = {}) { this.workerFactory = workerFactory; this.worker = null; this.pending = new Map(); this.sequence = 0; this.available = true; }
    _getWorker() {
      if (this.worker) return this.worker;
      const factory = this.workerFactory || (() => {
        if (typeof Worker === "undefined" || typeof location === "undefined") throw new Error("Web Worker unavailable");
        return new Worker(new URL("./embedding-worker.js", location.href), { type: "module", name: "portable-video-embeddings" });
      });
      this.worker = factory();
      this.worker.addEventListener("message", event => {
        const task = this.pending.get(event.data?.requestId);
        if (!task) return;
        this.pending.delete(event.data.requestId);
        if (event.data.unavailable) { this.available = false; task.reject(new Error(event.data.error || "Semantic model unavailable")); }
        else task.resolve(event.data.vectors);
      });
      this.worker.addEventListener("error", error => {
        this.available = false;
        for (const task of this.pending.values()) task.reject(error);
        this.pending.clear();
      });
      return this.worker;
    }
    embed(texts) {
      if (!this.available) return Promise.reject(new Error("Semantic model unavailable"));
      try {
        const worker = this._getWorker(), requestId = ++this.sequence;
        return new Promise((resolve, reject) => {
          const timeout = setTimeout(() => { this.pending.delete(requestId); reject(new Error("Embedding request timed out")); }, 30000);
          this.pending.set(requestId, { resolve: value => { clearTimeout(timeout); resolve(value); },
            reject: error => { clearTimeout(timeout); reject(error); } });
          worker.postMessage({ requestId, texts });
        });
      } catch (error) { this.available = false; return Promise.reject(error); }
    }
  }

  class BrowserProfileStore {
    constructor(environment = globalThis) { this.env = environment; this.dbPromise = null; }
    open() {
      if (!this.env.indexedDB) return Promise.reject(new Error("IndexedDB unavailable"));
      if (!this.dbPromise) this.dbPromise = new Promise((resolve, reject) => {
        const request = this.env.indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
          if (!db.objectStoreNames.contains(SEMANTIC_STORE)) db.createObjectStore(SEMANTIC_STORE);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error("IndexedDB open failed"));
        request.onblocked = () => reject(new Error("IndexedDB upgrade blocked"));
      });
      return this.dbPromise;
    }
    async read() {
      try {
        const db = await this.open();
        const value = await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readonly"), req = tx.objectStore(STORE_NAME).get(PROFILE_KEY);
          req.onsuccess = () => resolve(req.result || null); req.onerror = () => reject(req.error);
        });
        if (value) return value;
      } catch (_) { /* localStorage is the explicit offline/compatibility fallback */ }
      try { return JSON.parse(this.env.localStorage?.getItem(PROFILE_LOCAL_KEY) || "null"); }
      catch (_) { return null; }
    }
    async write(profile) {
      const snapshot = safeClone(profile);
      let stored = false;
      try {
        const db = await this.open();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, "readwrite");
          tx.objectStore(STORE_NAME).put(snapshot, PROFILE_KEY);
          tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
        });
        stored = true;
      } catch (_) { /* continue to local fallback */ }
      if (!stored) {
        try { this.env.localStorage?.setItem(PROFILE_LOCAL_KEY, JSON.stringify(snapshot)); stored = true; }
        catch (_) { /* private browsing/quota: in-memory behavior still works */ }
      }
      return stored;
    }
    async readEmbeddings(ids) {
      try {
        const db = await this.open();
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(SEMANTIC_STORE, "readonly"), store = tx.objectStore(SEMANTIC_STORE);
          Promise.all(ids.map(id => new Promise((done, fail) => {
            const req = store.get(String(id)); req.onsuccess = () => done(req.result || null); req.onerror = () => fail(req.error);
          }))).then(values => { resolve(Object.fromEntries(ids.map((id, i) => [String(id), values[i]]))); }, reject);
        });
      } catch (_) { return {}; }
    }
    async readAllEmbeddings() {
      try {
        const db = await this.open();
        return await new Promise((resolve, reject) => {
          const store = db.transaction(SEMANTIC_STORE, "readonly").objectStore(SEMANTIC_STORE);
          const keys = store.getAllKeys(), values = store.getAll();
          keys.onerror = values.onerror = () => reject(keys.error || values.error);
          let keyRows, valueRows;
          const complete = () => { if (keyRows && valueRows) resolve(Object.fromEntries(keyRows.map((key, i) => [String(key), valueRows[i]]))); };
          keys.onsuccess = () => { keyRows = keys.result || []; complete(); };
          values.onsuccess = () => { valueRows = values.result || []; complete(); };
        });
      } catch (_) { return {}; }
    }
    async writeEmbeddings(entries) {
      if (!entries || !Object.keys(entries).length) return false;
      try {
        const db = await this.open();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(SEMANTIC_STORE, "readwrite"), store = tx.objectStore(SEMANTIC_STORE);
          for (const [id, vector] of Object.entries(entries)) store.put(vector, String(id));
          tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
        });
        return true;
      } catch (_) { return false; }
    }
  }

  class PortableRecommendationEngine {
    constructor({ store = new BrowserProfileStore(), random = Math.random, clock = Date.now, semanticProvider = new BrowserSemanticProvider() } = {}) {
      this.store = store; this.random = random; this.clock = clock; this.semanticProvider = semanticProvider; this.embeddingVectors = new Map(); this.profile = emptyProfile();
      this.writeChain = Promise.resolve();
      this.ready = Promise.resolve(store.read()).then(saved => {
        if (saved && saved.version === 1) this.profile = { ...emptyProfile(), ...saved };
        return this.profile;
      }).catch(() => this.profile);
    }
    persist() {
      this.profile.updatedAt = this.clock();
      const snapshot = safeClone(this.profile);
      this.writeChain = this.writeChain.then(() => this.store.write(snapshot)).catch(() => false);
      return this.writeChain;
    }
    remember(items) {
      let changed = false;
      for (const item of items || []) {
        if (!validItem(item)) continue;
        const id = videoId(item), previous = this.profile.catalog[id] || {};
        this.profile.catalog[id] = { ...previous, ...item, id };
        changed = true;
      }
      if (changed) this.persist();
    }
    record(type, itemOrId, details = {}) {
      return this.ready.then(() => this.recordReady(type, itemOrId, details));
    }
    recordReady(type, itemOrId, details = {}) {
      const item = typeof itemOrId === "object" ? itemOrId : this.profile.catalog[String(itemOrId)] || { id: String(itemOrId) };
      if (!item || !videoId(item)) return Promise.resolve(false);
      this.remember([item]);
      const now = Number(details.timestamp) || this.clock();
      const id = videoId(item), creator = creatorId(item);
      const event = { type: String(type), videoId: id, creatorId: creator, at: now,
        slotPosition: Number.isFinite(details.slotPosition) ? details.slotPosition : null,
        watchSeconds: Math.max(0, Number(details.watchSeconds) || 0), surface: details.surface || "home",
        completionRatio: type === "complete" ? 1 : Math.max(0, Math.min(1,
          (Number(details.watchSeconds) || 0) / Math.max(1, Number(item.durationSec || item.duration || details.durationSeconds) || 0))),
        visibilityRatio: Number.isFinite(Number(details.visibilityRatio)) ? Math.max(0, Math.min(1, Number(details.visibilityRatio))) : null };
      this.profile.events.push(event);
      if (this.profile.events.length > MAX_EVENTS) this.profile.events.splice(0, this.profile.events.length - MAX_EVENTS);
      if (type === "impression") this.profile.impressions[id] = (this.profile.impressions[id] || 0) + 1;
      if (type === "not_interested") this.profile.notInterested = [...new Set([...this.profile.notInterested, id])];
      if (type === "skip") this.profile.skippedIds = [...new Set([...(this.profile.skippedIds || []), id])].slice(-5000);
      if (type === "complete") this.profile.completedIds = [...new Set([...(this.profile.completedIds || []), id])].slice(-5000);
      if (type === "dislike") this.profile.disliked = [...new Set([...this.profile.disliked, id])];
      if (type === "undislike") this.profile.disliked = this.profile.disliked.filter(x => x !== id);
      if (type === "dont_recommend_channel" && creator) this.profile.blockedCreators = [...new Set([...this.profile.blockedCreators, creator])];
      if (type === "like" || type === "unlike") this.profile.likes = type === "like"
        ? [...new Set([...this.profile.likes, id])] : this.profile.likes.filter(x => x !== id);
      if (["heartbeat", "complete", "like", "click", "skip"].includes(type) && !["pause", "seek"].includes(type)) {
        this.profile.session.push({ videoId: id, creatorId: creator, type, at: now, watchSeconds: event.watchSeconds });
        this.profile.session = this.profile.session.slice(-SESSION_LIMIT);
      }
      if (type === "complete" || type === "like") this.reward(id, creator, 1);
      if (type === "not_interested" || type === "dont_recommend_channel" || type === "dislike" || type === "skip") this.reward(id, creator, 0);
      if (type === "heartbeat" && event.watchSeconds > 0) this.reward(id, creator, Math.min(1, event.watchSeconds / 60));
      if (type === "bounce" || (type === "heartbeat" && event.watchSeconds > 0 && event.watchSeconds < 10)) this.reward(id, creator, 0);
      return details.persist === false ? Promise.resolve(true) : this.persist();
    }
    reward(id, creator, reward) {
      const keys = [String(id), creator && `creator:${creator}`].filter(Boolean);
      for (const key of keys) {
        const posterior = this.profile.beta[key] || (this.profile.beta[key] = { alpha: 1, beta: 1 });
        posterior.alpha += reward; posterior.beta += 1 - reward;
      }
    }
    async recordSearch(query) {
      await this.ready;
      const value = String(query || "").trim().slice(0, 160);
      if (!value) return false;
      this.profile.searches = [{ query: value, at: this.clock() }, ...(this.profile.searches || []).filter(row => normalizedText(row.query) !== normalizedText(value))].slice(0, 60);
      await this.persist(); return true;
    }
    getInterestChips({ history = [], likes = [], limit = 8 } = {}) {
      const topics = new Map(), creators = new Map();
      const stop = new Set(["the", "and", "for", "with", "from", "this", "that", "how", "what", "your", "you", "are", "was", "into", "about", "video", "official"]);
      const addItem = (item, weight = 1) => {
        const creator = creatorId(item);
        if (creator) { const prev = creators.get(creator) || { label: item.channel || item.creator || creator, score: 0 }; prev.score += weight; creators.set(creator, prev); }
        const supplied = [...(Array.isArray(item.tags) ? item.tags : []), ...(Array.isArray(item.topicTags) ? item.topicTags : [])].map(normalizedText).filter(Boolean);
        const words = supplied.length ? supplied : tokensFor(item).filter(token => !token.startsWith("~") && !token.includes("_") && !stop.has(token));
        for (const word of new Set(words)) if (!stop.has(word) && word.length > 2) topics.set(word, (topics.get(word) || 0) + weight);
      };
      for (const event of this.profile.events) {
        if (!["heartbeat", "complete", "like", "subscribe"].includes(event.type)) continue;
        const item = this.profile.catalog[event.videoId]; if (item) addItem(item, Math.max(0.1, Math.min(1, event.watchSeconds / 60 || 0.4)));
      }
      for (const row of history) addItem({ ...row, id: row.videoId || row.id }, 0.7);
      for (const row of likes) if (row && typeof row === "object") addItem({ ...row, id: row.videoId || row.id }, 1.2);
      const topicRows = [...topics].sort((a, b) => b[1] - a[1]).slice(0, Math.max(0, limit - 2)).map(([value, score]) => ({ kind: "topic", value, label: value[0].toUpperCase() + value.slice(1), score }));
      const creatorRows = [...creators].sort((a, b) => b[1].score - a[1].score).slice(0, 2).map(([value, row]) => ({ kind: "creator", value, label: row.label, score: row.score }));
      return [...topicRows, ...creatorRows].slice(0, limit);
    }
    getAutocompleteSuggestions(query = "", { history = [], likes = [], limit = 8 } = {}) {
      const q = normalizedText(query), results = [], seen = new Set();
      const add = (value, kind) => { const text = String(value || "").trim(); const key = normalizedText(text); if (text && (!q || key.includes(q)) && !seen.has(key) && results.length < limit) { seen.add(key); results.push({ query: text, kind }); } };
      for (const row of this.profile.searches || []) add(row.query, "recent-search");
      for (const chip of this.getInterestChips({ history, likes, limit: 10 })) add(chip.kind === "creator" ? chip.label : chip.value, chip.kind);
      for (const value of likes || []) { const id = typeof value === "object" ? value.videoId || value.id : value; const item = typeof value === "object" ? value : this.profile.catalog[String(id)]; if (item) add(item.channel || item.title, "favorite"); }
      return results.slice(0, limit);
    }
    exportProfile() { return JSON.stringify({ app: "thefstudents-portable-recommendations", ...safeClone(this.profile) }, null, 2); }
    async importProfile(raw, { merge = false } = {}) {
      const data = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!data || data.version !== 1 || data.app && data.app !== "thefstudents-portable-recommendations") throw new Error("Unsupported recommendation profile format");
      const incoming = { ...emptyProfile(), ...data };
      if (merge) {
        const current = this.profile || emptyProfile();
        const mergeRows = (a, b, key) => {
          const rows = new Map();
          for (const row of [...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]) {
            const id = key(row);
            if (id != null) rows.set(String(id), row);
          }
          return [...rows.values()];
        };
        incoming.events = mergeRows(current.events, incoming.events, row => row.id || `${row.videoId}:${row.type}:${row.at}`);
        incoming.searches = mergeRows(current.searches, incoming.searches, row => row.id || `${row.query}:${row.at}`);
        incoming.session = mergeRows(current.session, incoming.session, row => row.id || `${row.videoId}:${row.at}`);
        incoming.catalog = { ...(incoming.catalog || {}), ...(current.catalog || {}) };
        for (const field of ["likes", "disliked", "notInterested", "blockedCreators", "skippedIds", "completedIds"]) incoming[field] = [...new Set([...(incoming[field] || []), ...(current[field] || [])])];
        incoming.impressions = { ...(incoming.impressions || {}), ...(current.impressions || {}) };
      }
      incoming.events = Array.isArray(incoming.events) ? incoming.events.slice(-MAX_EVENTS) : [];
      incoming.session = Array.isArray(incoming.session) ? incoming.session.slice(-SESSION_LIMIT) : [];
      this.profile = incoming; await this.persist(); return this.profile;
    }
    _pastSignals(extra = {}) {
      const now = this.clock(), positiveById = new Map(), negativeById = new Map();
      const liked = new Set([...(this.profile.likes || []), ...(extra.likes || []).map(value => String(typeof value === "object" ? value.videoId || value.id || "" : value))]);
      const mergeSignal = (map, item, weight, type) => {
        const id = videoId(item); if (!id || !Number.isFinite(weight) || weight <= 0) return;
        const current = map.get(id);
        // Noisy-OR aggregation rewards repeated positive/negative evidence but caps runaway heartbeat events.
        const bounded = Math.min(2.5, weight);
        map.set(id, { item, type, weight: current ? Math.min(3, current.weight + bounded * 0.3) : bounded });
      };
      for (const event of this.profile.events || []) {
        const item = this.profile.catalog[event.videoId]; if (!item) continue;
        const ageDays = Math.max(0, (now - Number(event.at || now)) / DAY), decay = Math.exp(-ageDays / (event.type === "like" ? 120 : 45));
        const seconds = Math.max(0, Number(event.watchSeconds) || 0);
        if (["heartbeat", "complete", "like", "click", "subscribe", "preview"].includes(event.type)) {
          const weight = event.type === "like" ? 2.2 : event.type === "complete" ? 1.65
            : event.type === "subscribe" ? 1.25 : event.type === "preview" ? 0.12 + 0.28 * Math.min(1, seconds / 4) : event.type === "heartbeat" ? 0.35 + 0.65 * Math.min(1, seconds / 90) : 0.12;
          mergeSignal(positiveById, item, weight * decay, event.type);
        }
        if (["skip", "bounce", "not_interested", "dislike"].includes(event.type)) {
          const weight = event.type === "not_interested" || event.type === "dislike" ? 2.4 : event.type === "bounce" ? 1.25 : 0.9;
          mergeSignal(negativeById, item, weight * decay, event.type);
        }
      }
      for (const h of extra.history || []) {
        const id = String(h.videoId || h.id || ""), stored = this.profile.catalog[id] || {};
        const item = { ...stored, ...h, id, title: h.title || h.name || stored.title, channel: h.channel || stored.channel, channelId: h.channelId || stored.channelId,
          topicTags: [...new Set([...(stored.topicTags || []), ...(h.topicTags || [])])] };
        if (!validItem(item)) continue;
        const elapsed = Math.max(0, now - Number(h.updatedAt || h.lastWatchedAt || h.lastWatched || now));
        const duration = Math.max(0, Number(h.duration || h.durationSec || item.durationSec) || 0);
        const position = Math.max(0, Number(h.lastPosition || h.position || h.watchSeconds) || 0);
        const retention = duration ? Math.min(1, position / duration) : (h.completed ? 1 : 0.45);
        const repeats = Math.min(3, Math.max(0, Number(h.watchCount) || 0));
        const quality = 0.25 + retention * 0.95 + (h.completed ? 0.55 : 0) + repeats * 0.12 + (liked.has(id) ? 0.7 : 0);
        mergeSignal(positiveById, item, Math.min(2.5, quality) * Math.exp(-elapsed / (45 * DAY)), h.completed ? "complete" : "history");
      }
      for (const id of liked) {
        const item = this.profile.catalog[id];
        if (item) mergeSignal(positiveById, item, 1.4, "like");
      }
      return { positive: [...positiveById.values()], skipped: [...negativeById.values()], liked, now };
    }
    async rankWithSemantic(candidates, options = {}) {
      await this.ready;
      const items = (candidates || []).filter(validItem);
      if (!items.length) return [];
      this.remember(items);
      const contextItems = [];
      for (const event of this.profile.events.slice(-120)) {
        const past = this.profile.catalog[event.videoId];
        if (past && ["heartbeat", "complete", "like", "click"].includes(event.type)) contextItems.push(past);
      }
      for (const row of [...(options.history || []), ...(options.likes || [])]) {
        const historical = { ...row, id: row.videoId || row.id, title: row.title || row.name };
        if (validItem(historical)) contextItems.push(historical);
      }
      const current = options.currentItem || this.profile.catalog[String(options.currentVideoId || "")];
      if (current && validItem(current)) contextItems.push(current);
      const unique = new Map([...items, ...contextItems].filter(validItem).map(item => [videoId(item), item]));
      const queryKey = options.queryText ? `query:${normalizedText(options.queryText)}` : null;
      const cached = await this.store.readEmbeddings([...unique.keys()]);
      for (const [id, vector] of Object.entries(cached)) if (Array.isArray(vector)) this.embeddingVectors.set(id, vector);
      const missing = [...unique.keys()].filter(id => !this.embeddingVectors.has(id));
      if (queryKey && !this.embeddingVectors.has(queryKey)) missing.push(queryKey);
      if (missing.length && this.semanticProvider?.available !== false) {
        const docs = missing.map(key => key === queryKey ? String(options.queryText).slice(0, 900) : semanticText(unique.get(key)));
        const work = this.semanticProvider.embed(docs).then(async vectors => {
          if (!Array.isArray(vectors) || vectors.length !== missing.length) throw new Error("Invalid semantic vectors");
          const stored = {};
          vectors.forEach((vector, i) => {
            if (!Array.isArray(vector) || !vector.length || vector.some(value => !Number.isFinite(Number(value)))) return;
            this.embeddingVectors.set(missing[i], vector.map(Number));
            if (missing[i] !== queryKey) stored[missing[i]] = vector.map(Number);
          });
          await this.store.writeEmbeddings(stored);
        }).catch(() => false);
        // Do not hold up feed rendering while a model downloads; a late result is
        // cached for the next rerank, while this request falls back to lexical TF-IDF.
        await Promise.race([work, new Promise(resolve => setTimeout(resolve, 1200))]);
      }
      const semanticVectors = Object.fromEntries([...this.embeddingVectors.entries()]);
      return this.rank(items, { ...options, semanticVectors, queryVector: queryKey ? semanticVectors[queryKey] : null });
    }
    rank(candidates, { surface = "home", currentVideoId = null, currentItem = null, queryText = "", queryVector = null, semanticVectors = {}, history = [], likes = [], disliked = [], notInterested = [], blockedCreators = [], excludeMusic = false } = {}) {
      const uniqueItems = new Map();
      for (const item of candidates || []) if (validItem(item) && !(excludeMusic && surface !== "search" && isMusicRecommendation(item)) && !uniqueItems.has(videoId(item))) uniqueItems.set(videoId(item), item);
      const items = [...uniqueItems.values()];
      if (!items.length) return [];
      if (!Object.keys(semanticVectors).length && this.embeddingVectors.size) semanticVectors = Object.fromEntries(this.embeddingVectors);
      const signals = this._pastSignals({ history, likes });
      let vectors = vectorize(items), queryLexicalVector = null;
      if (queryText) {
        const jointVectors = vectorize([{ title: queryText }, ...items]);
        queryLexicalVector = jointVectors[0]; vectors = jointVectors.slice(1);
      }
      const positiveVectors = signals.positive.map(signal => ({ ...signal, vector: vectorize([signal.item])[0] }));
      const skippedVectors = signals.skipped.map(signal => ({ ...signal, vector: vectorize([signal.item])[0] }));
      const completedInHistory = (history || []).filter(row => {
        if (!row) return false;
        const duration = Number(row.duration || row.durationSec || 0), position = Number(row.lastPosition || row.position || 0);
        return row.completed === true || duration > 0 && position / duration >= 0.95;
      }).map(row => String(row.videoId || row.id || "")).filter(Boolean);
      const completedEvents = this.profile.events.filter(event => event.type === "complete").map(event => String(event.videoId));
      const skippedEvents = this.profile.events.filter(event => event.type === "skip").map(event => String(event.videoId));
      const allIds = new Set([...(notInterested || []).map(String), ...(disliked || []).map(String), ...this.profile.notInterested, ...this.profile.disliked,
        ...(this.profile.skippedIds || []), ...(this.profile.completedIds || []), ...completedInHistory, ...completedEvents, ...skippedEvents]);
      if (surface === "up_next" && currentVideoId) allIds.add(String(currentVideoId));
      const blocked = new Set([...(blockedCreators || []).map(creatorId), ...this.profile.blockedCreators]);
      const session = this.profile.session.slice(-SESSION_LIMIT).map(e => this.profile.catalog[e.videoId]).filter(Boolean);
      const current = items.find(x => videoId(x) === String(currentVideoId)) || currentItem || this.profile.catalog[String(currentVideoId)];
      const currentVector = current ? vectorize([current, ...items])[0] : null;
      const sessionVectors = session.length ? vectorize([...session, ...items]).slice(0, session.length) : [];
      const weights = RANKING_WEIGHTS[surface] || RANKING_WEIGHTS.home;
      const watched = new Set([...(history || []).map(x => String(x.videoId || x.id)), ...this.profile.events.filter(e => e.type === "heartbeat" || e.type === "complete").map(e => e.videoId)]);
      const exposure = this.profile.impressions;
      const ignoredImpressions = new Map();
      const impressionRuns = new Map();
      for (const event of this.profile.events || []) {
        const id = String(event.videoId || ""); if (!id || event.surface !== "home") continue;
        if (event.type === "click") impressionRuns.set(id, 0);
        else if (event.type === "impression") impressionRuns.set(id, (impressionRuns.get(id) || 0) + 1);
      }
      for (const [id, count] of impressionRuns) {
        const recentImpressions = (this.profile.events || []).filter(event => event.videoId === id && event.type === "impression" && event.surface === "home").slice(-Math.min(count, 8));
        const ageDays = recentImpressions.length ? Math.max(0, (this.clock() - Number(recentImpressions.at(-1).at || this.clock())) / DAY) : 100;
        const fatigue = Math.max(0, count - 1) * Math.exp(-ageDays / 14);
        if (count >= 2) ignoredImpressions.set(id, Math.min(1, fatigue / 5));
      }
      const viewRows = items.map(item => parseCount(item.views ?? item.viewCount ?? item.viewCountText));
      const viewLogs = viewRows.filter(value => value > 0).map(value => Math.log1p(value)).sort((a, b) => a - b);
      const viewAt = p => viewLogs.length ? viewLogs[Math.min(viewLogs.length - 1, Math.floor((viewLogs.length - 1) * p))] : 0;
      const lowView = viewAt(0.15), highView = viewAt(0.9);
      const durationRows = (history || []).filter(row => {
        const duration = Number(row.duration || row.durationSec || 0), position = Number(row.lastPosition || row.position || 0);
        return duration >= 60 && (row.completed || position / duration >= 0.65 || Number(row.totalWatchSeconds) / duration >= 0.65);
      }).map(row => Math.log(Math.max(60, Number(row.duration || row.durationSec))));
      const preferredDuration = durationRows.length ? Math.exp(durationRows.reduce((sum, value) => sum + value, 0) / durationRows.length) : 0;
      const durationConfidence = 1 - Math.exp(-durationRows.length / 4);
      const popularityById = new Map(items.map((item, i) => {
        if (!viewLogs.length) return [videoId(item), 0.35];
        const logViews = Math.log1p(viewRows[i]);
        return [videoId(item), highView > lowView ? Math.max(0, Math.min(1, (logViews - lowView) / (highView - lowView))) : 0.5];
      }));
      const scored = items.map((item, i) => {
        const id = videoId(item), creator = creatorId(item), titleVec = vectors[i];
        let longTerm = 0, longWeight = 0, negative = 0, creatorAffinity = 0, semanticTotal = 0, semanticWeight = 0;
        const candidateDense = semanticVectors[id];
        for (const signal of positiveVectors) {
          const lexical = cosine(titleVec, signal.vector);
          const sameCreator = creator && creator === creatorId(signal.item);
          const creatorMatch = sameCreator ? 0.35 : 0;
          const historicalDense = semanticVectors[videoId(signal.item)];
          const semantic = candidateDense && historicalDense ? denseCosine(candidateDense, historicalDense) : lexical;
          const relevance = 0.55 * lexical + 0.45 * semantic;
          longTerm += signal.weight * Math.max(relevance, creatorMatch); longWeight += signal.weight;
          semanticTotal += signal.weight * semantic; semanticWeight += signal.weight;
          if (sameCreator) creatorAffinity += signal.weight;
        }
        for (const signal of skippedVectors) negative += signal.weight * cosine(titleVec, signal.vector);
        const semanticTagSimilarity = semanticWeight ? semanticTotal / semanticWeight : 0;
        creatorAffinity = longWeight ? Math.min(1, creatorAffinity / longWeight) : 0;
        const queryLexical = queryLexicalVector ? cosine(titleVec, queryLexicalVector) : 0;
        const querySemantic = queryVector && candidateDense ? denseCosine(candidateDense, queryVector) : queryLexical;
        longTerm = longWeight ? Math.min(1, longTerm / Math.max(1, Math.sqrt(longWeight))) : 0;
        let momentum = 0, currentMomentum = 0, sequenceMomentum = 0;
        if (current && surface === "up_next") {
          const currentDense = semanticVectors[videoId(current)];
          const currentSimilarity = candidateDense && currentDense ? denseCosine(candidateDense, currentDense) : cosine(titleVec, currentVector);
          currentMomentum = currentSimilarity * 0.65 + (creator && creator === creatorId(current) ? 0.35 : 0);
        }
        if (sessionVectors.length) {
          let norm = 0, total = 0;
          for (let j = 0; j < session.length; j++) {
            const event = this.profile.session[this.profile.session.length - session.length + j];
            const decay = Math.exp(-(session.length - 1 - j) / 3);
            const sessionDense = semanticVectors[videoId(session[j])];
            const similarity = candidateDense && sessionDense ? denseCosine(candidateDense, sessionDense)
              : cosine(vectors[i], vectorize([session[j], item])[0]);
            const positiveAction = ["heartbeat", "complete", "like", "click"].includes(event?.type);
            total += (positiveAction ? 1 : -0.9) * similarity * decay; norm += decay;
          }
          sequenceMomentum = Math.max(0, Math.min(1, norm ? total / norm : 0));
        }
        momentum = surface === "up_next"
          ? Math.max(0, Math.min(1, currentMomentum * 0.75 + sequenceMomentum * 0.25))
          : sequenceMomentum;
        const historyRows = (history || []).filter(h => String(h.videoId || h.id) === id);
        const satisfactionFromHistory = historyRows.reduce((sum, h) => {
          const duration = Number(h.duration || h.durationSec || 0), position = Number(h.lastPosition || h.position || 0);
          const retention = duration ? Math.min(1, position / duration) : (h.completed ? 1 : 0.35);
          return sum + (h.completed ? 0.55 : 0) + retention * 0.35 + (Number(h.likeCount || 0) > 0 ? 0.35 : 0);
        }, 0);
        const repeatWatches = this.profile.events.filter(event => event.videoId === id && ["heartbeat", "complete"].includes(event.type)).length;
        const satisfaction = Math.max(-1, Math.min(1, satisfactionFromHistory + Math.max(0, repeatWatches - 1) * 0.07 - negative * 0.24));
        const publishedAt = Date.parse(item.publishedAt || item.published || item.uploadedAt || "");
        const freshness = item.isNew || item.freshness ? 1 : Number.isFinite(publishedAt)
          ? Math.exp(-Math.max(0, this.clock() - publishedAt) / (24 * DAY * 24)) : 0.4;
        const unwatched = watched.has(id) ? 0 : 1;
        const posterior = this.profile.beta[id] || { alpha: 1, beta: 1 };
        const posteriorMass = Math.max(2, Number(posterior.alpha) + Number(posterior.beta));
        const posteriorMean = Math.max(0, Math.min(1, Number(posterior.alpha) / posteriorMass));
        const uncertainty = 1 / Math.sqrt(posteriorMass);
        // Use a deterministic posterior estimate so rerenders never reshuffle a feed just due to RNG.
        const exploration = (0.65 * unwatched + 0.35 * freshness) * (0.72 * posteriorMean + 0.28 * uncertainty)
          / Math.sqrt(1 + Math.max(0, Number(exposure[id]) || 0) * 0.35);
        const creatorNovelty = creator && !positiveVectors.some(signal => creatorId(signal.item) === creator) ? 1 : 0;
        const novelty = unwatched * Math.max(0, Math.min(1, 0.45 * creatorNovelty + 0.55 * (1 - Math.max(longTerm, creatorAffinity))));
        const popularity = popularityById.get(id) ?? 0.35;
        const durationSec = Math.max(0, Number(item.durationSec || item.duration) || 0);
        const durationSimilarity = preferredDuration && durationSec
          ? Math.exp(-Math.abs(Math.log(durationSec / preferredDuration)) / 1.2) : 0.5;
        const durationFit = 0.5 * (1 - durationConfidence) + durationSimilarity * durationConfidence;
        const impressionFatigue = surface === "home" ? (ignoredImpressions.get(id) || 0) : 0;
        const sourceName = String(item.candidateSource || item.sourceLabel || item.source || "Discovery Feed");
        const microTopic = normalizedText((item.topicTags || item.tags || []).slice?.(0, 2).join(" ") || item.title || "").split(" ").filter(Boolean).slice(0, 2).join(" ");
        const affinityFreshnessBoost = surface === "home" && creatorAffinity > 0.2 && freshness > 0.45 ? 0.045 * creatorAffinity * freshness : 0;
        const explicitNegative = allIds.has(id) || blocked.has(creator);
        const queryRelevance = Math.max(0, Math.min(1, 0.55 * queryLexical + 0.45 * querySemantic));
        const satisfactionBoost = Math.max(-1, Math.min(1, satisfaction + (signals.liked.has(id) ? 0.45 : 0)));
        const topMatchedSignals = positiveVectors.map(signal => ({
          label: signal.item.topicTags?.length ? `${signal.item.title || "Watched video"} · transcript topics` : signal.item.title || signal.item.channel || "Watched interest",
          similarity: Math.max(cosine(titleVec, signal.vector), creator && creator === creatorId(signal.item) ? 0.35 : 0),
          type: creator && creator === creatorId(signal.item) ? "creator" : signal.item.topicTags?.length ? "watched transcript" : "topic"
        })).filter(signal => signal.similarity > 0.05).sort((a, b) => b.similarity - a.similarity).slice(0, 3);
        if (queryText && queryRelevance > 0.05) topMatchedSignals.unshift({ label: String(queryText).slice(0, 100), similarity: queryRelevance, type: "search query" });
        const breakdown = {
          semanticTagSimilarity: Number((semanticWeight ? semanticTagSimilarity : Math.max(querySemantic, queryLexical)).toFixed(4)),
          lexicalQueryRelevance: Number(queryLexical.toFixed(4)),
          semanticQueryRelevance: Number(querySemantic.toFixed(4)),
          sessionMomentum: Number(momentum.toFixed(4)),
          creatorAffinity: Number(creatorAffinity.toFixed(4)),
          satisfactionBoost: Number(satisfactionBoost.toFixed(4)),
          thompsonExplorationBonus: Number(exploration.toFixed(4)),
          freshness: Number(freshness.toFixed(4)),
          popularity: Number(popularity.toFixed(4)),
          durationFit: Number(durationFit.toFixed(4)),
          novelty: Number(novelty.toFixed(4)),
          impressionFatigue: Number(impressionFatigue.toFixed(4)),
          candidateSource: sourceName,
          affinityFreshnessBoost: Number(affinityFreshnessBoost.toFixed(4)),
          personalizationConfidence: Number((1 - Math.exp(-positiveVectors.length / 6)).toFixed(4)),
          negativeFeedbackPenalty: Number(Math.min(0.75, negative * 0.16).toFixed(4)),
          topMatchedSignals
        };
        let score = weights.content * (surface === "up_next" ? momentum : semanticTagSimilarity)
          + weights.longTerm * longTerm + weights.session * momentum
          + weights.satisfaction * satisfactionBoost + weights.exploration * exploration
          + weights.creator * creatorAffinity + weights.query * queryRelevance
          + weights.freshness * freshness + weights.popularity * popularity
          + weights.durationFit * durationFit + weights.novelty * novelty + affinityFreshnessBoost
          - Math.min(0.75, negative * 0.16) - impressionFatigue * 0.12;
        if (explicitNegative) score = -Infinity;
        return { item, id, creator, score, exploration, watched: watched.has(id), index: i, microTopic, momentum, longTerm, breakdown };
      }).sort((a, b) => b.score - a.score || a.index - b.index);
      const selected = [], creatorCounts = new Map(), pool = [...scored];
      const diversityWeight = surface === "search" ? 0.035 : surface === "up_next" ? 0.095 : 0.085;
      while (pool.length && selected.length < items.length) {
        let bestIndex = -1, bestScore = -Infinity;
        for (let i = 0; i < pool.length; i++) {
          const row = pool[i];
          if (allIds.has(row.id) || blocked.has(row.creator)) continue;
          let zoneScore = row.score;
          if (surface === "up_next") {
            const zone = selected.length < 3 ? "continuation" : selected.length < 7 ? "favorites" : "exploration";
            zoneScore += zone === "continuation" ? row.momentum * 0.22
              : zone === "favorites" ? row.longTerm * 0.20 + row.breakdown.creatorAffinity * 0.12
                : row.exploration * 0.18 + row.breakdown.novelty * 0.12;
          }
          const maxRedundancy = selected.reduce((max, chosen) => Math.max(max,
            Math.max(cosine(row.vector, chosen.vector),
              semanticVectors[row.id] && semanticVectors[chosen.id] ? denseCosine(semanticVectors[row.id], semanticVectors[chosen.id]) : 0)), 0);
          const creatorCount = row.creator ? creatorCounts.get(row.creator) || 0 : 0;
          const creatorPenalty = creatorCount ? Math.min(surface === "up_next" ? 0.45 : 0.12, creatorCount * (surface === "up_next" ? 0.45 : selected.length < 8 ? 0.12 : 0.04)) : 0;
          const redundancyPenalty = maxRedundancy * diversityWeight * (selected.length < 8 ? 1 : 0.55);
          let pacingPenalty = 0;
          if (surface === "home" && row.microTopic && selected.length >= 2 && selected.slice(-2).every(chosen => chosen.microTopic === row.microTopic)) pacingPenalty = 0.14;
          const adjusted = zoneScore - creatorPenalty - redundancyPenalty - pacingPenalty;
          if (adjusted > bestScore) { bestScore = adjusted; bestIndex = i; row.breakdown.diversityPenalty = Number((creatorPenalty + redundancyPenalty + pacingPenalty).toFixed(4)); }
        }
        if (bestIndex < 0) break;
        const row = pool.splice(bestIndex, 1)[0]; row.finalScore = bestScore; selected.push(row);
        if (row.creator) creatorCounts.set(row.creator, (creatorCounts.get(row.creator) || 0) + 1);
      }
      return selected.map(row => ({ ...row.item, recommendationScore: row.finalScore ?? row.score, recommendationExploration: row.exploration,
        recommendationSurface: surface, recommendationBreakdown: row.breakdown }));
    }
    async recordTranscriptTopics(item, cues, { source = "captions" } = {}) {
      await this.ready;
      const id = videoId(item);
      if (!id || !Array.isArray(cues) || !cues.length) return [];
      const ignored = new Set(["about", "after", "again", "also", "because", "been", "before", "being", "could", "from", "have", "into", "just", "more", "other", "over", "really", "should", "some", "than", "that", "their", "there", "these", "they", "this", "those", "through", "very", "what", "when", "where", "which", "while", "with", "would", "your"]);
      const counts = new Map();
      for (const cue of cues.slice(0, 12000)) {
        const text = typeof cue === "string" ? cue : cue?.text;
        for (const word of normalizedText(text).split(/\s+/)) {
          if (word.length >= 4 && !ignored.has(word) && !/^\d+$/.test(word)) counts.set(word, (counts.get(word) || 0) + 1);
        }
      }
      const topics = [...counts].filter(([, count]) => count >= 2).sort((a, b) => b[1] - a[1]).slice(0, 40).map(([word]) => word);
      if (!topics.length) return [];
      const previous = this.profile.catalog[id] || {};
      this.profile.catalog[id] = { ...previous, ...item, id, topicTags: [...new Set([...(previous.topicTags || []), ...topics])].slice(0, 80),
        transcriptTopicSource: String(source).slice(0, 40), transcriptTopicsUpdatedAt: this.clock() };
      await this.persist();
      return topics;
    }
    async importTakeoutSignals(data = {}) {
      await this.ready;
      let imported = 0;
      const importedEvents = (this.profile.events || []).filter(event => event.surface === "takeout_import");
      const seen = new Set(importedEvents.map(event => `${event.type}:${event.videoId}:${event.at}`));
      const seenWithoutSourceTime = new Set(importedEvents.map(event => `${event.type}:${event.videoId}`));
      const insert = (type, item, details = {}) => {
        const id = videoId(item); if (!id || imported >= 10000) return;
        const at = Number(details.timestamp) || 0, key = `${type}:${id}:${at}`;
        if (seen.has(key) || (!at && seenWithoutSourceTime.has(`${type}:${id}`))) return;
        seen.add(key); seenWithoutSourceTime.add(`${type}:${id}`);
        this.recordReady(type, item, { ...details, timestamp: at || this.clock(), surface: "takeout_import", persist: false });
        imported++;
      };
      const feed = (rows, type, defaultSeconds = 0) => {
        for (const row of (rows || []).slice(0, 10000)) insert(type, row, { timestamp: Number(row.at || row.lastWatched), watchSeconds: Math.max(defaultSeconds, Number(row.watchSeconds) || 0) });
      };
      feed(data.history, "heartbeat");
      feed(data.children, "heartbeat");
      feed(data.music, "heartbeat", 25);
      feed(data.likes, "like");
      feed(data.later, "click");
      feed(data.videos, "click");
      feed(data.videoMetadata, "click");
      feed(data.playables, "click");
      for (const playlist of (data.playlists || []).slice(0, 5000)) feed(playlist.videos || [], "click");
      for (const row of [...(data.comments || []), ...(data.liveChats || [])].slice(0, 10000)) if (row.video?.id) insert("click", row.video, { timestamp: Number(row.at) });
      for (const row of (data.searches || []).slice(0, 500)) {
        const query = String(row.query || "").trim().slice(0, 160); if (!query) continue;
        const key = normalizedText(query);
        if (!(this.profile.searches || []).some(existing => normalizedText(existing.query) === key)) this.profile.searches.unshift({ query, at: Number(row.at) || this.clock() });
      }
      this.profile.searches = (this.profile.searches || []).slice(0, 60);
      for (const channel of (data.channels || []).slice(0, 5000)) {
        const channelId = String(channel.channelId || channel.id || "").trim();
        const title = String(channel.title || channel.channel || "").trim();
        if (!channelId && !title) continue;
        const id = `takeout-channel:${channelId || normalizedText(title)}`;
        insert("subscribe", { id, title: title || channelId, channel: title || channelId, channelId });
      }
      await this.persist();
      return { importedSignals: imported };
    }
    getProfile() { return safeClone(this.profile); }
  }

  return { BrowserProfileStore, BrowserSemanticProvider, PortableRecommendationEngine, cosine, denseCosine, tokensFor, mergeCandidateSources,
    constants: { DB_NAME, STORE_NAME, SEMANTIC_STORE, PROFILE_LOCAL_KEY, MAX_EVENTS, SESSION_LIMIT } };
});
