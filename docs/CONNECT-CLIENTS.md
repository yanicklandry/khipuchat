# Connect an AI client to KhipuChat

KhipuChat gives an AI client (Claude, Muse.ai, or any other client that supports MCP) access to your message archive through its MCP server. This guide is the checklist for adding a new client.

First decide which kind of client it is:

| The client runs... | Examples | Use | Section |
|---|---|---|---|
| On this Mac, and can start a local program | Claude Desktop, Claude Code, Cursor, other desktop or CLI agents | stdio (`khipu mcp`) | [Local clients](#local-clients-stdio) |
| In the cloud, or on another machine | Muse.ai, hosted agents, Claude Code on another computer | remote HTTP (`khipu mcp --http`) | [Cloud clients](#cloud-clients-remote-http) |

Prefer stdio whenever the client can use it: nothing is published to the internet and no token is needed.

## Local clients (stdio)

The client starts `khipu mcp` itself and talks to it through a pipe. You never run `khipu mcp` by hand.

### Claude Desktop

```bash
khipu setup-claude
```

Then quit and reopen Claude Desktop. Run it again after a Node upgrade or a project move.

### Claude Code

```bash
claude mcp add --scope user khipuchat -- khipu mcp
```

`--scope user` makes it available in every project. Check with `claude mcp list`. If `khipu` is not on the PATH Claude Code sees, use absolute paths instead (as `khipu setup-claude` does, which avoids nvm PATH problems):

```bash
claude mcp add --scope user khipuchat -- "$(which node)" /path/to/khipuchat/bin/khipu mcp
```

### Any other local client

Most clients take a JSON entry like this one (the file and key names vary by client; look for "MCP servers" in its settings):

```json
{
  "mcpServers": {
    "khipuchat": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/khipuchat/bin/khipu", "mcp"]
    }
  }
}
```

Use the Node 24 binary (`which node` with Node 24 active). The server reads the project `.env` itself, so no environment variables are needed in the entry.

## Cloud clients (remote HTTP)

A cloud client cannot start a program on your Mac, so the archive is served over HTTPS: `khipu mcp --http` listens on `127.0.0.1:3335`, and Tailscale Funnel publishes it. Every client gets its own token. Full reference: [REMOTE-MCP.md](REMOTE-MCP.md).

### One-time setup on the Mac

Do this once; every cloud client then shares the same URL.

1. Install the endpoint as a launch agent, so it runs at login and restarts after a crash ([details](REMOTE-MCP.md#run-at-login-macos)). It needs at least one client token in `.env` (step 1 below):

   ```bash
   khipu setup-mcp-http
   ```

2. Publish it with Tailscale Funnel. Funnel accepts only ports 443, 8443 and 10000; use one that is free (`tailscale funnel status` shows what is taken):

   ```bash
   tailscale funnel --bg --https=8443 http://127.0.0.1:3335
   tailscale funnel status
   ```

   Do not add this to the launch agent: Tailscale saves `--bg` settings and restores them whenever it runs. Turn on "Launch at login" in the Tailscale app. Use `funnel`, not `serve`: a `serve` URL is reachable only inside your tailnet, and a cloud client is not in it.

3. Note the public URL: `https://<machine>.<tailnet>.ts.net:8443/mcp` (drop `:8443` if you used 443).

The Mac must be on, awake and online for cloud clients to reach it.

### Checklist for each new cloud client

1. **Check the client can send a static header.** In its connector or MCP settings, it must accept a server URL plus a custom `Authorization: Bearer <token>` header (sometimes called "API key" or "custom headers"). If it offers only OAuth sign-in or "no authentication", it cannot connect: the endpoint has no OAuth flow.

2. **Generate a token** for this client only:

   ```bash
   openssl rand -hex 32
   ```

3. **Add it to `.env`**, with a name for the client (uppercase letters, digits, underscores) and, preferably, only the tools it needs:

   ```bash
   MCP_TOKEN_MUSE=<token>
   MCP_TOOLS_MUSE=search_messages,list_chats,get_chat_summary
   ```

   The tool names are listed in [REMOTE-MCP.md](REMOTE-MCP.md#configure-clients). Leave out `get_image` unless the client needs your photos. The token can live in a file instead (`MCP_TOKEN_MUSE_FILE=/path`).

4. **Reload the endpoint.** It reads `.env` only when it starts:

   ```bash
   khipu setup-mcp-http
   ```

   The report lists the configured clients; the new one must appear under `Clients:`.

5. **Configure the client:**
   - Server URL: `https://<machine>.<tailnet>.ts.net:8443/mcp`
   - Transport: Streamable HTTP (may be labelled "HTTP" or "remote MCP")
   - Header: `Authorization: Bearer <token>`

6. **If the client runs in a browser** and its requests get 403, add its origin to `MCP_ALLOWED_ORIGINS` in `.env` (for example `MCP_ALLOWED_ORIGINS=https://app.example.com`) and run `khipu setup-mcp-http` again. The log shows audit lines with `op=auth-failed reason=origin`.

7. **Verify through the public URL** (see [Verify](#verify)), then ask the client something like "Use khipuchat to list my most recent chats".

### Verify

Run against the public URL so the tunnel is part of the test. Load the token from `.env` rather than pasting it:

```bash
TOKEN=$(grep -E '^MCP_TOKEN_MUSE=' .env | cut -d= -f2- | tr -d "\"'")
URL=https://<machine>.<tailnet>.ts.net:8443

curl -s $URL/healthz                       # {"status":"ok"}

curl -s -X POST $URL/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $TOKEN" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"1"}}}'
# {"result":{...,"serverInfo":{"name":"khipuchat",...}},"jsonrpc":"2.0","id":1}
```

The response must name `khipuchat` in `serverInfo`. If a different server answers, you are on the wrong port or URL.

### Remove or rotate a client

Delete (or replace) its `MCP_TOKEN_<CLIENT>` and `MCP_TOOLS_<CLIENT>` lines in `.env`, then run `khipu setup-mcp-http`. The old token stops working as soon as the endpoint restarts.

## Notes per client

**Claude Desktop, Claude Code (same Mac).** Use stdio, above.

**Claude Code on another machine.** It supports remote servers with a static header:

```bash
claude mcp add --scope user --transport http khipuchat https://<machine>.<tailnet>.ts.net:8443/mcp \
  --header "Authorization: Bearer <token>"
```

Give it its own client name and token (for example `MCP_TOKEN_CLAUDE_LAPTOP`).

**Claude on the web and mobile (custom connectors).** These connect from Anthropic's cloud. At the time of writing their connector form takes a URL and optional OAuth settings, with no field for a static bearer header, so they cannot use this endpoint. Use Claude Desktop or Claude Code instead, or check the form again for a custom header option.

**Muse.ai.** Cloud client: follow the cloud checklist with `MCP_TOKEN_MUSE`. Confirm first that its connector settings accept a custom `Authorization` header (checklist step 1).

**Any other client.** Apply the decision table at the top: if it can start a local program, use stdio; if it is hosted, follow the cloud checklist and check step 1 before anything else.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `{"error":"invalid_token",...}` | Another server answered: wrong port or URL (for example a different MCP server on port 3000) | Use port 3335 locally, or the Funnel port you set up. KhipuChat answers `{"error":"unauthorized"}` for a bad token |
| `{"error":"unauthorized"}` (401) | Token missing, wrong, or not loaded | Check the header and the token; run `khipu setup-mcp-http` after editing `.env` |
| 403 | The client's `Origin` is not allowed | Add it to `MCP_ALLOWED_ORIGINS`, then `khipu setup-mcp-http` |
| 406 or 415 | Missing `Accept` or `Content-Type` header | Send both headers shown under [Verify](#verify) |
| A tool is missing from the client | It is not in `MCP_TOOLS_<CLIENT>` | Add it, then `khipu setup-mcp-http` |
| Public URL times out, local `curl http://127.0.0.1:3335/healthz` works | Tunnel down, Tailscale not running, or `serve` used instead of `funnel` | `tailscale funnel status` should show the port with "Funnel on" |
| Local health check fails too | Endpoint not running | `launchctl print gui/$(id -u)/com.khipuchat.mcp-http` and `tail ~/Library/Logs/khipuchat-mcp-http.log` |
| Works, then fails for hours | The Mac was asleep or off | Keep it awake, or run the endpoint on a server ([REMOTE-MCP.md](REMOTE-MCP.md#docker-compose)) |
