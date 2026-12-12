# Research & Design Decisions: cloud-deployment

## Summary
- **Feature**: `cloud-deployment`
- **Discovery Scope**: Extension (brownfield: container, sync daemon gating, DB open path) plus one new surface (ingress server). Light discovery for the extension parts, focused full discovery for ingress auth and backup semantics because they are security-sensitive.
- **Key Findings**:
  - 18 entrypoints open the DB with two incompatible conventions: `'./khipuchat.db'` (cwd-relative: watch.ts, web/server.ts, all 9 `src/platforms/*/sync.ts`) and `path.join(__dirname, '..', 'khipuchat.db')` (project-root: cli.ts, mcp.ts, ask.ts, khipu-list.ts, khipu-sync-status.ts, index-embeddings.ts). They agree only when cwd is the repo root.
  - Alpine is the wrong base: `onnxruntime-node` (used by `@huggingface/transformers`) ships no musl prebuilds, and `sqlite-vec` platform packages are glibc builds. A Debian slim Node 24 base removes both problems.
  - `src/web/server.ts` binds `127.0.0.1` by default; inside a container that makes the published port unreachable. A host override is needed, and with it a guard against an unauthenticated non-loopback bind.
  - `initDb` sets no `busy_timeout`; with three services (sync, web, ingress) on one WAL database, a reader or the per-open FTS rebuild can fail immediately with `SQLITE_BUSY`.
  - `isConfigured('signal')` lists `BEEPER_ACCESS_TOKEN` as its env hint, but `loadRegistry()` synthesizes a `default` Signal account when `SIGNAL_BACKEND=cli`, so the signal-cli backend is already considered configured without a Beeper token. The gating rework must preserve this and, in addition, classify Signal by backend (cli = network, beeper = local-session).

## Research Log

### Database path resolution
- **Context**: Brief: the `db-data` volume is mounted at `/app/khipuchat.db`, turning the file path into a directory.
- **Sources Consulted**: `grep` of `initDb(` across `src/`; `docker-compose.yml`; `src/db.ts` `initDb`.
- **Findings**: 18 call sites (listed above). `index-embeddings.ts` already accepts `--db <path>`. WAL mode creates `-wal` and `-shm` siblings, so the persistent mount must be the containing directory, not the file.
- **Implications**: One helper `resolveDbPath()` used by every call site. Default stays project-root `khipuchat.db` (what MCP via Claude Desktop already uses, and identical to the cwd form when run from the repo root). Volume mounted at `/app/data`, `KHIPU_DB_PATH=/app/data/khipuchat.db`.

### Container base image
- **Context**: `Dockerfile` uses `node:20-alpine`; `package.json#engines` is `>=24 <25` with `engine-strict=true`.
- **Sources Consulted**: onnxruntime-node npm prebuilt table (Windows, Linux x64/arm64 glibc, macOS only); Hugging Face forum "transformers library won't run under node-alpine"; sqlite-vec npm platform packages.
- **Findings**: `npm ci` on Node 20 fails the engine check outright. On Alpine, the embedding runtime cannot load. `better-sqlite3-multiple-ciphers` builds from source if no prebuild matches, which needs `python3`, `make`, `g++` in the builder stage.
- **Implications**: `node:24-bookworm-slim` for both stages, build toolchain only in the builder, `npm ci` with `PUPPETEER_SKIP_DOWNLOAD` (whatsapp-web.js is not run on the server). Run as the image's built-in `node` user. Multi-arch release workflow already exists and keeps working.

### Sync daemon gating
- **Context**: `LOCAL_ONLY_PLATFORMS = {imessage, whatsapp, zalo}` are always "configured".
- **Sources Consulted**: `src/watch.ts`, `src/platforms/signal/backend.ts`, `src/platforms/signal/cli-sync.ts`, `src/platforms/facebook/sync.ts`, `tests/watch.test.ts`.
- **Findings**: Facebook and Beeper-Signal call Beeper Desktop at `localhost:23373`, which is a desktop-local session just like WhatsApp's LocalAuth and Zalo's `.zalo_session.json`. The signal-cli adapter reads `SIGNAL_CLI_SOCKET` (UNIX socket path) from credentials or env; the transport also supports TCP but the adapter does not wire it.
- **Implications**: Requirement classes `macos` (imessage), `local-session` (whatsapp, zalo, facebook, signal when backend is beeper), `network` (telegram, discord, slack, email, signal when backend is cli). On the server, Signal uses a signal-cli daemon container sharing a UNIX socket through a named volume (no TCP change needed).

