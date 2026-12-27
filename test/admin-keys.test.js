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

// ---------- Plans, customers, usage, backup and maintenance ----------

const { applyKeystrokes } = require('../admin/flicker-keys.js');

test('hidden passphrase input: backspace, Ctrl-U and arrow keys edit the value; nothing is echoed', () => {
  // The prompt writes nothing per keystroke; this checks the editing logic it relies on.
  let r = applyKeystrokes('', 'secretXX\x7f\x7f');
  assert.deepStrictEqual(r, { value: 'secret', done: false });
  r = applyKeystrokes(r.value, '\x1b[D\x1b[Cpass\b\b\bass');
  assert.deepStrictEqual(r, { value: 'secretpass', done: false }, 'arrow keys ignored, \\b also deletes');
  assert.deepStrictEqual(applyKeystrokes('abc', '\x15xyz\r'), { value: 'xyz', done: true });
  assert.deepStrictEqual(applyKeystrokes('abc', '\x03'), { value: '', cancelled: true });
  assert.deepStrictEqual(applyKeystrokes('', 'pässwörd😀\x7f\n'), { value: 'pässwörd', done: true }, 'deletes whole characters');
  const src = fs.readFileSync(TOOL, 'utf8');
  assert.match(src, /setRawMode\(true\)/);
  assert.doesNotMatch(src, /_writeToOutput/, 'no readline echo filter that leaks on line redraws');
});

test('a folder given as the vault path means keys.vault inside it', () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'flicker-folder-'));
  const r = spawnSync(process.execPath, [TOOL, 'init'], { env: { PATH: process.env.PATH, FLICKER_VAULT: folder, FLICKER_VAULT_PASSPHRASE: PASS }, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(folder, 'keys.vault')));
  fs.rmSync(folder, { recursive: true, force: true });
});

let sold;
test('plans: set validates limits, keys on a plan export rate and quota, keys without a plan stay 3-part', () => {
  assert.strictEqual(run(['plan', 'set', 'Bad Name', '--rate', '10', '--quota', '5']).status, 1);
  assert.strictEqual(run(['plan', 'set', 'basic', '--rate', '0', '--quota', '5']).status, 1);
  assert.strictEqual(run(['plan', 'set', 'basic', '--rate', '10', '--quota', '-1']).status, 1);
  assert.strictEqual(run(['plan', 'set', 'basic', '--rate', '30', '--quota', '1000', '--note', 'A$9/month']).status, 0);
  assert.strictEqual(run(['plan', 'set', 'pro', '--rate', '120', '--quota', '0']).status, 0);
  assert.strictEqual(run(['create', '--label', 'X', '--plan', 'missing']).status, 1, 'unknown plan refused');
  const r = run(['create', '--label', 'Acme Pty Ltd', '--ref', 'INV-1001', '--plan', 'basic', '--expires', '2099-12-31']);
  assert.strictEqual(r.status, 0, r.stderr);
  const m = keyIn(r.stdout);
  sold = { id: m[1], secret: m[2] };
  const entries = exportLine(r.stdout).split(',');
  assert.match(entries.find((e) => e.startsWith(sold.id)), new RegExp(`^${sold.id}:[0-9a-f]{64}:\\d+:30:1000$`));
  const contractor = entries.find((e) => !e.startsWith(sold.id));
  assert.strictEqual(contractor.split(':').length, 3, 'keys without a plan keep the old format');
  const plans = run(['plan', 'list']).stdout;
  assert.match(plans, /basic\s+30\/min\s+1000 links\/month\s+1 active keys\s+private\s+A\$9\/month/);
  assert.match(plans, /pro\s+120\/min\s+unlimited/);
  assert.ok(!fs.readFileSync(vault, 'utf8').includes('Acme'), 'customer details encrypted');
});

