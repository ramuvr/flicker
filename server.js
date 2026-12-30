'use strict';

// One-time self-destructing secret links.
// The server only ever sees ciphertext: encryption happens in the browser and
// the key lives in the URL fragment (#...), which browsers never send to servers.
// Ciphertext is held in memory only, deleted on first read or on expiry.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const altcha = require('altcha-lib');
const { deriveKey } = require('altcha-lib/algorithms/pbkdf2');

// ---------- Configuration (environment variables) ----------
// Every setting is checked at startup. An invalid value stops the server with a clear
// message instead of starting with silently wrong limits (for example a negative rate
// limit, or a bot check that fails on every request while health checks look fine).
const configErrors = [];
function numberSetting(name, fallback, min, max, whole = false) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!(value >= min && value <= max) || (whole && !Number.isInteger(value))) {
    configErrors.push(`${name}=${JSON.stringify(raw)} must be a ${whole ? 'whole number' : 'number'} from ${min} to ${max}`);
    return fallback;
  }
  return value;
}
const intSetting = (name, fallback, min, max) => numberSetting(name, fallback, min, max, true);
function boolSetting(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const v = raw.trim().toLowerCase();
  if (['1', 'true', 'on', 'yes'].includes(v)) return true;
  if (['0', 'false', 'off', 'no'].includes(v)) return false;
  configErrors.push(`${name}=${JSON.stringify(raw)} must be 1 or 0 (true or false)`);
  return fallback;
}

const PORT = intSetting('PORT', 8080, 0, 65535);
const MAX_CIPHERTEXT_BYTES = 256 * 1024; // ~190 KB of plaintext
const MIN_CIPHERTEXT_CHARS = 38; // 12-byte IV + 16-byte GCM tag, base64url
const MAX_BODY_BYTES = MAX_CIPHERTEXT_BYTES + 8 * 1024; // room for the ALTCHA payload
const MAX_ITEMS = intSetting('MAX_ITEMS', 10000, 1, 1000000);
// Cap on total ciphertext held in memory, so a flood of large secrets cannot exhaust RAM.
const MAX_TOTAL_BYTES = intSetting('MAX_TOTAL_MB', 100, 1, 16384) * 1024 * 1024;
// Link lifetime. The sender picks a preset; presets above the operator's maximum are
// hidden. Default 24 hours (or the maximum, if lower).
const MAX_SECRET_TTL_HOURS = intSetting('MAX_SECRET_TTL_HOURS', 24, 1, 168);
const TTL_PRESETS = [300, 1800, 3600, 14400, 43200, 86400, 259200, 604800]; // 5 min ... 7 days
const MAX_TTL_SECONDS = MAX_SECRET_TTL_HOURS * 3600;
const ALLOWED_TTLS = TTL_PRESETS.filter((t) => t <= MAX_TTL_SECONDS);
if (!ALLOWED_TTLS.includes(MAX_TTL_SECONDS)) ALLOWED_TTLS.push(MAX_TTL_SECONDS); // e.g. 48 h
const DEFAULT_TTL = ALLOWED_TTLS.includes(86400) ? 86400 : MAX_TTL_SECONDS;
const RATE_LIMIT_PER_MIN = intSetting('RATE_LIMIT_PER_MIN', 30, 1, 100000);
const MAX_TRACKED_CLIENTS = 100000;
// Optional, for hosts that charge for outgoing data: once this much has been sent in a day (UTC),
// the site pauses until the next day. 1 GB is 1,000,000,000 bytes. Default 0: no limit.
const DAILY_TRAFFIC_LIMIT_GB = numberSetting('DAILY_TRAFFIC_LIMIT_GB', 0, 0, 100000);
// Number of reverse proxies in front of the app that append to X-Forwarded-For.
// Azure App Service / most PaaS: 1. Exposed directly to the internet: 0.
const TRUST_PROXY_HOPS = intSetting('TRUST_PROXY_HOPS', 1, 0, 5);
// Redirect plain-HTTP requests to HTTPS, as reported by the proxy's X-Forwarded-Proto
// header (Azure App Service terminates TLS and sets it). Set HTTPS_REDIRECT=0 to disable.
const HTTPS_REDIRECT = boolSetting('HTTPS_REDIRECT', true);
// Optional: the site's public host name (e.g. secrets.example.com). When set, HTTP->HTTPS
// redirects always go there, whatever Host header the request carried.
const PUBLIC_HOSTNAME = String(process.env.PUBLIC_HOSTNAME || '').trim().toLowerCase();
if (PUBLIC_HOSTNAME && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d{1,5})?$/.test(PUBLIC_HOSTNAME)) {
  configErrors.push('PUBLIC_HOSTNAME must be a host name such as secrets.example.com (no scheme or path)');
}
// The same name with "www." added or removed. Its pages are redirected to PUBLIC_HOSTNAME.
let OTHER_HOSTNAME = null;
if (PUBLIC_HOSTNAME) OTHER_HOSTNAME = PUBLIC_HOSTNAME.startsWith('www.') ? PUBLIC_HOSTNAME.slice(4) : `www.${PUBLIC_HOSTNAME}`;
// Optional: lets search engines list the home page under PUBLIC_HOSTNAME. All other pages, and by
// default the home page too, ask search engines not to list them.
const SEARCH_INDEXING = boolSetting('SEARCH_INDEXING', false);
if (SEARCH_INDEXING && !PUBLIC_HOSTNAME) {
  configErrors.push('SEARCH_INDEXING needs PUBLIC_HOSTNAME set to the main host name of the site (the home page is listed only under this name)');
}
// Optional "Buy me a coffee" button next to the theme button: the https address of a donation page.
// Without an address, or with "none", the page has no such button.
const SUPPORT_URL_RAW = String(process.env.SUPPORT_URL ?? '').trim();
let SUPPORT_URL = '';
if (SUPPORT_URL_RAW && SUPPORT_URL_RAW.toLowerCase() !== 'none') {
  let u = null;
  try {
    u = new URL(SUPPORT_URL_RAW);
  } catch {
    /* reported below */
  }
  if (!u || u.protocol !== 'https:' || u.username || u.password || SUPPORT_URL_RAW.length > 300) {
    configErrors.push('SUPPORT_URL must be an https:// address (at most 300 characters), or empty for no donation button');
  } else {
    SUPPORT_URL = u.href;
  }
}

