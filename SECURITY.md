# Security policy

## Reporting a vulnerability

Please do not report security problems in a public issue.

To report a vulnerability privately, open the **Security** tab of this repository on GitHub and select **Report a vulnerability**. Describe the steps that reproduce the problem and its expected effect.

You should receive an acknowledgement within 7 days. Please allow time for a correction before you publish any details.

## Scope

This policy applies to the following components:

- the web application (`server.js` and `public/`)
- the API and the handling of API keys
- the key tool (`admin/`)
- the command-line tool and the MCP server (`clients/`)
- the deployment workflow and the Dockerfile

The following reports are outside the scope:

- denial of service caused by the volume of traffic
- problems that require a compromised device or browser extension
- results of automated scanners without a demonstrated effect

## Notes for reviewers

The security measures and the automated tests are listed in [README.md](README.md). The following notes describe details that are relevant to a review.

### Web application

- The browser encrypts each secret with AES-256-GCM. The decryption key is contained only in the fragment of the link, which browsers do not send to the server.
- The server holds the ciphertext in memory only. It deletes the ciphertext when the secret is first read or when it expires.
- The daily traffic limit is disabled by default (`DAILY_TRAFFIC_LIMIT_GB`). When a limit has been set and reached, every request except the health check receives a short response with status 503. This response carries a Content-Security-Policy that permits no content and no framing, `X-Content-Type-Options` and `Cache-Control: no-store`, but not the other security headers.
- The donation button is disabled by default. It is an ordinary link to the address in `SUPPORT_URL`, which must use HTTPS. The server checks the address at startup and escapes it in the page. The link opens in a new window with `rel="noopener noreferrer"`. The icon is part of the page. The page loads nothing from the address, and the Content-Security-Policy contains no exception for it.
- If `PUBLIC_HOSTNAME` is set, the home page contains Open Graph tags, from which other applications build a link preview. The tags contain fixed text and the configured host name, never the `Host` header of a request. The page of a secret contains no such tags. The picture `/preview.png` is the only file that other sites may embed (`Cross-Origin-Resource-Policy: cross-origin`) and that may be cached.
- Every page asks search engines not to list it, with the header `X-Robots-Tag` and with a `robots` meta element. The setting `SEARCH_INDEXING` is disabled by default. It withdraws this request only for the home page under the host name in `PUBLIC_HOSTNAME`. The pages of secrets, all other pages and the home page under any other host name still carry it.
- The API access page is disabled by default (`API_ACCESS_PAGE`). It is a static form without inline scripts. The same Content-Security-Policy applies to it, including `form-action 'none'`. Its script composes a `mailto:` link to `CONTACT_EMAIL` and sends no network requests. The names and notes of plans are escaped.

### API and API keys

- The API (`/api/v1/`) creates secrets but provides no means of reading them. It accepts only ciphertext.
- API keys are created with an offline tool, `admin/flicker-keys.js`. The server holds only their SHA-256 fingerprints.
- The rate limit and the monthly quota of an API key are part of its entry in the keys file or in `API_KEYS`.
- If `USAGE_FILE` is set, the server records the number of links created with each API key in each month. The usage file contains no API keys, fingerprints, addresses, times or contents of secrets. Only the account under which the server runs can read it. The file is replaced atomically and covers 13 months. The key tool imports a downloaded copy and never connects to the server.

### Keys file and maintenance file

- The key tool writes both files, and the administrator copies them to the server. The keys file contains the same entries as `API_KEYS`, together with the plans that are marked as public. It contains no usable API keys and no customer details.
- The server checks the time and size of both files every 15 seconds by default. It ignores a file that is larger than 1 MB or fails validation, and the last valid version remains in force. The log states the reason. If the file is not valid JSON, the message quotes a few characters of it.
- Planned maintenance prevents only the creation of secrets. Existing links can be opened, and the health check continues to succeed.

### Tools on the user's computer

- The key tool reads the passphrase of the vault in raw terminal mode and displays nothing while it is typed, including when characters are deleted.
- The command-line tool and the MCP server encrypt the text locally, require HTTPS and do not follow redirects.
- The MCP server provides no tool that reveals secrets. Text received from the site is reduced to a short line of plain text before it is passed to the AI model.
