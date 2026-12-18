const test = require('node:test');
const assert = require('node:assert/strict');
const { normalize, format, nextUpdateDelay } = require('../relative-time.js');

const now = Date.UTC(2026, 10, 30, 12, 0, 0);

test('formats sub-minute comment/video ages in seconds', () => {
  assert.equal(format(new Date(now - 42_000).toISOString(), now), '42 seconds ago');
  assert.equal(format(new Date(now - 1_000).toISOString(), now), '1 second ago');
});

test('shows only the largest unit and the next smaller unit', () => {
  assert.equal(format(new Date(now - 3_661_000).toISOString(), now), '1 hour 1 minute ago');
  assert.equal(format(new Date(now - 125_000).toISOString(), now), '2 minutes ago');
  assert.equal(format(new Date(now - (2 * 86400 + 4 * 3600) * 1000).toISOString(), now), '2 days 4 hours ago');
});

test('relative labels roll over at the next minute, hour, or day boundary', () => {
  const fourMinutesAgo = now - (4 * 60 + 33) * 1000;
  assert.equal(format(new Date(fourMinutesAgo).toISOString(), now), '4 minutes ago');
  assert.equal(format(new Date(fourMinutesAgo).toISOString(), now + 27_000), '5 minutes ago');
  const fourHoursAgo = now - (4 * 3600 + 59 * 60) * 1000;
  assert.equal(format(new Date(fourHoursAgo).toISOString(), now), '4 hours 59 minutes ago');
  assert.equal(format(new Date(fourHoursAgo).toISOString(), now + 60_000), '5 hours ago');
  const oneDayAgo = now - (86400 + 23 * 3600) * 1000;
  assert.equal(format(new Date(oneDayAgo).toISOString(), now), '1 day 23 hours ago');
  assert.equal(format(new Date(oneDayAgo).toISOString(), now + 3600_000), '2 days ago');
});

test('schedules updates at the time the displayed unit can change', () => {
  assert.equal(nextUpdateDelay(new Date(now - (4 * 60 + 33) * 1000).toISOString(), now), 27_000);
  assert.equal(nextUpdateDelay(new Date(now - (4 * 3600 + 30 * 60) * 1000).toISOString(), now), 60_000);
  assert.equal(nextUpdateDelay(new Date(now - (2 * 86400 + 4 * 3600 + 30) * 1000).toISOString(), now), 3600_000 - 30_000);
});

test('normalizes provider relative-text timestamps before formatting', () => {
  const parsed = normalize('2 hours ago', now);
  assert.equal(Date.parse(parsed), now - 2 * 60 * 60 * 1000);
  assert.equal(format('2 hours ago', now), '2 hours ago');
  assert.equal(normalize('streamed 3 days ago', now), new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString());
});
