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
