# Technology Stack

## Architecture

Single Node.js process per role (MCP server, web server, ingress, sync daemon, one-shot scripts). All persistent state lives in one SQLite file (`khipuchat.db`). Platform adapters are isolated scripts that call shared `src/db.ts` functions: they never touch the schema directly.

## Core Technologies

- **Language**: TypeScript 5, strict mode, `noImplicitAny`
- **Runtime**: Node.js 24 (exact, pinned via `package.json#engines` `>=24 <25`, `.nvmrc`, and `.npmrc` `engine-strict=true`), executed with `tsx` (no build step in development). The pin exists because `better-sqlite3-multiple-ciphers` is a native module built against a specific Node ABI.
- **Database**: `better-sqlite3-multiple-ciphers` — synchronous SQLite with optional SQLCipher encryption; all DB operations are synchronous by design
- **MCP**: `@modelcontextprotocol/sdk`: stdio by default; opt-in Streamable HTTP mode via `khipu mcp --http` (remote-mcp): one bearer token per client (`MCP_TOKEN_<CLIENT>`), binds loopback by default (`127.0.0.1:3335`), published to cloud clients only via Tailscale Funnel or Cloudflare Tunnel. Never mounted on the ingress.
- **Embeddings**: `@huggingface/transformers` with local ONNX model (all-MiniLM-L6-v2) + `sqlite-vec` for vector similarity search
- **LLM layer**: `src/llm-*.ts`, one client over two transports (Ollama, OpenAI-compatible), configured with `KHIPU_LLM_*`; used by `khipu ask` and triage
- **Web server**: Express 5 serving plain HTML (no frontend framework)
- **Testing**: Vitest 5 with `--pool=forks --maxWorkers=1` (one test file at a time, each isolated)

## Key Libraries

| Library | Role |
|---|---|
| `better-sqlite3-multiple-ciphers` | SQLite driver (sync, optional encryption) |
| `sqlite-vec` | Vector extension loaded at runtime into SQLite |
| `@modelcontextprotocol/sdk` | MCP server/tool registration |
| `@huggingface/transformers` | Local ONNX inference for embeddings |
| `telegram` | Telegram MTProto client |
| `whatsapp-web.js` | WhatsApp QR-code session client |
| `imapflow` | IMAP email sync |
| `zca-js` | Zalo personal QR-code session (live capture, recent-window backfill, profile lookup to name uid-named DMs; the lookup response shape is unverified against a live account) |
| `ollama` | Local LLM transport of the LLM layer (`src/llm-ollama.ts`); the OpenAI-compatible transport uses `fetch`, no SDK |
| `unzipper` | Reads zip exports in place, entry by entry, never extracting them (`src/platforms/facebook/export/source.ts`); typings in `src/types/unzipper.d.ts` |
| `tesseract.js` | Local OCR for image messages (singleton worker, never throws to caller) |
| `@beeper/desktop-api` | Signal sync via Beeper Desktop local API (`http://localhost:23373`); requires `BEEPER_ACCESS_TOKEN`. Default Signal and Facebook Messenger backend |
| _(none)_ | Slack and Discord adapters call REST APIs directly via `globalThis.fetch`; no third-party SDK needed |
| `fbbridge` (`tools/fbbridge`, Go, AGPL-3.0) | Beeper-free Facebook Messenger live capture (`FACEBOOK_BACKEND=direct`): a separate program built from source with `tools/fbbridge/build.sh` (needs Go), on mautrix-meta's messagix plus whatsmeow for E2EE chats. Read-only; appends rotated spool segments (`spool/`, deleted once ingested) in a per-account state folder that `src/platforms/facebook/direct/` ingests. Never vendored into the TS process. Sign in with `khipu facebook login --cookies <file>`; launchd agent from `khipu facebook agent-plist`. Facebook's own exports import through `khipu import facebook-export` (`src/platforms/facebook/export/`, uses `unzipper`). See `.kiro/specs/facebook-direct/`. |
| `signal-cli` (external, GPLv3) | Beeper-free Signal backend (`SIGNAL_BACKEND=cli`): separate process driven over its JSON-RPC daemon socket, never vendored/linked. Install via `brew install signal-cli`. Daemon runs as a launchd user agent: `~/Library/LaunchAgents/com.khipuchat.signal-cli-daemon.plist` (socket at `~/.local/share/signal-cli/socket`, logs at `~/Library/Logs/signal-cli/daemon.log`), and must run with `--receive-mode=manual`: in the default mode it takes messages between two polls and they never reach the archive (the sync then fails and names the option). `khipu import signal-daemon-log` recovers messages from that log (`src/platforms/signal/log-import/`, plain-text format of 0.14.11). Link once with `SIGNAL_BACKEND=cli khipu sync signal --link`: scan the QR via Signal's **Link new device** screen specifically (a generic QR scanner will not work). See `.kiro/specs/signal-direct/`. |
| Zalo PC (external, official desktop app) | One-shot DM history import (`khipu import zalo-history`, macOS only). Not vendored or linked: the importer quits Zalo PC, relaunches it hidden (`open -g -j`) with `--remote-debugging-port` on a random loopback port, reads its renderer message store over CDP with Node 24's built-in `WebSocket`/`fetch` (no extra package), then quits and reopens it normally (`open -g`). Depends on undocumented internals (webpack module `XS0u`), verified on Zalo PC 26.11.10. Waits up to 3 minutes for the store (first launch after an app update is slow) and never requires the module before the app has loaded it, which would leave it empty for the page session; this wait is not yet verified against a real Zalo PC. Account links in `./.zalo_uids.json`. See `.kiro/specs/zalo-full-history/`. |

