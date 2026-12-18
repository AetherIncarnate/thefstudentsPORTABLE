const test = require('node:test');
const assert = require('node:assert/strict');
const { normalize, format } = require('../relative-time.js');

const now = Date.UTC(2026, 10, 30, 12, 0, 0);

test('formats sub-minute comment/video ages in seconds', () => {
  assert.equal(format(new Date(now - 42_000).toISOString(), now), '42 seconds ago');
  assert.equal(format(new Date(now - 1_000).toISOString(), now), '1 second ago');
});

test('formats recent ages with hours, minutes, and seconds', () => {
  assert.equal(format(new Date(now - 3_661_000).toISOString(), now), '1 hour 1 minute 1 second ago');
  assert.equal(format(new Date(now - 125_000).toISOString(), now), '2 minutes 5 seconds ago');
});

test('normalizes provider relative-text timestamps before formatting', () => {
  const parsed = normalize('2 hours ago', now);
  assert.equal(Date.parse(parsed), now - 2 * 60 * 60 * 1000);
  assert.equal(format('2 hours ago', now), '2 hours 0 minutes 0 seconds ago');
  assert.equal(normalize('streamed 3 days ago', now), new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString());
});
