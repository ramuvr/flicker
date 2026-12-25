'use strict';

// Offline key administration tool (admin/flicker-keys.js).

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const TOOL = path.join(__dirname, '..', 'admin', 'flicker-keys.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flicker-vault-'));
const vault = path.join(dir, 'keys.vault');
const PASS = 'a long test passphrase 123';
const run = (args, pass = PASS) =>
  spawnSync(process.execPath, [TOOL, ...args, '--vault', vault], { env: { PATH: process.env.PATH, FLICKER_VAULT_PASSPHRASE: pass }, encoding: 'utf8', timeout: 30000 });
const keyIn = (out) => out.match(/fk_([0-9a-f]{16})_([A-Za-z0-9_-]{43})/);
const exportLine = (out) => out.trim().split('\n').at(-1);

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('init refuses a short passphrase, then creates an owner-only encrypted vault', () => {
  const short = run(['init'], 'short');
  assert.strictEqual(short.status, 1);
  assert.match(short.stderr, /at least 12 characters/);
  const ok = run(['init']);
  assert.strictEqual(ok.status, 0, ok.stderr);
  // Owner-only permission bits exist on Linux and macOS. Windows ignores them and protects
  // the file through its folder's access list (the user profile is private by default).
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(vault).mode & 0o777, 0o600);
  const v = JSON.parse(fs.readFileSync(vault, 'utf8'));
  assert.strictEqual(v.format, 'flicker-keys-vault');
  assert.strictEqual(v.kdf.name, 'scrypt');
  assert.ok(v.kdf.N >= 2 ** 17);
  assert.strictEqual(run(['init']).status, 1, 'never overwrites an existing vault');
});

let first;
test('create shows the key once, stores only its fingerprint, and prints a server setting', () => {
  const r = run(['create', '--label', 'CI pipeline']);
  assert.strictEqual(r.status, 0, r.stderr);
  const m = keyIn(r.stdout);
  assert.ok(m, 'key printed');
  first = { id: m[1], secret: m[2] };
  const hash = crypto.createHash('sha256').update(first.secret).digest('hex');
  assert.strictEqual(exportLine(r.stdout), `${first.id}:${hash}:0`);
  const file = fs.readFileSync(vault, 'utf8');
  assert.ok(!file.includes(first.secret) && !file.includes(hash) && !file.includes('CI pipeline'), 'vault reveals nothing in plain text');
});

test('expiry dates are validated and carried into the server setting', () => {
  assert.strictEqual(run(['create', '--label', 'x', '--expires', '2020-01-01']).status, 1);
  assert.strictEqual(run(['create', '--label', 'x', '--expires', 'tomorrow']).status, 1);
  assert.strictEqual(run(['create', '--label', '']).status, 1);
  const r = run(['create', '--label', 'Contractor', '--expires', '2099-06-30']);
  assert.strictEqual(r.status, 0, r.stderr);
  const id = keyIn(r.stdout)[1];
  const entry = exportLine(r.stdout).split(',').find((e) => e.startsWith(id));
  assert.strictEqual(entry.split(':')[2], String(Date.parse('2099-06-30T23:59:59Z') / 1000));
});

test('list shows ids, status and labels but no secrets', () => {
  const r = run(['list']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`${first.id}\\s+active.*CI pipeline`));
  assert.match(r.stdout, /Contractor/);
  assert.ok(!r.stdout.includes(first.secret));
});

test('revoke removes the key from the server setting', () => {
  const r = run(['revoke', first.id]);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(!exportLine(r.stdout).includes(first.id));
  assert.match(run(['list']).stdout, new RegExp(`${first.id}\\s+revoked`));
  assert.strictEqual(run(['revoke', first.id]).status, 1, 'already revoked');
  assert.ok(!exportLine(run(['export']).stdout).includes(first.id));
});

test('a wrong passphrase or an altered vault is refused and nothing changes', () => {
  const before = fs.readFileSync(vault, 'utf8');
  const wrong = run(['create', '--label', 'x'], 'wrong passphrase!!');
  assert.strictEqual(wrong.status, 1);
  assert.match(wrong.stderr, /wrong passphrase, or the file has been altered/);
  assert.strictEqual(fs.readFileSync(vault, 'utf8'), before);

  const v = JSON.parse(before);
  const data = Buffer.from(v.data, 'base64');
  data[0] ^= 1;
  fs.writeFileSync(vault, JSON.stringify({ ...v, data: data.toString('base64') }));
  assert.strictEqual(run(['list']).status, 1);

  // A truncated authentication tag must be refused, not accepted as a weaker check.
  fs.writeFileSync(vault, JSON.stringify({ ...v, tag: Buffer.from(v.tag, 'base64').subarray(0, 4).toString('base64') }));
  assert.strictEqual(run(['list']).status, 1);
  fs.writeFileSync(vault, before);
  assert.strictEqual(run(['list']).status, 0, 'original vault still opens');
});
