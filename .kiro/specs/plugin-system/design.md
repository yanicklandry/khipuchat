# Design Document: plugin-system

## Overview
**Purpose**: This feature lets an operator add a messaging platform to khipuchat from a local folder, without changing the khipuchat repo. The first consumer is a private WeChat plugin, built in its own spec in `khipuchat-wechat`.

**Users**: the khipuchat owner and trusted collaborators list plugin folders in `khipu.plugins.json`; plugin authors write a folder that exports one plugin object.

**Impact**: the closed `Platform` union becomes "built-in platforms plus loaded plugin platforms". Sync, sync all, the daemon, sync status, doctor and CLI platform filters learn about plugin platforms through one platform registry. MCP, the web UI and the database already pass platform names through and need no plugin code.

### Goals
- A plugin folder listed in `khipu.plugins.json` syncs through every existing sync path with no khipuchat code change.
- A broken plugin never stops built-in platforms.
- Plugins depend on one small, versioned contract and import no khipuchat file.

### Non-Goals
- Installing, downloading or updating plugins; plugin registries.
- Sandboxing; plugins are trusted in-process code.
- Loading plugins in the server (Docker) deployment.
- Plugin-provided MCP tools, CLI commands, web pages, or `khipu import` importers.
- Plugin platforms in triage rules (`platform:` field) and notify `open_links` (follow-up; done 2026-12-18, see Implementation Notes).
- The WeChat plugin itself.

## Boundary Commitments

### This Spec Owns
- The plugin contract (`src/plugins/contract.ts`) and its version number.
- Reading and validating `khipu.plugins.json`.
- Loading plugin folders and recording load results (loaded or skipped with a reason).
- The platform registry: the single answer to "which platforms exist, what does each need, is it configured, how is its adapter built".
- Wrapping a plugin adapter into the internal `PlatformAdapter`, with archive operations bound to the open database.
- The generic plugin sync entry script.
- Changes in sync-all, the daemon, `khipu sync` dispatch, sync status, doctor and CLI filters so they consult the registry.
- The doctor plugin check, operator and author docs, and the test plugin fixtures.

### Out of Boundary
- Any plugin's own platform logic, setup and credentials (owned by each plugin).
- The WeChat plugin (`khipuchat-wechat` spec).
- MCP tool schemas, query handlers, web routes and the DB schema (already platform-agnostic; unchanged).
- Triage rule parsing and notify config parsing (stay built-in only; widened to plugin ids by the 2026-12-18 follow-up, see Implementation Notes).
- Docker image and compose files (plugins are ignored under the server profile; no image change).

### Allowed Dependencies
- `src/plugins/*` may import: `src/platforms/types.ts`, `src/db.ts` (chat upsert, `Message`, `Chat` types), `src/message-insert.ts`, `src/db-path.ts` (`resolveDataFile`), `src/deployment.ts`, `src/account-registry.ts` (types only).
- `src/plugins/contract.ts` imports nothing (it is the file plugin authors read or copy).
- Existing modules may import `src/plugins/platform-registry.ts`. They must not import `loader.ts` directly.
- Plugins import nothing from khipuchat at runtime; `import type` from `contract.ts` is allowed.

### Revalidation Triggers
- Any change to `contract.ts` shapes, or to `PLUGIN_API_VERSION` / `SUPPORTED_PLUGIN_API_VERSIONS`.
- Changes to `Message` or `Chat` fields exposed through `PluginArchive`.
- Changes to sync-runner account handling (`runSyncEntrypoint`) or `PlatformAdapter`.
- Changes to the plugin list file name, location or format.

## Architecture

### Existing Architecture Analysis
- Each built-in platform has `src/platforms/<p>/sync.ts`, run as a child process by sync-all and by `khipu sync <p>`; the daemon (`watch.ts`) builds adapters in-process from `ADAPTER_FACTORIES`.
- `platform-capabilities.ts` gates platforms by host requirement and configuration; it must not import adapters (import-cycle rule in its header).
- Closed tables: `PLATFORMS`, `ADAPTER_FACTORIES`, `PLATFORM_REQUIREMENTS`, `LOCAL_ONLY_PLATFORMS`, `LEGACY_ENV_VARS`. Runtime rejects: `khipu.ts` sync dispatch, `cli-filters.ts`, doctor's known-key warning.
- DB columns are plain `TEXT`; MCP schema has no platform enum; the web UI has an open icon map with a first-letter fallback.

### Architecture Pattern & Boundary Map

