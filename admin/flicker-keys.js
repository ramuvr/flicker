#!/usr/bin/env node
'use strict';

// Offline API key administration. Run this on the administrator's own computer, never on
// the web server. Keys are recorded in an encrypted vault file (AES-256-GCM, key derived
// from a passphrase with scrypt). The vault keeps each key's id, label, dates and a SHA-256
// fingerprint of its secret; the secret itself is shown once, at creation, and stored
// nowhere. The web server receives only the fingerprints, via the API_KEYS setting that the
// `export` command prints.
//
//   node admin/flicker-keys.js init
//   node admin/flicker-keys.js create --label "Deploy pipeline" [--expires 2027-06-30]
//   node admin/flicker-keys.js list
//   node admin/flicker-keys.js revoke <id>
//   node admin/flicker-keys.js export
//
// Vault location: --vault <file>, else FLICKER_VAULT, else ~/.flicker/keys.vault.
// Passphrase: prompted (hidden); FLICKER_VAULT_PASSPHRASE is read instead if set (for
// automation only: environment variables can be visible to other local processes).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');

const KDF = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const AAD = Buffer.from('flicker-keys-vault-v1');
const MIN_PASSPHRASE = 12;

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) fail(`${a} needs a value`);
      out[a.slice(2)] = v;
      i++;
    } else out._.push(a);
  }
  return out;
}

function vaultPath(args) {
  return path.resolve(args.vault || process.env.FLICKER_VAULT || path.join(os.homedir(), '.flicker', 'keys.vault'));
}

function askHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    rl._writeToOutput = (s) => {
      if (s.includes(question)) rl.output.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stderr.write('\n');
      resolve(answer);
    });
  });
}

async function getPassphrase(confirm) {
  if (process.env.FLICKER_VAULT_PASSPHRASE) return process.env.FLICKER_VAULT_PASSPHRASE;
  if (!process.stdin.isTTY) fail('No terminal to ask for the vault passphrase; run interactively or set FLICKER_VAULT_PASSPHRASE');
  const p = await askHidden('Vault passphrase: ');
  if (confirm) {
    if ((await askHidden('Repeat passphrase: ')) !== p) fail('The passphrases do not match');
  }
  return p;
}

function deriveKey(passphrase, salt) {
  return crypto.scryptSync(passphrase.normalize('NFKC'), salt, 32, KDF);
}

function encryptVault(records, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv, { authTagLength: 16 });
  cipher.setAAD(AAD);
  const ct = Buffer.concat([cipher.update(JSON.stringify({ keys: records })), cipher.final()]);
  return JSON.stringify(
    { format: 'flicker-keys-vault', version: 1, kdf: { name: 'scrypt', N: KDF.N, r: KDF.r, p: KDF.p, salt: salt.toString('base64') }, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ct.toString('base64') },
    null,
    2,
  );
}

function decryptVault(text, passphrase) {
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    fail('The vault file is not valid (not JSON)');
  }
  if (v.format !== 'flicker-keys-vault' || v.version !== 1 || v.kdf?.name !== 'scrypt') fail('Not a flicker key vault, or an unsupported version');
  try {
    const key = crypto.scryptSync(passphrase.normalize('NFKC'), Buffer.from(v.kdf.salt, 'base64'), 32, { N: v.kdf.N, r: v.kdf.r, p: v.kdf.p, maxmem: KDF.maxmem });
    const tag = Buffer.from(v.tag, 'base64');
    if (tag.length !== 16) throw new Error('bad tag length'); // never accept a truncated GCM tag
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(v.iv, 'base64'), { authTagLength: 16 });
    d.setAAD(AAD);
    d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(Buffer.from(v.data, 'base64')), d.final()]).toString('utf8')).keys;
  } catch {
    fail('Could not open the vault: wrong passphrase, or the file has been altered');
  }
}

function writeVault(file, records, passphrase) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, encryptVault(records, passphrase), { mode: 0o600 });
  fs.renameSync(tmp, file); // atomic replace: a crash never leaves a half-written vault
  try {
    fs.chmodSync(file, 0o600);
    if (fs.existsSync(`${file}.bak`)) fs.chmodSync(`${file}.bak`, 0o600);
  } catch {
    /* non-POSIX file systems */
  }
}

async function openVault(file) {
  if (!fs.existsSync(file)) fail(`No vault at ${file}. Create one with: node admin/flicker-keys.js init`);
  const passphrase = await getPassphrase(false);
  return { passphrase, records: decryptVault(fs.readFileSync(file, 'utf8'), passphrase) };
}

