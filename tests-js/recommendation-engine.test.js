const test = require('node:test');
const assert = require('node:assert/strict');
const { BrowserProfileStore, PortableRecommendationEngine } = require('../recommendation-engine.js');

function localStorageMock() {
  const values = new Map();
  return { getItem: key => values.has(key) ? values.get(key) : null,
    setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) };
}
function indexedDBMock() {
  const stores = new Map();
  let created = false;
  return { open() {
    const request = {};
    setImmediate(() => {
      if (!created) {
        created = true;
        request.result = { objectStoreNames: { contains: name => stores.has(name) },
          createObjectStore: name => { stores.set(name, new Map()); },
          transaction(name) {
            const tx = { error: null };
            tx.objectStore = () => ({
              get(key) { const getRequest = {}; setImmediate(() => { getRequest.result = stores.get(name).get(key); getRequest.onsuccess?.(); }); return getRequest; },
              put(value, key) { stores.get(name).set(key, structuredClone(value)); setImmediate(() => tx.oncomplete?.()); }
            });
            return tx;
          }
        };
        request.onupgradeneeded?.();
      }
      if (!request.result) request.result = {
        objectStoreNames: { contains: name => stores.has(name) },
        createObjectStore: name => { stores.set(name, new Map()); },
        transaction(name) {
          const tx = { error: null };
          tx.objectStore = () => ({
            get(key) { const getRequest = {}; setImmediate(() => { getRequest.result = stores.get(name).get(key); getRequest.onsuccess?.(); }); return getRequest; },
            put(value, key) { stores.get(name).set(key, structuredClone(value)); setImmediate(() => tx.oncomplete?.()); }
          });
          return tx;
        }
      };
      request.onsuccess?.();
    });
    return request;
  } };
}

const video = (id, title, channelId = '') => ({ id, title, channel: channelId || 'Creator', channelId, tags: title.toLowerCase().split(' ') });

test('Home follows long-term taste while Up Next follows the current video', async () => {
  const engine = new PortableRecommendationEngine({ random: () => 0.5 });
  await engine.ready;
  const music = video('music-1', 'Acoustic guitar folk music', 'music-creator');
  const candidates = [video('music-next', 'Folk guitar song live', 'music-creator'),
    video('space-next', 'Space telescope galaxies astronomy', 'science-creator'),
    video('space-current', 'Space telescope galaxies astronomy', 'science-creator')];
  await engine.record('complete', music, { watchSeconds: 240 });
  const home = engine.rank(candidates, { surface: 'home' });
  const upNext = engine.rank(candidates, { surface: 'up_next', currentVideoId: 'space-current' });
  assert.equal(home[0].id, 'music-next');
  assert.equal(upNext[0].id, 'space-next');
});

test('recommended surface ranks with its own personalized exploration profile', async () => {
  const engine = new PortableRecommendationEngine({ random: () => 0.5 });
  await engine.ready;
  const history = [{ videoId: 'watched-space', title: 'NASA space telescope galaxy documentary', channel: 'Science', lastWatched: Date.now() - 10000, watchCount: 3, totalWatchSeconds: 300, completed: true }];
  const results = engine.rank([
    video('space-match', 'NASA space telescope galaxies documentary', 'Science'),
    video('fresh-topic', 'Beginner woodworking hand tools guide', 'Maker'),
    video('viral', 'Top viral prank challenge', 'BigCreator')
  ], { surface: 'recommended', history });
  assert.equal(results[0].id, 'space-match');
  assert.equal(results[0].recommendationSurface, 'recommended');
  assert.ok(results.every(row => row.recommendationBreakdown.thompsonExplorationBonus >= 0));
});

test('short hover previews are recorded as low-confidence positive recommendation signals', async () => {
  const engine = new PortableRecommendationEngine({ random: () => 0.5 });
  await engine.ready;
  const previewed = video('previewed-video', 'Acoustic guitar folk music tutorial', 'preview-creator');
  await engine.record('preview', previewed, { watchSeconds: 2.5, surface: 'hover_preview' });
  assert.equal(engine.getProfile().events.at(-1).watchSeconds, 2.5);
  assert.equal(engine.getProfile().events.at(-1).surface, 'hover_preview');
  const results = engine.rank([
    video('match-preview', 'Acoustic guitar folk song lesson', 'preview-creator'),
    video('unrelated-preview', 'Deep sea submarines and coral reefs', 'ocean-creator')
  ], { surface: 'home' });
  assert.equal(results[0].id, 'match-preview');
});

test('completed or explicitly skipped videos are excluded from recommendation results', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: localStorageMock() }), random: () => 0.5 });
  await engine.ready;
  await engine.record('complete', video('finished', 'Completed topic', 'A'));
  await engine.record('skip', video('skipped', 'Skipped topic', 'B'));
  const results = engine.rank([
    video('finished', 'Completed topic', 'A'),
    video('skipped', 'Skipped topic', 'B'),
    video('almost', 'Almost finished topic', 'D'),
    video('fresh', 'Fresh unrelated topic', 'C')
  ], { history: [{ videoId: 'almost', title: 'Almost finished topic', duration: 100, lastPosition: 96 }] });
  assert.deepEqual(results.map(item => item.id), ['fresh']);
});

test('negative feedback suppresses the video and its channel', async () => {
  const engine = new PortableRecommendationEngine({ random: () => 0.5 });
  await engine.ready;
  const blocked = video('blocked', 'Travel guide Iceland', 'blocked-channel');
  const options = [blocked, video('other', 'Cooking pasta recipe', 'other-channel')];
  await engine.record('not_interested', blocked);
  await engine.record('dont_recommend_channel', blocked);
  const result = engine.rank(options, { surface: 'home' });
  assert.deepEqual(result.map(row => row.id), ['other']);
});

test('profile persists in IndexedDB and falls back to localStorage', async () => {
  const env = { indexedDB: indexedDBMock(), localStorage: localStorageMock() };
  const store = new BrowserProfileStore(env);
  const first = new PortableRecommendationEngine({ store, random: () => 0.5 });
  await first.ready;
  await first.record('complete', video('real-youtube-id', 'Documentary oceans'), { watchSeconds: 900, slotPosition: 2 });
  await store.writeEmbeddings({ 'real-youtube-id': [0.25, 0.75] });
  assert.deepEqual(await store.readEmbeddings(['real-youtube-id']), { 'real-youtube-id': [0.25, 0.75] });
  const second = new PortableRecommendationEngine({ store, random: () => 0.5 });
  await second.ready;
  assert.equal(second.getProfile().events.at(-1).videoId, 'real-youtube-id');
  assert.equal(second.getProfile().events.at(-1).watchSeconds, 900);

  const fallbackStore = new BrowserProfileStore({ localStorage: env.localStorage });
  const fallbackEngine = new PortableRecommendationEngine({ store: fallbackStore, random: () => 0.5 });
  await fallbackEngine.ready;
  await fallbackEngine.record('like', video('fallback-id', 'Saved profile tag'));
  const reload = new PortableRecommendationEngine({ store: fallbackStore, random: () => 0.5 });
  await reload.ready;
  assert.ok(reload.getProfile().likes.includes('fallback-id'));
});
