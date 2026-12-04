# Implementation Plan

- [x] 1. Build the read-only archive reader
  - Open the archive without writing, applying the optional encryption key by the same rule as the existing database setup; no schema, migration, index rebuild or extension loading
  - Answer, per platform and account, the recorded sync time and the newest archived message time
  - Treat only a nonexistent archive as missing (empty answers, nothing created); report every other failure as a typed error carrying one of the design's fixed, value-free reasons, detected at open time where possible
  - Tests on temporary database files cover: per platform and account isolation; unchanged file content and schema; missing archive creates no files; committed values returned during an open write transaction; each unreadable case (not a database, wrong key, empty schema, no permission, skipped when root); encrypted archive with the right key
  - Done when the new reader tests and the type check pass
  - _Boundary: ArchiveReader_
  - _Requirements: 2.1, 2.2, 2.5, 3.5, 4.1, 4.2, 4.3, 4.4_

- [x] 2. Rework the sync status command
- [x] 2.1 Add the freshness rule, line formatting and safe configuration error text
  - Resolve each account as recorded time, else newest message time, else never
  - Render headings and one line per account in the existing layout and platform order, omitting platforms without accounts; recorded and never lines byte-identical to today; fallback lines append the design's label after a time formatted the same way
  - Describe configuration load failures with the design's error table wording, without parser text or setting values, naming a missing variable only when it looks like a variable name
  - Add these beside the current behavior, which stays in place until 2.2
  - Carry every behavior covered by the existing printing tests over into tests of the new renderer
  - Done when unit tests for the rule, rendering and error descriptions (including real registry errors with a fake secret) pass
  - _Boundary: SyncStatusCommand_
  - _Depends: 1_
  - _Requirements: 1.5, 1.7, 2.1, 2.2, 2.3, 2.4, 2.6, 3.1, 3.2, 3.3, 3.5_

- [x] 2.2 Wire environment loading, registry and reader into the command run
  - Load the run directory's environment file without overriding existing process values; a missing or unreadable file counts as absent
  - Load accounts from the run directory's configuration with that environment; open the archive, which stays in the project directory as today, read-only with its key; render every line before writing; close the reader on all paths
  - Write nothing when there are no lines; on configuration or archive failure write one error line to stderr with the command's prefix, nothing to stdout, and exit 1
  - This task owns the archive error lines: turn each reader failure reason into the exact wording of the design's error table, including the archive path, and test every reason's line
  - Switch the script entrypoint to this run, remove the import-time database setup and the replaced printing function with its old tests (already carried over in 2.1), so importing the module has no side effects
  - Command tests with temporary run directories, each passing its own isolated environment object rather than the test process environment, cover: env-only Telegram and Slack accounts listed; existing values win; listed accounts equal the registry's; no environment file; invalid configuration with a fake secret; no environment values in output; never accounts exit 0; unreadable archive gives the prefixed table wording, exit 1 and no never lines; empty registry writes nothing
  - Done when these command tests and the type check pass
  - _Boundary: SyncStatusCommand_
  - _Depends: 1_
  - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7, 3.1, 3.4, 3.5, 4.1, 4.2, 4.4_

- [ ] 3. Validate the command end to end
  - The existing status smoke test also asserts empty stderr
  - A new case runs the real status script from a temporary directory holding an environment file with a fake Telegram setting, with every Telegram variable removed from the child environment, and expects Telegram to be listed
  - The script reads the project's local archive in both cases, so they require that archive to be absent, or readable without settings from the project's environment file
  - Done when the full test suite and type check pass under Node 24
  - _Requirements: 1.1, 3.4_

## Implementation Notes
- 1: `ArchiveReadError.message` is the reason text only; task 2.2 builds the full `khipu sync: cannot read the archive at <dbPath>: ...` line.
- 1: until 2.2 removes it, the old `tests/khipu-sync-status.test.ts` import runs `initDb` on the real project archive; run probes in a temp copy without `.env` and `*.db`.
- 2.1: new pure functions sit in `src/khipu-sync-status.ts` and reuse the private `formatTimestamp`; 2.2 must keep it, and should import `Platform` from `./platforms/types`.
- 2.2: command run tests live in `tests/khipu-sync-status-run.test.ts` (second file beside the one in the design's file plan, for size).
- 2.2: `resetModules` does not re-run an external `dotenv/config`; import side effects are tested in a fresh child process.