```mermaid
graph TB
    PluginsFile[khipu plugins json] --> PluginList
    PluginList --> Loader
    PluginFolder[Plugin folder] --> Loader
    Loader --> Registry[Platform registry]
    Builtins[Built-in tables] --> Registry
    Registry --> Capabilities[Platform capabilities]
    Registry --> SyncAll
    Registry --> Daemon[Watch daemon]
    Registry --> KhipuCli[khipu sync dispatch]
    Registry --> SyncStatus
    Registry --> Doctor
    Registry --> CliFilters
    SyncAll --> SyncEntry[Plugin sync entry]
    KhipuCli --> SyncEntry
    SyncEntry --> Registry
    SyncEntry --> Wrapper[Adapter wrapper]
    Daemon --> Wrapper
    Wrapper --> Archive[Archive DB]
    Mcp[MCP and web UI] --> Archive
```

**Architecture Integration**:
- Selected pattern: host-bound plugin contract. A plugin returns a `PluginAdapter`; khipuchat wraps it into a `PlatformAdapter` and hands the plugin a `PluginArchive` bound to the open database.
- Existing patterns preserved: child-process sync per platform, `runSyncEntrypoint` account handling, `gatePlatform` skip messages, `Finding`-based doctor checks, `resolveDataFile` for data files beside the archive.
- New components rationale: the registry removes per-module knowledge of "which platforms exist"; the loader isolates plugin failures; the wrapper keeps the DB handle out of plugins.
- Dependency direction: `contract.ts` => `platform-list-file.ts` => `loader.ts` => `platform-registry.ts` => (capabilities, adapter-wrapper) => entry points (sync-entry, sync-all, watch, khipu, sync status, doctor, cli-filters). No module imports to its left's left in reverse.

### Technology Stack

| Layer | Choice / Version | Role in Feature | Notes |
|-------|------------------|-----------------|-------|
| Runtime | Node.js 24, `tsx` (existing) | `require` of plugin folders; `.ts` plugins load through the `tsx` hook | No new dependency |
| Data / Storage | `better-sqlite3-multiple-ciphers` (existing) | Plugin writes go through `upsertChat` and `insertMessageWithEvent` | No schema change |
| CLI | existing `khipu` dispatcher | `sync <plugin>` routes to the plugin sync entry | |

## File Structure Plan

### Directory Structure
```
src/plugins/
├── contract.ts            # Public plugin contract: types + PLUGIN_API_VERSION. Imports nothing.
├── plugin-list-file.ts    # Reads and validates khipu.plugins.json => entries + per-entry errors
├── loader.ts              # Requires each folder, validates the exported plugin => LoadReport
├── platform-registry.ts   # Built-in + loaded plugin platforms: names, requirement, isConfigured, factory
├── adapter-wrapper.ts     # PluginAdapter + PluginArchive bound to a DB => internal PlatformAdapter
└── sync-entry.ts          # Runnable: `tsx src/plugins/sync-entry.ts <platform> [--account a] [--force] [--backfill]`
src/doctor/
└── plugin-checks.ts       # Doctor findings from the LoadReport
docs/
└── PLUGINS.md             # Operator guide + plugin author guide
tests/fixtures/plugins/
├── echo/                  # Valid test plugin ("echo-test"): writes a fixed chat and messages
├── bad-version/           # apiVersion 999
├── missing-factory/       # no createAdapter
├── throws-on-load/        # throws at require time
├── builtin-name/          # platform "telegram"
├── echo-duplicate/        # same platform name as echo
├── fails-on-sync/         # loads fine, throws in backfill and incremental sync
├── macos-only/            # requirement macos
└── invalid-name/          # platform "Bad_Name"
tests/helpers/
└── plugin-run-dir.ts      # temp run dir + temp archive + khipu.plugins.json for unit and child-process tests
tests/
├── plugin-list-file.test.ts
├── plugin-loader.test.ts
├── platform-registry.test.ts
├── plugin-adapter-wrapper.test.ts
├── plugin-sync-entry.test.ts    # sync-entry + khipu dispatch (child processes)
├── plugin-sync-all.test.ts      # sync-all + daemon
├── plugin-sync-status.test.ts   # sync status view
├── plugin-cli-filters.test.ts   # CLI platform filter
├── plugin-doctor.test.ts
└── plugin-query-parity.test.ts  # MCP handlers, CLI, web return echo-test messages alike
```