### Ingress authentication for downstream clients
- **Context**: presence-context (OwnTracks HTTP mode, laptop reporter) and notifier (ntfy action buttons, Telegram bot webhook) will call the ingress.
- **Sources Consulted**: OwnTracks HTTP mode docs (supports HTTP Basic username/password and custom headers depending on client); ntfy "http" action (arbitrary headers); Telegram Bot API `setWebhook` `secret_token` (sent as `X-Telegram-Bot-Api-Secret-Token`).
- **Findings**: Not every client can send `Authorization: Bearer`. Basic auth with the token as password, and a module-declared header, cover all known clients without per-module auth code.
- **Implications**: Ingress owns three credential sources (Bearer, Basic password, declared header). Query-string tokens are never accepted, since they leak into proxy logs. Optional per-module tokens (`INGRESS_TOKEN_<ID>`) allow revoking a phone without rotating the master token.

### Online backup with SQLCipher
- **Context**: Unattended server needs backups without stopping the daemon; the archive may be encrypted.
- **Sources Consulted**: SQLite `VACUUM INTO` docs; SQLite3MultipleCiphers FAQ (shows `VACUUM INTO` with a keyed target URI, and a rekey-after-vacuum pattern); Drift encryption guide (plaintext `VACUUM INTO` then `PRAGMA rekey`).
- **Findings**: `VACUUM INTO` runs inside one read transaction, so the copy is a consistent snapshot even while another process writes in WAL mode. Whether the output inherits the source key in SQLite3MultipleCiphers is not confirmed by documentation.
- **Implications**: Write to `<out>.partial` (mode 0600), then probe: if the source is encrypted and the partial opens without a key, apply `PRAGMA rekey` with the source key; then verify (integrity check, message count, unkeyed open must fail when encrypted); rename to final path on success, delete on failure. The first backup task pins the actual library behavior with a test against an encrypted temp DB.

### Secret files
- **Context**: Brief asks to document `.env` vs docker secrets. Compose file-based secrets are mounted under `/run/secrets/<name>`; the app must read files for them to be usable.
- **Sources Consulted**: Docker Compose `secrets` top-level element; the widely used `<NAME>_FILE` convention (official postgres, mysql images).
- **Findings**: A generic "any var ending in `_FILE`" rule could collide with legitimate settings; an allowlist avoids that.
- **Implications**: `resolveSecretFiles()` with an explicit allowlist, applied once in the `khipu` router before spawning the child script so every child inherits the resolved env.

### CI
- **Context**: `.github/workflows/ci.yml`.
- **Findings**: Runs Node 20 (fails engine-strict) and triggers on `main` while the default branch is `master`, so CI never runs on pushes to the default branch.
- **Implications**: Node 24, branches `[master, main]`, add an image build plus ingress `/healthz` smoke step.

## Architecture Pattern Evaluation

| Option | Description | Strengths | Risks / Limitations | Notes |
|--------|-------------|-----------|---------------------|-------|
| Mount ingress routes on the web UI app | One Express app, two auth schemes | One process | Mixes a loopback basic-auth browsing surface with an internet-facing surface; a routing bug exposes query APIs | Rejected: brief requires a separate surface |
| Separate ingress process and port (chosen) | `khipu ingress`, own Express app, own auth | Clean blast radius; can be the only thing behind the tunnel | One more container | Matches brief and security-hardening binding rules |
| Dynamic plugin discovery for modules | Scan a directory for route modules | No list edits | Hidden registration, harder to audit what is internet-facing | Rejected: explicit list is auditable and testable |
| Free-form module base paths | Modules choose paths | Flexible | Collisions, reserved-prefix rules, path confusion | Rejected: base path derived as `/v1/<id>` |

## Design Decisions

### Decision: Deployment profile instead of OS sniffing alone
- **Context**: Gating must differ between the Mac and the server, but a Linux developer machine is not necessarily a server.
- **Alternatives Considered**:
  1. `process.platform !== 'darwin'` means server.
  2. Explicit `KHIPU_DEPLOYMENT=local|server`, set by the image.