// ALTCHA proof-of-work bot check on secret creation. The browser must spend
// CPU time solving a signed challenge, which makes bulk creation by bots slow and costly.
// Without ALTCHA_HMAC_SECRET a random key is used, so outstanding challenges end on restart
// (secrets are lost on restart anyway).
if (process.env.ALTCHA_HMAC_SECRET && process.env.ALTCHA_HMAC_SECRET.length < 32) {
  configErrors.push('ALTCHA_HMAC_SECRET must be at least 32 characters (or unset to use a random key)');
}
const ALTCHA_HMAC_SECRET = process.env.ALTCHA_HMAC_SECRET || crypto.randomBytes(32).toString('hex');
const ALTCHA_KEY_SECRET = crypto.createHmac('sha256', ALTCHA_HMAC_SECRET).update('altcha-key-signature').digest('hex');
const ALTCHA_ALGORITHM = 'PBKDF2/SHA-256';
const ALTCHA_COST = intSetting('ALTCHA_COST', 1000, 1, 1000000);
const ALTCHA_COUNTER_MIN = intSetting('ALTCHA_COUNTER_MIN', 1000, 1, 100000000);
const ALTCHA_COUNTER_MAX = intSetting('ALTCHA_COUNTER_MAX', 3000, 1, 100000000);
if (ALTCHA_COUNTER_MIN > ALTCHA_COUNTER_MAX) {
  configErrors.push(`ALTCHA_COUNTER_MIN (${ALTCHA_COUNTER_MIN}) must not be greater than ALTCHA_COUNTER_MAX (${ALTCHA_COUNTER_MAX})`);
}
// How long a challenge stays valid (seconds). Sent to the browser in X-Challenge-TTL.
const ALTCHA_TTL_SECONDS = intSetting('ALTCHA_TTL_SECONDS', 600, 30, 3600);

// API keys for the create-only API (/api/v1). Generated offline with admin/flicker-keys.js;
// the server receives only "id:sha256(secret):expiresUnix" entries (0 = no expiry), never a
// usable key, optionally followed by ":ratePerMinute:monthlyQuota" from the key's plan
// (monthlyQuota 0 = unlimited). Empty or unset = the API is switched off and /api/v1/*
// answers 404. Keys can instead come from KEYS_FILE (below), applied without a restart.
// Errors name entries by position only: the content is never echoed into logs, in case a
// real key was pasted in by mistake.
function parseKeyEntries(entries, source) {
  const map = new Map(); // id -> { hash: Buffer, expiresAt: ms or 0, rate: 0 = default, quota: 0 = none }
  const errors = [];
  entries.forEach((entry, i) => {
    const m = typeof entry === 'string' && entry.match(/^([0-9a-f]{16}):([0-9a-f]{64}):(\d{1,10})(?::(\d{1,6}):(\d{1,10}))?$/);
    if (!m && typeof entry === 'string' && entry.startsWith('fk_')) {
      errors.push(`${source} entry ${i + 1} looks like an API key itself. Never put keys here: revoke that key, and use only what admin/flicker-keys.js export produces`);
    } else if (!m) {
      errors.push(`${source} entry ${i + 1} is not in the "id:fingerprint:expiry[:rate:quota]" form produced by admin/flicker-keys.js`);
    } else if (map.has(m[1])) {
      errors.push(`${source} entry ${i + 1} repeats an earlier key id`);
    } else if (m[4] !== undefined && (Number(m[4]) < 1 || Number(m[4]) > 100000)) {
      errors.push(`${source} entry ${i + 1} has a rate limit outside 1 to 100000 per minute`);
    } else {
      map.set(m[1], { hash: Buffer.from(m[2], 'hex'), expiresAt: Number(m[3]) * 1000, rate: Number(m[4] || 0), quota: Number(m[5] || 0) });
    }
  });
  return { map, errors };
}
let apiKeys = new Map();
let publicPlans = []; // plans the operator offers on the API access page (from KEYS_FILE)
const fromSetting = parseKeyEntries(String(process.env.API_KEYS || '').split(/[\s,]+/).filter(Boolean), 'API_KEYS');
configErrors.push(...fromSetting.errors);
apiKeys = fromSetting.map;

// Control files: KEYS_FILE (keys and offered plans) and MAINTENANCE_FILE (a planned
// maintenance window), both written by admin/flicker-keys.js and uploaded by the operator.
// They are checked every CONTROL_FILE_CHECK_SECONDS and applied without a restart, so
// unread secrets in memory are kept. A file that cannot be read or is invalid is ignored
// (with a warning) and the last good version stays in force.
function absolutePathSetting(name, example) {
  const v = String(process.env[name] || '').trim();
  if (v && !path.isAbsolute(v)) configErrors.push(`${name} must be an absolute path, e.g. ${example}`);
  return v;
}
const KEYS_FILE = absolutePathSetting('KEYS_FILE', '/home/data/flicker-keys.json');
const MAINTENANCE_FILE = absolutePathSetting('MAINTENANCE_FILE', '/home/data/flicker-maintenance.json');
const CONTROL_FILE_CHECK_SECONDS = intSetting('CONTROL_FILE_CHECK_SECONDS', 15, 1, 300);
if (KEYS_FILE && apiKeys.size > 0) {
  configErrors.push('Set either API_KEYS or KEYS_FILE, not both (KEYS_FILE replaces API_KEYS and is applied without a restart)');
}
const PLAN_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
function parseKeysFile(text) {
  const doc = JSON.parse(text);
  if (!doc || doc.format !== 'flicker-keys' || doc.version !== 1 || !Array.isArray(doc.keys)) {
    throw new Error('not a flicker-keys file (export it with admin/flicker-keys.js export --file)');
  }
  const { map, errors } = parseKeyEntries(doc.keys, 'KEYS_FILE');
  if (errors.length) throw new Error(errors[0]);
  const plans = (Array.isArray(doc.plans) ? doc.plans : []).filter(
    (p) => p && PLAN_NAME_RE.test(p.name) && Number.isInteger(p.rate) && p.rate >= 1 && p.rate <= 100000 &&
      Number.isInteger(p.quota) && p.quota >= 0 && (p.note === undefined || (typeof p.note === 'string' && p.note.length <= 200)),
  );
  return { map, plans };
}
let maintenance = null; // { from: ms, until: ms, note: string } or null
function parseMaintenanceFile(text) {
  const doc = JSON.parse(text);
  if (!doc || doc.format !== 'flicker-maintenance' || doc.version !== 1) {
    throw new Error('not a flicker-maintenance file (write it with admin/flicker-keys.js maintenance)');
  }
  if (doc.window === null || doc.window === undefined) return null;
  const { from, until, note } = doc.window;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || until <= from) throw new Error('window needs from and until, with until after from');
  if (note !== undefined && (typeof note !== 'string' || note.length > 200)) throw new Error('note must be text of at most 200 characters');
  return { from, until, note: note || '' };
}
const controlState = {}; // file -> "mtime:size" last applied
function checkControlFile(file, apply, label) {
  if (!file) return;
  let st;
  try {
    st = fs.statSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') {
      if (controlState[file] !== 'missing') {
        console.warn(`${label}: ${file} not found; ${label === 'MAINTENANCE_FILE' ? 'no maintenance planned' : 'keeping the keys already loaded (none at startup)'}`);
        if (label === 'MAINTENANCE_FILE') maintenance = null;
        controlState[file] = 'missing';
      }
      return;
    }
    console.warn(`${label}: cannot read ${file} (${e.code})`);
    return;
  }
  const stamp = `${st.mtimeMs}:${st.size}`;
  if (controlState[file] === stamp) return;
  controlState[file] = stamp;
  try {
    if (st.size > 1024 * 1024) throw new Error('larger than 1 MB');
    apply(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    console.warn(`${label}: ignored ${file} (${e.message}); the previous version stays in force`);
  }
}
function checkControlFiles() {
  checkControlFile(KEYS_FILE, (text) => {
    const { map, plans } = parseKeysFile(text);
    apiKeys = map;
    publicPlans = plans;
    console.log(`KEYS_FILE: loaded ${map.size} key(s) and ${plans.length} offered plan(s)`);
  }, 'KEYS_FILE');
  checkControlFile(MAINTENANCE_FILE, (text) => {
    maintenance = parseMaintenanceFile(text);
    console.log(`MAINTENANCE_FILE: ${maintenance ? `maintenance ${new Date(maintenance.from).toISOString()} to ${new Date(maintenance.until).toISOString()}` : 'no maintenance planned'}`);
  }, 'MAINTENANCE_FILE');
}

