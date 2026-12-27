# Flicker

Share sensitive text through a link that can be opened **once**, then self-destructs. No logins, no database. One runtime dependency family (ALTCHA, MIT licence) for bot protection.

## Architecture

![flicker system overview: people's devices send only ciphertext over HTTPS to one Azure App Service instance (front end, server.js, in-memory maps); GitHub Actions deploys main with OpenID Connect; API keys are made offline and only their fingerprints reach the server](docs/images/architecture-overview.png)

Browsers and the CLI/MCP clients encrypt on the user's device; the server holds only ciphertext, in memory. The link carrying the key travels from sender to recipient outside the system. API keys are created on the administrator's own computer, and the server receives only their fingerprints.

## How it works

1. You type text in the browser. The browser encrypts it with a random AES-256-GCM key (Web Crypto API).
2. Only the **ciphertext** is sent to the server, which holds it **in memory** until the expiry the sender picked: 5 minutes, 30 minutes, 1 hour, 4 hours, 12 hours or 24 hours (the default). The operator can raise the maximum to up to 7 days with `MAX_SECRET_TTL_HOURS`, which adds 3-day and 7-day choices.
3. The link looks like `https://host/s/<id>#<key>`. The key is after `#` (the URL fragment), which browsers never send to the server.
4. The recipient clicks **Reveal**; the server returns the ciphertext and deletes it in the same step. The browser decrypts it locally.

What the server holds, and for how long:

| Data | Where | Lifetime |
|---|---|---|
| Encrypted blob + expiry time | Process memory | Until first view or expiry, whichever comes first |
| Per-IP request counter (rate limit) | Process memory | 60 seconds |
| Plaintext, keys, request logs, cookies | Never stored | n/a |

Other protections:
- Reading requires a `POST` after the user clicks **Reveal**, so link-preview bots (Teams, Slack, Outlook Safe Links) that only `GET` the URL cannot burn the secret.
- The key is removed from the address bar/history as soon as the page loads.
- Other websites cannot make a visitor's browser create or burn secrets (JSON content type required, `Sec-Fetch-Site` checked, no CORS).
- HTTPS enforced in the app as well as by Azure: plain-HTTP page requests (detected via the proxy's `X-Forwarded-Proto`) get a 301 to HTTPS; plain-HTTP API writes are refused, never redirected.
- Strict Content-Security-Policy (no inline scripts), `no-referrer`, `no-store`, `noindex`, HSTS, frame denial, COOP/CORP, Permissions-Policy.
- Light and dark themes: the page follows the device setting, and a **Dark theme / Light theme** button in the top bar switches it for the current page. The choice is not saved (no cookies or browser storage), so it resets on reload.
- The footer's "Buy me a coffee" link (`SUPPORT_URL`) is an ordinary link that opens in a new tab with `rel="noopener noreferrer"`: nothing loads from that site unless clicked, and the page's CSP needs no exception for it (CSP controls what a page loads, not where its links go).
- Abuse limits: ~190 KB per secret, 100 MB total in memory, 10,000 items, 30 requests/min per client (IPv6 grouped per /64), 10s header / 30s request timeouts.
- Rate limiting reads only the proxy-appended end of `X-Forwarded-For`, so clients cannot spoof their address.
- Bot protection on secret creation: ALTCHA proof-of-work (self-hosted, no third party, no cookies, interaction tracking off). Each solved challenge works once and expires after 10 minutes by default (`ALTCHA_TTL_SECONDS`); the policy pages show the configured value.
- Supply chain: only `altcha` and `altcha-lib` (exact versions, lockfile, `npm audit` in CI); GitHub Actions pinned to commit SHAs and Docker images pinned to digests; Dependabot proposes updates. Node.js major versions are changed deliberately and only to long-term-support releases (Dependabot does not propose them); runtime is Node 26 (active long-term support, security fixes until April 2029) everywhere: App Service, CI and the Docker image. Dependabot waits 7 days before proposing a new release, so a hijacked package version is usually caught and pulled before it reaches this project; security fixes are not delayed.
- Every pull request is checked by the automated tests, CodeQL and Semgrep: see [Security testing](#security-testing).

## API, command-line tool and MCP server

- **Create-only API** (`POST /api/v1/secrets`), off unless the operator issues keys. Callers encrypt on their own machine, so the server still receives only ciphertext. Reference: [docs/api.md](docs/api.md), specification: [docs/openapi.yaml](docs/openapi.yaml).
- **API keys** are created offline with `admin/flicker-keys.js`, which keeps them in an encrypted vault on the administrator's computer. The server gets only fingerprints, via `API_KEYS` or, better, a keys file (`KEYS_FILE`) that the server re-reads on its own, so keys are added, changed and revoked **without a restart** and unread secrets are kept. Keys can expire and be revoked.
- **Plans for selling access**: each key can be on a plan with its own rate limit and monthly quota of links. The server counts links created per key per month (`USAGE_FILE`, ids and counts only); customers check theirs with `GET /api/v1/usage` or `flicker usage`; the administrator imports the counts into the offline vault for billing. Guide: [docs/key-management.md](docs/key-management.md).
- **Optional "API access" page** (`API_ACCESS_PAGE=1`, off by default): lists the plans you mark public and lets visitors prepare a key request, which opens as an email to `CONTACT_EMAIL` in their own email app. The page sends and stores nothing.
- **Command-line tool and MCP server** (`clients/`, run on the user's computer, never deployed): [clients/README.md](clients/README.md). The MCP server offers one tool, `create_secret_link`; there is no tool to reveal links.

## Planned maintenance

Changing most App Service settings, redeploying or platform maintenance restarts the app, and a restart deletes every unread secret (they are only in memory). For work you plan, `admin/flicker-keys.js maintenance schedule --from WHEN --until WHEN` writes a maintenance file (`MAINTENANCE_FILE`); the expected end is required because the site shows it to visitors. Upload it and, without a restart:

- **before the window**, the page shows a banner, and only link lifetimes that end before the start are offered or accepted, so no link is lost to the restart;
- **during the window**, the home page shows "Flicker is under maintenance", with when it went down and when it is expected back (HTTP 503 with `Retry-After`), and the API answers 503 with the same times; links that already exist can still be opened until the server actually restarts; `/healthz` stays up;
- it **ends by itself** at the expected time (`maintenance extend` or `maintenance end` change that).

The page is served by the app itself, so it shows only while the app is running: if the app is stopped, visitors see the host's own error page. Steps: [docs/key-management.md](docs/key-management.md#12-planned-maintenance).

## Repository layout

| Path | What it is | Deployed? |
| --- | --- | --- |
| `server.js`, `public/` | The web app: server, page, styles, policy pages, maintenance page, optional API access page (shown only with `API_ACCESS_PAGE=1`) | Yes |
| `docs/` | API reference (`api.md`), API key administrator guide (`key-management.md`), OpenAPI specification, README images (`images/`) | No |
| `admin/` | Offline API key, plan, usage and maintenance tool, run on the administrator's computer | No |
| `clients/` | Command-line tool and MCP server, run on users' computers | No |
| `scripts/loadtest.js` | Load and memory test | No |
| `test/` | Automated tests (`npm test`) | No |
| `.github/` | Test and deploy workflow, Semgrep security scan, Dependabot, pull request template | No |
| `Dockerfile` | Container image for hosts other than Azure (copies only `server.js` and `public/`) | Image only |
| `DEPLOYMENT-CHECKLIST.md`, `SECURITY.md` | Launch steps; vulnerability reporting | No |

## Security testing

`npm test` runs **94 automated tests**. They run in CI on Linux and on Windows, and `main` only accepts pull requests that pass them.

**Run them yourself**

```bash
npm ci
npm test
```

**What the tests cover**

| Area | What is checked |
| --- | --- |
| One-time delivery | Each secret can be read only once, even with 20 simultaneous reads; expiry; guessed and malformed link IDs |
| Input and injection | Input validation; reflected XSS; prototype pollution |
| Web security | CSRF; path traversal; unsupported HTTP methods; security headers on every response |
| HTTPS | Redirects to HTTPS; redirect target pinned by `PUBLIC_HOSTNAME`; plain-HTTP writes refused; forged scheme; malformed Host |
| Abuse limits | Oversized bodies; rate limiting and spoofed client addresses; IPv6 address rotation; memory caps |
| Size limit | The largest allowed text encrypts to exactly the 256 KB server cap; one byte more is refused |
| Bot check | Missing, wrong, tampered, foreign-signed, expired, cheaper-algorithm and replayed solutions refused; challenge endpoint rate limited |
| Settings and health | Every setting validated at startup (errors never echo the `API_KEYS` value); health check |
| Link lifetimes | Offered presets; accepted values; operator maximum |
| Page and policy pages | "Flicker" on every page; policy pages describe API usage counts, offline customer records, paid plans, emailed API key requests and planned maintenance; no scripts or third-party content on policy pages; operator settings HTML-escaped; safe new-window links |
| Page layout and theme | Every element the script uses is present; no inline scripts; theme choice never stored |
| Footer support link | Plain new-tab link; changed or hidden with `SUPPORT_URL`; invalid values refused; strict CSP unchanged |
| API | Valid, missing, wrong, unknown and expired keys; input validation; per-key rate limit; failed-sign-in lockout; HTTPS only; no CORS; off without keys |
| Plans and usage | Plan rate limits replace the default; monthly quota refuses the next link; refused requests not counted; usage endpoint; invalid plan limits and `USAGE_FILE` refused; counts and quotas survive a restart; usage file holds only ids and counts and is owner-only |
| Keys file | Keys added, revoked and replaced without a restart; unread secrets kept; invalid files and raw keys ignored, last good keys kept |
| Planned maintenance | Banner and shorter lifetimes before the window; maintenance page and 503 with `Retry-After` during it; existing links still open; health check stays up; ends on time or when ended |
| API access page | Off by default; only public plans, HTML-escaped; the form builds an email and sends nothing to the server; strict CSP |
| Offline key tool | Owner-only encrypted vault; key shown once; fingerprints only; expiry and revocation; wrong passphrase and tampering refused; hidden passphrase input (nothing echoed, even on backspace); folder as vault path; plans and plan changes exported to `API_KEYS` and to the keys file (active keys and public plans only, no customer details); plan in use cannot be removed; key updates; spreadsheet-safe CSV; usage import and report; checked backups; verify; passphrase change; maintenance commands (expected end required, end after start) |
| Command-line tool and MCP server | Local encryption; link decrypts once; HTTPS required; no redirects followed; server error text reduced to short plain text before it can reach an AI model; CLI reads the secret from stdin only; CLI usage command; MCP offers only the create tool |

**Automatic checks on GitHub**

| Check | What it looks for | When it runs |
| --- | --- | --- |
| Tests | The 94 tests above, on Linux and on Windows | Every pull request, every change to `main` |
| `npm audit` | Packages with known high or critical vulnerabilities | With the Linux tests |
| [CodeQL](https://docs.github.com/en/code-security/concepts/code-scanning/codeql/codeql-code-scanning) | Unsafe code in the JavaScript and the workflows; follows data from file to file | Every pull request, every change to `main`, weekly |
| [Semgrep](https://github.com/semgrep/semgrep) (open source edition) | Unsafe patterns in the JavaScript, web pages, Dockerfiles and workflows | Every pull request, every Monday |
| Secret scanning | Keys and tokens in formats GitHub recognises; a push that contains one is blocked | Every push |
| Dependabot | New versions of packages, actions and Docker images | Weekly (Semgrep image: monthly) |

The `test` check must pass before a merge. The others show on the pull request but do not block it: Semgrep, for example, uses its newest rules in every scan, so a new rule can raise a false alarm on code that has not changed.

**Run the Semgrep scan yourself**

You need [Docker](https://docs.docker.com/get-started/get-docker/) installed and running. In the repository folder, run the same two commands as GitHub (they work in Windows PowerShell and in Mac and Linux terminals):

```bash
docker build --tag flicker-semgrep .github/semgrep
docker run --rm --volume "${PWD}:/src:ro" flicker-semgrep
```

The first run downloads about 430 MB. A clean scan ends with this result (the number of rules changes as Semgrep publishes new ones):

```text
Ran 270 rules on 35 files: 0 findings.
```

Below it, Semgrep suggests `semgrep login`; you do not need an account. The code stays on the computer that runs the scan: Semgrep only downloads its rules from semgrep.dev, and usage reporting is switched off. It reads every file in Git except `test/`, which it skips by default.

**If the Semgrep check fails**

1. On the pull request, open the failed **Semgrep** check and read the log.
   - A finding names the file, the line, the rule and the reason.
   - `Syntax error at line public/app.js:12` means that Semgrep could not read that file, so the file is not fully checked.
2. If the finding is real, fix the code and run the scan again.
3. If it is a false alarm, write the reason and the rule's full name in a comment directly above the line. Example from `server.js`:

   ```js
   // Plain HTTP on purpose: Azure App Service (or the proxy in front) handles HTTPS, and
   // enforceHttps() redirects or refuses requests that reached it over plain HTTP.
   // nosemgrep: problem-based-packs.insecure-transport.js-node.using-http-server.using-http-server
   const server = http.createServer((req, res) => {
   ```

GitHub pauses the Monday scan after 60 days without activity in the repository. To turn it back on: **Actions** > **Semgrep** > **Enable workflow**.

## Run locally

Requires Node.js 22 or later (26 recommended).

```bash
npm ci             # install locked dependencies
npm start          # http://localhost:8080
npm ci --prefix clients   # CLI/MCP dependencies, needed for their tests
npm test           # functional + security tests
```

## Deploy to Azure App Service (Linux)

**First deployment: follow [DEPLOYMENT-CHECKLIST.md](DEPLOYMENT-CHECKLIST.md)**. It lists everything that needs your Azure account or the live site: resources, settings, GitHub connection, health check, custom domain, manual checks, a load test on your plan, and rollback.

```bash
az login
cd flicker
az webapp list-runtimes --os linux | grep NODE   # confirm the Node 26 runtime name in your region
az webapp up --name <unique-app-name> --sku B1 --runtime "NODE:26"
# Keep the app running and on a single instance (see limitations below):
az webapp config set --name <unique-app-name> --resource-group <rg-from-output> --always-on true
az webapp update     --name <unique-app-name> --resource-group <rg-from-output> --https-only true
```

The app listens on the `PORT` environment variable, which App Service sets automatically. `--sku F1` (free) also works for trying it out, but free apps idle out and restart, which wipes unread secrets.

## Automatic deployment from GitHub

`.github/workflows/deploy-azure.yml` runs the tests on every push and pull request, and deploys to Azure App Service when `main` changes. Authentication uses OpenID Connect (short-lived tokens; no Azure password stored in GitHub).

On a public repository anyone can see this workflow and its run logs. There is no Azure password in them to leak, and pull requests from forks get no secrets. What protects production is a few GitHub settings: only `main` can deploy, each deploy waits for your approval, and workflow runs from outside contributors need approval. Set them before you connect Azure: [DEPLOYMENT-CHECKLIST.md, section 3a](DEPLOYMENT-CHECKLIST.md#3a-lock-down-production).

The deploy job ships a minimal package (`server.js`, `public/`, `package*.json` and production dependencies only), then smoke-tests the live app: `/healthz`, the home page, a policy page, the Content-Security-Policy header and a signed bot-check challenge. The run fails if any check fails. Until the `AZURE_WEBAPP_NAME` variable is set, the deploy job is skipped.

One-time setup:

1. Push this folder to a GitHub repo (the folder contents at the repo root).
2. Create the App Service app once (portal, or `az webapp up` above).
3. Easiest route: in the Azure portal open the app > **Deployment Center** > Source **GitHub** > pick repo/branch > Authentication **User-assigned identity**. Azure creates the identity and the GitHub secrets for you, and commits its own workflow file. If you use this route, delete `deploy-azure.yml` so you do not have two pipelines.
4. Manual route (keeps this workflow file): create an Entra app registration or user-assigned managed identity with a federated credential for your repo (entity type **Environment**, name `production`, to match the workflow), grant it the Website Contributor role on the app only (not the resource group or subscription), then in GitHub **Settings > Secrets and variables > Actions** add:
   - Secrets: `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`
   - Variable: `AZURE_WEBAPP_NAME` (your app name)

Docs: https://learn.microsoft.com/azure/app-service/deploy-github-actions

Note: each deploy restarts the app, which deletes any unread secrets (they live in memory only).

## Deploy anywhere else (Docker)

```bash
docker build -t flicker .
docker run -p 8080:8080 flicker
```

If you offer API keys, mount a host folder at `/data` for the keys, usage and maintenance files (the container runs as uid 1000):

```bash
sudo mkdir -p /srv/flicker-data && sudo chown 1000:1000 /srv/flicker-data
cp flicker-keys.json /srv/flicker-data/     # written by: node admin/flicker-keys.js export --file flicker-keys.json
docker run -d --name flicker --restart unless-stopped -p 8080:8080 -v /srv/flicker-data:/data \
  -e KEYS_FILE=/data/flicker-keys.json -e USAGE_FILE=/data/flicker-usage.json -e MAINTENANCE_FILE=/data/flicker-maintenance.json flicker
```

To change keys later, copy a new keys file into `/srv/flicker-data`; the server applies it within 15 seconds without a restart. Details: [docs/key-management.md](docs/key-management.md).

Works on Azure Container Apps, Render, Railway, Fly.io, Google Cloud Run, etc. Always serve it over **HTTPS** (Web Crypto requires a secure context outside `localhost`).

## Limitations (by design)

- **Single instance only.** Secrets live in one process's memory. If you scale out to more than one instance, a link may hit an instance that does not have it. Restarts/redeploys delete all unread secrets. Changing API keys through `KEYS_FILE` and planning maintenance through `MAINTENANCE_FILE` need no restart; changing an App Service setting does restart the app.
- If you need multi-instance or restart survival, swap the in-memory `Map` in `server.js` for Redis (e.g. Azure Cache for Redis) with `SET ... EX <ttl>` and `GETDEL`; the encrypted-only design stays the same.
- Anyone who obtains the full link before the intended recipient can read the secret. Share the link over a different channel than the context it relates to where possible.

## Custom domain (Azure App Service)

Use a subdomain such as `secrets.example.com` (simplest, and the free certificate renews automatically).

1. Azure portal > your app > **Settings > Custom domains > Add custom domain**. Domain provider: **All other domain services**. TLS/SSL certificate: **App Service Managed Certificate**. Enter the domain. Do not select Validate yet.
2. At your DNS provider, add the two records the dialog shows:
   - `CNAME` `secrets` -> `<app-name>.azurewebsites.net` (must point **directly** at Azure, not through another CNAME or a proxy, or the free certificate cannot be issued or renewed).
   - `TXT` `asuid.secrets` -> the domain verification ID (prevents subdomain takeover).
   - If your domain has a `CAA` record, add `0 issue digicert.com` (DigiCert issues the free certificate).
3. Back in Azure select **Validate**, then **Add**. After a few minutes the domain shows **Secured**.
4. Keep **HTTPS Only** on (Settings > Configuration). Visit `https://secrets.example.com` and create a test secret.

For the root domain (`example.com`) use an `A` record to the app's IP instead of the CNAME. Docs: https://learn.microsoft.com/azure/app-service/app-service-web-tutorial-custom-domain and https://learn.microsoft.com/azure/app-service/configure-ssl-certificate

If you later put Cloudflare (or another proxy) in front, set `TRUST_PROXY_HOPS=2` and switch to a certificate that does not rely on the direct CNAME.

## Health check and load testing

- `GET /healthz` returns `200 {"ok":true}` only when the app can issue a bot-check challenge, otherwise `503`. The result is cached for 10 seconds. Use it as the App Service Health check path.
- `node scripts/loadtest.js --url <site> [--secrets 400] [--concurrency 10] [--read]` creates full-size secrets the way a browser does (including solving the bot check) and reports status codes and latency. Usage notes are at the top of the script; the Azure procedure is in the deployment checklist.
- Local measurement (2026-10-10): idle 55 MB; 100 MB cap full about 200 MB; peak 235 MB during 100 simultaneous full-size uploads; memory released after read-back. Repeat on your plan before relying on it.

## Policy pages

`/privacy`, `/data-collection` and `/terms` are linked from the footer and open in a new window (`rel="noopener noreferrer"`). They explain the footer's link to another website (the support link) as well. Their content matches what the code actually does. Set the operator settings below (on Azure: App Service > Settings > Environment variables). Unset required values appear as highlighted placeholders. The text is a template, not legal advice; have it reviewed for your jurisdiction before going live, and update it if you change what the service collects (for example, if you add a CAPTCHA provider).

## Configuration (environment variables)

Every setting is checked at startup. An invalid value stops the app with `Invalid configuration:` and the setting's name in the log (App Service > Log stream), instead of running with silently wrong limits.

| Variable | Default | Allowed | Purpose |
|---|---|---|---|
| `PORT` | 8080 | 0 to 65535 | Listen port (App Service sets it) |
| `MAX_SECRET_TTL_HOURS` | 24 | 1 to 168 | Longest link lifetime the sender can choose. Presets above it are hidden; a value that is not a preset (e.g. 48) is offered as the longest choice. The policy pages show the resulting range |
| `MAX_ITEMS` | 10000 | 1 to 1,000,000 | Max secrets held at once |
| `RATE_LIMIT_PER_MIN` | 30 | 1 to 100,000 | Create/check/read requests per client per minute |
| `MAX_TOTAL_MB` | 100 | 1 to 16384 | Max total ciphertext held in memory |
| `TRUST_PROXY_HOPS` | 1 | 0 to 5 | Reverse proxies in front of the app (Azure App Service, Render, etc.: 1; Cloudflare in front of Azure: 2). Set `0` only if the app is exposed directly with no proxy, otherwise clients can spoof their IP |
| `SUPPORT_URL` | `https://buymeacoffee.com/ramuv` | `https://` address, or `none` | Target of the "Buy me a coffee" link in the page footer. Set your own page, or `none` to hide the link |
| `PUBLIC_HOSTNAME` | (unset) | host name, e.g. `secrets.example.com` | Your public address. When set, HTTP-to-HTTPS redirects always go there instead of to whatever host the request named. Recommended outside Azure (Azure already refuses unknown host names) |
| `HTTPS_REDIRECT` | on | 1/0, true/false, on/off, yes/no | Set to `0` to stop the app redirecting plain HTTP (only if another layer guarantees HTTPS) |
| `API_KEYS` | (unset: API off) | `id:fingerprint:expiry[:rate:quota]` entries from `admin/flicker-keys.js`, comma-separated | Turns on the create-only API for those keys. Contains no usable keys. Replace the whole value after creating or revoking keys. On App Service, changing it restarts the app; prefer `KEYS_FILE` |
| `KEYS_FILE` | (unset) | Absolute path, e.g. `/home/data/flicker-keys.json` | Keys file written by `admin/flicker-keys.js export --file`. The server checks it every `CONTROL_FILE_CHECK_SECONDS` and applies changes without a restart; an invalid file is ignored and the last good keys stay. Contains no usable keys or customer details. Use instead of `API_KEYS` (setting both is refused) |
| `MAINTENANCE_FILE` | (unset) | Absolute path, e.g. `/home/data/flicker-maintenance.json` | Maintenance file written by `admin/flicker-keys.js maintenance`. Applied without a restart; see [Planned maintenance](#planned-maintenance) |
| `CONTROL_FILE_CHECK_SECONDS` | 15 | 1 to 300 | How often the server checks `KEYS_FILE` and `MAINTENANCE_FILE` for changes |
| `API_ACCESS_PAGE` | off | 1/0, true/false, on/off, yes/no | Shows the "API access" footer link and `/api-access` page (plans marked public in the keys file, and a request form that opens an email to `CONTACT_EMAIL`). Needs `CONTACT_EMAIL`. Leave off if you do not offer API keys |
| `API_RATE_LIMIT_PER_MIN` | 60 | 1 to 100,000 | API requests per minute for keys without a plan (keys on a plan use the plan's rate) |
| `USAGE_FILE` | (unset: counts in memory only) | Absolute path, e.g. `/home/data/flicker-usage.json` | Where the server saves links created per API key per month, so monthly quotas and usage survive restarts. Holds only key ids and counts. Set it before selling keys; on Azure use a path under `/home` |
| `OPERATOR_NAME` | (placeholder shown) | text | Your organisation name, shown on the policy pages |
| `CONTACT_EMAIL` | (placeholder shown) | email | Privacy / legal contact shown on the policy pages |
| `JURISDICTION` | (placeholder shown) | text | Governing law in the Terms of Use, e.g. `England and Wales` |
| `POLICY_EFFECTIVE_DATE` | (placeholder shown) | text | Date shown at the top of each policy, e.g. `10 October 2026` |
| `HOSTING_PROVIDER` | Microsoft Azure | text | Hosting provider named in the policies (add region if relevant, e.g. `Microsoft Azure (UK South)`) |
| `LOG_RETENTION` | 30 days | text | Retention you commit to if you enable platform access logs |
| `ALTCHA_HMAC_SECRET` | random per start | 32+ characters | Signs bot-check challenges. Optional on a single instance; set a long random value (e.g. `openssl rand -hex 32`) to keep challenges valid across restarts. Never commit it |
| `ALTCHA_TTL_SECONDS` | 600 | 30 to 3600 | How long a bot-check challenge stays valid. The browser renews after 80% of it, timed on its own clock, so device clock drift does not matter. Shown on the policy pages |
| `ALTCHA_COST` | 1000 | 1 to 1,000,000 | Bot-check difficulty (PBKDF2 iterations per attempt) |
| `ALTCHA_COUNTER_MIN` / `ALTCHA_COUNTER_MAX` | 1000 / 3000 | 1 to 100,000,000; min not above max | Range of attempts needed; with the default cost about 1-2 s of work in a typical browser |

## Reporting security issues

See [SECURITY.md](SECURITY.md). Please report privately, not in public issues.

## Licence

MIT, see [LICENSE](LICENSE).