- **Selected Approach**: Option 2. `macos` capability is `process.platform === 'darwin'`; `local-session` capability is "deployment is not server". The Dockerfile sets `KHIPU_DEPLOYMENT=server`.
- **Rationale**: Explicit, testable, zero configuration for the operator, and does not change local behavior on the Mac.
- **Trade-offs**: One new setting; unknown values must fail fast.

### Decision: Generalize credential sources, not auth schemes
- **Context**: Downstream clients present tokens differently.
- **Selected Approach**: One token check with three credential sources (Bearer, Basic password, module header); no per-route "public" mode except the built-in `/healthz`.
- **Rationale**: Downstream modules cannot accidentally ship an unauthenticated route.

### Decision: Ingress hands modules the DB handle and a logger only
- **Context**: Modules need to write (device locations, callback acknowledgements).
- **Selected Approach**: `IngressContext = { db, log, now }`. Query surfaces are forbidden by an architecture test that scans `src/ingress/` and every file imported by `src/ingress/modules.ts`.
- **Trade-offs**: The rule is enforced by test rather than by the type system; acceptable for a single-owner codebase.

### Decision: Build vs adopt
- Adopted: Express 5 (already a dependency), `express.json` body limit, Node `crypto.timingSafeEqual`, SQLite `VACUUM INTO`, Docker `restart: unless-stopped` and `healthcheck`, compose secrets.
- Not adopted: `helmet` (two headers needed; not worth a dependency), `express-rate-limit` (32+ character random tokens make online guessing infeasible; the reverse proxy may rate limit), Passport (one scheme).

### Simplification
- No authenticated status endpoint beyond `/v1/ping`.
- No platform enable/disable override setting; capability plus configuration is sufficient.
- No backup scheduler or retention; operator uses host cron and their own off-host tool.
- No TLS in-process.

## Phase 5 Cross-Spec Amendments (2026-11-12)
Source: `.kiro/specs/phase5-cross-spec-decisions.md` (binding). Folded in: D2, D3, D4, D5, D6 (isolation allowances only), D10.

### Decision: Own the signed capability paths (D3, former notifier UC-1 and UC-2)
- **Context**: ntfy action buttons and Pushover links open a URL without an Authorization header, so the header-only ingress auth cannot serve them. The notifier design had proposed an upstream change in cloud-deployment files.
- **Selected Approach**: cloud-deployment owns `src/ingress/capability.ts` and the auth-step verification. Token and function signatures are taken verbatim from the notifier design (`<payload>.<exp>.<sig>`, per-module key `HMAC-SHA256(INGRESS_SIGNING_KEY, 'khipu-ingress-capability:v1:' + id)`, `signCapability`, `verifyCapability`, `capabilityFromLocals`). `CapabilityPathSpec` and `VerifiedCapability` are declared in `src/ingress/types.ts` and re-exported by `capability.ts`, because `IngressModule` (types layer) must reference them without importing the config-helper layer.
- **Details chosen here**: signature checked before expiry (so `capability-expired` is only logged for authentic tokens); a valid header credential always wins on a capability path (operator tools keep working) and leaves locals unset; HEAD is not treated as GET; without a key no request is authenticated by capability and one warning is logged when at least one registered module declares capability paths (with an empty or capability-free registry there is nothing to disable, so no warning noise); `readSigningKey` is shared by the ingress and minting processes so both apply the same 32-character rule; `Referrer-Policy: no-referrer` on every response; `redactCapabilityPath` for every ingress log line.
- **Trade-offs**: capability links still appear in proxy access logs and browser history; mitigated by short module-chosen lifetimes, notifier-side single use, and guide instructions to filter proxy logs. No key id or key list in v1: rotation revokes all links, acceptable for a single-user deployment.
- **Not owned here**: single use, one action per notification, and nonce-hash storage stay in the notifier (DB side).

### Decision: Full secret allowlist up front (D2)
- `SECRET_NAMES` and `SECRET_NAME_PATTERNS` include every Phase 5 secret, so slack-all-workspaces, llm-provider, notifier, and action-runner never edit `src/secret-files.ts`; their tasks only verify. Rule added for pattern names: an env key `<X>_FILE` is always the companion of `<X>`, so a pattern match never ends in `_FILE`.