## Development Standards

### Type Safety
TypeScript strict mode. No `any`. DB row types are typed interfaces in `src/db.ts`. Platform type is defined in `src/platforms/types.ts`: `BuiltinPlatform` is the union of the `BUILTIN_PLATFORMS` list, `PluginPlatform` is a branded string for a platform added by a plugin, and `Platform` is either. Tables keyed by platform (capabilities, triage `platform:` rules, notify `open_links`) use `BuiltinPlatform`; code that must also handle plugins asks the platform registry in `src/plugins/platform-registry.ts`.

### Code Quality
No linter configured; rely on TypeScript strict mode. Target source files under 200 lines; about 30 files currently exceed this (khipu.ts, db.ts, vec-db.ts, cli.ts, query-handlers.ts, index-embeddings.ts and others) and are candidates for extraction when they grow further. `npm run typecheck` must stay clean; CI does not run it, so run it by hand.

### Testing
Vitest. Tests use `:memory:` SQLite database (real DB, not mocked). Test files live in `tests/`. Test data is synthetic: the repo is public, so no real export, message, name or id is ever committed. Run the suite with `npm test` under Node 24: a plain `npx vitest run` skips the single-fork setting and fails unrelated DB and spawn tests.

Tests never touch the real launch agent or sync log: OS calls (command runner, paths, limits) are injected, and process behaviour is tested with real child processes from `tests/fixtures/`.

Surface-parity tests (`surface-e2e.test.ts`, `query-parity.test.ts`) seed a shared `:memory:` DB and run the same queries through all three surfaces (MCP handlers, CLI helpers, web routes) to verify agent-native parity. These are the canonical integration tests for filter and search correctness.

## Deployment

### Docker
Two-stage build on `node:24-bookworm-slim` (Debian slim, glibc: onnxruntime-node and sqlite-vec ship no musl builds), for `linux/amd64` and `linux/arm64`. The runtime image runs as uid 1000 (`node`), sets the server deployment profile, has `khipu` on PATH, and its default `CMD` is `khipu mcp` (stdio MCP server).

