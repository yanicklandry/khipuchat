# Design Document: remote-mcp-followups

## Overview

**Purpose**: This feature lets the archive owner leave stray commas in a remote MCP tool allowlist (`MCP_TOOLS_<CLIENT>`) without blocking startup, and settles the duplication finding from GitHub issue #11 with a recorded, measured decision.

**Users**: The owner who edits `.env` by hand before running `khipu mcp --http`, and maintainers of the two MCP paths (`src/mcp.ts` for stdio, `src/remote-mcp/*` for HTTP).

**Impact**: `parseAllowlists` in `src/remote-mcp/config.ts` drops entries that are blank after trimming. Every fail-closed startup check keeps its kind, order and message. The stdio path and the remote request path do not change. The operator guide gains one statement about blank entries.

### Goals
- `MCP_TOOLS_MUSE=list_chats,search_messages,` starts and gives `muse` exactly those two tools (1.1, 1.2, 1.3).
- An allowlist with no tool name, an unknown name or no matching token still stops startup, naming the setting (1.4, 1.5, 1.6).
- The duplication between the two MCP paths is inventoried and each repeat is decided by one measurable rule (2.1, 2.2).
- Both MCP paths keep their current behavior, and the stdio import guard stays green (2.3 to 2.6).

### Non-Goals
- Other separators (spaces, semicolons), wildcards or case folding in allowlists.
- Any change to tokens, `_FILE` settings, authentication, origins, host, port or audit lines.
- Consolidating repeats that exist only inside `src/remote-mcp/` (origin normalization, IPv6 bracket stripping).
- Issues #9 and #10; posting on or closing issue #11.

## Boundary Commitments

### This Spec Owns
- The rule for blank entries in `MCP_TOOLS_<CLIENT>`: an entry that is empty after `trim()` is dropped before validation, wherever it appears.
- The tests that pin this rule in `tests/remote-mcp-config.test.ts` and `tests/remote-mcp-runner.test.ts`.
- The operator-facing statement of the rule in `docs/REMOTE-MCP.md`.
- The duplication decision for Requirement 2: the inventory below and the measure used to apply 2.1 and 2.2.

### Out of Boundary
- The `RemoteMcpConfigError` union, `formatConfigError` messages and the validation order (`empty-allowlist`, then `unknown-tool`, then `allowlist-without-token`): reused unchanged, not redefined.
- `src/mcp.ts`, `src/tool-registry.ts`, `src/remote-mcp/session.ts`, `auth.ts`, `app.ts`, `audit.ts`, `runner.ts`: no source change.
- `tests/mcp-entry.test.ts`: the module-graph guard is relied on as is; this spec does not weaken or rewrite it.
- `.kiro/specs/remote-mcp/design.md`: left as the historical record. The line "split on commas, trim, drop nothing silently" is superseded for blank entries by this design only.
- GitHub issue #11: the owner comments on and closes it.

### Allowed Dependencies
- `src/remote-mcp/config.ts` keeps importing only `node:crypto` and `node:net`. No new import, no new package.
- Tests use the existing `vitest` suite, the `ok`/`err` helpers in `tests/remote-mcp-config.test.ts` and the `start`/`BASE_ENV` helpers in `tests/remote-mcp-runner.test.ts`.
- Dependency direction is unchanged: `mcp.ts` loads `remote-mcp/runner` only through the dynamic `import()` in `defaultMainDeps`; `remote-mcp/*` may import `tool-registry.ts`; `tool-registry.ts` imports nothing from either MCP path.

### Revalidation Triggers
- Any change to the meaning of an `MCP_TOOLS_<CLIENT>` entry (separators, wildcards, case) must re-check this spec's tests and the guide.
- Adding a static import from `src/mcp.ts` to any module outside `tool-registry.ts`, `db`, `setup-claude`, `query-handlers`, `image-handlers` or the MCP SDK must re-run `tests/mcp-entry.test.ts` and re-apply the duplication rule.
- A change to the validation order or to `RemoteMcpConfigError` must re-check 1.4 to 1.6.
- Moving server construction or dispatch out of `src/tool-registry.ts`, or a new repeat appearing in both MCP paths, re-opens the inventory under the same measure.

## Architecture