// Maintenance: before the window, a banner shows and only lifetimes that end before it starts
// are offered or accepted; from the start (or once even the shortest lifetime would overrun it)
// new secrets cannot be created and the create page shows the maintenance notice. Links that
// already exist can still be opened until the server actually restarts. The window ends by
// itself at the expected time.
function maintenanceNow(now = Date.now()) {
  if (!maintenance || now >= maintenance.until) return null;
  const creationBlocked = now >= maintenance.from || now + ALLOWED_TTLS[0] * 1000 > maintenance.from;
  return { ...maintenance, active: now >= maintenance.from, creationBlocked };
}
function ttlFitsMaintenance(ttl, now = Date.now()) {
  const m = maintenanceNow(now);
  return !m || now + ttl * 1000 <= m.from;
}
function maintenanceBody(m) {
  return {
    error: m.active
      ? `Flicker is under maintenance; expected back at ${new Date(m.until).toISOString()}`
      : `New secrets are paused before planned maintenance from ${new Date(m.from).toISOString()} to ${new Date(m.until).toISOString()}`,
    maintenance: { from: m.from, until: m.until },
  };
}
const retryAfter = (m) => ({ 'Retry-After': String(Math.max(1, Math.ceil((m.until - Date.now()) / 1000))) });

// Optional "Request API access" page (API_ACCESS_PAGE=1). It stores nothing: the visitor's
// browser composes an email to CONTACT_EMAIL.
const API_ACCESS_PAGE = boolSetting('API_ACCESS_PAGE', false);
if (API_ACCESS_PAGE && !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(process.env.CONTACT_EMAIL || '')) {
  configErrors.push('API_ACCESS_PAGE needs CONTACT_EMAIL set to a valid email address (requests are emailed there)');
}
const API_RATE_LIMIT_PER_MIN = intSetting('API_RATE_LIMIT_PER_MIN', 60, 1, 100000);
const API_AUTH_FAILURES_PER_MIN = 10; // per client address, then 429 until the minute is up

// Monthly API usage: links created per key id per calendar month (UTC). Kept in memory and,
// when USAGE_FILE is set, saved to that file so counts and quotas survive restarts. The file
// holds only key ids and counts (no keys, addresses, times or content); the administrator
// downloads it to import into the offline vault for billing. On Azure App Service use a path
// under /home, which persists across restarts.
const USAGE_FILE = String(process.env.USAGE_FILE || '').trim();
const USAGE_MONTHS_KEPT = 13; // this month and the 12 before it
const usage = new Map(); // 'YYYY-MM' -> Map(id -> count)
if (USAGE_FILE) {
  if (!path.isAbsolute(USAGE_FILE)) {
    configErrors.push('USAGE_FILE must be an absolute path, e.g. /home/data/flicker-usage.json');
  } else {
    try {
      fs.mkdirSync(path.dirname(USAGE_FILE), { recursive: true, mode: 0o700 });
      if (fs.existsSync(USAGE_FILE)) {
        const saved = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
        if (saved.format !== 'flicker-usage' || saved.version !== 1) throw new SyntaxError('not a usage file');
        for (const [month, counts] of Object.entries(saved.months || {})) {
          if (!/^\d{4}-\d{2}$/.test(month)) continue;
          const m = new Map();
          for (const [id, n] of Object.entries(counts)) if (/^[0-9a-f]{16}$/.test(id) && Number.isSafeInteger(n) && n >= 0) m.set(id, n);
          usage.set(month, m);
        }
      }
      fs.accessSync(path.dirname(USAGE_FILE), fs.constants.W_OK);
    } catch (e) {
      if (e instanceof SyntaxError) {
        // Keep the unreadable file for inspection and start counting afresh.
        const aside = `${USAGE_FILE}.unreadable-${Date.now()}`;
        try {
          fs.renameSync(USAGE_FILE, aside);
        } catch {
          /* reported below */
        }
        console.error(`USAGE_FILE could not be read; moved it to ${aside} and started new counts`);
      } else {
        configErrors.push(`USAGE_FILE: cannot use ${USAGE_FILE} (${e.code || 'error'}); check the folder exists and is writable`);
      }
    }
  }
}

if (configErrors.length) {
  const message = `Invalid configuration:\n  - ${configErrors.join('\n  - ')}`;
  if (require.main === module) {
    console.error(message);
    process.exit(1);
  }
  throw new Error(message);
}
checkControlFiles();
if (KEYS_FILE || MAINTENANCE_FILE) setInterval(checkControlFiles, CONTROL_FILE_CHECK_SECONDS * 1000).unref();

const ALTCHA_TTL_MS = ALTCHA_TTL_SECONDS * 1000;
const MAX_USED_CHALLENGES = 100000;
// nonce -> expiry (ms). A solved challenge can be used once only.
const usedChallenges = new Map();

function createChallenge() {
  return altcha.createChallenge({
    algorithm: ALTCHA_ALGORITHM,
    cost: ALTCHA_COST,
    counter: altcha.randomInt(ALTCHA_COUNTER_MIN, ALTCHA_COUNTER_MAX),
    deriveKey,
    expiresAt: new Date(Date.now() + ALTCHA_TTL_MS),
    hmacSignatureSecret: ALTCHA_HMAC_SECRET,
    hmacKeySignatureSecret: ALTCHA_KEY_SECRET,
  });
}

