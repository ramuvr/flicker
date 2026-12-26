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
function intSetting(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    configErrors.push(`${name}=${JSON.stringify(raw)} must be a whole number from ${min} to ${max}`);
    return fallback;
  }
  return value;
}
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
// Optional "Buy me a coffee" link in the page footer: an https URL, or "none" to hide it.
const SUPPORT_URL_RAW = String(process.env.SUPPORT_URL ?? 'https://buymeacoffee.com/ramuv').trim();
let SUPPORT_URL = '';
if (SUPPORT_URL_RAW && SUPPORT_URL_RAW.toLowerCase() !== 'none') {
  let u = null;
  try {
    u = new URL(SUPPORT_URL_RAW);
  } catch {
    /* reported below */
  }
  if (!u || u.protocol !== 'https:' || u.username || u.password || SUPPORT_URL_RAW.length > 300) {
    configErrors.push('SUPPORT_URL must be an https:// address (at most 300 characters), or "none" to hide the link');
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
// answers 404.
const API_KEY_MAP = new Map(); // id -> { hash: Buffer, expiresAt: ms or 0, rate: 0 = default, quota: 0 = none }
// Errors name entries by position only: the setting's content is never echoed into logs,
// in case a real key was pasted into it by mistake.
String(process.env.API_KEYS || '').split(/[\s,]+/).filter(Boolean).forEach((entry, i) => {
  const m = entry.match(/^([0-9a-f]{16}):([0-9a-f]{64}):(\d{1,10})(?::(\d{1,6}):(\d{1,10}))?$/);
  if (!m && entry.startsWith('fk_')) {
    configErrors.push(`API_KEYS entry ${i + 1} looks like an API key itself. Never put keys here: revoke that key, and paste only the value printed by admin/flicker-keys.js export`);
  } else if (!m) {
    configErrors.push(`API_KEYS entry ${i + 1} is not in the "id:fingerprint:expiry[:rate:quota]" form produced by admin/flicker-keys.js`);
  } else if (API_KEY_MAP.has(m[1])) {
    configErrors.push(`API_KEYS entry ${i + 1} repeats an earlier key id`);
  } else if (m[4] !== undefined && (Number(m[4]) < 1 || Number(m[4]) > 100000)) {
    configErrors.push(`API_KEYS entry ${i + 1} has a rate limit outside 1 to 100000 per minute`);
  } else {
    API_KEY_MAP.set(m[1], { hash: Buffer.from(m[2], 'hex'), expiresAt: Number(m[3]) * 1000, rate: Number(m[4] || 0), quota: Number(m[5] || 0) });
  }
});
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
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()',
};

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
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
// The create page lists only the lifetimes this server allows, default preselected.
const TTL_OPTIONS = ALLOWED_TTLS.map(
  (t) => `<option value="${t}"${t === DEFAULT_TTL ? ' selected' : ''}>${escapeHtml(humanDuration(t))}</option>`,
).join('\n          ');
// Ordinary link: nothing loads from the other site unless the visitor clicks it.
const SUPPORT_LINK = SUPPORT_URL
  ? `<span aria-hidden="true">·</span>\n        <a href="${escapeHtml(SUPPORT_URL)}" target="_blank" rel="noopener noreferrer">Buy me a coffee</a>`
  : '';
staticCache['/'] = Buffer.from(
  staticCache['/'].toString('utf8').replace('{{TTL_OPTIONS}}', TTL_OPTIONS).replace('{{SUPPORT_LINK}}', SUPPORT_LINK),
);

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
  const record = parts ? API_KEY_MAP.get(parts[1]) : undefined;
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
  if (API_KEY_MAP.size === 0) return send(res, 404, { error: 'Not found' });
  const isCreate = route === '/api/v1/secrets' && req.method === 'POST';
  const isLimits = route === '/api/v1/limits' && req.method === 'GET';
  const isUsage = route === '/api/v1/usage' && req.method === 'GET';
  if (!isCreate && !isLimits && !isUsage) return send(res, 404, { error: 'Not found' });

  const auth = authenticate(req);
  if (auth.error) return send(res, auth.status, { error: auth.error }, undefined, auth.status === 401 ? { 'WWW-Authenticate': 'Bearer' } : {});
  const key = API_KEY_MAP.get(auth.keyId);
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
    return send(res, 200, { ttls: ALLOWED_TTLS, defaultTtl: DEFAULT_TTL, maxCiphertextChars: MAX_CIPHERTEXT_BYTES, maxPlaintextBytes: Math.floor((MAX_CIPHERTEXT_BYTES * 3) / 4) - 28 });
  }
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'Content-Type must be application/json' });
  const body = await readJson(req, MAX_BODY_BYTES);
  const { data, ttl } = body || {};
  if (!validCiphertext(data)) return send(res, 400, { error: 'Invalid payload: data must be base64url ciphertext (IV + AES-256-GCM output)' });
  if (!ALLOWED_TTLS.includes(ttl)) return send(res, 400, { error: `Invalid ttl; allowed values (seconds): ${ALLOWED_TTLS.join(', ')}` });
  if (key.quota && usedThisMonth(auth.keyId) >= key.quota) {
    return send(res, 429, { error: 'Monthly quota for this API key reached; it resets on the 1st of next month (UTC)' });
  }
  if (atCapacity(data)) return send(res, 503, { error: 'Server is at capacity, try later' });
  const { id, expiresAt } = storeSecret(data, ttl);
  countUsage(auth.keyId);
  return send(res, 201, { id, path: `/s/${id}`, expiresAt });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const route = url.pathname;

  if (enforceHttps(req, res, route)) return;

  if (req.method === 'GET' && route === '/healthz') {
    const ok = await healthy();
    return send(res, ok ? 200 : 503, { ok });
  }

  // Static files. /s/<id> serves the same page; the client decides what to show.
  if (req.method === 'GET' && (STATIC[route] || /^\/s\/[A-Za-z0-9_-]{22}$/.test(route))) {
    const key = STATIC[route] ? route : '/';
    return send(res, 200, staticCache[key], STATIC[key][1]);
  }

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

const server = http.createServer((req, res) => {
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

module.exports = { server, store, clientKey, usedChallenges };
