# Remote MCP endpoint

KhipuChat's MCP server normally runs over stdio: Claude Desktop (or another local client) starts `khipu mcp` itself and talks to it through a pipe. That only works for clients running on the same machine.

The remote MCP endpoint is an opt-in second mode. `khipu mcp --http` serves the same tools over MCP Streamable HTTP on its own port, so a cloud service (for example Muse.ai, or any hosted agent that supports remote MCP servers) can query your archive over the internet.

For a step-by-step checklist to add a new client (Muse.ai, Claude, others), see [CONNECT-CLIENTS.md](CONNECT-CLIENTS.md).

Use it when:

- a cloud client needs read access to your archive and cannot spawn a local process, and
- you are willing to publish one HTTPS URL through a tunnel (Tailscale Funnel or Cloudflare Tunnel).

If every client you use runs on your Mac, keep using stdio. Nothing about the stdio mode changes when the remote endpoint exists, and the remote endpoint never starts unless you pass `--http`.

What the endpoint does:

- Serves `POST /mcp` (MCP Streamable HTTP, stateless, JSON responses) and an unauthenticated `GET /healthz`.
- Requires a per-client bearer token on every request except `/healthz`.
- Limits each client to an optional allowlist of tools.
- Is read-only: it runs the same tool handlers as stdio and never modifies the archive.
- Writes one audit line per request to stderr.
- Listens on `127.0.0.1:3335` by default, with no TLS. TLS comes from the tunnel that publishes it.

## Generate a token

Each client gets its own random token. Tokens must be at least 32 characters, and two clients may not share a token.

```bash
openssl rand -hex 32
```

This prints 64 hex characters. Generate a new one for every client.

## Configure clients

A client is defined by one setting, `MCP_TOKEN_<CLIENT>`. `<CLIENT>` must be 1 to 32 characters of uppercase letters, digits, or underscores (for example `MUSE`, `AGENT_2`). The client's name in logs is `<CLIENT>` in lowercase (`muse`).

Add the settings to your `.env`:

```bash
# Muse.ai: limited to three tools
MCP_TOKEN_MUSE=<64-hex-character token>
MCP_TOOLS_MUSE=search_messages,list_chats,get_chat_summary

# Another client with access to every tool (no MCP_TOOLS_ setting)
MCP_TOKEN_AGENT=<another 64-hex-character token>
```

`MCP_TOOLS_<CLIENT>` is optional. When it is set, the client sees and can call only the listed tools (comma-separated). Empty entries, such as the one left by a trailing comma, are ignored. When the setting is absent, the client can use every tool. Available tool names:

| Tool | Notes |
|---|---|
| `list_chats` | Lists chats by recent activity |
| `find_chat_by_name` | Finds chats by name or username |
| `list_messages` | Lists messages in a chat or across the archive |
| `search_messages` | Full-text search |
| `get_chat_summary` | Stats and recent texts for one chat |
| `semantic_find_contacts` | Needs `khipu index` first |
| `semantic_search_messages` | Needs `khipu index` first |
| `get_image` | Returns the stored image bytes (base64) as well as its OCR text |

A remote client only sees `Tool failed` when an argument is refused, for example a date that is neither Unix seconds nor ISO 8601, or an unknown `type`.

Note that `get_image` sends the actual image files to the client. Leave it out of the allowlist unless the client really needs photos.

Startup fails (exit status 1, with a message naming the setting) when:

- no `MCP_TOKEN_<CLIENT>` is set,
- a client name is invalid,
- a token is shorter than 32 characters, or two clients share a token,
- an `MCP_TOOLS_<CLIENT>` contains no tool name (empty, or only commas and spaces), names an unknown tool, or has no matching `MCP_TOKEN_<CLIENT>`,
- `MCP_HTTP_PORT` is not an integer from 1 to 65535.

The stdio setting `MCP_SECRET` is not used by the remote endpoint.

### Token files (`_FILE`)