### Modified Files
- `src/platforms/types.ts`: add `BuiltinPlatform` (the current union), `PluginPlatform` (branded string), `Platform = BuiltinPlatform | PluginPlatform`, `BUILTIN_PLATFORMS`, `isBuiltinPlatform()`.
- `src/sync-all.ts`: `PLATFORMS` stays the built-in list (typed `BuiltinPlatform`); `runAllPlatforms` then iterates plugin platforms from the registry and spawns `src/plugins/sync-entry.ts <name>`.
- `src/watch.ts`: `ADAPTER_FACTORIES: Record<BuiltinPlatform, AdapterFactory>`; after the built-in loop, add plugin adapters from the registry (wrapped); log load skips once.
- `src/khipu.ts`: sync dispatch validates against `registry.allPlatformNames()`; plugin names route to `sync-entry.ts`; help text lists plugin platforms when loaded.
- `src/platform-capabilities.ts`: `PLATFORM_REQUIREMENTS: Record<BuiltinPlatform, ...>`; `requirementFor` and `isConfigured` delegate non-built-in names to the registry.
- `src/account-registry.ts`: typed `BuiltinPlatform` for its closed tables; config keys are kept as `Platform` (already not rejected).
- `src/watch.ts` `getIntervalMs`: env key maps `-` to `_`.
- `src/khipu-sync-status.ts`: iterate built-in then plugin platforms.
- `src/doctor.ts`, `src/doctor/environment-checks.ts`, `src/doctor/archive-checks.ts`: run `plugin-checks`; treat plugin names as known config keys; iterate all registry platforms.
- `src/cli-filters.ts`: `--platform` accepts built-in names, loaded plugin names, and names present in the archive (passed in as a set by the caller).
- `src/db-path.ts`: add `khipu.plugins.json` / `KHIPU_PLUGINS_CONFIG` to `KNOWN_DATA_FILES`.
- `.gitignore`: add `/khipu.plugins.json`.
- `.kiro/steering/structure.md`, `.kiro/steering/tech.md`: document `src/plugins/` and the widened `Platform` type.

## System Flows

### Loading and gating
```mermaid
sequenceDiagram
    participant Entry as Entry point
    participant Reg as Platform registry
    participant Load as Loader
    participant File as Plugin list file
    Entry->>Reg: getRegistry
    Reg->>Load: loadPlugins once per process
    Load->>File: readPluginList
    File-->>Load: entries and entry errors
    loop each entry
        Load->>Load: require folder, validate contract, name rules
    end
    Load-->>Reg: LoadReport loaded and skipped
    Reg-->>Entry: registry
    Entry->>Reg: gate and factory per platform
```

- Under the server deployment profile, `loadPlugins` returns an empty report with `ignoredByProfile: true` and requires nothing (8.1).
- Load order is list order; the first plugin with a name wins (4.5).
- The registry is memoized per process; entry points log the skipped list once at startup (3.2).

### Plugin sync run
```mermaid
sequenceDiagram
    participant Cli as khipu or sync-all
    participant Entry as Plugin sync entry
    participant Reg as Platform registry
    participant Runner as Sync runner
    participant Wrap as Adapter wrapper
    Cli->>Entry: spawn with platform and flags
    Entry->>Reg: lookup platform
    alt not loaded
        Entry-->>Cli: exit 1 with reason
    end
    Entry->>Reg: gatePlatform
    alt unsupported or not configured
        Entry-->>Cli: exit 0 with usual skip message
    end
    Entry->>Runner: runSyncEntrypoint with wrapped factory
    Runner->>Wrap: build adapter per account
    Wrap-->>Runner: PlatformAdapter
    Runner-->>Entry: outcome
    Entry-->>Cli: exit code
```

## Requirements Traceability

