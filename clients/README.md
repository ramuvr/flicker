# Command-line tool and MCP server

Both run on **your own computer**, not on the web server. They encrypt the secret locally and send only ciphertext to the site's [create-only API](../docs/api.md); the decryption key stays in the link. Both need two settings:

| Setting | Value |
| --- | --- |
| `FLICKER_URL` | The site address, e.g. `https://secrets.example.com` (HTTPS required; `http://localhost` allowed for testing) |
| `FLICKER_API_KEY` | An API key from the site's administrator (`fk_...`) |

If the site shows an "API access" link in its footer, request a key there (it opens a ready-made email to the administrator). During planned maintenance the site refuses new links with a message giving the expected end time; shortly before it, only expiries that end before the maintenance starts are accepted (choose a shorter `--expires`).

Requires Node.js 22 or later (26 recommended). From the repository folder:

```bash
npm ci --prefix clients
```

## Command-line tool

```bash
export FLICKER_URL=https://secrets.example.com
export FLICKER_API_KEY=fk_...            # better: load it from your password manager or CI secret store
printf '%s' "$DB_PASSWORD" | node clients/cli/flicker.js create --expires 1h
```

- Reads the secret from standard input, never from the command line, so it does not land in shell history or the process list. Typed interactively, finish with Ctrl-D.
- Prints the link on standard output; status messages go to standard error.
- `--expires`: `5m`, `30m`, `1h`, `4h`, `12h`, `24h` (default), and `3d` or `7d` if the server allows them.
- `node clients/cli/flicker.js usage` shows this month's links created, the monthly quota left (if your plan has one), your rate limit and when your key expires.

## MCP server (for AI assistants)

Offers one tool, `create_secret_link(text, expires_in)`. There is **no tool to open or reveal links**, so a revealed secret can never be pulled into an AI conversation through it. Note that whatever text you ask the assistant to turn into a link has already been seen by the assistant and its provider; the server protects the link, not the conversation.

### Claude Code

```bash
claude mcp add --env FLICKER_URL=https://secrets.example.com --env FLICKER_API_KEY=fk_... \
  --transport stdio flicker -- node /absolute/path/to/flicker/clients/mcp/server.js
```

([Claude Code MCP docs](https://code.claude.com/docs/en/mcp))

### Claude Desktop

Add to `claude_desktop_config.json` (macOS: `~/Library/Application Support/Claude/`, Windows: `%APPDATA%\Claude\`), then restart Claude Desktop:

```json
{
  "mcpServers": {
    "flicker": {
      "command": "node",
      "args": ["/absolute/path/to/flicker/clients/mcp/server.js"],
      "env": {
        "FLICKER_URL": "https://secrets.example.com",
        "FLICKER_API_KEY": "fk_..."
      }
    }
  }
}
```

([MCP debugging and configuration docs](https://modelcontextprotocol.io/docs/2026-07-28/tools/debugging))

### Security notes

- The API key lives only in the client's configuration, never in tool arguments or output. Treat that configuration file as secret.
- The server refuses to start with a non-HTTPS address or a malformed key.
- Requests never follow redirects, so the ciphertext is never resent to another address.
- Messages from the site are reduced to one short line of plain text before they are returned, so a compromised or misconfigured site cannot feed long instructions to the AI model.
- Keep your assistant's approval prompt on for `create_secret_link` rather than allowing it automatically. Text an assistant reads (a web page, a document, an email) can try to instruct it to put sensitive data into a link; an approval prompt lets you see each call first.
- If a key leaks, ask the administrator to revoke it (`admin/flicker-keys.js revoke <id>`).
