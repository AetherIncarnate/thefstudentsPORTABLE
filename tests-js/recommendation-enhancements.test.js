const test = require('node:test');
const assert = require('node:assert/strict');
const { BrowserProfileStore, PortableRecommendationEngine } = require('../recommendation-engine.js');
const storage = { getItem: () => null, setItem() {} };
const video = (id, title, channelId = '') => ({ id, title, channel: channelId || 'Channel', channelId, tags: title.split(' ') });

test('personalized search combines query relevance and the satisfaction profile', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5 });
  await engine.ready;
  await engine.record('complete', video('watched-car', 'Jaguar car repair engine maintenance', 'garage'), { watchSeconds: 700 });
  const results = engine.rank([
    video('wildlife', 'Jaguar wildlife conservation habitat', 'nature'),
    video('repair', 'Jaguar car repair engine basics', 'garage')
  ], { surface: 'search', queryText: 'jaguar repair' });
  assert.equal(results[0].id, 'repair');
  assert.ok(results[0].recommendationBreakdown.lexicalQueryRelevance > 0);
});

test('interest chips and autocomplete derive topics, creators, and recent searches locally', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5 });
  await engine.ready;
  await engine.record('complete', video('snow', 'Snowboarding powder mountain tutorial', 'Alpine Channel'), { watchSeconds: 500 });
  await engine.recordSearch('snowboard setup guide');
  const chips = engine.getInterestChips();
  assert.ok(chips.some(chip => chip.kind === 'topic' && chip.value.includes('snowboard')));
  assert.ok(chips.some(chip => chip.kind === 'creator' && chip.label === 'Alpine Channel'));
  assert.ok(engine.getAutocompleteSuggestions('snow').some(row => row.query === 'snowboard setup guide'));
});

test('semantic embedding failure falls back to local lexical ranking with score explanations', async () => {
  const provider = { available: true, embed: async () => { throw new Error('CDN or model unavailable'); } };
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5, semanticProvider: provider });
  await engine.ready;
  const results = await engine.rankWithSemantic([
    video('a', 'Ancient history documentary'), video('b', 'Ancient history explained')
  ], { surface: 'search', queryText: 'ancient history' });
  assert.equal(results.length, 2);
  const breakdown = results[0].recommendationBreakdown;
  for (const key of ['semanticTagSimilarity', 'sessionMomentum', 'creatorAffinity', 'satisfactionBoost', 'thompsonExplorationBonus', 'topMatchedSignals']) {
    assert.ok(Object.hasOwn(breakdown, key), `missing ${key}`);
  }
});

test('semantic vectors can bridge keyword gaps when the local model is available', async () => {
  const provider = { available: true, embed: async texts => texts.map(text => /deep ocean sea/i.test(text) || /blue planet waters/i.test(text) ? [1, 0] : [0, 1]) };
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5, semanticProvider: provider });
  await engine.ready;
  await engine.record('complete', video('watched', 'Deep ocean sea documentary'), { watchSeconds: 600 });
  const rows = await engine.rankWithSemantic([
    video('semantic-match', 'Blue planet waters'),
    video('lexical-match', 'Deep ocean documentary')
  ], { surface: 'home' });
  assert.equal(rows[0].id, 'semantic-match');
  assert.ok(rows[0].recommendationBreakdown.semanticTagSimilarity > 0);
});

test('field-aware matching prioritizes title and tags over unrelated description boilerplate', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5 });
  await engine.ready;
  await engine.record('complete', video('watched', 'Sourdough bread baking starter'), { watchSeconds: 800 });
  const rows = engine.rank([
    { ...video('match', 'Sourdough starter troubleshooting'), description: 'A guide to sourdough starters and bread baking.' },
    { ...video('noise', 'Daily city news roundup'), description: 'This video covers sourdough bread baking starter in a brief sponsor mention.' }
  ], { surface: 'home' });
  assert.equal(rows[0].id, 'match');
});

test('up next excludes the current video, deduplicates IDs, and diversifies redundant creators/topics', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5 });
  await engine.ready;
  const rows = engine.rank([
    video('current', 'Acoustic guitar folk live', 'folk-channel'),
    video('one', 'Acoustic guitar folk concert', 'folk-channel'),
    video('one', 'Duplicate acoustic guitar folk concert', 'folk-channel'),
    video('two', 'Folk guitar song performance', 'folk-channel'),
    video('three', 'Beginner pottery wheel tutorial', 'pottery-channel')
  ], { surface: 'up_next', currentVideoId: 'current' });
  assert.equal(rows[0].id, 'one');
  assert.equal(rows.filter(row => row.id === 'one').length, 1);
  assert.equal(rows[1].id, 'three');
  assert.ok(rows.every(row => Number.isFinite(row.recommendationBreakdown.diversityPenalty)));
});

test('quality priors are bounded, deterministic, and visible in recommendation explanations', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.01 });
  await engine.ready;
  const candidates = [
    { ...video('fresh', 'Fresh science discovery', 'science'), views: '25K views', publishedAt: '2026-11-29T00:00:00Z', durationSec: 600 },
    { ...video('popular', 'Popular unrelated entertainment', 'entertainment'), views: 80000000, durationSec: 3600 }
  ];
  const options = { surface: 'home', history: [{ videoId: 'old', duration: 600, lastPosition: 540, completed: true }] };
  const first = engine.rank(candidates, options);
  const second = engine.rank(candidates, options);
  assert.deepEqual(first.map(row => row.id), second.map(row => row.id));
  for (const key of ['freshness', 'popularity', 'durationFit', 'novelty', 'personalizationConfidence', 'diversityPenalty']) {
    assert.ok(Object.hasOwn(first[0].recommendationBreakdown, key), `missing ${key}`);
    assert.ok(Number.isFinite(first[0].recommendationBreakdown[key]));
  }
});

