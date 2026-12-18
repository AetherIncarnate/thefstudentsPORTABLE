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
  const DB_VERSION = 1;
  const STORE_NAME = "profile";
  const PROFILE_KEY = "v1";
  const PROFILE_LOCAL_KEY = "thefstudents.recommendations.profile.v1";
  const MAX_EVENTS = 3000;
  const SESSION_LIMIT = 10;
  const DAY = 86400000;

  function emptyProfile() {
    return { version: 1, catalog: {}, events: [], impressions: {}, beta: {}, session: [],
      notInterested: [], disliked: [], blockedCreators: [], likes: [], updatedAt: Date.now() };
  }
  function safeClone(value) { return JSON.parse(JSON.stringify(value)); }
  function normalizedText(value) {
    return String(value || "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  }
  function tokensFor(item) {
    const text = normalizedText([item.title, item.name, item.channel, item.creator, item.description,
      ...(Array.isArray(item.tags) ? item.tags : []), ...(Array.isArray(item.topicTags) ? item.topicTags : [])].join(" "));
    const words = text.split(/\s+/).filter(Boolean);
    const result = [...words];
    for (let i = 0; i < words.length - 1; i++) result.push(`${words[i]}_${words[i + 1]}`);
    // Character trigrams make title matching resilient to punctuation and variants.
    const compact = `  ${text}  `;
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
  function creatorId(item) { return String(item.channelId || item.creatorId || item.channel || item.creator || "").trim().toLowerCase(); }
  function videoId(item) { return String(item.id || item.videoId || "").trim(); }
  function validItem(item) { return item && videoId(item) && (item.title || item.name || item.channel || item.tags); }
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

  class BrowserProfileStore {
    constructor(environment = globalThis) { this.env = environment; this.dbPromise = null; }
    open() {
      if (!this.env.indexedDB) return Promise.reject(new Error("IndexedDB unavailable"));
      if (!this.dbPromise) this.dbPromise = new Promise((resolve, reject) => {
        const request = this.env.indexedDB.open(DB_NAME, DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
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
  }

  class PortableRecommendationEngine {
    constructor({ store = new BrowserProfileStore(), random = Math.random, clock = Date.now } = {}) {
      this.store = store; this.random = random; this.clock = clock; this.profile = emptyProfile();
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
          (Number(details.watchSeconds) || 0) / Math.max(1, Number(item.durationSec || item.duration || details.durationSeconds) || 0))) };
      this.profile.events.push(event);
      if (this.profile.events.length > MAX_EVENTS) this.profile.events.splice(0, this.profile.events.length - MAX_EVENTS);
      if (type === "impression") this.profile.impressions[id] = (this.profile.impressions[id] || 0) + 1;
      if (type === "not_interested") this.profile.notInterested = [...new Set([...this.profile.notInterested, id])];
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
      return this.persist();
    }
    reward(id, creator, reward) {
      const keys = [String(id), creator && `creator:${creator}`].filter(Boolean);
      for (const key of keys) {
        const posterior = this.profile.beta[key] || (this.profile.beta[key] = { alpha: 1, beta: 1 });
        posterior.alpha += reward; posterior.beta += 1 - reward;
      }
    }
    exportProfile() { return JSON.stringify({ app: "thefstudents-portable-recommendations", ...safeClone(this.profile) }, null, 2); }
    async importProfile(raw) {
      const data = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (!data || data.version !== 1 || data.app && data.app !== "thefstudents-portable-recommendations") throw new Error("Unsupported recommendation profile format");
      const next = { ...emptyProfile(), ...data };
      next.events = Array.isArray(next.events) ? next.events.slice(-MAX_EVENTS) : [];
      next.session = Array.isArray(next.session) ? next.session.slice(-SESSION_LIMIT) : [];
      this.profile = next; await this.persist(); return this.profile;
    }
    _pastSignals(extra = {}) {
      const now = this.clock(), positive = [], skipped = [], liked = new Set([...this.profile.likes, ...(extra.likes || []).map(value => String(typeof value === "object" ? value.videoId || value.id || "" : value))]);
      for (const event of this.profile.events) {
        const ageDays = Math.max(0, (now - event.at) / DAY);
        const decay = Math.exp(-ageDays / 30);
        const item = this.profile.catalog[event.videoId];
        if (!item) continue;
        if (["heartbeat", "complete", "like", "click"].includes(event.type)) positive.push({ item, weight: decay * Math.max(0.08, Math.min(1.5, event.watchSeconds / 45 || 0.2)) });
        if (["skip", "bounce", "not_interested"].includes(event.type)) skipped.push({ item, weight: decay * (event.type === "not_interested" ? 2.5 : 0.9) });
      }
      for (const h of extra.history || []) {
        const item = { ...h, id: h.videoId || h.id, title: h.title || h.name, channel: h.channel, channelId: h.channelId };
        if (!validItem(item)) continue;
        const elapsed = Math.max(0, now - (h.updatedAt || h.lastWatchedAt || now));
        positive.push({ item, weight: Math.exp(-elapsed / (30 * DAY)) * Math.max(0.1, Math.min(1.5, Number(h.lastPosition || h.watchSeconds || 30) / Math.max(20, Number(h.duration || 120)))) });
      }
      return { positive, skipped, liked, now };
    }
    rank(candidates, { surface = "home", currentVideoId = null, history = [], likes = [], disliked = [], notInterested = [], blockedCreators = [] } = {}) {
      const items = (candidates || []).filter(validItem);
      if (!items.length) return [];
      this.remember(items);
      const signals = this._pastSignals({ history, likes });
      const vectors = vectorize(items);
      const positiveVectors = signals.positive.map(signal => ({ ...signal, vector: vectorize([signal.item])[0] }));
      const skippedVectors = signals.skipped.map(signal => ({ ...signal, vector: vectorize([signal.item])[0] }));
      const allIds = new Set([...(notInterested || []).map(String), ...(disliked || []).map(String), ...this.profile.notInterested, ...this.profile.disliked]);
      const blocked = new Set([...(blockedCreators || []).map(creatorId), ...this.profile.blockedCreators]);
      const session = this.profile.session.slice(-SESSION_LIMIT).map(e => this.profile.catalog[e.videoId]).filter(Boolean);
      const current = items.find(x => videoId(x) === String(currentVideoId)) || this.profile.catalog[String(currentVideoId)];
      const currentVector = current ? vectorize([current, ...items])[0] : null;
      const sessionVectors = session.length ? vectorize([...session, ...items]).slice(0, session.length) : [];
      const weights = surface === "up_next"
        ? { content: 0.38, longTerm: 0.14, session: 0.30, satisfaction: 0.12, exploration: 0.06 }
        : { content: 0.14, longTerm: 0.39, session: 0.18, satisfaction: 0.17, exploration: 0.12 };
      const watched = new Set([...(history || []).map(x => String(x.videoId || x.id)), ...this.profile.events.filter(e => e.type === "heartbeat" || e.type === "complete").map(e => e.videoId)]);
      const exposure = this.profile.impressions;
      const scored = items.map((item, i) => {
        const id = videoId(item), creator = creatorId(item), titleVec = vectors[i];
        let longTerm = 0, longWeight = 0, negative = 0;
        for (const signal of positiveVectors) { const sim = cosine(titleVec, signal.vector); const creatorMatch = creator && creator === creatorId(signal.item) ? 0.35 : 0; const amount = signal.weight * Math.max(sim, creatorMatch); longTerm += amount; longWeight += signal.weight; }
        for (const signal of skippedVectors) negative += signal.weight * cosine(titleVec, signal.vector);
        longTerm = longWeight ? Math.min(1, longTerm / Math.max(1, Math.sqrt(longWeight))) : 0;
        let momentum = 0, currentMomentum = 0, sequenceMomentum = 0;
        if (current && surface === "up_next") currentMomentum = cosine(titleVec, currentVector) * 0.65 + (creator && creator === creatorId(current) ? 0.35 : 0);
        if (sessionVectors.length) {
          const offset = session.length;
          let norm = 0, total = 0;
          for (let j = 0; j < session.length; j++) {
            const event = this.profile.session[this.profile.session.length - session.length + j];
            const decay = Math.exp(-(session.length - 1 - j) / 3);
            const similarity = cosine(vectors[i], vectorize([session[j], item])[0]);
            const positiveAction = ["heartbeat", "complete", "like", "click"].includes(event?.type);
            total += (positiveAction ? 1 : -0.9) * similarity * decay; norm += decay;
          }
          sequenceMomentum = Math.max(0, Math.min(1, norm ? total / norm : 0));
        }
        momentum = surface === "up_next"
          ? Math.max(0, Math.min(1, currentMomentum * 0.75 + sequenceMomentum * 0.25))
          : sequenceMomentum;
        const historyRows = (history || []).filter(h => String(h.videoId || h.id) === id);
        const satisfied = historyRows.reduce((a, h) => a + (h.completed ? 1 : 0) + (Number(h.likeCount || 0) > 0 ? 0.5 : 0), 0);
        const repeatWatches = this.profile.events.filter(event => event.videoId === id && ["heartbeat", "complete"].includes(event.type)).length;
        const satisfaction = Math.max(-1, Math.min(1, satisfied * 0.15 + Math.max(0, repeatWatches - 1) * 0.04 - negative * 0.20));
        const publishedAt = Date.parse(item.publishedAt || item.published || item.uploadedAt || "");
        const recent = item.isNew || item.freshness ? 1 : Number.isFinite(publishedAt)
          ? Math.max(0, Math.min(1, 1 - Math.max(0, this.clock() - publishedAt) / (14 * DAY))) : 0;
        const unwatched = watched.has(id) ? 0 : 1;
        const posterior = this.profile.beta[id] || { alpha: 1, beta: 1 };
        const bandit = betaSample(posterior.alpha, posterior.beta, this.random);
        const exploration = (0.65 * unwatched + 0.35 * recent) * (0.7 * bandit + 0.3 / Math.sqrt(1 + (exposure[id] || 0)));
        const explicitNegative = allIds.has(id) || blocked.has(creator);
        let score = weights.content * (surface === "up_next" ? momentum : longTerm)
          + weights.longTerm * longTerm + weights.session * momentum
          + weights.satisfaction * satisfaction + weights.exploration * exploration
          - Math.min(0.65, negative * 0.12);
        if (signals.liked.has(id)) score += 0.16;
        if (explicitNegative) score = -Infinity;
        return { item, id, creator, score, exploration, watched: watched.has(id), index: i };
      }).sort((a, b) => b.score - a.score || a.index - b.index);
      const selected = [], creatorCounts = new Map(), pool = [...scored];
      while (pool.length && selected.length < items.length) {
        let ix = pool.findIndex(row => !allIds.has(row.id) && !blocked.has(row.creator)
          && (selected.length >= 20 || !row.creator || (creatorCounts.get(row.creator) || 0) < 2));
        if (ix < 0) ix = pool.findIndex(row => !allIds.has(row.id) && !blocked.has(row.creator));
        if (ix < 0) break;
        const row = pool.splice(ix, 1)[0]; selected.push(row);
        if (row.creator) creatorCounts.set(row.creator, (creatorCounts.get(row.creator) || 0) + 1);
      }
      return selected.map(row => ({ ...row.item, recommendationScore: row.score, recommendationExploration: row.exploration, recommendationSurface: surface }));
    }
    getProfile() { return safeClone(this.profile); }
  }

  return { BrowserProfileStore, PortableRecommendationEngine, cosine, tokensFor,
    constants: { DB_NAME, STORE_NAME, PROFILE_LOCAL_KEY, MAX_EVENTS, SESSION_LIMIT } };
});
