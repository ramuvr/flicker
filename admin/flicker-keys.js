#!/usr/bin/env node
'use strict';

// Offline API key administration. Run this on the administrator's own computer, never on
// the web server; it makes no network connections. Keys, customer labels, plans and imported
// usage figures are kept in an encrypted vault file (AES-256-GCM, key derived from a
// passphrase with scrypt). For each key the vault keeps its id, label, optional customer
// reference, plan, dates and a SHA-256 fingerprint of its secret; the secret itself is shown
// once, at creation, and stored nowhere. The web server receives only fingerprints and plan
// limits, via the API_KEYS setting that this tool prints.
//
//   node admin/flicker-keys.js init
//   node admin/flicker-keys.js plan set NAME --rate N --quota N [--note TEXT]
//   node admin/flicker-keys.js plan list | plan remove NAME
//   node admin/flicker-keys.js create --label TEXT [--plan NAME] [--ref TEXT] [--expires YYYY-MM-DD]
//   node admin/flicker-keys.js update ID [--plan NAME|none] [--expires YYYY-MM-DD|never] [--label TEXT] [--ref TEXT]
//   node admin/flicker-keys.js list [--csv] | show ID | revoke ID | export
//   node admin/flicker-keys.js usage import FILE | usage report [--month YYYY-MM] [--csv]
//   node admin/flicker-keys.js backup --to FOLDER | verify | passphrase
//
// Vault location: --vault <file or folder>, else FLICKER_VAULT, else ~/.flicker/keys.vault.
// A folder means "keys.vault inside that folder".
// Passphrase: prompted with nothing echoed; FLICKER_VAULT_PASSPHRASE is read instead if set
// (for automation only: environment variables can be visible to other local processes).

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KDF = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const AAD = Buffer.from('flicker-keys-vault-v1');
const MIN_PASSPHRASE = 12;
const ID_RE = /^[0-9a-f]{16}$/;
const PLAN_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_RATE = 100000; // per minute, same ceiling as API_RATE_LIMIT_PER_MIN
const MAX_QUOTA = 1_000_000_000; // per month

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--csv') {
      out.csv = true;
    } else if (a.startsWith('--')) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) fail(`${a} needs a value`);
      out[a.slice(2)] = v;
      i++;
    } else out._.push(a);
  }
  return out;
}

// A path that is an existing folder, or ends with a slash, means keys.vault inside it.
function vaultPath(args) {
  const given = args.vault || process.env.FLICKER_VAULT || path.join(os.homedir(), '.flicker', 'keys.vault');
  let p = path.resolve(given);
  if (/[\\/]$/.test(given) || (fs.existsSync(p) && fs.statSync(p).isDirectory())) p = path.join(p, 'keys.vault');
  return p;
}

// Hidden input. Applies one chunk of raw keyboard input to the typed value without echoing
// anything. Backspace deletes a character, Ctrl-U clears, Enter finishes, Ctrl-C cancels;
// arrow keys and other escape sequences are ignored. Exported for tests.
function applyKeystrokes(value, chunk) {
  const clean = String(chunk).replace(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|O.|.)?/g, '');
  let v = value;
  for (const ch of clean) {
    if (ch === '\r' || ch === '\n' || ch === '\u0004') return { value: v, done: true };
    if (ch === '\u0003') return { value: '', cancelled: true };
    if (ch === '\u007f' || ch === '\b') v = Array.from(v).slice(0, -1).join('');
    else if (ch === '\u0015') v = '';
    else if (ch >= ' ') v += ch;
  }
  return { value: v, done: false };
}

function askHidden(question) {
  return new Promise((resolve) => {
    const input = process.stdin;
    process.stderr.write(question);
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    let value = '';
    const onData = (chunk) => {
      const r = applyKeystrokes(value, chunk);
      value = r.value;
      if (!r.done && !r.cancelled) return;
      input.removeListener('data', onData);
      input.setRawMode(false);
      input.pause();
      process.stderr.write('\n');
      if (r.cancelled) process.exit(130);
      resolve(value);
    };
    input.on('data', onData);
  });
}

