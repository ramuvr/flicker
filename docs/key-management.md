# API key management (administrator guide)

How to issue, sell, change, revoke and account for API keys, and how to look after the key vault. Everything here runs on the administrator's own computer with `admin/flicker-keys.js`. The tool makes no network connections, and the vault never goes to the web server.

API reference for callers: [api.md](api.md). Command-line tool for customers: [../clients/README.md](../clients/README.md).

## How the pieces fit

| Piece | Where it lives | What it holds |
| --- | --- | --- |
| Key vault (`keys.vault`) | Your computer, plus backups on drives you control | Encrypted (AES-256-GCM, passphrase via scrypt): each key's id, label (customer), reference (order or invoice), plan, dates, SHA-256 fingerprint; plan definitions; imported monthly usage |
| `API_KEYS` app setting | Azure App Service (or your container's environment) | One entry per active key: `id:fingerprint:expiry`, plus `:ratePerMinute:monthlyQuota` when the key has a plan. No usable keys, no customer names |
| `USAGE_FILE` | Server disk (on Azure, under `/home`) | Links created per key id per calendar month (UTC), for the last 13 months. No keys, names, addresses, times or content |
| The key itself (`fk_<id>_<secret>`) | Only with the customer | Shown once by `create`; stored nowhere by you or the server |

The server never needs your computer: it runs from `API_KEYS` alone. Your computer is needed only to issue or change keys and to produce usage reports.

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

- Running `plan set` on an existing plan changes it, and prints a new `API_KEYS` value if active keys use it. Paste it into the server for the change to apply.
- `plan remove NAME` works only when no unrevoked key uses the plan.
- Keys without a plan use the server defaults: `API_RATE_LIMIT_PER_MIN` and no monthly quota (for your own scripts).

## Selling a key

```bash
node admin/flicker-keys.js create --label "Acme Pty Ltd" --ref INV-1001 --plan starter --expires 2027-12-31
```

1. The tool prints the key once (`fk_...`) and the new `API_KEYS` value.
2. Send the key to the customer through a secure channel (for example a one-time link from this service, with the customer's email address sent separately). Never email it in plain text with the customer's name.
3. In Azure: App Service > Settings > Environment variables > `API_KEYS` > paste the whole new value > Apply. The app restarts (a few seconds) and the key works.
4. Keep billing and contact details in your billing system. In the vault, keep only a label and a reference that link to it.

`--expires` is the last day the key works (end of that day, UTC). Use the end of the paid period; leave it out for keys with no end date.

## Changing a customer

```bash
node admin/flicker-keys.js update <id> --plan business            # upgrade or downgrade
node admin/flicker-keys.js update <id> --expires 2028-12-31       # renewal
node admin/flicker-keys.js update <id> --expires never
node admin/flicker-keys.js update <id> --label "Acme Group" --ref INV-2044
node admin/flicker-keys.js show <id>
```

Each change prints a new `API_KEYS` value; paste it into the server. The customer keeps the same key.

## Revoking a key

```bash
node admin/flicker-keys.js revoke <id>
```

Then paste the printed `API_KEYS` value into the server. The key stops working when the app restarts. Revoke when a customer stops paying, breaches the terms, or reports the key exposed (issue a replacement with `create`). Revoked keys stay in the vault for your records.

**Emergency without the vault:** remove that key's entry (it starts with the key id) from `API_KEYS` in Azure. You can tidy the vault later with `revoke`.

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

Quotas reset on the 1st of each month (UTC). If `USAGE_FILE` is not set, counts live in memory only and reset whenever the app restarts, including every `API_KEYS` change: set it before selling keys.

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
| Vault lost, backup exists | Copy the newest backup into place, run `verify`, then `export` and compare with `API_KEYS` in Azure. Re-create any keys issued after that backup |
| Vault and all backups lost | Existing keys keep working. Create a new vault and plans, issue new keys to customers, then replace `API_KEYS` (old keys stop working) |
| Passphrase forgotten | Same as losing the vault: the encryption cannot be bypassed |
| Key leaked | `revoke` it, update `API_KEYS`, issue a replacement with `create` |
| Vault file damaged | `verify` reports it; restore `keys.vault.bak` or a backup |

## Command reference

| Command | Purpose |
| --- | --- |
| `init` | Create an empty vault |
| `plan set NAME --rate N --quota N [--note TEXT]` | Add or change a plan |
| `plan list`, `plan remove NAME` | List or remove plans |
| `create --label TEXT [--plan NAME] [--ref TEXT] [--expires YYYY-MM-DD]` | Issue a key (shown once) |
| `update ID [--plan NAME\|none] [--expires DATE\|never] [--label TEXT] [--ref TEXT]` | Change a key's plan, expiry or details |
| `list [--csv]`, `show ID` | See keys |
| `revoke ID` | Stop a key |
| `export` | Print `API_KEYS` for all active keys |
| `usage import FILE`, `usage report [--month YYYY-MM] [--csv]` | Usage and billing |
| `backup --to FOLDER`, `verify` | Backups and checks |
| `passphrase` | Change the vault passphrase |

Settings: `FLICKER_VAULT` (vault file or folder), `FLICKER_VAULT_PASSPHRASE` (automation only; environment variables can be read by other local programs).