test('optional music exclusion filters high-confidence music formats without hiding adjacent videos', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5 });
  await engine.ready;
  const candidates = [
    { ...video('track', 'Artist - Official Music Video', 'label'), categoryId: '10' },
    video('lesson', 'How to play guitar: beginner lesson', 'teacher'),
    video('review', 'My review of the new album', 'reviewer'),
    video('concert', 'Live concert full performance', 'venue')
  ];
  const filtered = engine.rank(candidates, { surface: 'home', excludeMusic: true });
  assert.deepEqual(filtered.map(row => row.id), ['lesson']);
  assert.equal(engine.rank(candidates, { surface: 'home' }).length, 4);
  assert.equal(engine.rank(candidates, { surface: 'search', excludeMusic: true }).length, 4);
});

test('multi-source candidate merge deduplicates IDs and retains source provenance', () => {
  const { mergeCandidateSources } = require('../recommendation-engine.js');
  const rows = mergeCandidateSources([
    { source: 'Discovery Feed', videos: [video('a', 'Default result'), video('b', 'Shared result')] },
    { source: 'Topic Cluster', videos: [video('b', 'Shared result with richer metadata'), video('c', 'Cluster result')] },
    { source: 'Adjacent Exploration', videos: [video('d', 'Novel result')] }
  ]);
  assert.deepEqual(rows.map(row => row.id), ['a', 'b', 'c', 'd']);
  assert.equal(rows.find(row => row.id === 'b').candidateSource, 'Discovery Feed');
  assert.deepEqual(rows.find(row => row.id === 'b').candidateSources, ['Discovery Feed', 'Topic Cluster']);
});

test('repeated unseen Home impressions progressively reduce score until a click resets fatigue', async () => {
  let now = Date.now();
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5, clock: () => now });
  await engine.ready;
  const item = video('ignored', 'Woodworking cabinet joinery guide', 'maker');
  const baseline = engine.rank([item], { surface: 'home' })[0].recommendationScore;
  for (let i = 0; i < 4; i++) { now += 1000; await engine.record('impression', item, { surface: 'home', slotPosition: i, visibilityRatio: 0.75 }); }
  const fatigued = engine.rank([item], { surface: 'home' })[0];
  assert.ok(fatigued.recommendationBreakdown.impressionFatigue > 0);
  assert.equal(engine.getProfile().events.at(-1).visibilityRatio, 0.75);
  assert.ok(fatigued.recommendationScore < baseline);
  await engine.record('click', item, { surface: 'home' });
  const reset = engine.rank([item], { surface: 'home' })[0];
  assert.equal(reset.recommendationBreakdown.impressionFatigue, 0);
});

test('Up Next favors continuation matches in the first slots and keeps multiple sources', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5 });
  await engine.ready;
  const current = video('now', 'Acoustic guitar folk fingerstyle performance', 'folk');
  const candidates = [
    ...Array.from({ length: 4 }, (_, i) => ({ ...video(`deep-${i}`, `Acoustic guitar folk fingerstyle lesson ${i}`, 'folk'), candidateSource: 'Topic Cluster' })),
    ...Array.from({ length: 4 }, (_, i) => ({ ...video(`new-${i}`, `Independent pottery studio wheel art ${i}`, `maker-${i}`), candidateSource: 'Adjacent Exploration' }))
  ];
  const rows = engine.rank(candidates, { surface: 'up_next', currentVideoId: 'now', currentItem: current });
  assert.ok(rows.slice(0, 3).some(row => row.candidateSource === 'Topic Cluster'));
  assert.ok(rows.slice(0, 7).some(row => row.candidateSource === 'Adjacent Exploration'));
  assert.ok(rows.every(row => Number.isFinite(row.recommendationScore)));
});

test('Takeout watch history and subscriptions become local recommendation signals', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5 });
  await engine.ready;
  const imported = await engine.importTakeoutSignals({
    history: [{ id: 'takeoutvid01', title: 'Astrophotography night sky tutorial', channel: 'Sky Lab', channelId: 'UCsky', at: Date.now(), watchSeconds: 420 }],
    channels: [{ channelId: 'UCscience', title: 'Science Channel' }],
    playlists: [{ name: 'Space', videos: [{ id: 'takeoutvid02', title: 'Deep space telescope images', channelId: 'UCspace' }] }]
  });
  assert.equal(imported.importedSignals, 3);
  assert.ok(engine.getProfile().events.some(event => event.type === 'subscribe'));
  assert.ok(engine.getProfile().events.some(event => event.videoId === 'takeoutvid01' && event.type === 'heartbeat'));
  assert.ok(engine.getInterestChips().some(chip => chip.kind === 'creator' && chip.label === 'Science Channel'));
});

test('new-to-you ranking explains exploration and returns score components', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5 });
  await engine.ready;
  const watched = video('watched-topic', 'Woodworking cabinet joinery', 'wood-shop');
  await engine.record('complete', watched, { watchSeconds: 180 });
  const results = engine.rank([video('adjacent', 'Cabinet making furniture craft', 'maker'), video('other', 'Weather forecast today', 'news')], { surface: 'new_to_you' });
  assert.ok(results[0].recommendationBreakdown.thompsonExplorationBonus > 0);
  assert.ok(results[0].recommendationBreakdown.semanticTagSimilarity >= 0);
  assert.ok(Array.isArray(results[0].recommendationBreakdown.topMatchedSignals));
});
