# API reference

A small, **create-only** API for scripts, the command-line tool and the MCP server. It creates one-time links; it cannot read, list or delete secrets. Recipients open links in a browser, exactly as with links made on the website.

Formal specification: [openapi.yaml](openapi.yaml) (OpenAPI 3.1).

## Security model

- **Zero knowledge, as on the website.** The caller encrypts the secret before sending it. The server receives only ciphertext and never the decryption key, which travels in the link's `#fragment`. Use the provided [client library, CLI or MCP server](../clients/README.md), which do this for you.
- **API keys required.** Keys are issued offline by the administrator (see [Issuing and revoking keys](#issuing-and-revoking-keys)). The server stores only a SHA-256 fingerprint of each key and compares in constant time.
- **HTTPS only.** Plain-HTTP requests are refused (403).
- **Limits.** 60 requests per minute per key (`API_RATE_LIMIT_PER_MIN`); 10 failed authentications per minute per client address, then that address gets 429 until the minute is over; same size cap (256 KB of ciphertext) and lifetimes as the website.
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
| 400 | Invalid JSON, `data` not valid ciphertext, or `ttl` not allowed (the message lists allowed values) |
| 401 | Missing, invalid or expired key |
| 403 | Request made over plain HTTP |
| 413 | Body too large |
| 415 | `Content-Type` is not `application/json` |
| 429 | Per-key rate limit, or too many failed authentications from this address |
| 503 | Server memory cap reached; try later |

### `GET /api/v1/limits`

Returns what this server allows, so clients can validate before sending.

```json
{ "ttls": [300, 1800, 3600, 14400, 43200, 86400], "defaultTtl": 86400, "maxCiphertextChars": 262144, "maxPlaintextBytes": 196580 }
```

## Example (Node.js 22+)

```js
const { loadConfig, createSecretLink } = require('./clients/lib/flicker-client.js');
// FLICKER_URL=https://secrets.example.com  FLICKER_API_KEY=fk_...
const { link, expiresAt } = await createSecretLink('the secret', '1h', loadConfig());
```

Or from a shell: `printf '%s' "$SECRET" | node clients/cli/flicker.js create --expires 1h`.

## Issuing and revoking keys

Keys are managed with `admin/flicker-keys.js` on the **administrator's own computer**, never on the web server. It keeps an encrypted vault file (AES-256-GCM; key derived from your passphrase with scrypt, N=2^17) holding each key's id, label, dates and SHA-256 fingerprint. The key itself is shown once, at creation, and stored nowhere.

```bash
node admin/flicker-keys.js init                                   # once: create the vault (~/.flicker/keys.vault)
node admin/flicker-keys.js create --label "Deploy pipeline"       # prints the key once + the API_KEYS value
node admin/flicker-keys.js create --label "Contractor" --expires 2027-06-30
node admin/flicker-keys.js list
node admin/flicker-keys.js revoke <id>                            # prints the updated API_KEYS value
node admin/flicker-keys.js export                                 # prints API_KEYS for all active keys
```

After `create` or `revoke`, paste the printed `API_KEYS` value into the server's settings (App Service > Environment variables), replacing the old value. The app restarts and the change takes effect. The value contains only `id:fingerprint:expiry` entries and cannot be used to call the API.

On Linux and macOS the vault file is created readable by your user only. Windows does not use those permission bits; there the vault is protected by its folder's access list, and the default folder (`%USERPROFILE%\.flicker`) is private to your account. Do not move it to a shared or synced folder.

Keep the vault and an offline backup on your own storage, outside any repository (`*.vault` is in `.gitignore`), and the passphrase in a password manager. Losing the vault only means you cannot list old keys; you can create a new vault and new keys. A lost key cannot be recovered: revoke it and issue a new one.