`docker-compose.yml` defines four services sharing one `khipu-data` volume at `/app/data` (`KHIPU_DB_PATH=/app/data/khipuchat.db`, `MEDIA_DIR=/app/data/media`) and a `model-cache` volume for the embedding model:
- `sync` (`khipu sync all`, the long-running daemon)
- `web` (`khipu web`, published on `127.0.0.1:3333`)
- `ingress` (`khipu ingress`, published on `127.0.0.1:3334`)
- `mcp-http` (`khipu mcp --http`, opt-in profile `remote-mcp`, published on `127.0.0.1:3335`)

Server setup, secrets (`<NAME>_FILE`), the database key, the account registry and backups are documented in `docs/DEPLOYMENT.md`.

Claude Desktop can connect via stdio with:
```bash
docker compose run --rm -T sync khipu mcp
```

### CI/CD (GitHub Actions)
- `ci.yml`: triggers on push/PR to `master` and `main`; Node 24 (`npm ci`, `npm test`), then a `docker-image` job that builds the image, cross-builds for `linux/arm64`, loads the native modules inside the image and smoke-tests the ingress health check
- `release.yml`: triggers on `v*` tags; multi-arch build (`linux/amd64,linux/arm64`) via QEMU + Buildx; pushes to `ghcr.io` using `GITHUB_TOKEN` only (no manual secrets); tags image with version + `latest`

## Common Commands

After `npm link` (or `npm install -g .`), the `khipu` binary is the primary entry point:

```bash
# Run MCP server
khipu mcp

# Sync all platforms (serial)
khipu sync                 # incremental by default; pass --force for full re-read + reindex

# Sync a single platform
khipu sync telegram
khipu sync imessage
# (same pattern: discord, slack, email, whatsapp, signal, facebook, zalo)
khipu sync <platform>@<account>   # one configured account

# One-shot history import (zalo-history: macOS only)
khipu import zalo-history
khipu import signal-daemon-log --dry-run   # messages a signal-cli daemon logged
khipu import facebook-export <folder|zip...>

# Health check (read-only)
khipu doctor

# Ask an LLM (local Ollama by default)
khipu ask "<question>"

# Rebuild embeddings index
khipu index

# Web UI
khipu web

# Query (forwarded to src/cli.ts)
khipu <cli-args>

# Setup
khipu setup-claude         # configure Claude Desktop MCP entry
khipu setup-sync           # install (or repair) the macOS background sync agent
khipu setup-env            # interactively fill missing .env credentials (thin wrapper over scripts/setup-env.sh)

# Tests
npm test
```

`npm run <script>` equivalents remain available for development (e.g. `npm run sync`, `npm run mcp`); `khipu` is preferred for production/Docker use.

## Key Technical Decisions