### Decision: `IngressContext.env` and transitive isolation (D4, D6)
- Modules read settings from `ctx.env` (the env after secret-file resolution), which also makes them testable without mutating `process.env`.
- The isolation test follows the full transitive closure (a forbidden import two hops away is caught), skips type-only imports (erased at runtime), and allows DDL-only schema modules and `src/schema-registry.ts`, asserting they really are DDL-only. This spec defines no table, so it adds nothing to the schema registry.

### Decision: `resolveDataFile` in `src/db-path.ts` (D5)
- Placed next to `resolveDbPath` so the archive directory rule has one owner; default `join(dirname(resolveDbPath()), name)` is cwd-independent and lands in the persistent `/app/data` volume on the server. In-memory archives fall back to the default archive directory. The resolver never touches the file; owners report missing or invalid files.

### Decision: Guide documents `KHIPU_LLM_LOCAL_HOSTS` (D10)
- The guide shows an optional Ollama compose snippet and `KHIPU_LLM_LOCAL_HOSTS=ollama`; the setting's semantics and template entry belong to llm-provider. The compose file gains no default Ollama service.

## Risks & Mitigations
- Capability links leak through proxy access logs, browser history, or link previews: ingress-side redaction and no-referrer, module-chosen short lifetimes, side-effect-free GET handlers, notifier single use, and guide instructions to filter proxy logs.
- Parallel edits to `src/watch.ts` and `src/db.ts` by message-events: this spec touches only `isConfigured` (moved out), the startup loop, the DB open line, and adds `busy_timeout` in `initDb`; message-events owns `pollCycle` and `insertMessage`. Keep diffs local and rebase.
- `VACUUM INTO` key inheritance unknown: rekey fallback plus the unkeyed-open verification; a test fixes the behavior.
- Telegram first login is interactive and writes the session back to `.env`; in a container that write is lost. Mitigation: the guide instructs generating `TELEGRAM_SESSION_STRING` on the laptop first and copying it to the server.
- Slack session tokens from a datacenter IP may trigger Slack unusual-access checks: documented; detection belongs to slack-all-workspaces.
- The signal-cli container image name must be verified during implementation (candidate: the upstream `ghcr.io/asamk/signal-cli` image); it is an optional compose profile so the default stack does not depend on it.
- Each process start runs the FTS rebuild in `initDb`; with `busy_timeout` it waits instead of failing. Cost on a large DB is pre-existing and out of scope.