const isActive = (r, now = Date.now()) => !r.revokedAt && (!r.expiresAt || Date.parse(r.expiresAt) > now);
const apiKeysValue = (records) =>
  records
    .filter((r) => isActive(r))
    .map((r) => `${r.id}:${r.hash}:${r.expiresAt ? Math.floor(Date.parse(r.expiresAt) / 1000) : 0}`)
    .join(',');

function printExport(records) {
  const value = apiKeysValue(records);
  console.log('\nServer setting API_KEYS (replace the whole value; contains no usable keys):');
  console.log(value || '(empty: no active keys, the API will be switched off)');
}

function warnIfInsideRepository(file) {
  let dir = path.dirname(file);
  while (true) {
    if (fs.existsSync(path.join(dir, '.git'))) {
      console.error(`Warning: the vault is inside a git working copy (${dir}). Keep it outside any repository.`);
      return;
    }
    const up = path.dirname(dir);
    if (up === dir) return;
    dir = up;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [command, target] = args._;
  const file = vaultPath(args);

  if (command === 'init') {
    if (fs.existsSync(file)) fail(`A vault already exists at ${file}`);
    warnIfInsideRepository(file);
    const passphrase = await getPassphrase(true);
    if (passphrase.length < MIN_PASSPHRASE) fail(`Use a passphrase of at least ${MIN_PASSPHRASE} characters`);
    writeVault(file, [], passphrase);
    console.log(`Created an empty encrypted vault at ${file}. Keep an offline backup and the passphrase in a password manager.`);
    return;
  }

  if (command === 'create') {
    const label = String(args.label || '').trim();
    if (!label || label.length > 100 || /[\u0000-\u001f\u007f]/.test(label)) fail('Give --label "who or what the key is for" (1 to 100 characters)');
    let expiresAt = null;
    if (args.expires) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(args.expires) || Number.isNaN(Date.parse(`${args.expires}T23:59:59Z`))) fail('--expires must be a date like 2027-06-30');
      expiresAt = new Date(`${args.expires}T23:59:59Z`).toISOString();
      if (Date.parse(expiresAt) <= Date.now()) fail('--expires must be in the future');
    }
    const { passphrase, records } = await openVault(file);
    let id;
    do id = crypto.randomBytes(8).toString('hex');
    while (records.some((r) => r.id === id));
    const secret = crypto.randomBytes(32).toString('base64url'); // 256 bits
    const hash = crypto.createHash('sha256').update(secret).digest('hex');
    records.push({ id, label, hash, createdAt: new Date().toISOString(), expiresAt, revokedAt: null });
    writeVault(file, records, passphrase);
    console.log(`New API key for "${label}" (id ${id}${expiresAt ? `, expires ${expiresAt.slice(0, 10)}` : ', no expiry'}):\n`);
    console.log(`  fk_${id}_${secret}\n`);
    console.log('Give it to its user through a secure channel. It is shown only this once and is not stored anywhere.');
    printExport(records);
    return;
  }

  if (command === 'list') {
    const { records } = await openVault(file);
    if (!records.length) return console.log('No keys yet.');
    for (const r of records) {
      const status = r.revokedAt ? `revoked ${r.revokedAt.slice(0, 10)}` : isActive(r) ? 'active' : 'expired';
      console.log(`${r.id}  ${status.padEnd(18)} created ${r.createdAt.slice(0, 10)}  expires ${r.expiresAt ? r.expiresAt.slice(0, 10) : 'never     '}  ${r.label}`);
    }
    return;
  }

  if (command === 'revoke') {
    if (!/^[0-9a-f]{16}$/.test(target || '')) fail('Give the 16-character key id to revoke (see the list command)');
    const { passphrase, records } = await openVault(file);
    const r = records.find((k) => k.id === target);
    if (!r) fail(`No key with id ${target}`);
    if (r.revokedAt) fail(`Key ${target} is already revoked`);
    r.revokedAt = new Date().toISOString();
    writeVault(file, records, passphrase);
    console.log(`Revoked ${target} ("${r.label}"). It stops working once the server's API_KEYS setting is updated.`);
    printExport(records);
    return;
  }

  if (command === 'export') {
    const { records } = await openVault(file);
    printExport(records);
    return;
  }

  console.error('Usage: node admin/flicker-keys.js <init | create --label TEXT [--expires YYYY-MM-DD] | list | revoke ID | export> [--vault FILE]');
  process.exit(command ? 2 : 0);
}

main();
