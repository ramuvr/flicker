# Flicker

Flicker is a self-hosted web application for sharing sensitive text, such as a password or an API key, through a link that can be opened once. The text is encrypted in the sender's browser. The server receives only the encrypted text, holds it in memory, and deletes it when it is first read or when it expires. Flicker requires no user accounts and no database.

![Flicker system overview](docs/images/architecture-overview.png)

## Contents

- [How it works](#how-it-works)
- [Security measures](#security-measures)
- [API, command-line tool and MCP server](#api-command-line-tool-and-mcp-server)
- [Running Flicker on your own computer](#running-flicker-on-your-own-computer)
- [Deployment to Azure App Service](#deployment-to-azure-app-service)
- [Automatic deployment from GitHub](#automatic-deployment-from-github)
- [Custom domain (Azure App Service)](#custom-domain-azure-app-service)
- [Deployment with Docker](#deployment-with-docker)
- [Configuration](#configuration)
- [Policy pages](#policy-pages)
- [Planned maintenance](#planned-maintenance)
- [Health check and load test](#health-check-and-load-test)
- [Limitations](#limitations)
- [Security testing](#security-testing)
- [Contents of the repository](#contents-of-the-repository)
- [Reporting security issues](#reporting-security-issues)
- [Licence](#licence)

## How it works

1. The sender enters the text in the web page and chooses how long the link remains valid. The browser encrypts the text with a random key (AES-256-GCM, using the Web Crypto API).
2. The browser sends the encrypted text to the server, which holds it in memory. The sender can choose a lifetime of 5 minutes, 30 minutes, 1 hour, 4 hours, 12 hours or 24 hours. The operator of the site can permit lifetimes of up to 7 days.
3. The page displays a link of the form `https://secrets.example.com/s/<id>#<key>`. The part after the `#` character is the decryption key. Browsers do not send this part of an address to servers.
4. The recipient opens the link and selects **Reveal secret**. The server deletes the encrypted text and returns it to the recipient's browser, which decrypts it.

The server holds the following data:

| Data | Location | Retention |
| --- | --- | --- |
| Encrypted text and expiry time | Memory | Until the secret is first read or expires |
| Number of requests from each client address | Memory | 60 seconds |
| Used bot-check challenges | Memory | 10 minutes by default |
| Number of links created with each API key in each month, if the API is used | Memory, and a file if `USAGE_FILE` is set | 13 months |

The server does not store the plain text of a secret, decryption keys, request logs or cookies.

## Security measures

### Confidentiality and one-time delivery

- The page removes the decryption key from the address bar and the browser history as soon as it has loaded.
- The server releases a secret only in answer to a POST request, which the page sends when the recipient selects **Reveal secret**. Link previews and email scanners, which send GET requests, cannot consume a secret.
- If several requests for the same secret arrive at the same time, only one of them receives it.

### Web security

- The application enforces HTTPS in addition to the hosting platform. It redirects page requests that arrive over HTTP and refuses write requests.
- A strict Content-Security-Policy permits only scripts and style sheets that the site itself serves. Other headers prevent framing and caching, and prevent the address of the page from being sent to other sites. Only the picture for [link previews](#link-previews) may be displayed and cached by other sites.
- Every page asks search engines not to list it. The operator can permit the listing of the home page, as described under [Search engines](#search-engines). The pages of secrets always remain excluded.
- Other websites cannot cause a visitor's browser to create or consume a secret. The interface accepts only same-site requests with a JSON content type and does not permit cross-origin access.
- The page sets no cookies and stores nothing in the browser. The choice of a light or dark theme applies only to the current page.

### Protection against misuse

- Creating a secret on the website requires a proof of work, which the browser completes in the background. The check uses [ALTCHA](https://altcha.org/), whose files are served by the site itself. Each proof can be used once and expires after 10 minutes by default.
- The following limits apply by default: 196,580 bytes of text (about 192 KB) for each secret, 10,000 secrets, 100 MB of encrypted text in total, and 30 requests per minute for each client. An IPv6 /64 network counts as one client. The headers of a request must arrive within 10 seconds and the complete request within 30 seconds.
- The address of a client is taken only from the part of the `X-Forwarded-For` header that the trusted proxy adds. A client cannot present a false address.

### Software supply chain

- The server has two direct dependencies, `altcha` and `altcha-lib`, both under the MIT licence and pinned to exact versions. GitHub Actions and container images are pinned by hash.
- Dependabot proposes updates 7 days after a release, because malicious releases are often discovered within that time. Security updates are proposed without this delay.
- App Service, the test workflow and the container image use Node.js 26, a long-term support release that receives security updates until 30 April 2029. The major version is changed deliberately and only to a long-term support release.
- Every pull request is checked by automated tests, CodeQL and Semgrep, as described in [Security testing](#security-testing).

## API, command-line tool and MCP server

Programs can create links through an API. The API accepts only encrypted text and provides no means of reading a secret. It is disabled until the operator issues an API key.

- [docs/api.md](docs/api.md) describes the API. Its formal specification is [docs/openapi.yaml](docs/openapi.yaml).
- [clients/README.md](clients/README.md) describes a command-line tool and an MCP server for AI assistants. Both encrypt the text on the user's computer. The MCP server can create links but cannot reveal them.
- [docs/key-management.md](docs/key-management.md) is the guide for administrators of the API. API keys are created with an offline tool, and the server receives only their fingerprints. Each key can have an expiry date and a plan with a request rate and a monthly quota. Keys can be added, changed and revoked while the application is running.

If `API_ACCESS_PAGE` is enabled, the site also has a page at `/api-access`. It lists the plans that the administrator has marked as public and helps visitors to compose a request for an API key, which they send from their own email application. The page sends nothing to the server.

## Running Flicker on your own computer

Flicker requires [Node.js](https://nodejs.org/) 22 or later. Node.js 26 is recommended.

```bash
git clone https://github.com/ramuvr/flicker.git
cd flicker
npm ci
npm start
```

The site is then available at `http://localhost:8080`. To stop the server, press Ctrl+C.

## Deployment to Azure App Service

[DEPLOYMENT-CHECKLIST.md](DEPLOYMENT-CHECKLIST.md) describes the first deployment step by step: the Azure resources, the settings, the API keys, the connection to GitHub, the health check, the custom domain, the final checks and the load test.

After the resources have been created according to section 1 of the checklist, the application can be deployed automatically from GitHub, as described in the next section, or manually with the following commands. The names `rg-flicker` and `flicker-prod` are the sample names used in the checklist.

```bash
az login
az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings SCM_DO_BUILD_DURING_DEPLOYMENT=true
git archive --format=zip --output ../flicker.zip HEAD server.js public package.json package-lock.json
az webapp deploy --resource-group rg-flicker --name flicker-prod --src-path ../flicker.zip --type zip
```

The setting `SCM_DO_BUILD_DURING_DEPLOYMENT` instructs App Service to install the dependencies during the deployment. It is set once. The `git archive` command packs the files of the last commit that the application needs.

The commands follow Microsoft's [quickstart for Node.js](https://learn.microsoft.com/azure/app-service/quickstart-nodejs) and have not been tested on a live subscription.

Every deployment restarts the application and deletes all unread secrets.

## Automatic deployment from GitHub

The workflow `.github/workflows/deploy-azure.yml` runs the automated tests on every pull request and on every change to `main`. After a change to `main`, it deploys the application to App Service. The deployment is skipped until the variable `AZURE_WEBAPP_NAME` has been set.

The workflow signs in to Azure with OpenID Connect, so no Azure password is stored in GitHub. In a public repository, everyone can read the workflow and its logs. They contain no credentials, and pull requests from forks receive none. Production is protected by settings in GitHub and Azure, which ensure that only `main` can be deployed and that each deployment requires the owner's approval.

To set up the automatic deployment:

1. Fork this repository, or push a copy of it to your own GitHub account.
2. Create the Azure resources ([checklist, section 1](DEPLOYMENT-CHECKLIST.md#1-azure-resources)).
3. Protect production in GitHub ([checklist, section 4](DEPLOYMENT-CHECKLIST.md#4-protection-of-production-in-github)).
4. Connect the repository to Azure ([checklist, section 5](DEPLOYMENT-CHECKLIST.md#5-connection-between-github-and-azure)).

If you deployed the application manually before, remove the setting `SCM_DO_BUILD_DURING_DEPLOYMENT`, because the workflow supplies the dependencies:

```bash
az webapp config appsettings delete --resource-group rg-flicker --name flicker-prod --setting-names SCM_DO_BUILD_DURING_DEPLOYMENT
```

The workflow deploys a package that contains only `server.js`, `public/`, the package files, the production dependencies and a random build ID. Before the deployment, it starts the package on the GitHub runner and checks it, so that a package that cannot start does not reach the live site.

After the deployment, the workflow checks the live site: the build ID, the home page, the Privacy Policy, the Content-Security-Policy header, the absence of cookies and a signed bot-check challenge. The previous version continues to answer until the new version has started. The workflow therefore repeats the checks for up to 10 minutes and recognises the new version by its build ID. If the checks do not succeed within this time, the workflow run fails.

Do not change any settings of the web app until the workflow run has finished. App Service replaces the complete list of app settings with every change, so simultaneous changes can remove one another.

As an alternative, the **Deployment Center** in the Azure portal can create the identity, the GitHub secrets and a workflow of its own. If you use it, delete `deploy-azure.yml`, so that only one workflow deploys the application.

Microsoft describes both methods in [Deploy to App Service by using GitHub Actions](https://learn.microsoft.com/azure/app-service/deploy-github-actions).

## Custom domain (Azure App Service)

A subdomain, such as `secrets.example.com`, is recommended. App Service issues a free certificate for it and renews the certificate automatically.

1. In the Azure portal, open the web app and select **Settings** > **Custom domains** > **Add custom domain**.
2. For **Domain provider**, select **All other domain services**. For **TLS/SSL certificate**, select **App Service Managed Certificate**, and for **TLS/SSL type**, **SNI SSL**. Enter the domain. Do not select **Validate** yet.
3. At your DNS provider, create the two records that the dialog displays. If the provider has already created a record with the same name, for example for a parking page, delete that record first.

   | Type | Name | Value |
   | --- | --- | --- |
   | CNAME | `secrets` | Default host name of the web app, for example `flicker-prod.azurewebsites.net` |
   | TXT | `asuid.secrets` | Domain verification ID displayed in the dialog |

   The CNAME record must point directly to the web app. If it points to another CNAME record or to a proxy, the free certificate cannot be issued or renewed. The TXT record prevents another Azure customer from claiming the subdomain. If your domain has a CAA record, it must also permit the issuer of the certificate: `0 issue digicert.com`. Keep both records after the domain has been connected.
4. In the Azure portal, select **Validate** and then **Add**. New records can take 30 minutes or longer to become visible. The status **No binding** is displayed until App Service has created the certificate, which takes a few minutes. It is not necessary to select **Add binding**. Select **Refresh** until the status is **Secured**.
5. Confirm that **HTTPS Only** is on, open `https://secrets.example.com`, and create a test secret.

For a root domain, such as `example.com`, use an A record with the name `@` and the IP address of the web app instead of the CNAME record, and give the TXT record the name `asuid`. The dialog displays both values.

Each name requires its own entry and its own certificate. To use `www.example.com` in addition to `example.com`, repeat the steps for this name. The application sends the header `Strict-Transport-Security` with `includeSubDomains`. A browser that has visited `example.com` therefore opens `www.example.com` only if this name has a valid certificate.

If the site has both names, set `PUBLIC_HOSTNAME` to the one that visitors are intended to see, for example `example.com`. The application then redirects pages that are opened under `www.example.com` to `example.com`. Links to secrets remain valid, because the browser adds the key after `#` to the new address. The API answers under both names, because its clients do not follow redirects. Do not set up a redirect in the opposite direction, for example at a proxy. Otherwise, the page cannot be opened.

Further information is available from Microsoft: [custom domains](https://learn.microsoft.com/azure/app-service/app-service-web-tutorial-custom-domain) and [certificates](https://learn.microsoft.com/azure/app-service/configure-ssl-certificate).

If you place another proxy, such as Cloudflare, in front of App Service, set `TRUST_PROXY_HOPS` to 2 and use a certificate that does not depend on the direct CNAME record.

## Deployment with Docker

```bash
docker build --tag flicker .
docker run --detach --name flicker --restart unless-stopped --publish 8080:8080 flicker
```

The container listens on port 8080 and runs as an unprivileged user with the user ID 1000. It can be used on any platform that runs container images, provided that exactly one instance is running.

The site must be served over HTTPS, because browsers provide the Web Crypto API only in a secure context. The address `localhost` is exempt from this rule. Set `TRUST_PROXY_HOPS` to the number of proxies in front of the container and `PUBLIC_HOSTNAME` to the host name of the site.

The keys file, the usage file and the maintenance file require a folder of the host that is mounted at `/data`. The complete commands are given in [the administrator's guide, section 5.3](docs/key-management.md#53-docker).

## Configuration

Flicker is configured with environment variables. In App Service, these are entered under **Settings** > **Environment variables** and are called app settings. Changing an app setting restarts the application and deletes all unread secrets.

The application checks every setting when it starts. If a value is invalid, the application stops, and the log names the setting after the words `Invalid configuration:`.

### Operator details and policy pages

| Variable | Default | Permitted values | Purpose |
| --- | --- | --- | --- |
| `OPERATOR_NAME` | Highlighted placeholder | Text | Name of the person or organisation that runs the site |
| `CONTACT_EMAIL` | Highlighted placeholder | Email address | Contact for questions about privacy and legal matters, and for requests for API keys |
| `JURISDICTION` | Highlighted placeholder | Text | Governing law stated in the Terms of Use, for example `England and Wales` |
| `POLICY_EFFECTIVE_DATE` | Highlighted placeholder | Text | Date displayed at the beginning of each policy, for example `10 January 2027` |
| `HOSTING_PROVIDER` | Microsoft Azure | Text | Hosting provider named in the policies, with the region if relevant, for example `Microsoft Azure (Australia East)` |
| `LOG_RETENTION` | 30 days | Text | Period for which you undertake to keep platform access logs, if you enable them |
| `SUPPORT_URL` | Not set | HTTPS address, for example `https://buymeacoffee.com/your-name` | Address of the donation page to which the [donation button](#donation-button) leads. Without an address, or with the value `none`, the button is not displayed. The page loads nothing from this address |

### Donation button

The page can display a "Buy me a coffee" button next to the theme button. The button is off by default and is displayed when `SUPPORT_URL` contains the address of a donation page. In the following examples, replace `your-name` with the name of your own page.

On your own computer, enter the following commands in PowerShell:

```powershell
$env:SUPPORT_URL = "https://buymeacoffee.com/your-name"
npm start
```

On Linux and macOS, enter the setting and the command in one line:

```bash
SUPPORT_URL=https://buymeacoffee.com/your-name npm start
```

In Docker, add the option `--env SUPPORT_URL=https://buymeacoffee.com/your-name` to the `docker run` command. For App Service, the commands are given in [section 2 of the deployment checklist](DEPLOYMENT-CHECKLIST.md#2-app-settings).

If the application is deployed by the GitHub workflow, the address can be entered in GitHub instead:

1. In your repository on GitHub, select **Settings** > **Secrets and variables** > **Actions**, and then the **Variables** tab.
2. Select **New repository variable**. Enter the name `SUPPORT_URL` and, as the value, the address of your page, for example `https://buymeacoffee.com/your-name`. Select **Add variable**.
3. Select **Actions** > **Test and deploy** > **Run workflow**, choose the branch `main`, and select **Run workflow**. The deployment applies the address to App Service and checks the button on the live site. If the address has changed, the application restarts twice, and the site can be unavailable for one to two minutes.

If this variable does not exist, the workflow does not change the app setting.

To switch the button off again, remove the setting and restart the application. In PowerShell, the command `Remove-Item Env:SUPPORT_URL` removes the setting. If the address was entered in GitHub, change the value of the variable to `none` and run the workflow again.

### Secrets and limits

| Variable | Default | Permitted values | Purpose |
| --- | --- | --- | --- |
| `MAX_SECRET_TTL_HOURS` | 24 | 1 to 168 | Longest lifetime, in hours, that a sender can choose. The page offers the standard lifetimes up to this value, including 3 days and 7 days if permitted. A value that is not a standard lifetime, for example 48, is offered as the longest choice |
| `MAX_ITEMS` | 10000 | 1 to 1000000 | Maximum number of secrets held at one time |
| `MAX_TOTAL_MB` | 100 | 1 to 16384 | Maximum memory for encrypted text, in megabytes |
| `RATE_LIMIT_PER_MIN` | 30 | 1 to 100000 | Requests per minute from each website client. Requests for challenges and requests to create, check and reveal secrets are counted together |
| `DAILY_TRAFFIC_LIMIT_GB` | No limit | 0 to 100000; decimals are permitted | Optional [daily traffic limit](#daily-traffic-limit) in gigabytes. The value 0 means that there is no limit |

### Daily traffic limit

Some hosting providers charge for the data that a site sends. For this case, `DAILY_TRAFFIC_LIMIT_GB` sets the amount of data that the application can send in a day. The value `30`, for example, permits 30 GB. There is no limit by default.

When the limit has been reached, the site pauses until 00:00 UTC. Every page displays a short notice, and the API returns status 503 with the header `Retry-After`. Unread secrets are kept and expire at the chosen time, and the health check continues to succeed. The amount of data is counted in memory, as one number for the whole site, and a restart returns it to zero.

### Network

| Variable | Default | Permitted values | Purpose |
| --- | --- | --- | --- |
| `PORT` | 8080 | 0 to 65535 | Port on which the server listens. App Service sets this variable |
| `TRUST_PROXY_HOPS` | 1 | 0 to 5 | Number of proxies in front of the application: 1 for App Service, 2 for Cloudflare in front of App Service. Use 0 only if clients connect directly; otherwise they could present false addresses |
| `HTTPS_REDIRECT` | On | 1/0, true/false, on/off, yes/no | Enforcement of HTTPS by the application. Switch it off only if another component guarantees HTTPS |
| `PUBLIC_HOSTNAME` | Not set | Host name, for example `secrets.example.com` | Main host name of the site. Requests over HTTP are redirected to HTTPS under this name, and so are pages that are requested under the same name with `www.` added or removed. Without this setting, the redirect to HTTPS uses the host name of the request, and no other redirect takes place. Recommended for sites with two names and for hosts other than App Service, which refuses unknown host names itself. Required for [link previews](#link-previews) and for the listing by [search engines](#search-engines) |
| `SEARCH_INDEXING` | Off | 1/0, true/false, on/off, yes/no | Permission for [search engines](#search-engines) to list the home page. It requires `PUBLIC_HOSTNAME` |

#### Link previews

When somebody shares the address of a site, many applications display a preview of it. If `PUBLIC_HOSTNAME` is set, the home page contains a title, a description and a picture for this purpose. Links to secrets have no such preview.

To use your own picture, replace the file `public/preview.png` with a PNG file of 1200 x 630 pixels. LinkedIn stores previews. To refresh the preview there, enter the address of the site in the [Post Inspector](https://www.linkedin.com/help/linkedin/answer/a6233775).

#### Search engines

By default, every page asks search engines not to list it, which suits an installation for internal use. For a public site, the listing of the home page can be permitted. The page then contains a descriptive title and a description, which search engines can display in the result. All other pages remain excluded, including the pages of secrets and the home page under any other host name.

1. Set `PUBLIC_HOSTNAME` to the main host name of the site, for example `secrets.example.com`, and set `SEARCH_INDEXING` to `1`. In Docker, add the options `--env PUBLIC_HOSTNAME=secrets.example.com --env SEARCH_INDEXING=1` to the `docker run` command. For App Service, the commands are given in [section 8 of the deployment checklist](DEPLOYMENT-CHECKLIST.md#8-custom-domain-and-certificate).
2. Display the headers of the home page. On Linux and macOS, use `curl` instead of `curl.exe`.

   ```powershell
   curl.exe --head https://secrets.example.com/
   ```

   The header `X-Robots-Tag` must have the value `all`. If its value is `noindex, nofollow`, either `SEARCH_INDEXING` is not set, or the application receives a host name that differs from `PUBLIC_HOSTNAME`. A reverse proxy must pass on the host name of the request. In nginx, this requires the directive `proxy_set_header Host $http_host;`.
3. Ask the search engine to read the page. Google describes the procedure under [Ask Google to recrawl your URLs](https://developers.google.com/search/docs/crawling-indexing/ask-google-to-recrawl).

The setting permits the listing but does not guarantee it. According to Google, it can take from a few days to a few weeks until a page is read. To end the listing, remove `SEARCH_INDEXING` and restart the application. Google removes the entry after it has read the page again.

### API and planned maintenance

| Variable | Default | Permitted values | Purpose |
| --- | --- | --- | --- |
| `KEYS_FILE` | Not set | Absolute path, for example `/home/data/flicker-keys.json` | Keys file written by `admin/flicker-keys.js`. The server applies a new version without a restart. An invalid file is ignored, and the previous API keys remain valid |
| `API_KEYS` | Not set | Entries printed by `admin/flicker-keys.js`, separated by commas | API keys supplied as a setting instead of a file. It cannot be combined with `KEYS_FILE`. In App Service, every change restarts the application |
| `API_RATE_LIMIT_PER_MIN` | 60 | 1 to 100000 | Requests per minute for API keys without a plan |
| `USAGE_FILE` | Not set | Absolute path, for example `/home/data/flicker-usage.json` | File in which the server records the number of links created with each API key in each month. Without it, the counts return to zero at every restart. The file contains only key IDs and counts |
| `MAINTENANCE_FILE` | Not set | Absolute path, for example `/home/data/flicker-maintenance.json` | Maintenance file written by `admin/flicker-keys.js`. The server applies a new version without a restart |
| `CONTROL_FILE_CHECK_SECONDS` | 15 | 1 to 300 | Interval, in seconds, at which the server checks the keys file and the maintenance file |
| `API_ACCESS_PAGE` | Off | 1/0, true/false, on/off, yes/no | Page at `/api-access` and the corresponding link in the footer. It requires a valid `CONTACT_EMAIL` |

### Bot check

| Variable | Default | Permitted values | Purpose |
| --- | --- | --- | --- |
| `ALTCHA_HMAC_SECRET` | Random at each start | At least 32 characters | Secret with which the server signs challenges. A fixed value keeps challenges valid after a restart. Do not store it in the repository |
| `ALTCHA_TTL_SECONDS` | 600 | 30 to 3600 | Lifetime of a challenge, in seconds. The policy pages state this value |
| `ALTCHA_COST` | 1000 | 1 to 1000000 | Number of PBKDF2 iterations in each attempt |
| `ALTCHA_COUNTER_MIN`, `ALTCHA_COUNTER_MAX` | 1000 and 3000 | 1 to 100000000 | Range within which the number of attempts is chosen. The default values require about 1 to 2 seconds of work in a typical browser |

## Policy pages

The pages `/privacy`, `/data-collection` and `/terms` describe how the application processes data. Links in the footer open them in a new window. The operator details are taken from the settings, and required details that have not been configured are displayed as highlighted placeholders.

The texts are templates and do not constitute legal advice. Have them reviewed for your jurisdiction before you open the site to the public, and revise them if you change the data that the application collects.

## Planned maintenance

Most changes to App Service settings, as well as deployments, restart the application. A restart deletes every unread secret. A planned interruption can be announced with a maintenance file, which the administrator writes with `admin/flicker-keys.js` and uploads to the server. The server applies the file without a restart. The file states the start of the maintenance and the time at which the service is expected to return.

- Before the maintenance, the page displays a notice. Only lifetimes that end before the start are offered, so no new link is lost through the restart.
- During the maintenance, the home page states when the maintenance began and when the service is expected to return. No new links can be created. Existing links can be opened until the application stops, and the health check continues to succeed.
- At the expected end, the site returns to normal operation. The administrator can extend the maintenance or end it early.

The maintenance page is served by the application. While the application is stopped, visitors see the error page of the hosting platform. The commands are described in [the administrator's guide, section 12](docs/key-management.md#12-planned-maintenance).

## Health check and load test

The address `/healthz` returns status 200 and `{"ok":true}` when the application can issue a bot-check challenge, and status 503 otherwise. The result is reused for 10 seconds. The address is intended for the health check of App Service. If the application was deployed by the GitHub workflow, the response also contains the build ID of the package, for example `{"ok":true,"build":"3f9c2a7be1d04586"}`. The build ID is a random value and does not reveal the version.

The script `scripts/smoketest.js` performs the checks with which the workflow verifies a deployment. The following command repeats them for up to 60 seconds, until all of them succeed:

```bash
node scripts/smoketest.js --url https://secrets.example.com --wait 60
```

```text
Smoke test passed for https://secrets.example.com after 0 s
```

If the checks do not succeed, the output states the reason, and the exit code is 1. The other options are described at the beginning of the file.

The script `scripts/loadtest.js` creates secrets of the largest size in the same way as a browser, including the proof of work, and reports the status codes and response times. Its options are described at the beginning of the file, and the procedure for Azure in [section 10 of the checklist](DEPLOYMENT-CHECKLIST.md#10-load-and-memory-test).

On a local computer, the application used 55 MB of memory when idle, about 200 MB when it held the maximum of 100 MB of encrypted text, and 235 MB at the peak of a test with 100 simultaneous uploads of the largest size. On App Service with the pricing tier B1, it used about 105 MB when idle and about 220 MB when full. The highest value recorded there was 231 MB.

## Limitations

- Flicker runs on a single instance, because secrets are held in the memory of one process. If a second instance were started, a link could reach an instance that does not hold the secret.
- A restart or a deployment deletes all unread secrets.
- Anyone who obtains the complete link before the intended recipient can read the secret. Send the link and related details, such as the user name, through different channels.

Operation on several instances, or the preservation of secrets across a restart, would require shared storage such as Redis in place of the in-memory store in `server.js`. The encryption in the browser would not change.

## Security testing

The command `npm test` runs 114 automated tests. GitHub runs them on Linux and on Windows, and `main` accepts only pull requests for which they succeed on Linux.

### Running the tests

```bash
npm ci
npm ci --prefix clients
npm test
```

The second command installs the packages of the command-line tool and the MCP server, which some of the tests require.

### Subjects covered by the tests

| Area | Subjects covered |
| --- | --- |
| One-time delivery | A single successful read; 20 simultaneous reads; GET requests; expiry; guessed and malformed IDs; uniqueness of IDs |
| Input and injection | Malformed and hostile input; error messages that never repeat user input; prototype pollution |
| Web security | Cross-site requests; path traversal; unsupported methods; HEAD requests; security headers on every response |
| HTTPS enforcement and host names | Target of the redirect; refusal of write requests; health probe; forged scheme; malformed `Host` header; `PUBLIC_HOSTNAME`; redirect between the names with and without `www.` |
| Abuse limits | Oversized requests with and without a declared length; rate limit; falsified client address; grouping of IPv6 addresses; memory limit |
| Daily traffic limit | Exact count of the data sent; pause of the whole site; availability of the health check; preservation of secrets; end of the pause at 00:00 UTC; operation without a limit |
| Size limit | Agreement between the limits of the browser and the server; acceptance at the exact limit; absence of a character limit in the text box |
| Pages and layout | Product name; content of the policy pages; escaping of operator settings; links that open a new window; optional donation button; theme button; link previews; exclusion from search engines and listing of the home page |
| Bot check | Requirement for a solved challenge; single use; wrong, altered, foreign and expired answers; rate limit of the challenge endpoint; widget served from the site |
| Configuration and health | Invalid settings; messages that never repeat `API_KEYS`; valid settings; health endpoint |
| Checks of a deployment and load test | Build ID; replacement of the previous version; site that does not answer; donation button; planned maintenance; cookies, missing security header and errors; output of the load test |
| Lifetimes | Lifetimes on offer; acceptance of each; statement in the policy pages; maximum set by the operator |
| API | Creation and reveal; refused keys; validation; limits; rate limit of each key; lockout; HTTPS and unknown paths; behaviour without keys |
| Plans and usage | Monthly quota; keys with and without a plan; invalid plan limits; persistence of counts across a restart |
| Keys file, maintenance and API access page | Changes without a restart; invalid files; settings; behaviour before and during maintenance; automatic end; access page; commands of the key tool |
| Key tool | Vault encryption and permissions; creation, update and revocation of keys; displayed command for the keys file; plans; hidden passphrase entry; CSV output; usage import and report; backup, verification and change of passphrase |
| Command-line tool and MCP server | Settings; local encryption; refused requests; redirects; hostile server messages; standard input; usage command; single MCP tool |

### Checks on GitHub

| Check | Purpose | Schedule |
| --- | --- | --- |
| Tests | The automated tests, on Linux and on Windows | Every pull request and every change to `main` |
| `npm audit` | Packages with known vulnerabilities of high or critical severity | With the tests on Linux |
| [CodeQL](https://docs.github.com/en/code-security/concepts/code-scanning/codeql/codeql-code-scanning) | Unsafe code in the JavaScript files and the workflows, including data that passes between files | Every pull request, every change to `main`, and weekly |
| [Semgrep](https://github.com/semgrep/semgrep), open source edition | Unsafe patterns in the JavaScript files, web pages, Dockerfiles and workflows | Every pull request and every Monday |
| Secret scanning | Keys and tokens in the formats that GitHub recognises. A push that contains one is refused | Every push |
| Dependabot | New versions of packages, actions and container images | Weekly; monthly for the Semgrep image |

Only the tests on Linux are a condition for merging a pull request. The results of the other checks are displayed on the pull request. Semgrep downloads its current rules for every scan, and a new rule can raise a false alarm on code that has not changed.

### Running the Semgrep scan

The scan requires [Docker](https://docs.docker.com/get-started/get-docker/). Run the following commands in the folder of the repository. They have the same form in PowerShell and in the terminals of macOS and Linux, and GitHub runs the same scan.

```bash
docker build --tag flicker-semgrep .github/semgrep
docker run --rm --volume "${PWD}:/src:ro" flicker-semgrep
```

The first command downloads about 430 MB when it is run for the first time. If no problem is found, the output ends with a line of the following form. The number of rules changes when Semgrep publishes new ones.

```text
Ran 270 rules on 36 files: 0 findings.
```

After this line, Semgrep suggests the command `semgrep login`, which is not needed. The code remains on your computer: Semgrep downloads its rules from semgrep.dev and sends no usage data. It examines all files that are tracked by Git, except those in the folder `test/`, which it excludes by default.

### Dealing with a Semgrep finding

1. On the pull request, open the failed **Semgrep** check and read the log. A finding states the file, the line, the rule and the reason. A message such as `Syntax error at line public/app.js:12` means that Semgrep could not read the file completely.
2. If the finding is justified, correct the code and run the scan again.
3. If it is a false alarm, add a comment directly above the line that gives the reason and the full name of the rule. The following example is from `server.js`:

   ```js
   // Plain HTTP on purpose: Azure App Service (or the proxy in front) handles HTTPS, and
   // enforceHttps() redirects or refuses requests that reached it over plain HTTP.
   // nosemgrep: problem-based-packs.insecure-transport.js-node.using-http-server.using-http-server
   const server = http.createServer((req, res) => {
   ```

GitHub disables the weekly scan if the repository has had no activity for 60 days. To enable it again, select **Actions** > **Semgrep** > **Enable workflow**.

## Contents of the repository

| Path | Contents | Deployed |
| --- | --- | --- |
| `server.js`, `public/` | The web application: server, web page, policy pages, maintenance page, API access page and picture for link previews | Yes |
| `docs/` | API reference, administrator's guide, OpenAPI specification and pictures | No |
| `admin/` | Offline tool for API keys, plans, usage and planned maintenance | No |
| `clients/` | Command-line tool and MCP server, which run on users' computers | No |
| `scripts/loadtest.js` | Load and memory test | No |
| `scripts/smoketest.js` | Checks of a site after a deployment | No |
| `test/` | Automated tests | No |
| `.github/` | Workflows, Semgrep configuration, Dependabot configuration and pull request template | No |
| `Dockerfile` | Container image for hosts other than App Service | No |
| [DEPLOYMENT-CHECKLIST.md](DEPLOYMENT-CHECKLIST.md) | Steps for the first deployment to Azure | No |
| [SECURITY.md](SECURITY.md) | Reporting of vulnerabilities, and notes for reviewers | No |

## Reporting security issues

Please report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md), and not in a public issue.

## Licence

Flicker is published under the MIT licence. See [LICENSE](LICENSE).