| Requirement | Summary | Components | Interfaces | Flows |
|-------------|---------|------------|------------|-------|
| 1.1 | List file beside other config | PluginListFile, db-path | `readPluginList` | Loading |
| 1.2 | Missing file = no change | PluginListFile | `PluginListResult.kind = 'absent'` | Loading |
| 1.3 | Absolute or relative folder paths | PluginListFile | `PluginListEntry.folder` | Loading |
| 1.4 | Invalid entries skipped and reported | PluginListFile, Loader | `entryErrors` | Loading |
| 1.5 | Never download | Loader | local `require` only | Loading |
| 1.6 | File ignored by git | .gitignore | | |
| 2.1 | Contract parts | Contract | `KhipuPlugin` | |
| 2.2 | Store messages, read credentials via contract | Contract, AdapterWrapper | `PluginArchive`, `credentials` arg | Sync run |
| 2.3 | Contract version | Contract | `PLUGIN_API_VERSION`, `SUPPORTED_PLUGIN_API_VERSIONS` | |
| 2.4 | Unsupported version skipped | Loader | `SkipReason 'unsupported-version'` | Loading |
| 2.5 | Missing part skipped | Loader | `SkipReason 'invalid-export'` | Loading |
| 3.1 | Loaded by sync paths, doctor, CLI | PlatformRegistry, entry points | `getPlatformRegistry` | Loading |
| 3.2 | Load failure skipped with warning | Loader, entry points | `SkipReason 'load-error'`, `logLoadReport` | Loading |
| 3.3 | Sync failure isolated | SyncEntry, watch `pollCycle` | child exit code, caught errors | Sync run |
| 3.4 | Skipped plugin data still served | (no change) MCP, web, query handlers | archive reads | |
| 4.1 | Plugin name is a platform | PlatformRegistry, types | `Platform` | |
| 4.2, 4.3 | Name format | Loader | `PLUGIN_NAME_PATTERN`, `SkipReason 'invalid-name'` | Loading |
| 4.4 | Built-in name conflict | Loader | `SkipReason 'builtin-conflict'` | Loading |
| 4.5 | Duplicate plugin names | Loader | `SkipReason 'duplicate-name'` | Loading |
| 5.1 | `khipu sync <plugin>[@acct]` | khipu dispatch, SyncEntry | `resolveCommand` | Sync run |
| 5.2 | sync all and daemon include plugins | sync-all, watch | `runAllPlatforms`, `main` | Sync run |
| 5.3 | Host requirement gating | platform-capabilities, PlatformRegistry | `gatePlatform` | Sync run |
| 5.4 | Not configured skip | PlatformRegistry | `isConfigured` | Sync run |
| 5.5 | Accounts in config file | account-registry, SyncEntry | `listAccounts`, default account rule | Sync run |
| 5.6 | Sync status lists plugins | khipu-sync-status | `renderSyncStatus` | |
| 5.7 | Plugin default interval | AdapterWrapper, watch | `pollIntervalMs`, `getIntervalMs` | |
| 6.1, 6.2 | Same tools and filters on all surfaces | cli-filters, (no change) MCP, web | `parsePlatformFilter` | |
| 6.3 | Archived but unloaded platform still filterable | cli-filters | `knownPlatforms` includes archive names | |
| 6.4 | Unknown platform unchanged | cli-filters | existing error | |
| 6.5 | Neutral icon | (no change) web `ui-chats.ts` letter fallback | | |
| 7.1, 7.2, 7.3 | Doctor plugin section | PluginChecks | `pluginFindings` | |
| 8.1 | Server profile ignores plugins | Loader | `ignoredByProfile` | Loading |
| 8.2 | Trust documented | docs/PLUGINS.md | | |
| 8.3 | No plugin info leaves the machine | Loader, PluginChecks | local only; no network calls | |
| 9.1, 9.2 | Operator and author docs | docs/PLUGINS.md | | |
| 9.3 | Test plugin | tests/fixtures/plugins | | |
| 9.4 | No WeChat code | (boundary) | | |

## Components and Interfaces

| Component | Domain/Layer | Intent | Req Coverage | Key Dependencies | Contracts |
|-----------|--------------|--------|--------------|------------------|-----------|
| Contract | Plugin API | Types and version plugins implement | 2.1, 2.2, 2.3 | none | Service |
| PluginListFile | Config | Read and validate `khipu.plugins.json` | 1.1-1.4 | db-path (P0) | Service |
| Loader | Plugin runtime | Require folders, validate, build LoadReport | 1.5, 2.4, 2.5, 3.2, 4.2-4.5, 8.1 | PluginListFile (P0), deployment (P0) | Service |
| PlatformRegistry | Platform domain | One view of built-in and plugin platforms | 3.1, 4.1, 5.3, 5.4 | Loader (P0), types (P0) | Service, State |
| AdapterWrapper | Plugin runtime | Bind plugin adapter to DB as `PlatformAdapter` | 2.2, 5.7 | db, message-insert (P0) | Service |
| SyncEntry | Entry point | Run one plugin platform's sync | 3.3, 5.1, 5.5 | PlatformRegistry, sync-runner (P0) | Batch |
| PluginChecks | Doctor | Findings for each plugin | 7.1-7.3 | Loader report (P0) | Service |
| Integration edits | Existing modules | Consult the registry instead of closed lists | 5.2, 5.6, 6.1-6.4 | PlatformRegistry (P0) | |

### Plugin API

#### Contract (`src/plugins/contract.ts`)

| Field | Detail |
|-------|--------|
| Intent | The only surface plugin authors depend on |
| Requirements | 2.1, 2.2, 2.3 |

**Responsibilities & Constraints**
- Self-contained: no imports. Plugin authors `import type` it by path or copy it.
- Changing any exported shape requires a new `PLUGIN_API_VERSION`.