Instead of putting a token in the environment, you can set `MCP_TOKEN_<CLIENT>_FILE=/path/to/token`. The `khipu` command reads the file (one trailing newline is removed) before it starts the endpoint. Set the token or its `_FILE` setting, never both. An empty or unreadable file stops `khipu` with a message naming the setting.

`khipu` takes the `_FILE` setting from the process environment or from the `.env` of the current directory or of the project directory. Starting the endpoint another way (`npm run mcp -- --http`) does not resolve it, and startup fails:

```
Remote MCP: MCP_TOKEN_MUSE_FILE is set but its token was not loaded; start through the khipu CLI so secret files are resolved.
```

In compose, `.env` becomes the process environment of the container, and the token file must be mounted into the `mcp-http` service and be readable by uid 1000. See [using secret files with compose](DEPLOYMENT.md#using-secret-files-with-compose).

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `MCP_TOKEN_<CLIENT>` | none (at least one required) | Bearer token for one client; 32 characters minimum, unique per client |
| `MCP_TOKEN_<CLIENT>_FILE` | none | Path to a file holding the token, resolved when started through `khipu` |
| `MCP_TOOLS_<CLIENT>` | all tools | Comma-separated allowlist of tool names for that client |
| `MCP_HTTP_HOST` | `127.0.0.1` | Address to listen on. Keep the loopback default when publishing through a tunnel |
| `MCP_HTTP_PORT` | `3335` | Port to listen on (1 to 65535) |
| `MCP_ALLOWED_ORIGINS` | empty | Comma-separated list of allowed `Origin` values (for example `https://<client-host>`). Requests without an `Origin` header are allowed; requests with an `Origin` not in this list get 403 |

If `MCP_HTTP_HOST` is not a loopback address, the endpoint logs a warning at startup: it is then reachable from your network without TLS.

## Start the endpoint

```bash
khipu mcp --http
```

It uses the same archive as the stdio server. On startup it prints the listen URL and one line per client with its tool count (never a token):

```
remote MCP listening on http://127.0.0.1:3335/mcp
client=agent tools=8/8
client=muse tools=3/8
```

Ctrl+C (or SIGTERM) stops it gracefully: in-flight requests get up to 10 seconds to finish. If the port is already in use, it exits with status 1 and names the address.

Check it locally:

```bash
curl http://127.0.0.1:3335/healthz
# {"status":"ok"}
```

## Publish with Tailscale Funnel

Tailscale Funnel gives the endpoint a public HTTPS URL on your tailnet's domain (`https://<machine>.<tailnet>.ts.net`).

```bash
tailscale funnel --bg 3335
tailscale funnel status
```

`funnel status` shows the public URL and confirms it is marked as Funnel (public), not only Serve.

If port 443 is already published for something else, use another Funnel port (Funnel accepts only 443, 8443 and 10000): `tailscale funnel --bg --https=8443 http://127.0.0.1:3335`. The URL is then `https://<machine>.<tailnet>.ts.net:8443`. Settings made with `--bg` are saved by Tailscale and restored whenever it runs, so they do not need to be added to the launch agent.

Requirements:

- HTTPS certificates and MagicDNS must be enabled for the tailnet (admin console, DNS settings).
- Funnel must be allowed for the machine in the tailnet ACL policy (the `funnel` node attribute). The first `tailscale funnel` run prints a link to enable it if it is missing.

Why not Tailscale Serve? `tailscale serve` publishes the port only inside your tailnet. A cloud service is not a member of your tailnet, so it cannot reach a Serve URL at all. Only Funnel makes the URL reachable from the public internet.

To stop publishing: `tailscale funnel reset`.

## Publish with Cloudflare Tunnel

For a stable hostname on a domain you manage in Cloudflare, create a named tunnel:

```bash
cloudflared tunnel login
cloudflared tunnel create khipu-mcp
cloudflared tunnel route dns khipu-mcp <host>
```

Then add an ingress rule in `~/.cloudflared/config.yml` that sends the hostname to the local endpoint:

```yaml
tunnel: khipu-mcp
credentials-file: /Users/<you>/.cloudflared/<tunnel-id>.json

ingress:
  - hostname: <host>
    service: http://127.0.0.1:3335
  - service: http_status:404
```

Run it:

```bash
cloudflared tunnel run khipu-mcp
```

For a quick test without a domain, a temporary tunnel prints a random `https://<random>.trycloudflare.com` URL:

```bash
cloudflared tunnel --url http://127.0.0.1:3335
```

Quick tunnels change URL on every start, so use a named tunnel for a real client.

## Verify end to end

Run these against the public URL, not localhost, so the tunnel is part of the test. Replace `<host>` with your Funnel or Cloudflare hostname and `<token>` with one client's token.

Health (no token needed), expect 200:

```bash
curl -i https://<host>/healthz
# HTTP/2 200
# {"status":"ok"}
```

No token, expect 401:

```bash
curl -i -X POST https://<host>/mcp
# HTTP/2 401
# www-authenticate: Bearer
# {"error":"unauthorized"}
```

Valid token with an MCP `initialize` request, expect 200:

```bash
curl -i -X POST https://<host>/mcp \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0"}}}'
# HTTP/2 200
# {"result":{"protocolVersion":...,"serverInfo":{...}},"jsonrpc":"2.0","id":1}
```

To see which tools that client gets, send `{"jsonrpc":"2.0","id":2,"method":"tools/list"}` with the same headers. An allowlisted client lists only its allowed tools.

All three headers matter: the endpoint refuses a request without the `Accept` value above (406) or without a JSON `Content-Type` (415).

## Connect a cloud client

In the client's MCP or connector settings:

- Server URL: `https://<host>/mcp`
- Transport: Streamable HTTP (sometimes called "HTTP" or "remote MCP")
- Header: `Authorization: Bearer <token>`

The client must let you set a custom request header with a static bearer token. Connectors that only support OAuth sign-in are not supported: the endpoint has no OAuth flow.

For Muse.ai specifically, check in its connector settings that it accepts a custom `Authorization` header before you rely on it. If it only offers OAuth, it cannot connect to this endpoint.

If the client sends an `Origin` header (browser-based clients usually do), add that origin to `MCP_ALLOWED_ORIGINS` or its requests get 403.

## Run at login (macOS)

To keep the endpoint running without a terminal open, install it as a launch agent:

```bash
khipu setup-mcp-http
```

This installs `com.khipuchat.mcp-http` (`~/Library/LaunchAgents/com.khipuchat.mcp-http.plist`). It runs `khipu mcp --http` now and at each login, from the project directory that your `khipu` command belongs to, with the Node binary that ran the command (Node 24). If the endpoint exits with an error or is killed, launchd starts it again after at most 30 seconds. A clean stop (`launchctl bootout`, or logging out) is not restarted.

The agent reads its settings only from the project `.env` (and the token files it names). Variables set in your shell profile do not reach it, so `MCP_TOKEN_<CLIENT>`, `MCP_TOOLS_<CLIENT>` and the other settings must be in `.env`.

Before changing anything, the command checks that:

- this is macOS with Node 24, and `bin/khipu` and the `tsx` package exist,
- the `.env` settings are valid, with the same rules the endpoint applies at startup (at least one client, tokens of 32+ characters, known tool names, readable `_FILE` paths),
- nothing else is already serving the endpoint's port, such as a `khipu mcp --http` you started by hand.

If a check fails it lists the reasons, prints `Nothing was changed.` and exits 1. Otherwise it stops any previous agent, writes the definition, registers it, and waits up to 45 seconds for `/healthz` to answer. On success it prints the health URL, the client names, the process ID and the paths of the agent and its log:

```
Remote MCP endpoint is installed and running. It starts again at each login.
  Health:  http://127.0.0.1:3335/healthz
  Clients: muse
  Process: 90514
  ...
```

If the endpoint does not come up, it prints `Remote MCP agent setup failed at <stage>: <reason>` with the last log lines, and exits 1. The agent stays registered in that case: fix the cause, then run the command again.

**Run it again** after changing any `MCP_` setting in `.env` (including adding, rotating or revoking a token), after upgrading Node, or after moving the project directory. The endpoint reads its settings only when it starts.

**Check it.**

```bash
# "state = running" with a "pid =" line means the agent is up
launchctl print gui/$(id -u)/com.khipuchat.mcp-http

curl http://127.0.0.1:3335/healthz

# Startup lines, audit lines and errors
tail -f ~/Library/Logs/khipuchat-mcp-http.log
```

The log also holds the [audit lines](#audit-log). It is not rotated while the agent runs: when you run `khipu setup-mcp-http` and the log is over 10 MB, its newest lines are kept in `khipuchat-mcp-http.log.1` and the log starts empty.

If `.env` becomes invalid after installing, the endpoint exits at each start and launchd retries every 30 seconds, writing the error to the log each time. Fix `.env` and run `khipu setup-mcp-http`.

**Remove it.**

```bash
khipu setup-mcp-http --uninstall
```

This stops the endpoint and deletes the agent definition. Your `.env` and the log are left as they are.

**Keep the tunnel up too.** The agent runs only the endpoint. The tunnel must also start at login, or the cloud client still cannot reach it:

- Tailscale Funnel: `tailscale funnel --bg 3335` is remembered by Tailscale and comes back whenever Tailscale runs. Turn on "Launch at login" in the Tailscale app.
- Cloudflare Tunnel: install `cloudflared` as a service for your named tunnel (`sudo cloudflared service install` with the tunnel configured in `~/.cloudflared/config.yml`, see Cloudflare's documentation). A quick tunnel (`--url`) is not suitable: its URL changes on every start.

## Uptime

The endpoint is reachable only while the machine running `khipu mcp --http` is on, awake, and online, and while the tunnel is running. On a Mac that means the client gets errors whenever the Mac sleeps or is closed. Keep the Mac awake (for example with `caffeinate -s` while on power, or the Energy settings) if a client needs it during the day. Installing the [launch agent](#run-at-login-macos) brings the endpoint back after a restart or login, but it cannot answer while the Mac sleeps.

For always-on access, run the endpoint on a server with [Docker compose](#docker-compose). It then reads the server's own archive, which does not synchronize with the one on your Mac: platforms that run only on the Mac (iMessage, WhatsApp, Zalo, Facebook Messenger, Beeper-backed Signal) are not in it unless you move the Mac archive to the server (see [restoring or moving an archive](DEPLOYMENT.md#restoring-a-backup-or-moving-an-existing-archive)).

## Privacy and revocation

- Every configured client can read whatever its tools return. With no allowlist that is your whole archive: message text, contact names, chat lists, and (through `get_image`) stored photos. Those results leave your machine and are stored and processed under the client service's own policies.
- Prefer an allowlist (`MCP_TOOLS_<CLIENT>`) with only the tools the client needs.
- Tokens are credentials. Anyone holding a token has that client's access until the setting is removed. Keep tokens out of chats, issues, and screenshots, and never pass them in the URL (a query-string token is rejected and logged as an auth failure).
- To revoke a client: delete its `MCP_TOKEN_<CLIENT>` (and `MCP_TOOLS_<CLIENT>`) from `.env` and restart `khipu mcp --http`. To rotate, replace the token and restart. Changes take effect only on restart.
- To take the endpoint offline entirely, stop `khipu mcp --http` or the tunnel.

### Audit log

Every request writes one line to stderr, prefixed `[remote-mcp]`, with an ISO timestamp and `key=value` fields:

```
[remote-mcp] ts=2026-11-13T09:15:02.114Z client=muse op=initialize
[remote-mcp] ts=2026-11-13T09:15:02.380Z client=muse op=tools/list
[remote-mcp] ts=2026-11-13T09:15:03.021Z client=muse op=tools/call tool=search_messages outcome=ok ms=42
[remote-mcp] ts=2026-11-13T09:15:04.500Z client=muse op=tools/call tool=get_image outcome=denied ms=0
[remote-mcp] ts=2026-11-13T09:15:05.733Z client=agent op=tools/call tool=list_messages outcome=error ms=3
[remote-mcp] ts=2026-11-13T09:15:05.733Z client=agent op=tool-error tool=list_messages error=Error
[remote-mcp] ts=2026-11-13T09:16:10.002Z op=auth-failed reason=unknown-token method=POST path=/mcp addr=127.0.0.1
```

- `outcome` is `ok`, `denied` (tool not in the client's allowlist), or `error` (the tool failed).
- `tool-error` records only the error type name, never its message, because error messages can echo arguments.
- `auth-failed` `reason` is one of `origin`, `missing`, `malformed`, `unknown-token`, `query-token`. `path` never includes the query string.
- The log never contains tool arguments, tool results, message content, or tokens.

Behind a tunnel, `addr` is the caller's address taken from the `X-Forwarded-For` header, which is trusted only when the connection comes from loopback (where Tailscale Funnel and cloudflared connect from). A direct connection shows its socket address. In the compose service, connections reach the endpoint from the Docker network rather than from loopback, so `addr` shows a Docker network address, not the caller's.

## Troubleshooting

| Status | Body | Cause and fix |
|---|---|---|
| 401 | `{"error":"unauthorized"}` | Token missing, not `Authorization: Bearer <token>`, unknown, or sent in the query string. All cases get the same answer; the audit line's `reason` tells them apart. Check the header, and restart after editing `.env` |
| 403 | `{"error":"forbidden"}` | The request had an `Origin` header not listed in `MCP_ALLOWED_ORIGINS`. Add the client's origin (scheme and host, for example `https://<client-host>`) and restart |
| 406 | JSON-RPC error | The `Accept` header is missing or wrong. Send `Accept: application/json, text/event-stream` |
| 413 | `{"error":"payload too large"}` | Request body over 1 MiB. No tool ran |
| 415 | `{"error":"unsupported media type"}` | `Content-Type` is not `application/json` (or uses an unsupported charset or encoding) |
| 400 | `{"error":"bad request"}` | Body is not valid JSON |
| 405 | `{"error":"method not allowed"}` | `GET` or `DELETE /mcp`. The endpoint is stateless and accepts only `POST /mcp` |
| 404 | `{"error":"not found"}` | Wrong path. Use `/mcp` (and `/healthz` for health) |
| 503 | `{"status":"unavailable"}` | `/healthz` could not query the archive |

A tool outside the client's allowlist does not produce an HTTP error: the response is a JSON-RPC error "Tool not available". A tool that throws returns "Tool failed".

If the client cannot connect at all, check in order: `curl http://127.0.0.1:3335/healthz` on the Mac, then `curl https://<host>/healthz` from another network, then `tailscale funnel status` or the `cloudflared` logs.

## Docker compose

The repository's `docker-compose.yml` has an optional `mcp-http` service under the `remote-mcp` profile. It runs `khipu mcp --http`, publishes the port only on the host's loopback interface (`127.0.0.1:3335`), and is health-checked through `/healthz`. Set up the stack as in the [deployment guide](DEPLOYMENT.md#mcp-access), add your `MCP_TOKEN_<CLIENT>` settings to `.env`, then:

```bash
docker compose --profile remote-mcp up -d
docker compose --profile remote-mcp logs mcp-http
```

Publish it with Tailscale Funnel or Cloudflare Tunnel from the host exactly as above.

Differences from running it by hand:

- Compose sets `MCP_HTTP_HOST=0.0.0.0` and `MCP_HTTP_PORT=3335` for the service; values in `.env` have no effect. The startup warning about a non-loopback address is therefore expected: it refers to the address inside the container, which the published port needs. On the host the port stays on `127.0.0.1`.
- After changing a token or allowlist in `.env`, run `docker compose --profile remote-mcp up -d` again. `restart` does not apply the new values.
- To take the endpoint offline, run `docker compose --profile remote-mcp stop mcp-http`.

The ingress never exposes MCP. The remote endpoint is always its own process on its own port.
