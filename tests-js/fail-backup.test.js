const test = require('node:test');
const assert = require('node:assert/strict');
const { makeStoredZip, readStoredZipJson, validatePayload } = require('../fail-backup.js');
const payload = (version=1) => ({format:'YT-WATCHER-FAIL',version,stores:{library:[{key:'history',value:[{videoId:'abc'}]}]},localStorage:{}});
const file = async blob => ({ arrayBuffer: () => blob.arrayBuffer() });
test('stored ZIP round trips legacy and versioned recommendation data', async () => {
  for (const data of [payload(), {...payload(2), recommendationData:{schemaVersion:1,profile:{version:1}}}]) {
    const zip = makeStoredZip('watcher-full-backup.json', JSON.stringify(data));
    assert.equal(validatePayload(await readStoredZipJson(await file(zip))).version, data.version);
  }
});
test('corrupt ZIP data fails its CRC check', async () => {
  const blob = makeStoredZip('watcher-full-backup.json', JSON.stringify(payload()));
  const bytes = new Uint8Array(await blob.arrayBuffer()); bytes[55] ^= 0xff;
  await assert.rejects(readStoredZipJson({arrayBuffer:async()=>bytes.buffer}), /CRC|JSON/);
});
test('rejects missing/incomplete payload schema', () => {
  assert.throws(() => validatePayload({format:'YT-WATCHER-FAIL',version:1}), /database section/);
  assert.throws(() => validatePayload({...payload(2)}), /Recommendation data/);
});
