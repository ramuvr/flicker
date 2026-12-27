# Command-line tool and MCP server

The command-line tool and the MCP server create Flicker links from your own computer. Both encrypt the text locally and send only the encrypted text to the [API](../docs/api.md) of the site. The decryption key is contained only in the link.

## Contents

- [Requirements](#requirements)
- [Command-line tool](#command-line-tool)
- [MCP server](#mcp-server)
- [Planned maintenance](#planned-maintenance)
- [Security](#security)

## Requirements

- Node.js 22 or later. Node.js 26 is recommended.
- A copy of this repository, which you create with the following command:

  ```bash
  git clone https://github.com/ramuvr/flicker.git
  ```

- The address of the site and an API key, which the administrator of the site issues. If the footer of the site contains the link **API access**, the page to which it leads helps you to compose a request by email.

Both programs read their settings from environment variables:

| Variable | Value |
| --- | --- |
| `FLICKER_URL` | Address of the site, for example `https://secrets.example.com`. HTTPS is required, except for `http://localhost` |
| `FLICKER_API_KEY` | Your API key, for example `fk_4f2a9c1e7b3d5a60_Qm9yZ2V0LXRoaXMtaXMtYS1zYW1wbGUta2V5LW9ubHk` |

Do not store the API key in a script or in the repository. Load it from a password manager or, in an automated process, from the secret store of the system.

## Command-line tool

Run the commands in the folder of the repository. The command-line tool requires no further packages.

### Settings

In PowerShell:

```powershell
$env:FLICKER_URL = "https://secrets.example.com"
$env:FLICKER_API_KEY = "fk_4f2a9c1e7b3d5a60_Qm9yZ2V0LXRoaXMtaXMtYS1zYW1wbGUta2V5LW9ubHk"
```

In the terminal of macOS or Linux:

```bash
export FLICKER_URL="https://secrets.example.com"
export FLICKER_API_KEY="fk_4f2a9c1e7b3d5a60_Qm9yZ2V0LXRoaXMtaXMtYS1zYW1wbGUta2V5LW9ubHk"
```

The variables apply only to the current window.

### Creation of a link

```bash
node clients/cli/flicker.js create --expires 1h
```

Type or paste the text. Then press Ctrl+Z and Enter on Windows, or Ctrl+D on macOS and Linux. The tool displays the link:

```text
https://secrets.example.com/s/TTM1JPEwRrn06RBjG74vjg#ezkGdqzpydfJFLF9Erbg8SZER0j6txjKn7qxU4xXjDo
One-time link created; it expires 2027-01-10T09:00:00.000Z or when first opened.
```

The text can also be taken from a variable or a file. In PowerShell:

```powershell
$env:DB_PASSWORD | node clients/cli/flicker.js create --expires 1h
Get-Content -Raw secret.txt | node clients/cli/flicker.js create --expires 1h
```

In the terminal of macOS or Linux:

```bash
printf '%s' "$DB_PASSWORD" | node clients/cli/flicker.js create --expires 1h
node clients/cli/flicker.js create --expires 1h < secret.txt
```

PowerShell adds a line break to the end of the text. Windows PowerShell 5.1 also replaces characters that are not part of the ASCII character set, such as accented letters, with question marks. To prevent this, run the following command once in the window:

```powershell
$OutputEncoding = New-Object System.Text.UTF8Encoding $false
```

The tool does not accept the text as an argument, because arguments are recorded in the command history and are visible in the list of processes. The link is written to the standard output, and all other messages are written to the standard error output.

### Lifetimes

The option `--expires` accepts the values `5m`, `30m`, `1h`, `4h`, `12h` and `24h`, and, if the site permits them, `3d` and `7d`. Without this option, the lifetime is 24 hours.

### Display of the usage

```bash
node clients/cli/flicker.js usage
```

The tool displays the number of links created in the current month, the remaining quota, the rate limit and the expiry date of the API key:

```text
2027-01: 412 links created (588 of 1000 left); rate limit 30/min; key expires 2027-12-31
```

## MCP server

The MCP server enables an AI assistant to create links. It provides a single tool, `create_secret_link`, with the parameters `text` and `expires_in`. It provides no tool for opening links, so the text of an existing link cannot enter a conversation through it.

A text that you ask the assistant to place in a link has already been transmitted to the assistant and its provider. The MCP server protects the text on its way to the recipient, but not within the conversation.

### Installation

Install the required packages once, in the folder of the repository:

```bash
npm ci --prefix clients
```

### Claude Code

Run the following command. Replace the address, the API key and the path of the repository with your own values. On Windows, write the path in the form `S:/root/flicker/clients/mcp/server.js`.

```bash
claude mcp add --env FLICKER_URL=https://secrets.example.com --env FLICKER_API_KEY=fk_4f2a9c1e7b3d5a60_Qm9yZ2V0LXRoaXMtaXMtYS1zYW1wbGUta2V5LW9ubHk --transport stdio flicker -- node /opt/flicker/clients/mcp/server.js
```

To check the connection, run `claude mcp list`. Further information is available in the [documentation of Claude Code](https://code.claude.com/docs/en/mcp).

### Claude Desktop

1. Open the file `claude_desktop_config.json`. On Windows, it is in the folder `%APPDATA%\Claude\`, and on macOS in the folder `~/Library/Application Support/Claude/`.
2. Add the following entry. Replace the path, the address and the API key with your own values.

   ```json
   {
     "mcpServers": {
       "flicker": {
         "command": "node",
         "args": ["S:/root/flicker/clients/mcp/server.js"],
         "env": {
           "FLICKER_URL": "https://secrets.example.com",
           "FLICKER_API_KEY": "fk_4f2a9c1e7b3d5a60_Qm9yZ2V0LXRoaXMtaXMtYS1zYW1wbGUta2V5LW9ubHk"
         }
       }
     }
   }
   ```

3. Restart Claude Desktop.

Further information is available in the [MCP documentation](https://modelcontextprotocol.io/docs/2026-07-28/tools/debugging).

## Planned maintenance

During planned maintenance, the site refuses to create links, and the programs display the time at which the service is expected to return. Before the maintenance, the site accepts only lifetimes that end before the maintenance begins. In this case, choose a shorter lifetime.

## Security

The programs apply the following measures:

- They do not start with an address that does not use HTTPS or with an API key of the wrong form.
- They do not follow redirects. The encrypted text is therefore never sent to another address.
- They reduce messages from the site to a short line of plain text before they display them or pass them to the assistant. A site that has been compromised cannot send extensive instructions to an AI model in this way.
- The MCP server never includes the API key in the arguments or results of the tool.

The following recommendations apply to their use:

- Treat the configuration file of the MCP client as confidential, because it contains the API key.
- Keep the confirmation prompt of the assistant enabled for `create_secret_link`. A web page, document or email that the assistant reads can contain instructions to place confidential data in a link. The prompt enables you to check every call.
- If the API key has been disclosed, ask the administrator of the site to revoke it.
