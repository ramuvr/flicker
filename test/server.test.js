'use strict';

// Limits are lowered so the abuse tests run quickly. Each test uses its own
// X-Forwarded-For address so rate-limit buckets do not interfere.
process.env.RATE_LIMIT_PER_MIN = '20';
process.env.MAX_TOTAL_MB = '1';
// Cheap proof-of-work so tests run fast; a known HMAC secret lets tests forge edge cases.
process.env.ALTCHA_HMAC_SECRET = 'test-hmac-secret-for-unit-tests-only-0001';
process.env.ALTCHA_COST = '10';
process.env.ALTCHA_COUNTER_MIN = '1';
process.env.ALTCHA_COUNTER_MAX = '20';
// API keys as admin/flicker-keys.js would issue them: the server gets only id:sha256:expiry.
const keyCrypto = require('node:crypto');
const sha = (x) => keyCrypto.createHash('sha256').update(x).digest('hex');
const mkKey = (id) => ({ id, secret: keyCrypto.randomBytes(32).toString('base64url') });
const API = mkKey('a1b2c3d4e5f60718');
const RL = mkKey('b1b2c3d4e5f60718'); // used only by the rate-limit test
const EXPIRED = mkKey('0123456789abcdef');
const PLAN = mkKey('c1c2c3d4e5f60718'); // plan: 50 per minute, 2 links per month
const SLOW = mkKey('d1d2c3d4e5f60718'); // plan: 3 per minute, unlimited links
const bearer = (k) => `Bearer fk_${k.id}_${k.secret}`;
process.env.API_KEYS = [`${API.id}:${sha(API.secret)}:0`, `${RL.id}:${sha(RL.secret)}:0`, `${EXPIRED.id}:${sha(EXPIRED.secret)}:${Math.floor(Date.now() / 1000) - 60}`,
  `${PLAN.id}:${sha(PLAN.secret)}:0:50:2`, `${SLOW.id}:${sha(SLOW.secret)}:0:3:0`].join(',');
process.env.API_RATE_LIMIT_PER_MIN = '20';
// Hostile operator settings: must be rendered as text, never as markup.
process.env.OPERATOR_NAME = '<script>alert(1)</script> & "Co"';
process.env.CONTACT_EMAIL = 'privacy@example.com';
process.env.JURISDICTION = '<img src=x onerror=alert(1)>';
delete process.env.POLICY_EFFECTIVE_DATE;

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const altchaLib = require('altcha-lib');
const { deriveKey } = require('altcha-lib/algorithms/pbkdf2');
const { server, store, clientKey, usedChallenges } = require('../server.js');

let base;
let port;
test.before(async () => {
  await new Promise((r) => server.listen(0, r));
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});
test.after(() => server.close());

const CT = 'A'.repeat(40); // minimal well-formed ciphertext
let ipCounter = 0;
const newIp = () => `203.0.113.${++ipCounter}`;

const encodePayload = (challenge, solution) => Buffer.from(JSON.stringify({ challenge, solution })).toString('base64');

// Fetches a challenge from the server and solves it, as the browser widget does.
async function solvedPayload() {
  const challenge = await (await fetch(base + '/api/challenge', { headers: { 'X-Forwarded-For': newIp() } })).json();
  const solution = await altchaLib.solveChallenge({ challenge, deriveKey });
  return encodePayload(challenge, solution);
}

