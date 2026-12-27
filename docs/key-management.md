# API key management (administrator guide)

How to issue, sell, change, revoke and account for API keys, how to plan maintenance, and how to look after the key vault. Everything here runs on the administrator's own computer with `admin/flicker-keys.js`. The tool makes no network connections, and the vault never goes to the web server.

API reference for callers: [api.md](api.md). Command-line tool for customers: [../clients/README.md](../clients/README.md).

## How the pieces fit

| Piece | Where it lives | What it holds |
| --- | --- | --- |
| Key vault (`keys.vault`) | Your computer, plus backups on drives you control | Encrypted (AES-256-GCM, passphrase via scrypt): each key's id, label (customer), reference (order or invoice), plan, dates, SHA-256 fingerprint; plan definitions; imported monthly usage |
| Keys file (`KEYS_FILE`, recommended) or `API_KEYS` app setting | Server disk, e.g. `/home/data/flicker-keys.json` (or the app setting) | One entry per active key: `id:fingerprint:expiry`, plus `:ratePerMinute:monthlyQuota` when the key has a plan. The keys file also lists plans you mark public (name, limits, note) for the optional API access page. No usable keys, no customer names |
| Maintenance file (`MAINTENANCE_FILE`) | Server disk, e.g. `/home/data/flicker-maintenance.json` | One planned maintenance window: start, expected end, optional note |
| `USAGE_FILE` | Server disk (on Azure, under `/home`) | Links created per key id per calendar month (UTC), for the last 13 months. No keys, names, addresses, times or content |
| The key itself (`fk_<id>_<secret>`) | Only with the customer | Shown once by `create`; stored nowhere by you or the server |

The server never needs your computer: it runs from the keys file (or `API_KEYS`) alone. Your computer is needed only to issue or change keys, plan maintenance and produce usage reports.

### Keys file or `API_KEYS`?

| | Keys file (`KEYS_FILE`) | `API_KEYS` app setting |
| --- | --- | --- |
| Applying a change | Upload the file; the server picks it up within `CONTROL_FILE_CHECK_SECONDS` (default 15 s) | Paste into Azure; App Service restarts the app |
| Unread secrets | Kept | **Deleted** by the restart |
| Monthly counts without `USAGE_FILE` | Kept | Reset by the restart |
| Plans on the API access page | Yes (plans marked public) | No |

Use the keys file. `API_KEYS` stays for simple setups; the server refuses to start with both set. To switch: set `KEYS_FILE=/home/data/flicker-keys.json`, remove `API_KEYS`, and upload the file first (both settings changes restart the app once).

### Uploading a file to the server (no restart)

The tool prints this command after every change. It uses the Azure CLI (`az login` first):

```bash
az webapp deploy --resource-group <group> --name <app> --type static --clean false --restart false \
  --src-path flicker-keys.json --target-path /home/data/flicker-keys.json
```

`--restart false` stops the deployment restarting the app, and `--clean false` leaves the other files in the folder alone. If your Azure CLI refuses the target folder (not yet confirmed on a live app), use SSH instead: open the keys file in Notepad and copy all of it; in the portal open App Service > Development Tools > SSH > Go; run `mkdir -p /home/data` and then `cat > /home/data/flicker-keys.json`; paste, press Enter, then Ctrl+D. `cat /home/data/flicker-keys.json` shows what was saved. Delete the local copy after uploading if you like; you can write it again with `export --file` at any time.

The server checks the file's time and size every few seconds. An invalid file (wrong format, a pasted raw key, half-uploaded) is ignored, the previous keys stay in force, and the log says why without showing the content. On Docker, mount a host folder at `/data` and copy the file into it (see the README, "Deploy anywhere else").

## First-time setup

1. Install Node.js 22 or later (26 recommended) and get the repository (or just `admin/flicker-keys.js`).
2. Choose where the vault lives. Default: `~/.flicker/keys.vault` (Windows: `%USERPROFILE%\.flicker\keys.vault`). To use another place, set `FLICKER_VAULT` or pass `--vault`. A folder is fine: the tool uses `keys.vault` inside it.
   ```powershell
   $env:FLICKER_VAULT = "S:\Flicker"          # PowerShell; folder or file path
   ```
