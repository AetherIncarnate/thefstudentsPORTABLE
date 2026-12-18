const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const html = fs.readFileSync(require.resolve('../index.html'), 'utf8');

test('static HTML loads the local recommender and does not call recommendation APIs', () => {
  assert.match(html, /<script src="recommendation-engine\.js"><\/script>/);
  assert.match(html, /<script src="fail-backup\.js"><\/script>/);
  assert.match(html, /<script src="relative-time\.js"><\/script>/);
  assert.match(html, /settings\?\.relativeDates\?React\.createElement\(RelativeTimestamp,\{value:comment\.published\}\)/);
  assert.match(html, /React\.createElement\(RelativeTimestamp,\{value:rel\.published\}\)/);
  assert.match(html, /normalizePublishedIso\(r\.published\?\?r\.publishedText\?\?r\.uploadedDate\?\?r\.uploaded\)/);
  assert.ok(fs.existsSync(require.resolve('../relative-time.js')));
  assert.match(html, /Mark as watched/);
  assert.match(html, /Piped \/ Invidious captions/);
  assert.match(html, /EXTRA_PLAYBACK_INVIDIOUS/);
  assert.match(html, /toggleNativePictureInPicture\(videoElRef\.current\)/);
  assert.match(html, /discovery:v11/);
  assert.match(html, /Array\.isArray\(cached\?\.feed\?\.videos\)/);
  assert.match(html, /comments:v2:/);
  assert.match(html, /fetchVideoCommentsUncached\(\{\.\.\.params,signal:undefined\}\)/);
  assert.match(html, /function jsonRequestCacheTtl\(url\)/);
  assert.match(html, /SHORT_JSON_CACHE\.set\(key,\{at:Date\.now\(\),ttl,data\}\)/);
  assert.match(html, /if\(forceRefresh\)\{JSON_CACHE_EPOCH\+\+;SHORT_JSON_CACHE\.clear\(\);INFLIGHT_JSON\.clear\(\)\}/);
  assert.ok(fs.existsSync(require.resolve('../embedding-worker.js')));
  assert.doesNotMatch(html, /\/recommend(?:\?|"|`|\/)/);
  assert.doesNotMatch(html, /\/events(?:\?|"|`|\/)/);
  assert.doesNotMatch(html, /RECOMMENDER_API_BASE|recommenderNumericId/);
});
