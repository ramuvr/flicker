# API reference

A small, **create-only** API for scripts, the command-line tool and the MCP server. It creates one-time links; it cannot read, list or delete secrets. Recipients open links in a browser, exactly as with links made on the website.

Formal specification: [openapi.yaml](openapi.yaml) (OpenAPI 3.1).

## Security model

- **Zero knowledge, as on the website.** The caller encrypts the secret before sending it. The server receives only ciphertext and never the decryption key, which travels in the link's `#fragment`. Use the provided [client library, CLI or MCP server](../clients/README.md), which do this for you.
- **API keys required.** Keys are issued offline by the administrator (see [Issuing and revoking keys](#issuing-and-revoking-keys)). The server stores only a SHA-256 fingerprint of each key and compares in constant time.
- **HTTPS only.** Plain-HTTP requests are refused (403).
- **Limits.** Each key has a requests-per-minute limit and, if it is on a plan with a quota, a monthly limit on links created (calendar month, UTC). Keys without a plan get 60 requests per minute (`API_RATE_LIMIT_PER_MIN`) and no monthly limit. 10 failed authentications per minute per client address, then that address gets 429 until the minute is over. Same size cap (256 KB of ciphertext) and lifetimes as the website.
- **Not callable from web pages.** No CORS headers are sent, so other websites cannot use a visitor's browser to call the API.
- **Off by default.** With no `API_KEYS` configured, every `/api/v1/*` path answers 404.

## Authentication

Send the key as a bearer token:

```
Authorization: Bearer fk_<16 hex characters>_<43 characters>
```

Failures return `401` with `WWW-Authenticate: Bearer` and `{"error": "Invalid or missing API key"}` (or `"API key has expired"`). The response never echoes the key.

## Encryption format

Must match the browser exactly, or recipients cannot open the link:

1. Generate a random 32-byte key and a random 12-byte IV.
2. Encrypt the UTF-8 text with AES-256-GCM (16-byte tag, appended by Web Crypto and Node's `subtle.encrypt`).
3. `data` = base64url (no padding) of `IV || ciphertext+tag`.
4. Link = `<site>/s/<id>#<base64url(key)>`.

Plaintext limit: 196,580 bytes (so `data` is at most 262,144 characters).

`data` must be this ciphertext. Plain text, spaces, `+`, `/` or `=` are refused with `400`; the server checks only the format (it cannot decrypt anything), so any well-formed base64url string of the right length is accepted, but only correctly encrypted data can be opened by the recipient. The command-line tool, MCP server and client library do all of this for you.

### Trying the API in Postman (or any HTTP tool)

Postman cannot encrypt, so produce `data` and the key on your own computer first, for example:

```bash
node -e "const c=require('crypto');const k=c.randomBytes(32),iv=c.randomBytes(12);const x=c.createCipheriv('aes-256-gcm',k,iv);const ct=Buffer.concat([iv,x.update(process.argv[1],'utf8'),x.final(),x.getAuthTag()]);console.log('data:',ct.toString('base64url'));console.log('key: ',k.toString('base64url'))" "hello from Postman"
```

Send `data` in the request body, then open `<site>` + `path` + `#` + the printed key. A request whose `data` you typed by hand will be accepted if it is well-formed, but the link will show an error when opened, because it does not decrypt.

## Endpoints

### `POST /api/v1/secrets`

Create a one-time secret.

Request (`Content-Type: application/json`):

```json
{ "data": "<base64url ciphertext>", "ttl": 3600 }
```

| Field | Type | Rules |
| --- | --- | --- |
| `data` | string | base64url, 38 to 262,144 characters |
| `ttl` | integer | Lifetime in seconds; one of the values from `/api/v1/limits` (by default 300, 1800, 3600, 14400, 43200, 86400) |

Response `201`:

```json
{ "id": "TTM1JPEwRrn06RBjG74vjg", "path": "/s/TTM1JPEwRrn06RBjG74vjg", "expiresAt": 1798207212815 }
```

`expiresAt` is milliseconds since 1970-01-01 UTC. Build the link as `<site>` + `path` + `#` + key.

| Status | Meaning |
| --- | --- |
| 400 | Invalid JSON, `data` not valid ciphertext (the message explains the format), or `ttl` not allowed (the message lists allowed values; before planned maintenance, lifetimes that would end after it starts are refused) |
| 401 | Missing, invalid or expired key |
| 403 | Request made over plain HTTP |
| 413 | Body too large |
| 415 | `Content-Type` is not `application/json` |
| 429 | Per-key rate limit, monthly quota reached (`Monthly quota for this API key reached; it resets on the 1st of next month (UTC)`), or too many failed authentications from this address |
| 503 | Server memory cap reached, or planned maintenance (the body has `maintenance: { from, until }` in milliseconds since 1970-01-01 UTC, and `Retry-After` gives the seconds until the expected end) |

### `GET /api/v1/limits`

Returns what this server allows, so clients can validate before sending.

```json
{ "ttls": [300, 1800, 3600, 14400, 43200, 86400], "defaultTtl": 86400, "maxCiphertextChars": 262144, "maxPlaintextBytes": 196580, "maintenance": null }
```

When maintenance is planned, `maintenance` is `{ "from": <ms>, "until": <ms> }` and `ttls` lists only lifetimes that end before it starts (empty, with `defaultTtl` `null`, once new links are paused).

### `GET /api/v1/usage`

This key's use in the current calendar month (UTC) and its limits. Counts only links that were created (requests refused for any reason are not counted).

```json
{ "month": "2027-01", "linksCreated": 412, "monthlyQuota": 1000, "remaining": 588, "ratePerMinute": 30, "keyExpiresAt": 1830297599000 }
```

`monthlyQuota` and `remaining` are `null` when the key has no monthly limit; `keyExpiresAt` (milliseconds since 1970-01-01 UTC) is `null` when the key does not expire. From a shell: `node clients/cli/flicker.js usage`.

## Example (Node.js 22+)

```js
const { loadConfig, createSecretLink } = require('./clients/lib/flicker-client.js');
// FLICKER_URL=https://secrets.example.com  FLICKER_API_KEY=fk_...
const { link, expiresAt } = await createSecretLink('the secret', '1h', loadConfig());
```

Or from a shell: `printf '%s' "$SECRET" | node clients/cli/flicker.js create --expires 1h`.

## Issuing and revoking keys

Keys, plans and usage records are managed offline with `admin/flicker-keys.js` on the **administrator's own computer**, never on the web server. It keeps an encrypted vault file (AES-256-GCM; key derived from your passphrase with scrypt, N=2^17). Each key is shown once, at creation, and stored nowhere.

```bash
node admin/flicker-keys.js init
node admin/flicker-keys.js plan set starter --rate 30 --quota 1000
node admin/flicker-keys.js create --label "Acme Pty Ltd" --ref INV-1001 --plan starter --expires 2027-12-31
node admin/flicker-keys.js revoke <id>
```

Apply each change with `export --file` and upload the keys file the server reads (`KEYS_FILE`; no restart), or paste the printed `API_KEYS` value into the server's settings (which restarts App Service). Entries look like `id:fingerprint:expiry` or, for keys on a plan, `id:fingerprint:expiry:ratePerMinute:monthlyQuota`. They cannot be used to call the API.

Plans, renewals, monthly usage reports, backups, moving the vault to another computer and recovery are covered in the administrator guide: [key-management.md](key-management.md).
