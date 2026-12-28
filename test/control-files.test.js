'use strict';

// Keys file and maintenance file (applied without a restart), the optional API access page,
// and the key tool commands that write those files. Each test runs its own server process.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const TOOL = path.join(ROOT, 'admin', 'flicker-keys.js');
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');
const mkKey = (id) => ({ id, secret: crypto.randomBytes(32).toString('base64url') });
const bearer = (k) => `Bearer fk_${k.id}_${k.secret}`;
const entry = (k, extra = '') => `${k.id}:${sha(k.secret)}:0${extra}`;
const CT = 'A'.repeat(40);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'flicker-ctl-'));
const BASE_ENV = { PATH: process.env.PATH, ALTCHA_HMAC_SECRET: 'x'.repeat(40), CONTROL_FILE_CHECK_SECONDS: '1' };

async function startServer(env) {
  const port = 20000 + Math.floor(Math.random() * 12000); // below the range that systems use for outgoing connections
  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: { ...BASE_ENV, ...env, PORT: String(port) } });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => /Listening/.test(d) && resolve());
    child.on('exit', (code) => reject(new Error(`server exited ${code}: ${output}`)));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    output: () => output,
    stop: async () => {
      child.kill();
      await new Promise((r) => child.once('exit', r));
    },
  };
}
const writeKeys = (file, keys, plans = []) => {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ format: 'flicker-keys', version: 1, keys, plans }));
  fs.renameSync(`${file}.tmp`, file);
};
const writeWindow = (file, window) => {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ format: 'flicker-maintenance', version: 1, window }));
  fs.renameSync(`${file}.tmp`, file);
};
const apiCreate = (url, key, ttl = 300) =>
  fetch(`${url}/api/v1/secrets`, { method: 'POST', headers: { Authorization: bearer(key), 'Content-Type': 'application/json' }, body: JSON.stringify({ data: CT, ttl }) });