**Contracts**: Service [x]

```typescript
export const PLUGIN_API_VERSION = 1
export const SUPPORTED_PLUGIN_API_VERSIONS: readonly number[] = [1]

export type HostRequirement = 'macos' | 'local-session' | 'network'

/** Account fields from khipu.config.json, $VAR values already resolved. */
export type PluginCredentials = Readonly<Record<string, string>>

export interface PluginChat {
  readonly externalId: string
  readonly name: string
  readonly type: 'user' | 'group' | 'channel' | 'private'
  readonly username?: string | null
}

export interface PluginMessage {
  readonly externalId: string
  readonly senderId: string | null
  readonly senderName: string | null
  readonly text: string | null
  readonly type: 'text' | 'voice' | 'video' | 'image' | 'sticker' | 'reaction' | 'notice' | 'other'
  /** Unix seconds. */
  readonly timestamp: number
  readonly isSender: boolean
  readonly replyToExternalId?: string | null
}

export interface PluginInsertResult {
  readonly outcome: 'inserted' | 'updated' | 'unchanged'
}

/** Archive operations bound to the open database and to (platform, account). */
export interface PluginArchive {
  /** Creates or updates the chat; returns its archive id. */
  upsertChat(chat: PluginChat): number
  insertMessage(chatId: number, message: PluginMessage): PluginInsertResult
}

export interface PluginAdapter {
  runBackfill(): Promise<void>
  startListener?(): void
  syncIncremental?(since: Date): Promise<void>
  /** Default daemon interval in ms; WATCH_INTERVAL_<PLATFORM>_MS still wins. */
  readonly pollIntervalMs?: number
}

export interface PluginAdapterContext {
  readonly account: string
  readonly credentials: PluginCredentials
  readonly archive: PluginArchive
  readonly env: NodeJS.ProcessEnv
}

export interface KhipuPlugin {
  readonly apiVersion: number
  /** Lowercase letters, digits, hyphens; starts with a letter. */
  readonly platform: string
  readonly requirement: HostRequirement
  isConfigured(env: NodeJS.ProcessEnv): boolean
  createAdapter(context: PluginAdapterContext): PluginAdapter
}
```
- Preconditions: `createAdapter` is called only after the platform passed gating.
- Postconditions: `insertMessage` is idempotent per `(externalId, chatId)` (existing `ON CONFLICT DO NOTHING` behaviour).
- `PluginChat.type` and `PluginMessage.type` repeat the value sets of `ChatType` and `MessageType` in `src/db.ts` (contract.ts imports nothing); a type-level test asserts they stay equal, so a change there forces a contract version review.
- A plugin module exports its `KhipuPlugin` as `default` (or `module.exports = plugin`).

### Config and Runtime

#### PluginListFile (`src/plugins/plugin-list-file.ts`)

| Field | Detail |
|-------|--------|
| Intent | Parse `khipu.plugins.json` |
| Requirements | 1.1, 1.2, 1.3, 1.4 |

**Contracts**: Service [x]

```typescript
export const PLUGIN_LIST_FILE = 'khipu.plugins.json'

export interface PluginListEntry { readonly index: number; readonly folder: string /* absolute */ }
export interface PluginListEntryError { readonly index: number | null; readonly reason: string }

export type PluginListResult =
  | { readonly kind: 'absent'; readonly path: string }
  | { readonly kind: 'read'; readonly path: string; readonly entries: readonly PluginListEntry[]; readonly errors: readonly PluginListEntryError[] }

export function readPluginList(opts: { env: NodeJS.ProcessEnv; cwd: string }): PluginListResult
```
- File format: `{ "plugins": ["<folder>", ...] }`. Relative folders resolve against the directory holding the file.
- Location: `resolveDataFile('khipu.plugins.json', 'KHIPU_PLUGINS_CONFIG')`, the same rule as triage, notify and actions config.
- An unreadable or malformed file yields `kind: 'read'`, no entries, one error with `index: null` (1.4).

#### Loader (`src/plugins/loader.ts`)

| Field | Detail |
|-------|--------|
| Intent | Turn list entries into loaded plugins or skip records |
| Requirements | 1.5, 2.4, 2.5, 3.2, 4.2, 4.3, 4.4, 4.5, 8.1, 8.3 |

**Contracts**: Service [x]

