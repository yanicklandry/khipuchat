# Implementation Plan

> Coordination note: message-events is not implemented yet and will later own `pollCycle` and the shutdown drain in `src/watch.ts` and `insertMessage` in `src/db.ts`. Tasks here touch only the daemon's archive open, startup loop, zero-adapter keep-alive, and the moved `isConfigured`, and only the parent-directory and lock-wait lines in `initDb`. Keep those diffs local.

> Deferral note (requirement 4.3): this spec delivers exit status 0 on a stop signal and the 45 s compose grace period. The 15 s sync-cycle wait and the 25 s service shutdown deadline are implemented and verified by message-events; until then the daemon keeps its current 30 s drain, which fits the grace period.

> Cross-spec note: Phase 5 decisions D2 to D6, D10, D13, D17, and D18 (`.kiro/specs/phase5-cross-spec-decisions.md`) are folded into this plan. The signed capability helper and capability authentication and the full secret allowlist are implemented here; other specs only verify them.

> Safety note for verification: never edit or overwrite the existing `.env`, `khipu.config.json`, or `khipuchat.db`, and never run a verification sync with real platform credentials or session strings (a Telegram session used from two places can be revoked). Container and compose verification runs from a scratch copy of the project with a throwaway env file and its own compose project name.

- [x] 1. Foundation: shared runtime configuration helpers
- [x] 1.1 Resolve the archive location from one setting
  - Provide the single, side-effect-free resolver for the database file location with this order: explicit command argument, process setting, the same setting read from the project-root `.env` file (only that key; a missing or unreadable file means not set), otherwise the existing project-root default that does not depend on the working directory; relative values resolve against the working directory; the in-memory test path passes through
  - Refuse a location that is an existing directory with a typed error whose message names the path and asks for a file path; never create anything while resolving
  - Provide a separate step that creates a missing parent directory, a no-op for the in-memory path, for writers only
  - Unit tests with an injected project env reader cover override, relative resolution, default independence from cwd, explicit precedence, `.env` value used and process value winning over it, absent `.env`, directory refusal, no creation by the resolver, parent creation by the separate step, and in-memory passthrough, and they pass
  - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.7_
  - _Boundary: DbPathResolver_

- [x] 1.2 Create the archive directory on write-open and wait on database locks
  - Opening the archive for writing first creates the missing parent directory, and sets an explicit 5 second lock wait right after the encryption key is applied, with no other change to database initialization
  - Tests show that opening a path in a missing directory creates it, that the lock wait reads 5000 on an opened handle, and that while one connection holds a write transaction on a temporary file database and releases it within 5 seconds, a second connection opens and reads without a lock error; they pass
  - _Requirements: 2.4, 3.3_
  - _Boundary: DbInit_
  - _Depends: 1.1_

- [x] 1.3 Detect deployment profile and host capabilities
  - Read the deployment profile (local by default, also when empty; server when set), rejecting unknown values with a clear error; derive host capabilities (macOS from the OS, desktop-local sessions only outside the server profile); add the platform requirement type to the adapter contract types
  - Produce startup warnings, currently only "archive stored unencrypted" for a server profile without a database key, and a logging helper that prefixes the service name; warnings contain no secret values
  - Unit tests with injected env and OS cover parsing, capability derivation for darwin/linux and local/server, and the warning condition, and they pass
  - _Requirements: 1.5, 5.1, 6.5_
  - _Boundary: DeploymentProfile_