// body.altcha: undefined = solve a fresh challenge automatically; null = send none.
async function create(body, { ip = newIp(), headers = {} } = {}) {
  if (typeof body === 'object' && body !== null && !Array.isArray(body) && body.altcha === undefined) {
    body = { ...body, altcha: await solvedPayload() };
  }
  return fetch(base + '/api/secrets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
function read(id, { ip = newIp(), headers = {} } = {}) {
  return fetch(`${base}/api/secrets/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...headers },
    body: '{}',
  });
}
async function newSecret(data = CT) {
  const res = await create({ data, ttl: 3600 });
  assert.strictEqual(res.status, 201);
  return (await res.json()).id;
}

test('the app is named Flicker on the page and the policy pages', async () => {
  const page = await (await fetch(base + '/')).text();
  assert.match(page, /<title>Flicker<\/title>/);
  assert.match(page, /<span>Flicker<\/span>/);
  for (const p of ['/privacy', '/data-collection', '/terms']) {
    const html = await (await fetch(base + p)).text();
    assert.match(html, /<title>[^<]+ - Flicker<\/title>/, p);
    assert.doesNotMatch(html, /One-Time Secret/, p);
  }
  assert.doesNotMatch(page, /One-Time Secret/);
});

// ---------- Core one-time behaviour ----------

test('secret can be read exactly once', async () => {
  const id = await newSecret();
  assert.match(id, /^[A-Za-z0-9_-]{22}$/);
  assert.strictEqual((await fetch(`${base}/api/secrets/${id}`, { method: 'HEAD' })).status, 204);

  const first = await read(id);
  assert.strictEqual(first.status, 200);
  assert.deepStrictEqual(await first.json(), { data: CT });

  assert.strictEqual((await read(id)).status, 404);
  assert.strictEqual((await fetch(`${base}/api/secrets/${id}`, { method: 'HEAD' })).status, 404);
  assert.strictEqual(store.has(id), false);
});

test('race: 20 simultaneous reads return the secret only once', async () => {
  const id = await newSecret();
  const results = await Promise.all(Array.from({ length: 20 }, () => read(id).then((r) => r.status)));
  assert.strictEqual(results.filter((s) => s === 200).length, 1);
  assert.strictEqual(results.filter((s) => s === 404).length, 19);
});

test('GET requests (link previews, scanners) do not consume the secret', async () => {
  const id = await newSecret();
  assert.strictEqual((await fetch(`${base}/api/secrets/${id}`)).status, 404);
  assert.strictEqual((await fetch(`${base}/s/${id}`)).status, 200);
  assert.strictEqual((await fetch(`${base}/api/secrets/${id}`, { method: 'HEAD' })).status, 204);
  assert.strictEqual(store.has(id), true);
});

test('expired secret is not returned and is removed', async () => {
  const id = await newSecret();
  store.get(id).expiresAt = Date.now() - 1;
  assert.strictEqual((await read(id)).status, 404);
  assert.strictEqual(store.has(id), false);
});

test('unknown, guessed and malformed IDs are rejected', async () => {
  for (const id of ['AAAAAAAAAAAAAAAAAAAAAA', 'short', '../../etc/passwd', '%00', 'a'.repeat(23)]) {
    assert.strictEqual((await read(encodeURIComponent(id))).status, 404, id);
  }
});

test('IDs are random and unique', async () => {
  const ids = new Set();
  for (let i = 0; i < 15; i++) ids.add(await newSecret());
  assert.strictEqual(ids.size, 15);
  for (const id of ids) store.delete(id);
});

// ---------- Input validation ----------

test('rejects malformed and hostile input', async () => {
  assert.strictEqual((await create({ data: 'not base64!' + 'A'.repeat(40), ttl: 3600 })).status, 400);
  assert.strictEqual((await create({ data: 'A'.repeat(10), ttl: 3600 })).status, 400, 'too short');
  assert.strictEqual((await create({ data: CT, ttl: 5 })).status, 400, 'ttl not allowed');
  assert.strictEqual((await create({ data: CT, ttl: '3600' })).status, 400, 'ttl wrong type');
  assert.strictEqual((await create({ data: ['A'], ttl: 3600 })).status, 400, 'data wrong type');
  assert.strictEqual((await create('null')).status, 400);
  assert.strictEqual((await create('[]')).status, 400);

  const bad = await create('{not json');
  assert.strictEqual(bad.status, 400);
  const text = await bad.text();
  assert.ok(!/at |stack|\.js:/i.test(text), 'no stack traces in errors');
});

test('error messages never echo user input (no reflected XSS)', async () => {
  const payload = '<script>alert(1)</script>';
  const res = await create({ data: payload, ttl: 3600 });
  assert.strictEqual(res.status, 400);
  assert.ok(!(await res.text()).includes(payload));
  assert.match(res.headers.get('content-type'), /^application\/json/);
});

test('prototype pollution payloads have no effect', async () => {
  const res = await create('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}');
  assert.strictEqual(res.status, 400);
  assert.strictEqual({}.polluted, undefined);
});

// ---------- Cross-site request protection ----------

test('other websites cannot create or burn secrets (CSRF)', async () => {
  const id = await newSecret();
  // Simple cross-site form/fetch requests use text/plain to avoid CORS preflight.
  const plain = await fetch(`${base}/api/secrets/${id}`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' });
  assert.strictEqual(plain.status, 403);
  const noType = await fetch(`${base}/api/secrets/${id}`, { method: 'POST' });
  assert.strictEqual(noType.status, 403);
  assert.strictEqual((await read(id, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.strictEqual((await create({ data: CT, ttl: 3600 }, { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.strictEqual(store.has(id), true, 'secret survives');

  // No CORS approval is ever granted.
  const pre = await fetch(`${base}/api/secrets`, {
    method: 'OPTIONS',
    headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' },
  });
  assert.strictEqual(pre.headers.get('access-control-allow-origin'), null);
});

// ---------- Static files / path traversal ----------

test('path traversal cannot read server files', async () => {
  for (const p of ['/../server.js', '/%2e%2e/server.js', '/public/../server.js', '/..%2fserver.js', '/server.js', '/package.json', '/.env', '/s/../../server.js']) {
    const res = await fetch(base + p);
    const body = await res.text();
    assert.ok(!body.includes('createServer'), `leaked source via ${p}`);
    assert.ok(res.status === 404 || res.status === 200, p);
  }
  // Raw request without URL normalisation by the client.
  const raw = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/../../server.js' }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve(b));
    });
  });
  assert.ok(!raw.includes('createServer'));
});

test('unsupported methods are refused', async () => {
  const id = await newSecret();
  for (const method of ['PUT', 'DELETE', 'PATCH', 'GET']) {
    assert.strictEqual((await fetch(`${base}/api/secrets/${id}`, { method })).status, 404, method);
  }
  assert.strictEqual(store.has(id), true);
});

test('a HEAD request receives the status and headers of a GET request, without content', async () => {
  const id = await newSecret();
  const transport = ['connection', 'content-length', 'date', 'keep-alive', 'transfer-encoding'];
  const headers = (res) => Object.fromEntries([...res.headers].filter(([name]) => !transport.includes(name)));
  for (const p of ['/', `/s/${id}`, '/privacy', '/app.js', '/preview.png', '/healthz', '/nope']) {
    const get = await fetch(base + p);
    const head = await fetch(base + p, { method: 'HEAD' });
    assert.strictEqual(head.status, get.status, p);
    assert.deepStrictEqual(headers(head), headers(get), p);
    assert.strictEqual(await head.text(), '', p);
    assert.notStrictEqual(await get.text(), '', p);
  }
  assert.strictEqual(store.has(id), true);
});

// ---------- Security headers ----------

test('security headers are present on pages, API and errors', async () => {
  const responses = [await fetch(base + '/'), await fetch(base + '/app.js'), await create({ data: 'x', ttl: 1 }), await fetch(base + '/nope')];
  for (const res of responses) {
    const h = res.headers;
    assert.ok(h.get('content-security-policy').includes("default-src 'none'"));
    assert.ok(h.get('content-security-policy').includes("frame-ancestors 'none'"));
    assert.ok(!h.get('content-security-policy').includes('unsafe-inline'));
    assert.strictEqual(h.get('referrer-policy'), 'no-referrer');
    assert.strictEqual(h.get('cache-control'), 'no-store');
    assert.strictEqual(h.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(h.get('x-frame-options'), 'DENY');
    assert.strictEqual(h.get('cross-origin-opener-policy'), 'same-origin');
    assert.ok(h.get('strict-transport-security'));
    const policy = h.get('permissions-policy').split(', ');
    for (const entry of ['camera=()', 'microphone=()', 'geolocation=()', 'payment=()', 'usb=()']) assert.ok(policy.includes(entry), entry);
    // Chromium does not recognise this entry and reports it in the console of every page.
    assert.ok(!h.get('permissions-policy').includes('interest-cohort'), 'no interest-cohort');
    assert.strictEqual(h.get('set-cookie'), null, 'no cookies');
    assert.strictEqual(h.get('x-powered-by'), null);
  }
});

// ---------- Abuse / denial of service ----------

test('oversized body (declared length) is rejected with 413', async () => {
  const before = store.size;
  // The server answers 413 and closes at once instead of reading the rest. On Windows the
  // connection reset can reach the client before the reply; either outcome is a refusal.
  const res = await create({ data: 'A'.repeat(300 * 1024), ttl: 3600 }).catch((e) => e);
  if (res instanceof Error) assert.strictEqual(res.cause?.code, 'ECONNRESET', String(res.cause || res));
  else assert.strictEqual(res.status, 413);
  assert.strictEqual(store.size, before, 'nothing stored');
  assert.strictEqual((await fetch(base + '/healthz')).status, 200, 'server still up');
});

test('oversized body (chunked, no length) is cut off and server stays up', async () => {
  const status = await new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/secrets', method: 'POST', headers: { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } },
      (res) => resolve(res.statusCode),
    );
    req.on('error', () => resolve('closed'));
    const chunk = 'A'.repeat(64 * 1024);
    let sent = 0;
    (function write() {
      while (sent < 2000 && req.write(chunk)) sent++; // up to ~128 MB if never cut off
      if (sent < 2000 && !req.destroyed) req.once('drain', write);
      else req.end();
    })();
  });
  assert.ok(status === 413 || status === 'closed', `got ${status}`);
  assert.strictEqual((await fetch(base + '/healthz')).status, 200);
});

test('rate limit applies per client', async () => {
  const ip = newIp();
  const statuses = [];
  for (let i = 0; i < 22; i++) statuses.push((await read('AAAAAAAAAAAAAAAAAAAAAA', { ip })).status);
  assert.deepStrictEqual(statuses.slice(0, 20), Array(20).fill(404));
  assert.deepStrictEqual(statuses.slice(20), [429, 429]);
  // A different client is unaffected.
  assert.strictEqual((await read('AAAAAAAAAAAAAAAAAAAAAA')).status, 404);
});

test('rate limit cannot be bypassed by forging X-Forwarded-For', async () => {
  const realIp = newIp();
  const statuses = [];
  for (let i = 0; i < 22; i++) {
    // The proxy appends the real address; a client can only add entries to the left.
    statuses.push((await read('AAAAAAAAAAAAAAAAAAAAAA', { ip: `10.0.0.${i}, ${realIp}` })).status);
  }
  assert.strictEqual(statuses.at(-1), 429);
});

test('IPv6 clients are grouped by /64 so rotating addresses does not help', () => {
  const k = (xff) => clientKey({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: '127.0.0.1' } });
  assert.strictEqual(k('2001:db8:1:2::1'), k('2001:db8:1:2:ffff:ffff:ffff:ffff'));
  assert.notStrictEqual(k('2001:db8:1:2::1'), k('2001:db8:1:3::1'));
  assert.strictEqual(k('198.51.100.7:51234'), '198.51.100.7');
  assert.strictEqual(k('[2001:db8:1:2::9]:443'), k('2001:db8:1:2::1'));
});

test('memory cap: server refuses new secrets when total size limit is reached', async () => {
  const big = 'A'.repeat(250 * 1024);
  const ids = [];
  let refused = false;
  for (let i = 0; i < 6; i++) {
    const res = await create({ data: big, ttl: 3600 });
    if (res.status === 503) refused = true;
    else ids.push((await res.json()).id);
  }
  assert.ok(refused, 'expected 503 once 1 MB cap is hit');
  // Reading frees space again.
  for (const id of ids) await read(id);
  assert.strictEqual((await create({ data: big, ttl: 3600 })).status, 201);
});

// ---------- Policy pages ----------

const LEGAL_PAGES = { '/privacy': 'Privacy Policy', '/data-collection': 'Data Collection Policy', '/terms': 'Terms of Use' };

test('policy pages load with security headers and no scripts or third-party content', async () => {
  for (const [route, title] of Object.entries(LEGAL_PAGES)) {
    const res = await fetch(base + route);
    assert.strictEqual(res.status, 200, route);
    assert.match(res.headers.get('content-type'), /^text\/html/);
    assert.ok(res.headers.get('content-security-policy').includes("default-src 'none'"));
    assert.strictEqual(res.headers.get('x-frame-options'), 'DENY');
    assert.strictEqual(res.headers.get('set-cookie'), null);
    const html = await res.text();
    assert.ok(html.includes(`<h1>${title}</h1>`), route);
    assert.ok(!/<script/i.test(html.replace(/&lt;script/g, '')), `${route} has no script tags`);
    assert.ok(!/\son\w+\s*=/i.test(html.replace(/&lt;[^&]*&gt;/g, '')), `${route} has no inline event handlers`);
    assert.ok(!/(src|href)\s*=\s*["']?(https?:)?\/\//i.test(html), `${route} loads nothing from other sites`);
    assert.ok(!html.includes('{{'), `${route} has no unfilled template tokens`);
  }
});

test('operator settings are HTML-escaped on policy pages (no injection)', async () => {
  const html = await (await fetch(base + '/terms')).text();
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt; &amp; &quot;Co&quot;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('<a href="mailto:privacy@example.com">privacy@example.com</a>'));
  // Missing settings are shown as visible placeholders rather than blank text.
  assert.ok(html.includes('[effective date not configured]'));
});

test('every link that opens a new window uses rel="noopener noreferrer"', async () => {
  for (const route of ['/', ...Object.keys(LEGAL_PAGES)]) {
    const html = await (await fetch(base + route)).text();
    const anchors = html.match(/<a\b[^>]*>/gi) || [];
    for (const a of anchors.filter((x) => /target="_blank"/i.test(x))) {
      assert.match(a, /rel="[^"]*\bnoopener\b[^"]*"/, `${route}: ${a}`);
      assert.match(a, /rel="[^"]*\bnoreferrer\b[^"]*"/, `${route}: ${a}`);
    }
    if (route === '/') {
      for (const r of Object.keys(LEGAL_PAGES)) assert.ok(html.includes(`href="${r}" target="_blank"`), `footer links to ${r}`);
    }
  }
});

// ---------- Bot protection (ALTCHA proof-of-work) ----------

const KEY_SECRET = crypto.createHmac('sha256', 'test-hmac-secret-for-unit-tests-only-0001').update('altcha-key-signature').digest('hex');
function forgeChallenge({ hmac = 'test-hmac-secret-for-unit-tests-only-0001', expiresAt = new Date(Date.now() + 60_000), algorithm = 'PBKDF2/SHA-256' } = {}) {
  return altchaLib.createChallenge({
    algorithm, cost: 10, counter: 5, expiresAt,
    deriveKey: algorithm === 'SHA-256' ? require('altcha-lib/algorithms/sha').deriveKey : deriveKey,
    hmacSignatureSecret: hmac,
    hmacKeySignatureSecret: crypto.createHmac('sha256', hmac).update('altcha-key-signature').digest('hex'),
  });
}

test('creating a secret requires a solved bot check', async () => {
  for (const altcha of [null, '', 'garbage', Buffer.from('{}').toString('base64'), 'A'.repeat(5000)]) {
    const res = await create({ data: CT, ttl: 3600, altcha });
    assert.strictEqual(res.status, 403, `altcha=${String(altcha).slice(0, 20)}`);
  }
  assert.strictEqual((await create({ data: CT, ttl: 3600 })).status, 201);
});

test('bot check: a solved challenge can be used only once (no replay)', async () => {
  const altcha = await solvedPayload();
  assert.strictEqual((await create({ data: CT, ttl: 3600, altcha })).status, 201);
  assert.strictEqual((await create({ data: CT, ttl: 3600, altcha })).status, 403);

  // Concurrent replay of one fresh payload: exactly one succeeds.
  const shared = await solvedPayload();
  const statuses = await Promise.all(Array.from({ length: 10 }, () => create({ data: CT, ttl: 3600, altcha: shared }).then((r) => r.status)));
  assert.strictEqual(statuses.filter((x) => x === 201).length, 1);
  assert.strictEqual(statuses.filter((x) => x === 403).length, 9);
});

test('bot check: wrong answer, tampered or foreign challenges are rejected', async () => {
  const challenge = await (await fetch(base + '/api/challenge', { headers: { 'X-Forwarded-For': newIp() } })).json();
  const solution = await altchaLib.solveChallenge({ challenge, deriveKey });

  // The proof is the derived key (only obtainable by doing the work); a wrong or missing key fails.
  const flipped = solution.derivedKey.slice(0, -2) + (solution.derivedKey.endsWith('00') ? '11' : '00');
  assert.strictEqual((await create({ data: CT, ttl: 3600, altcha: encodePayload(challenge, { ...solution, derivedKey: flipped }) })).status, 403, 'wrong answer');
  assert.strictEqual((await create({ data: CT, ttl: 3600, altcha: encodePayload(challenge, { counter: solution.counter }) })).status, 403, 'guessed counter without work');

  const easier = structuredClone(challenge);
  easier.parameters.cost = 1;
  assert.strictEqual((await create({ data: CT, ttl: 3600, altcha: encodePayload(easier, solution) })).status, 403, 'tampered difficulty');

  const foreign = await forgeChallenge({ hmac: 'attacker-secret' });
  const fsol = await altchaLib.solveChallenge({ challenge: foreign, deriveKey });
  assert.strictEqual((await create({ data: CT, ttl: 3600, altcha: encodePayload(foreign, fsol) })).status, 403, 'not signed by server');

  const expired = await forgeChallenge({ expiresAt: new Date(Date.now() - 1000) });
  const esol = await altchaLib.solveChallenge({ challenge: expired, deriveKey });
  assert.strictEqual((await create({ data: CT, ttl: 3600, altcha: encodePayload(expired, esol) })).status, 403, 'expired');

  const cheapAlg = await forgeChallenge({ algorithm: 'SHA-256' });
  const cheapSol = await altchaLib.solveChallenge({ challenge: cheapAlg, deriveKey: require('altcha-lib/algorithms/sha').deriveKey });
  assert.strictEqual((await create({ data: CT, ttl: 3600, altcha: encodePayload(cheapAlg, cheapSol) })).status, 403, 'cheaper algorithm');

  // "Server signature" payload type is not accepted, even with a valid-looking shape.
  const serverType = Buffer.from(JSON.stringify({ verificationData: 'verified=true', signature: 'x', algorithm: 'SHA-256' })).toString('base64');
  assert.strictEqual((await create({ data: CT, ttl: 3600, altcha: serverType })).status, 403, 'server payload');

  // The original, untampered solution still works once.
  assert.strictEqual((await create({ data: CT, ttl: 3600, altcha: encodePayload(challenge, solution) })).status, 201);
});

test('bot check: challenge endpoint is rate limited and reveals nothing secret', async () => {
  const ip = newIp();
  const res = await fetch(base + '/api/challenge', { headers: { 'X-Forwarded-For': ip } });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('cache-control'), 'no-store');
  const text = await res.text();
  assert.ok(!text.includes('test-hmac-secret-for-unit-tests-only-0001') && !text.includes(KEY_SECRET));
  const c = JSON.parse(text);
  assert.ok(c.signature && c.parameters.nonce && c.parameters.expiresAt);
  assert.strictEqual(c.parameters.counter, undefined, 'answer is not sent to the client');
  let last;
  for (let i = 0; i < 21; i++) last = (await fetch(base + '/api/challenge', { headers: { 'X-Forwarded-For': ip } })).status;
  assert.strictEqual(last, 429);
});

test('bot check widget files are served from this site with security headers', async () => {
  for (const [route, type] of [['/vendor/altcha.js', 'text/javascript'], ['/vendor/altcha.css', 'text/css'], ['/vendor/altcha-pbkdf2.js', 'text/javascript']]) {
    const res = await fetch(base + route);
    assert.strictEqual(res.status, 200, route);
    assert.ok(res.headers.get('content-type').startsWith(type), route);
    assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
  }
  assert.strictEqual((await fetch(base + '/vendor/../server.js')).status, 404);
  assert.strictEqual((await fetch(base + '/vendor/hash-wasm.js')).status, 404);
  assert.ok(usedChallenges.size > 0);
});

// ---------- HTTPS enforcement ----------

const viaProxy = (proto, extra = {}) => ({ 'X-Forwarded-For': newIp(), 'X-Forwarded-Proto': proto, ...extra });

test('plain HTTP page requests are redirected to HTTPS on the same host and path', async () => {
  const res = await fetch(`${base}/s/AAAAAAAAAAAAAAAAAAAAAA?x=1`, { redirect: 'manual', headers: viaProxy('http') });
  assert.strictEqual(res.status, 301);
  assert.strictEqual(res.headers.get('location'), `https://127.0.0.1:${port}/s/AAAAAAAAAAAAAAAAAAAAAA?x=1`);
  assert.ok(res.headers.get('strict-transport-security'));
  const home = await fetch(base + '/', { redirect: 'manual', headers: viaProxy('http') });
  assert.strictEqual(home.status, 301);
});

test('plain HTTP API writes are refused, not redirected, and store nothing', async () => {
  const before = store.size;
  const res = await fetch(base + '/api/secrets', {
    method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/json', ...viaProxy('http') },
    body: JSON.stringify({ data: CT, ttl: 3600, altcha: await solvedPayload() }),
  });
  assert.strictEqual(res.status, 403);
  assert.strictEqual(store.size, before);

  const id = await newSecret();
  const read = await fetch(`${base}/api/secrets/${id}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/json', ...viaProxy('http') }, body: '{}' });
  assert.strictEqual(read.status, 403);
  assert.strictEqual(store.has(id), true, 'secret not burned over HTTP');
});

test('HTTPS requests, health probes and direct local requests are served normally', async () => {
  assert.strictEqual((await fetch(base + '/', { redirect: 'manual', headers: viaProxy('https') })).status, 200);
  assert.strictEqual((await fetch(base + '/healthz', { redirect: 'manual', headers: viaProxy('http') })).status, 200);
  assert.strictEqual((await fetch(base + '/', { redirect: 'manual' })).status, 200, 'no proxy header: local development');
});

test('a client cannot forge "https" ahead of the proxy-appended scheme', async () => {
  const res = await fetch(base + '/', { redirect: 'manual', headers: viaProxy('https, http') });
  assert.strictEqual(res.status, 301);
});

test('a malformed Host header is rejected instead of being echoed into a redirect', async () => {
  const status = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/', headers: { Host: 'evil.example/<x>', 'X-Forwarded-Proto': 'http' } }, (r) => {
      r.resume();
      resolve(r.statusCode);
    }).on('error', () => resolve('error'));
  });
  assert.strictEqual(status, 400);
});

// ---------- Size limit: browser cap vs server cap ----------

const fs = require('node:fs');
const path = require('node:path');
const appJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
const MAX_PLAINTEXT_BYTES = Function(`return ${appJs.match(/const MAX_PLAINTEXT_BYTES = ([^;]+);/)[1]}`)();
const MAX_CIPHERTEXT_CHARS = 256 * 1024;

async function encryptedLength(bytes) {
  // Same scheme as the browser: 12-byte IV + AES-256-GCM (16-byte tag), base64url without padding.
  const { subtle } = crypto.webcrypto;
  const key = await subtle.importKey('raw', crypto.randomBytes(32), 'AES-GCM', false, ['encrypt']);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv: crypto.randomBytes(12) }, key, new Uint8Array(bytes));
  return Buffer.concat([crypto.randomBytes(12), Buffer.from(ct)]).toString('base64url').length;
}

test('browser size cap maps exactly onto the server cap after AES-GCM and base64url overhead', async () => {
  assert.strictEqual(MAX_PLAINTEXT_BYTES, 196580);
  assert.strictEqual(await encryptedLength(MAX_PLAINTEXT_BYTES), MAX_CIPHERTEXT_CHARS, 'largest allowed text fills the cap exactly');
  assert.ok(await encryptedLength(MAX_PLAINTEXT_BYTES + 1) > MAX_CIPHERTEXT_CHARS, 'one more byte would exceed it');
});

test('server accepts ciphertext at exactly the cap (with a real bot-check payload) and rejects one character more', async () => {
  const atCap = await create({ data: 'A'.repeat(MAX_CIPHERTEXT_CHARS), ttl: 86400 });
  assert.strictEqual(atCap.status, 201);
  const { id } = await atCap.json();
  assert.strictEqual((await create({ data: 'A'.repeat(MAX_CIPHERTEXT_CHARS + 1), ttl: 86400 })).status, 400);
  await read(id); // free memory for other tests
});

test('the text box has no character limit that would silently cut off pasted text', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  assert.ok(!/<textarea[^>]*maxlength/i.test(html));
});

test('challenge endpoint tells the browser how long a challenge lives', async () => {
  const res = await fetch(base + '/api/challenge', { headers: { 'X-Forwarded-For': newIp() } });
  assert.strictEqual(res.headers.get('x-challenge-ttl'), '600');
});

test('policy pages state the configured bot-check lifetime, not a hard-coded one', async () => {
  for (const route of ['/privacy', '/data-collection']) {
    const html = await (await fetch(base + route)).text();
    assert.ok(html.includes('up to 10 minutes') || html.includes('Up to 10 minutes'), route);
    assert.ok(!html.includes('{{'), route);
  }
});

// ---------- Startup configuration and health ----------

const { spawnSync } = require('node:child_process');
const runServer = (env) =>
  spawnSync(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: { PATH: process.env.PATH, PORT: '0', ...env },
    encoding: 'utf8',
    timeout: 3000,
  });

test('invalid settings stop the server at startup with a clear message', () => {
  const cases = {
    RATE_LIMIT_PER_MIN: '-5',
    ALTCHA_COST: '-1',
    TRUST_PROXY_HOPS: 'one',
    MAX_TOTAL_MB: '0',
    DAILY_TRAFFIC_LIMIT_GB: '-1',
    ALTCHA_TTL_SECONDS: '5',
    HTTPS_REDIRECT: 'maybe',
    PUBLIC_HOSTNAME: 'https://evil.example/path',
    SUPPORT_URL: 'javascript:alert(1)',
    SEARCH_INDEXING: 'maybe',
    ALTCHA_HMAC_SECRET: 'too-short',
    PORT: '99999',
    MAX_SECRET_TTL_HOURS: '200',
    API_KEYS: 'not-a-key-entry',
    API_RATE_LIMIT_PER_MIN: '0',
  };
  for (const [name, value] of Object.entries(cases)) {
    const r = runServer({ [name]: value });
    assert.strictEqual(r.status, 1, `${name}=${value} should exit with code 1`);
    assert.match(r.stderr, new RegExp(`Invalid configuration:[\\s\\S]*${name}`), name);
  }
  const both = runServer({ ALTCHA_COUNTER_MIN: '5000', ALTCHA_COUNTER_MAX: '10' });
  assert.strictEqual(both.status, 1);
  assert.match(both.stderr, /ALTCHA_COUNTER_MIN \(5000\) must not be greater than ALTCHA_COUNTER_MAX \(10\)/);
});

test('API_KEYS errors never echo the setting content, even a key pasted by mistake', () => {
  const pasted = `fk_${API.id}_${API.secret}`;
  const r = runServer({ API_KEYS: `${API.id}:${sha(API.secret)}:0,${pasted}` });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /API_KEYS entry 2 looks like an API key itself/);
  assert.ok(!r.stderr.includes(API.secret.slice(0, 6)) && !r.stderr.includes(API.id), 'no part of the key or its id is logged');
  const dup = runServer({ API_KEYS: `${API.id}:${sha(API.secret)}:0,${API.id}:${sha(API.secret)}:0` });
  assert.match(dup.stderr, /API_KEYS entry 2 repeats an earlier key id/);
  assert.ok(!dup.stderr.includes(API.id));
});

test('valid settings start normally (process keeps running until stopped)', () => {
  const r = runServer({ RATE_LIMIT_PER_MIN: '60', TRUST_PROXY_HOPS: '2', HTTPS_REDIRECT: 'false', ALTCHA_TTL_SECONDS: '900' });
  // Stopped by the test's timeout: SIGTERM. On Linux and macOS the server saves usage counts
  // and exits with 0; Windows ends the process directly (signal SIGTERM).
  assert.ok(r.status === 0 || r.signal === 'SIGTERM', `exited early: ${r.status} ${r.stderr}`);
  assert.match(r.stdout, /Listening on port/);
});

test('/healthz reports healthy only when the bot check can issue a challenge', async () => {
  const res = await fetch(base + '/healthz');
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(await res.json(), { ok: true });
  assert.strictEqual(res.headers.get('cache-control'), 'no-store');
});

// ---------- Link lifetime ----------

test('create page offers the preset lifetimes up to 24 hours, with 24 hours preselected', async () => {
  const html = await (await fetch(base + '/')).text();
  const options = [...html.matchAll(/<option value="(\d+)"( selected)?>([^<]+)<\/option>/g)].map((m) => [Number(m[1]), Boolean(m[2]), m[3]]);
  assert.deepStrictEqual(options, [
    [300, false, '5 minutes'], [1800, false, '30 minutes'], [3600, false, '1 hour'],
    [14400, false, '4 hours'], [43200, false, '12 hours'], [86400, true, '24 hours'],
  ]);
  assert.ok(!html.includes('{{'));
});

test('server accepts every offered lifetime, sets the matching expiry, and refuses longer or unlisted ones', async () => {
  for (const ttl of [300, 1800, 3600, 14400, 43200, 86400]) {
    const before = Date.now();
    const res = await create({ data: CT, ttl });
    assert.strictEqual(res.status, 201, String(ttl));
    const { id, expiresAt } = await res.json();
    assert.ok(Math.abs(expiresAt - (before + ttl * 1000)) < 5000, `expiry for ${ttl}`);
    store.delete(id);
  }
  for (const ttl of [604800, 259200, 86401, 600, 0, -300]) {
    assert.strictEqual((await create({ data: CT, ttl })).status, 400, String(ttl));
  }
});

test('policy pages state the lifetime range the server allows', async () => {
  const data = await (await fetch(base + '/data-collection')).text();
  assert.ok(data.includes('5 minutes to 24 hours; 24 hours unless changed'));
  const privacy = await (await fetch(base + '/privacy')).text();
  assert.ok(privacy.includes('from 5 minutes to 24 hours (24 hours by default)'));
});

function optionsWith(env) {
  const script = "const {server}=require('./server.js');server.listen(0,async()=>{const h=await (await fetch('http://127.0.0.1:'+server.address().port+'/')).text();" +
    "console.log(JSON.stringify([...h.matchAll(/<option value=\"(\\d+)\"( selected)?>([^<]+)</g)].map(m=>m[3]+(m[2]?'*':''))));server.close();});";
  const r = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 5000 });
  return JSON.parse(r.stdout.trim());
}

test('operator maximum (MAX_SECRET_TTL_HOURS) controls the longest offered lifetime', () => {
  assert.deepStrictEqual(optionsWith({ MAX_SECRET_TTL_HOURS: '168' }),
    ['5 minutes', '30 minutes', '1 hour', '4 hours', '12 hours', '24 hours*', '3 days', '7 days']);
  assert.deepStrictEqual(optionsWith({ MAX_SECRET_TTL_HOURS: '48' }),
    ['5 minutes', '30 minutes', '1 hour', '4 hours', '12 hours', '24 hours*', '2 days']);
  assert.deepStrictEqual(optionsWith({ MAX_SECRET_TTL_HOURS: '2' }), ['5 minutes', '30 minutes', '1 hour', '2 hours*']);
});

test('PUBLIC_HOSTNAME pins the HTTPS redirect target, whatever Host header the request carried', () => {
  const script = "const net=require('net');const {server}=require('./server.js');server.listen(0,()=>{const s=net.connect(server.address().port,'127.0.0.1');let d='';" +
    "s.on('data',c=>d+=c);s.write('GET /s/abc?x=1 HTTP/1.1\\r\\nHost: evil.example\\r\\nX-Forwarded-Proto: http\\r\\nConnection: close\\r\\n\\r\\n');" +
    "s.on('end',()=>{console.log((d.match(/^Location: (.*)$/mi)||[])[1]);server.close();});});";
  const r = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH, PUBLIC_HOSTNAME: 'Secrets.Example.com', TRUST_PROXY_HOPS: '1' }, encoding: 'utf8', timeout: 5000 });
  assert.strictEqual(r.stdout.trim(), 'https://secrets.example.com/s/abc?x=1');
});

// Sends requests over HTTPS to a server with the given settings. Returns the status, the headers and the content of each response.
function responsesWith(env, requests) {
  const script = "const http=require('http');const {server}=require('./server.js');server.listen(0,async()=>{const out=[];" +
    'for(const [method,path,host] of JSON.parse(process.argv[1]))out.push(await new Promise((done)=>{' +
    "http.request({port:server.address().port,method,path,headers:{Host:host,'X-Forwarded-Proto':'https'}},(r)=>{let html='';r.setEncoding('utf8');" +
    "r.on('data',(part)=>{html+=part;});r.on('end',()=>done({status:r.statusCode,headers:r.headers,html}));}).end();}));" +
    'console.log(JSON.stringify(out));server.close();});';
  const r = spawnSync(process.execPath, ['-e', script, JSON.stringify(requests)], { cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 5000 });
  return JSON.parse(r.stdout.trim());
}
// Only the status and the Location header of each response.
const answersWith = (env, requests) => responsesWith(env, requests).map((r) => [r.status, r.headers.location || null]);

test('with PUBLIC_HOSTNAME, pages under the same name with "www." are redirected to it, and nothing else is', () => {
  const env = { PUBLIC_HOSTNAME: 'secrets.example.com' };
  const link = `/s/${'A'.repeat(22)}`;
  const www = 'www.secrets.example.com';
  assert.deepStrictEqual(answersWith(env, [['GET', '/', www], ['HEAD', '/', www], ['GET', `${link}?x=1`, 'WWW.Secrets.Example.COM'], ['GET', '/privacy', www], ['GET', '//evil.example/x', www]]), [
    [301, 'https://secrets.example.com/'],
    [301, 'https://secrets.example.com/'],
    [301, `https://secrets.example.com${link}?x=1`],
    [301, 'https://secrets.example.com/privacy'],
    [301, 'https://secrets.example.com/x'],
  ]);
  // The API answers under both names, because its clients do not follow redirects, and so does the health check.
  // The default host name of the platform stays available for the checks of a deployment.
  assert.deepStrictEqual(answersWith(env, [['GET', '/api/challenge', www], ['POST', '/api/secrets', www], ['POST', '/', www], ['GET', '/healthz', www], ['GET', '/', 'secrets.example.com'], ['GET', '/', 'app.azurewebsites.net'], ['GET', '/', 'www.evil.example']]),
    [[200, null], [403, null], [404, null], [200, null], [200, null], [200, null], [200, null]]);
});

test('PUBLIC_HOSTNAME can also be the name with "www."; without the setting, no host name is redirected', () => {
  const both = [['GET', '/', 'example.com'], ['GET', '/', 'www.example.com']];
  assert.deepStrictEqual(answersWith({ PUBLIC_HOSTNAME: 'www.example.com' }, both), [[301, 'https://www.example.com/'], [200, null]]);
  assert.deepStrictEqual(answersWith({}, both), [[200, null], [200, null]]);
});

const homePageWith = (env) => pageWith(env, '/');

function pageWith(env, route) {
  const script = "const {server}=require('./server.js');server.listen(0,async()=>{const r=await fetch('http://127.0.0.1:'+server.address().port+process.argv[1]);" +
    "console.log(JSON.stringify({csp:r.headers.get('content-security-policy'),html:await r.text()}));server.close();});";
  const r = spawnSync(process.execPath, ['-e', script, route], { cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 5000 });
  return JSON.parse(r.stdout.trim());
}

test('with PUBLIC_HOSTNAME, the home page has a title, a description and a picture for link previews; pages of secrets have none', () => {
  const env = { PUBLIC_HOSTNAME: 'secrets.example.com' };
  const tags = Object.fromEntries([...homePageWith(env).html.matchAll(/<meta property="(og:[a-z:]+)" content="([^"]+)">/g)].map((m) => m.slice(1)));
  // LinkedIn requires the title, the description, the picture and the address.
  assert.deepStrictEqual(Object.keys(tags).sort(), ['og:description', 'og:image', 'og:image:alt', 'og:title', 'og:type', 'og:url']);
  assert.match(tags['og:title'], /^Flicker/);
  assert.strictEqual(tags['og:url'], 'https://secrets.example.com/');
  assert.strictEqual(tags['og:image'], 'https://secrets.example.com/preview.png');
  // The preview of a link to a secret stays plain, so it cannot be mistaken for an advertisement.
  assert.doesNotMatch(pageWith(env, `/s/${'A'.repeat(22)}`).html, /og:|\{\{[A-Z_]+\}\}/);
  // The addresses must be absolute, so the tags require the setting.
  assert.doesNotMatch(homePageWith({}).html, /og:/);
});

test('the preview picture has the size that LinkedIn requires, and other sites can display and cache it', async () => {
  const res = await fetch(base + '/preview.png');
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('content-type'), 'image/png');
  assert.strictEqual(res.headers.get('cross-origin-resource-policy'), 'cross-origin');
  assert.strictEqual(res.headers.get('cache-control'), 'public, max-age=86400');
  assert.strictEqual(res.headers.get('x-content-type-options'), 'nosniff');
  const png = Buffer.from(await res.arrayBuffer());
  const [width, height] = [png.readUInt32BE(16), png.readUInt32BE(20)];
  assert.ok(width >= 1200 && height >= 627 && Math.abs(width / height - 1.91) < 0.02, `${width} x ${height}`);
  assert.ok(png.length < 100_000, `${png.length} bytes; every preview counts towards the daily traffic limit`);
  assert.strictEqual((await fetch(base + '/app.js')).headers.get('cross-origin-resource-policy'), 'same-origin', 'all other files stay restricted');
});

const HIDDEN_PAGES = [`/s/${'A'.repeat(22)}`, '/privacy', '/data-collection', '/terms', '/api-access'];
const WITH_ALL_PAGES = { PUBLIC_HOSTNAME: 'secrets.example.com', API_ACCESS_PAGE: '1', CONTACT_EMAIL: 'keys@example.com' };
function assertHidden(response, page) {
  assert.strictEqual(response.status, 200, page);
  assert.strictEqual(response.headers['x-robots-tag'], 'noindex, nofollow', page);
  assert.match(response.html, /<meta name="robots" content="noindex, nofollow">/, page);
}

test('by default, every page asks search engines not to list it', () => {
  const pages = ['/', ...HIDDEN_PAGES];
  for (const setting of [{}, { SEARCH_INDEXING: '0' }]) {
    responsesWith({ ...WITH_ALL_PAGES, ...setting }, pages.map((page) => ['GET', page, 'secrets.example.com'])).forEach((response, i) => {
      assertHidden(response, pages[i]);
      assert.doesNotMatch(response.html, /<meta name="description"/, pages[i]);
    });
  }
});

test('SEARCH_INDEXING lets search engines list the home page under PUBLIC_HOSTNAME, and nothing else', () => {
  const host = 'secrets.example.com';
  const [home, sameName, head, otherName, script, picture, ...pages] = responsesWith({ ...WITH_ALL_PAGES, SEARCH_INDEXING: '1' }, [
    ['GET', '/', host], ['GET', '/', 'Secrets.Example.COM'], ['HEAD', '/', host], ['GET', '/', 'app.azurewebsites.net'],
    ['HEAD', '/app.js', host], ['HEAD', '/preview.png', host], ...HIDDEN_PAGES.map((page) => ['GET', page, host]),
  ]);
  // Search engines apply the stricter rule if the header and the page differ, so both must permit the listing.
  for (const response of [home, sameName]) {
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers['x-robots-tag'], 'all');
    assert.doesNotMatch(response.html, /noindex|nofollow|\{\{[A-Z_]+\}\}/);
    assert.match(response.html, /<title>Flicker: [^<]+<\/title>/);
    assert.match(response.html, /<meta name="description" content="[^"]{50,160}">/);
  }
  assert.strictEqual(head.headers['x-robots-tag'], 'all');
  // Links to secrets are private, and the home page under a second name would be a duplicate.
  assertHidden(otherName, 'the home page under another host name');
  pages.forEach((response, i) => assertHidden(response, HIDDEN_PAGES[i]));
  assert.match(pages[0].html, /<title>Flicker<\/title>/);
  assert.doesNotMatch(pages[0].html, /<meta name="description"/);
  for (const file of [script, picture]) assert.strictEqual(file.headers['x-robots-tag'], 'noindex, nofollow');
  // Without the main host name, the server could not tell under which name the page is to be listed.
  const noName = runServer({ SEARCH_INDEXING: '1' });
  assert.strictEqual(noName.status, 1);
  assert.match(noName.stderr, /SEARCH_INDEXING needs PUBLIC_HOSTNAME/);
});