```typescript
export const PLUGIN_NAME_PATTERN = /^[a-z][a-z0-9-]*$/

export type SkipReason =
  | { readonly kind: 'list-entry'; readonly detail: string }
  | { readonly kind: 'missing-folder' }
  | { readonly kind: 'load-error'; readonly detail: string }
  | { readonly kind: 'invalid-export'; readonly missing: readonly string[] }
  | { readonly kind: 'unsupported-version'; readonly declared: number; readonly supported: readonly number[] }
  | { readonly kind: 'invalid-name'; readonly name: string }
  | { readonly kind: 'builtin-conflict'; readonly name: string }
  | { readonly kind: 'duplicate-name'; readonly name: string; readonly firstFolder: string }

export interface LoadedPlugin { readonly folder: string; readonly plugin: KhipuPlugin; readonly platform: PluginPlatform }
export interface SkippedPlugin { readonly folder: string | null; readonly reason: SkipReason }

export interface LoadReport {
  readonly listPath: string
  readonly listPresent: boolean
  readonly ignoredByProfile: boolean
  readonly loaded: readonly LoadedPlugin[]
  readonly skipped: readonly SkippedPlugin[]
}

export interface LoaderDeps {
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly host: HostCapabilities
  /** Injected for tests; defaults to Node's require. */
  readonly requireModule?: (absolutePath: string) => unknown
  readonly folderExists?: (absolutePath: string) => boolean
}

export function loadPlugins(deps: LoaderDeps): LoadReport
export function describeSkip(skipped: SkippedPlugin): string
export function logLoadReport(report: LoadReport, log: (line: string) => void): void
```
- Validation order per entry: folder exists, require (catch), export shape (`apiVersion`, `platform`, `requirement`, `isConfigured`, `createAdapter`), version, name pattern, built-in conflict, duplicate.
- `requirement` must be one of the three values, otherwise `invalid-export`.
- Server profile: returns `ignoredByProfile: true`, requires nothing; `logLoadReport` prints one line "plugins are ignored in the server deployment" only when the list file exists (8.1).
- No network access; no plugin data written anywhere (8.3).

#### PlatformRegistry (`src/plugins/platform-registry.ts`)

| Field | Detail |
|-------|--------|
| Intent | Single source of platform names and per-platform behaviour |
| Requirements | 3.1, 4.1, 5.3, 5.4 |

**Contracts**: Service [x] / State [x]

```typescript
export interface PlatformRegistry {
  readonly report: LoadReport
  builtinPlatforms(): readonly BuiltinPlatform[]
  pluginPlatforms(): readonly PluginPlatform[]
  /** Built-in first (existing order), then plugins in list order. */
  allPlatforms(): readonly Platform[]
  parsePlatform(name: string): Platform | null
  pluginFor(platform: PluginPlatform): KhipuPlugin
}

export function getPlatformRegistry(): PlatformRegistry          // memoized per process
export function createPlatformRegistry(deps: LoaderDeps): PlatformRegistry   // tests
export function resetPlatformRegistryForTests(): void
```
- State: one registry per process, built on first use from `process.env`, `process.cwd()` and `detectHostCapabilities()`.
- `platform-capabilities.ts` `requirementFor` / `isConfigured` call `registry.pluginFor(p)` for non-built-in names. A plugin platform is configured when `plugin.isConfigured(env)` is true OR the account config lists at least one account for it (same OR rule as built-ins).

#### AdapterWrapper (`src/plugins/adapter-wrapper.ts`)

| Field | Detail |
|-------|--------|
| Intent | Build an internal `AdapterFactory` for a plugin platform |
| Requirements | 2.2, 5.7 |

**Contracts**: Service [x]

```typescript
export function pluginAdapterFactory(platform: PluginPlatform, plugin: KhipuPlugin, env: NodeJS.ProcessEnv): AdapterFactory
```
- The returned `PlatformAdapter` creates the `PluginArchive` when its methods receive the database: `upsertChat` calls `db.upsertChat` with `platform` and `account`; `insertMessage` calls `insertMessageWithEvent` with `platform` set.
- The plugin adapter is created once per `PlatformAdapter` (lazily on first method call, since the DB handle arrives with the call); `pollIntervalMs` is read from the plugin adapter at creation and exposed unchanged.
- Errors thrown by plugin methods propagate (the existing runner and daemon catch them, 3.3).

#### SyncEntry (`src/plugins/sync-entry.ts`)

| Field | Detail |
|-------|--------|
| Intent | Runnable sync for one plugin platform |
| Requirements | 3.3, 5.1, 5.3, 5.4, 5.5 |

