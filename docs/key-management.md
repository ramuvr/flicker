# API key management (administrator guide)

End-to-end steps for the person who issues and manages Flicker API keys: first setup, issuing, changing and revoking keys while the server runs, planned maintenance, starting again after a restart or from nothing, and backing up and restoring. Each procedure is complete; run the commands in the order shown.

Everything here runs on the administrator's own computer with `admin/flicker-keys.js`. The tool makes no network connections, and the vault never goes to the web server. API reference for callers: [api.md](api.md). Command-line tool and MCP server for customers: [../clients/README.md](../clients/README.md).

## Contents

1. [How it fits together](#1-how-it-fits-together)
2. [Sample values used in this guide](#2-sample-values-used-in-this-guide)
3. [One-time setup of the administrator computer](#3-one-time-setup-of-the-administrator-computer)
4. [Create the vault, plans and first key](#4-create-the-vault-plans-and-first-key)
5. [Load the keys into the server](#5-load-the-keys-into-the-server): local test, Azure, Docker
6. [Check the key works](#6-check-the-key-works)
7. [Day-to-day while the server runs](#7-day-to-day-while-the-server-runs): add, change, renew, revoke, emergency revoke
8. [Restarts and starting from scratch](#8-restarts-and-starting-from-scratch)
9. [Backups](#9-backups)
10. [Restore](#10-restore)
11. [Monthly usage and billing](#11-monthly-usage-and-billing)
12. [Planned maintenance](#12-planned-maintenance)
13. [Troubleshooting](#13-troubleshooting)
14. [Command reference](#14-command-reference)

## 1. How it fits together

| Item | Where it lives | Contains | Secret? | Who makes it |
| --- | --- | --- | --- | --- |
| Vault `keys.vault` | **Administrator computer only**, plus your backups | Every key's id, fingerprint, customer label, reference, plan, dates; plans; imported usage. Encrypted with your passphrase | Yes (encrypted) | `flicker-keys.js` |
| Vault passphrase | Your password manager | Opens the vault | **Yes** | You |
| The API key `fk_<id>_<secret>` | Only with the customer | Lets them call the API | **Yes** | Shown once by `create`, stored nowhere |
| Keys file `flicker-keys.json` | On the server (`/home/data/` on Azure, a mounted folder in Docker) | Fingerprints, expiry and limits of active keys; public plans | No (cannot be used to call the API) | `flicker-keys.js export --file` |
| Usage file `flicker-usage.json` | On the server, next to the keys file | Links created per key id per month | No | The server |

Rules that follow from this:

- **The vault is the only record of your customers.** It never goes to the server. Keeping it safe is your job, on your computer and your backup drives (section 9). Azure Backup is not needed for keys.
- **The keys file can always be rebuilt** from the vault with one command, so it needs no backup of its own.
- **The server reads the keys file by itself** every 15 seconds (`CONTROL_FILE_CHECK_SECONDS`). Changing keys never needs a restart, so customers' unread links are never lost because of key changes.
- **After every change in the vault, run `export --file` and put the file on the server.** A change in the vault alone does nothing.

### Keys file or `API_KEYS`?

| | Keys file (`KEYS_FILE`, recommended) | `API_KEYS` app setting |
| --- | --- | --- |
| Applying a change | Copy or upload the file; the server picks it up within `CONTROL_FILE_CHECK_SECONDS` (default 15 s) | Change the setting; App Service restarts the app |
| Unread secrets | Kept | **Deleted** by the restart |
| Monthly counts without `USAGE_FILE` | Kept | Reset by the restart |
| Plans on the API access page | Yes (plans marked public) | No |

This guide uses the keys file. `API_KEYS` (the printed value from `create`, `update`, `revoke` and `export`) still works for simple setups; the server refuses to start with both set.

```mermaid
flowchart LR
    subgraph admin["Administrator computer"]
        vault[("keys.vault<br/>encrypted")]
        tool["flicker-keys.js"]
        kf["flicker-keys.json"]
        tool <--> vault
        tool -- "export --file" --> kf
    end
    backups[("Backup drives<br/>E: and offsite")]
    vault -- "backup --to" --> backups
    subgraph server["Server (local, Azure or Docker)"]
        skf["keys file"]
        app["server.js<br/>re-reads every 15 s"]
        uf["usage file"]
        skf --> app
        app <--> uf
    end
    kf -- "copy or upload" --> skf
    uf -- "download monthly" --> tool
    tool -- "fk_ key, once" --> cust(["Customer"])
```

## 2. Sample values used in this guide

Replace these with your own. Everything else in the commands is typed exactly as shown.

| What | Sample value |
| --- | --- |
| Repository folder on the administrator computer | `S:\root\flicker` |
| Vault folder | `S:\Flicker` (vault file `S:\Flicker\keys.vault`) |
| Keys file written on the administrator computer | `S:\Flicker\flicker-keys.json` |
| Backup drive and offsite drive | `E:\flicker-backups` and `F:\flicker-offsite` |
| Plan | `starter`: 30 requests per minute, 1000 links per month, note `A$9/month` |
| Customer | `Acme Pty Ltd`, invoice `INV-1001`, paid until `2027-12-31` |
| Azure resource group and app | `rg-flicker` and `flicker-prod`; site `https://flicker.network` |
| Server folder on Azure | `/home/data` |
| Docker host folder | `/srv/flicker-data` (Linux) |

Commands for the administrator computer are PowerShell. Every `flicker-keys.js` command except `maintenance` asks for the vault passphrase; nothing is shown while you type it.

## 3. One-time setup of the administrator computer

1. Install **Node.js 22 or later** (26 recommended) from nodejs.org. Check:
   ```powershell
   node --version
   ```
   Expected: `v22.x` or higher.
2. Install **Git** and get the repository (the key tool needs no `npm install`):
   ```powershell
   cd S:\root
   git clone https://github.com/ramuvr/flicker.git
   cd S:\root\flicker
   ```
   Later, to update: `cd S:\root\flicker` then `git pull`.
3. Create the vault folder outside the repository:
   ```powershell
   New-Item -ItemType Directory -Force S:\Flicker
   ```
4. For Azure only: install the **Azure CLI** and sign in:
   ```powershell
   winget install -e --id Microsoft.AzureCLI
   az login
   az account show --query name
   ```
   The last command prints the subscription that holds `flicker-prod`. If it is the wrong one: `az account set --subscription "<subscription name>"`.

Every new PowerShell window used for key work starts with:

```powershell
cd S:\root\flicker
$env:FLICKER_VAULT = "S:\Flicker"
```

`$env:` values last only for that window.

## 4. Create the vault, plans and first key

Run once, in a key-work window (section 3).

1. **Create the vault.** Use a long passphrase (at least 12 characters) generated by your password manager, and save it there first.
   ```powershell
   node admin/flicker-keys.js init
   ```
   Expected: `Created an empty encrypted vault at S:\Flicker\keys.vault.`
2. **First backup straight away** (plug in the backup drive):
   ```powershell
   node admin/flicker-keys.js backup --to E:\flicker-backups
   ```
3. **Create a plan.** `--public yes` shows it on the optional API access page; leave it out to keep it private.
   ```powershell
   node admin/flicker-keys.js plan set starter --rate 30 --quota 1000 --note "A$9/month" --public yes
   node admin/flicker-keys.js plan list
   ```
   `--quota 0` means no monthly limit.
4. **Issue a key for the customer:**
   ```powershell
   node admin/flicker-keys.js create --label "Acme Pty Ltd" --ref INV-1001 --plan starter --expires 2027-12-31
   ```
   Output (sample):
   ```
   New API key for "Acme Pty Ltd" (id 4f2a9c1e7b3d5a60, plan starter, expires 2027-12-31):

     fk_4f2a9c1e7b3d5a60_Qm9yZ2V0LXRoaXMtaXMtYS1zYW1wbGUta2V5LW9ubHk
   ```
   Copy the `fk_...` line now: it is never shown again. Send it to the customer through a secure channel (for example a one-time Flicker link, with the customer's email sent separately). Note the id (`4f2a9c1e7b3d5a60`): you need it to change or revoke the key.
5. **Write the keys file:**
   ```powershell
   node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
   ```
   Expected: `Wrote 1 active key(s) and 1 public plan(s) to S:\Flicker\flicker-keys.json.`
6. **Back up again** (the vault changed):
   ```powershell
   node admin/flicker-keys.js backup --to E:\flicker-backups
   ```

## 5. Load the keys into the server

Pick the environment. Each one is set up once; after that, loading keys is only "copy or upload the keys file" (section 7).

### 5a. Local test server (Windows)

Use a second PowerShell window for the server and keep it open while testing.

```powershell
cd S:\root\flicker
npm ci
Remove-Item Env:API_KEYS -ErrorAction SilentlyContinue
$env:KEYS_FILE  = "S:\Flicker\flicker-keys.json"
$env:USAGE_FILE = "S:\Flicker\flicker-usage.json"
node server.js
```

Expected in the window:

```
KEYS_FILE: loaded 1 key(s) and 1 offered plan(s)
Listening on port 8080
```

The site is `http://localhost:8080`. Closing the window stops the server; unopened links are then gone (they are only in memory).

### 5b. Azure App Service

Done once per app. Changing app settings restarts the app, so do this before you have users, or during planned maintenance.

1. **Upload the keys file** from the administrator computer:
   ```powershell
   az webapp deploy --resource-group rg-flicker --name flicker-prod --type static --clean false --restart false --src-path S:\Flicker\flicker-keys.json --target-path /home/data/flicker-keys.json
   ```
   If the command is refused, use the portal fallback below.
2. **Set the app settings** (one restart):
   ```powershell
   az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings KEYS_FILE=/home/data/flicker-keys.json USAGE_FILE=/home/data/flicker-usage.json MAINTENANCE_FILE=/home/data/flicker-maintenance.json
   ```
   If `API_KEYS` was set before, remove it (the app refuses to start with both):
   ```powershell
   az webapp config appsettings delete --resource-group rg-flicker --name flicker-prod --setting-names API_KEYS
   ```
3. **Check the log.** Portal: App Service `flicker-prod` > Monitoring > App Service logs > Application logging: File System > Save (once); then Monitoring > Log stream. Or from PowerShell:
   ```powershell
   az webapp log config --resource-group rg-flicker --name flicker-prod --docker-container-logging filesystem
   az webapp log tail --resource-group rg-flicker --name flicker-prod
   ```
   Expected: `KEYS_FILE: loaded 1 key(s) and 1 offered plan(s)`. Ctrl+C stops the stream.

`/home` is persistent storage on App Service for code apps, so the files survive restarts and redeploys. (Custom containers on App Service also need the app setting `WEBSITES_ENABLE_APP_SERVICE_STORAGE=true`.)

**Portal fallback for uploading (no Azure CLI):**

1. Open `flicker-keys.json` on your computer in Notepad and copy all of it.
2. Portal: App Service `flicker-prod` > Development Tools > SSH > Go.
3. In the SSH window type the two commands below, paste the file content after the second one, press Enter, then Ctrl+D:
   ```bash
   mkdir -p /home/data
   cat > /home/data/flicker-keys.json
   ```
4. Check: `cat /home/data/flicker-keys.json` shows the content. The server applies it within 15 seconds.

### 5c. Docker (any Linux host)

1. On the host, create the data folder owned by the container's user (uid 1000, the `node` user in the image):
   ```bash
   sudo mkdir -p /srv/flicker-data
   sudo chown 1000:1000 /srv/flicker-data
   ```
2. Copy the keys file from the administrator computer to the host (example with `scp`, from PowerShell):
   ```powershell
   scp S:\Flicker\flicker-keys.json admin@docker-host:/srv/flicker-data/flicker-keys.json
   ```
3. Build and start the container with the folder mounted at `/data`:
   ```bash
   docker build -t flicker .
   docker run -d --name flicker --restart unless-stopped -p 8080:8080 \
     -v /srv/flicker-data:/data \
     -e KEYS_FILE=/data/flicker-keys.json \
     -e USAGE_FILE=/data/flicker-usage.json \
     -e MAINTENANCE_FILE=/data/flicker-maintenance.json \
     flicker
   ```
4. Check the log:
   ```bash
   docker logs flicker
   ```
   Expected: `KEYS_FILE: loaded 1 key(s) and 1 offered plan(s)`.

Serve it to users over HTTPS through a reverse proxy; the browser's encryption only works on HTTPS (or `localhost`).

## 6. Check the key works

From any computer, with the customer's key (sample values). In Postman: environment variables `FLICKER_URL` and `FLICKER_API_KEY`, Authorization: Bearer Token `{{FLICKER_API_KEY}}`.

| Request | Expected |
| --- | --- |
| `GET {{FLICKER_URL}}/api/v1/limits` | `200` with `ttls`, `maxPlaintextBytes` |
| `GET {{FLICKER_URL}}/api/v1/usage` | `200` with `"monthlyQuota": 1000, "ratePerMinute": 30` |
| Same request with Authorization: No Auth | `401` |

Or with the command-line tool, from `S:\root\flicker` (run `npm ci --prefix clients` once):

```powershell
$env:FLICKER_URL = "https://flicker.network"          # local test: http://localhost:8080
$env:FLICKER_API_KEY = "fk_4f2a9c1e7b3d5a60_..."       # the customer's key
node clients/cli/flicker.js usage
"test secret" | node clients/cli/flicker.js create --expires 5m
```

The last command prints a link; open it once in a browser to see `test secret`. To test with Postman's raw body instead, follow ["Trying the API in Postman"](api.md#trying-the-api-in-postman-or-any-http-tool).

## 7. Day-to-day while the server runs

Every task is the same three steps: **change the vault, export the keys file, put the file on the server**. No restart. Start in a key-work window (section 3).

How to "put the file on the server" (used by every task below):

| Environment | Command |
| --- | --- |
| Local test | Nothing: `export --file` already wrote `S:\Flicker\flicker-keys.json`, which the server reads |
| Azure | `az webapp deploy --resource-group rg-flicker --name flicker-prod --type static --clean false --restart false --src-path S:\Flicker\flicker-keys.json --target-path /home/data/flicker-keys.json` (or the SSH fallback, 5b) |
| Docker | `scp S:\Flicker\flicker-keys.json admin@docker-host:/srv/flicker-data/flicker-keys.json` |

Then check the log (5a window, Azure Log stream, or `docker logs --tail 5 flicker`) for `KEYS_FILE: loaded N key(s)` within about 15 seconds.

### Add a customer

```powershell
node admin/flicker-keys.js create --label "Beta Labs" --ref INV-1002 --plan starter --expires 2027-06-30
node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
# put the file on the server (table above)
node admin/flicker-keys.js backup --to E:\flicker-backups
```

Send the printed `fk_...` key to the customer securely. Keep billing and contact details in your billing system; in the vault keep only a label and a reference that link to them. `--expires` is the last day the key works (end of that day, UTC).

### Requests from the API access page

If `API_ACCESS_PAGE=1`, visitors' requests arrive as ordinary emails at `CONTACT_EMAIL` (name, email, organisation, plan, term, expected volume, how and what for). The website stores nothing. Reply, agree the price and payment, then add the customer as above. Delete request emails you no longer need, as the privacy policy says.

### Find a key id

```powershell
node admin/flicker-keys.js list
node admin/flicker-keys.js show 4f2a9c1e7b3d5a60
```

### Change plan, renew, rename

```powershell
node admin/flicker-keys.js update 4f2a9c1e7b3d5a60 --plan business          # upgrade (plan must exist: plan set business ...)
node admin/flicker-keys.js update 4f2a9c1e7b3d5a60 --expires 2028-12-31     # renewal
node admin/flicker-keys.js update 4f2a9c1e7b3d5a60 --label "Acme Group" --ref INV-2044
node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
# put the file on the server
node admin/flicker-keys.js backup --to E:\flicker-backups
```

The customer keeps the same key.

### Change a plan's limits for everyone on it

```powershell
node admin/flicker-keys.js plan set starter --rate 30 --quota 1500 --note "A$9/month"
node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
# put the file on the server
```

### Revoke a key (non-payment, breach, key exposed)

```powershell
node admin/flicker-keys.js revoke 4f2a9c1e7b3d5a60
node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
# put the file on the server
node admin/flicker-keys.js backup --to E:\flicker-backups
```

Within about 15 seconds the key gets `401` (or `404` if it was the last active key, because the API is then off). If the key was exposed and the customer is still paying, issue a replacement with `create` and send it.

### Emergency revoke without the vault (away from your computer)

Use this only when the key must stop now and the vault is not at hand. On Azure:

1. Portal: App Service `flicker-prod` > Development Tools > SSH > Go.
2. Look at the file:
   ```bash
   cat /home/data/flicker-keys.json
   ```
   Each entry in `"keys"` starts with a key id, for example `"4f2a9c1e7b3d5a60:...:1830297599:30:1000"`.
3. Remove that entry (replace the id with the one to revoke):
   ```bash
   node -e "const f='/home/data/flicker-keys.json',fs=require('fs'),d=JSON.parse(fs.readFileSync(f));d.keys=d.keys.filter(k=>!k.startsWith('4f2a9c1e7b3d5a60:'));fs.writeFileSync(f,JSON.stringify(d,null,1))"
   ```
4. Log stream shows `KEYS_FILE: loaded N key(s)` with one fewer key. The revoked key now gets `401` (`404` if no keys are left).
5. Back at your computer, run `revoke 4f2a9c1e7b3d5a60`, then export and upload as usual, so the vault and server agree.

Docker: the same `node -e` command with `/srv/flicker-data/flicker-keys.json`, run on the host (or `docker exec flicker node -e "..."` with `/data/flicker-keys.json`).

## 8. Restarts and starting from scratch

| Situation | What to do |
| --- | --- |
| Server restarts (redeploy, setting change, Azure maintenance, `docker restart`) | Nothing. The keys and usage files are on persistent storage and are read at startup. Unopened links are lost (memory only); plan restarts with [maintenance mode](#12-planned-maintenance) |
| Local test server, new PowerShell window | Run 5a again (the `$env:` lines and `node server.js`) |
| Administrator computer restarted | Nothing for the server. For key work, open a window as in section 3 |
| New administrator computer | Section 3 on the new computer, then copy the newest vault from `E:\flicker-backups` (section 10a) and run `verify`. No server change needed. Delete the vault from a computer you stop using |
| New Azure app, or app recreated | Section 5b. Upload the keys file (export from the vault first) and, to keep this month's quotas, the last downloaded usage file **before** setting the app settings, because the usage file is read at startup |
| New Docker host | Section 5c. Copy the keys file and the last downloaded usage file into `/srv/flicker-data` **before** `docker run` |
| Starting completely over (testing) | Stop the server; rename `S:\Flicker\keys.vault` to `keys-old.vault`; delete `S:\Flicker\flicker-keys.json` and `S:\Flicker\flicker-usage.json`; then sections 4 and 5. Old keys stop working once the new keys file is loaded |

To upload a usage file to Azure in the "new app" case:

```powershell
az webapp deploy --resource-group rg-flicker --name flicker-prod --type static --clean false --restart false --src-path S:\Flicker\usage\flicker-usage.json --target-path /home/data/flicker-usage.json
```

## 9. Backups

### What to back up, and what not to

| Item | Back up? | How |
| --- | --- | --- |
| Vault `keys.vault` | **Yes, always** | `backup --to`, after every change, to two drives (below) |
| Vault passphrase | **Yes** | In your password manager only; never next to the backups |
| Keys file | No | Rebuilt any time with `export --file` |
| Usage file | Monthly is enough | Download and `usage import` it (section 11); the vault backups then hold it |
| API keys `fk_...` | **Never** | Not stored by design; replace a lost one with `create` |

**Do you need Azure Backup?** Not for keys. The server holds nothing that cannot be rebuilt from the vault, and the vault must not be on the server. App Service already takes automatic backups of `/home` on Basic tier and above (hourly, kept 30 days, not downloadable, stored in the same datacenter; Microsoft says not to rely on them for disaster recovery). That covers the usage file between your monthly downloads at no extra effort. Docker: back up `/srv/flicker-data` with the host's normal backup if you want the same.

### Routine (3-2-1: three copies, two kinds of storage, one away from your desk)

| Copy | Where | When |
| --- | --- | --- |
| Working vault | `S:\Flicker\keys.vault` | Always |
| Backup 1 | `E:\flicker-backups` (a drive kept at home) | After every change |
| Backup 2 | `F:\flicker-offsite` (a drive kept elsewhere, or a cloud folder you trust) | Monthly |

```powershell
node admin/flicker-keys.js backup --to E:\flicker-backups
node admin/flicker-keys.js backup --to F:\flicker-offsite
node admin/flicker-keys.js verify
```

`backup` writes `keys-YYYY-MM-DD-HH-MM-SS.vault` and checks it opens. The vault is encrypted, so a cloud copy reveals nothing without the passphrase. Every change also leaves `S:\Flicker\keys.vault.bak` (the previous version).

### Test a backup (every few months)

```powershell
node admin/flicker-keys.js list --vault E:\flicker-backups\keys-2027-01-01-09-00-00.vault
```

It should list your customers after the passphrase.

### Change the passphrase

```powershell
node admin/flicker-keys.js passphrase
node admin/flicker-keys.js backup --to E:\flicker-backups
node admin/flicker-keys.js backup --to F:\flicker-offsite
```

The vault is re-encrypted and the old `.bak` is removed. Older backups still open only with the old passphrase: delete them once the new backups are checked.

## 10. Restore

### 10a. Vault lost or damaged, backup exists

1. Find the newest backup:
   ```powershell
   Get-ChildItem E:\flicker-backups | Sort-Object LastWriteTime | Select-Object -Last 3
   ```
2. Put it in place (sample file name):
   ```powershell
   Copy-Item E:\flicker-backups\keys-2027-01-01-09-00-00.vault S:\Flicker\keys.vault
   node admin/flicker-keys.js verify
   node admin/flicker-keys.js list
   ```
3. Compare with the server. Export to a separate file and compare key counts with the server's log line (`KEYS_FILE: loaded N key(s)`):
   ```powershell
   node admin/flicker-keys.js export --file S:\Flicker\compare.json
   ```
   If the server has keys the backup does not (issued after the backup), those customers' details are lost: ask them, `create` new keys for them, then export and upload. If the backup still lists keys you had revoked, `revoke` them again.
4. Export and upload the keys file (section 7), then make a fresh backup.

### 10b. Only `keys.vault.bak` is available

```powershell
Copy-Item S:\Flicker\keys.vault.bak S:\Flicker\keys.vault
node admin/flicker-keys.js verify
```

It is the version before your last change: repeat that change.

### 10c. Vault and all backups lost, or passphrase forgotten

The encryption cannot be bypassed. Existing keys keep working because the server has the keys file. To regain control:

1. `init` a new vault and recreate your plans (section 4).
2. `create` a new key for each customer and send it.
3. Export and upload the keys file: the old keys stop working within 15 seconds.

### 10d. Azure app restored from an Azure backup

A restore puts back the keys file as it was at backup time, which can bring back a key you revoked since. Straight after any restore:

```powershell
node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
# then upload it (section 7)
```

## 11. Monthly usage and billing

On the 1st of each month (UTC):

1. Download the usage file. Azure: sign in to the portal, then open in the same browser
   `https://flicker-prod.scm.azurewebsites.net/api/vfs/data/flicker-usage.json`
   and save it as `S:\Flicker\usage\flicker-usage.json`. Docker: `scp admin@docker-host:/srv/flicker-data/flicker-usage.json S:\Flicker\usage\`. Local test: the file is already `S:\Flicker\flicker-usage.json`.
2. Import and report:
   ```powershell
   node admin/flicker-keys.js usage import S:\Flicker\usage\flicker-usage.json
   node admin/flicker-keys.js usage report --month 2027-01 --csv > S:\Flicker\usage\usage-2027-01.csv
   node admin/flicker-keys.js backup --to E:\flicker-backups
   ```
3. Open the CSV in Excel for invoicing. Importing the same file twice is harmless.

## 12. Planned maintenance

A restart deletes every unread secret. Restarts happen when you change an App Service setting, redeploy, scale, or when Azure maintains the platform. For work you plan, tell visitors in advance and stop new links being lost. Needs `MAINTENANCE_FILE` set (5b, 5c; local test: `$env:MAINTENANCE_FILE = "S:\Flicker\flicker-maintenance.json"`). The `maintenance` commands need no vault or passphrase.

1. **Schedule** (times without a zone are your computer's local time; `now` and ISO times with `Z` or an offset also work; `--until`, when you expect to be back, is required because visitors see it):
   ```powershell
   node admin/flicker-keys.js maintenance schedule --from "2027-01-10 09:00" --until "2027-01-10 10:00" --note "Moving to a bigger server" --file S:\Flicker\flicker-maintenance.json
   ```
2. **Put the file on the server** (Azure; Docker: `scp` it to `/srv/flicker-data/`; local test: nothing):
   ```powershell
   az webapp deploy --resource-group rg-flicker --name flicker-prod --type static --clean false --restart false --src-path S:\Flicker\flicker-maintenance.json --target-path /home/data/flicker-maintenance.json
   ```
3. **Check:** the home page shows a banner with both times.

| When | What visitors and callers see |
| --- | --- |
| Before the start | A banner with the times. Only lifetimes that end before the start are offered (web page and `GET /api/v1/limits`); longer ones are refused with a clear message |
| Shortly before the start (less than the shortest lifetime) and during the window | Home page: "Flicker is under maintenance" (or "about to start"), down since, expected back, your note; HTTP 503 with `Retry-After`. API: 503 with the same times. Existing links still open until the server actually restarts. `/healthz` stays 200 |
| After `--until` | Normal service, by itself |

During the work (put the file on the server again after each):

```powershell
node admin/flicker-keys.js maintenance extend --until "2027-01-10 11:30" --file S:\Flicker\flicker-maintenance.json   # running late
node admin/flicker-keys.js maintenance end --file S:\Flicker\flicker-maintenance.json                                 # finished early or cancelled
node admin/flicker-keys.js maintenance show --file S:\Flicker\flicker-maintenance.json
```

Limits: the page is served by the app, so it shows only while the app runs. If you stop the app, or while it restarts, visitors see the host's own error page. Times are shown in each visitor's time zone (UTC is written next to them).

## 13. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `404 {"error":"Not found"}` on `/api/v1/...` | The server has no keys loaded (API off) | Check `KEYS_FILE` is set where the server starts and the file exists; the log should say `KEYS_FILE: loaded N key(s)`. Local test: the `$env:` lines must be in the same window as `node server.js` |
| `401 Invalid or missing API key` | This key is not in the loaded keys file, or Postman sends a different key | Check `FLICKER_API_KEY` in Postman; run `export --file` and put the file on the server; check the key is not revoked (`show <id>`) |
| `401 API key has expired` | Past its `--expires` date | `update <id> --expires YYYY-MM-DD`, export, upload |
| `429 Monthly quota for this API key reached` | Plan quota used this month | Wait for the 1st (UTC), or move the key to a larger plan (`update <id> --plan ...`), export, upload |
| `429` straight away on several quick requests | Per-minute rate limit of the plan | Wait a minute, or raise `--rate` on the plan |
| Log says `KEYS_FILE: ignored ... previous version stays in force` | The uploaded file is broken or not a keys file | Run `export --file` again and upload the new file; never edit it by hand except for the emergency revoke |
| Startup error `Set either API_KEYS or KEYS_FILE, not both` | Both settings present | Remove `API_KEYS` (5a: `Remove-Item Env:API_KEYS`; Azure: `appsettings delete`) |
| `Cannot find module ...\admin\flicker-keys.js` | Command run outside the repository folder | `cd S:\root\flicker` first |
| `Could not open the vault: wrong passphrase` | Typing error, or a different vault | Try again; check `$env:FLICKER_VAULT` points at `S:\Flicker` |
| `No vault at ...` | `FLICKER_VAULT` not set in this window | `$env:FLICKER_VAULT = "S:\Flicker"` |
| `az webapp deploy` refused for `/home/data` | Not confirmed on a live app yet | Use the SSH fallback in 5b |

## 14. Command reference

| Command | Purpose |
| --- | --- |
| `init` | Create an empty vault |
| `plan set NAME --rate N --quota N [--note TEXT] [--public yes\|no]` | Add or change a plan; public plans show on the API access page |
| `plan list`, `plan remove NAME` | List or remove plans (a plan used by unrevoked keys cannot be removed) |
| `create --label TEXT [--plan NAME] [--ref TEXT] [--expires YYYY-MM-DD]` | Issue a key (shown once) |
| `update ID [--plan NAME\|none] [--expires DATE\|never] [--label TEXT] [--ref TEXT]` | Change a key's plan, expiry or details |
| `list [--csv]`, `show ID` | See keys |
| `revoke ID` | Stop a key |
| `export [--file PATH]` | Print `API_KEYS` for all active keys, or write the keys file |
| `maintenance schedule --from WHEN --until WHEN [--note TEXT]` | Plan a maintenance window (end required) |
| `maintenance extend --until WHEN`, `maintenance end`, `maintenance show` | Change, end or check it (all take `--file PATH`; default `flicker-maintenance.json` in the current folder) |
| `usage import FILE`, `usage report [--month YYYY-MM] [--csv]` | Usage and billing |
| `backup --to FOLDER`, `verify` | Backups and checks |
| `passphrase` | Change the vault passphrase |

Settings: `FLICKER_VAULT` (vault file or folder; default `~/.flicker/keys.vault`, Windows `%USERPROFILE%\.flicker\keys.vault`), `--vault` (same, per command), `FLICKER_VAULT_PASSPHRASE` (automation only; environment variables can be read by other local programs). The tool warns if the vault is inside a git repository.
