# Project Structure

## Organization Philosophy

Flat top-level `src/` with platform adapters isolated under `src/platforms/<name>/`. Shared infrastructure (DB, embeddings, MCP, web) lives directly in `src/`. A feature large enough to need several modules gets its own directory (`src/web/`, `src/remote-mcp/`, `src/sync-agent/`, `src/platforms/zalo/history/`).

## Directory Patterns

### Platform Adapters
**Location**: `src/platforms/<name>/`
**Purpose**: All code specific to one messaging platform
**Pattern**: Each adapter has at minimum a `sync.ts` (the runnable sync script). Complex platforms add `client.ts` (API wrapper), `contacts.ts` (contact resolution), or `image-meta.ts` (media metadata extraction from platform-specific formats). The adapter exports an object implementing `PlatformAdapter` from `src/platforms/types.ts`; the factory function that constructs it from credentials implements `AdapterFactory` (also from `types.ts`). Each `sync.ts` entry point calls `runSyncEntrypoint(platform, factory, db, argv)`, which iterates configured accounts (or the one named by `--account`) and runs `runPlatformSync` for each.

**`PlatformAdapter` interface** (from `src/platforms/types.ts`):
- `readonly platform: Platform` — identifies the platform
- `readonly account: string` — identifies the account within the platform
- `runBackfill(db)` — full re-read of all history; always required
- `startListener(db)` — begin continuous watching (called by the watch daemon)
- `syncIncremental?(db, since)` — optional; if present, called instead of `runBackfill` when incremental mode is active and `since` is known
**Implemented**: telegram, imessage, discord, slack, email, whatsapp, signal, facebook, zalo (`PLATFORMS` in `src/sync-all.ts`)
**Alternate backends**: one platform may offer several factories behind a selector (`signal/backend.ts`, `SIGNAL_BACKEND`, whose cli backend adds `khipu import signal-daemon-log`; `facebook/backend.ts`, `FACEBOOK_BACKEND`, whose direct backend ingests the `fbbridge` spool and adds `khipu import facebook-export`); both emit the same `platform` value so query surfaces do not change
**One-shot importers**: history recovery that is not continuous sync lives in a subdirectory (`zalo/history/`), runs via `khipu import <target>`, and is not a `PlatformAdapter`
**Client port and pure modules** (see `zalo/`): an unofficial library sits behind a narrow, mockable interface in `client.ts`; response parsing and row mapping are pure modules (`user-info.ts`, `mapping.ts`) so tests never load the library
**Waiting on an external app** (see `zalo/history/`): the generic bounded wait (time, pacing, progress, abort) is separate from the pure readiness check and its classification (`ready-wait.ts`, `store-probe.ts`). A readiness check only observes and must not change the other app's state. "Not ready in time" and "unrecognised version" are different errors with different messages
**Best-effort enrichment**: extra work on synced data (e.g. Zalo name lookup, `name-step.ts`) runs inside the sync, never fails it, paces its requests, and logs counts and local ids only (no uids or names)
**Chat names**: `upsertChat` overwrites `name`, so an adapter must not pass a placeholder (bare ID) or the user's own sender name over a stored real name (see `chooseChatName` in `zalo/names.ts`)
**Example**: `src/platforms/telegram/sync.ts`, `src/platforms/discord/sync.ts`

### Platform Plugins
**Location**: `src/plugins/`
**Purpose**: Load operator-listed plugin folders that add a platform at run time, without a code change (see `docs/PLUGINS.md`)
**Key files**:
- `src/plugins/contract.ts`: the versioned plugin contract (`KhipuPlugin`, `PluginAdapter`, `PluginArchive`); imports nothing, so plugins can depend on it alone. Any shape change needs a new `PLUGIN_API_VERSION`
- `src/plugins/plugin-list-file.ts`: reads `khipu.plugins.json` (beside the archive, or `KHIPU_PLUGINS_CONFIG`)
- `src/plugins/loader.ts`: requires each listed folder and validates it; a failing plugin becomes a skip with a reason, never a crash. Requires nothing under the server deployment profile
- `src/plugins/platform-registry.ts`: built-in plus loaded plugin platform names; the single place callers ask "which platforms exist"
- `src/plugins/adapter-wrapper.ts`: turns a plugin into a `PlatformAdapter` whose archive writes are bound to (platform, account) and to the current sync call
- `src/plugins/sync-entry.ts` and `src/plugins/daemon-adapters.ts`: the `khipu sync <plugin>` child process and the daemon's plugin adapters
**Pattern**: Plugins take part in sync only. MCP and the web UI read what they wrote and run no plugin code. Triage `platform:` rules and notify `open_links` stay built-in only. Test plugins live under `tests/fixtures/plugins/`

