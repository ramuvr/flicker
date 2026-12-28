'use strict';

// Optional daily traffic limit: once the app has sent the permitted amount of data in a UTC day,
// the whole site pauses until the next day. The limit is small and the date is simulated.
process.env.DAILY_TRAFFIC_LIMIT_GB = '0.0003'; // 300,000 bytes
process.env.ALTCHA_HMAC_SECRET = 'test-hmac-secret-for-unit-tests-only-0001';
const crypto = require('node:crypto');
const KEY = { id: 'a1b2c3d4e5f60718', secret: crypto.randomBytes(32).toString('base64url') };
process.env.API_KEYS = `${KEY.id}:${crypto.createHash('sha256').update(KEY.secret).digest('hex')}:0`;

const test = require('node:test');
const assert = require('node:assert');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');

const { mock } = test;
mock.timers.enable({ apis: ['Date'], now: Date.UTC(2027, 0, 10, 21, 30) });
const { server, store, traffic } = require('../server.js');

let port;
let base;
test.before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});
test.after(() => {
  server.close();
  server.closeAllConnections();
});

// The count is updated when a response has been completed, which can be just after it arrives.
const settled = () => new Promise((r) => setTimeout(r, 30));
const get = async (route, init) => {
  const res = await fetch(base + route, init);
  const body = await res.text();
  await settled();
  return { status: res.status, headers: res.headers, body };
};
const apiCreate = () =>
  get('/api/v1/secrets', {
    method: 'POST',
    headers: { Authorization: `Bearer fk_${KEY.id}_${KEY.secret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: 'A'.repeat(40), ttl: 86400 }),
  });
const reveal = (id) => get(`/api/secrets/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });

// Sends the requests over one connection and returns the number of bytes received in total.
async function receivedOverOneConnection(routes, { pipelined }) {
  const socket = net.connect(port, '127.0.0.1');
  let received = Buffer.alloc(0);
  socket.on('data', (d) => (received = Buffer.concat([received, d])));
  const request = (route, i) => `GET ${route} HTTP/1.1\r\nHost: localhost\r\nConnection: ${i === routes.length - 1 ? 'close' : 'keep-alive'}\r\n\r\n`;
  if (pipelined) socket.write(routes.map(request).join(''));
  else {
    for (const [i, route] of routes.entries()) {
      const seen = received.length;
      socket.write(request(route, i));
      while (i < routes.length - 1 && !(received.length > seen && received.subarray(-5).equals(Buffer.from('0\r\n\r\n')))) await once(socket, 'data');
    }
  }
  await once(socket, 'close');
  await settled();
  return received.length;
}

test('counts exactly what is sent, headers included, on new and on reused connections', async () => {
  for (const [routes, pipelined] of [[['/style.css'], false], [['/privacy', '/healthz', '/app.js'], false], [['/privacy', '/no-such-page', '/healthz'], true]]) {
    const before = traffic.bytes;
    const received = await receivedOverOneConnection(routes, { pipelined });
    assert.ok(received > 1000);
    assert.strictEqual(traffic.bytes - before, received, routes.join(' '));
  }
});

test('at the limit the whole site pauses, the health check stays available and secrets are kept', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { id } = JSON.parse((await apiCreate()).body);

  let requests = 0;
  while ((await get('/vendor/altcha.js')).status === 200) assert.ok((requests += 1) < 20, 'the limit is never reached');
  assert.ok(requests > 0 && traffic.bytes >= 300_000);

  for (const route of ['/', `/s/${id}`, '/privacy', '/terms', '/app.js', '/vendor/altcha.js', '/no-such-page']) {
    const res = await get(route);
    assert.strictEqual(res.status, 503, route);
    assert.match(res.headers.get('content-type'), /^text\/html/);
    assert.strictEqual(res.headers.get('retry-after'), '9000', 'seconds from 21:30 to 00:00 UTC');
    assert.strictEqual(res.headers.get('cache-control'), 'no-store');
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
    assert.match(res.body, /reached its traffic limit for today/);
    assert.match(res.body, /within 3 hours, at 00:00 UTC/);
    assert.match(res.body, /kept until they expire/);
    assert.ok(!/<(script|link|img)/i.test(res.body), 'the notice loads no further files');
    assert.ok(res.body.length < 600, `the notice is short (${res.body.length} bytes)`);
  }
  for (const res of [await get('/api/challenge'), await apiCreate(), await reveal(id)]) {
    assert.strictEqual(res.status, 503);
    assert.strictEqual(res.headers.get('retry-after'), '9000');
    assert.deepStrictEqual(JSON.parse(res.body), { error: 'Daily traffic limit of this site reached; it resets at 00:00 UTC' });
  }
  assert.strictEqual((await fetch(`${base}/api/secrets/${id}`, { method: 'HEAD' })).status, 503);
  assert.ok(store.has(id), 'the attempt to read did not delete the secret');

  const health = await get('/healthz');
  assert.strictEqual(health.status, 200);
  assert.deepStrictEqual(JSON.parse(health.body), { ok: true });

  assert.strictEqual(warn.mock.callCount(), 1, 'the log states the pause once');
  assert.strictEqual(warn.mock.calls[0].arguments[0], 'Daily traffic limit of 0.0003 GB reached; the site is paused until 2027-01-11T00:00:00.000Z');

  mock.timers.setTime(Date.UTC(2027, 0, 10, 23, 59, 59));
  const last = await get('/');
  assert.strictEqual(last.status, 503);
  assert.strictEqual(last.headers.get('retry-after'), '1');
  assert.match(last.body, /within 1 hour, at 00:00 UTC/);

  mock.timers.setTime(Date.UTC(2027, 0, 11));
  assert.strictEqual((await get('/')).status, 200, 'open again from 00:00 UTC');
  assert.ok(traffic.bytes > 0 && traffic.bytes < 100_000, 'the count starts again');
  const read = await reveal(id);
  assert.strictEqual(read.status, 200);
  assert.strictEqual(JSON.parse(read.body).data, 'A'.repeat(40));
});

test('there is no limit unless the operator sets one', () => {
  // Starts the app in a process of its own with the given amount already sent today.
  const statusAfter = (sentBytes, env) => {
    const script = `const { server, traffic } = require('./server.js');
      Object.assign(traffic, { day: Math.floor(Date.now() / 86400000), bytes: ${sentBytes} });
      server.listen(0, '127.0.0.1', async () => {
        const res = await fetch('http://127.0.0.1:' + server.address().port + '/privacy');
        process.stdout.write(String(res.status), () => process.exit());
      });`;
    const r = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20_000 });
    return r.stdout || r.stderr;
  };
  assert.strictEqual(statusAfter(1e15, {}), '200');
  assert.strictEqual(statusAfter(1e15, { DAILY_TRAFFIC_LIMIT_GB: '' }), '200');
  assert.strictEqual(statusAfter(1e15, { DAILY_TRAFFIC_LIMIT_GB: '0' }), '200');
  assert.strictEqual(statusAfter(29_999_999_999, { DAILY_TRAFFIC_LIMIT_GB: '30' }), '200');
  assert.strictEqual(statusAfter(30_000_000_000, { DAILY_TRAFFIC_LIMIT_GB: '30' }), '503');
});