async function getPassphrase(confirm, label = 'Vault passphrase: ') {
  if (process.env.FLICKER_VAULT_PASSPHRASE && label === 'Vault passphrase: ') return process.env.FLICKER_VAULT_PASSPHRASE;
  if (process.env.FLICKER_NEW_VAULT_PASSPHRASE && label !== 'Vault passphrase: ') return process.env.FLICKER_NEW_VAULT_PASSPHRASE;
  if (!process.stdin.isTTY) fail('No terminal to ask for the vault passphrase; run interactively or set FLICKER_VAULT_PASSPHRASE');
  const p = await askHidden(label);
  if (confirm) {
    if ((await askHidden('Repeat passphrase: ')) !== p) fail('The passphrases do not match');
  }
  return p;
}

function deriveKey(passphrase, salt) {
  return crypto.scryptSync(passphrase.normalize('NFKC'), salt, 32, KDF);
}

// The vault's encrypted content: { keys: [...], plans: [...], usage: { 'YYYY-MM': { id: n } } }.
// Vaults written before plans existed hold only keys; the other parts default to empty.
function encryptVault(data, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', deriveKey(passphrase, salt), iv, { authTagLength: 16 });
  cipher.setAAD(AAD);
  const ct = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()]);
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
  let data;
  try {
    const key = crypto.scryptSync(passphrase.normalize('NFKC'), Buffer.from(v.kdf.salt, 'base64'), 32, { N: v.kdf.N, r: v.kdf.r, p: v.kdf.p, maxmem: KDF.maxmem });
    const tag = Buffer.from(v.tag, 'base64');
    if (tag.length !== 16) throw new Error('bad tag length'); // never accept a truncated GCM tag
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(v.iv, 'base64'), { authTagLength: 16 });
    d.setAAD(AAD);
    d.setAuthTag(tag);
    data = JSON.parse(Buffer.concat([d.update(Buffer.from(v.data, 'base64')), d.final()]).toString('utf8'));
  } catch {
    fail('Could not open the vault: wrong passphrase, or the file has been altered');
  }
  return { keys: data.keys || [], plans: data.plans || [], usage: data.usage || {} };
}

function writeVault(file, data, passphrase) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, encryptVault(data, passphrase), { mode: 0o600 });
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
  return { passphrase, vault: decryptVault(fs.readFileSync(file, 'utf8'), passphrase) };
}

const isActive = (r, now = Date.now()) => !r.revokedAt && (!r.expiresAt || Date.parse(r.expiresAt) > now);
const statusOf = (r) => (r.revokedAt ? `revoked ${r.revokedAt.slice(0, 10)}` : isActive(r) ? 'active' : 'expired');
const findPlan = (vault, name) => vault.plans.find((p) => p.name === name);

// Server entry per active key: id:fingerprint:expiry, plus :ratePerMinute:monthlyQuota when
// the key has a plan (0 quota = unlimited).
function apiKeysValue(vault) {
  return vault.keys
    .filter((r) => isActive(r))
    .map((r) => {
      const base = `${r.id}:${r.hash}:${r.expiresAt ? Math.floor(Date.parse(r.expiresAt) / 1000) : 0}`;
      const plan = r.plan && findPlan(vault, r.plan);
      return plan ? `${base}:${plan.ratePerMinute}:${plan.monthlyQuota}` : base;
    })
    .join(',');
}