async function verifyAltcha(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 4096) return false;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  } catch {
    return false;
  }
  // Accept only self-hosted proof-of-work payloads issued by this server.
  if (!payload || typeof payload !== 'object' || !payload.challenge || !payload.solution || 'verificationData' in payload) return false;
  const params = payload.challenge.parameters;
  if (!params || params.algorithm !== ALTCHA_ALGORITHM || !params.expiresAt || typeof params.nonce !== 'string') return false;
  let result;
  try {
    result = await altcha.verifySolution({
      challenge: payload.challenge,
      solution: payload.solution,
      deriveKey,
      hmacSignatureSecret: ALTCHA_HMAC_SECRET,
      hmacKeySignatureSecret: ALTCHA_KEY_SECRET,
    });
  } catch {
    return false;
  }
  if (!result.verified || result.expired) return false;
  // Check-and-mark runs synchronously after the await, so two concurrent uses cannot both pass.
  if (usedChallenges.has(params.nonce) || usedChallenges.size >= MAX_USED_CHALLENGES) return false;
  usedChallenges.set(params.nonce, Date.now() + ALTCHA_TTL_MS);
  return true;
}

// id -> { data, expiresAt }
const store = new Map();
let totalBytes = 0;

function removeSecret(id) {
  const item = store.get(id);
  if (!item) return undefined;
  store.delete(id);
  totalBytes -= item.data.length;
  return item;
}

