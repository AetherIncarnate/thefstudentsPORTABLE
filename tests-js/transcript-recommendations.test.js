const test = require('node:test');
const assert = require('node:assert/strict');
const { BrowserProfileStore, PortableRecommendationEngine } = require('../recommendation-engine.js');
const storage = { getItem: () => null, setItem() {} };

test('topics extracted from an actual watched transcript influence ranking and are explainable', async () => {
  const engine = new PortableRecommendationEngine({ store: new BrowserProfileStore({ localStorage: storage }), random: () => 0.5 });
  await engine.ready;
  const watched = { id: 'watched-1', title: 'A quiet travel film', channel: 'Field Notes' };
  await engine.record('complete', watched, { watchSeconds: 500 });
  const topics = await engine.recordTranscriptTopics(watched, [
    { text: 'Today we explore alpine glaciers and mountain climate.' },
    { text: 'The alpine glaciers are shrinking as mountain climate changes.' },
    { text: 'This documentary visits a coastal village.' }
  ], { source: 'captions' });
  assert.ok(topics.includes('alpine'));
  const ranked = engine.rank([
    { id: 'match', title: 'Alpine glaciers and mountain climate research', channel: 'Science' },
    { id: 'other', title: 'Coastal cooking and village recipes', channel: 'Food' }
  ], { history: [{ videoId: watched.id, title: watched.title }] });
  assert.equal(ranked[0].id, 'match');
  assert.ok(ranked[0].recommendationBreakdown.topMatchedSignals.some(signal => signal.type === 'watched transcript'));
});
