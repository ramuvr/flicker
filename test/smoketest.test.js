'use strict';

// The build ID of a deployment package, and the smoke test (scripts/smoketest.js) with which the
// deployment workflow checks the package and the live site. Each server runs from a folder like
// the package that the workflow builds. The last test concerns the load test (scripts/loadtest.js).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const OLD = '00000000000000aa';
const NEW = '00000000000000bb';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildPackage(id) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flicker-pkg-'));
  fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(dir, 'server.js'));
  fs.cpSync(path.join(ROOT, 'public'), path.join(dir, 'public'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'build-id'), `${id}\n`);
  return dir;
}

async function start(t, dir, env = {}, port = 20000 + Math.floor(Math.random() * 12000)) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: { PATH: process.env.PATH, NODE_PATH: path.join(ROOT, 'node_modules'), ALTCHA_HMAC_SECRET: 'x'.repeat(40), ...env, PORT: String(port) },
  });
  const exited = new Promise((r) => child.once('exit', r));
  const stop = () => {
    child.kill();
    return exited;
  };
  t.after(stop);
  let output = '';
  child.stderr.on('data', (d) => (output += d));
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (d) => /Listening/.test(d) && resolve());
    exited.then((code) => reject(new Error(`server exited ${code}: ${output}`)));
  });
  return { url: `http://127.0.0.1:${port}`, port, stop };
}

const smokeTest = (url, ...args) => runScript('smoketest.js', '--url', url, ...args);

function runScript(name, ...args) {
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', name), ...args], { env: { PATH: process.env.PATH } });
  let output = '';
  child.stdout.on('data', (d) => (output += d));
  child.stderr.on('data', (d) => (output += d));
  return new Promise((r) => child.once('close', (code) => r({ code, output })));
}

test('/healthz names the build ID of the deployment package', async (t) => {
  const s = await start(t, buildPackage(NEW));
  assert.deepStrictEqual(await (await fetch(`${s.url}/healthz`)).json(), { ok: true, build: NEW });
});

test('smoke test waits until the new version has replaced the old one', async (t) => {
  const old = await start(t, buildPackage(OLD));
  const run = smokeTest(old.url, '--build', NEW, '--wait', '30');
  await sleep(1500);
  await old.stop();
  await start(t, buildPackage(NEW), {}, old.port);
  const { code, output } = await run;
  assert.strictEqual(code, 0, output);
  assert.match(output, /new version is not answering[\s\S]*passed/, 'saw the old version first');
});

test('smoke test fails if only the old version answers', async (t) => {
  const old = await start(t, buildPackage(OLD));
  const { code, output } = await smokeTest(old.url, '--build', NEW, '--wait', '2');
  assert.strictEqual(code, 1, output);
  assert.match(output, /failed.*new version is not answering/);
});

test('smoke test fails if no server answers', async () => {
  const { code, output } = await smokeTest('http://127.0.0.1:1');
  assert.strictEqual(code, 1, output);
  assert.match(output, /failed/);
});

test('smoke test compares the donation button with the expected address', async (t) => {
  const dir = buildPackage(NEW);
  const address = "https://example.com/it's/support?a=1&b=2"; // both special characters are escaped in the page
  const plain = await start(t, dir);
  const button = await start(t, dir, { SUPPORT_URL: address });
  const cases = [
    [plain, '', 0], [plain, ' None ', 0], [plain, address, 1],
    [button, address, 0], [button, 'none', 1], [button, 'https://example.com/other', 1],
  ];
  const results = await Promise.all(cases.map(([s, expected]) => smokeTest(s.url, '--support-url', expected)));
  results.forEach(({ code, output }, i) => {
    assert.strictEqual(code, cases[i][2], `case ${i + 1}: ${output}`);
    if (code) assert.match(output, /failed.*address of the donation button is/);
  });
});

test('smoke test passes during planned maintenance, when the home page has status 503', async (t) => {
  const dir = buildPackage(NEW);
  const file = path.join(dir, 'maintenance.json');
  const window = { from: Date.now() - 60_000, until: Date.now() + 600_000 };
  fs.writeFileSync(file, JSON.stringify({ format: 'flicker-maintenance', version: 1, window }));
  const s = await start(t, dir, { MAINTENANCE_FILE: file, SUPPORT_URL: 'https://example.com/support' });
  assert.strictEqual((await fetch(`${s.url}/`)).status, 503);
  const { code, output } = await smokeTest(s.url, '--build', NEW, '--support-url', 'https://example.com/support');
  assert.strictEqual(code, 0, output);
});

test('smoke test fails if the hosting platform changes an answer', async (t) => {
  const s = await start(t, buildPackage(NEW));
  // A platform in front of the server: it sets or removes headers, and answers one path with an error.
  const behindPlatform = async (headers, brokenPath) => {
    const platform = http.createServer(async (req, res) => {
      const r = await fetch(s.url + req.url);
      const all = { 'Content-Security-Policy': r.headers.get('content-security-policy'), ...headers };
      const sent = Object.fromEntries(Object.entries(all).filter(([, v]) => v));
      res.writeHead(req.url === brokenPath ? 500 : r.status, sent).end(await r.text());
    });
    await new Promise((r) => platform.listen(0, '127.0.0.1', r));
    t.after(() => platform.close());
    return smokeTest(`http://127.0.0.1:${platform.address().port}`);
  };
  const cases = [
    [{}, '', 0, /passed/],
    [{ 'Set-Cookie': 'ARRAffinity=1' }, '', 1, /sets a cookie/],
    [{ 'Content-Security-Policy': '' }, '', 1, /lacks Flicker's Content-Security-Policy/],
    [{}, '/healthz', 1, /healthz returned status 500/],
    [{}, '/', 1, /home page returned status 500/],
    [{}, '/privacy', 1, /privacy returned status 500/],
    [{}, '/api/challenge', 1, /no signed challenge/],
  ];
  const results = await Promise.all(cases.map(([headers, brokenPath]) => behindPlatform(headers, brokenPath)));
  results.forEach(({ code, output }, i) => {
    assert.strictEqual(code, cases[i][2], `case ${i + 1}: ${output}`);
    assert.match(output, cases[i][3]);
  });
});

test('the load test reports accepted and refused secrets, and --hold keeps the memory full before they are read back', async (t) => {
  const s = await start(t, buildPackage(NEW), { MAX_ITEMS: '4', RATE_LIMIT_PER_MIN: '1000', ALTCHA_COST: '10', ALTCHA_COUNTER_MIN: '1', ALTCHA_COUNTER_MAX: '20' });
  const run = runScript('loadtest.js', '--url', s.url, '--secrets', '6', '--size', '40', '--concurrency', '2', '--hold', '3', '--read');
  await sleep(2000);
  // The four accepted secrets still occupy the memory, so another one is refused.
  assert.match((await runScript('loadtest.js', '--url', s.url, '--secrets', '1', '--size', '40')).output, /Create: \{"503":1\}/);
  const { code, output } = await run;
  assert.strictEqual(code, 0, output);
  assert.match(output, /Create: \{"201":4,"503":2\}/);
  assert.match(output, /Read back: \{"200":4\}/);
  for (const hold of ['-1', 'abc']) assert.strictEqual((await runScript('loadtest.js', '--url', s.url, '--hold', hold)).code, 2, hold);
});