### Existing Architecture Analysis
- `parseRemoteMcpConfig(env, knownTools)` is a pure parser: injected env, injected tool names, discriminated-union result, first error wins.
- `parseAllowlists` builds `Map<suffix, { setting, tools: string[] }>` for every `MCP_TOOLS_*` key whose value is defined (an empty string counts as set). `validateAllowlists` then runs three passes in fixed order.
- Today a trailing comma yields an entry `''`; the `empty-allowlist` pass does not fire because another entry is non-empty, so the `unknown-tool` pass reports `''`. This is the only reason the trailing comma fails.
- Client tool sets are `ReadonlySet<string>`, so duplicates already collapse; `runner.ts` reports `client.tools.size`, and `session.ts` filters `tools/list` and gates `tools/call` on the same set.
- Tool definitions, dispatch and result formatting are already shared through `src/tool-registry.ts`.

### Architecture Pattern & Boundary Map

```mermaid
graph TB
    EnvFile[env settings] --> ParseAllowlists[parseAllowlists]
    ParseAllowlists --> ValidateAllowlists[validateAllowlists]
    ValidateAllowlists --> ClientConfig[RemoteMcpClient tools set]
    ValidateAllowlists --> ConfigError[RemoteMcpConfigError]
    ClientConfig --> Runner[runner startup lines]
    ClientConfig --> Session[session list and call gate]
    ConfigError --> Runner
    StdioServer[mcp.ts stdio server] --> Registry[tool-registry]
    Session --> Registry
```

**Architecture Integration**:
- Selected pattern: extend the existing pure parser in place. The change is a normalization step at the parse stage, so every downstream consumer (validation, runner, session) receives the cleaned list without knowing blanks existed.
- Domain boundaries: normalization lives in `parseAllowlists`; decisions (fail or accept) stay in `validateAllowlists`. The two MCP paths keep meeting only at `tool-registry.ts`.
- Existing patterns preserved: injected env, discriminated-union errors, fixed check order, no token in any error, lazy loading of the HTTP stack.
- New components: none.
- Steering compliance: remote MCP stays opt-in, read-only and fail-closed; the stdio path stays free of `express` and `src/remote-mcp`.

### Technology Stack

| Layer | Choice / Version | Role in Feature | Notes |
|-------|------------------|-----------------|-------|
| Backend / Services | TypeScript on Node 24 (existing) | Allowlist parsing in `src/remote-mcp/config.ts` | No new dependency |
| Infrastructure / Runtime | vitest (existing) | Config, runner and module-graph tests | Run with Node 24 (native module ABI) |

## File Structure Plan

### Modified Files
- `src/remote-mcp/config.ts`: `parseAllowlists` drops entries that are blank after trimming; the `empty-allowlist` test in `validateAllowlists` becomes `tools.length === 0`. Nothing else in the file changes.
- `tests/remote-mcp-config.test.ts`: new cases for blank entries (accepted lists, unknown name among blanks, blanks without a token); the existing `' , '` and `''` cases stay and keep expecting `empty-allowlist`.
- `tests/remote-mcp-runner.test.ts`: one startup case with a trailing comma in `MCP_TOOLS_BOT` that asserts the same `client=bot tools=2/<total>` line as the clean list, and one case with `MCP_TOOLS_BOT: ','` that resolves `1` and names the setting.
- `docs/REMOTE-MCP.md`: the allowlist paragraph states that empty entries are ignored; the startup-failure list states that an allowlist with no tool name stops startup.

### Decision Records (no source file)
- DuplicationDecision lives in this design (Cross-path section) and in `.kiro/specs/remote-mcp-followups/research.md`. It produces no source file by design; if a later change makes a repeat qualify, the shared code goes in `src/tool-registry.ts`, the only module both paths already import.

### Unchanged Files (verified by the existing suite)
- `src/mcp.ts`, `src/tool-registry.ts`, `src/remote-mcp/session.ts`, `auth.ts`, `app.ts`, `audit.ts`, `runner.ts`, `tests/mcp-entry.test.ts`.

## System Flows

```mermaid
flowchart TD
    Start[MCP_TOOLS value] --> Split[split on commas and trim]
    Split --> Drop[drop blank entries]
    Drop --> Empty{no entry left}
    Empty -->|yes| FailEmpty[empty-allowlist]
    Empty -->|no| Unknown{entry not offered}
    Unknown -->|yes| FailUnknown[unknown-tool]
    Unknown -->|no| Token{client has token}
    Token -->|no| FailToken[allowlist-without-token]
    Token -->|yes| Accept[client tools set]
```

