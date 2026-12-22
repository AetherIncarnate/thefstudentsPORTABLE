const test = require('node:test');
const assert = require('node:assert/strict');
const handler = require('../api/time.js');

function responseMock() {
  return {
    headers: {}, statusCode: 200, body: null,
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; return this; }
  };
}

test('server time endpoint returns validated authoritative UTC without caching', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: true, json: async () => ({ dateTime: '2026-06-10T12:30:00.000Z' }) });
  try {
    const response = responseMock();
    await handler({ method: 'GET' }, response);
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.utc, '2026-06-10T12:30:00.000Z');
    assert.equal(response.headers['Cache-Control'], 'no-store, max-age=0');
  } finally { global.fetch = originalFetch; }
});

test('server time endpoint reports upstream failure rather than trusting device time', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({ ok: false, status: 502 });
  try {
    const response = responseMock();
    await handler({ method: 'GET' }, response);
    assert.equal(response.statusCode, 503);
    assert.match(response.body.error, /unavailable/i);
  } finally { global.fetch = originalFetch; }
});
