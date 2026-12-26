# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems.

Report privately through GitHub: open the repository's **Security** tab and select **Report a vulnerability**. Include steps to reproduce and the impact you expect.

You should receive an acknowledgement within 7 days. Please allow time for a fix before any public disclosure.

## Scope

In scope: the application code in this repository (`server.js`, `public/`), the API and its key handling, the offline key tool (`admin/`), the command-line tool and MCP server (`clients/`), the deployment workflow and the Dockerfile.

Out of scope: denial of service by volume, findings that need a compromised device or browser extension, and reports from automated scanners without a demonstrated impact.

## Design notes for reviewers

- Secrets are encrypted in the browser with AES-256-GCM; the key is only in the URL fragment and is never sent to the server.
- The server keeps ciphertext in memory only and deletes it on first read or expiry.
- The optional API (`/api/v1`) is create-only and accepts only client-side ciphertext. API keys are issued offline (`admin/flicker-keys.js`); the server holds only SHA-256 fingerprints. Reference: docs/api.md.
- Keys file (`KEYS_FILE`) and maintenance file (`MAINTENANCE_FILE`): written by the offline tool, uploaded by the operator, checked every few seconds (time and size), capped at 1 MB and strictly validated; an invalid file is ignored (last good version kept) and log messages never echo the content. The keys file holds the same fingerprint entries as `API_KEYS` plus plans marked public; no keys or customer details. Maintenance only pauses creation and never blocks reading existing links or the health check.
- Optional API access page (`API_ACCESS_PAGE`, off by default): static form, no inline script, same strict CSP (`form-action 'none'`); the script only builds a `mailto:` link to `CONTACT_EMAIL` and makes no network requests. Plan names and notes are HTML-escaped.
- Plans and usage: each key's rate limit and monthly quota come from its `API_KEYS` or keys file entry. With `USAGE_FILE` set, the server saves links-created counts per key id per month (no keys, fingerprints, addresses, times or content; owner-only file, atomic writes, 13 months kept). The offline tool imports that file; it never connects to the server. Administrator guide: docs/key-management.md.
- The key tool reads the vault passphrase in raw terminal mode and echoes nothing, including on backspace and line redraws.
- The MCP server and command-line tool run on the user's machine, encrypt locally, require HTTPS and never follow redirects. The MCP server has no tool that reveals secrets, and text from the site is reduced to one short plain line before it reaches the AI model.
- The footer's support link (`SUPPORT_URL`, https only, validated at startup and HTML-escaped) is a plain `target="_blank" rel="noopener noreferrer"` link; the page loads nothing from that site and the CSP has no exception for it.
- See README.md for the full list of controls and the test suite that covers them.
