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