test('the donation button is off unless SUPPORT_URL is set', () => {
  const { html } = homePageWith({});
  assert.doesNotMatch(html, /coffee/i);
  assert.doesNotMatch(html, /\{\{[A-Z_]+\}\}/, 'no placeholder is left in the page');
  assert.doesNotMatch(html, /The decryption key is in the part of the link/);
  for (const off of ['', 'none']) assert.strictEqual(homePageWith({ SUPPORT_URL: off }).html, html, `SUPPORT_URL="${off}"`);
});

test('SUPPORT_URL displays a button with an icon next to the theme button, as a plain new-window link', () => {
  const { html, csp } = homePageWith({ SUPPORT_URL: 'https://example.org/tip?a=1&b="x"' });
  // The link that stands directly before the theme button: its attributes and its content.
  const [, attributes, content] = html.match(/<a ([^>]*)>((?:(?!<a |<\/a>)[\s\S])*)<\/a>\s*<button id="theme-toggle"/) || assert.fail('no link next to the theme button');
  assert.match(attributes, /href="https:\/\/example\.org\/tip\?a=1&amp;b=%22x%22" target="_blank" rel="noopener noreferrer"/);
  assert.match(content, /<svg [^>]*aria-hidden="true"/);
  assert.match(content, /Buy me a coffee/);
  assert.strictEqual(html.match(/Buy me a coffee/g).length, 1, 'displayed once');
  // Strict CSP still applies: the page loads nothing from the other site.
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /example\.org/);
  for (const bad of ['http://example.org', 'https://user:pw@example.org', 'not a url']) {
    assert.strictEqual(runServer({ SUPPORT_URL: bad }).status, 1, bad);
  }
});