## References
- [onnxruntime-node on npm](https://npmjs.com/package/onnxruntime-node): prebuilt platform table, no musl.
- [transformers.js under node-alpine (HF forum)](https://discuss.huggingface.co/t/huggingface-transformers-library-wont-run-under-node-alpine/112570): Alpine failure report.
- [SQLite3MultipleCiphers FAQ](https://utelle.github.io/SQLite3MultipleCiphers/docs/faq/faq_overview): `VACUUM INTO` with keys, rekey pattern.
- [Drift encryption guide](https://drift.simonbinder.eu/platforms/encryption): `VACUUM INTO` followed by `PRAGMA rekey`.
- [SQLite VACUUM INTO](https://www.sqlite.org/lang_vacuum.html#vacuuminto): consistent snapshot semantics.
- [Telegram Bot API setWebhook](https://core.telegram.org/bots/api#setwebhook): `secret_token` header.

---

# Gap Analysis: cloud-deployment (2026-12-04)

Run `mx8llb29dyiy`, phase validate-gap. Measures the amended requirements against the current code and against the older `design.md` and `tasks.md`. Requirements are not yet approved (`spec.json`), so findings may also inform requirement revisions.

## Analysis Summary
- No requirement is delivered end to end: there is no `resolveDbPath`, deployment profile, platform gate, secret-file loader, ingress or backup command, and the container and CI files still use Node 20. Only a few criteria hold today (11.3 loopback publish of the web port, the default half of 11.1); the separate cache volume of 3.4 exists in name only.
- `design.md` and `tasks.md` predate criteria 2.6, 2.7, 4.6, 5.8, 5.9, 13.13 and 13.14 and reference none of them.
- Verification turned up defects the older design does not cover or gets wrong: wrong model cache path, daemon exit with zero adapters, Telegram session write in a read-only directory, `.dockerignore` leaks.
- Recommendation: hybrid (small new modules, thin edits to existing entrypoints), keeping the existing design structure and amending it.
- Overall effort **L**, risk **Medium**.

## Current state: what changed since the first research

| Shipped since | Effect on this spec |
|---|---|
| `src/khipu-sync-status.ts`, `src/db-readonly.ts` | New read-only open path that does not go through `initDb`. Computes the DB path before loading `.env`, and loads `.env` from the working directory (2.1, 2.6, 2.7). |
| `src/sync-agent/**`, `khipu setup-sync` | The Mac agent runs `src/watch.ts` directly (`node --import tsx`), bypassing the `khipu` router. Readiness is detected by the log texts `polling every ` and `Watch daemon started with no active adapters.` (`src/setup-sync.ts:23`) (5.8). |
| `src/platforms/zalo/history/cli.ts` (`khipu import zalo-history`) | One more archive writer using `'./khipuchat.db'`; needs the host gate before `openArchive` (2.1, 5.9). |
| `src/remote-mcp/**` | `khipu mcp --http` exists with `/healthz`; `isLoopbackHost` lives in `src/remote-mcp/config.ts`. The runner takes `dbPath` from `src/mcp.ts:78`. |
| Signal forwarding in `bin/khipu` and `src/khipu.ts` | `docker stop` now reaches the real process through the wrapper chain. |

## Corrections to the first research (verified on Node 24.15.0)
- "`initDb` sets no `busy_timeout`, so a reader can fail immediately" is wrong: `better-sqlite3-multiple-ciphers` defaults to 5000 ms (observed `PRAGMA busy_timeout` = 5000). Criterion 3.3 needs a test and at most an explicit pragma, not a behaviour change.
- "`VACUUM INTO` key inheritance unknown" is resolved for the installed version: a copy of a keyed WAL database is encrypted (unkeyed open fails with `SQLITE_NOTADB`, keyed open reads the row). The `PRAGMA rekey` fallback is unneeded; keep the unkeyed-open verification (12.3). Not yet tested: a source with `sqlite-vec` and FTS5 tables.

## Requirement-to-Asset Map

Tags: **Missing** (build), **Constraint** (existing code shapes the solution), **Unknown** (research).

| Req | Existing asset | Gap |
|---|---|---|
| 1.1 to 1.5 | `Dockerfile` (`node:20-alpine`, root, `npm link`) | **Missing**: Node 24 glibc base, non-root user, server profile. **Constraint**: `tsx` is a devDependency, so dev dependencies cannot be pruned from the runtime stage as things stand. |
| 2.1, 2.2, 2.5 | 18 `initDb` call sites plus the read-only open; two path conventions; `index --db` already takes precedence | **Missing**: one resolver. `scripts/test-mcp.sh` also assumes the project-root file. |
| 2.3, 2.4, 2.6 | `openArchiveReadOnly` creates nothing for a missing file | **Missing**: directory check, parent creation. **Constraint**: the resolver must stay side-effect free and creation must happen at write-open time. Design and task 1.1 put `mkdir` in the resolver, which would break 2.6. |
| 2.7 | `.env` is loaded from the cwd by `watch.ts`, `config.ts`, Slack sync, Zalo history; from the project root only by `mcp --http`; several entrypoints load none | **Missing**: project-root `.env` read of `KHIPU_DB_PATH` with process environment precedence, applied inside the resolver so direct starts and `npm run` scripts honor it. |
| 3.1, 3.2 | Compose mounts `db-data` at the file path | **Missing**: directory volume. **Constraint**: `media_file_path` is stored as an absolute path, so the media location must stay stable. |
| 3.3 | Default 5 s busy timeout, WAL | **Missing**: test only. **Unknown**: duration of the per-open FTS rebuild on a large archive, which holds the write lock and could exceed 5 s with four services restarting. |
| 3.4 | `hf-cache` at `/app/.cache/huggingface` | **Missing**: `src/embeddings.ts:32` hardcodes `~/.cache/khipuchat/models`, so `HF_HOME` and the designed volume have no effect. Mount that path (or add a setting). `src/ocr.ts` also downloads `eng.traineddata` into the cwd from a CDN, and `/app` is not writable by the non-root user. |
| 4.1, 4.2, 4.4, 4.6 | Compose `sync` shell loop; no restart policy or log limits | **Missing**: direct command, restart policy, bounded logging. **Constraint**: `watch.ts` with zero adapters has no timer and exits 0 (confirmed with an equivalent minimal script, not by running the daemon). Today the always-configured local-only platforms hide this; after gating, an unconfigured server would restart forever. |
| 4.3 | `watch.ts` drains for 30 s and exits 0 | Met within a 45 s grace period for the current code. **Constraint**: the 15 s plus 25 s figures belong to message-events, which is not implemented. This spec can set the grace period but cannot verify those two deadlines. |
| 4.5 | Remote MCP runner and `/healthz` | **Missing**: compose service. **Constraint**: binding `0.0.0.0` in the container prints the non-loopback warning; slim images have no `curl`; `env_file` requires `.env` to exist. |
| 5.1 to 5.3 | `LOCAL_ONLY_PLATFORMS` in `src/watch.ts` and a second copy in `src/account-registry.ts:23` | **Missing**: classification and gate. **Constraint**: the registry still synthesizes `default` accounts for iMessage, WhatsApp and Zalo, so the gate must apply after account listing; `tests/watch.test.ts` imports `isConfigured`. |
| 5.4, 5.5 | `selectedSignalBackend`; registry synthesizes a cli account | **Missing**: backend-aware requirement. **Constraint**: with a `khipu.config.json`, the cli account is not synthesized and must be listed in the file. |
| 5.6, 5.7, 5.9 | `khipu.ts` router, `sync-all.ts`, platform scripts, Zalo history CLI | **Missing**: gate in each path. `npm run sync:<platform>` bypasses the router; gating at the platform entry covers both. |
| 5.8 | `setup-sync` and supervisor | **Constraint**: keep the two readiness texts and the default `local` profile; add a regression test. |
| 6.1 to 6.4, 6.7 | Plain env only; remote MCP rejects an unresolved `MCP_TOKEN_*_FILE` | **Missing**: loader. **Constraint**: it must run before `loadRegistry()` in the router (`@account` check) and before import-time env reads (`src/config.ts`). The Mac agent and `npm run` scripts bypass the router: decide whether `watch.ts` also calls the loader. |
| 6.5, 6.6 | Value-free errors in `db-readonly.ts` and remote MCP | **Missing**: unencrypted warning. |
| 7, 8, 9, 15 | Nothing under `src/ingress`; patterns in `src/remote-mcp/{app,auth,runner,config}.ts` (digest comparison, `/healthz`, drain on signal) | **Missing**: whole ingress. **Constraint**: requirement 10 forbids importing `src/remote-mcp/**`, so shared helpers must be moved to a neutral module or reimplemented. |
| 10 | Nothing | **Missing**: transitive import test. |
| 11.1 to 11.3 | `startServer(host, port)`; compose already publishes `127.0.0.1:3333` | **Missing**: settings and guard. **Constraint**: basic auth covers `/api` only; `GET /` is unauthenticated and renders account names. |
| 12 | Nothing | **Missing**: `khipu backup` command and router entry. |
| 13.1 to 13.12 | `.env.example`, `docs/TOKENS.md`, `docs/REMOTE-MCP.md` | **Missing**: guide, template entries, completeness test. `docs/REMOTE-MCP.md` has text that must be updated once the loader and compose service exist. |
| 13.13 | `loadRegistry()` reads `khipu.config.json` from the cwd (`/app` in the image) | **Constraint**: needs a read-only file mount at `/app/khipu.config.json`; Docker creates a directory if the host file is absent, so it belongs in an override example. |
| 13.14 | `saveSessionString` writes `<cwd>/.env` | **Constraint**: `/app` is root-owned, so an interactive first login inside the container is expected to fail on write and lose the session. The guide should generate the session elsewhere. **Unknown**: whether one session string used by Mac and server at once is revoked by Telegram (`AUTH_KEY_DUPLICATED`); if so, the guide needs a separate session per host. |
| 14 | `ci.yml`: Node 20, `main` only, no image build; `release.yml` publishes multi-arch on tags | **Missing**: all of 14. |
| 16 | Nothing | **Missing**: `resolveDataFile`. |

### Image content exposure (affects 1.2 and 3)
`.dockerignore` matches only root-level `*.db`, so a local `docker build` copies `khipuchat.db-wal` (message content), `-shm`, `.zalo_session.json`, `.zalo_uids.json`, `.wwebjs_auth/` and any `khipu.config.json` into the builder stage. The final stage copies only selected directories, so these stay in build cache rather than in the published image. The design adds some of these exclusions; it should also cover `.zalo_uids.json`, `.env.*` and `khipu.config.json`.

## Implementation Approach Options

### Option A: Extend existing files
Put path resolution in `db.ts`, gating in `watch.ts` and `account-registry.ts`, secrets in `khipu.ts`, ingress routes on the web app.
- ✅ Fewest files
- ❌ `db.ts` and `khipu.ts` are already over 200 lines; read-only and ingress isolation rules become hard to enforce
- ❌ Ingress on the web app violates requirements 7.1 and 10

### Option B: New components for everything
New runtime-config layer, new daemon entry for server mode, separate ingress.
- ✅ Clean boundaries, no Mac regression risk in the old daemon
- ❌ Two daemons to keep in step, including with message-events; breaks requirement 4.1 intent

### Option C: Hybrid (recommended, matches the existing design)
New: `db-path.ts`, `deployment.ts`, `platform-capabilities.ts`, `secret-files.ts`, `src/ingress/**`, `web/bind.ts`, `backup.ts`. Thin edits: every DB open site, `watch.ts` startup, `sync-all.ts`, platform entries, Zalo history CLI, status listing, router, `web/server.ts`, container, compose, CI.
- ✅ One owner per rule; ingress isolation stays testable
- ❌ Wide, shallow diff over many entrypoints; needs a test that fails when a new literal DB path appears

Suggested order: foundation helpers, entrypoint adoption and gating, container and compose, ingress and capabilities, backup, CI and guide.

## Effort and Risk

| Area (requirements) | Effort | Risk | Reason |
|---|---|---|---|
| Container, compose, CI (1, 3, 4, 14) | M | Medium | Native modules on two architectures, cache and write permissions |
| DB location and data files (2, 16) | S | Low | Mechanical, many call sites |
| Gating and secrets (5, 6) | M | Medium | Mac agent regression, several bypass paths |
| Ingress and capabilities (7 to 10, 15) | M | Medium | Security-sensitive; patterns exist |
| Web bind, backup (11, 12) | S | Low | Backup behaviour now confirmed |
| Guide and template (13) | S | Low | Depends on the Telegram session finding |
| **Total** | **L** | **Medium** | |

## Carry into design
1. Cover 2.6, 2.7, 4.6, 5.8, 5.9, 13.13, 13.14 in design traceability and tasks.
2. Make the DB path resolver side-effect free; move directory creation to write-open (design, task 1.1).
3. Replace `HF_HOME` and its volume path with the real model cache path; decide where OCR data lives.
4. Keep the daemon alive with zero adapters while preserving the readiness texts.
5. Drop the rekey step from the backup flow, or keep it as defensive code with that stated.
6. Update the `busy_timeout` rationale (design, task 1.2).
7. Remove the "message-events is being implemented in parallel" note in `tasks.md` unless that work has started.
8. Extend `.dockerignore`.

## Research Needed
- Telegram: concurrent use of one session string on two hosts.
- tesseract.js: behaviour when its cache directory is not writable, and whether a `cachePath` setting is enough.
- Native module and model load smoke test on `linux/arm64` (1.2, 1.3).
- signal-cli daemon image name and socket permissions between containers (carried over).
- FTS rebuild duration on a production-size archive.

## Open scope observation
No requirement covers moving the existing Mac archive to the server, or how two independent archives (Mac-only sources on the Mac, network sources on the server) relate. The guide could describe copying a `khipu backup` file; media paths are absolute, so images would not follow without path handling.

---

# Design Update: cloud-deployment (2026-12-04)

Run `mx8llb29dyiy`, phase design (`/kiro-spec-design cloud-deployment -y`). Merge mode: the 2026-11 `design.md` was amended in place, not regenerated.

## Discovery type
Light (extension) discovery, plus two targeted web lookups for the open items carried from the gap analysis. Skills consulted: `kiro-spec-design` rules (design principles, light discovery, synthesis, review gate). No UI, accessibility, or web-platform skill applies (no front-end work in this spec).

## Codebase facts verified for this update
- 19 DB open sites: 18 `initDb` calls (watch, web, mcp, cli, ask, list, index-embeddings, zalo history CLI, 10 platform entries including signal) plus `openArchiveReadOnly` in `khipu-sync-status.ts`; `src/remote-mcp/runner.ts` receives its path from `src/mcp.ts`.
- `khipu sync <platform>[@account]` spawns `src/platforms/<platform>/sync.ts`; `khipu sync all` spawns `src/watch.ts`; the Mac agent runs `src/watch.ts` directly (`src/sync-agent/settings.ts`).
- `src/watch.ts` with zero adapters registers no timer, so the process ends; under `restart: unless-stopped` that is a restart loop.
- `src/embeddings.ts` caches models in `os.homedir()/.cache/khipuchat/models`; `HF_HOME` is not read. `src/ocr.ts` calls `createWorker('eng')`, which writes language data to the working directory; tesseract.js 5.1.1 accepts `cachePath` as a worker option. OCR errors are swallowed (returns null).
- Telegram writes the session back only after an interactive login (`runAuthWizard`); with `TELEGRAM_SESSION_STRING` set it only connects.
- `isLoopbackHost` lives in `src/remote-mcp/config.ts`.

## External lookups
- Telegram: one session (auth key) active in two places at once can be rejected with `AUTH_KEY_DUPLICATED` and invalidated (Pyrogram FAQ; Telegram MTProto docs allow several sessions per key within one client, not across clones). Implication: the guide tells the operator to create a dedicated server session instead of copying the Mac's. Sources: https://pyrogrom.readthedocs.io/en/latest/faq.html, https://core.telegram.org/mtproto/description, https://gram.js.org/getting-started/authorization
- signal-cli: no official container image was found; the README points to community images listed on the wiki; maintained community images expose JSON-RPC over TCP by default. Implication: no signal-cli service in the default compose file; the guide gives an override snippet with an operator-chosen image and a UNIX socket on a shared volume (the adapter only wires the socket). Sources: https://github.com/AsamK/signal-cli, https://hub.docker.com/r/startung/signal-cli, https://github.com/bbernhard/signal-cli-rest-api

## Synthesis outcomes
- Generalization: one host check (`hostRefusal`) serves the router path, `npm run` scripts, the serial sync's children, and the Zalo history import, by living in the platform entry instead of the router. The daemon and serial sync use the fuller `gatePlatform` (requirement then configuration).
- Generalization: one resolver owns the `KHIPU_DB_PATH` lookup, including the project-root `.env` read, so direct starts behave like router starts without loading the whole `.env` everywhere.
- Build vs adopt: Docker `json-file` rotation for 4.6 (no in-app log handling); tesseract.js `cachePath` instead of a custom download; `dotenv.parse` for the single-key `.env` read; `VACUUM INTO` encryption inheritance instead of a rekey step.
- Simplification: removed the router-level gate and `ResolveDeps.hostSupports`; removed the `signal` compose profile and its two volumes; removed `HF_HOME`; dropped `PRAGMA rekey`; the `busy_timeout` pragma stays only to pin the 5 s value.

## Design decisions in this update
- Resolver side-effect free; `ensureArchiveDir` called from `initDb` (2.4, 2.6).
- Zero-adapter keep-alive timer in `watch.ts`, readiness texts unchanged, guarded by a `setup-sync` regression test (4.2, 5.8).
- `model-cache` volume at `/home/node/.cache/khipuchat`; `KHIPU_OCR_CACHE_DIR` set by the image (3.4).
- `_FILE` resolution happens in `khipu` commands, `ingress/server.ts`, and `backup.ts`; direct `tsx` starts of the daemon and platform scripts do not resolve it because of import-time env reads (documented).
- `isLoopbackHost` moved to `src/loopback.ts` so the web UI does not import remote-mcp.
- Spawned-process tests for the daemon and platform entries run with a temp cwd and a minimal env so the developer's `.env`, registry, and credentials never leak into them.

## Remaining risks
- Embedding runtime load on `linux/arm64` is only build-tested in CI (QEMU); first arm64 deployment is a manual check.
- FTS rebuild duration per `initDb` on a production-size archive when several services restart together (pre-existing).
- Requirement 4.3's 15 s and 25 s deadlines depend on message-events; this spec verifies only the grace period and exit 0.
