# Deployment checklist

Everything that needs a person, an Azure account or the live app. Work top to bottom on the first deployment; sections 5 to 8 are worth repeating after significant changes. Tick items as you go.

## 1. Create the Azure resources

- [ ] App Service plan: **Linux, Basic B1** or above (B1 is 1 core, 1.75 GB RAM per [Microsoft Q&A](https://learn.microsoft.com/answers/a/12329920)). Free F1 idles and restarts, which deletes unread secrets.
- [ ] Web app runtime: **Node 26** (long-term support). Confirm the exact name with `az webapp list-runtimes --os linux | grep NODE`.
- [ ] **Exactly 1 instance.** Secrets live in one process's memory; a second instance would not see them.
- [ ] Settings > Configuration: **Always On: On**, **HTTPS Only: On**, minimum TLS **1.2**.

## 2. App settings (App Service > Settings > Environment variables)

Invalid values now stop the app at startup with a message in the log stream, so a typo shows up immediately rather than as odd behaviour.

- [ ] `OPERATOR_NAME`, `CONTACT_EMAIL`, `JURISDICTION`, `POLICY_EFFECTIVE_DATE`: your details for the policy pages.
- [ ] `ALTCHA_HMAC_SECRET`: a long random value, e.g. the output of `openssl rand -hex 32`. Optional on one instance; keeps bot checks valid across restarts. Never commit it.
- [ ] `PUBLIC_HOSTNAME`: your public address, e.g. `secrets.example.com` (once the custom domain is set up). Pins where HTTP is redirected.
- [ ] `SUPPORT_URL`: your "Buy me a coffee" page (default `https://buymeacoffee.com/ramuv`), or `none` to hide the footer link.
- [ ] `MAX_SECRET_TTL_HOURS`: longest link lifetime senders can pick (default 24 hours; up to 168 = 7 days).
- [ ] Leave the other settings at their defaults unless you have a reason (see the README configuration table).

## 2a. API keys (optional; skip to leave the API off)

On **your own computer**, from the repository folder. Full guide: [docs/key-management.md](docs/key-management.md).

- [ ] `node admin/flicker-keys.js init` once. Choose a strong passphrase and store it in your password manager. The vault is created at `~/.flicker/keys.vault` (or set `FLICKER_VAULT` to a file or folder); never inside a repository.
- [ ] Make the first backup to a separate drive: `node admin/flicker-keys.js backup --to <folder>`, and plan an offsite copy.
- [ ] If you sell access: define plans (`plan set NAME --rate N --quota N`) and set `USAGE_FILE=/home/data/flicker-usage.json` in the app settings, so monthly counts and quotas survive restarts. Update the Terms of Use with your prices, plan terms and refund policy (operator text; get it reviewed).
- [ ] `node admin/flicker-keys.js create --label "<customer>" [--ref <order>] [--plan NAME] [--expires YYYY-MM-DD]` for each customer. Hand the printed `fk_...` key over through a secure channel (it is shown only once).
- [ ] Set `KEYS_FILE=/home/data/flicker-keys.json` in the app settings (once; this restarts the app). Then `node admin/flicker-keys.js export --file flicker-keys.json` and upload it with the `az webapp deploy ... --restart false` command the tool prints (or the SSH method in docs/key-management.md). To change or revoke later: `update <id> ...` or `revoke <id>`, export and upload again; no restart, unread secrets are kept. (Alternative: paste the printed `API_KEYS` value into the app settings; every change then restarts the app.)
- [ ] Check the log stream shows `KEYS_FILE: loaded N key(s)` within about 15 seconds of an upload. If it says `ignored`, the previous keys are still in force; export and upload again.
- [ ] Optional API access page: mark the plans to advertise with `plan set NAME ... --public yes`, export and upload the keys file, set `API_ACCESS_PAGE=1` (needs `CONTACT_EMAIL`), then open `/api-access` and check the plans and that "Prepare email" opens your email app addressed to `CONTACT_EMAIL`. Leave it off if you do not offer keys.
- [ ] Planned maintenance: set `MAINTENANCE_FILE=/home/data/flicker-maintenance.json` once (restart). Before planned work, `node admin/flicker-keys.js maintenance schedule --from ... --until ...` and upload the file (steps: docs/key-management.md, "Planned maintenance"). Check the banner appears on the home page.
- [ ] Check: `printf test | FLICKER_URL=https://<your-domain> FLICKER_API_KEY=fk_... node clients/cli/flicker.js create --expires 5m` prints a link that opens once in a browser.
- [ ] Check: `node clients/cli/flicker.js usage` with the same settings shows the key's plan limits; after a few minutes `https://<app>.scm.azurewebsites.net/api/vfs/data/flicker-usage.json` downloads a file with that key id and its count.

## 3. Connect GitHub to Azure

On a public repository anyone can see the workflow file and its run logs. No Azure password is stored, and pull requests from forks get no secrets, so that is not a risk in itself. The settings in 3a are what protect production. Do them first: the last step of 3b turns deployments on.

### 3a. Lock down production

In GitHub, on the repository's **Settings** tab:

- [ ] **Environments** > `production` (not listed: **New environment**, name `production`, **Configure environment**) > **Deployment branches and tags**: choose **Selected branches and tags**, then **Add deployment branch or tag rule** > Ref type **Branch**, name `main` > **Add rule**. Expected: "1 branch and 0 tags allowed". Only `main` can then deploy.
- [ ] Same page: tick **Required reviewers**, add yourself, leave **Prevent self-review** unticked (ticked, you could not approve your own merges), then **Save protection rules**. Every merge to `main` starts a deploy, documentation-only merges included, and a deploy restarts the app and deletes unread secrets. With a reviewer the deploy waits for you: Actions > the run > **Review deployments** > `production` > **Approve and deploy**. After 30 days without approval it fails.
- [ ] **Actions** > **General** > **Approval for running fork pull request workflows from contributors**: choose **Require approval for all external contributors**, then **Save**. The other two options stop asking once a person has had one pull request merged.
- [ ] **Collaborators**: only people you trust with production are listed. Anyone with write access can change the workflow.

### 3b. Connect

- [ ] Create a user-assigned managed identity (or app registration) with a federated credential for `ramuvr/flicker`, entity type **Environment**, name `production`.
- [ ] Grant it the **Website Contributor** role on the web app only, not on the resource group or subscription.
- [ ] GitHub > Settings > Secrets and variables > Actions: secrets `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`; variable `AZURE_WEBAPP_NAME`. From now on every merge to `main` starts a deploy.

## 4. First deployment

- [ ] Merge a pull request to `main` (or re-run the latest "Test and deploy" workflow), then approve the deploy if you set a required reviewer (3a).
- [ ] The run must be green, including **Smoke test the deployed app**. It checks `/healthz`, the home page, the privacy page, the Content-Security-Policy header and a signed bot-check challenge on the deployed URL, retrying for up to 2 minutes while the app starts.
- [ ] If the smoke test fails: App Service > Log stream. An "Invalid configuration" line names the setting to fix.

## 5. Health check

- [ ] App Service > Monitoring > **Health check** > Enable, path `/healthz`. It returns 200 only when the app can issue a bot-check challenge.
- Note: enabling or changing it restarts the app (unread secrets are lost). On a single instance it monitors and alerts but cannot route around a failure; after an hour unhealthy the instance is replaced ([Microsoft Learn](https://learn.microsoft.com/azure/app-service/monitor-instances-health-check)).
- [ ] Optional: from the Health check page select **Metrics** and create an alert rule so you are emailed if it fails.

## 6. Custom domain and certificate

- [ ] Follow "Custom domain (Azure App Service)" in the README (CNAME + `asuid` TXT record, free managed certificate).
- [ ] The domain shows **Secured** in Custom domains.

## 7. Check the live site by hand

| Check | Expected |
| --- | --- |
| Create a secret, open the link in another browser, Reveal | Text shown; reopening the link says unavailable |
| Paste the link into Teams/Slack/Outlook, then open it | Still works once (previews do not burn it) |
| Visit `http://<your-domain>/` | Redirected to `https://` |
| Theme button in the top bar | Switches between light and dark; after a reload the page follows the device setting again |
| Footer links | Each policy opens in a new tab with your details, no "not configured" placeholders |
| `curl -sI https://<your-domain>/` | `content-security-policy`, `strict-transport-security`, `x-frame-options: DENY`, no `set-cookie` |
| Wait 10+ minutes on the create page, then create | Works without a "bot check failed" error |
| Expiry dropdown | 5 minutes to your maximum, 24 hours preselected; a 5-minute link says it expires 5 minutes from now |
| Paste over 192 KB of text | Clear "too long" message; nothing is cut off silently |

## 8. Load and memory test on your plan

Locally (2026-10-10, not on Azure): idle 55 MB; 100 MB cap full about 200 MB; peak 235 MB during 100 simultaneous full-size uploads; memory released after secrets were read; exactly 400 full-size secrets accepted before the cap returned 503.

To repeat it on B1:

- [ ] Temporarily set `RATE_LIMIT_PER_MIN` to `100000` (from one machine, all requests share one rate limit).
- [ ] Run from your computer (Node 22+), in the repository folder after `npm ci`:
  `node scripts/loadtest.js --url https://<your-domain> --secrets 420 --concurrency 10 --read`
  Each secret needs a solved bot check (about 1 to 2 s of CPU per secret on your computer), so this takes several minutes.
- [ ] Expected: about 400 `201` then `503` (cap reached), all reads `200`, no `error` entries.
- [ ] Watch App Service > Monitoring > Metrics > **Memory working set** during the run. Expect a peak well under the plan's memory; investigate if it approaches it.
- [ ] **Set `RATE_LIMIT_PER_MIN` back** (delete the setting to return to 30). Changing settings restarts the app.

## 9. Restart and rollback

- [ ] Restart the app once: links created before the restart now say unavailable. This is expected (memory-only storage).
- [ ] Rollback plan on B1 (no deployment slots, which need Standard or above): revert the pull request on GitHub, or re-run the last good "Test and deploy" workflow run.