### Shared Infrastructure
**Location**: `src/`
**Purpose**: Core modules consumed by adapters and surfaces
**Key files**:
- `src/db.ts` — schema, all exported DB functions (the only entry point adapters may call)
- `src/db-migrations.ts` — migration helpers and `columnExists` utilities extracted from `db.ts`
- `src/db-readonly.ts` — read-only archive reader for commands that only inspect: never creates or migrates the database, and reports failures as fixed, value-free messages
- `src/account-registry.ts` — loads `khipu.config.json`; exposes `AccountRegistry` with `listAccounts(platform)` and `credentialsFor(platform, account)`; falls back to legacy env-var resolution when no config file is present
- `src/query-handlers.ts` — shared query/search logic (temporal filter parsing, semantic search orchestration) shared by MCP and CLI surfaces
- `src/mcp.ts` — stdio MCP server and entry point (`--http` selects remote mode)
- `src/tool-registry.ts` — MCP tool definitions, dispatch, and result formatting shared by stdio MCP, remote MCP, and `ask.ts`
- `src/ask.ts` — `khipu ask`: Ollama tool-call loop over the tool registry
- `src/cli.ts` — CLI entry point
- `src/embeddings.ts` — embedding generation helpers
- `src/index-embeddings.ts` — runnable script to build/rebuild the embeddings index; exports `rebuildEmbeddings(platform?)` for programmatic use
- `src/vec-db.ts` — sqlite-vec schema and vector search queries
- `src/config.ts` — environment and configuration loading
- `src/setup-claude.ts` — writes the MCP entry into Claude Desktop's config JSON; entry point for `npm run setup-claude`
- `src/khipu.ts` — command router for the `khipu` global binary; maps subcommands (`sync`, `mcp`, `web`, `index`, `setup-claude`, `setup-sync`, `list`) to the appropriate `tsx` script, and forwards query subcommands to `src/cli.ts`; exports `resolveCommand` and `ResolveDeps` interface for unit testing (dependency injection allows tests to supply a fake account registry without touching the filesystem)
- `src/cli-filters.ts` — shared CLI filter parsing (platform, date range, account, type) producing `QueryFilters`; used by `cli.ts` and `khipu-list.ts`
- `src/khipu-list.ts` — runnable entry point for `khipu list`; delegates to `query-handlers.ts` to list chats, messages, or accounts
- `src/khipu-sync-status.ts` — runnable entry point for `khipu sync` (status view); loads the run directory's `.env` and account registry, then prints per-platform/account freshness through `db-readonly.ts`: the recorded sync time, else the newest message (labelled as such), else "never"

### Media Infrastructure
**Location**: `src/` (shared) + platform-specific helpers under `src/platforms/<name>/`
**Purpose**: Shared image storage, OCR, and MCP retrieval established by telegram-image-sync; reusable by future platforms
**Key files**:
- `src/media-storage.ts` — file path convention (`<MEDIA_DIR>/<platform>/<chatId>/<externalId>.<ext>`) + `storeMedia()`; idempotent, no DB contact
- `src/ocr.ts` — tesseract.js singleton worker; `extractText(Buffer|string)` never throws (returns null on failure); `terminateOcr()` for process shutdown
- `src/image-handlers.ts` — MCP `get_image` tool handler; returns `GetImageResult`, a discriminated union on `file_available` (`GetImageResultAvailable` with base64 content vs `GetImageResultUnavailable` with error string); validates `type === 'image'` before file access; both arms carry `ocr_text`
- `src/platforms/telegram/image-sync.ts` — Telegram-specific: downloads photo messages via GramJS `client.downloadMedia()`, stores via `storeMedia`, runs OCR, writes `media_file_path` + `ocr_text` back to DB
- `src/platforms/signal/image-sync.ts` — Signal-specific: fetches attachments via Beeper's attachment API, stores via `storeMedia`, runs OCR; follows same interface as telegram image-sync

**Pattern**: Platform image handling:
- **Remote images** (Telegram, Signal): implement `image-sync.ts` — downloads from API, calls `storeMedia`, runs OCR
- **Contact resolution** (iMessage): implement `contacts.ts` — resolves opaque platform IDs to display names

### Sync Infrastructure
**Location**: `src/`
**Purpose**: Shared sync orchestration used by all platform adapters

- `src/sync-runner.ts` — exports `runPlatformSync(adapter, db, argv)` and `parseSyncArgs(argv)`; handles `sync_state` tracking, incremental vs full-backfill mode selection, FTS + embedding rebuild after sync
- `src/sync-all.ts` — serial orchestrator that spawns every platform's `sync.ts` in order; forwards `--force`/`--backfill` flags; entry point for `npm run sync`
- `src/setup-sync.ts` — installer for the macOS LaunchAgent (`com.khipuchat.sync`): preflight, replace the old agent, verify the daemon started; entry point for `khipu setup-sync`
- `src/sync-agent/` — the agent's building blocks, one concern per module (settings, plist, preflight, launchctl, log files, restart policy, supervisor). `settings.ts` is the only source for the label, limits and paths; decisions (restart policy, preflight) are separated from I/O
- `src/watch.ts` — continuous-poll daemon; iterates all configured platforms in a loop (sync => index => wait); per-platform interval configurable via `WATCH_INTERVAL_<PLATFORM>_MS` env var (default 5 min); skips platforms whose credentials are absent; used by `khipu sync all`