**Contracts**: Batch [x]
- Trigger: `khipu sync <name>[@account]` and sync-all, spawned as `tsx src/plugins/sync-entry.ts <name> [--account a] [--force] [--backfill]`.
- Input / validation: `<name>` must be a loaded plugin platform, else exit 1 with the skip reason from the report (or "not a loaded plugin").
- Behaviour: gate with `gatePlatform` (skip message, exit 0), then `runSyncEntrypoint(platform, pluginAdapterFactory(...), db, argv, registry)`.
- Accounts: `khipu.config.json` accounts for the platform when present; otherwise one `default` account with empty credentials (existing zero-accounts behaviour of `runSyncEntrypoint`).
- Idempotency & recovery: same as built-in sync (sync_state per platform/account; duplicate inserts ignored).

#### PluginChecks (`src/doctor/plugin-checks.ts`)

| Field | Detail |
|-------|--------|
| Intent | Doctor findings for plugins |
| Requirements | 7.1, 7.2, 7.3 |

```typescript
export function pluginFindings(report: LoadReport): Finding[]
```
- No list file: one `info` finding "no plugins configured" (7.3).
- Server profile with a list file: one `info` finding "plugins are ignored in the server deployment".
- Each loaded plugin: `ok` finding with folder, platform, contract version.
- Each skipped entry: `warn` finding with `describeSkip`, and `fix` = "fix the plugin or remove it from khipu.plugins.json" (7.2).

### Integration edits (summary only)
- **types.ts**: `BuiltinPlatform` union (unchanged names), `PluginPlatform = string & { readonly __pluginPlatform: true }`, `Platform = BuiltinPlatform | PluginPlatform`, `isBuiltinPlatform(p: string): p is BuiltinPlatform`.
- **sync-all.ts**: after the built-in loop, for each `registry.pluginPlatforms()` spawn the sync entry; gating identical (5.2).
- **watch.ts**: plugin adapters appended after built-ins using `pluginAdapterFactory`; a plugin platform with zero config accounts runs one `default` account with empty credentials (same rule as SyncEntry, 5.5); `getIntervalMs` env key `WATCH_INTERVAL_${name.toUpperCase().replace(/-/g, '_')}_MS` (5.7).
- **khipu.ts**: known set = `registry.allPlatforms()`; plugin names spawn `src/plugins/sync-entry.ts` (5.1). The registry loads only when the name is not built-in, so built-in commands never load plugin code.
- **khipu-sync-status.ts**: iterate `registry.allPlatforms()` (5.6).
- **doctor**: add `pluginFindings`; `environment-checks` treats plugin names as known config keys; `archive-checks` iterates `registry.allPlatforms()`.
- **cli-filters.ts**: `parseQueryFilters(args, { knownPlatforms })`; both callers (`src/cli.ts`, `src/khipu-list.ts`) pass built-ins ∪ plugin names ∪ archive platforms from a new `listArchivePlatforms(db)` query in `src/db-readonly.ts` (6.2, 6.3); unknown names keep today's error (6.4).
- **notify / triage**: `open_links` and triage `platform:` tables are retyped to `BuiltinPlatform` (behaviour unchanged, built-in only). Widened to plugin platform ids by the 2026-12-18 follow-up (Implementation Notes).
- **Fixtures**: plugin fixtures are CommonJS `index.js` files with a type-only contract reference (JSDoc), so they load both in vitest (unit tests may also inject `requireModule`) and in `tsx` child processes.
- **Unchanged**: MCP tool registry, query handlers, web routes and UI (letter fallback icon covers 6.5), DB schema.

## Data Models
No schema change. Plugin messages land in `chats` / `messages` / `events` with `platform` = the plugin name, `account` = the account name. `sync_state` keys by platform and account as today. Removing a plugin leaves its rows in place (3.4, 6.3).

## Error Handling

### Error Strategy
- Load-time problems never throw out of `loadPlugins`; they become `SkippedPlugin` records (graceful degradation, 3.2).
- Each entry point logs the skipped list once at startup with `[plugins]` prefix and continues.
- Sync-time errors follow existing paths: the child process exits non-zero (sync-all records failure and continues); the daemon's `pollCycle` catches and logs (3.3).

### Error Categories and Responses
- Operator config errors (malformed list, missing folder, bad name, duplicate): skip + message naming the file, entry and fix.
- Plugin author errors (missing export, unsupported version): skip + message naming the missing part or the version pair.
- Plugin runtime errors: per-platform failure, built-ins continue.

### Monitoring
`khipu doctor` is the health view (7.1); the daemon log carries `[plugins]` load lines and `[<platform>/<account>]` sync lines as for built-ins.

## Testing Strategy

