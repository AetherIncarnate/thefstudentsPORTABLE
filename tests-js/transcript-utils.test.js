const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCaptionText, dedupeCues } = require('../transcript-utils.js');

test('caption parsing removes overlapping duplicate cues but keeps later repeats', () => {
  const vtt = `WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello world\n\n00:00:02.500 --> 00:00:04.000\nhello   world\n\n00:00:08.000 --> 00:00:09.000\nHello world`;
  const cues = parseCaptionText(vtt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].end, 4);
  assert.equal(cues[1].start, 8);
});

test('deduplicates same-time repeated cues from merged caption sources', () => {
  const rows = dedupeCues([
    { start: 4, end: 6, text: 'Duplicate line' },
    { start: 4.1, end: 6.2, text: ' duplicate  line ' },
    { start: 7, end: 8, text: 'Next line' }
  ]);
  assert.deepEqual(rows.map(row => row.text), ['Duplicate line', 'Next line']);
});