test('plans: changing a plan re-exports its keys; a plan in use cannot be removed', () => {
  const r = run(['plan', 'set', 'basic', '--rate', '40', '--quota', '2000']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(exportLine(r.stdout), new RegExp(`${sold.id}:[0-9a-f]{64}:\\d+:40:2000`));
  assert.strictEqual(run(['plan', 'remove', 'basic']).status, 1);
  assert.strictEqual(run(['plan', 'remove', 'pro']).status, 0);
});

test('update moves a key between plans, renews or removes expiry, and edits label and reference', () => {
  assert.strictEqual(run(['plan', 'set', 'pro', '--rate', '120', '--quota', '0']).status, 0);
  let r = run(['update', sold.id, '--plan', 'pro', '--expires', 'never', '--ref', 'INV-1002']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(exportLine(r.stdout), new RegExp(`${sold.id}:[0-9a-f]{64}:0:120:0`));
  r = run(['update', sold.id, '--plan', 'none']);
  assert.strictEqual(exportLine(r.stdout).split(',').find((e) => e.startsWith(sold.id)).split(':').length, 3);
  assert.strictEqual(run(['update', sold.id, '--plan', 'basic']).status, 0);
  assert.strictEqual(run(['update', sold.id]).status, 1, 'nothing to change');
  assert.strictEqual(run(['update', sold.id, '--expires', '2001-01-01']).status, 1);
  const show = run(['show', sold.id]).stdout;
  assert.match(show, /Acme Pty Ltd/);
  assert.match(show, /INV-1002/);
  assert.match(show, /basic \(40\/min, 2000 links\/month\)/);
});

test('after create, plan set, update and revoke, the displayed command writes a keys file with the change', () => {
  const folder = path.join(dir, 'vault folder'); // the space checks the quotation marks
  fs.mkdirSync(folder);
  const env = { ...process.env, FLICKER_VAULT_PASSPHRASE: PASS };
  const tool = (...args) => {
    const r = spawnSync(process.execPath, [TOOL, ...args, '--vault', folder], { env, encoding: 'utf8', timeout: 30000 });
    assert.strictEqual(r.status, 0, r.stderr);
    return r.stdout;
  };
  // Runs the command in a shell, as an administrator would, and returns the entries of the file.
  const follow = (out) => {
    const command = out.match(/^ +(node admin\/flicker-keys\.js export .*)$/m)?.[1];
    assert.ok(command, `no command for the keys file in this output:\n${out}`);
    assert.ok(out.indexOf(command) < out.indexOf('API_KEYS'), 'the keys file comes before the API_KEYS setting');
    const r = spawnSync(command, { shell: true, cwd: path.join(__dirname, '..'), env, encoding: 'utf8', timeout: 30000 });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(fs.readFileSync(path.join(folder, 'flicker-keys.json'), 'utf8')).keys;
  };
  tool('init');
  tool('plan', 'set', 'basic', '--rate', '30', '--quota', '1000');
  const created = tool('create', '--label', 'Acme Pty Ltd', '--plan', 'basic');
  const id = keyIn(created)[1];
  assert.match(follow(created).join(), new RegExp(`^${id}:[0-9a-f]{64}:0:30:1000$`));
  assert.match(follow(tool('plan', 'set', 'basic', '--rate', '40', '--quota', '2000')).join(), new RegExp(`^${id}:[0-9a-f]{64}:0:40:2000$`));
  assert.match(follow(tool('update', id, '--plan', 'none')).join(), new RegExp(`^${id}:[0-9a-f]{64}:0$`));
  assert.deepStrictEqual(follow(tool('revoke', id)), []);
});

test('list --csv is spreadsheet-safe', () => {
  assert.strictEqual(run(['create', '--label', '=HYPERLINK("http://evil")', '--ref', 'a,b']).status, 0);
  const csv = run(['list', '--csv']).stdout.trim().split('\n');
  assert.strictEqual(csv[0], 'id,status,label,ref,plan,created,expires,revoked');
  const row = csv.find((l) => l.includes('HYPERLINK'));
  assert.match(row, /,"'=HYPERLINK\(""http:\/\/evil""\)","a,b",/, 'formula neutralised and quoted');
  assert.ok(!csv.join('\n').includes(sold.secret));
});

test('usage import: reads the server usage file, keeps the higher count on re-import, reports against quotas', () => {
  const month = new Date().toISOString().slice(0, 7);
  const file = path.join(dir, 'usage.json');
  fs.writeFileSync(file, JSON.stringify({ format: 'flicker-usage', version: 1, updatedAt: '2027-01-31T00:00:00Z', months: { [month]: { [sold.id]: 500 }, '2026-01': { [sold.id]: 7 } } }));
  assert.strictEqual(run(['usage', 'import', file]).status, 0);
  fs.writeFileSync(file, JSON.stringify({ format: 'flicker-usage', version: 1, months: { [month]: { [sold.id]: 300 } } }));
  assert.strictEqual(run(['usage', 'import', file]).status, 0);
  const report = run(['usage', 'report']).stdout;
  assert.match(report, new RegExp(`${sold.id}\\s+500 / 2000\\s+25%\\s+plan basic`));
  const csv = run(['usage', 'report', '--month', '2026-01', '--csv']).stdout;
  assert.match(csv, new RegExp(`^${sold.id},Acme Pty Ltd,INV-1002,basic,2000,7,0%$`, 'm'));
  assert.match(run(['show', sold.id]).stdout, /500 links/);
  fs.writeFileSync(file, JSON.stringify({ format: 'something-else', months: {} }));
  assert.strictEqual(run(['usage', 'import', file]).status, 1);
  fs.writeFileSync(file, JSON.stringify({ format: 'flicker-usage', version: 1, months: { [month]: { 'not-an-id': 1 } } }));
  assert.strictEqual(run(['usage', 'import', file]).status, 1);
});

test('backup writes a checked copy elsewhere; verify finds problems; passphrase change re-encrypts', () => {
  const out = path.join(dir, 'usb');
  assert.strictEqual(run(['backup']).status, 1, '--to required');
  assert.strictEqual(run(['backup', '--to', dir]).status, 1, 'not the same folder as the vault');
  const b = run(['backup', '--to', out]);
  assert.strictEqual(b.status, 0, b.stderr);
  const copy = path.join(out, fs.readdirSync(out)[0]);
  assert.match(path.basename(copy), /^keys-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.vault$/);
  assert.strictEqual(fs.readFileSync(copy, 'utf8'), fs.readFileSync(vault, 'utf8'));
  const v = run(['verify']);
  assert.strictEqual(v.status, 0, v.stderr);
  assert.match(v.stdout, /No problems found/);

  const NEW = 'a different long passphrase 456';
  const c = spawnSync(process.execPath, [TOOL, 'passphrase', '--vault', vault], { env: { PATH: process.env.PATH, FLICKER_VAULT_PASSPHRASE: PASS, FLICKER_NEW_VAULT_PASSPHRASE: NEW }, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(c.status, 0, c.stderr);
  assert.strictEqual(run(['list']).status, 1, 'old passphrase no longer opens it');
  assert.strictEqual(run(['list'], NEW).status, 0);
  assert.ok(!fs.existsSync(`${vault}.bak`), 'old-passphrase .bak removed');
  assert.strictEqual(spawnSync(process.execPath, [TOOL, 'list', '--vault', copy], { env: { PATH: process.env.PATH, FLICKER_VAULT_PASSPHRASE: PASS }, encoding: 'utf8', timeout: 30000 }).status, 0, 'old backup opens with the old passphrase');
});