3. Create the vault with a passphrase of at least 12 characters (a long random phrase from your password manager). Nothing you type is shown on screen.
   ```bash
   node admin/flicker-keys.js init
   ```
4. Store the passphrase in your password manager, then make your first backup (see [Backups](#backups)).

Keep the vault outside any git repository; the tool warns if it is inside one.

## Plans

A plan sets two limits for every key on it: requests per minute, and links created per calendar month (UTC). Prices are not stored in the server; put them in the plan note for your own reference.

```bash
node admin/flicker-keys.js plan set starter --rate 30 --quota 1000 --note "A$9/month"
node admin/flicker-keys.js plan set business --rate 120 --quota 20000 --note "A$49/month"
node admin/flicker-keys.js plan set unlimited --rate 300 --quota 0 --note "contract"   # 0 = no monthly limit
node admin/flicker-keys.js plan list
```

- Running `plan set` on an existing plan changes it. Run `export --file` and upload the file for the change to apply (or paste the printed `API_KEYS` value).
- `--public yes` lists the plan, with its limits and note, on the optional API access page (`API_ACCESS_PAGE=1`). Plans are private by default; `--public no` hides one again. Only plans in the keys file are shown, so the page needs `KEYS_FILE`.
- `plan remove NAME` works only when no unrevoked key uses the plan.
- Keys without a plan use the server defaults: `API_RATE_LIMIT_PER_MIN` and no monthly quota (for your own scripts).

## Selling a key

```bash
node admin/flicker-keys.js create --label "Acme Pty Ltd" --ref INV-1001 --plan starter --expires 2027-12-31
```

1. The tool prints the key once (`fk_...`) and the new `API_KEYS` value.
2. Send the key to the customer through a secure channel (for example a one-time link from this service, with the customer's email address sent separately). Never email it in plain text with the customer's name.
3. Apply it: `node admin/flicker-keys.js export --file flicker-keys.json`, then upload the file (see [Uploading a file](#uploading-a-file-to-the-server-no-restart)). The key works within about 15 seconds, with no restart. (With `API_KEYS` instead: App Service > Settings > Environment variables > `API_KEYS` > paste the whole value > Apply; the app restarts and unread secrets are lost.)
4. Keep billing and contact details in your billing system. In the vault, keep only a label and a reference that link to it.

`--expires` is the last day the key works (end of that day, UTC). Use the end of the paid period; leave it out for keys with no end date.

Requests from the optional API access page arrive as ordinary emails at `CONTACT_EMAIL` (name, email, organisation, plan, term, expected volume, how and what for). The website stores nothing; reply, agree the price and payment, then issue the key as above. Delete request emails you no longer need, as the privacy policy says.

## Changing a customer

```bash
node admin/flicker-keys.js update <id> --plan business            # upgrade or downgrade
node admin/flicker-keys.js update <id> --expires 2028-12-31       # renewal
node admin/flicker-keys.js update <id> --expires never
node admin/flicker-keys.js update <id> --label "Acme Group" --ref INV-2044
node admin/flicker-keys.js show <id>
```

After each change, run `export --file` and upload the file (or paste the printed `API_KEYS` value). The customer keeps the same key.

## Revoking a key

```bash
node admin/flicker-keys.js revoke <id>
```

Then run `export --file` and upload the file: the key stops working within about 15 seconds. (With `API_KEYS`: paste the printed value; the key stops working when the app restarts.) Revoke when a customer stops paying, breaches the terms, or reports the key exposed (issue a replacement with `create`). Revoked keys stay in the vault for your records.

Revoking the last active key turns the API off, so callers then get `404` instead of `401`.

**Emergency without the vault:** in the Azure portal open App Service > Development Tools > SSH > Go, and run (with the key id to revoke in place of `4f2a9c1e7b3d5a60`):

```bash
node -e "const f='/home/data/flicker-keys.json',fs=require('fs'),d=JSON.parse(fs.readFileSync(f));d.keys=d.keys.filter(k=>!k.startsWith('4f2a9c1e7b3d5a60:'));fs.writeFileSync(f,JSON.stringify(d,null,1))"
```

The log stream shows one key fewer within about 15 seconds. (Docker: the same command on the host with the mounted folder's path. With `API_KEYS` instead: remove that key's entry from the setting.) Back at your computer, run `revoke` and export and upload as usual so the vault and server agree.

## Monthly usage and billing

The server counts links created per key, per calendar month (UTC), and enforces each plan's quota. Refused requests are not counted. Customers can check their own figures with `node clients/cli/flicker.js usage` or `GET /api/v1/usage`.

To get the figures into your vault (for example on the 1st of each month):

1. Download the usage file from the server. On Azure: sign in to the Azure portal, then in the same browser open `https://<your-app>.scm.azurewebsites.net/api/vfs/data/flicker-usage.json` (the Kudu file API; the path is relative to `/home`, so it matches `USAGE_FILE=/home/data/flicker-usage.json`). The browser downloads the file. Kudu is reached through App Service > Development Tools > Advanced Tools > Go, and needs your Azure sign-in.
2. Import it, then delete the downloaded copy:
   ```bash
   node admin/flicker-keys.js usage import flicker-usage.json
   ```
3. Report for invoicing (CSV opens in Excel):
   ```bash
   node admin/flicker-keys.js usage report --month 2027-01 --csv > usage-2027-01.csv
   ```

Importing the same or an older file again is harmless: the higher count wins. The server keeps 13 months; the vault keeps everything you import.

Quotas reset on the 1st of each month (UTC). If `USAGE_FILE` is not set, counts live in memory only and reset whenever the app restarts (including every `API_KEYS` change; keys file changes do not restart): set it before selling keys.

## Planned maintenance

A restart deletes every unread secret. Restarts happen when you change an App Service setting, redeploy, scale, or when Azure maintains the platform. For work you plan, tell visitors in advance and stop new links being lost:

```bash
node admin/flicker-keys.js maintenance schedule --from "2027-01-10 09:00" --until "2027-01-10 10:00" --note "Moving to a bigger server"
```

Times without a zone are your computer's local time; `now` and ISO times with `Z` or an offset also work. `--until` (when you expect to be back) is required: it is shown to visitors. Upload the written `flicker-maintenance.json` to `/home/data/` (same command as the keys file, `--target-path /home/data/flicker-maintenance.json`). From then on:

| When | What visitors and callers see |
| --- | --- |
| Before the start | A banner with the times. Only lifetimes that end before the start are offered (web page and `GET /api/v1/limits`); longer ones are refused with a clear message |
| Shortly before the start (less than the shortest lifetime) and during the window | Home page: "Flicker is under maintenance" (or "about to start"), down since, expected back, your note; HTTP 503 with `Retry-After`. API: 503 with the same times. Existing links still open until the server actually restarts. `/healthz` stays 200, so the platform does not treat the app as broken |
| After `--until` | Normal service, by itself |

During the work:

```bash
node admin/flicker-keys.js maintenance extend --until "2027-01-10 11:30"   # running late: upload again
node admin/flicker-keys.js maintenance end                                 # finished early or cancelled: upload again
node admin/flicker-keys.js maintenance show
```

Limits: the page is served by the app, so it shows only while the app runs. If you stop the app, or while it restarts, visitors see the host's own error page. Times are shown in each visitor's time zone (UTC is written next to them).

## Backups

The vault is the only record of which key belongs to which customer. Losing it does not stop the service (keys keep working), but you could no longer tell customers apart, change plans or produce usage reports.

Recommended routine (3-2-1: three copies, two kinds of storage, one away from your desk):

| Copy | Where | When |
| --- | --- | --- |
| Working vault | Your computer (or an encrypted USB drive you work from) | Always |
| Backup 1 | A second drive you keep at home | After every change |
| Backup 2 | Offsite: another encrypted drive elsewhere, or a cloud folder you trust | Weekly or monthly |

```bash
node admin/flicker-keys.js backup --to E:\flicker-backups     # writes keys-YYYY-MM-DD-HH-MM-SS.vault and checks it opens
node admin/flicker-keys.js verify                             # opens the vault and checks its contents
```

- The vault is encrypted, so a cloud copy reveals nothing without the passphrase. Keep the passphrase only in your password manager, never next to the backups.
- Every change also leaves `keys.vault.bak` (the previous version) next to the vault.
- Test a restore now and then: `node admin/flicker-keys.js list --vault <backup file>`.

**What not to back up:** the keys file (rebuilt any time with `export --file`) and API keys (never stored; replace a lost one with `create`). The usage file is covered once you import it each month.

**Azure Backup is not needed for keys.** The vault stays on your computer and your drives; the server holds nothing that cannot be rebuilt from it. App Service already backs up `/home` automatically on Basic tier and above (hourly, kept 30 days, stored in the same datacenter), which covers the usage file between monthly downloads. On Docker, include the mounted data folder in the host's normal backup if you want the same.

## Moving to another computer

Copy `keys.vault` (and optionally your latest backup) to the new computer, install Node.js, get `admin/flicker-keys.js`, set `FLICKER_VAULT` to the new location, and run `verify`. Nothing is tied to the old computer. Delete the vault from a computer you stop using.

## Changing the passphrase

```bash
node admin/flicker-keys.js passphrase
```

The vault is re-encrypted and the old `.bak` is removed. Older backups still open only with the old passphrase: make a new backup straight away, and delete old backups once the new one is checked.

## Recovery

| Situation | What to do |
| --- | --- |
| Vault lost, backup exists | Copy the newest backup into place, run `verify`, then `export` and compare with the keys file (or `API_KEYS`) on the server. Re-create any keys issued after that backup |
| Vault and all backups lost | Existing keys keep working. Create a new vault and plans, issue new keys to customers, then replace the keys file (old keys stop working) |
| Passphrase forgotten | Same as losing the vault: the encryption cannot be bypassed |
| Key leaked | `revoke` it, upload the new keys file, issue a replacement with `create` |
| Vault file damaged | `verify` reports it; restore `keys.vault.bak` or a backup |
| Azure app restored from an Azure backup | The restore puts back the keys file from backup time, which can bring back a key you revoked since: `export --file` and upload straight away |
| New Azure app or Docker host | Upload the keys file and the last downloaded usage file **before** setting `KEYS_FILE` / `USAGE_FILE` (or before `docker run`): the usage file is read at startup |

## Command reference

| Command | Purpose |
| --- | --- |
| `init` | Create an empty vault |
| `plan set NAME --rate N --quota N [--note TEXT] [--public yes\|no]` | Add or change a plan; public plans show on the API access page |
| `plan list`, `plan remove NAME` | List or remove plans |
| `create --label TEXT [--plan NAME] [--ref TEXT] [--expires YYYY-MM-DD]` | Issue a key (shown once) |
| `update ID [--plan NAME\|none] [--expires DATE\|never] [--label TEXT] [--ref TEXT]` | Change a key's plan, expiry or details |
| `list [--csv]`, `show ID` | See keys |
| `revoke ID` | Stop a key |
| `export [--file PATH]` | Print `API_KEYS` for all active keys, or write the keys file to upload |
| `maintenance schedule --from WHEN --until WHEN [--note TEXT]` | Plan a maintenance window (end required) |
| `maintenance extend --until WHEN`, `maintenance end`, `maintenance show` | Change, end or check it (all take `--file PATH`; default `flicker-maintenance.json` here) |
| `usage import FILE`, `usage report [--month YYYY-MM] [--csv]` | Usage and billing |
| `backup --to FOLDER`, `verify` | Backups and checks |
| `passphrase` | Change the vault passphrase |

The `maintenance` commands need no vault or passphrase. Settings: `FLICKER_VAULT` (vault file or folder), `FLICKER_VAULT_PASSPHRASE` (automation only; environment variables can be read by other local programs).
