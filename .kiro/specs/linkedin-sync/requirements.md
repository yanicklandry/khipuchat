# Requirements Document

## Project Description (Input)
Full input: `brief.md` in this folder. It holds the confirmed export format, the owner decisions, and a default for every open point; where this summary is shorter, the brief applies.

**Who has the problem:** the khipuchat user who is a LinkedIn member and holds professional conversations there. Those messages are missing from the archive, so MCP, CLI, web and semantic search cannot find them.

**Current situation:** khipuchat has no LinkedIn support: no platform name and no importer. LinkedIn offers ordinary members no API that reads their messages, except a portability API limited to the EU/EEA and Switzerland, which the owner has dropped. The one route open to every member is the official data export ("Download your data"), a zip of CSV files with the messages in `messages.csv`. Its format was confirmed on a real export on 2026-12-30. The nearest precedent in the code is the Facebook export importer. Every built-in platform today must also have a sync adapter, so a platform that can only be imported does not exist yet.

**What should change:**
1. `khipu import linkedin-export <folder-or-zip>` (with `--account <name>`, `--me <profile-url>` and `--help`) stores the member's LinkedIn message history, and every search surface finds it like any other platform's.
2. Importing the same export twice adds nothing. Importing a newer export adds only what is new.
3. The import makes no request to LinkedIn and carries no account risk.
4. `linkedin` becomes a built-in platform that is imported but never synced: `khipu sync all`, `npm run sync` and the daemon skip it without output, `khipu doctor` does not report it as stale or missing credentials, and `khipu sync linkedin` (also with `@<account>`) prints the import command and exits 1.
5. The README explains how to request and import the export, and that new messages arrive only with a new export.

**Constraints:** official routes only and read-only: no LinkedIn API, unofficial client, session cookies, scraping or browser automation. No sending, attachment downloads or other LinkedIn data. No change to the archive schema or the shared insert helpers. The Facebook importer keeps its behaviour. Imported messages are recorded as `backfill`, so they raise no alerts. Output and logs never show message text, names, profile addresses or ids. The repository is public: tests use synthetic data only, and no real export or anything copied from one is committed. TypeScript on Node 24, synchronous better-sqlite3, files under 200 lines.

## Requirements
<!-- Will be generated in /kiro-spec-requirements phase -->
