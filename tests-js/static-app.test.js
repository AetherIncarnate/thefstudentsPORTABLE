const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');

test('static HTML loads the local recommender and does not call recommendation APIs', () => {
  assert.match(html, /<script src="recommendation-engine\.js"><\/script>/);
  assert.ok(fs.existsSync(require.resolve('../embedding-worker.js')));
  assert.doesNotMatch(html, /\/recommend(?:\?|"|`|\/)/);
  assert.doesNotMatch(html, /\/events(?:\?|"|`|\/)/);
  assert.doesNotMatch(html, /RECOMMENDER_API_BASE|recommenderNumericId/);
});
