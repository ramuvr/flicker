'use strict';

// Shared client for the create-only API, used by the command-line tool and the MCP server.
// Encryption happens here, on the caller's machine, exactly as in the web page:
// AES-256-GCM with a fresh random 256-bit key and 96-bit IV per secret. Only the ciphertext
// is sent; the key goes into the link's #fragment and never reaches the server.

const { webcrypto } = require('node:crypto');

const MAX_PLAINTEXT_BYTES = Math.floor((256 * 1024 * 3) / 4) - 28; // matches the server cap
const EXPIRY_PRESETS = { '5m': 300, '30m': 1800, '1h': 3600, '4h': 14400, '12h': 43200, '24h': 86400, '3d': 259200, '7d': 604800 };
const API_KEY_RE = /^fk_[0-9a-f]{16}_[A-Za-z0-9_-]{43}$/;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;

// FLICKER_URL must be HTTPS (plain HTTP only for localhost testing) and FLICKER_API_KEY
// must look like a key from admin/flicker-keys.js. Errors never include the key itself.
function loadConfig(env = process.env) {
  const rawUrl = String(env.FLICKER_URL || '').trim();
  const apiKey = String(env.FLICKER_API_KEY || '').trim();
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('FLICKER_URL must be set to the site address, e.g. https://secrets.example.com');
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    throw new Error('FLICKER_URL must use https:// (http:// is allowed only for localhost testing)');
  }
  if (url.username || url.password || url.search || url.hash || (url.pathname !== '/' && url.pathname !== '')) {
    throw new Error('FLICKER_URL must be just the site address, with no path, query or credentials');
  }
  if (!API_KEY_RE.test(apiKey)) {
    throw new Error('FLICKER_API_KEY is missing or not in the expected format (fk_...)');
  }
  return { baseUrl: url.origin, apiKey };
}

async function encrypt(text) {
  const rawKey = webcrypto.getRandomValues(new Uint8Array(32));
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const key = await webcrypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await webcrypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(text)));
  return {
    data: Buffer.concat([Buffer.from(iv), Buffer.from(ct)]).toString('base64url'),
    key: Buffer.from(rawKey).toString('base64url'),
  };
}

// Returns { link, expiresAt } for a one-time link holding `text`.
async function createSecretLink(text, expiresIn, { baseUrl, apiKey }, { timeoutMs = 30000 } = {}) {
  if (typeof text !== 'string' || text.length === 0) throw new Error('The secret text is empty');
  if (Buffer.byteLength(text, 'utf8') > MAX_PLAINTEXT_BYTES) throw new Error(`The secret is too long (limit ${MAX_PLAINTEXT_BYTES} bytes, about 192 KB)`);
  const ttl = EXPIRY_PRESETS[expiresIn || '24h'];
  if (!ttl) throw new Error(`Unknown expiry "${expiresIn}"; use one of: ${Object.keys(EXPIRY_PRESETS).join(', ')}`);

  const { data, key } = await encrypt(text);
  let res;
  try {
    res = await fetch(`${baseUrl}/api/v1/secrets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ data, ttl }),
      redirect: 'error', // never resend the request (or the key) to another address
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`Could not reach ${baseUrl} (${e.cause?.code || e.name})`);
  }
  const body = await res.json().catch(() => ({}));
  // The server's message is untrusted text that the MCP server passes to an AI model: keep it
  // short, printable ASCII on one line, so a compromised server cannot smuggle in long instructions.
  const reason = typeof body.error === 'string' ? body.error.replace(/[^\x20-\x7E]/g, '').slice(0, 160) : '';
  if (!res.ok) throw new Error(`The server refused the request (${res.status}): ${reason || 'no details'}`);
  if (!ID_RE.test(body.id || '') || !Number.isFinite(body.expiresAt)) throw new Error('Unexpected response from the server');
  return { link: `${baseUrl}/s/${body.id}#${key}`, expiresAt: new Date(body.expiresAt).toISOString() };
}

// Returns this key's usage for the current month: { month, linksCreated, monthlyQuota,
// remaining, ratePerMinute, keyExpiresAt } (quota fields are null when there is no quota).
async function getUsage({ baseUrl, apiKey }, { timeoutMs = 30000 } = {}) {
  let res;
  try {
    res = await fetch(`${baseUrl}/api/v1/usage`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`Could not reach ${baseUrl} (${e.cause?.code || e.name})`);
  }
  const body = await res.json().catch(() => ({}));
  const reason = typeof body.error === 'string' ? body.error.replace(/[^\x20-\x7E]/g, '').slice(0, 160) : '';
  if (!res.ok) throw new Error(`The server refused the request (${res.status}): ${reason || 'no details'}`);
  const num = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  if (!/^\d{4}-\d{2}$/.test(body.month || '') || num(body.linksCreated) === null) throw new Error('Unexpected response from the server');
  return {
    month: body.month,
    linksCreated: body.linksCreated,
    monthlyQuota: num(body.monthlyQuota),
    remaining: num(body.remaining),
    ratePerMinute: num(body.ratePerMinute),
    keyExpiresAt: num(body.keyExpiresAt) ? new Date(body.keyExpiresAt).toISOString() : null,
  };
}

module.exports = { loadConfig, createSecretLink, getUsage, encrypt, EXPIRY_PRESETS, MAX_PLAINTEXT_BYTES };
