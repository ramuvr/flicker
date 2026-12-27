# Administrator's guide to the Flicker API

This guide is intended for the administrator of a Flicker site, who issues API keys to customers and manages them. It describes the preparation of the administrator's computer, the issue, change and revocation of API keys, the announcement of planned maintenance, the monthly usage report, and the backup and restoration of the records. Each procedure contains all of the necessary commands. Run them in the order in which they are given.

The API is described in [api.md](api.md). The command-line tool and the MCP server for users of the API are described in [clients/README.md](../clients/README.md).

## Contents

1. [Overview](#1-overview)
2. [Sample values](#2-sample-values)
3. [Preparation of the administrator's computer](#3-preparation-of-the-administrators-computer)
4. [Vault, plan and first API key](#4-vault-plan-and-first-api-key)
5. [Installation of the keys file on the server](#5-installation-of-the-keys-file-on-the-server)
6. [Verification of an API key](#6-verification-of-an-api-key)
7. [Management of API keys during operation](#7-management-of-api-keys-during-operation)
8. [Restart and reinstallation](#8-restart-and-reinstallation)
9. [Backup](#9-backup)
10. [Restoration](#10-restoration)
11. [Monthly usage and billing](#11-monthly-usage-and-billing)
12. [Planned maintenance](#12-planned-maintenance)
13. [Troubleshooting](#13-troubleshooting)
14. [Command reference](#14-command-reference)

## 1. Overview

API keys are managed with the key tool, `admin/flicker-keys.js`, which runs on the administrator's own computer. The tool keeps all records in an encrypted file, the vault, and makes no network connections. The server receives a keys file, by which it recognises the valid API keys. The keys file contains only fingerprints of the API keys and cannot be used to call the API.

```mermaid
flowchart TB
    subgraph admin["Administrator's computer"]
        direction LR
        vault[("Vault<br/>keys.vault")] <--> tool["Key tool<br/>flicker-keys.js"] -- "export" --> kfile["Keys file"]
    end
    subgraph server["Server"]
        direction LR
        kfile2["Keys file"] -- "checked every<br/>15 seconds" --> srv["server.js"] <--> usage["Usage file"]
    end
    tool -- "API key,<br/>displayed once" --> cust(["Customer"])
    vault -- "backup" --> drives[("Backup drives")]
    kfile -- "copy" --> kfile2
    usage -- "monthly download" --> tool
```

| Item | Location | Contents | Confidential |
| --- | --- | --- | --- |
| Vault, `keys.vault` | Administrator's computer and backup drives | For each API key: ID, fingerprint, customer label, reference, plan and dates. The vault also contains the plans and the imported usage records. It is encrypted with a passphrase | Yes |
| Passphrase of the vault | Password manager | Opens the vault | Yes |
| API key, `fk_<id>_<secret>` | With the customer only | Gives access to the API. It is displayed once, when it is created, and is not stored | Yes |
| Keys file, `flicker-keys.json` | Server | Fingerprints, expiry dates and limits of the active API keys, and the public plans | No |
| Usage file, `flicker-usage.json` | Server | Number of links created with each API key in each month | No |
| Maintenance file, `flicker-maintenance.json` | Server | Start, expected end and note of a planned maintenance | No |

The following principles apply:

- The vault is the only record of the customers. It must not be copied to the server.
- The keys file is produced from the vault and can be produced again at any time.
- A change in the vault takes effect only after the keys file has been exported and copied to the server.
- The server checks the keys file and the maintenance file every 15 seconds and applies changes without a restart. Unread secrets are preserved. The interval can be changed with the setting `CONTROL_FILE_CHECK_SECONDS`.

### Keys file and `API_KEYS` setting

API keys can be supplied to the server in a keys file (`KEYS_FILE`) or in the setting `API_KEYS`. The two methods cannot be combined. This guide uses the keys file.

| Property | Keys file | `API_KEYS` setting |
| --- | --- | --- |
| Method of applying a change | The file is copied to the server. No restart is necessary | The setting is changed. App Service then restarts the application |
| Unread secrets | Preserved | Deleted by the restart |
| Monthly counts if `USAGE_FILE` is not set | Preserved | Reset by the restart |
| Public plans on the API access page | Displayed | Not available |

When an API key is created, changed or revoked, the key tool displays the command that writes the keys file and, below it, the value for `API_KEYS`. When a keys file is used, this value can be disregarded.

## 2. Sample values

The commands in this guide contain the following sample values. Replace them with your own.

| Item | Sample value |
| --- | --- |
| Folder of the repository on the administrator's computer | `S:\root\flicker` |
| Folder of the vault | `S:\Flicker` |
| Keys file on the administrator's computer | `S:\Flicker\flicker-keys.json` |
| First backup drive | `E:\flicker-backups` |
| Second backup drive, kept at another location | `F:\flicker-offsite` |
| Plan | `starter`: 30 requests per minute, 1000 links per month, note `A$9/month` |
| Customer | `Acme Pty Ltd`, invoice `INV-1001`, access until 31 December 2027 |
| ID of the customer's API key | `4f2a9c1e7b3d5a60` |
| Azure resource group and web app | `rg-flicker` and `flicker-prod` |
| Address of the site | `https://secrets.example.com` |
| Folder for data files on App Service | `/home/data` |
| Account and name of the Docker host | `admin@docker-host` |
| Folder for data files on the Docker host | `/srv/flicker-data` |

Commands for the administrator's computer are written for PowerShell on Windows. Commands for the SSH console of App Service and for a Docker host are written for Bash.

All commands of the key tool, except the `maintenance` commands, request the passphrase of the vault. Nothing is displayed while the passphrase is typed.

## 3. Preparation of the administrator's computer

### 3.1 Installation

1. Install Node.js 22 or later from [nodejs.org](https://nodejs.org/). Node.js 26 is recommended. Check the installation:

   ```powershell
   node --version
   ```

   The output is a version number of `v22` or higher.

2. Install [Git](https://git-scm.com/) and copy the repository to the computer:

   ```powershell
   New-Item -ItemType Directory -Force S:\root
   cd S:\root
   git clone https://github.com/ramuvr/flicker.git
   ```

   The key tool requires no further packages. To update the copy at a later time, run `git pull` in the folder `S:\root\flicker`.

3. Create a folder for the vault. It must not be inside the repository.

   ```powershell
   New-Item -ItemType Directory -Force S:\Flicker
   ```

4. If the site runs on App Service, install the Azure CLI:

   ```powershell
   winget install --exact --id Microsoft.AzureCLI
   ```

   Close the PowerShell window, open a new one, and sign in:

   ```powershell
   az login
   az account show --query name
   ```

   The last command displays the name of the current subscription. If the web app belongs to another subscription, select that subscription:

   ```powershell
   az account set --subscription "<name of the subscription>"
   ```

### 3.2 Preparation of a PowerShell window

Whenever you open a new PowerShell window to manage API keys, run the following commands first. The variable applies only to this window.

```powershell
cd S:\root\flicker
$env:FLICKER_VAULT = "S:\Flicker"
```

## 4. Vault, plan and first API key

Carry out these steps once, in a PowerShell window prepared according to section 3.2.

1. Generate a passphrase of at least 12 characters with your password manager and save it there. Then create the vault. The tool requests the passphrase twice.

   ```powershell
   node admin/flicker-keys.js init
   ```

   ```text
   Created an empty encrypted vault at S:\Flicker\keys.vault. Keep an offline backup and the passphrase in a password manager.
   ```

2. Connect the first backup drive and create a backup:

   ```powershell
   node admin/flicker-keys.js backup --to E:\flicker-backups
   ```

   ```text
   Backup written and checked: E:\flicker-backups\keys-2027-01-01-09-00-00.vault
   ```

3. Create a plan:

   ```powershell
   node admin/flicker-keys.js plan set starter --rate 30 --quota 1000 --note 'A$9/month' --public yes
   ```

   ```text
   Added plan "starter": 30 requests per minute, 1000 links per month. Active keys on it: 0.
   ```

   The option `--rate` states the number of requests per minute, and `--quota` the number of links per calendar month. The value 0 for `--quota` means that the number of links is not limited. The option `--public yes` displays the plan on the API access page. Without it, the plan is private.

   Enclose the note in single quotation marks. Within double quotation marks, PowerShell interprets `$9` as a variable and removes it.

4. Create an API key for the customer:

   ```powershell
   node admin/flicker-keys.js create --label "Acme Pty Ltd" --ref INV-1001 --plan starter --expires 2027-12-31
   ```

   ```text
   New API key for "Acme Pty Ltd" (id 4f2a9c1e7b3d5a60, plan starter, expires 2027-12-31):

     fk_4f2a9c1e7b3d5a60_Qm9yZ2V0LXRoaXMtaXMtYS1zYW1wbGUta2V5LW9ubHk

   Give it to its user through a secure channel. It is shown only this once and is not stored anywhere.

   Changes take effect when the server receives a new keys file. Write the file, and then copy it to the server:
     node admin/flicker-keys.js export --file "S:\Flicker\flicker-keys.json"

   If the server uses the setting API_KEYS instead of a keys file, replace the whole value (contains no usable keys):
   4f2a9c1e7b3d5a60:<fingerprint>:1830297599:30:1000
   ```

   Copy the line that begins with `fk_` and send it to the customer through a secure channel, for example with a Flicker link. The API key cannot be displayed again. Note the ID, `4f2a9c1e7b3d5a60`, which is needed to change or revoke the API key. The command for the keys file is carried out in step 5. The last two lines of the output are not needed when a keys file is used.

   The API key remains valid until the end of the expiry date in Coordinated Universal Time (UTC). Without the option `--expires`, it does not expire.

5. Export the keys file:

   ```powershell
   node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
   ```

   ```text
   Wrote 1 active key(s) and 1 public plan(s) to S:\Flicker\flicker-keys.json.
   ```

   The tool also displays a command for copying the file to App Service. The same command, with the sample values, is given in section 5.2.

6. Create another backup, because the vault has changed:

   ```powershell
   node admin/flicker-keys.js backup --to E:\flicker-backups
   ```

## 5. Installation of the keys file on the server

The server is configured once for the keys file, the usage file and the maintenance file. Follow the section that applies to your server.

### 5.1 Local test server

A test server on the administrator's computer reads the exported keys file directly. Open a second PowerShell window and run the following commands:

```powershell
cd S:\root\flicker
npm ci
Remove-Item Env:API_KEYS -ErrorAction SilentlyContinue
$env:KEYS_FILE = "S:\Flicker\flicker-keys.json"
$env:USAGE_FILE = "S:\Flicker\flicker-usage.json"
$env:MAINTENANCE_FILE = "S:\Flicker\flicker-maintenance.json"
node server.js
```

The command `Remove-Item` deletes the variable `API_KEYS` if it was set for an earlier test. The server displays the following messages:

```text
KEYS_FILE: loaded 1 key(s) and 1 offered plan(s)
MAINTENANCE_FILE: S:\Flicker\flicker-maintenance.json not found; no maintenance planned
Listening on port 8080
```

The site is available at `http://localhost:8080`. Keep the window open during the test. To stop the server, press Ctrl+C. Unread secrets are then deleted.

### 5.2 Azure App Service

A change to the app settings restarts the application and deletes unread secrets. Carry out these steps before the site is opened to users or during planned maintenance.

1. Copy the keys file to the web app:

   ```powershell
   az webapp deploy --resource-group rg-flicker --name flicker-prod --type static --clean false --restart false --src-path S:\Flicker\flicker-keys.json --target-path /home/data/flicker-keys.json
   ```

   The command follows Microsoft's documentation and has not been tested on a live web app. If it fails, use the method described under [Copying a file without the Azure CLI](#copying-a-file-without-the-azure-cli).

2. Configure the paths of the data files:

   ```powershell
   az webapp config appsettings set --resource-group rg-flicker --name flicker-prod --settings KEYS_FILE=/home/data/flicker-keys.json USAGE_FILE=/home/data/flicker-usage.json MAINTENANCE_FILE=/home/data/flicker-maintenance.json
   ```

   The output displays the value `null` for every setting, because the Azure CLI does not return the values of app settings. The values are saved nevertheless.

   If the setting `API_KEYS` exists, remove it. The application does not start when both settings are present.

   ```powershell
   az webapp config appsettings delete --resource-group rg-flicker --name flicker-prod --setting-names API_KEYS
   ```

3. Enable the application log and display it:

   ```powershell
   az webapp log config --resource-group rg-flicker --name flicker-prod --docker-container-logging filesystem
   az webapp log tail --resource-group rg-flicker --name flicker-prod
   ```

   After the application has started, the log contains the following messages:

   ```text
   KEYS_FILE: loaded 1 key(s) and 1 offered plan(s)
   MAINTENANCE_FILE: /home/data/flicker-maintenance.json not found; no maintenance planned
   Listening on port 8080
   ```

   To close the log, press Ctrl+C. In the Azure portal, the log is enabled under **Monitoring** > **App Service logs** > **Application logging** > **File System** and displayed under **Monitoring** > **Log stream**.

The folder `/home` is persistent storage. Its files are preserved when the application is restarted or deployed. A web app that runs a custom container also requires the app setting `WEBSITES_ENABLE_APP_SERVICE_STORAGE=true`.

#### Copying a file without the Azure CLI

1. Open the file `S:\Flicker\flicker-keys.json` in Notepad and copy its complete contents.
2. In the Azure portal, open the web app `flicker-prod` and select **Development Tools** > **SSH** > **Go**.
3. In the SSH window, run the following commands:

   ```bash
   mkdir -p /home/data
   cat > /home/data/flicker-keys.json
   ```

4. Paste the contents, press Enter, and then press Ctrl+D.
5. Display the file and compare it with the original:

   ```bash
   cat /home/data/flicker-keys.json
   ```

### 5.3 Docker

These steps apply to a Linux host. The account `admin` must be permitted to run `sudo` and, as a member of the group `docker`, the `docker` commands.

1. On the host, create the folder for the data files. The application runs in the container with the user ID 1000, which must own the folder.

   ```bash
   sudo mkdir -p /srv/flicker-data
   sudo chown 1000:1000 /srv/flicker-data
   ```

2. On the host, build the image and start the container:

   ```bash
   git clone https://github.com/ramuvr/flicker.git
   cd flicker
   docker build --tag flicker .
   docker run --detach --name flicker --restart unless-stopped --publish 8080:8080 \
     --volume /srv/flicker-data:/data \
     --env KEYS_FILE=/data/flicker-keys.json \
     --env USAGE_FILE=/data/flicker-usage.json \
     --env MAINTENANCE_FILE=/data/flicker-maintenance.json \
     flicker
   ```

3. On the administrator's computer, copy the keys file to the host and from there into the container:

   ```powershell
   scp S:\Flicker\flicker-keys.json admin@docker-host:flicker-keys.json
   ssh admin@docker-host docker cp flicker-keys.json flicker:/data/flicker-keys.json
   ```

4. On the host, display the log:

   ```bash
   docker logs flicker
   ```

   Within 15 seconds, the log contains the following message:

   ```text
   KEYS_FILE: loaded 1 key(s) and 1 offered plan(s)
   ```

Users must reach the site over HTTPS, through a reverse proxy, because browsers provide the encryption functions only on HTTPS pages and on `localhost`. The settings for a reverse proxy, `TRUST_PROXY_HOPS` and `PUBLIC_HOSTNAME`, are described in the [README](../README.md#network).

## 6. Verification of an API key

The API key of the customer can be checked with the command-line tool. In a PowerShell window, run the following commands. For a local test server, use the address `http://localhost:8080`.

```powershell
cd S:\root\flicker
$env:FLICKER_URL = "https://secrets.example.com"
$env:FLICKER_API_KEY = "fk_4f2a9c1e7b3d5a60_Qm9yZ2V0LXRoaXMtaXMtYS1zYW1wbGUta2V5LW9ubHk"
node clients/cli/flicker.js usage
"test secret" | node clients/cli/flicker.js create --expires 5m
```

The first `node` command displays the limits of the API key:

```text
2027-01: 0 links created (1000 of 1000 left); rate limit 30/min; key expires 2027-12-31
```

The second displays a link. Open the link in a browser and select **Reveal secret**. The page displays `test secret`.

An HTTP client such as Postman can also be used. Select the authorisation type **Bearer Token** and enter the API key.

| Request | Expected result |
| --- | --- |
| `GET https://secrets.example.com/api/v1/limits` | Status 200, with the fields `ttls` and `maxPlaintextBytes` |
| `GET https://secrets.example.com/api/v1/usage` | Status 200, with `"monthlyQuota": 1000` and `"ratePerMinute": 30` |
| `GET https://secrets.example.com/api/v1/usage`, authorisation type **No Auth** | Status 401 |

The creation of a link with Postman is described in [api.md](api.md#creating-a-link-with-postman).

## 7. Management of API keys during operation

Every change consists of three steps: the vault is changed, the keys file is exported, and the file is copied to the server. The server applies the file without a restart. Run the commands in a PowerShell window prepared according to section 3.2.

### 7.1 Copying the keys file to the server

| Server | Commands |
| --- | --- |
| Local test server | None. The server reads the exported file |
| App Service | The `az webapp deploy` command in section 5.2, step 1 |
| Docker | The `scp` and `ssh` commands in section 5.3, step 3 |

Display the log as described in section 5. Within 15 seconds, it contains a message such as `KEYS_FILE: loaded 2 key(s) and 1 offered plan(s)`. The numbers must be the same as in the output of the `export` command.

### 7.2 Issue of an API key

```powershell
node admin/flicker-keys.js create --label "Beta Labs" --ref INV-1002 --plan starter --expires 2027-06-30
node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
node admin/flicker-keys.js backup --to E:\flicker-backups
```

Copy the keys file to the server (section 7.1). Then send the API key to the customer through a secure channel.

Keep contact and payment details in your accounting system. The vault should contain only a label and a reference that identify the customer there.

### 7.3 Requests from the API access page

If the setting `API_ACCESS_PAGE` is enabled, visitors can compose a request on the website and send it from their own email application to the address in `CONTACT_EMAIL`. The request states the name, email address, organisation, plan, period, expected number of links, method of use and purpose. The website does not store it.

After you have agreed the terms with the customer, issue an API key according to section 7.2. Delete requests that are no longer needed, as stated in the Privacy Policy.

### 7.4 Finding the ID of an API key

```powershell
node admin/flicker-keys.js list
node admin/flicker-keys.js show 4f2a9c1e7b3d5a60
```

The command `list` displays the ID, status, dates, plan and label of every API key. The command `show` displays the details of one API key.

### 7.5 Change and renewal of an API key

| Purpose | Command |
| --- | --- |
| Change of plan. The plan must exist | `node admin/flicker-keys.js update 4f2a9c1e7b3d5a60 --plan business` |
| New expiry date | `node admin/flicker-keys.js update 4f2a9c1e7b3d5a60 --expires 2028-12-31` |
| New label and reference | `node admin/flicker-keys.js update 4f2a9c1e7b3d5a60 --label "Acme Group" --ref INV-2044` |

The plan `business` in this example is created with the following command:

```powershell
node admin/flicker-keys.js plan set business --rate 120 --quota 10000 --note 'A$49/month'
```

After the change, export the keys file and create a backup. Then copy the keys file to the server (section 7.1). The customer continues to use the same API key.

```powershell
node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
node admin/flicker-keys.js backup --to E:\flicker-backups
```

### 7.6 Change of a plan

```powershell
node admin/flicker-keys.js plan set starter --rate 30 --quota 1500
node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
node admin/flicker-keys.js backup --to E:\flicker-backups
```

Copy the keys file to the server (section 7.1). The new limits apply to every API key on the plan. The options `--rate` and `--quota` are always required. If `--note` or `--public` is omitted, the previous value is retained.

### 7.7 Revocation of an API key

```powershell
node admin/flicker-keys.js revoke 4f2a9c1e7b3d5a60
node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
node admin/flicker-keys.js backup --to E:\flicker-backups
```

Copy the keys file to the server (section 7.1). Within 15 seconds, the server refuses the API key with status 401. If it was the last active API key, the API is disabled and returns status 404.

A revoked API key cannot be reactivated. If an API key has been disclosed to an unauthorised person, issue a new one to the customer (section 7.2) and revoke the disclosed one.

### 7.8 Emergency revocation without the vault

If an API key must be revoked immediately and the vault is not available, remove the API key from the keys file on the server.

On App Service:

1. In the Azure portal, open the web app `flicker-prod` and select **Development Tools** > **SSH** > **Go**.
2. Display the keys file:

   ```bash
   cat /home/data/flicker-keys.json
   ```

   Each entry under `keys` begins with the ID of an API key, for example `4f2a9c1e7b3d5a60:<fingerprint>:1830297599:30:1000`.

3. Remove the entry. Replace the ID in the command with the ID of the API key to be revoked.

   ```bash
   node -e 'const f="/home/data/flicker-keys.json",fs=require("fs"),d=JSON.parse(fs.readFileSync(f));d.keys=d.keys.filter(k=>!k.startsWith("4f2a9c1e7b3d5a60:"));fs.writeFileSync(f,JSON.stringify(d,null,1))'
   ```

4. Display the log (section 5.2, step 3). Within 15 seconds, the message `KEYS_FILE: loaded` states one API key fewer.
5. As soon as the vault is available, carry out section 7.7. Otherwise, the next keys file would make the API key valid again.

On a Docker host, run the following commands instead of those in steps 2 and 3:

```bash
docker exec flicker cat /data/flicker-keys.json
docker exec flicker node -e 'const f="/data/flicker-keys.json",fs=require("fs"),d=JSON.parse(fs.readFileSync(f));d.keys=d.keys.filter(k=>!k.startsWith("4f2a9c1e7b3d5a60:"));fs.writeFileSync(f,JSON.stringify(d,null,1))'
```

## 8. Restart and reinstallation

| Situation | Action |
| --- | --- |
| Restart of the server because of a deployment, a changed setting, maintenance by Azure or `docker restart` | None. The server reads the data files again when it starts. Unread secrets are deleted. A planned restart can be announced (section 12) |
| Restart of the local test server | Run the commands in section 5.1 again |
| Restart of the administrator's computer | None on the server. Prepare a new PowerShell window (section 3.2) |
| New administrator's computer | Carry out section 3 on the new computer and restore the vault from the newest backup (section 10.1). Delete the vault from the computer that is no longer used. No change is necessary on the server |
| New web app on App Service | Copy the usage file (section 8.1), and then carry out section 5.2 |
| New Docker host | Carry out section 5.3. Copy the usage file (section 8.1) between steps 1 and 2 |
| Test installation that is to begin with an empty vault | Carry out section 8.2 |

### 8.1 Transfer of the usage file to a new server

The server reads the usage file only when it starts. To preserve the counts of the current month, copy the file that was downloaded last (section 11) before the application starts with the setting `USAGE_FILE`.

For App Service, run the following command before step 2 of section 5.2:

```powershell
az webapp deploy --resource-group rg-flicker --name flicker-prod --type static --clean false --restart false --src-path S:\Flicker\usage\flicker-usage.json --target-path /home/data/flicker-usage.json
```

For Docker, run the following commands before step 2 of section 5.3. The second command requests the password of the account `admin` for `sudo`.

```powershell
scp S:\Flicker\usage\flicker-usage.json admin@docker-host:flicker-usage.json
ssh -t admin@docker-host sudo install -o 1000 -g 1000 -m 600 flicker-usage.json /srv/flicker-data/flicker-usage.json
```

### 8.2 New beginning with an empty vault

1. Stop the local test server with Ctrl+C.
2. Rename the vault and delete the data files:

   ```powershell
   Rename-Item S:\Flicker\keys.vault keys-old.vault
   Remove-Item S:\Flicker\flicker-keys.json, S:\Flicker\flicker-usage.json -ErrorAction SilentlyContinue
   ```

3. Carry out sections 4 and 5 again. The previous API keys are no longer valid when the server has loaded the new keys file.

## 9. Backup

### 9.1 Items to be backed up

| Item | Backup | Method |
| --- | --- | --- |
| Vault | Required | Command `backup` after every change, on two drives |
| Passphrase | Required | Password manager. Do not keep the passphrase together with the backups |
| Keys file | Not required | The file can be exported again from the vault |
| Usage file | Monthly | Import into the vault (section 11). The backups of the vault then contain the counts |
| API keys | Not possible | API keys are not stored. A lost API key is replaced with a new one |

Azure Backup is not required for the API keys, because the server holds only files that can be produced again from the vault. Between the monthly imports, the usage file is covered by the automatic backups of App Service. These are available from the Basic tier upwards, are created every hour and are kept for 30 days. They cannot be downloaded and are stored in the same data centre. Microsoft does not recommend them for disaster recovery.

On a Docker host, include the folder `/srv/flicker-data` in the regular backup of the host.

### 9.2 Backup of the vault

| Copy | Location | Time |
| --- | --- | --- |
| Vault in use | `S:\Flicker\keys.vault` | Always present |
| First backup | `E:\flicker-backups` | After every change |
| Second backup | `F:\flicker-offsite`, a drive kept at another location | Monthly |

```powershell
node admin/flicker-keys.js backup --to E:\flicker-backups
node admin/flicker-keys.js backup --to F:\flicker-offsite
node admin/flicker-keys.js verify
```

The command `backup` writes a file whose name contains the date and time, for example `keys-2027-01-01-09-00-00.vault`, and checks that the file can be opened. The command `verify` checks the vault in use. Because the vault is encrypted, a backup can also be kept in cloud storage.

When the vault is changed, the tool keeps the previous version in the file `S:\Flicker\keys.vault.bak`.

### 9.3 Test of a backup

Check every few months that a backup can be read:

```powershell
node admin/flicker-keys.js list --vault E:\flicker-backups\keys-2027-01-01-09-00-00.vault
```

The output lists the API keys that existed at the time of the backup.

### 9.4 Change of the passphrase

```powershell
node admin/flicker-keys.js passphrase
node admin/flicker-keys.js backup --to E:\flicker-backups
node admin/flicker-keys.js backup --to F:\flicker-offsite
```

The first command encrypts the vault with the new passphrase and deletes the file `keys.vault.bak`. Backups that were created before the change still require the previous passphrase. Delete them after you have tested the new backups.

## 10. Restoration

### 10.1 Restoration of the vault from a backup

1. Display the newest backups:

   ```powershell
   Get-ChildItem E:\flicker-backups | Sort-Object LastWriteTime | Select-Object -Last 3
   ```

2. Copy the newest backup to the folder of the vault and check it:

   ```powershell
   Copy-Item E:\flicker-backups\keys-2027-01-01-09-00-00.vault S:\Flicker\keys.vault
   node admin/flicker-keys.js verify
   node admin/flicker-keys.js list
   ```

3. Compare the vault with the server. Export the API keys to a separate file, and compare the number in the output with the number in the log of the server:

   ```powershell
   node admin/flicker-keys.js export --file S:\Flicker\compare.json
   ```

   If the server has loaded more API keys than the vault contains, some of them were issued after the backup. The details of these customers are not in the vault. Issue new API keys to them. API keys that were revoked after the backup must be revoked again.

4. Export the keys file, copy it to the server (section 7.1), and create a backup.

### 10.2 Restoration of the previous version of the vault

If no backup is available, the file `keys.vault.bak` contains the version of the vault before the last change. Restore it, and then repeat the last change.

```powershell
Copy-Item S:\Flicker\keys.vault.bak S:\Flicker\keys.vault
node admin/flicker-keys.js verify
```

### 10.3 Loss of the vault or the passphrase

A vault cannot be opened without its passphrase. The existing API keys remain valid, because the server holds the keys file. To establish new records:

1. If the previous vault still exists, rename it, as shown in section 8.2.
2. Create a new vault and the plans (section 4).
3. Issue a new API key to every customer.
4. Export the keys file and copy it to the server (section 7.1). The previous API keys are then no longer valid.

### 10.4 Restoration of a web app from an Azure backup

A restored web app contains the keys file as it was at the time of the backup. API keys that have been revoked since then would be valid again. Immediately after the restoration, export the keys file and copy it to the server:

```powershell
node admin/flicker-keys.js export --file S:\Flicker\flicker-keys.json
az webapp deploy --resource-group rg-flicker --name flicker-prod --type static --clean false --restart false --src-path S:\Flicker\flicker-keys.json --target-path /home/data/flicker-keys.json
```

## 11. Monthly usage and billing

Carry out this procedure on the first day of each month (UTC).

1. Create a folder for the usage files, if it does not exist:

   ```powershell
   New-Item -ItemType Directory -Force S:\Flicker\usage
   ```

2. Download the usage file.

   For App Service, open the web app in the Azure portal and select **Development Tools** > **Advanced Tools** > **Go**. In the address bar of the page that opens, replace everything after the host name with `/api/vfs/data/flicker-usage.json`. The result is an address such as `https://flicker-prod.scm.azurewebsites.net/api/vfs/data/flicker-usage.json`. Save the file as `S:\Flicker\usage\flicker-usage.json`.

   For Docker, run the following commands:

   ```powershell
   ssh admin@docker-host docker cp flicker:/data/flicker-usage.json flicker-usage.json
   scp admin@docker-host:flicker-usage.json S:\Flicker\usage\flicker-usage.json
   ```

   For a local test server, copy the file:

   ```powershell
   Copy-Item S:\Flicker\flicker-usage.json S:\Flicker\usage\flicker-usage.json
   ```

3. Import the file into the vault, and create the report for the previous month:

   ```powershell
   node admin/flicker-keys.js usage import S:\Flicker\usage\flicker-usage.json
   node admin/flicker-keys.js usage report --month 2027-01
   ```

   ```text
   Links created in 2027-01 (as of the last usage import):
   4f2a9c1e7b3d5a60       412 / 1000        41%  plan starter      Acme Pty Ltd [INV-1001]
   ```

4. Save the report as a CSV file for Excel, and create a backup:

   ```powershell
   node admin/flicker-keys.js usage report --month 2027-01 --csv | Out-File -Encoding utf8 S:\Flicker\usage\usage-2027-01.csv
   node admin/flicker-keys.js backup --to E:\flicker-backups
   ```

If the same usage file is imported twice, the counts do not change.

## 12. Planned maintenance

A restart deletes every unread secret. The application restarts when an app setting is changed, when a new version is deployed, when the App Service plan is scaled, and when Azure maintains the platform. A planned interruption can be announced to visitors in advance. New links are then given a lifetime that ends before the maintenance begins, so that none of them is lost.

The setting `MAINTENANCE_FILE` must be configured (section 5). The `maintenance` commands require neither the vault nor the passphrase.

### 12.1 Announcement

1. Create the maintenance file:

   ```powershell
   node admin/flicker-keys.js maintenance schedule --from "2027-01-10 09:00" --until "2027-01-10 10:00" --note "Moving to a bigger server" --file S:\Flicker\flicker-maintenance.json
   ```

   The option `--until` states the time at which the service is expected to return. It is required, because the website displays it to visitors. The note is optional and can contain up to 200 characters.

   The times are in the time zone of the administrator's computer. A time with a time zone, such as `2027-01-10T09:00:00Z`, and the word `now` are also accepted. The maintenance must begin within one year and can last up to 30 days. The output repeats the times in local time and in UTC.

2. Copy the file to the server. For App Service:

   ```powershell
   az webapp deploy --resource-group rg-flicker --name flicker-prod --type static --clean false --restart false --src-path S:\Flicker\flicker-maintenance.json --target-path /home/data/flicker-maintenance.json
   ```

   For Docker:

   ```powershell
   scp S:\Flicker\flicker-maintenance.json admin@docker-host:flicker-maintenance.json
   ssh admin@docker-host docker cp flicker-maintenance.json flicker:/data/flicker-maintenance.json
   ```

   A local test server reads the file from `S:\Flicker` directly.

3. After 15 seconds, open the home page. It displays a notice with both times.

### 12.2 Behaviour of the service

| Time | Website | API |
| --- | --- | --- |
| Before the maintenance | A notice states the times. Only lifetimes that end before the start are offered | `GET /api/v1/limits` returns the times and the permitted lifetimes. A longer lifetime is refused with status 400 |
| From 5 minutes before the start until the expected end | The home page states that maintenance is about to begin or is in progress, with the times and the note. It is returned with status 503. No new links can be created. Existing links can be opened until the application stops | New links are refused with status 503. The response contains the times and the header `Retry-After` |
| After the expected end | Normal operation | Normal operation |

The health check, `/healthz`, returns status 200 throughout. The website displays the times in the time zone of the visitor and in UTC.

The maintenance page is served by the application. While the application is stopped or restarting, visitors see the error page of the hosting platform.

### 12.3 Extension and early end

To change the expected end:

```powershell
node admin/flicker-keys.js maintenance extend --until "2027-01-10 11:30" --file S:\Flicker\flicker-maintenance.json
```

To end the maintenance early or to cancel it:

```powershell
node admin/flicker-keys.js maintenance end --file S:\Flicker\flicker-maintenance.json
```

After either command, copy the file to the server again (section 12.1, step 2). To display the contents of the file:

```powershell
node admin/flicker-keys.js maintenance show --file S:\Flicker\flicker-maintenance.json
```

## 13. Troubleshooting

| Message or symptom | Cause | Solution |
| --- | --- | --- |
| `404 {"error":"Not found"}` for addresses under `/api/v1/` | The server has loaded no API keys, and the API is disabled | Check that `KEYS_FILE` is set and that the file exists. The log must contain `KEYS_FILE: loaded` with at least one API key. For a local test server, set the variables in the window in which `node server.js` is run |
| `401 Invalid or missing API key` | The API key is not in the loaded keys file, or the client sends a different one | Check the API key in the client. Check its status with `show <id>`. Export the keys file and copy it to the server |
| `401 API key has expired` | The expiry date has passed | Renew the API key (section 7.5) |
| `429 Monthly quota for this API key reached` | The quota of the plan has been used | Wait until the first day of the next month (UTC), or move the API key to another plan (section 7.5) |
| Status 429 after several requests in quick succession | The rate limit of the plan has been reached | Wait one minute, or increase the value of `--rate` for the plan (section 7.6) |
| `KEYS_FILE: ignored ... the previous version stays in force` | The keys file on the server is damaged or is not a keys file | Export the keys file and copy it to the server again |
| `Set either API_KEYS or KEYS_FILE, not both` | Both settings are present | Remove `API_KEYS` (section 5.1 or section 5.2, step 2) |
| `Cannot find module ...\admin\flicker-keys.js` | The command was run in another folder | Run `cd S:\root\flicker` and repeat the command |
| `Could not open the vault: wrong passphrase` | The passphrase was typed incorrectly, or the vault is a different one | Repeat the command. Check the value of `$env:FLICKER_VAULT` |
| `No vault at ...` | The variable `FLICKER_VAULT` is not set in this window | Prepare the window (section 3.2) |
| The `az webapp deploy` command fails for a path under `/home/data` | The web app does not accept the upload | Copy the file through the SSH console (section 5.2) |

## 14. Command reference

Every command begins with `node admin/flicker-keys.js`.

| Command | Purpose |
| --- | --- |
| `init` | Creates an empty vault |
| `plan set NAME --rate N --quota N [--note TEXT] [--public yes\|no]` | Creates or changes a plan. The name consists of up to 32 lower-case letters, digits and hyphens. The rate is a number from 1 to 100,000. A quota of 0 means that the number of links is not limited |
| `plan list` | Lists the plans |
| `plan remove NAME` | Removes a plan. A plan to which an unrevoked API key is assigned cannot be removed |
| `create --label TEXT [--plan NAME] [--ref TEXT] [--expires YYYY-MM-DD]` | Creates an API key and displays it once |
| `update ID [--plan NAME\|none] [--expires YYYY-MM-DD\|never] [--label TEXT] [--ref TEXT]` | Changes the plan, expiry date, label or reference of an API key |
| `list [--csv]` | Lists the API keys |
| `show ID` | Displays the details of an API key |
| `revoke ID` | Revokes an API key |
| `export [--file PATH]` | Writes the keys file. Without `--file`, displays the command for this purpose and the value for `API_KEYS` |
| `maintenance schedule --from WHEN --until WHEN [--note TEXT] [--file PATH]` | Creates a maintenance file |
| `maintenance extend --until WHEN [--file PATH]` | Changes the expected end of the maintenance |
| `maintenance end [--file PATH]` | Ends or cancels the maintenance |
| `maintenance show [--file PATH]` | Displays the planned maintenance |
| `usage import FILE` | Imports a usage file into the vault |
| `usage report [--month YYYY-MM] [--csv]` | Displays the number of links created with each API key |
| `backup --to FOLDER` | Writes a backup of the vault and checks it. The folder must not be the folder of the vault |
| `verify` | Checks the vault |
| `passphrase` | Changes the passphrase of the vault |

If `--file` is omitted from a `maintenance` command, the file `flicker-maintenance.json` in the current folder is used.

| Setting | Purpose |
| --- | --- |
| `FLICKER_VAULT` | Path of the vault or of its folder. The default is `.flicker\keys.vault` in the user's profile folder on Windows, and `~/.flicker/keys.vault` on other systems |
| `--vault PATH` | Path of the vault for a single command |
| `FLICKER_VAULT_PASSPHRASE` | Passphrase for automated use. Other programs on the computer can read environment variables |

The tool displays a warning if the vault is inside a Git repository.