- [x] 1.4 Load allowlisted secrets from files
  - Allowlist the full Phase 5 secret set up front: `DB_KEY`, `INGRESS_TOKEN`, names matching `^INGRESS_TOKEN_[A-Z0-9_]+$`, `INGRESS_SIGNING_KEY`, `WEB_USER`, `WEB_PASS`, `MCP_SECRET`, `KHIPU_LLM_API_KEY`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_STRING`, `DISCORD_TOKEN`, `SLACK_USER_TOKEN`, `SLACK_COOKIE`, names matching `^SLACK_(TOKEN|COOKIE)_[A-Z0-9_]+$`, names matching `^MCP_TOKEN_[A-Z0-9_]+$`, `EMAIL_IMAP_PASS`, `NTFY_TOKEN`, `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY`, `TELEGRAM_NOTIFY_BOT_TOKEN`; export the fixed names, the patterns, and a name check so other specs can verify their names
  - For each allowlisted secret name with a companion file setting, return the file contents with one trailing newline removed as the value; an env key ending in the file suffix is always the companion of the name without it; leave non-allowlisted file settings alone; never mutate the input env
  - Return typed errors for a value-and-file conflict and for an unreadable file; formatted error messages name the setting and path but never file contents
  - Unit tests with an injected file reader cover success, newline stripping, conflict, unreadable file, non-allowlisted names, all three name patterns, and every fixed name of the allowlist resolving from a file, and they pass
  - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.6, 6.7_
  - _Boundary: SecretFileLoader_

- [x] 1.5 Resolve feature data file locations next to the archive
  - Add the data file resolver beside the archive resolver: the dedicated setting wins (absolute as is, relative against the working directory), otherwise the file name in the directory of the resolved archive; an in-memory archive falls back to the default archive directory; names containing a path separator, or equal to `.` or `..`, are rejected; the file itself is never created, read, or inspected
  - Export the recognized data files and their settings (`khipu.triage.json` / `KHIPU_TRIAGE_CONFIG`, `khipu.notify.json` / `KHIPU_NOTIFY_CONFIG`, `khipu.actions.json` / `KHIPU_ACTIONS_CONFIG`) with their owning spec; the account registry file is not included
  - Unit tests cover setting precedence (absolute and relative), the default next to an overridden archive, the default from a different working directory, the in-memory fallback, separator rejection, and that no file is created, and they pass
  - _Requirements: 16.1, 16.2, 16.3, 16.4, 16.5, 16.6_
  - _Boundary: DataFileResolver_
  - _Depends: 1.1_

- [x] 1.6 Give text recognition a writable language-data cache
  - When `KHIPU_OCR_CACHE_DIR` is set, the OCR worker stores its language data there; when unset, behavior is unchanged
  - A test with a mocked OCR library shows the cache directory passed when set and absent when unset, and the existing OCR tests pass
  - _Requirements: 3.4_
  - _Boundary: OcrCacheSetting_

- [x] 2. Open the archive through the shared resolver everywhere
- [x] 2.1 Adopt the resolver in the daemon, web UI, and query commands
  - Replace the hardcoded archive location in the sync daemon, web UI, MCP server (including the path handed to the remote MCP runner), CLI, ask, list, sync status listing, and index rebuild (default branch only; the explicit option keeps precedence) with the shared resolver
  - Entrypoints print the directory error and exit 1; the daemon, which opens the archive at import time, wraps that open so no unhandled error is thrown; the read-only sync status listing creates neither the file nor its directory
  - Tests show that a spawned daemon with the setting pointing at a directory exits 1 with the resolver message, and that the status listing with the setting pointing into a missing directory reports its result and leaves the file system unchanged; the full test suite passes
  - _Requirements: 2.1, 2.2, 2.3, 2.5, 2.6, 2.7_
  - _Depends: 1.1, 1.2_

- [x] 2.2 Adopt the resolver in the platform sync scripts and the Zalo history import
  - Replace the hardcoded archive location in the nine platform sync scripts and the Zalo history import with the shared resolver, with the same directory error and exit status 1
  - Add a guard test that fails when the archive file name appears in any source file other than the resolver
  - The guard test passes, a spawned platform sync with the setting pointing at a directory exits 1, and the full test suite passes
  - _Requirements: 2.1, 2.2, 2.3_

- [x] 3. Platform capability gating
- [x] 3.1 Classify platforms by host requirement and decide whether each may run
  - Move the Signal backend selector into a dependency-free module, re-exported from its current location, so the gate imports no platform adapter or serial-sync module
  - Define the requirement of every platform (iMessage needs macOS; WhatsApp, Zalo, Facebook Messenger need a desktop-local session; Telegram, Discord, Slack, Email need only network; Signal depends on the selected backend: signal-cli is network, Beeper is desktop-local session); the table is exhaustive over the platform union at compile time
  - Copy the existing "is configured" logic into the new gate module with unchanged behavior: only iMessage, WhatsApp, and Zalo are configured by default (and only after their requirement passes); Facebook Messenger and Beeper-backed Signal keep the Beeper-token-or-registry check; Signal with the signal-cli backend is configured through the account registry, never through a Beeper token
  - Provide the gate decision (run, unsupported with requirement and profile, not configured), the one-line skip description, the requirement-only refusal message for one-shot paths, and the helper that prints it and exits 1; this task does not edit the daemon module
  - Unit tests prove that on a local macOS host the set of runnable platforms equals today's behavior and no platform is refused, and that on a server Linux host only network platforms (and signal-cli Signal) run and the others get a refusal naming platform and requirement; they pass
  - _Requirements: 5.1, 5.3, 5.4, 5.5_
  - _Boundary: PlatformCapabilityGate_
  - _Depends: 1.3_

- [x] 3.2 (P) Gate the sync daemon startup and keep it alive with nothing to poll
  - The daemon logs startup warnings for its service, checks each platform's requirement before its configuration, and logs exactly one skip line per unsupported or unconfigured platform
  - Delete the hardcoded local-only set, the required-env table, and the old "is configured" function from the daemon module, and re-export the gate module's version so existing callers and tests keep importing it; update the daemon tests that expected local-only platforms to always run so they inject host capabilities
  - With zero adapters, keep the process alive with an idle timer that shutdown clears; single-pass mode still exits 0; both readiness texts, the poll cycle, and the shutdown drain stay unchanged
  - A spawned-daemon test (temporary working directory, minimal env, server profile, temporary archive) sees one skip line per platform, the no-active-adapters text, the process still running after 2 seconds, and exit status 0 within 5 seconds of a stop signal
  - A regression test shows the readiness markers of the background sync setup still match the texts the daemon prints, and the existing background sync tests pass
  - _Requirements: 4.2, 4.3, 5.2, 5.3, 5.8, 6.5_
  - _Boundary: WatchStartup_
  - _Depends: 2.1, 3.1_

- [x] 3.3 (P) Skip unsupported platforms in the serial all-platform sync
  - The serial orchestrator consults the gate before spawning a platform, logs the skip reason, and does not count the skip as a failure
  - A test with an injected server Linux host shows unsupported platforms are not spawned and the run reports no failure
  - _Requirements: 5.7_
  - _Boundary: SyncAllGate_
  - _Depends: 3.1_

- [x] 3.4 (P) Refuse one-shot syncs and the Zalo history import on unsupported hosts
  - Each of the nine platform sync scripts checks the host requirement as the first step of its main routine, before the archive is opened or any client is built, so the `khipu` command (with or without an account) and the package scripts are all covered
  - The Zalo history import takes the host check through its injected input/output ports and exits 1 with the message before opening the archive
  - Spawned tests on a server profile show the iMessage and WhatsApp scripts exit 1 naming platform and requirement and that neither the archive nor its directory exists afterwards; an import test shows the archive is never opened when refused; existing import tests pass
  - _Requirements: 5.6, 5.9_
  - _Boundary: PlatformEntryGate, ZaloHistoryEntry_
  - _Depends: 2.2, 3.1_

- [x] 4. Authenticated ingress server
- [x] 4.1 (P) Define the ingress contracts and load ingress configuration
  - Publish the downstream module contract (module id, optional token header, optional body limit, optional capability path declaration, mount function), the module context (archive handle, module-prefixed logger, clock, resolved environment), the capability path declaration and verified capability types, the logger, the token set and module auth info (with optional capability paths), the locals key for the verified capability, and the ingress configuration types (with a nullable signing key), as specified in the design
  - Load host (loopback default), port (3334 default), trust-proxy flag, master token, and per-module tokens for registered module ids; reject a missing token, any token shorter than 32 characters, and an invalid port with typed errors naming the setting (the signing key is wired in by 4.2)
  - Unit tests cover defaults, each error, and that per-module tokens are read only for registered ids, and they pass
  - _Requirements: 7.2, 7.3, 8.5, 9.5, 9.8, 15.1_
  - _Boundary: IngressConfig_

- [x] 4.2 Add the signed capability helper
  - Provide the helper in the config layer using only `node:crypto` and ingress types: sign and verify `<payload>.<exp>.<sig>` tokens with the per-module key derived from the signing key and the `khipu-ingress-capability:v1:<module id>` label, payload and expiry format checks, signature check before expiry check, constant-time comparison of decoded signature bytes, and the reasons malformed, invalid, and expired
  - Provide the reader for the verified capability from response locals, the signing key reader with the 32-character minimum, and the path redactor that replaces the capability segment with `<capability>`; re-export the capability types from the helper
  - Wire the signing key reader into the ingress configuration loader: unset or empty gives a null signing key, a set key shorter than 32 characters gives the too-short error naming `INGRESS_SIGNING_KEY`; extend the configuration tests for both cases
  - Tests show a signed token verifies for its module and fails for another module, a tampered payload, expiry, or signature, a wrong key, an expiry equal to or before now, and malformed tokens, each with the documented reason; signing refuses a bad payload or non-integer expiry; a fixed key-derivation vector matches; the locals reader returns null for absent or malformed values; redaction works; and they pass
  - _Requirements: 15.4, 15.7, 15.8, 15.10, 15.11_
  - _Boundary: CapabilityTokens, IngressConfig_

- [x] 4.3 Authenticate ingress requests by token or signed capability
  - Extract a credential from a bearer Authorization header, from the password of Basic credentials regardless of username, or from the module's declared header on that module's paths only; never accept query-string tokens
  - Accept the master token everywhere and a module token only under that module's base path; compare via fixed-length digests in constant time without early exit across candidates
  - Reject with 401, a bearer challenge header, and a generic body; log method, path without query, client address, and reason category without any credential
  - On a declared capability path with an allowed method, a valid header credential still authenticates (verified capability left unset); otherwise, with a signing key, verify the path segment for the target module before any body parsing, store the verified capability in response locals on success, and reject with reason `capability-invalid` or `capability-expired`; without a signing key, never authenticate by capability; ignore capabilities in the query string; redact the capability segment in every logged path
  - Unit tests cover every credential source, scope rules, query-token rejection, malformed Basic input, absence of tokens in captured logs, and the capability cases (valid, header on a capability path, tampered, expired, other module, disallowed method including HEAD, no signing key, capability in the query string, redacted log path), and they pass
  - _Requirements: 6.6, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8, 15.2, 15.3, 15.5, 15.6, 15.9, 15.10_
  - _Boundary: IngressAuth_

- [x] 4.4 Assemble the ingress application
  - Validate registered modules before building (id format, unique ids, reserved ping id, header name rules, body limit bounds, capability path prefix pattern and a non-empty duplicate-free subset of GET and POST) and fail naming the offending module
  - Apply no-store, nosniff, and no-referrer headers to every response, serve unauthenticated health (200 when the archive answers a trivial query, 503 otherwise), run authentication (with the configured signing key and the shared clock) before all other routing, serve authenticated ping, mount each module under its versioned base path with JSON and form body parsing limited to its declared size (64 KiB default), give each module a context carrying the injected environment, redact capability segments in error logs, and return fixed JSON envelopes for 400, 401, 404, 413, and 500
  - Integration tests with an in-memory archive and fake modules show: health works without auth and fails with a closed archive; ping needs a token; unknown paths give 401 unauthenticated and 404 authenticated; oversized bodies give 413 before the handler; a throwing handler gives a detail-free 500 and the next request still succeeds; an empty registration list serves only health and ping; invalid declarations are refused; a capability-path handler reads the verified capability; an oversized body with a bad capability gives 401 rather than 413; the module context exposes the injected environment; the no-referrer header is present; captured logs contain no token or capability; they pass
  - _Requirements: 7.4, 7.5, 8.1, 9.1, 9.2, 9.3, 9.4, 9.5, 9.6, 9.7, 9.8, 10.1, 15.1, 15.6, 15.12_
  - _Boundary: IngressApp_

- [x] 4.5 Run the ingress as its own process
  - Add the single, empty module registration list
  - The ingress entrypoint loads env and secret files, validates modules and configuration, opens the archive through the shared resolver, logs startup warnings (including exactly one "signed links disabled" warning when no signing key is set and a registered module declares capability paths), passes the resolved environment to the app, listens on the configured address, and logs the listen address plus each mounted module and base path (or that none are registered); its start routine accepts the module list so tests can inject a fake module
  - On a stop signal it stops accepting connections, closes remaining ones after 10 seconds, closes the archive, and exits 0; configuration errors and a busy port exit 1 with a secret-free message
  - Tests start the entrypoint on an ephemeral port with a temp archive, reach health, send a stop signal, and observe exit status 0; without a token observe exit status 1; with a capability-declaring fake module and no signing key observe the single warning line; they pass
  - _Requirements: 6.5, 7.1, 7.6, 7.7, 9.6, 15.7_
  - _Boundary: IngressServer, IngressModuleRegistry_
  - _Depends: 1.1, 1.2, 1.3, 1.4_

- [x] 4.6 Enforce ingress isolation from query surfaces
  - A static test builds the transitive import closure (relative static imports, re-exports, and string-literal dynamic imports; type-only imports skipped) from every ingress source file and the module registration list, and fails on any MCP server, remote MCP (`src/remote-mcp/**`), tool registry, shared query handlers, web UI, ask, or CLI module in the closure
  - It permits DDL-only schema modules (`src/<area>/schema.ts`, `src/<name>-schema.ts`) and `src/schema-registry.ts`, and fails if a schema module imports anything other than types or SQLite driver types, or the registry imports anything other than schema modules
  - It fails if a file in the closure, other than the ingress entrypoint and the shared config and data helpers that take an injected env, reads the global process environment
  - The test passes on the current tree and fails when a forbidden import is temporarily added two hops away from an ingress file
  - _Requirements: 9.8, 10.1, 10.2, 10.3, 10.4_
  - _Boundary: IngressIsolationTest_

- [x] 5. (P) Bind the web UI safely for server use
  - Move the loopback host check into a neutral module, re-exported from the remote MCP configuration so its callers and tests are unchanged
  - Resolve web host and port from settings with the current loopback 3333 default; refuse a non-loopback host unless both basic-auth credentials are set, with a message saying they are required
  - The web entrypoint uses this resolution and logs startup warnings, without changing the existing server start function or routes
  - Unit tests cover defaults, loopback detection, refusal, and acceptance with credentials, and they pass together with the remote MCP configuration tests
  - _Requirements: 6.5, 11.1, 11.2_
  - _Boundary: WebBind, LoopbackHelper_
  - _Depends: 1.3, 2.1_

- [x] 6. (P) Verified online backup command
  - Write a consistent snapshot of the archive to a new timestamped file in a backups directory next to it, or to an explicit output path that must not already exist, through a temporary partial file readable only by the owner, using a keyed connection with the vector extension loaded and without schema setup, migrations, or index rebuild on the source
  - Verify the partial with the source key (integrity check passes, messages can be counted) and, when the source is encrypted, that it cannot be read without the key; rename on success and delete on any failure; there is no rekey step
  - The backup entrypoint loads env and secret files, parses the optional output path, resolves the archive through the shared resolver (directory error exits 1), creates the backups directory, prints path, size, and verified message count and exits 0 on success, and exits 1 with the failure reason otherwise
  - Tests with temp files whose source has the full-text and vector tables cover a plain archive, an encrypted archive (opens with key, fails without), refusal to overwrite, deletion after a forced verification failure, an unchanged source, a snapshot taken while a second connection writes, and both entrypoint exit statuses; they pass
  - _Requirements: 3.3, 6.2, 12.1, 12.2, 12.3, 12.4, 12.5, 12.6_
  - _Boundary: BackupCommand_
  - _Depends: 1.1, 1.2, 1.4_

- [x] 7. Integration: route new commands and secret files through the khipu command
  - The command router resolves secret files once, before anything reads credentials (including the account check), passes the resolved env with consumed companion file settings removed to every spawned script, and exits 1 with the formatted error on conflict or unreadable file
  - Add the ingress and backup subcommands with help lines; the router adds no platform gate of its own, since each platform script refuses itself
  - Router tests cover the new subcommands, a file-supplied secret reaching the child without its file setting, and secret-file failure exiting 1 before any child is spawned; they pass
  - _Requirements: 6.2, 6.3, 6.4, 7.1, 12.1_
  - _Boundary: CommandRouter_
  - _Depends: 1.4, 4.5, 6_

- [x] 8. Container, compose, CI, and operator guidance
- [x] 8.1 Rebuild the container image on Node 24
  - Two-stage image on the Node 24 Debian slim base with a native build toolchain only in the builder, engine-strict install, all dependencies kept, browser download skipped, the khipu command linked, a read-only application directory, a non-root runtime user owning the data and cache directories, and server defaults for deployment profile, archive location, media directory, OCR cache directory, and web and ingress listen hosts; remove the unused model cache setting
  - Exclude from the build context local session files, env variants, the account registry file, backups, local caches, and database and companion files at any depth
  - Building the image locally succeeds for the host architecture, and inside it the SQLite driver, vector extension, and embedding runtime load, the khipu command is on the PATH, and the running user is not root
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5_
  - _Boundary: ContainerImage_
  - _Depends: 1.6, 7_

- [x] 8.2 Define the unattended compose stack
  - Services for sync (daemon run directly), web, and ingress, sharing an anchor with the env file, automatic restart, bounded json-file logs (10 MB, 3 files), a data volume mounted as a directory, and a separate model cache volume at the path the models and OCR data are written to
  - Pin the container-fixed settings in each service's environment so the env file cannot override them (profile, archive location, media and OCR cache directories, and per service the listen host and port); sync gets a 45 s stop grace period; web and ingress publish only on host loopback; ingress is health-checked; no service needs a terminal
  - Optional `remote-mcp` profile service `mcp-http` running the remote MCP endpoint, published only on host loopback port 3335 and health-checked; a commented secrets example uses companion file settings; no signal-cli service
  - Replace the old reference comments (file-path volume, sync interval)
  - From a scratch copy with a throwaway env file (ingress token of at least 32 characters, web credentials, a throwaway remote MCP client token such as `MCP_TOKEN_TEST` that meets the minimum length, no platform credentials), `docker compose config` validates and `docker compose up -d` brings sync, web, and ingress up and keeps them running, with ingress reported healthy
  - With the `remote-mcp` profile enabled, `mcp-http` is reported healthy and its port is published only on 127.0.0.1:3335
  - _Requirements: 3.1, 3.2, 3.4, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 7.8, 11.3_
  - _Boundary: ComposeStack_
  - _Depends: 3.2, 5, 8.1_

- [x] 8.3 Complete the environment template and guard the configuration with a test
  - Add every setting the compose stack, the image, the ingress, the archive location, web binding, signal-cli, and the remote MCP endpoint rely on, each with a one-line description; settings with a default appear as commented lines, never empty assignments; list every fixed secret name without values, describe the three name patterns and the companion file settings; remove the obsolete sync interval
  - A configuration test fails if any such setting or fixed secret name is missing from the template; if the template actively assigns a setting that has a default; if the data volume is mounted at a database file path, the model cache is not a separate volume, a published port is not loopback-only, the sync command contains a shell loop, a service lacks the shared anchor with log limits, or a container-fixed setting is not pinned; if the image base is not Node 24 or does not end as the non-root user; or if the build context exclusions are missing
  - The test passes on the updated files
  - _Requirements: 1.1, 1.4, 3.1, 3.4, 4.1, 4.6, 6.7, 7.8, 11.3, 13.7, 13.8, 13.11_
  - _Boundary: DeployConfigTest, DeploymentDocs_

- [x] 8.4 Align CI with Node 24 and smoke-test the image
  - The test job runs on Node 24 and the workflow triggers on pushes and pull requests to the default branch (`master`, also `main`)
  - A new job builds the image, cross-builds it for linux/arm64 without pushing, proves the native modules load inside it, starts the ingress from the image with a test token, and fails unless health returns 200 within 30 seconds
  - The workflow file passes a local syntax check and the same build plus smoke commands succeed when run locally
  - _Requirements: 1.2, 1.3, 14.1, 14.2, 14.3, 14.4_
  - _Boundary: CiWorkflow_
  - _Depends: 8.1_

- [x] 8.5 Write the deployment guide: setup, exposure, secrets, and data
  - Cover prerequisites, first start, which platforms run on the server versus the Mac, putting the ingress behind Caddy, Cloudflare Tunnel, or Tailscale and verifying with ping, and reaching the web UI through an SSH tunnel or private network
  - Cover env file versus secret files (file settings apply to `khipu` commands only), generating the ingress token and a separate signing key with `openssl rand -hex 32`, a table of every secret name and pattern, signed links (credentials until expiry, visible in proxy or tunnel logs and browser history, how to filter or disable that logging, rotation revokes all), and database key handling and its pitfalls
  - Cover backups and off-host shipping, the restore and existing-archive move procedure from the design (ownership, stale WAL files, media paths not rewritten), migrating from the old volume layout, stopping and restart behavior including why the 45 s grace period must exceed 15 s plus 25 s, log retention, that compose pins server settings over the env file, pointing the archive location setting at an archive previously created from another working directory, and upgrading
  - Every section listed above exists in the guide, and every setting it names that this spec owns appears in the environment template
  - Included despite the code-only default because requirement 13 makes the guide a deliverable
  - _Requirements: 13.1, 13.2, 13.3, 13.4, 13.10, 13.11_
  - _Boundary: DeploymentDocs_

- [x] 8.6 Write the deployment guide: platforms and integrations, and update existing docs
  - Cover supplying the account registry to the server services through a read-only mount override (including that a signal-cli account must be listed there), creating a dedicated server Telegram session on the laptop and storing it on the host so it survives recreation and rebuilds, running Signal through an operator-chosen signal-cli daemon with a shared socket volume, the Slack datacenter IP caveat, the optional Ollama service with `KHIPU_LLM_LOCAL_HOSTS` (owned by llm-provider), data file locations with overriding setting and owning spec, running MCP over stdio and the optional remote MCP profile (including why it prints a non-loopback warning inside the container), and the manual first-deployment checks (including arm64 embedding load)
  - Update the README Docker section (Node 24, new volume layout, link to the guide) and the remote MCP document (secret files now resolve through `khipu`; container use points at the compose profile)
  - Every listed section exists, the README and remote MCP document no longer describe the old layout or missing loader, and links resolve
  - _Requirements: 13.1, 13.5, 13.6, 13.9, 13.12, 13.13, 13.14, 16.6_
  - _Boundary: DeploymentDocs_

- [x] 9. Validation
- [x] 9.1 Regression and parity check on the Mac
  - Run the type check, the full test suite under Node 24, and the MCP stdio smoke test
  - Confirm with the real local configuration, without starting a sync, that the gate selects the same platforms as before this spec, refuses none, and that the daemon and MCP server resolve the same archive from a different working directory
  - All checks pass, the MCP smoke test lists all tools, and no platform is newly skipped on the Mac
  - _Requirements: 2.2, 5.3, 5.8, 10.3_
  - _Depends: 7, 8.3_

- [x] 9.2 End-to-end server-profile check with compose
  - On a Linux container host or Docker Desktop, from a scratch copy with throwaway settings and a seeded test archive, start the stack and confirm macOS and desktop-session platforms are logged as skipped once
  - Ping the ingress through loopback with and without the token, take a backup while sync runs, stop the sync service and check its exit status, kill the daemon child process running `watch.ts` inside the running sync container (not PID 1, which ignores the signal; locate it through `/proc` if process tools are missing) and observe the container restart count increase, and recreate the services after an image rebuild
  - Ping returns 401 without a token and 200 with it, the backup verifies, the stopped sync service reports exit status 0, the killed daemon is restarted, and the message count matches before and after recreation
  - _Requirements: 3.2, 3.3, 4.2, 4.3, 4.4, 5.2, 7.5, 8.1, 12.1_
  - _Depends: 8.2, 8.5_

## Implementation Notes

- Env commands print "_nvm_load: command not found" noise; Node 24 is still used. tests/web.test.ts:312 fails intermittently and is unrelated.
- resolveSecretFiles keeps the consumed `<NAME>_FILE` keys in the returned env; the command router (task 7) must strip them before spawning, or a child reports a false conflict. Empty secret files are an error (kind "empty").
- startupWarnings and logStartupWarnings throw DeploymentConfigError on an unknown profile: entrypoints print one line and exit 1.
- Entrypoints that load a cwd `.env` through dotenv make its KHIPU_DB_PATH count as a process value (relevant to 2.1/2.2 and requirement 2.7).
- Dedicated data file settings (KHIPU_TRIAGE_CONFIG etc.) are read from the process env only, not the project .env: mention in the deployment guide (8.6).
- Run the suite as `KHIPU_DB_PATH=<temp file> npm test`: some existing spawn tests otherwise open the real archive.
- Entrypoints that load a run-directory `.env` through dotenv must import `./db-path` first and resolve with `LAUNCH_ENV` (applies to 2.2: slack/sync.ts, telegram/sync.ts via config.ts, zalo history cli.ts). `resolveDbPathOrExit` is the shared print-and-exit helper.
- 3.4: the host check goes before the initDb line at the top of each main() and before io.openArchive() in the Zalo history run. Keep the db-path import above dotenv in slack, telegram, and zalo history.
- 3.2: gatePlatform can return run while the registry has no account; keep the daemon accounts.length === 0 check and log one not-configured line there.
- Never run the real src/watch.ts (current or HEAD) unstubbed for a check: on a Mac it starts WhatsApp/Zalo sessions. Spawn tests copy src and stub desktop adapters.
- sync-all and platform scripts (except telegram, slack) do not load .env: KHIPU_DEPLOYMENT and SIGNAL_BACKEND set only in .env are not seen by their gate. Mention in the deployment guide (8.6).
- Reviewer briefs must include the implementer's RED_PHASE_OUTPUT verbatim; do not ask reviewers to reproduce RED against HEAD sources (denied by the permission classifier).
- 4.5: use formatIngressConfigError (src/ingress/config.ts) for the exit message; port 0 is rejected, so the spawn test must pick a free port first.
- 4.3/4.4: redactCapabilityPath matches exactly, so //v1/..., /v1/Notify/A/..., or percent-encoded segments leak a live token into logs. Make log redaction also mask token-shaped segments and consider case-sensitive, strict routing.
- 4.4: use safeLogPath (src/ingress/auth.ts) for every logged path; the auth log line already starts with [ingress], so the injected logger must not prefix it again; use case-sensitive strict routing. Log hardening from 4.3 review: strip scheme/authority from absolute-form targets; restrict the logged client address to IP characters or 'unknown'.
- 4.5: createIngressApp's input.log must be an unprefixed sink (lines arrive already prefixed); port tests pick a free port; HEAD /healthz needs auth (guide, 8.5); module routers must set case-sensitive strict routing themselves if they nest routers.
- 8.2: give the ingress service a stop_grace_period above 10 s (its forced close is 10 s, equal to Docker's default grace).
- 4.6: src/ingress/server.ts is the only ingress file that reads or writes process.env. 7: `khipu ingress` runs src/ingress/server.ts, which resolves secret files itself. Ingress modules must log through ctx.log, never console.
- tests/ingress-isolation.test.ts: schema modules reachable from ingress must use `import type` for the SQLite driver.
- 8.5/8.6: the web UI does not load .env (WEB_*, DB_KEY, KHIPU_DEPLOYMENT set only there are ignored by npm run web / khipu web); use WEB_HOST=::1 without brackets. 7: confirm khipu web resolves WEB_USER_FILE/WEB_PASS_FILE.
- Web UI basic auth now covers every route when WEB_USER and WEB_PASS are set (was /api only, case-sensitive). Docs must say so (8.5), and 8.6 should correct the stale line in .kiro/steering/tech.md about /api/* only.
- 8.5: a killed backup leaves `<out>.partial` (delete by hand); the --out parent directory must exist. 7: `khipu backup` runs src/backup.ts and must keep the caller's cwd (relative --out). 9: open hardening from the task 6 review: --out `<archive>-journal` is accepted and the file is later discarded by SQLite.
- 8.5: every khipu command takes `_FILE` settings from the process env, then the cwd `.env`, then the project-root `.env` (remediation of 6.2; direct tsx and npm starts unchanged); a consumed `<NAME>_FILE` that a `.env` defines is passed to the child empty; a broken secret setting makes every khipu command exit 1. Spawn tests of the router run from a copy of `src` in a temporary project so the developer's project `.env` takes no part.
- 8.2: `khipu web` has no SIGTERM handler (exits 143 on docker stop). 8.3: .dockerignore patterns carry a `**/` prefix, so test by substring or parsed pattern, not exact line. 8.5: `khipu setup-env` does not work in the image (scripts/ not copied).
- 8.3: compose pins settings in YAML map form with merge keys (`<<: *khipu-env`); parse it accordingly. 8.5: upgrade with `docker compose up -d --build` (image tag khipuchat:local is reused otherwise), mention removing the orphaned db-data/hf-cache/media-data volumes, and secret files must be readable by uid 1000.
- 8.4: the CI native check opens a database and loads sqlite-vec (a bare require loads no binary). The workflow has not run on GitHub yet.
- Open follow-ups from 8.6: the README "Multi-account configuration" example does not match the registry loader; tech.md Docker and CI sections are stale; the signal-cli guidance is untested against a real daemon.
- 9.1: passed (2670 tests, MCP smoke 8 tools, gate parity, same archive). The installed LaunchAgent on this Mac points at a nonexistent src/sync.ts (pre-existing; reinstall with khipu setup-sync is the user's call).
- 9.2: passed twice on Docker Desktop (linux/arm64) with an idle daemon (no credentials); backup and stop were not exercised against a writing cycle, and no real Linux host was used.
- Final validation: fixed the concurrent first-open race in initDb. Open follow-ups: a legacy `telegram_id` archive (not opened since before commit 97d0991) fails to upgrade, with or without messages_fts (pre-existing); design.md lines on "nothing else in db.ts" and on /api-only web auth are stale; `khipu sync <platform>@<account>` showed "not configured" instead of the host refusal (fixed in e2213df); .env.example lacks OLLAMA_HOST and KHIPU_LLM_LOCAL_HOSTS; remote-mcp task 7 can be unblocked; initDb rebuilds FTS on every open (fixed 2027-01-02, `src/fts-index.ts`).
- Re-validation (2026-12-12): GO. 5.6 and 6.2 pass with fresh evidence. Hardening found during it: entry points that skip the router (the Claude Desktop MCP registered by setup-claude as `tsx src/mcp.ts`, most npm run scripts, which load no `.env` at all) still created an unencrypted archive with `DB_KEY_FILE` only in `.env`; `src/archive-key.ts` now gives `initDb`, the read-only sync status and the startup warning `DB_KEY` or `DB_KEY_FILE` from the env or else the project `.env`, and an unreadable or empty key file stops the open before the archive is created. README registry example and tech.md Docker and CI sections fixed. CI ran green on GitHub for master 9262e9b.