### Unit Tests
- `plugin-list-file`: absent file => `absent`; relative and absolute folders resolve against the file's directory; malformed JSON and non-string entries produce errors without throwing (1.2-1.4).
- `loader`: each fixture folder produces the expected `SkipReason` (missing folder, throws-on-load, missing-factory, bad-version, builtin-name, invalid name, echo-duplicate after echo); server profile requires nothing (2.4, 2.5, 3.2, 4.2-4.5, 8.1).
- `platform-registry`: built-in order preserved, plugins appended in list order; `parsePlatform` accepts loaded plugin names and rejects others (4.1).
- `adapter-wrapper`: echo adapter writes a chat and messages with `platform = 'echo-test'`; second run inserts no duplicates; `pollIntervalMs` passes through (2.2, 5.7).
- `getIntervalMs`: hyphenated plugin name reads `WATCH_INTERVAL_ECHO_TEST_MS` (5.7).

### Integration Tests
- `khipu sync echo-test` and `echo-test@acct` run the sync entry as a real child process against a temp archive and store messages (5.1, 5.5).
- `runAllPlatforms` spawns the plugin after built-ins and continues when the plugin exits non-zero (5.2, 3.3).
- Gating: a `macos` plugin under the server profile is not loaded; a plugin whose `isConfigured` is false prints the "not configured" skip (5.3, 5.4).
- Sync status lists `echo-test` with its last sync time (5.6).
- Doctor: no list => one info line; loaded => ok; skipped => warn with fix (7.1-7.3).

### Parity Tests
- Seed echo-test messages; MCP handlers, CLI (`--platform echo-test`) and web routes return the same chats and messages (6.1, 6.2).
- Remove the plugin from the list; CLI `--platform echo-test` still returns the archived messages; `--platform nope` keeps today's error (6.3, 6.4).

## Security Considerations
- Plugins are trusted, in-process code with full archive access; `docs/PLUGINS.md` says so and tells operators to list only plugins they wrote or reviewed (8.2).
- khipuchat never fetches plugin code (1.5) and never sends plugin names, paths or versions off the machine (8.3).
- The server profile ignores plugins, so the Docker deployment's attack surface is unchanged (8.1).

## Open Questions / Risks
- Plugins with native modules must match the Node 24 ABI; documented in the author guide, surfaced as a `load-error` skip.
- Triage rules and notify `open_links` reject plugin names; a follow-up spec can widen them through the registry. Resolved 2026-12-18 without the registry (Implementation Notes).

## Implementation Notes

### Follow-up: plugin platforms in triage rules and notify `open_links` (2026-12-18)
- **Names**: `src/platforms/types.ts` holds the shared name rules: `PLUGIN_NAME_PATTERN`, `RESERVED_PLATFORM_NAMES` (`all`, `constructor`), `checkPlatformName` (built-in, plugin, reserved or invalid) and `pluginPlatformsOf` (drops built-in, reserved and malformed names). The loader reuses them, so the loader, triage and notify agree on what a plugin id is.
- **Known plugin ids** come from the archive only (`SELECT DISTINCT platform FROM chats`, filtered by `pluginPlatformsOf`). Triage and the notifier never load plugin code or the platform registry. `khipu.plugins.json` is not used: it lists folders, and a platform id is only known by loading the plugin's code.
- **Triage**: a `platform:` value is lowercased; built-in names and plugin-shaped ids parse, reserved and malformed names are rule errors (as unknown built-in names were). Whether a plugin id is known is a warning, not an error, in the style of the existing operator warnings (`lintRules`): a rule written before the plugin's first sync must not reject the whole rules file (`src/triage/rules-platforms.ts`). The warning shows in `khipu triage test --rules` (which reads the archive only when a rule names a non-built-in platform) and in the daemon log once per rules version (`platformWarningLogger` in `src/triage/runtime.ts`, retried quietly after a lookup error, which is logged once per rules version). A name within edit distance 1 of a built-in (2 for names over 5 characters) gets a "did you mean" hint, since a typo such as `telegam` is no longer a parse error.
- **Notify**: `open_links` keys may be plugin ids with the same template rules; reserved and malformed keys are config errors; unknown plugin ids give one `[notify] warning:` line at startup and in `khipu notify status` (`openLinkWarnings`). The parsed map has a null prototype and `resolveOpenUrl` looks it up with `Object.hasOwn`. A plugin platform without a template gets no Open link (null), as any non-Slack built-in without one.
- **No shadowing**: a built-in name always means the built-in in both files; `pluginPlatformsOf` never returns a built-in name, and the loader already refuses plugins named like a built-in.
- **Isolation**: notify imports only `src/platforms/types.ts` (allowed by `tests/notify-isolation.test.ts`); triage imports nothing under `src/plugins`. Tests: `tests/plugin-platforms-triage-notify.test.ts`.
