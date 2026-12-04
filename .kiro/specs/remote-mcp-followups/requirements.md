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

## Introduction
The adversarial review of remote-mcp deferred two low-priority findings (GitHub issue #11). First, an owner who leaves a trailing comma in a client's tool allowlist cannot start the remote MCP endpoint. Second, some helper logic is repeated between the remote and the local (stdio) MCP paths. This feature makes allowlist parsing tolerate stray commas without loosening what a client may access, and removes duplication where that makes the code smaller, without changing what either MCP path does.

## Boundary Context
- **In scope**: how empty entries in `MCP_TOOLS_<CLIENT>` are treated; the operator documentation for that rule; consolidating logic duplicated between the remote and stdio MCP paths.
- **Out of scope**: any change to token settings, authentication, `MCP_ALLOWED_ORIGINS`, port or host settings, or audit lines; other separators or wildcards in allowlists; new tools or settings; secret-file loading (GitHub issue #10); the hyphen search crash (GitHub issue #9); refactoring unrelated to the duplication between the two MCP paths.
- **Adjacent expectations**: this feature narrows one startup rule of the remote-mcp spec: an empty entry is no longer reported as an unknown tool. The rest of that spec's behavior still applies. Commenting on or closing GitHub issue #11 is the owner's action once the requirements below are met.

## Requirements

### Requirement 1: Tolerant tool allowlist parsing
**Objective:** As the archive owner who edits settings by hand, I want stray commas in a tool allowlist to be ignored, so that a harmless typo does not stop the remote MCP endpoint from starting.

#### Acceptance Criteria
1. When `khipu mcp --http` starts and an `MCP_TOOLS_<CLIENT>` value contains empty or whitespace-only entries (leading, trailing, or between two commas) together with at least one tool name, the remote MCP endpoint shall ignore those entries and start.
2. When empty entries have been ignored, the remote MCP endpoint shall let that client list and call exactly the named tools, as it would for the same list written without the empty entries.
3. When the remote MCP endpoint starts with such a list, it shall report the same number of usable tools for that client as for the same list written without the empty entries.
4. If an `MCP_TOOLS_<CLIENT>` setting is present but contains no tool name (an empty value, only whitespace, or only commas and whitespace), then the remote MCP endpoint shall refuse to start, exit with a non-zero status, and name the setting as listing no tools.
5. If an `MCP_TOOLS_<CLIENT>` value contains a non-empty entry that is not an offered tool name, then the remote MCP endpoint shall refuse to start, exit with a non-zero status, and name the setting and that entry, whether or not the value also contains empty entries.
6. If an `MCP_TOOLS_<CLIENT>` setting exists for a client that has no token, then the remote MCP endpoint shall refuse to start and name the setting, whether or not the value contains empty entries.
7. The project documentation for the remote MCP endpoint shall state that empty entries in a tool allowlist are ignored and that an allowlist with no tool name stops startup.

### Requirement 2: Consolidated helpers without behavior change
**Objective:** As a maintainer, I want logic shared by the two MCP paths to be defined once where that makes the code smaller, so that a later change cannot update one path and miss the other.

#### Acceptance Criteria
1. Where the remote and stdio MCP paths repeat the same logic and sharing it reduces the total amount of source code, the khipuchat project shall define that logic once and use it from both paths.
2. If sharing a repeated piece of logic would not reduce the total amount of source code, or would change the behavior of either path, then the khipuchat project shall leave it separate.
3. The stdio MCP server shall offer the same tools, return the same results and errors, apply the same `MCP_SECRET` check, and print the same startup messages as before consolidation.
4. The remote MCP endpoint shall keep the same responses, authentication, per-client tool limits, audit lines, and startup messages as before consolidation, except for the allowlist behavior in Requirement 1.
5. When the stdio MCP server is loaded, it shall load neither the remote MCP endpoint nor its web server library, and the project test suite shall fail if it does.
6. The remote MCP endpoint shall remain read-only and shall reject every request, other than the health check, that lacks a valid client token.