Each pass runs over all allowlists before the next pass starts, as today, so the first error reported for a given env does not change except where a blank entry used to be reported as `unknown-tool`.

## Requirements Traceability

| Requirement | Summary | Components | Interfaces | Flows |
|-------------|---------|------------|------------|-------|
| 1.1 | Blanks with at least one name: start | AllowlistParser | `parseRemoteMcpConfig` ok result | Drop, Accept |
| 1.2 | Exactly the named tools | AllowlistParser, existing session gate | `RemoteMcpClient.tools` | Accept |
| 1.3 | Same usable-tool count | AllowlistParser, existing runner | `startupLines` `tools=n/total` | Accept |
| 1.4 | No tool name: refuse, non-zero, name setting | AllowlistValidator, existing runner | `empty-allowlist`, exit `1` | FailEmpty |
| 1.5 | Unknown name among blanks: refuse, name it | AllowlistValidator | `unknown-tool` | FailUnknown |
| 1.6 | Allowlist without token: refuse, name setting | AllowlistValidator | `allowlist-without-token` or `empty-allowlist` | FailToken |
| 1.7 | Guide states the rule | OperatorGuide | `docs/REMOTE-MCP.md` | none |
| 2.1 | Share repeats that shrink source | DuplicationDecision | inventory | none |
| 2.2 | Keep separate otherwise | DuplicationDecision | inventory | none |
| 2.3 | Stdio unchanged | DuplicationDecision (no stdio edit), existing stdio tests | `createMcpServer`, `runStdio` | none |
| 2.4 | Remote unchanged except 1.x | AllowlistParser scope, existing remote tests | session, auth, audit, runner | none |
| 2.5 | Stdio loads no remote code, guarded | existing module-graph guard | `tests/mcp-entry.test.ts` | none |
| 2.6 | Read-only, token required | existing auth and session | `auth.ts`, `session.ts` | none |

## Components and Interfaces

| Component | Domain/Layer | Intent | Req Coverage | Key Dependencies | Contracts |
|-----------|--------------|--------|--------------|------------------|-----------|
| AllowlistParser | Remote MCP config | Turn each `MCP_TOOLS_*` value into a list of non-blank trimmed names | 1.1, 1.2, 1.3, 2.4 | env (P0) | Service |
| AllowlistValidator | Remote MCP config | Fail closed on empty, unknown or orphan allowlists | 1.4, 1.5, 1.6 | known tool names (P0), token suffixes (P0) | Service |
| OperatorGuide | Docs | Tell the owner how blanks are treated | 1.7 | none | none |
| DuplicationDecision | Cross-path | Record which repeats are shared and why | 2.1, 2.2, 2.3, 2.5 | `tool-registry.ts` (P1) | none |

### Remote MCP config

#### AllowlistParser (`parseAllowlists` in `src/remote-mcp/config.ts`)

| Field | Detail |
|-------|--------|
| Intent | Normalize every `MCP_TOOLS_<CLIENT>` value into trimmed, non-blank tool names |
| Requirements | 1.1, 1.2, 1.3, 2.4 |

**Responsibilities & Constraints**
- Considers every env key starting with `MCP_TOOLS_` whose value is not `undefined`; an empty string still creates an allowlist entry (so `MCP_TOOLS_X=` is reported, not ignored).
- Splits on `,`, trims each part, and drops parts that are `''` after trimming. Order of the remaining names is preserved; duplicates are kept here and collapse later in the client `Set`.
- Does not judge validity: an unknown or misspelled name passes through unchanged for the validator.

**Dependencies**
- Inbound: `parseRemoteMcpConfig`: supplies env and sorted keys (P0)
- Outbound: AllowlistValidator: receives the normalized map (P0)

**Contracts**: Service [x]

