# Requirements Document

## Project Description (Input)

### Who has the problem
The khipuchat owner who configures Remote MCP (`khipu mcp --http`) by editing `.env` by hand, and maintainers of the MCP code (GitHub issue #11, two low-priority findings deferred from the adversarial review of remote-mcp).

### Current situation
- `MCP_TOOLS_MUSE=list_chats,search_messages,` (trailing comma) fails startup with a clear error. This is deliberate, fail-closed behavior.
- Some helper logic is duplicated between `src/remote-mcp/*` and the stdio path in `src/mcp.ts`. The duplicated helpers work correctly.

### What should change
- Empty entries between commas in `MCP_TOOLS_<CLIENT>` are ignored, while an allowlist that is empty overall still fails startup.
- Duplicated helpers are consolidated where it reduces code, without the stdio path importing `express` or `src/remote-mcp`.
- GitHub issue #11 can be closed.

### Scope
`src/remote-mcp/*` settings parsing and shared helpers; `src/mcp.ts` only for imports of the shared helpers.

### Constraints
- The stdio import graph must stay free of `express` and `src/remote-mcp` (guarded by `tests/mcp-entry.test.ts`).
- Remote MCP stays read-only and fail-closed on authentication.

## Requirements
<!-- Will be generated in /kiro-spec-requirements phase -->