// Fixed-window per-client rate limiter (create, check and read requests).
const hits = new Map();
function rateLimited(client, limit = RATE_LIMIT_PER_MIN) {
  const now = Date.now();
  const entry = hits.get(client);
  if (!entry || now - entry.start > 60_000) {
    // Bound memory if an attacker rotates through huge numbers of addresses.
    if (!entry && hits.size >= MAX_TRACKED_CLIENTS) return true;
    hits.set(client, { start: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > limit;
}

// Daily traffic limit, if the operator has set one. The bytes written to the connections are counted,
// headers included, as one total for the whole site: nothing about individual visitors is recorded.
const DAY_MS = 86_400_000;
const DAILY_TRAFFIC_LIMIT_BYTES = DAILY_TRAFFIC_LIMIT_GB ? DAILY_TRAFFIC_LIMIT_GB * 1e9 : Infinity;
const traffic = { day: 0, bytes: 0 }; // days since 1970 (UTC), bytes sent in that day
const countedBytes = new WeakMap(); // connection -> bytes already added to the total
function trafficLimitReached() {
  const day = Math.floor(Date.now() / DAY_MS);
  if (day !== traffic.day) Object.assign(traffic, { day, bytes: 0 }); // a new day starts from zero
  return traffic.bytes >= DAILY_TRAFFIC_LIMIT_BYTES;
}
const nextTrafficDay = () => (traffic.day + 1) * DAY_MS;
function countTraffic(socket) {
  const reachedBefore = trafficLimitReached();
  traffic.bytes += socket.bytesWritten - (countedBytes.get(socket) || 0);
  countedBytes.set(socket, socket.bytesWritten);
  if (!reachedBefore && trafficLimitReached()) {
    console.warn(`Daily traffic limit of ${DAILY_TRAFFIC_LIMIT_GB} GB reached; the site is paused until ${new Date(nextTrafficDay()).toISOString()}`);
  }
}

// Sweep expired secrets and stale rate-limit entries every minute.
setInterval(() => {
  const now = Date.now();
  for (const [id, item] of store) if (item.expiresAt <= now) removeSecret(id);
  for (const [ip, entry] of hits) if (now - entry.start > 60_000) hits.delete(ip);
  for (const [nonce, exp] of usedChallenges) if (exp <= now) usedChallenges.delete(nonce);
}, 60_000).unref();

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/local-time.js': ['local-time.js', 'text/javascript; charset=utf-8'],
  '/preview.png': ['preview.png', 'image/png'],
};
// The picture for link previews is meant for other sites, so they may display and cache it.
const PREVIEW_HEADERS = { 'Cache-Control': 'public, max-age=86400', 'Cross-Origin-Resource-Policy': 'cross-origin' };
if (API_ACCESS_PAGE) STATIC['/api-access.js'] = ['api-access.js', 'text/javascript; charset=utf-8'];
const staticCache = {};
for (const [route, [file]] of Object.entries(STATIC)) {
  staticCache[route] = fs.readFileSync(path.join(__dirname, 'public', file));
}

// ALTCHA widget files, served from this origin (no third-party requests).
const ALTCHA_DIST = path.join(path.dirname(require.resolve('altcha')), '..');
const VENDOR = {
  '/vendor/altcha.js': [path.join(ALTCHA_DIST, 'external', 'altcha.min.js'), 'text/javascript; charset=utf-8'],
  '/vendor/altcha.css': [path.join(ALTCHA_DIST, 'external', 'altcha.css'), 'text/css; charset=utf-8'],
  '/vendor/altcha-pbkdf2.js': [path.join(ALTCHA_DIST, 'workers', 'pbkdf2.js'), 'text/javascript; charset=utf-8'],
};
for (const [route, [file, type]] of Object.entries(VENDOR)) {
  STATIC[route] = [file, type];
  staticCache[route] = fs.readFileSync(file);
}

// Policy pages. Operator details come from environment variables and are
// HTML-escaped, so a misconfigured value cannot inject markup or script.
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
function contactHtml(email) {
  if (!email) return '<span class="placeholder">[contact email not configured]</span>';
  if (!EMAIL_RE.test(email)) return escapeHtml(email);
  return `<a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a>`;
}
// Required settings show a highlighted placeholder until configured; optional ones fall back to a default.
function setting(name, placeholder) {
  const v = process.env[name];
  return v ? escapeHtml(v) : `<span class="placeholder">${escapeHtml(placeholder)}</span>`;
}
function optionalSetting(name, fallback) {
  return escapeHtml(process.env[name] || fallback);
}
// "600" -> "10 minutes", "3600" -> "1 hour", "259200" -> "3 days" (for page text).
function humanDuration(seconds) {
  const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;
  if (seconds >= 172800 && seconds % 86400 === 0) return plural(seconds / 86400, 'day');
  if (seconds % 3600 === 0) return plural(seconds / 3600, 'hour');
  if (seconds % 60 === 0) return plural(seconds / 60, 'minute');
  return plural(seconds, 'second');
}
const LEGAL_TOKENS = {
  OPERATOR_NAME: setting('OPERATOR_NAME', '[operator name not configured]'),
  CONTACT: contactHtml(process.env.CONTACT_EMAIL),
  JURISDICTION: setting('JURISDICTION', '[jurisdiction not configured]'),
  HOSTING: optionalSetting('HOSTING_PROVIDER', 'Microsoft Azure'),
  LOG_RETENTION: optionalSetting('LOG_RETENTION', '30 days'),
  EFFECTIVE_DATE: setting('POLICY_EFFECTIVE_DATE', '[effective date not configured]'),
  CHALLENGE_LIFETIME: escapeHtml(humanDuration(ALTCHA_TTL_SECONDS)),
  TTL_RANGE: escapeHtml(`${humanDuration(ALLOWED_TTLS[0])} to ${humanDuration(MAX_TTL_SECONDS)}`),
  TTL_DEFAULT: escapeHtml(humanDuration(DEFAULT_TTL)),
};
// Ordinary link in the style of the theme button. The icon is part of the page, and nothing loads
// from the other site unless the visitor clicks the link.
const COFFEE_ICON =
  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M4 9h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5zM17 10.5h1.5a2.75 2.75 0 0 1 0 5.5H17M8.5 3v2.5M12.5 3v2.5"/></svg>';
const SUPPORT_LINK = SUPPORT_URL
  ? `<a class="tool" href="${escapeHtml(SUPPORT_URL)}" target="_blank" rel="noopener noreferrer" title="Support this site">${COFFEE_ICON}` +
    '<span class="tool-label">Buy me a coffee</span><span class="sr-only"> (opens in a new window)</span></a>'
  : '';
const API_ACCESS_LINK = API_ACCESS_PAGE ? '<span aria-hidden="true">·</span>\n        <a href="/api-access">API access</a>' : '';
const HOME_TITLE = "Flicker: share a secret once, then it's gone";
const HOME_DESCRIPTION = 'Send a password or a key as a link that opens once. It is encrypted in your browser, and no sign-up is needed.';
// Search engines apply the stricter rule if the header and the page differ. A page that they may list
// therefore needs both LISTED_TAGS and LISTED_HEADERS.
const UNLISTED_TAGS = '<meta name="robots" content="noindex, nofollow">\n  <title>Flicker</title>';
const LISTED_TAGS = `<title>${escapeHtml(HOME_TITLE)}</title>\n  <meta name="description" content="${escapeHtml(HOME_DESCRIPTION)}">`;
const LISTED_HEADERS = { 'X-Robots-Tag': 'all' };
// Open Graph tags, from which other sites and messaging applications build the preview of a link to
// the home page. They require absolute addresses, which are taken only from the configured host name.
const PREVIEW_TAGS = !PUBLIC_HOSTNAME ? '' : Object.entries({
  'og:type': 'website',
  'og:title': HOME_TITLE,
  'og:description': HOME_DESCRIPTION,
  'og:url': `https://${PUBLIC_HOSTNAME}/`,
  'og:image': `https://${PUBLIC_HOSTNAME}/preview.png`,
  'og:image:alt': HOME_TITLE,
}).map(([property, content]) => `<meta property="${property}" content="${escapeHtml(content)}">`).join('\n  ');
const INDEX_TEMPLATE = staticCache['/'].toString('utf8').replace('{{SUPPORT_LINK}}', SUPPORT_LINK).replace('{{API_ACCESS_LINK}}', API_ACCESS_LINK);
const MAINTENANCE_TEMPLATE = fs.readFileSync(path.join(__dirname, 'public', 'maintenance.html'), 'utf8');
const ACCESS_TEMPLATE = API_ACCESS_PAGE ? fs.readFileSync(path.join(__dirname, 'public', 'api-access.html'), 'utf8') : '';

// "Sat, 10 Jan 2027 09:00 UTC" inside <time>, converted to the visitor's zone by local-time.js.
function timeHtml(ms) {
  const iso = new Date(ms).toISOString();
  const utc = new Date(ms).toUTCString().replace(/:\d\d GMT$/, ' UTC');
  return `<time datetime="${iso}" data-local>${escapeHtml(utc)}</time>`;
}
const utcText = (ms) => escapeHtml(new Date(ms).toUTCString().replace(/:\d\d GMT$/, ' UTC'));

// The create page lists only the lifetimes this server allows (and, before planned
// maintenance, only those that end before it starts), default preselected.
function renderIndex(searchTags, previewTags, now = Date.now()) {
  const m = maintenanceNow(now);
  const ttls = ALLOWED_TTLS.filter((t) => ttlFitsMaintenance(t, now));
  const def = ttls.includes(DEFAULT_TTL) ? DEFAULT_TTL : ttls[ttls.length - 1];
  const options = ttls.map((t) => `<option value="${t}"${t === def ? ' selected' : ''}>${escapeHtml(humanDuration(t))}</option>`).join('\n          ');
  const notice = m
    ? `<div class="maint-banner" role="status"><strong>Planned maintenance:</strong> ${timeHtml(m.from)} to ${timeHtml(m.until)}. New links expire before it starts; unopened links may stop working during it.${m.note ? ` ${escapeHtml(m.note)}` : ''}</div>`
    : '';
  return INDEX_TEMPLATE.replace('{{TTL_OPTIONS}}', options).replace('{{NOTICE}}', notice).replace('{{SEARCH_TAGS}}', searchTags).replace('{{PREVIEW_TAGS}}', previewTags);
}
function renderMaintenance(m) {
  return MAINTENANCE_TEMPLATE.replace('{{HEADING}}', m.active ? 'Flicker is under maintenance' : 'Planned maintenance is about to start')
    .replace('{{SINCE_LABEL}}', m.active ? 'Down since' : 'Starts')
    .replace('{{SINCE}}', timeHtml(m.from))
    .replace('{{UNTIL}}', timeHtml(m.until))
    .replace('{{NOTE}}', m.note ? `<p>${escapeHtml(m.note)}</p>` : '')
    .replace('{{SINCE_UTC}}', utcText(m.from))
    .replace('{{UNTIL_UTC}}', utcText(m.until));
}
function renderAccess() {
  const plans = publicPlans;
  const options = plans
    .map((p) => `<option value="${escapeHtml(p.name)}">${escapeHtml(p.name)}: ${p.rate}/min, ${p.quota ? `${p.quota.toLocaleString('en')} links/month` : 'unlimited links'}</option>`)
    .concat('<option value="Not sure / custom">Not sure, or something custom</option>')
    .join('\n            ');
  const table = plans.length
    ? `<table class="plans"><thead><tr><th scope="col">Plan</th><th scope="col">Requests per minute</th><th scope="col">Links per month</th><th scope="col">Notes</th></tr></thead><tbody>${plans
        .map((p) => `<tr><td>${escapeHtml(p.name)}</td><td>${p.rate.toLocaleString('en')}</td><td>${p.quota ? p.quota.toLocaleString('en') : 'Unlimited'}</td><td>${escapeHtml(p.note || '')}</td></tr>`)
        .join('')}</tbody></table>`
    : '<p>Plans are agreed individually. Describe what you need in the form.</p>';
  return ACCESS_TEMPLATE.replace('{{CONTACT_EMAIL}}', escapeHtml(process.env.CONTACT_EMAIL || ''))
    .replace('{{PLAN_OPTIONS}}', options)
    .replace('{{PLANS_TABLE}}', table)
    .replace('{{TTL_RANGE}}', escapeHtml(`${humanDuration(ALLOWED_TTLS[0])} to ${humanDuration(MAX_TTL_SECONDS)}`));
}

const LEGAL = { '/privacy': 'privacy.html', '/data-collection': 'data-collection.html', '/terms': 'terms.html' };
for (const [route, file] of Object.entries(LEGAL)) {
  const html = fs
    .readFileSync(path.join(__dirname, 'public', 'legal', file), 'utf8')
    .replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => LEGAL_TOKENS[k] ?? '');
  STATIC[route] = [file, 'text/html; charset=utf-8'];
  staticCache[route] = Buffer.from(html);
}

function send(res, status, body, type = 'application/json; charset=utf-8', extraHeaders = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, ...extraHeaders });
  res.end(payload);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readJson(req, limit) {
  const declared = Number(req.headers['content-length']);
  if (declared > limit) return Promise.reject(new HttpError(413, 'Payload too large'));
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const onData = (c) => {
      size += c.length;
      if (size > limit) {
        // Stop buffering; the 413 handler closes the connection after replying.
        req.off('data', onData);
        req.pause();
        reject(new HttpError(413, 'Payload too large'));
        return;
      }
      chunks.push(c);
    };
    req.on('data', onData);
    req.on('end', () => {
      if (size > limit) return;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

function clientKey(req) {
  let ip = req.socket.remoteAddress || '';
  if (TRUST_PROXY_HOPS > 0 && req.headers['x-forwarded-for']) {
    // Proxies append the address they saw, so only the rightmost entries are trustworthy;
    // anything further left can be forged by the client.
    const parts = String(req.headers['x-forwarded-for']).split(',').map((s) => s.trim()).filter(Boolean);
    ip = parts[Math.max(0, parts.length - TRUST_PROXY_HOPS)] || ip;
  }
  ip = ip.replace(/^::ffff:/, '');
  if (ip.startsWith('[')) ip = ip.slice(1, ip.indexOf(']')); // [v6]:port
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) ip = ip.replace(/:\d+$/, ''); // v4:port
  // One IPv6 user usually controls a whole /64, so rate-limit per /64.
  if (ip.includes(':')) ip = ip.split(':').slice(0, 4).join(':') + '::/64';
  return ip;
}

// Blocks other websites from making a visitor's browser create or burn secrets.
// Requiring a JSON content type forces a CORS preflight, which this server never approves.
function isSameOriginJson(req) {
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return /^application\/json\b/i.test(req.headers['content-type'] || '');
}

// The scheme the visitor used, as reported by the trusted proxy (null when not behind one).
// Like X-Forwarded-For, only the rightmost value(s) come from a proxy we trust.
function forwardedProto(req) {
  if (TRUST_PROXY_HOPS <= 0 || !req.headers['x-forwarded-proto']) return null;
  const parts = String(req.headers['x-forwarded-proto']).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return parts[Math.max(0, parts.length - TRUST_PROXY_HOPS)] || null;
}

const HOST_RE = /^[A-Za-z0-9.-]+(:\d{1,5})?$/;

// Health = the app can do its job: issue a bot-check challenge (the step that fails first
// on a bad setting or broken dependency). Cached for 10 s so the endpoint cannot burn CPU.
let lastHealth = { at: 0, ok: false };
// The deployment workflow puts a random build ID into the package. /healthz names it, so that the
// smoke test can tell the new version from the old one, which answers until the new one has started.
const BUILD_ID_FILE = path.join(__dirname, 'build-id');
const BUILD_ID = fs.existsSync(BUILD_ID_FILE) ? fs.readFileSync(BUILD_ID_FILE, 'utf8').trim() : undefined;
async function healthy() {
  if (Date.now() - lastHealth.at < 10_000) return lastHealth.ok;
  let ok = false;
  try {
    const c = await createChallenge();
    ok = Boolean(c && c.signature && c.parameters && c.parameters.nonce);
  } catch {
    ok = false;
  }
  lastHealth = { at: Date.now(), ok };
  return ok;
}

// Returns true if the request was answered with a redirect or refusal.
function enforceHttps(req, res, route) {
  if (!HTTPS_REDIRECT || route === '/healthz' || forwardedProto(req) !== 'http') return false;
  const host = req.headers.host || '';
  if (!HOST_RE.test(host)) {
    send(res, 400, { error: 'Bad request' });
    return true;
  }
  if (req.method === 'GET' || req.method === 'HEAD') {
    res.writeHead(301, { ...SECURITY_HEADERS, Location: `https://${PUBLIC_HOSTNAME || host}${req.url}` });
    res.end();
  } else {
    // Never redirect a request body: it has already crossed the network unencrypted.
    send(res, 403, { error: 'HTTPS required' });
  }
  return true;
}

// ---------- API key authentication (/api/v1) ----------
const API_KEY_RE = /^fk_([0-9a-f]{16})_([A-Za-z0-9_-]{43})$/;
const DUMMY_HASH = crypto.createHash('sha256').update('no-such-key').digest();
const authFailures = new Map(); // client -> { start, count }
setInterval(() => {
  const now = Date.now();
  for (const [k, e] of authFailures) if (now - e.start > 60_000) authFailures.delete(k);
}, 60_000).unref();

function tooManyAuthFailures(client) {
  const e = authFailures.get(client);
  return Boolean(e && Date.now() - e.start <= 60_000 && e.count >= API_AUTH_FAILURES_PER_MIN);
}
function recordAuthFailure(client) {
  const now = Date.now();
  const e = authFailures.get(client);
  if (!e || now - e.start > 60_000) {
    if (authFailures.size < MAX_TRACKED_CLIENTS) authFailures.set(client, { start: now, count: 1 });
  } else {
    e.count += 1;
  }
}

// Returns { keyId } for a valid, unexpired key, or { status, error }.
function authenticate(req) {
  const client = clientKey(req);
  if (tooManyAuthFailures(client)) return { status: 429, error: 'Too many failed authentication attempts; try again in a minute' };
  const header = String(req.headers.authorization || '');
  const m = header.match(/^Bearer (\S+)$/);
  const parts = m && m[1].match(API_KEY_RE);
  const record = parts ? apiKeys.get(parts[1]) : undefined;
  // Always hash and compare, so a wrong id and a wrong secret take the same time.
  const presented = crypto.createHash('sha256').update(parts ? parts[2] : header).digest();
  const matches = crypto.timingSafeEqual(presented, record ? record.hash : DUMMY_HASH) && Boolean(record);
  if (!matches) {
    recordAuthFailure(client);
    return { status: 401, error: 'Invalid or missing API key' };
  }
  if (record.expiresAt && record.expiresAt <= Date.now()) {
    recordAuthFailure(client);
    return { status: 401, error: 'API key has expired' };
  }
  return { keyId: parts[1] };
}

function validCiphertext(data) {
  return typeof data === 'string' && data.length >= MIN_CIPHERTEXT_CHARS && data.length <= MAX_CIPHERTEXT_BYTES && B64URL_RE.test(data);
}

function storeSecret(data, ttl) {
  const id = crypto.randomBytes(16).toString('base64url'); // 128 bits, 22 chars
  const expiresAt = Date.now() + ttl * 1000;
  store.set(id, { data, expiresAt });
  totalBytes += data.length;
  return { id, expiresAt };
}
const atCapacity = (data) => store.size >= MAX_ITEMS || totalBytes + data.length > MAX_TOTAL_BYTES;

const currentMonth = () => new Date().toISOString().slice(0, 7);
const usedThisMonth = (keyId) => usage.get(currentMonth())?.get(keyId) || 0;
let usageDirty = false;
let usageTimer = null;

function saveUsage() {
  usageTimer = null;
  if (!USAGE_FILE || !usageDirty) return;
  usageDirty = false;
  const months = [...usage.keys()].sort().slice(-USAGE_MONTHS_KEPT);
  for (const m of usage.keys()) if (!months.includes(m)) usage.delete(m);
  const body = { format: 'flicker-usage', version: 1, updatedAt: new Date().toISOString(), months: {} };
  for (const m of months) body.months[m] = Object.fromEntries(usage.get(m));
  const tmp = `${USAGE_FILE}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(body, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, USAGE_FILE); // atomic: a crash never leaves half a file
  } catch (e) {
    usageDirty = true; // try again with the next change
    console.error(`Could not save USAGE_FILE (${e.code || 'error'})`);
  }
}

// Counts one created link. Saved at most every 2 seconds, and on shutdown.
function countUsage(keyId) {
  const month = currentMonth();
  if (!usage.has(month)) usage.set(month, new Map());
  const m = usage.get(month);
  m.set(keyId, (m.get(keyId) || 0) + 1);
  usageDirty = true;
  if (USAGE_FILE && !usageTimer) usageTimer = setTimeout(saveUsage, 2000);
}

// Create-only API for scripts, the CLI and the MCP server. Callers encrypt before sending,
// exactly like the web page: the server receives ciphertext only and never the key.
async function handleApi(req, res, route) {
  if (apiKeys.size === 0) return send(res, 404, { error: 'Not found' });
  const isCreate = route === '/api/v1/secrets' && req.method === 'POST';
  const isLimits = route === '/api/v1/limits' && req.method === 'GET';
  const isUsage = route === '/api/v1/usage' && req.method === 'GET';
  if (!isCreate && !isLimits && !isUsage) return send(res, 404, { error: 'Not found' });

  const auth = authenticate(req);
  if (auth.error) return send(res, auth.status, { error: auth.error }, undefined, auth.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {});
  const key = apiKeys.get(auth.keyId);
  const ratePerMinute = key.rate || API_RATE_LIMIT_PER_MIN;
  if (rateLimited(`apikey:${auth.keyId}`, ratePerMinute)) return send(res, 429, { error: 'Rate limit for this API key reached; try again in a minute' });

  if (isUsage) {
    const used = usedThisMonth(auth.keyId);
    return send(res, 200, {
      month: currentMonth(),
      linksCreated: used,
      monthlyQuota: key.quota || null,
      remaining: key.quota ? Math.max(0, key.quota - used) : null,
      ratePerMinute,
      keyExpiresAt: key.expiresAt || null,
    });
  }

  if (isLimits) {
    const m = maintenanceNow();
    const ttls = m && m.creationBlocked ? [] : ALLOWED_TTLS.filter((t) => ttlFitsMaintenance(t));
    return send(res, 200, {
      ttls,
      defaultTtl: ttls.includes(DEFAULT_TTL) ? DEFAULT_TTL : ttls[ttls.length - 1] ?? null,
      maxCiphertextChars: MAX_CIPHERTEXT_BYTES,
      maxPlaintextBytes: Math.floor((MAX_CIPHERTEXT_BYTES * 3) / 4) - 28,
      maintenance: m ? { from: m.from, until: m.until } : null,
    });
  }
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'Content-Type must be application/json' });
  const body = await readJson(req, MAX_BODY_BYTES);
  const { data, ttl } = body || {};
  if (!validCiphertext(data)) {
    return send(res, 400, { error: 'Invalid payload: data must be ciphertext encoded as base64url (letters, digits, - and _; at least 38 characters), never plain text. Encrypt on your side first: see docs/api.md, "Encryption format", or use the CLI, MCP server or client library' });
  }
  if (!ALLOWED_TTLS.includes(ttl)) return send(res, 400, { error: `Invalid ttl; allowed values (seconds): ${ALLOWED_TTLS.join(', ')}` });
  const m = maintenanceNow();
  if (m && m.creationBlocked) return send(res, 503, maintenanceBody(m), undefined, retryAfter(m));
  if (!ttlFitsMaintenance(ttl)) {
    return send(res, 400, { error: `Invalid ttl; planned maintenance starts at ${new Date(m.from).toISOString()}, so the link must expire before then (see GET /api/v1/limits)`, maintenance: { from: m.from, until: m.until } });
  }
  if (key.quota && usedThisMonth(auth.keyId) >= key.quota) {
    return send(res, 429, { error: 'Monthly quota for this API key reached; it resets on the 1st of next month (UTC)' });
  }
  if (atCapacity(data)) return send(res, 503, { error: 'Server is at capacity, try later' });
  const { id, expiresAt } = storeSecret(data, ttl);
  countUsage(auth.keyId);
  return send(res, 201, { id, path: `/s/${id}`, expiresAt });
}

// Answer to every request while the daily traffic limit is reached. A flood causes it to be sent over
// and over, so it is short and carries only the headers that a page without scripts and links needs.
function sendPaused(res, route) {
  const until = nextTrafficDay();
  const hours = Math.max(1, Math.ceil((until - Date.now()) / 3_600_000));
  const api = route.startsWith('/api/');
  const body = api
    ? JSON.stringify({ error: 'Daily traffic limit of this site reached; it resets at 00:00 UTC' })
    : '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Flicker is paused</title>' +
      `<h1>Flicker is paused</h1><p>This site has reached its traffic limit for today. It opens again within ${hours} hour${hours === 1 ? '' : 's'}, at 00:00 UTC.` +
      '<p>Links that have not been opened are kept until they expire.';
  res.writeHead(503, {
    'Content-Type': api ? 'application/json; charset=utf-8' : 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...retryAfter({ until }),
  });
  res.end(body);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const route = url.pathname;

  // The health check still succeeds, or the host would restart the app and unread secrets would be lost.
  if (route !== '/healthz' && trafficLimitReached()) return sendPaused(res, route);

  if (enforceHttps(req, res, route)) return;

  // Pages, files and the health check answer HEAD like GET, and Node leaves out the content.
  const isGet = req.method === 'GET' || req.method === 'HEAD';

  if (isGet && route === '/healthz') {
    const ok = await healthy();
    return send(res, ok ? 200 : 503, { ok, build: BUILD_ID });
  }

  // The API answers under both names, because its clients do not follow redirects. A browser adds the
  // part after # to the new address, so a link to a secret keeps its key.
  if (isGet && !route.startsWith('/api/') && String(req.headers.host).toLowerCase() === OTHER_HOSTNAME) {
    res.writeHead(301, { ...SECURITY_HEADERS, Location: `https://${PUBLIC_HOSTNAME}${route}${url.search}` });
    return res.end();
  }

  // The create page (or, while new secrets are paused for maintenance, the maintenance page).
  // /s/<id> serves the create page too; the client decides what to show, and existing links
  // can still be opened during maintenance until the server restarts.
  const isRevealPage = /^\/s\/[A-Za-z0-9_-]{22}$/.test(route);
  if (isGet && (route === '/' || isRevealPage)) {
    const m = maintenanceNow();
    if (m && m.creationBlocked && !isRevealPage) return send(res, 503, renderMaintenance(m), 'text/html; charset=utf-8', retryAfter(m));
    const listed = SEARCH_INDEXING && !isRevealPage && String(req.headers.host).toLowerCase() === PUBLIC_HOSTNAME;
    // The preview of a link to a secret stays plain.
    const html = renderIndex(listed ? LISTED_TAGS : UNLISTED_TAGS, isRevealPage ? '' : PREVIEW_TAGS);
    return send(res, 200, html, 'text/html; charset=utf-8', listed ? LISTED_HEADERS : {});
  }
  if (isGet && route === '/api-access' && API_ACCESS_PAGE) {
    return send(res, 200, renderAccess(), 'text/html; charset=utf-8');
  }
  if (isGet && STATIC[route]) return send(res, 200, staticCache[route], STATIC[route][1], route === '/preview.png' ? PREVIEW_HEADERS : {});

  if (route.startsWith('/api/v1/')) return handleApi(req, res, route);

  if (route === '/api/challenge' && req.method === 'GET') {
    if (rateLimited(clientKey(req))) return send(res, 429, { error: 'Too many requests' });
    return send(res, 200, await createChallenge(), undefined, { 'X-Challenge-TTL': String(ALTCHA_TTL_SECONDS) });
  }

  if (route === '/api/secrets' && req.method === 'POST') {
    if (!isSameOriginJson(req)) return send(res, 403, { error: 'Forbidden' });
    if (rateLimited(clientKey(req))) return send(res, 429, { error: 'Too many requests' });

    const body = await readJson(req, MAX_BODY_BYTES);
    const { data, ttl, altcha: altchaPayload } = body || {};
    if (!validCiphertext(data)) return send(res, 400, { error: 'Invalid payload' });
    if (!ALLOWED_TTLS.includes(ttl)) return send(res, 400, { error: 'Invalid expiry' });
    const m = maintenanceNow();
    if (m && m.creationBlocked) return send(res, 503, maintenanceBody(m), undefined, retryAfter(m));
    if (!ttlFitsMaintenance(ttl)) return send(res, 400, { error: `Choose a shorter expiry: planned maintenance starts at ${new Date(m.from).toISOString()}. Reload the page to see the options.` });
    if (!(await verifyAltcha(altchaPayload))) {
      return send(res, 403, { error: 'Bot check failed. Please wait for the check to finish, or reload the page and try again.' });
    }
    if (atCapacity(data)) return send(res, 503, { error: 'Server is at capacity, try later' });
    return send(res, 201, storeSecret(data, ttl));
  }

  const m = route.match(/^\/api\/secrets\/([^/]+)$/);
  if (m && ID_RE.test(m[1])) {
    const id = m[1];
    // Existence check without consuming (lets the UI say "already used" before the click).
    if (req.method === 'HEAD') {
      if (rateLimited(clientKey(req))) {
        res.writeHead(429, SECURITY_HEADERS);
        return res.end();
      }
      const item = store.get(id);
      const ok = item && item.expiresAt > Date.now();
      res.writeHead(ok ? 204 : 404, SECURITY_HEADERS);
      return res.end();
    }
    // Reading is a POST so link-preview bots (Teams, Slack, email scanners) that
    // issue GETs cannot burn the secret.
    if (req.method === 'POST') {
      if (!isSameOriginJson(req)) return send(res, 403, { error: 'Forbidden' });
      if (rateLimited(clientKey(req))) return send(res, 429, { error: 'Too many requests' });
      const item = removeSecret(id); // burn before responding
      if (!item || item.expiresAt <= Date.now()) {
        return send(res, 404, { error: 'This secret does not exist, has expired, or was already viewed.' });
      }
      return send(res, 200, { data: item.data });
    }
  }

  return send(res, 404, { error: 'Not found' });
}

// Plain HTTP on purpose: Azure App Service (or the proxy in front) handles HTTPS, and
// enforceHttps() redirects or refuses requests that reached it over plain HTTP.
// nosemgrep: problem-based-packs.insecure-transport.js-node.using-http-server.using-http-server
const server = http.createServer((req, res) => {
  if (DAILY_TRAFFIC_LIMIT_GB) res.on('close', () => countTraffic(req.socket));
  handle(req, res).catch((err) => {
    if (res.headersSent) return;
    if (err.status === 413) {
      // Close the connection so an oversized upload is not read any further.
      res.on('finish', () => req.socket.destroy());
      return send(res, 413, { error: err.message }, undefined, { Connection: 'close' });
    }
    send(res, err.status || 500, { error: err.status ? err.message : 'Server error' });
  });
});

// Limit slow-client attacks (slowloris): headers must arrive within 10s, whole request within 30s.
server.headersTimeout = 10_000;
server.requestTimeout = 30_000;

// No request logging: nothing about secrets or visitors is written to disk.
if (require.main === module) {
  server.listen(PORT, () => console.log(`Listening on port ${PORT}`));
  // App Service and Docker stop the app with SIGTERM: save usage counts first.
  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => {
      saveUsage();
      process.exit(0);
    });
  }
}

module.exports = { server, store, clientKey, usedChallenges, traffic };
