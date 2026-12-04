# Gap Analysis: remote-mcp-followups

## Analysis Summary
- Requirement 1 is a one-function change in `src/remote-mcp/config.ts` (`parseAllowlists`), plus tests and two spots in `docs/REMOTE-MCP.md`.
- Requirement 2 finds very little to do: the substantive logic (tool definitions, dispatch, result formatting) is already shared through `src/tool-registry.ts`. The remaining repeats between the two paths are one or two lines each, and a shared helper would not shrink the source.
- Recommendation: fix the parser, leave the helpers separate, and record the inventory as the evidence for Requirement 2.2.
- Effort S, risk Low.

## Current State
- `src/remote-mcp/config.ts:132` (in `parseAllowlists`) splits on `,` and trims, keeping empty entries.
- `validateAllowlists` order: `empty-allowlist` (every entry blank), then `unknown-tool` (first entry not offered, which is how `''` fails today), then `allowlist-without-token`.
- Client tool sets are a `Set`; `runner.ts` `startupLines` reports `client.tools.size`.
- `src/mcp.ts` imports `./remote-mcp/runner` only through a dynamic `import()`; shared code already lives in `src/tool-registry.ts`.
- Baseline on Node 24.15.0: `npm test -- tests/remote-mcp tests/mcp` gives 11 files, 234 tests, all passing.

## Requirement-to-Asset Map

| Req | Existing asset | Gap |
|---|---|---|
| 1.1, 1.2 | `parseAllowlists` | Missing: blank entries are not dropped |
| 1.3 | `tools: Set`, `startupLines` | None once 1.1 is done |
| 1.4 | `empty-allowlist` check and message | None in behavior. With blanks dropped, the list is `[]`; `every` still returns true, though `length === 0` reads better |
| 1.5 | `unknown-tool` check | None once blanks are dropped; needs a test mixing blanks and an unknown name |
| 1.6 | `allowlist-without-token` check | None; needs a test with blanks |
| 1.7 | `docs/REMOTE-MCP.md:48` (rule), `:68` (startup failures) | Missing: statement that blank entries are ignored |
| 2.1, 2.2 | `src/tool-registry.ts` | See inventory below |
| 2.3 | `tests/mcp.test.ts`, `tests/mcp-spawn.test.ts`, `tests/security.test.ts` (`MCP_SECRET`) | None if stdio is untouched. Unknown: no test seen for the stdio startup messages' wording |
| 2.4 | `tests/remote-mcp-*.test.ts` | None |
| 2.5 | `tests/mcp-entry.test.ts` "mcp.ts module graph" | None |
| 2.6 | `auth.ts`, `session.ts` | None |

### Test coverage for Requirement 1
- `tests/remote-mcp-config.test.ts:129` already covers `' , '` and `''` as `empty-allowlist`.
- No existing test was seen that expects a trailing comma to fail, so no assertion needs reversing.
- To add: leading, trailing, doubled and whitespace-only entries with names (parsed set equals the clean list); blanks plus an unknown name; blanks plus no token.

## Duplication Inventory (remote path versus stdio path)

| Repeat | Locations | Share it? |
|---|---|---|
| `new Server({ name: 'khipuchat', version: '1.0.0' }, { capabilities: { tools: {} } })` | `mcp.ts:28-31`, `remote-mcp/session.ts:13` | No: 5 lines today; a factory (about 3 lines), its import and two call sites, with the `Server` type still imported for return types, is not smaller. It would also put SDK server construction in the registry that `ask.ts` loads |
| `toToolContent(await dispatchTool(name, args))` | `mcp.ts:46-47`, `session.ts:31` | No: both functions are already shared; a wrapper adds lines |
| `tools/list` handler | `mcp.ts:33-35`, `session.ts:16-18` | No: remote filters per client, so behavior differs |
| Bearer check | `mcp.ts:38-44`, `remote-mcp/auth.ts` | No: different transport, comparison and error shape |
| `stderr` writes | `mcp.ts`, `runner.ts`, `audit.ts`, `app.ts` | No: different formats, nothing real to share with stdio |

Repeats found inside `src/remote-mcp/` only (origin normalization in `config.ts:160` and `auth.ts:46`; IPv6 bracket stripping in `runner.ts` and `config.ts`) are not duplicates between the two MCP paths, so the requirements' boundary excludes them.

Issue #11 does not name the duplicated helpers, so the inventory comes from reading `src/mcp.ts`, `src/tool-registry.ts` and `src/remote-mcp/*`.

## Options

### Option A: Extend existing code only (parser fix, no consolidation)
Filter blank entries in `parseAllowlists`, test `tools.length === 0`, add tests, update the guide.
- Pros: smallest diff; `src/mcp.ts` untouched, so 2.3 and 2.5 hold by construction.
- Cons: issue #11's second checkbox is closed as "reviewed, nothing worth merging".

### Option B: New shared module
For example `src/mcp-shared.ts` holding server identity and a server factory, used by both paths.
- Pros: server name and version defined once.
- Cons: more source, which Requirement 2.2 rules out as the requirement is written; one more file.

### Option C: Parser fix plus a shared constant in `tool-registry.ts`
Export the server identity and capabilities from the registry and use them in both paths.
- Pros: a name or version change cannot miss a path.
- Cons: line count flat to slightly higher, so it does not meet 2.1's size condition; touches the stdio path for little value.

## Effort and Risk
- Effort: **S** (well under a day): one parser line, a few tests, two documentation sentences.
- Risk: **Low**: fail-closed checks stay; dropping blanks cannot add a tool that was not named.

## Recommendations for Design
- Preferred: Option A.
- State in the design that the earlier remote-mcp design line "split on commas, trim, drop nothing silently" (`.kiro/specs/remote-mcp/design.md:211`) is superseded for blank entries only.
- Keep the check order unchanged (`empty-allowlist`, `unknown-tool`, `allowlist-without-token`).
- Define "reduces the total amount of source code" as non-blank source lines, imports included.

## Research Needed
- None. No external dependency is involved.
