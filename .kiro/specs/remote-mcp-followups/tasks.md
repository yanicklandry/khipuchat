# Implementation Plan

- [x] 1. Ignore empty entries in client tool allowlists
  - Write the failing configuration and startup tests first and see them fail, then drop entries that are blank after trimming, wherever they appear; run under Node 24
  - The empty-allowlist check now means "no entry left"; error kinds, messages and check order stay as they are
  - Accepted: trailing, leading, doubled and whitespace-only entries yield the same tool set and tool count as the clean list
  - Rejected: an empty value, only whitespace or only commas report an empty allowlist; an unknown name among blanks is named; a list with at least one name plus blanks, for a client with no token, reports allowlist-without-token; a blank-only list with no token reports an empty allowlist
  - Startup: a trailing comma starts and reports the same usable-tool line as the clean list; a comma-only allowlist exits with status 1, naming the setting and saying it lists no tools (this case already passes before the change)
  - Done when the new and existing configuration and startup tests pass and the settings parser is the only application code changed
  - _Boundary: AllowlistParser, AllowlistValidator_
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6_

- [x] 2. State the allowlist rule in the remote MCP operator guide
  - Say that empty entries, such as a trailing comma, are ignored
  - Say that an allowlist with no tool name (empty, or only commas and spaces) stops startup
  - Done when the guide contains both statements and agrees with the behavior of task 1
  - _Boundary: OperatorGuide_
  - _Requirements: 1.7_

- [x] 3. Confirm both MCP paths are otherwise unchanged
  - Run the full test suite under Node 24, not only the MCP subset, so the shared-secret security tests are included; also run the type check
  - Confirm the module-graph guard passes unedited: the stdio server loads neither the remote endpoint nor the web server library
  - Compare against the commit preceding task 1, including the working tree: the only application-code change (tests, guide, spec and run-state files excluded) is the remote settings parser, matching the design decision to share no helper
  - Done when the full suite and type check pass and the comparison shows no other application source file; any failure is reported with its output
  - _Depends: 1, 2_
  - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.6_