##### Service Interface
```typescript
interface Allowlist {
  readonly setting: string            // e.g. "MCP_TOOLS_MUSE"
  readonly tools: readonly string[]   // trimmed, never contains ''
}

// Module-private; signature unchanged.
function parseAllowlists(env: NodeJS.ProcessEnv, keys: readonly string[]): Map<string, Allowlist>
```
- Preconditions: `keys` are the env keys (sorted by the caller).
- Postconditions: for every returned `Allowlist`, `tools.every((t) => t !== '' && t === t.trim())`. The map key is the setting suffix.
- Invariants: a value with at least one non-blank part yields the same `tools` as that value with every blank part removed.

#### AllowlistValidator (`validateAllowlists` in `src/remote-mcp/config.ts`)

| Field | Detail |
|-------|--------|
| Intent | Reject allowlists that grant nothing, grant an unknown tool, or belong to no client |
| Requirements | 1.4, 1.5, 1.6 |

**Responsibilities & Constraints**
- Pass 1: any allowlist with `tools.length === 0` returns `{ kind: 'empty-allowlist', setting }`. This replaces `tools.every((t) => t === '')`, which is equivalent once blanks are dropped but reads as the rule it enforces.
- Pass 2: the first name not in `knownTools` returns `{ kind: 'unknown-tool', setting, tool }`. A blank can no longer be that name.
- Pass 3: an allowlist whose suffix has no token returns `{ kind: 'allowlist-without-token', setting }`.
- Pass order and the `RemoteMcpConfigError` union are unchanged. For a blank-only allowlist with no token (`MCP_TOOLS_X=,` and no `MCP_TOKEN_X`), pass 1 wins and the message names the setting, which satisfies 1.6.

**Dependencies**
- Inbound: AllowlistParser output (P0)
- External: `knownTools` from `TOOL_DEFINITIONS` via the runner (P0)

**Contracts**: Service [x]

##### Service Interface
```typescript
// Module-private; signature unchanged.
function validateAllowlists(
  allowlists: ReadonlyMap<string, Allowlist>,
  knownTools: readonly string[],
  clientSuffixes: ReadonlySet<string>,
): RemoteMcpConfigError | undefined
```
- Postconditions: returns `undefined` only when every allowlist has at least one name, every name is offered, and every allowlist has a token.

**Implementation Notes**
- Integration: `runRemoteMcp` already logs `formatConfigError(error)` and resolves `1` on any config error (`runner.ts:106-107`), which gives 1.4 to 1.6 their non-zero exit and message.
- Validation: config and runner tests listed in Testing Strategy.
- Risks: none to access control; dropping blanks can only remove entries that matched no tool.

### Docs

#### OperatorGuide (`docs/REMOTE-MCP.md`)
Summary only. The paragraph after the `.env` example adds: empty entries (for example a trailing comma) are ignored. The startup-failure bullet becomes: an `MCP_TOOLS_<CLIENT>` that contains no tool name (empty, or only commas and spaces), names an unknown tool, or has no matching `MCP_TOKEN_<CLIENT>`. Covers 1.7.

### Cross-path

#### DuplicationDecision

| Field | Detail |
|-------|--------|
| Intent | Apply 2.1 and 2.2 with one measurable rule and record the outcome |
| Requirements | 2.1, 2.2, 2.3, 2.5 |

**Rule**: a repeat is shared only if the total count of non-blank source lines (imports included) across `src/` goes down and neither path changes behavior. Otherwise it stays separate.

**Inventory and outcome**

| Repeat between the paths | Where | Outcome | Reason |
|---|---|---|---|
| Tool definitions, dispatch, result formatting | `tool-registry.ts` | Already shared | Nothing left to merge |
| `new Server({ name: 'khipuchat', version: '1.0.0' }, { capabilities: { tools: {} } })` | `mcp.ts:28-31`, `session.ts:13` | Separate | A factory adds a function, an export and imports while `Server` is still imported for return types: no line saving. It would also put SDK server construction into the registry that `ask.ts` loads |
| `toToolContent(await dispatchTool(name, args))` | `mcp.ts:46-47`, `session.ts:31` | Separate | Both functions are already shared; a wrapper adds lines |
| `tools/list` handler | `mcp.ts:33-35`, `session.ts:15-17` | Separate | Remote filters per client: different behavior |
| Bearer check | `mcp.ts:38-44`, `remote-mcp/auth.ts` | Separate | Different transport, comparison and error shape: sharing changes behavior |
| `stderr` startup and log writes | `mcp.ts`, `runner.ts`, `audit.ts`, `app.ts` | Separate | Different formats and channels |