test('page has a light/dark theme switch that stores nothing, and keeps every element the app script uses', () => {
  const html = homePageWith({}).html;
  assert.match(html, /<button id="theme-toggle" type="button"[^>]*aria-pressed="false"/);
  for (const id of ['view-create', 'view-link', 'view-reveal', 'view-secret', 'view-gone', 'secret', 'ttl', 'count', 'altcha-slot', 'create', 'create-error', 'link', 'copy', 'expires', 'another', 'reveal', 'reveal-error', 'plaintext', 'copy-secret', 'gone-msg']) {
    assert.match(html, new RegExp('id="' + id + '"'), id);
  }
  assert.doesNotMatch(html, /<script(?![^>]*src=)/i, 'no inline scripts');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.match(app, /theme-toggle/);
  assert.match(app, /prefers-color-scheme: dark/);
  // The policies promise no cookies or browser storage: the theme choice is not saved.
  assert.doesNotMatch(app, /localStorage|sessionStorage|document\.cookie|indexedDB/);
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'style.css'), 'utf8');
  assert.match(css, /\[data-theme="dark"\]/);
  assert.match(css, /:not\(\[data-theme="light"\]\)/);
});

test('policy pages explain links to other websites', async () => {
  for (const route of ['/privacy', '/data-collection', '/terms']) {
    assert.match(await (await fetch(base + route)).text(), /Buy me a coffee/, route);
  }
});

