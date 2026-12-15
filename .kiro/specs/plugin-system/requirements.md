# Requirements Document

## Project Description (Input)
**Who has the problem:** the khipuchat owner (and trusted collaborators such as Fred) who want to sync a messaging platform that should not live in the khipuchat repo. The first case is WeChat: its sync needs a private, macOS-only key extraction (sudo, ad-hoc re-sign of WeChat.app) that is kept in the private `khipuchat-wechat` repo.

**Current situation:** every platform is built in. `Platform` is a closed union of 9 names in `src/platforms/types.ts`, and about 20 files depend on it (host requirements and credential tables in `src/platform-capabilities.ts`, the account registry, the daemon, doctor, MCP, the web UI). `sync-all` runs `src/platforms/<name>/sync.ts` directly. A new platform can only be added by changing the khipuchat repo itself.

**What should change:** khipuchat loads external platform plugins. A plugin exports a platform name, its host requirement (`macos` | `local-session` | `network`), an `isConfigured(env)` check, and a factory that builds a `PlatformAdapter` (`runBackfill`, `startListener`, optional `syncIncremental`). Plugins are listed in a `khipu.plugins.json` file (local folder paths) and are loaded by the daemon, sync, sync-all, doctor, MCP and the web UI, which treat plugin platforms like built-in ones. The closed `Platform` union becomes the built-in platforms plus plugin-registered names. khipuchat exposes a small, versioned plugin API (`PlatformAdapter`, `insertMessageWithEvent`, account credentials) so plugins do not import internal files. Plugins are trusted code that runs in-process with full database access. The first plugin is a private WeChat plugin repackaged from `khipuchat-wechat`.

## Introduction
The plugin system lets an operator add a messaging platform to khipuchat without changing the khipuchat repo. The operator clones a plugin folder, lists it in `khipu.plugins.json`, and from then on the plugin platform syncs, shows up in status and health checks, and is searchable through MCP, the CLI and the web UI like any built-in platform. Plugins are trusted code: khipuchat runs them with the same access to the archive as built-in platforms. The first real plugin, WeChat, is built in a separate spec inside the private `khipuchat-wechat` repo; this spec only delivers the plugin system and a small test plugin that proves it works.

### Owner decisions (2026-12-15)
- Plugins are installed by local folder path only; khipuchat never downloads plugin code.
- A plugin that fails to load is skipped with a warning; built-in platforms keep working.
- Plugins load on a local install only for v1; the Docker/server deployment ignores them.
- The WeChat port is out of scope here and gets its own spec in the private repo.

## Boundary Context
- **In scope**: the plugin list file; the plugin contract and its version; loading plugins and isolating their failures; registering plugin platform names; running plugin platforms through every sync path (single sync, sync all, background daemon, per-account sync, sync status); showing plugin messages through MCP, CLI and web UI; reporting plugin state in `khipu doctor`; operator and plugin-author documentation; a test plugin used by the test suite.
- **Out of scope**: downloading, installing or updating plugins; any plugin marketplace or registry; sandboxing or permission limits for plugins; loading plugins in the Docker/server deployment; the WeChat plugin itself (separate spec, private repo); one-shot history importers (`khipu import`) as plugins; plugin-provided MCP tools, CLI commands or web pages.
- **Adjacent expectations**: a plugin provides its own platform sync logic and its own setup steps (credentials, host preparation). khipuchat provides storage, sync state, indexing, search and display. Removing a plugin does not remove the messages it already archived.

## Requirements

### Requirement 1: Plugin list
**Objective:** As an operator, I want to list the plugins I use in one file, so that khipuchat knows which external platforms to load.

#### Acceptance Criteria
1. The khipuchat system shall read the plugin list from a `khipu.plugins.json` file in the same run directory as its other configuration files.
2. When `khipu.plugins.json` does not exist, the khipuchat system shall behave exactly as it does without the plugin system, with no warning.
3. The khipuchat system shall accept each plugin entry as a local folder path, either absolute or relative to the run directory.
4. If `khipu.plugins.json` is not valid (unreadable, malformed, or an entry is not a folder path), the khipuchat system shall skip the invalid entries, report each one with the file name and the reason, and keep running built-in platforms.
5. The khipuchat system shall never download, clone or update plugin code.
6. The khipuchat system shall keep `khipu.plugins.json` out of version control by default, like other local configuration files.

### Requirement 2: Plugin contract and version
**Objective:** As a plugin author, I want a small, stable, versioned contract, so that my plugin keeps working across khipuchat updates and never depends on khipuchat internals.

#### Acceptance Criteria
1. The khipuchat system shall publish a plugin contract that states what a plugin provides: a platform name, a host requirement (`macos`, `local-session` or `network`), a check that tells whether the platform is configured, and a way to build a sync adapter for an account.
2. The khipuchat system shall offer plugins the operations they need to store messages and read account credentials through the published contract, so that a plugin does not need any other khipuchat file.
3. The khipuchat system shall give the plugin contract a version number and state which contract versions it supports.
4. If a plugin declares a contract version that khipuchat does not support, the khipuchat system shall skip that plugin and report the plugin's version and the supported versions.
5. If a plugin does not provide every required part of the contract, the khipuchat system shall skip that plugin and report which part is missing.

### Requirement 3: Loading and failure isolation
**Objective:** As an operator, I want a broken plugin to never break the rest of khipuchat, so that my built-in platforms keep syncing.