**Pattern**: Adapter methods throw on failure so the daemon can log it and continue with other platforms; they do not call `process.exit`.

**Pattern**: Every platform adapter goes through `sync-runner.ts` (`runSyncEntrypoint` / `runPlatformSync`) rather than implementing sync state logic directly. Incremental mode reads `sync_state` (keyed by platform and account) to fetch only messages newer than last sync. `--force` flag triggers a full re-read + FTS + embeddings rebuild.

### Web UI
**Location**: `src/web/`
**Purpose**: Express server + server-side HTML rendering
**Pattern**: `server.ts` exports `createApp()` (builds and returns the Express app) and `startServer(app, host?, port?)` (binds it; defaults to `127.0.0.1:3333`). Routes are registered in `routes.ts`. UI is plain HTML strings assembled in `ui.ts` / `ui-scroll.ts` / `ui-chats.ts`. `icons.ts` provides SVG icon helpers (simple-icons). `ui-chats.ts` handles chat list rendering with multi-account filter UI. No client-side framework.

**Parity mechanism**: `routes.ts` calls exported handler functions from `mcp.ts` directly (`handleListChats`, `handleSearchMessages`, `handleListMessages`). This is how agent-native parity is enforced at the code level: the same logic runs for MCP tools and web API routes.

### Remote MCP
**Location**: `src/remote-mcp/`
**Purpose**: Streamable HTTP endpoint for cloud clients, run as its own process
**Pattern**: One module per concern (config, auth, audit, session, app, runner). Dependencies are injected so each is testable alone. It reuses the tool registry and never defines tools of its own.

### Binary Entry Point
**Location**: `bin/khipu`
**Purpose**: Executable Node.js shim registered in `package.json#bin`; resolves and spawns `tsx src/khipu.ts`; propagates child exit code. After `npm link`, `khipu` is on PATH for both local dev and Docker.

### Scripts
**Location**: `scripts/`
**Purpose**: Platform-specific setup helpers that can't be expressed as npm scripts
**Pattern**: Shell scripts and compiled helpers for one-time or privileged setup operations. `scripts/setup-env.sh` owns the interactive `.env` credential wizard (prompts, merge logic); `src/setup-env.ts` is a thin `khipu setup-env` CLI wrapper that spawns it and forwards the exit code — no `.env` I/O lives in the TypeScript layer.

### CI/CD Workflows
**Location**: `.github/workflows/`
**Files**: `ci.yml` (test gate on push/PR to main), `release.yml` (multi-arch Docker image on `v*` tags)

### Documentation Assets
**Location**: `docs/`
**Purpose**: Operator guides (`TOKENS.md`, `REMOTE-MCP.md`, `PLUGINS.md`, and others) and README assets

### Tests
**Location**: `tests/`
**Purpose**: Vitest test files, flat, named `<feature>.test.ts` (multi-module features share a prefix: `remote-mcp-*`, `zalo-history-*`); use `:memory:` SQLite, not mocks

## Naming Conventions

- **Files**: `kebab-case.ts` (e.g., `vec-db.ts`, `setup-claude.ts`)
- **Interfaces/Types**: PascalCase (e.g., `PlatformAdapter`, `Chat`, `Message`)
- **Functions**: camelCase
- **Platform names**: lowercase strings. Built-in names come from `BUILTIN_PLATFORMS` (`BuiltinPlatform`); plugin names match `^[a-z][a-z0-9-]*$` and are branded `PluginPlatform`; `Platform` is either

## Code Organization Principles

- Adapters call `db.ts` exports only — never import from other adapter directories
- `src/db.ts` is the shared seam: schema changes here propagate everywhere
- `src/platforms/types.ts` is the adapter contract: `PlatformAdapter` interface changes require all adapters to be updated
- MCP is the query reference implementation: new filter/search capabilities land first as a handler in `src/query-handlers.ts` plus its definition in `src/tool-registry.ts` (`mcp.ts` re-exports handlers for the web routes)
- 200-line file limit: if a file grows past this, extract a helper module

_updated_at: 2026-12-04 (sync: tool registry, ask, remote-mcp, zalo history, sync entry pattern, Facebook/Zalo; sync-agent; read-only status; adapter client port, enrichment and chat name patterns; external app wait pattern)_