const reveal = (url, id) => fetch(`${url}/api/secrets/${id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
// Poll until the server has picked up a file change (checked every second in these tests).
async function until(fn, what) {
  for (let i = 0; i < 40; i++) {
    if (await fn()) return;
    await sleep(150);
  }
  assert.fail(`timed out waiting for: ${what}`);
}

test('keys file: keys are added, revoked and replaced without a restart; unread secrets survive; bad files are ignored', async () => {
  const dir = tmp();
  const file = path.join(dir, 'keys.json');
  const A = mkKey('1111111111111111');
  const B = mkKey('2222222222222222');
  const s = await startServer({ KEYS_FILE: file });
  try {
    assert.strictEqual((await apiCreate(s.url, A)).status, 404, 'API off until the file exists');
    writeKeys(file, [entry(A)]);
    await until(async () => (await apiCreate(s.url, A)).status === 201, 'key A accepted');
    const kept = await (await apiCreate(s.url, A)).json();

    writeKeys(file, [entry(B, ':60:0')]); // revoke A, add B
    await until(async () => (await apiCreate(s.url, A)).status === 401, 'key A revoked');
    assert.strictEqual((await apiCreate(s.url, B)).status, 201);

    fs.writeFileSync(file, 'not json at all');
    await sleep(2500);
    assert.strictEqual((await apiCreate(s.url, B)).status, 201, 'invalid file ignored, previous keys stay');
    writeKeys(file, [`fk_${A.id}_${A.secret}`]);
    await sleep(2500);
    assert.strictEqual((await apiCreate(s.url, B)).status, 201, 'a file holding a raw key is refused');

    const r = await reveal(s.url, kept.id);
    assert.strictEqual(r.status, 200, 'secret created before the key changes is still there (no restart)');
    assert.match(s.output(), /KEYS_FILE: ignored/);
    assert.ok(!s.output().includes(A.secret), 'raw key never echoed');
  } finally {
    await s.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('control file settings are validated at startup', () => {
  const run = (env) => spawnSync(process.execPath, ['server.js'], { cwd: ROOT, env: { ...BASE_ENV, PORT: '0', ...env }, encoding: 'utf8', timeout: 10000 });
  const both = run({ KEYS_FILE: '/tmp/k.json', API_KEYS: entry(mkKey('3333333333333333')) });
  assert.strictEqual(both.status, 1);
  assert.match(both.stderr, /Set either API_KEYS or KEYS_FILE, not both/);
  assert.match(run({ KEYS_FILE: 'keys.json' }).stderr, /KEYS_FILE must be an absolute path/);
  assert.match(run({ MAINTENANCE_FILE: 'm.json' }).stderr, /MAINTENANCE_FILE must be an absolute path/);
  assert.match(run({ CONTROL_FILE_CHECK_SECONDS: '0' }).stderr, /CONTROL_FILE_CHECK_SECONDS/);
  assert.match(run({ API_ACCESS_PAGE: '1' }).stderr, /API_ACCESS_PAGE needs CONTACT_EMAIL/);
  assert.match(run({ API_ACCESS_PAGE: '1', CONTACT_EMAIL: 'not-an-email' }).stderr, /API_ACCESS_PAGE needs CONTACT_EMAIL/);
});

test('maintenance: banner and shorter lifetimes before the window; maintenance page and 503 during it; links still open; ends by file', async () => {
  const dir = tmp();
  const keys = path.join(dir, 'keys.json');
  const mfile = path.join(dir, 'maintenance.json');
  const A = mkKey('4444444444444444');
  writeKeys(keys, [entry(A)]);
  const now = Date.now();
  writeWindow(mfile, { from: now + 3600_000, until: now + 7200_000, note: 'Moving to a <bigger> server' });
  const s = await startServer({ KEYS_FILE: keys, MAINTENANCE_FILE: mfile });
  try {
    // Before the window.
    let page = await fetch(`${s.url}/`);
    let html = await page.text();
    assert.strictEqual(page.status, 200);
    assert.match(html, /class="maint-banner"/);
    assert.match(html, /Moving to a &lt;bigger&gt; server/, 'note is HTML-escaped');
    assert.deepStrictEqual([...html.matchAll(/<option value="(\d+)"/g)].map((m) => Number(m[1])), [300, 1800], 'only lifetimes ending before the window');
    const limits = await (await fetch(`${s.url}/api/v1/limits`, { headers: { Authorization: bearer(A) } })).json();
    assert.deepStrictEqual(limits.ttls, [300, 1800]);
    assert.strictEqual(limits.maintenance.from, now + 3600_000);
    const long = await apiCreate(s.url, A, 3600);
    assert.strictEqual(long.status, 400);
    assert.match((await long.json()).error, /planned maintenance starts/);
    const created = await (await apiCreate(s.url, A, 300)).json();
    assert.ok(created.id);

    // Less than the shortest lifetime before the start: creation paused already.
    writeWindow(mfile, { from: Date.now() + 120_000, until: Date.now() + 3600_000 });
    await until(async () => (await fetch(`${s.url}/`)).status === 503, 'creation paused shortly before the window');
    assert.match(await (await fetch(`${s.url}/`)).text(), /Planned maintenance is about to start/);

    // During the window.
    writeWindow(mfile, { from: Date.now() - 60_000, until: Date.now() + 3600_000 });
    await until(async () => /under maintenance/.test(await (await fetch(`${s.url}/`)).text()), 'maintenance page');
    page = await fetch(`${s.url}/`);
    html = await page.text();
    assert.strictEqual(page.status, 503);
    assert.ok(Number(page.headers.get('retry-after')) > 3000);
    assert.match(html, /Down since/);
    assert.match(html, /Expected back/);
    assert.match(html, /<time datetime="[^"]+" data-local>/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, 'no inline scripts');
    assert.match(page.headers.get('content-security-policy'), /script-src 'self'/);
    const blocked = await apiCreate(s.url, A, 300);
    assert.strictEqual(blocked.status, 503);
    assert.ok((await blocked.json()).maintenance.until > Date.now());
    assert.strictEqual((await fetch(`${s.url}/s/${created.id}`)).status, 200, 'reveal page still served');
    assert.strictEqual((await reveal(s.url, created.id)).status, 200, 'existing link still opens');
    assert.strictEqual((await fetch(`${s.url}/healthz`)).status, 200, 'health check unaffected');

    // Ended by the operator.
    writeWindow(mfile, null);
    await until(async () => (await fetch(`${s.url}/`)).status === 200, 'back to normal');
    assert.doesNotMatch(await (await fetch(`${s.url}/`)).text(), /maint-banner/);
    assert.strictEqual((await apiCreate(s.url, A, 3600)).status, 201);
  } finally {
    await s.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('maintenance window ends by itself at the expected time', async () => {
  const dir = tmp();
  const mfile = path.join(dir, 'maintenance.json');
  writeWindow(mfile, { from: Date.now() - 60_000, until: Date.now() + 2500 });
  const s = await startServer({ MAINTENANCE_FILE: mfile });
  try {
    assert.strictEqual((await fetch(`${s.url}/`)).status, 503);
    await until(async () => (await fetch(`${s.url}/`)).status === 200, 'window over');
  } finally {
    await s.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('API access page: off by default; when on, lists public plans (escaped), composes an email, stores nothing', async () => {
  const dir = tmp();
  const keys = path.join(dir, 'keys.json');
  writeKeys(keys, [], [{ name: 'starter', rate: 30, quota: 1000, note: 'A$9 <per> month' }, { name: 'pro', rate: 120, quota: 0 }]);
  const off = await startServer({});
  try {
    assert.strictEqual((await fetch(`${off.url}/api-access`)).status, 404);
    assert.strictEqual((await fetch(`${off.url}/api-access.js`)).status, 404);
    assert.doesNotMatch(await (await fetch(`${off.url}/`)).text(), /href="\/api-access"/);
  } finally {
    await off.stop();
  }
  const on = await startServer({ KEYS_FILE: keys, API_ACCESS_PAGE: '1', CONTACT_EMAIL: 'keys@example.com' });
  try {
    const res = await fetch(`${on.url}/api-access`);
    const html = await res.text();
    assert.strictEqual(res.status, 200);
    assert.strictEqual((await fetch(`${on.url}/api-access`, { method: 'HEAD' })).status, 200);
    assert.match(html, /data-contact="keys@example.com"/);
    assert.match(html, /<td>starter<\/td><td>30<\/td><td>1,000<\/td><td>A\$9 &lt;per&gt; month<\/td>/);
    assert.match(html, /<td>pro<\/td><td>120<\/td><td>Unlimited<\/td>/);
    assert.match(html, /<option value="starter">/);
    assert.doesNotMatch(html, /<form[^>]*action=/, 'no form posts anywhere');
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, 'no inline scripts');
    assert.match(res.headers.get('content-security-policy'), /form-action 'none'/);
    const js = await (await fetch(`${on.url}/api-access.js`)).text();
    assert.match(js, /mailto:/);
    assert.doesNotMatch(js, /fetch\(|XMLHttpRequest|sendBeacon/, 'the page sends nothing to the server');
    assert.match(await (await fetch(`${on.url}/`)).text(), /<a href="\/api-access">API access<\/a>/);
  } finally {
    await on.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('key tool: export --file writes active keys and public plans only; maintenance commands require an end time', () => {
  const dir = tmp();
  const env = { PATH: process.env.PATH, FLICKER_VAULT: path.join(dir, 'k.vault'), FLICKER_VAULT_PASSPHRASE: 'control files test pass' };
  const run = (args) => spawnSync(process.execPath, [TOOL, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(run(['init']).status, 0);
  assert.strictEqual(run(['plan', 'set', 'starter', '--rate', '30', '--quota', '1000', '--note', 'A$9', '--public', 'yes']).status, 0);
  assert.strictEqual(run(['plan', 'set', 'secret-deal', '--rate', '500', '--quota', '0']).status, 0);
  assert.strictEqual(run(['plan', 'set', 'x', '--rate', '1', '--quota', '1', '--public', 'maybe']).status, 1);
  const created = run(['create', '--label', 'Acme Pty Ltd', '--ref', 'INV-9', '--plan', 'starter']);
  const revoked = run(['create', '--label', 'Gone']);
  const revokedId = revoked.stdout.match(/fk_([0-9a-f]{16})_/)[1];
  assert.strictEqual(run(['revoke', revokedId]).status, 0);
  const out = run(['export', '--file', 'keys.json']);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.match(out.stdout, /az webapp deploy .*--clean false --restart false .*--target-path \/home\/data\/flicker-keys.json/);
  const text = fs.readFileSync(path.join(dir, 'keys.json'), 'utf8');
  const doc = JSON.parse(text);
  assert.strictEqual(doc.format, 'flicker-keys');
  assert.strictEqual(doc.keys.length, 1, 'revoked key left out');
  assert.match(doc.keys[0], new RegExp(`^${created.stdout.match(/fk_([0-9a-f]{16})_/)[1]}:[0-9a-f]{64}:0:30:1000$`));
  assert.deepStrictEqual(doc.plans, [{ name: 'starter', rate: 30, quota: 1000, note: 'A$9' }], 'only public plans');
  assert.ok(!/Acme|INV-9|fk_/.test(text), 'no customer details or keys');
  assert.match(run(['plan', 'list']).stdout, /starter .* public /);

  const noEnd = run(['maintenance', 'schedule', '--from', 'now']);
  assert.strictEqual(noEnd.status, 1);
  assert.match(noEnd.stderr, /--until is required: say when the site is expected to be back/);
  assert.strictEqual(run(['maintenance', 'schedule', '--from', 'now', '--until', '2020-01-01T00:00Z']).status, 1);
  assert.strictEqual(run(['maintenance', 'schedule', '--from', 'tomorrow', '--until', '2099-01-01T00:00Z']).status, 1);
  const later = new Date(Date.now() + 3 * 3600_000).toISOString();
  const ok = run(['maintenance', 'schedule', '--from', 'now', '--until', later, '--note', 'Upgrade']);
  assert.strictEqual(ok.status, 0, ok.stderr);
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'flicker-maintenance.json'), 'utf8'));
  assert.strictEqual(m.format, 'flicker-maintenance');
  assert.strictEqual(m.window.until, Date.parse(later));
  assert.strictEqual(m.window.note, 'Upgrade');
  const ext = new Date(Date.now() + 5 * 3600_000).toISOString();
  assert.strictEqual(run(['maintenance', 'extend', '--until', ext]).status, 0);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'flicker-maintenance.json'), 'utf8')).window.until, Date.parse(ext));
  assert.strictEqual(run(['maintenance', 'end']).status, 0);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'flicker-maintenance.json'), 'utf8')).window, null);
  assert.match(run(['maintenance', 'show']).stdout, /No maintenance planned/);
  fs.rmSync(dir, { recursive: true, force: true });
});