function printExport(vault) {
  const value = apiKeysValue(vault);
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

function text(value, name, max) {
  const s = String(value ?? '').trim();
  if (!s || s.length > max || /[\u0000-\u001f\u007f]/.test(s)) fail(`Give ${name} (1 to ${max} characters, no control characters)`);
  return s;
}

function intArg(value, name, min, max) {
  if (!/^\d+$/.test(String(value ?? ''))) fail(`${name} must be a whole number`);
  const n = Number(value);
  if (n < min || n > max) fail(`${name} must be between ${min} and ${max}`);
  return n;
}

function dateArg(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T23:59:59Z`))) fail('--expires must be a date like 2027-06-30');
  const iso = new Date(`${value}T23:59:59Z`).toISOString();
  if (Date.parse(iso) <= Date.now()) fail('--expires must be in the future');
  return iso;
}

function planArg(vault, name) {
  if (!PLAN_RE.test(name)) fail('Plan names use lower-case letters, digits and hyphens (up to 32 characters)');
  if (!findPlan(vault, name)) fail(`No plan named "${name}". Create it first: node admin/flicker-keys.js plan set ${name} --rate 60 --quota 1000`);
  return name;
}

const csvCell = (v) => {
  const s = String(v ?? '');
  // Leading = + - @ would make spreadsheets treat a label as a formula.
  const safe = /^[=+\-@]/.test(s) ? `'${s}` : s;
  return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
};
const printCsv = (rows) => rows.forEach((r) => console.log(r.map(csvCell).join(',')));
const quotaText = (q) => (q ? String(q) : 'unlimited');
const thisMonth = () => new Date().toISOString().slice(0, 7);

function findKey(vault, id) {
  if (!ID_RE.test(id || '')) fail('Give the 16-character key id (see the list command)');
  const r = vault.keys.find((k) => k.id === id);
  if (!r) fail(`No key with id ${id}`);
  return r;
}

// Reads a usage file downloaded from the server (USAGE_FILE). It holds only key ids and
// monthly counts. Counts only grow within a month, so the higher figure wins on re-import.
function importUsage(vault, fileText) {
  let u;
  try {
    u = JSON.parse(fileText);
  } catch {
    fail('The usage file is not valid JSON');
  }
  if (u.format !== 'flicker-usage' || u.version !== 1 || typeof u.months !== 'object' || !u.months) fail('Not a flicker usage file (expected the file named by the server setting USAGE_FILE)');
  let entries = 0;
  for (const [month, counts] of Object.entries(u.months)) {
    if (!MONTH_RE.test(month) || typeof counts !== 'object' || !counts) fail(`Unexpected month entry "${String(month).slice(0, 20)}" in the usage file`);
    for (const [id, n] of Object.entries(counts)) {
      if (!ID_RE.test(id) || !Number.isSafeInteger(n) || n < 0) fail('Unexpected key entry in the usage file');
      vault.usage[month] = vault.usage[month] || {};
      vault.usage[month][id] = Math.max(vault.usage[month][id] || 0, n);
      entries++;
    }
  }
  return { entries, updatedAt: typeof u.updatedAt === 'string' ? u.updatedAt.slice(0, 25) : 'unknown' };
}

const USAGE = `Usage: node admin/flicker-keys.js <command> [--vault FILE|FOLDER]

  init                                   create an empty encrypted vault
  plan set NAME --rate N --quota N [--note TEXT]
                                         add or change a plan (rate per minute; links per month, 0 = unlimited)
  plan list | plan remove NAME
  create --label TEXT [--plan NAME] [--ref TEXT] [--expires YYYY-MM-DD]
                                         issue a key (shown once)
  update ID [--plan NAME|none] [--expires YYYY-MM-DD|never] [--label TEXT] [--ref TEXT]
  list [--csv] | show ID | revoke ID | export
  usage import FILE                      import the usage file downloaded from the server
  usage report [--month YYYY-MM] [--csv] links created per key against its plan
  backup --to FOLDER                     write a dated copy of the vault and check it opens
  verify                                 open the vault and check its contents
  passphrase                             change the vault passphrase`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [command, sub, third] = args._;
  const file = vaultPath(args);

  if (command === 'init') {
    if (fs.existsSync(file)) fail(`A vault already exists at ${file}`);
    warnIfInsideRepository(file);
    const passphrase = await getPassphrase(true);
    if (passphrase.length < MIN_PASSPHRASE) fail(`Use a passphrase of at least ${MIN_PASSPHRASE} characters`);
    writeVault(file, { keys: [], plans: [], usage: {} }, passphrase);
    console.log(`Created an empty encrypted vault at ${file}. Keep an offline backup and the passphrase in a password manager.`);
    return;
  }

  if (command === 'plan') {
    if (sub === 'set') {
      const name = String(third || '');
      if (!PLAN_RE.test(name)) fail('Give a plan name: lower-case letters, digits and hyphens (up to 32 characters)');
      const ratePerMinute = intArg(args.rate, '--rate (requests per minute)', 1, MAX_RATE);
      const monthlyQuota = intArg(args.quota, '--quota (links per month, 0 = unlimited)', 0, MAX_QUOTA);
      const note = args.note === undefined ? undefined : text(args.note, '--note', 200);
      const { passphrase, vault } = await openVault(file);
      const existing = findPlan(vault, name);
      if (existing) Object.assign(existing, { ratePerMinute, monthlyQuota, ...(note !== undefined && { note }), updatedAt: new Date().toISOString() });
      else vault.plans.push({ name, ratePerMinute, monthlyQuota, note: note || '', createdAt: new Date().toISOString() });
      writeVault(file, vault, passphrase);
      const users = vault.keys.filter((k) => k.plan === name && isActive(k)).length;
      console.log(`${existing ? 'Updated' : 'Added'} plan "${name}": ${ratePerMinute} requests per minute, ${quotaText(monthlyQuota)} links per month. Active keys on it: ${users}.`);
      if (existing && users) printExport(vault);
      return;
    }
    if (sub === 'list') {
      const { vault } = await openVault(file);
      if (!vault.plans.length) return console.log('No plans yet. Keys without a plan use the server defaults (API_RATE_LIMIT_PER_MIN, no monthly quota).');
      for (const p of vault.plans) {
        const users = vault.keys.filter((k) => k.plan === p.name && isActive(k)).length;
        console.log(`${p.name.padEnd(16)} ${String(p.ratePerMinute).padStart(6)}/min  ${quotaText(p.monthlyQuota).padStart(10)} links/month  ${String(users).padStart(4)} active keys  ${p.note || ''}`);
      }
      return;
    }
    if (sub === 'remove') {
      const { passphrase, vault } = await openVault(file);
      const plan = findPlan(vault, String(third || ''));
      if (!plan) fail(`No plan named "${third || ''}"`);
      const users = vault.keys.filter((k) => k.plan === plan.name && !k.revokedAt);
      if (users.length) fail(`Plan "${plan.name}" is used by ${users.length} key(s) that are not revoked. Move them first: update ID --plan OTHER`);
      vault.plans = vault.plans.filter((p) => p !== plan);
      writeVault(file, vault, passphrase);
      console.log(`Removed plan "${plan.name}".`);
      return;
    }
    fail('Use: plan set NAME --rate N --quota N | plan list | plan remove NAME');
  }

  if (command === 'create') {
    const label = text(args.label, '--label "who the key is for"', 100);
    const ref = args.ref === undefined ? '' : text(args.ref, '--ref (order or invoice reference)', 100);
    const expiresAt = args.expires ? dateArg(args.expires) : null;
    const { passphrase, vault } = await openVault(file);
    const plan = args.plan ? planArg(vault, args.plan) : null;
    let id;
    do id = crypto.randomBytes(8).toString('hex');
    while (vault.keys.some((r) => r.id === id));
    const secret = crypto.randomBytes(32).toString('base64url'); // 256 bits
    const hash = crypto.createHash('sha256').update(secret).digest('hex');
    vault.keys.push({ id, label, ref, plan, hash, createdAt: new Date().toISOString(), expiresAt, revokedAt: null });
    writeVault(file, vault, passphrase);
    console.log(`New API key for "${label}" (id ${id}${plan ? `, plan ${plan}` : ''}${expiresAt ? `, expires ${expiresAt.slice(0, 10)}` : ', no expiry'}):\n`);
    console.log(`  fk_${id}_${secret}\n`);
    console.log('Give it to its user through a secure channel. It is shown only this once and is not stored anywhere.');
    printExport(vault);
    return;
  }

  if (command === 'update') {
    if (args.plan === undefined && args.expires === undefined && args.label === undefined && args.ref === undefined) fail('Give at least one of --plan, --expires, --label, --ref');
    const { passphrase, vault } = await openVault(file);
    const r = findKey(vault, sub);
    if (r.revokedAt) fail(`Key ${r.id} is revoked; issue a new key instead`);
    if (args.plan !== undefined) r.plan = args.plan === 'none' ? null : planArg(vault, args.plan);
    if (args.expires !== undefined) r.expiresAt = args.expires === 'never' ? null : dateArg(args.expires);
    if (args.label !== undefined) r.label = text(args.label, '--label', 100);
    if (args.ref !== undefined) r.ref = text(args.ref, '--ref', 100);
    r.updatedAt = new Date().toISOString();
    writeVault(file, vault, passphrase);
    console.log(`Updated ${r.id} ("${r.label}"): plan ${r.plan || 'none (server defaults)'}, expires ${r.expiresAt ? r.expiresAt.slice(0, 10) : 'never'}. The change applies once the server's API_KEYS setting is updated.`);
    printExport(vault);
    return;
  }

  if (command === 'list') {
    const { vault } = await openVault(file);
    if (args.csv) {
      printCsv([['id', 'status', 'label', 'ref', 'plan', 'created', 'expires', 'revoked']]);
      printCsv(vault.keys.map((r) => [r.id, statusOf(r).split(' ')[0], r.label, r.ref || '', r.plan || '', r.createdAt.slice(0, 10), r.expiresAt ? r.expiresAt.slice(0, 10) : '', r.revokedAt ? r.revokedAt.slice(0, 10) : '']));
      return;
    }
    if (!vault.keys.length) return console.log('No keys yet.');
    for (const r of vault.keys) {
      console.log(`${r.id}  ${statusOf(r).padEnd(18)} created ${r.createdAt.slice(0, 10)}  expires ${r.expiresAt ? r.expiresAt.slice(0, 10) : 'never     '}  plan ${(r.plan || '-').padEnd(12)} ${r.label}${r.ref ? ` [${r.ref}]` : ''}`);
    }
    return;
  }

  if (command === 'show') {
    const { vault } = await openVault(file);
    const r = findKey(vault, sub);
    const plan = r.plan && findPlan(vault, r.plan);
    const month = thisMonth();
    console.log(`Key        ${r.id}\nLabel      ${r.label}\nReference  ${r.ref || '-'}\nStatus     ${statusOf(r)}\nCreated    ${r.createdAt.slice(0, 10)}\nExpires    ${r.expiresAt ? r.expiresAt.slice(0, 10) : 'never'}`);
    console.log(`Plan       ${plan ? `${plan.name} (${plan.ratePerMinute}/min, ${quotaText(plan.monthlyQuota)} links/month)` : 'none (server defaults)'}`);
    console.log(`Usage      ${vault.usage[month]?.[r.id] || 0} links in ${month} (as of the last usage import)`);
    return;
  }

  if (command === 'revoke') {
    const { passphrase, vault } = await openVault(file);
    const r = findKey(vault, sub);
    if (r.revokedAt) fail(`Key ${r.id} is already revoked`);
    r.revokedAt = new Date().toISOString();
    writeVault(file, vault, passphrase);
    console.log(`Revoked ${r.id} ("${r.label}"). It stops working once the server's API_KEYS setting is updated.`);
    printExport(vault);
    return;
  }

  if (command === 'export') {
    const { vault } = await openVault(file);
    printExport(vault);
    return;
  }

  if (command === 'usage') {
    if (sub === 'import') {
      if (!third || !fs.existsSync(third)) fail('Give the path of the usage file downloaded from the server');
      const fileText = fs.readFileSync(third, 'utf8');
      const { passphrase, vault } = await openVault(file);
      const { entries, updatedAt } = importUsage(vault, fileText);
      writeVault(file, vault, passphrase);
      console.log(`Imported ${entries} monthly count(s) (server file written ${updatedAt}). You can delete the downloaded file now.`);
      return;
    }
    if (sub === 'report') {
      const month = args.month || thisMonth();
      if (!MONTH_RE.test(month)) fail('--month must look like 2027-01');
      const { vault } = await openVault(file);
      const counts = vault.usage[month] || {};
      const rows = vault.keys
        .filter((r) => counts[r.id] || isActive(r))
        .map((r) => {
          const plan = r.plan && findPlan(vault, r.plan);
          const quota = plan ? plan.monthlyQuota : 0;
          const used = counts[r.id] || 0;
          return [r.id, r.label, r.ref || '', r.plan || '', quota ? String(quota) : 'unlimited', String(used), quota ? `${Math.round((used / quota) * 100)}%` : ''];
        });
      if (args.csv) {
        printCsv([['id', 'label', 'ref', 'plan', 'monthly_quota', `links_${month}`, 'quota_used']]);
        printCsv(rows);
        return;
      }
      console.log(`Links created in ${month} (as of the last usage import):`);
      if (!rows.length) return console.log('No keys with usage or active status.');
      for (const r of rows) console.log(`${r[0]}  ${r[5].padStart(8)} / ${r[4].padEnd(9)} ${r[6].padStart(5)}  plan ${(r[3] || '-').padEnd(12)} ${r[1]}${r[2] ? ` [${r[2]}]` : ''}`);
      return;
    }
    fail('Use: usage import FILE | usage report [--month YYYY-MM] [--csv]');
  }

  if (command === 'backup') {
    if (!args.to) fail('Give --to FOLDER (for example a USB drive) for the backup copy');
    const { passphrase } = await openVault(file); // proves the vault opens before copying it
    const dir = path.resolve(args.to);
    if (path.dirname(path.resolve(file)) === dir) fail('Back up to a different folder or drive from the vault itself');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    const dest = path.join(dir, `keys-${stamp}.vault`);
    fs.copyFileSync(file, dest, fs.constants.COPYFILE_EXCL);
    try {
      fs.chmodSync(dest, 0o600);
    } catch {
      /* non-POSIX file systems */
    }
    decryptVault(fs.readFileSync(dest, 'utf8'), passphrase); // the copy opens with the same passphrase
    console.log(`Backup written and checked: ${dest}`);
    return;
  }

  if (command === 'verify') {
    const { vault } = await openVault(file);
    const problems = [];
    const ids = new Set();
    for (const k of vault.keys) {
      if (!ID_RE.test(k.id) || !/^[0-9a-f]{64}$/.test(k.hash)) problems.push(`key ${String(k.id).slice(0, 16)} has a malformed id or fingerprint`);
      if (ids.has(k.id)) problems.push(`key id ${k.id} appears twice`);
      ids.add(k.id);
      if (k.plan && !findPlan(vault, k.plan)) problems.push(`key ${k.id} refers to missing plan "${k.plan}"`);
    }
    const active = vault.keys.filter((k) => isActive(k)).length;
    console.log(`Vault ${file} opens. Keys: ${vault.keys.length} (${active} active). Plans: ${vault.plans.length}. Months of usage: ${Object.keys(vault.usage).length}.`);
    if (problems.length) {
      console.error(`Problems found:\n  - ${problems.join('\n  - ')}`);
      process.exit(1);
    }
    console.log('No problems found.');
    return;
  }

  if (command === 'passphrase') {
    const { vault } = await openVault(file);
    const next = await getPassphrase(true, 'New passphrase: ');
    if (next.length < MIN_PASSPHRASE) fail(`Use a passphrase of at least ${MIN_PASSPHRASE} characters`);
    writeVault(file, vault, next);
    if (fs.existsSync(`${file}.bak`)) fs.rmSync(`${file}.bak`); // the old copy still opens with the old passphrase
    console.log('Passphrase changed. Make a new backup now; older backups still open only with the old passphrase.');
    return;
  }

  console.error(USAGE);
  process.exit(command ? 2 : 0);
}

if (require.main === module) main();
module.exports = { applyKeystrokes, apiKeysValue, importUsage };