- **Platform plugins are local and trusted**: an operator lists plugin folders in `khipu.plugins.json`; khipuchat never downloads them, loads them only on a local install (the server profile ignores them), skips a plugin that fails to load with a warning, and runs plugin code only in sync paths (never in MCP or the web UI). See `docs/PLUGINS.md`
- **Synchronous DB**: `better-sqlite3` keeps sync semantics simple; no async/await in DB layer
- **One tool registry**: `src/tool-registry.ts` (`TOOL_DEFINITIONS` + `dispatchTool`) is shared by stdio MCP, remote MCP, and `khipu ask`, so a tool is defined once
- **`.env` loading is per entry point**: there is no global loader. The `khipu` router passes only secret settings from `.env` to its child (and resolves `<NAME>_FILE`). Some entry points import `dotenv` and others do not (`khipu web` and stdio `khipu mcp` do not), so a new entry point that needs credentials must load `.env` explicitly: `import 'dotenv/config'`, or `loadProjectEnv` from `src/project-env.ts`. Import `src/db-path.ts` above dotenv, so that a run-directory `.env` cannot redirect the archive. The `khipu sync` status view reads `.env` from the run directory and only fills keys that are not already set
- **Inspection commands do not write**: a command that only reports on the archive opens it through `src/db-readonly.ts`, not `initDb`, and its error text never includes secrets, file content or driver messages
- **Background sync is supervised, not restarted by launchd**: launchd starts a shell guard, then a supervisor, which runs `src/watch.ts` as its only child and owns the restart limit and log rotation. This prevents endless crash loops and unbounded logs. The agent records absolute Node and project paths, so it is reinstalled after either changes.
- **A platform failure must not stop the daemon**: errors inside an adapter's sync methods are thrown, not turned into `process.exit`; only the entry point exits. A missing credential is a `MissingCredentialsError` (`src/platforms/missing-credentials.ts`). A chat that keeps failing is quarantined (`src/platforms/chat-quarantine.ts`) so it does not hold back the account's sync time.
- **Commands end naturally**: a one-shot command returns its exit code through `runCli` (`src/cli-exit.ts`), and the daemon ends through `src/daemon-exit.ts`, so the archive is closed and output is written. Servers do not use `runCli`
- **New messages are events**: the shared insert stores a message and appends one event in the same transaction. The origin is `live` for a daemon incremental sync and `backfill` for everything else, importers included; only live events reach triage. Consumers read through `src/event-bus.ts` (at-least-once, own cursor)
- **Outbound content is opt-in per flow**: a cloud LLM needs `KHIPU_LLM_ALLOW_CLOUD`, enforced in one place (`src/llm-client.ts`); notifications and actions do nothing until configured
- **Output privacy**: logs, errors and importer summaries give counts and local ids, never message text, names, platform ids or secrets. **Drift**: the Telegram adapter still logs chat names
- **No build step**: `tsx` runs TypeScript directly; there is no `dist/` output, Docker runs `tsx` too
- **Local embeddings**: No external API calls for semantic search; model downloaded once at runtime
- **stdio MCP by default**: Claude Desktop spawns the MCP process; no HTTP server needed for local LLM access. Remote clients use the separate opt-in `khipu mcp --http` process (remote-mcp).
- **Encryption optional**: `DB_KEY` env var enables SQLCipher; omitting it leaves plain SQLite
- **Web basic-auth optional**: `WEB_USER` + `WEB_PASS` env vars, when both set, enable HTTP Basic Auth on every route (the HTML page and unknown paths included); omitting them leaves the web UI open, and it then listens on loopback only (a non-loopback `WEB_HOST` requires both)
- **MCP bearer token optional**: `MCP_SECRET` env var enables Bearer token auth on every MCP tool call (checked via `_meta.authorization`); omitting it leaves stdio MCP open (stdio is local by default; the remote `--http` mode ignores `MCP_SECRET` and always requires per-client `MCP_TOKEN_<CLIENT>` bearer tokens)
- **Incremental sync**: `sync_state` table tracks last successful sync per (platform, account); `runPlatformSync` in `sync-runner.ts` chooses incremental vs full mode; `--force` triggers full re-read + FTS + embeddings rebuild. All adapters delegate to this shared runner.
- **Media fields**: `messages` schema includes `media_file_path`, `media_url`, `media_width`, `media_height` columns (nullable) for image and media messages; added via migration using `columnExists` from `src/db-migrations.ts`.
- **Multi-account**: `khipu.config.json` is the canonical account registry (optional). When absent, the system falls back to legacy single-account env-var resolution. The `account` column on messages/chats distinguishes accounts within a platform.

_updated_at: 2026-12-30 (sync: LLM layer, events, outbound opt-in, output privacy, exit handling, zip reading; removed the `process.exit` drift, now fixed). Before that: 2026-12-12 (Docker and CI sections match the cloud-deployment image, compose services and CI; sync: Zalo and Ollama libraries, tool registry, .env loading, Docker/CI drift, planned compose service; sync agent supervision, adapter error rule, test conventions; read-only inspection commands; Zalo profile lookup; Zalo PC store wait)_
