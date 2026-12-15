# Research & Design Decisions

## Summary
- **Feature**: `plugin-system`
- **Discovery Scope**: Extension (light discovery: integration points of the closed `Platform` union)
- **Key Findings**:
  - Only a handful of places treat the platform list as closed. Everything else (DB, query handlers, MCP schema, web UI, sync runner) passes the platform name through as a string. The DB has no CHECK constraint on `platform`.
  - The closed places are of two kinds: type-level tables (`Record<Platform, ...>`: `ADAPTER_FACTORIES` in `watch.ts`, `PLATFORM_REQUIREMENTS` in `platform-capabilities.ts`) and runtime checks that reject unknown names (`khipu.ts` `PLATFORM_SET`, `cli-filters.ts`, doctor's known-platform warning, triage rules and notify `open_links` parsing).
  - Per-platform sync runs as a separate `tsx src/platforms/<p>/sync.ts` child process (sync-all and `khipu sync <p>`), while the daemon (`watch.ts`) builds adapters in-process. Plugins need one generic entry script for the first path and a registry lookup for the second.

## Research Log

### Integration points of `Platform`
- **Context**: Requirements 4, 5, 6 need plugin names accepted wherever a built-in name is.
- **Sources Consulted**: codebase scan (src/platforms/types.ts, sync-all.ts, watch.ts, khipu.ts, platform-capabilities.ts, account-registry.ts, khipu-sync-status.ts, doctor/*, cli-filters.ts, tool-registry.ts, web/*, db.ts, message-insert.ts, triage/rules-parse-fields.ts, notify/config-parse.ts).
- **Findings**:
  - Closed tables: `ADAPTER_FACTORIES` (watch.ts:138), `PLATFORM_REQUIREMENTS` (platform-capabilities.ts:12), `LOCAL_ONLY_PLATFORMS` / `LEGACY_ENV_VARS` (account-registry.ts:26-40), `PLATFORMS` (sync-all.ts:7).
  - Runtime rejects: `khipu.ts:291-323` (sync dispatch), `cli-filters.ts:62-68` (`--platform`), `doctor/environment-checks.ts:115-123` (warn on unknown config key), `triage/rules-parse-fields.ts:122`, `notify/config-parse.ts:106-118`.
  - Iterate `PLATFORMS` only: `khipu-sync-status.ts:61`, `doctor/archive-checks.ts:33,44`, `watch.ts:171`, `sync-all.ts:42`.
  - Pass-through: `tool-registry.ts` (MCP schema has no enum), `query-handlers.ts`, `web/*` (icon map open, letter fallback in `ui-chats.ts:36-39`), DB schema, `sync-runner.ts`, `getIntervalMs`.
  - `insertMessageWithEvent(db, msg)` needs a `chat_id`, so plugins also need `upsertChat`.
  - `account-registry.ts` already loads unknown platform keys from `khipu.config.json` without rejecting them (`buildConfigAccounts` casts the key).
  - Data files beside the archive are resolved by `resolveDataFile(name, envVar)` with `KNOWN_DATA_FILES` in `db-path.ts:100-128`.
- **Implications**: split `Platform` into `BuiltinPlatform` (closed tables keep exhaustiveness) and a widened `Platform`; route lookups for non-built-in names to a plugin registry; widen the runtime checks to "built-in or loaded plugin" (plus "present in archive" for query filters).

### Loading TypeScript plugins in-process
- **Context**: Plugins are folders of TypeScript/JavaScript code; khipuchat runs under `tsx` with CommonJS (`"type": "commonjs"`).
- **Findings**: every khipu process is started through `tsx`, whose require hook resolves `.ts` files and folder `index.ts`. A plain `require(absoluteFolderPath)` resolves `package.json#main` or `index.(ts|js)`. A plugin's own dependencies resolve from the plugin folder's `node_modules`.
- **Implications**: no new dependency; the loader uses `require` and reads `mod.default ?? mod`. A plugin with native modules must be built against the same Node 24 ABI (documented).

## Architecture Pattern Evaluation

| Option | Description | Strengths | Risks / Limitations | Notes |
|--------|-------------|-----------|---------------------|-------|
| Plugin gets raw `PlatformAdapter` with DB handle | Plugin implements the internal interface and calls khipuchat DB functions | Least new code | Plugin must import internal files (violates 2.2); DB handle leaks | Rejected |
| Host-bound archive operations (selected) | Plugin builds a small `PluginAdapter`; khipuchat wraps it into a `PlatformAdapter` and gives the plugin an `archive` object bound to the open DB | Plugin imports nothing from khipuchat; contract stays small and versionable | One wrapper layer | Matches 2.1, 2.2 |
| Out-of-process plugins (JSON-RPC child) | Plugin runs as its own process and streams messages | Isolation | Much more to build; trust model already says in-process (owner decision) | Out of scope |

## Design Decisions

### Decision: Split `Platform` into `BuiltinPlatform` and branded plugin names
- **Context**: Closed tables need exhaustiveness; everything else must accept plugin names.
- **Alternatives Considered**:
  1. `Platform = string` everywhere: loses type safety on tables.
  2. `Platform = BuiltinPlatform | (string & {})`: any string type-checks as a platform.
  3. `Platform = BuiltinPlatform | PluginPlatform` where `PluginPlatform` is a branded string produced only by validation.
- **Selected Approach**: option 3. Closed tables become `Record<BuiltinPlatform, ...>`; `isBuiltinPlatform()` narrows before table lookups.
- **Rationale**: keeps the compiler pointing at every table that must branch for plugins.
- **Trade-offs**: a few call sites need a narrowing branch.

### Decision: Generic plugin sync entry script
- **Context**: sync-all and `khipu sync <p>` spawn a per-platform script path.
- **Selected Approach**: `src/plugins/sync-entry.ts <platform> [flags]` loads plugins, finds the platform, gates it, and calls `runSyncEntrypoint`.
- **Rationale**: one script for all plugins; keeps the child-process model and its failure isolation.

### Decision: Plugin with no configured accounts runs as `default`
- **Context**: built-in local platforms get a `default` account; network platforms need config.
- **Selected Approach**: if `khipu.config.json` lists accounts for the plugin platform, use them; otherwise, if the plugin's `isConfigured(env)` returns true, run one `default` account with empty credentials (the plugin reads its own env).
- **Rationale**: WeChat (first plugin) is a single local account; matches `runSyncEntrypoint`'s zero-accounts behaviour.

### Decision: MCP and web UI do not load plugin code
- **Context**: Requirement 3.1 originally listed MCP and web UI as loaders.
- **Selected Approach**: MCP and web UI already pass platform names through and read them from the archive, so they need no plugin code. Requirement 3.1 was narrowed to the surfaces that need it (sync, sync all, daemon, sync status, doctor, CLI query filters); requirement 6 is met from the archive.
- **Rationale**: running plugin code inside the MCP server adds risk (startup failures, side effects) with no user-visible benefit.

### Decision: Triage rules and notify `open_links` stay built-in only
- **Context**: both parse configs that reject unknown platform names.
- **Selected Approach**: out of boundary for this spec; plugin messages still flow through triage (rules without a `platform:` filter match them). Recorded as a follow-up.

### Generalization / Build vs Adopt / Simplification
- **Generalization**: one platform registry answers "is this a platform, what does it need, is it configured, how do I build it" for built-ins and plugins alike.
- **Build vs Adopt**: no plugin framework adopted; Node's `require` under `tsx` is enough. No new dependency.
- **Simplification**: no install/update, no sandbox, no plugin-provided tools; contract version is a single integer.

## Risks & Mitigations
- A plugin throws at require time or during sync: the loader catches and records a skip; sync failures are already isolated per platform by the child process and `pollCycle`.
- A plugin with native modules built for another Node ABI: fails at load, reported as a skip with the error; documented in the author guide.
- Plugin name with a hyphen makes an invalid env var name for `WATCH_INTERVAL_<PLATFORM>_MS`: hyphens map to underscores.
- Loading plugins in every CLI query run adds startup time: the CLI only loads the plugin list (names) lazily when a `--platform` value is not built-in.

## References
- Node.js modules: folders as modules (package.json `main`, `index`): resolution rule used by the loader.
- `.kiro/steering/structure.md`: adapter and sync-runner patterns.
