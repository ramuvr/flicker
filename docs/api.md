# API reference

The Flicker API enables programs to create one-time links. It accepts only text that the caller has already encrypted, and it provides no means of reading, listing or deleting secrets. Recipients open a link in the browser, in the same way as a link that was created on the website.

The formal specification is [openapi.yaml](openapi.yaml) (OpenAPI 3.1). This document is intended for developers who call the API from their own programs. The [command-line tool, the MCP server and the client library](../clients/README.md) encrypt the text and call the API without further programming.

## Contents

- [Access to the API](#access-to-the-api)
- [Encryption format](#encryption-format)
- [Endpoints](#endpoints)
- [Creating a link with Postman](#creating-a-link-with-postman)
- [Creating a link with Node.js](#creating-a-link-with-nodejs)
- [Administration of API keys](#administration-of-api-keys)

## Access to the API

### Authentication

Every request requires an API key, which the administrator of the site issues. The API key is sent as a bearer token:

```text
Authorization: Bearer fk_<16 hexadecimal characters>_<43 characters>
```

If the API key is missing, unknown or expired, the server returns status 401 with the header `WWW-Authenticate: Bearer` and the message `Invalid or missing API key` or `API key has expired`. The response never contains the API key. The server stores only a SHA-256 fingerprint of each API key and compares fingerprints in constant time.

### General conditions

- Requests must use HTTPS. The server refuses requests over HTTP with status 403.
- Every API key has a limit on the number of requests per minute. An API key on a plan with a monthly quota also has a limit on the number of links created in each calendar month (UTC). By default, an API key without a plan is limited to 60 requests per minute and has no monthly quota.
- After 10 failed authentications within one minute, the server refuses all requests from the same client address with status 429 until the minute has passed.
- If the site has a daily traffic limit and the limit has been reached, the server refuses every request with status 503 until 00:00 UTC. The header `Retry-After` states the number of seconds until then.
- The maximum size and the available lifetimes are the same as on the website.
- The server sends no CORS headers. Web pages on other sites therefore cannot call the API from a visitor's browser.
- If no API key is configured on the server, the API is disabled, and every address under `/api/v1/` returns status 404.

## Encryption format

The text must be encrypted in the format that the web page uses. Otherwise, the recipient cannot open the link.

1. Generate a random decryption key of 32 bytes and a random initialisation vector (IV) of 12 bytes.
2. Encode the text in UTF-8 and encrypt it with AES-256-GCM and an authentication tag of 16 bytes.
3. Concatenate the IV, the ciphertext and the authentication tag. Encode the result in base64url without padding. This is the value of the field `data`.
4. Send `data` to the server. Then form the link from the address of the site, the path returned by the server, the character `#`, and the decryption key in base64url without padding.

The text can contain up to 196,580 bytes. The field `data` then contains the maximum of 262,144 characters.

The decryption key must not be sent to the server. The server cannot decrypt `data` and checks only its form. It refuses plain text, spaces and the characters `+`, `/` and `=` with status 400. A value that is correctly formed but was not encrypted as described is accepted, but the recipient cannot open the link.

## Endpoints

### `POST /api/v1/secrets`

Creates a one-time secret. The header `Content-Type: application/json` is required.

```json
{ "data": "<ciphertext in base64url>", "ttl": 3600 }
```

| Field | Type | Description |
| --- | --- | --- |
| `data` | String | Ciphertext in base64url, from 38 to 262,144 characters |
| `ttl` | Integer | Lifetime in seconds. It must be one of the values returned by `GET /api/v1/limits`. By default, these are 300, 1800, 3600, 14400, 43200 and 86400 |

Response with status 201:

```json
{ "id": "TTM1JPEwRrn06RBjG74vjg", "path": "/s/TTM1JPEwRrn06RBjG74vjg", "expiresAt": 1798207212815 }
```

The field `expiresAt` is the expiry time in milliseconds since 1 January 1970 (UTC).

| Status | Cause |
| --- | --- |
| 400 | The JSON text is invalid, `data` does not have the required form, or `ttl` is not permitted. The message states the permitted values. Before planned maintenance, a lifetime that ends after its start is not permitted |
| 401 | The API key is missing, unknown or expired |
| 403 | The request was sent over HTTP |
| 413 | The request is too large |
| 415 | The content type is not `application/json` |
| 429 | The rate limit or the monthly quota of the API key has been reached, or too many authentications from this address have failed |
| 503 | The memory for secrets is full, planned maintenance is in progress, or the daily traffic limit of the site has been reached. During maintenance, the response contains the field `maintenance` with the times `from` and `until` in milliseconds since 1 January 1970 (UTC), and the header `Retry-After` states the number of seconds until the expected end |

Error responses contain a message in the field `error`, for example `{"error": "Invalid or missing API key"}`.

### `GET /api/v1/limits`

Returns the values that the server permits. A client can use them to check a request before sending it.

```json
{ "ttls": [300, 1800, 3600, 14400, 43200, 86400], "defaultTtl": 86400, "maxCiphertextChars": 262144, "maxPlaintextBytes": 196580, "maintenance": null }
```

If maintenance is planned, the field `maintenance` has the form `{ "from": 1799571600000, "until": 1799575200000 }`, and `ttls` contains only lifetimes that end before the start. While no new links can be created, `ttls` is empty and `defaultTtl` is `null`.

### `GET /api/v1/usage`

Returns the use of the API key in the current calendar month (UTC) and its limits. Only links that were created are counted.

```json
{ "month": "2027-01", "linksCreated": 412, "monthlyQuota": 1000, "remaining": 588, "ratePerMinute": 30, "keyExpiresAt": 1830297599000 }
```

If the API key has no monthly quota, `monthlyQuota` and `remaining` are `null`. If it does not expire, `keyExpiresAt` is `null`.

## Creating a link with Postman

Postman cannot encrypt the text in the required format. The following procedure uses a short Node.js program on your computer to encrypt the text, and Postman to send it. It can be used with any other HTTP client in the same way. Node.js 22 or later is required.

1. In any folder, create a file with the name `make-secret.js` and the following contents:

   ```js
   const crypto = require('crypto');
   const text = process.argv[2];
   const key = crypto.randomBytes(32);
   const iv = crypto.randomBytes(12);
   const c = crypto.createCipheriv('aes-256-gcm', key, iv);
   const data = Buffer.concat([iv, c.update(text, 'utf8'), c.final(), c.getAuthTag()]);
   console.log('data: ' + data.toString('base64url'));
   console.log('key:  ' + key.toString('base64url'));
   ```

2. In a terminal or PowerShell window, open this folder and run the program with the text to be encrypted:

   ```bash
   node make-secret.js "my test secret"
   ```

   The program displays the value for the field `data` and the corresponding decryption key. Both are different each time the program is run.

   ```text
   data: bDD1M_Uq-G6J9nqNyV8pSPgz_Z3S7JzVWxEKo7ToqVfwlxoTkMilxB0K
   key:  ezkGdqzpydfJFLF9Erbg8SZER0j6txjKn7qxU4xXjDo
   ```

3. In Postman, create a request with the following settings. Replace the address of the site, the API key and the value of `data` with your own.

   | Setting | Value |
   | --- | --- |
   | Method and address | `POST http://localhost:8080/api/v1/secrets` |
   | **Authorization** | **Bearer Token**, with your API key |
   | **Body** | **raw**, **JSON** |

   ```json
   { "data": "bDD1M_Uq-G6J9nqNyV8pSPgz_Z3S7JzVWxEKo7ToqVfwlxoTkMilxB0K", "ttl": 3600 }
   ```

4. Send the request. The response contains the path of the secret:

   ```json
   { "id": "TTM1JPEwRrn06RBjG74vjg", "path": "/s/TTM1JPEwRrn06RBjG74vjg", "expiresAt": 1798207212815 }
   ```

5. Form the link from the following parts, without spaces:

   | Part | Sample value |
   | --- | --- |
   | Address of the site | `http://localhost:8080` |
   | `path` from the response | `/s/TTM1JPEwRrn06RBjG74vjg` |
   | Separator | `#` |
   | Decryption key from step 2 | `ezkGdqzpydfJFLF9Erbg8SZER0j6txjKn7qxU4xXjDo` |

   The result is `http://localhost:8080/s/TTM1JPEwRrn06RBjG74vjg#ezkGdqzpydfJFLF9Erbg8SZER0j6txjKn7qxU4xXjDo`.

6. Open the link in a browser and select **Reveal secret**. The page displays `my test secret`. If the link is opened again, the page reports that the secret is not available.

The following errors can occur:

| Symptom | Cause |
| --- | --- |
| The request is refused with status 400 | The field `data` contains plain text, spaces or the characters `+`, `/` or `=` |
| The link opens, but the text cannot be decrypted | The decryption key belongs to a different run of the program, `data` was not produced by the program, or the link was not formed correctly |

The decryption key must not be included in the request.

## Creating a link with Node.js

The client library in this repository encrypts the text, calls the API and returns the link. It requires no further packages.

1. In the folder of the repository, create a file with the name `example.js` and the following contents:

   ```js
   const { loadConfig, createSecretLink } = require('./clients/lib/flicker-client.js');

   async function main() {
     const { link, expiresAt } = await createSecretLink('the secret', '1h', loadConfig());
     console.log(link);
     console.log(`Expires at ${expiresAt}`);
   }

   main();
   ```

2. Set the address of the site and your API key, and run the program. In PowerShell:

   ```powershell
   $env:FLICKER_URL = "https://secrets.example.com"
   $env:FLICKER_API_KEY = "fk_4f2a9c1e7b3d5a60_Qm9yZ2V0LXRoaXMtaXMtYS1zYW1wbGUta2V5LW9ubHk"
   node example.js
   ```

   In the terminal of macOS or Linux:

   ```bash
   export FLICKER_URL="https://secrets.example.com"
   export FLICKER_API_KEY="fk_4f2a9c1e7b3d5a60_Qm9yZ2V0LXRoaXMtaXMtYS1zYW1wbGUta2V5LW9ubHk"
   node example.js
   ```

The lifetimes `5m`, `30m`, `1h`, `4h`, `12h`, `24h`, `3d` and `7d` can be used, provided that the server permits them.

## Administration of API keys

API keys, plans and usage records are managed with an offline tool on the administrator's own computer. The procedures are described in the [administrator's guide](key-management.md).