**Outcome**: no repeat meets the 2.1 condition, so no shared module is created and `src/mcp.ts` is not edited. 2.3 and 2.5 then hold by construction and are confirmed by the existing suite. This inventory is the evidence for the second checkbox of issue #11.

## Error Handling

### Error Strategy
No new error kind and no message change. The only behavioral change is that a blank entry is never reported: inputs that used to fail as `unknown-tool` with `tool: ""` now either start (some name present) or fail as `empty-allowlist` (no name present).

| Input `MCP_TOOLS_MUSE` (token set) | Before | After |
|---|---|---|
| `list_chats,search_messages,` | `unknown-tool` `""` | starts, 2 tools |
| `,list_chats` / `list_chats,,search_messages` / `list_chats, ,` | `unknown-tool` `""` | starts |
| `''`, `' '`, `','`, `' , , '` | `empty-allowlist` | `empty-allowlist` (unchanged) |
| `list_chats,,drop_db` | `unknown-tool` `""` | `unknown-tool` `"drop_db"` |
| `list_chats,` with no `MCP_TOKEN_MUSE` | `unknown-tool` `""` | `allowlist-without-token` |

### Monitoring
Unchanged: the runner prints `client=<name> tools=<n>/<total>` per client at startup, which is where the owner confirms the effective allowlist.

## Testing Strategy

Run under Node 24 with `npm test -- tests/remote-mcp tests/mcp`, then the full suite. Baseline before the change: 11 files, 234 tests passing.

### Unit tests (`tests/remote-mcp-config.test.ts`)
- 1.1, 1.2: `it.each` over `'list_chats,search_messages,'`, `',list_chats,search_messages'`, `'list_chats,,search_messages'`, `'list_chats, ,search_messages'`, `' , list_chats , , search_messages , '`: `ok(...)` succeeds, `allowlisted` is `true`, and the sorted tool set equals `['list_chats', 'search_messages']`, the same as the clean value.
- 1.3: for the same inputs, `tools.size` equals the size for `'list_chats,search_messages'`.
- 1.4: the existing `' , '` and `''` cases still return `empty-allowlist`; add `','` and `',,'`.
- 1.5: `'list_chats,,drop_db,'` returns `{ kind: 'unknown-tool', setting: 'MCP_TOOLS_MUSE', tool: 'drop_db' }`.
- 1.6: `MCP_TOOLS_BOT: 'list_chats,'` with only `MCP_TOKEN_MUSE` returns `allowlist-without-token` naming `MCP_TOOLS_BOT`; `MCP_TOOLS_BOT: ','` with no `MCP_TOKEN_BOT` returns an error naming `MCP_TOOLS_BOT`.

### Integration tests (`tests/remote-mcp-runner.test.ts`)
- 1.1, 1.3: `start({ ...BASE_ENV, MCP_TOOLS_BOT: 'list_chats,search_messages,' })` logs `client=bot tools=2/<total>`, the same line as the clean `BASE_ENV`.
- 1.4: `runRemoteMcp` with `MCP_TOOLS_BOT: ','` resolves `1` and the log contains `MCP_TOOLS_BOT` and `lists no tools`.

### Regression guards (existing, unchanged)
- 2.3: `tests/mcp.test.ts`, `tests/mcp-spawn.test.ts`, `tests/security.test.ts` (`MCP_SECRET`).
- 2.4, 2.6: `tests/remote-mcp-session.test.ts`, `remote-mcp-auth.test.ts`, `remote-mcp-http.test.ts`, `remote-mcp-audit.test.ts`, `remote-mcp-parity.test.ts`.
- 2.5: `tests/mcp-entry.test.ts` "mcp.ts module graph" must stay green and unedited.
- 2.3, 2.4: `git diff --stat` for the feature shows no change under `src/` other than `src/remote-mcp/config.ts`.

## Security Considerations
- Dropping blank entries cannot widen access: a blank never matched a tool, and an allowlist that ends up with no name still fails rather than falling back to "all tools".
- Absent `MCP_TOOLS_<CLIENT>` keeps meaning all tools; present but nameless keeps meaning failure. The two cases stay distinct because an empty-string value still creates an allowlist entry.
- No error path gains token content; tokens are untouched by this change.