#### Acceptance Criteria
1. When the sync, sync all, background daemon, sync status, doctor or a CLI command that takes a platform name starts, the khipuchat system shall load every valid plugin in the plugin list. The MCP server and the web UI serve plugin messages from the archive and do not run plugin code (refined during design, 2026-12-15).
2. If a plugin folder is missing or the plugin fails while loading, the khipuchat system shall skip that plugin, log a warning naming the plugin and the error, and continue starting.
3. If a plugin platform fails during a sync run, the khipuchat system shall record the failure for that platform and continue with the other platforms, the same way it handles a built-in platform failure.
4. While a plugin is skipped, the khipuchat system shall keep serving messages that platform already archived.

### Requirement 4: Platform names
**Objective:** As an operator, I want each plugin platform to have one clear name, so that commands, filters and stored messages refer to it without confusion.

#### Acceptance Criteria
1. The khipuchat system shall treat a loaded plugin's platform name as a platform alongside the built-in platforms.
2. The khipuchat system shall accept plugin platform names made of lowercase letters, digits and hyphens, starting with a letter.
3. If a plugin's platform name is not in that format, the khipuchat system shall skip the plugin and report the name and the expected format.
4. If a plugin's platform name equals a built-in platform name, the khipuchat system shall skip the plugin and report the conflict.
5. If two listed plugins use the same platform name, the khipuchat system shall load the first one in list order, skip the other, and report the conflict.

### Requirement 5: Sync participation
**Objective:** As an operator, I want plugin platforms to sync through the same commands as built-in ones, so that I do not manage them separately.

#### Acceptance Criteria
1. When the operator runs `khipu sync <plugin-platform>` (or `<plugin-platform>@<account>`), the khipuchat system shall sync that plugin platform with the same incremental, `--force` and `--backfill` behaviour as a built-in platform.
2. When the operator runs `khipu sync all` or the background daemon runs, the khipuchat system shall include every loaded plugin platform after the built-in platforms.
3. The khipuchat system shall apply the plugin's host requirement the same way as for built-in platforms, skipping it with the usual "unsupported on this host" message when the host does not meet it.
4. If the plugin reports that its platform is not configured, the khipuchat system shall skip it with the usual "not configured" message.
5. The khipuchat system shall support accounts for plugin platforms in the account configuration file, the same way as for built-in platforms.
6. When the operator runs `khipu sync` (status view), the khipuchat system shall list each plugin platform and account with its last sync time, as for built-in platforms.
7. Where a plugin sets a default sync interval, the khipuchat system shall use it in the daemon unless the operator overrides it with `WATCH_INTERVAL_<PLATFORM>_MS`.

### Requirement 6: Query surfaces
**Objective:** As a user, I want messages from plugin platforms to be searchable everywhere, so that a plugin platform is as useful as a built-in one.

#### Acceptance Criteria
1. The khipuchat system shall return plugin platform chats and messages through MCP, the CLI and the web UI with the same tools, filters and search (full-text and semantic) as built-in platforms.
2. When a user filters by a plugin platform name through any surface, the khipuchat system shall return only that platform's messages, with the same results on MCP, CLI and web UI.
3. When a user filters by a platform name that has archived messages but whose plugin is no longer listed or loaded, the khipuchat system shall still return those messages.
4. If a user filters by a platform name that is neither built in, loaded, nor present in the archive, the khipuchat system shall respond the same way it does today for an unknown platform.
5. Where the web UI shows a platform icon or label, the khipuchat system shall show a neutral default for a plugin platform that provides none.

### Requirement 7: Health check
**Objective:** As an operator, I want `khipu doctor` to tell me the state of each plugin, so that I can fix problems without reading logs.

#### Acceptance Criteria
1. When the operator runs `khipu doctor`, the khipuchat system shall list each plugin in the plugin list with its folder, platform name, contract version and status (loaded, or skipped with the reason).
2. If a plugin is skipped, the khipuchat system shall mark the doctor check as a warning, not a failure, and say how to fix it or remove it from the list.
3. When no plugin list exists, the khipuchat system shall not show a plugin section in `khipu doctor` output beyond a one-line "no plugins configured" note.

### Requirement 8: Deployment scope and trust
**Objective:** As an operator, I want clear limits on where plugins run and what they can do, so that I only run plugin code I trust.

#### Acceptance Criteria
1. While khipuchat runs under the server deployment profile, the khipuchat system shall not load plugins and shall state once at startup that plugins are ignored in this deployment when a plugin list is present.
2. The khipuchat system shall document that a plugin runs with full access to the archive and the operator's credentials for that platform, and that only trusted plugins should be listed.
3. The khipuchat system shall not send any plugin information (names, paths, versions) outside the machine.

### Requirement 9: Documentation and test plugin
**Objective:** As a plugin author, I want documentation and a working example, so that I can build a private plugin such as WeChat without reading khipuchat's source.

#### Acceptance Criteria
1. The khipuchat system shall include operator documentation that explains how to list, check and remove a plugin.
2. The khipuchat system shall include plugin-author documentation that describes the contract, its version, the host requirements, account credentials, and how failures are reported.
3. The khipuchat system shall include a minimal test plugin that the test suite loads to verify loading, failure isolation, sync participation and query-surface parity.
4. The khipuchat system shall not include any WeChat-specific code, key extraction steps or decryption details in its repository as part of this feature.
