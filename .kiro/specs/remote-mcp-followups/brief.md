# remote-mcp review follow-ups (GitHub issue #11)

## Problem
Two low-priority findings from the adversarial review of remote-mcp were deferred: a trailing comma in a tool allowlist fails startup, and some helper logic is duplicated between `src/remote-mcp/*` and the stdio path in `src/mcp.ts`.

## Current State
`MCP_TOOLS_MUSE=list_chats,search_messages,` fails at startup with a clear error (deliberately fail-closed). The duplicated helpers work correctly.

## Desired Outcome
- Empty entries between commas in `MCP_TOOLS_<CLIENT>` are ignored, while an allowlist that is empty overall still fails startup.
- Duplicated helpers are consolidated where it reduces code, without the stdio path importing `express` or `src/remote-mcp`.
- GitHub issue #11 can be closed.

## Scope
- `src/remote-mcp/*` settings parsing and shared helpers; `src/mcp.ts` only for imports of the shared helpers.

## Constraints
- The stdio import graph must stay free of `express` and `src/remote-mcp` (guarded by `tests/mcp-entry.test.ts`).
- Remote MCP stays read-only and fail-closed on authentication.