test('policy pages describe API usage counts, offline customer records, paid plans, emailed key requests and maintenance', async () => {
  const dc = await (await fetch(base + '/data-collection')).text();
  assert.match(dc, /links created per API key ID, per calendar month/);
  assert.match(dc, /offline, encrypted key records/);
  assert.match(await (await fetch(base + '/privacy')).text(), /number of links created with each key per calendar month/);
  assert.match(await (await fetch(base + '/terms')).text(), /Paid API access/);
  assert.match(await (await fetch(base + '/privacy')).text(), /API key requests \(only if you send one\)/);
  assert.match(dc, /API key requests you send us/);
  assert.match(await (await fetch(base + '/terms')).text(), /planned maintenance we may pause the creation of new secrets/);
});

// ---------- Create-only API (/api/v1) ----------

const apiCreate = (body, { auth = bearer(API), ip = newIp(), headers = {} } = {}) =>
  fetch(base + '/api/v1/secrets', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip, ...(auth ? { Authorization: auth } : {}), ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

test('API: a valid key creates a secret (ciphertext only) that the web reveal returns once', async () => {
  const res = await apiCreate({ data: CT, ttl: 3600 });
  assert.strictEqual(res.status, 201);
  const body = await res.json();
  assert.match(body.id, /^[A-Za-z0-9_-]{22}$/);
  assert.strictEqual(body.path, `/s/${body.id}`);
  assert.ok(Math.abs(body.expiresAt - (Date.now() + 3600_000)) < 5000);
  assert.deepStrictEqual(Object.keys(body).sort(), ['expiresAt', 'id', 'path']);
  const first = await read(body.id);
  assert.deepStrictEqual(await first.json(), { data: CT });
  assert.strictEqual((await read(body.id)).status, 404);
});

test('API: missing, malformed, unknown, wrong and expired keys are refused with 401', async () => {
  const cases = {
    missing: null,
    'not bearer': `Basic ${Buffer.from('a:b').toString('base64')}`,
    malformed: 'Bearer fk_short',
    'unknown id': bearer(mkKey('ffffffffffffffff')),
    'wrong secret': bearer({ id: API.id, secret: keyCrypto.randomBytes(32).toString('base64url') }),
    'hash instead of secret': `Bearer fk_${API.id}_${sha(API.secret).slice(0, 43)}`,
  };
  for (const [name, auth] of Object.entries(cases)) {
    const res = await apiCreate({ data: CT, ttl: 3600 }, { auth });
    assert.strictEqual(res.status, 401, name);
    assert.strictEqual(res.headers.get('www-authenticate'), 'Bearer', name);
    assert.deepStrictEqual(await res.json(), { error: 'Invalid or missing API key' }, name);
  }
  const expired = await apiCreate({ data: CT, ttl: 3600 }, { auth: bearer(EXPIRED) });
  assert.strictEqual(expired.status, 401);
  assert.deepStrictEqual(await expired.json(), { error: 'API key has expired' });
});

test('API: input is validated (ciphertext shape, allowed lifetimes, JSON content type)', async () => {
  assert.strictEqual((await apiCreate({ data: 'plain text secret!', ttl: 3600 })).status, 400);
  assert.strictEqual((await apiCreate({ data: 'A'.repeat(10), ttl: 3600 })).status, 400);
  assert.strictEqual((await apiCreate({ data: 'A'.repeat(256 * 1024 + 1), ttl: 3600 })).status, 400);
  const ttl = await apiCreate({ data: CT, ttl: 604800 });
  assert.strictEqual(ttl.status, 400);
  assert.match((await ttl.json()).error, /allowed values \(seconds\): 300, 1800, 3600, 14400, 43200, 86400/);
  assert.strictEqual((await apiCreate(JSON.stringify({ data: CT, ttl: 3600 }), { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.strictEqual((await apiCreate('{not json')).status, 400);
});

test('API: /api/v1/limits tells clients the allowed lifetimes and size cap', async () => {
  const res = await fetch(base + '/api/v1/limits', { headers: { Authorization: bearer(API), 'X-Forwarded-For': newIp() } });
  assert.strictEqual(res.status, 200);
  assert.deepStrictEqual(await res.json(), { ttls: [300, 1800, 3600, 14400, 43200, 86400], defaultTtl: 86400, maxCiphertextChars: 262144, maxPlaintextBytes: 196580, maintenance: null });
  assert.strictEqual((await fetch(base + '/api/v1/limits')).status, 401);
});

test('API: per-key rate limit applies, independent of client address', async () => {
  const statuses = [];
  for (let i = 0; i < 22; i++) statuses.push((await apiCreate({ data: CT, ttl: 300 }, { auth: bearer(RL), ip: newIp() })).status);
  assert.deepStrictEqual(statuses.slice(0, 20), Array(20).fill(201));
  assert.deepStrictEqual(statuses.slice(20), [429, 429]);
});

test('API: 10 failed authentications from one address lock it out for a minute, even with a valid key', async () => {
  const ip = newIp();
  for (let i = 0; i < 10; i++) assert.strictEqual((await apiCreate({ data: CT, ttl: 300 }, { ip, auth: bearer(mkKey('ffffffffffffffff')) })).status, 401);
  assert.strictEqual((await apiCreate({ data: CT, ttl: 300 }, { ip })).status, 429, 'valid key from the locked-out address');
  assert.strictEqual((await apiCreate({ data: CT, ttl: 300 }, { ip: newIp() })).status, 201, 'other addresses unaffected');
});

test('API: refused over plain HTTP, unknown paths 404, no CORS, key never echoed', async () => {
  const plain = await apiCreate({ data: CT, ttl: 300 }, { headers: { 'X-Forwarded-Proto': 'http' } });
  assert.strictEqual(plain.status, 403);
  for (const [method, p] of [['GET', '/api/v1/secrets'], ['POST', '/api/v1/secrets/AAAAAAAAAAAAAAAAAAAAAA'], ['GET', '/api/v1/nope'], ['DELETE', '/api/v1/secrets']]) {
    assert.strictEqual((await fetch(base + p, { method, headers: { Authorization: bearer(API), 'X-Forwarded-For': newIp() } })).status, 404, `${method} ${p}`);
  }
  const pre = await fetch(base + '/api/v1/secrets', { method: 'OPTIONS', headers: { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization' } });
  assert.strictEqual(pre.headers.get('access-control-allow-origin'), null);
  const bad = await apiCreate({ data: CT, ttl: 300 }, { auth: bearer({ id: API.id, secret: 'X'.repeat(43) }) });
  assert.ok(!(await bad.text()).includes('X'.repeat(43)));
});

// ---------- Plans, monthly quotas and usage ----------

const usageOf = (k, ip = newIp()) => fetch(base + '/api/v1/usage', { headers: { Authorization: bearer(k), 'X-Forwarded-For': ip } });

test('API plans: monthly quota stops creation after the limit and /api/v1/usage reports it', async () => {
  const before = await (await usageOf(PLAN)).json();
  assert.deepStrictEqual(before, { month: new Date().toISOString().slice(0, 7), linksCreated: 0, monthlyQuota: 2, remaining: 2, ratePerMinute: 50, keyExpiresAt: null });
  assert.strictEqual((await apiCreate({ data: CT, ttl: 300 }, { auth: bearer(PLAN) })).status, 201);
  assert.strictEqual((await apiCreate({ data: CT, ttl: 300 }, { auth: bearer(PLAN) })).status, 201);
  const over = await apiCreate({ data: CT, ttl: 300 }, { auth: bearer(PLAN) });
  assert.strictEqual(over.status, 429);
  assert.match((await over.json()).error, /Monthly quota/);
  const after = await (await usageOf(PLAN)).json();
  assert.strictEqual(after.linksCreated, 2, 'refused requests are not counted');
  assert.strictEqual(after.remaining, 0);
  // Failed requests (bad input) are not counted either.
  assert.strictEqual((await apiCreate({ data: 'bad', ttl: 300 }, { auth: bearer(API) })).status, 400);
  assert.strictEqual((await usageOf(API)).status, 200);
  assert.strictEqual((await usageOf(EXPIRED)).status, 401);
  assert.strictEqual((await fetch(base + '/api/v1/usage')).status, 401);
});

test('API plans: a key without a plan uses the server rate limit and has no quota', async () => {
  const u = await (await usageOf(API)).json();
  assert.strictEqual(u.monthlyQuota, null);
  assert.strictEqual(u.remaining, null);
  assert.strictEqual(u.ratePerMinute, 20);
});

test('API plans: the plan rate limit replaces the server default for that key', async () => {
  const statuses = [];
  for (let i = 0; i < 4; i++) statuses.push((await usageOf(SLOW)).status);
  assert.deepStrictEqual(statuses, [200, 200, 200, 429]);
});

test('API plans: invalid plan limits and USAGE_FILE values stop startup', () => {
  const zeroRate = runServer({ API_KEYS: `${API.id}:${sha(API.secret)}:0:0:10` });
  assert.strictEqual(zeroRate.status, 1);
  assert.match(zeroRate.stderr, /rate limit outside 1 to 100000/);
  const relative = runServer({ API_KEYS: `${API.id}:${sha(API.secret)}:0`, USAGE_FILE: 'usage.json' });
  assert.strictEqual(relative.status, 1);
  assert.match(relative.stderr, /USAGE_FILE must be an absolute path/);
});

test('API usage file: counts survive a restart, quotas carry over, and the file holds only ids and counts', async () => {
  const os = require('node:os');
  const fs = require('node:fs');
  const { spawn } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flicker-usage-'));
  const file = path.join(dir, 'data', 'usage.json');
  const Q = mkKey('e1e2c3d4e5f60718');
  const env = { PATH: process.env.PATH, API_KEYS: `${Q.id}:${sha(Q.secret)}:0:60:2`, USAGE_FILE: file, ALTCHA_HMAC_SECRET: 'x'.repeat(40) };
  const start = async () => {
    const p = 20000 + Math.floor(Math.random() * 12000); // below the range that systems use for outgoing connections
    const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...env, PORT: String(p) } });
    await new Promise((resolve, reject) => {
      child.stdout.on('data', (d) => /Listening/.test(d) && resolve());
      child.on('exit', (code) => reject(new Error(`server exited ${code}`)));
    });
    return { child, url: `http://127.0.0.1:${p}` };
  };
  const call = (url, route, init = {}) => fetch(url + route, { ...init, headers: { Authorization: bearer(Q), 'Content-Type': 'application/json', ...(init.headers || {}) } });
  const create = (url) => call(url, '/api/v1/secrets', { method: 'POST', body: JSON.stringify({ data: CT, ttl: 300 }) });
  let s = await start();
  try {
    assert.strictEqual((await create(s.url)).status, 201);
    await new Promise((r) => setTimeout(r, 2600)); // saved within 2 seconds
    const text = fs.readFileSync(file, 'utf8');
    const saved = JSON.parse(text);
    assert.strictEqual(saved.format, 'flicker-usage');
    assert.deepStrictEqual(saved.months[new Date().toISOString().slice(0, 7)], { [Q.id]: 1 });
    assert.ok(!text.includes(Q.secret) && !text.includes(sha(Q.secret)) && !text.includes('127.0.0.1'), 'no keys, fingerprints or addresses');
    if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    s.child.kill();
    await new Promise((r) => s.child.once('exit', r));
  }
  s = await start();
  try {
    assert.strictEqual((await (await call(s.url, '/api/v1/usage')).json()).linksCreated, 1, 'count restored after restart');
    assert.strictEqual((await create(s.url)).status, 201);
    assert.strictEqual((await create(s.url)).status, 429, 'quota of 2 applies across the restart');
  } finally {
    s.child.kill();
    await new Promise((r) => s.child.once('exit', r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('API: switched off (404 everywhere) when API_KEYS is not set', () => {
  const script = "const {server}=require('./server.js');server.listen(0,async()=>{const b='http://127.0.0.1:'+server.address().port;" +
    "const a=await fetch(b+'/api/v1/limits');const c=await fetch(b+'/api/v1/secrets',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});console.log(a.status+','+c.status);server.close();});";
  const r = spawnSync(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'), env: { PATH: process.env.PATH }, encoding: 'utf8', timeout: 5000 });
  assert.strictEqual(r.stdout.trim(), '404,404');
});
