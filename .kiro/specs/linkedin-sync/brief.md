# Brief: linkedin-sync

Discovery date: 2026-12-29. Status: scope confirmed by the owner, requirements not started.

## Problem
LinkedIn messages are missing from the khipuchat archive, so MCP, CLI and web search cannot find professional conversations held there. LinkedIn is also the platform with the narrowest official access: most of what a connector would normally do (sign in, then read new messages) is not offered to a normal member.

## Current State
khipuchat has no LinkedIn support: no platform name, no importer, no adapter, no issue or earlier spec. The nearest precedent is `facebook-direct`: an importer for the platform's own export, plus a separate live path.

### What LinkedIn officially allows (checked 2026-12-29)

| Route | Reads the member's own messages? | Who can use it |
|---|---|---|
| Sign in with LinkedIn (OpenID Connect) | No. Name, email and photo only | Everyone |
| Share on LinkedIn (`w_member_social`) | No. Posting only | Everyone |
| Messages API | No read operation documented, sending only | Approved partners |
| Compliance API | Covers messages | Closed: "may not be requested" |
| Data export ("Download your data") | Yes: sent, received and archived | Every member, by hand, on the desktop website |
| Member Data Portability API (Member) | Yes: full snapshot, plus a change feed | Only members whose LinkedIn profile location is in the EU/EEA or Switzerland |

**Members outside the EU/EEA and Switzerland have only the export.** "Official LinkedIn login" cannot read messages for anyone. This project has no eligible account to test the API with.

## Desired Outcome
1. Any member can run `khipu import linkedin-export <folder-or-zip>` and find their full LinkedIn message history in MCP, CLI, web and semantic search. Importing a newer export later adds only what is new.
2. A member in the EU/EEA or Switzerland can instead (or as well) run `khipu sync linkedin`, and the daemon keeps LinkedIn current through the official API.
3. A member outside that region who tries the API gets a plain explanation and is pointed to the export, not a raw HTTP error.
4. Nothing in this spec breaks LinkedIn's User Agreement: no scraping, no cookies, no browser automation, no private endpoints.

## Approach
Owner decision (2026-12-29): **export import and API sync in one spec, read-only, official routes only.** The import serves every member. The API part serves members in the eligible region and stays untested on a real account until one of them tries it; the docs must say so.

### Part 1: export importer (first, works for everyone)
- Reads the zip or folder LinkedIn provides and takes `messages.csv` from it. No request to LinkedIn. The file name must match exactly (ignoring case): exports can also hold similar files for AI coaching chats, such as `learning_coach_messages.csv`, which are not conversations with people.
- Follows the shape of `src/platforms/facebook/export/` (source, parse, importer, cli) and is registered in `IMPORT_SCRIPTS` in `src/khipu.ts`.
- Column names seen in several independent public parsers: `CONVERSATION ID`, `CONVERSATION TITLE`, `FROM`, `SENDER PROFILE URL`, `TO`, `RECIPIENT PROFILE URLS` (older: `RECIPIENT PROFILE URL`), `DATE` (`2023-06-11 15:33:58 UTC`), `SUBJECT`, `CONTENT`, `FOLDER`, and in newer exports `ATTACHMENTS` and `IS MESSAGE DRAFT`. LinkedIn does not document this list, so columns are found by name, ignoring case and order.
- **There is no message id.** Identity must come from the content: conversation, sender, time, subject and text, plus a counter for true repeats within one export, as the Facebook importer does. The counter is for the export only (see the snapshot duplicates below).
- Drafts were never sent and are left out. Attachments are links, not files, in the parsers seen.

### Part 2: portability API adapter (second, eligible members only)
- The member creates their own LinkedIn developer app under LinkedIn's default company page, requests "Member Data Portability API (Member)", and generates a token by hand.
- History: `GET /rest/memberSnapshotData?q=criteria&domain=INBOX`, paged with `start` until "No data found".
- New messages: `GET /rest/memberChangeLogs?q=memberAndApplication&startTime=...`. LinkedIn normally starts recording events by itself after consent. Check with `GET /rest/memberAuthorizations?q=memberAndApplication` (its `regulatedAt` gives the start) and send the `POST` only if nothing is there.
- Both need the header `Linkedin-Version: 202312`.

## Official limits the spec must respect
- **Region**: eligibility follows the profile location. khipuchat never suggests changing it to gain access.
- **Change feed window**: at most 28 days back, and only from the moment of consent. A daemon that is off for longer has a gap, which must be detected and filled from a new snapshot, not ignored.
- **Polling**: LinkedIn recommends querying each member once an hour, with `count=10` (maximum 50). The default interval must not be faster than hourly. The feed covers all of the member's activity, not only messages, so one cycle keeps requesting until it has caught up.
- **Change feed cursor**: the next `startTime` is the latest `processedAt` received. It is inclusive, so the last event comes back each time and must be recognised.
- **Change feed event kinds**: events can be CREATE, UPDATE, PARTIAL_UPDATE or DELETE, and a DELETE has no body. An event can also arrive as failed and be replayed later; a failed event must not be stored as an empty message.
- **Token**: no refresh token for ordinary apps, so the member renews by hand. LinkedIn's general OAuth page says 60 days; one user reports 1 year for this product. Use the expiry LinkedIn returns or the member enters, never a fixed number, and have `khipu doctor` warn before it.
- **Snapshot readiness**: "No data found" also means "not built yet". One user waited about an hour for messages. This must not be recorded as an empty mailbox or a successful sync.
- **Snapshot duplicates**: the same user got 25,276 rows for 12,736 messages, and `total` is unreliable. Snapshot rows must be collapsed by content before they are stored, accepting that two truly identical messages become one. The export's repeat counter must never run on them: it would store every duplicate as a new message.
- **Export**: requested by hand. LinkedIn's page says both "within minutes" for a single category and up to 48 hours in the table that lists messages. The download is available for 72 hours. No request frequency limit is stated.
- **Rate limits**: not published for these endpoints. Back off on 429 and stop until the next cycle.

## Scope
- **In**: a built-in `linkedin` platform; the export importer and its CLI command; the API adapter (snapshot, change feed, multi-account); a sign-in or token setup step; `khipu doctor` checks (token expiry, region refusal, change-feed gap); `.env.example`, README and `docs/TOKENS.md` steps; tests with synthetic data only.
- **Out**: sending, reacting or marking as read; every unofficial method; InMail or messages from Sales Navigator and Recruiter inboxes beyond what the export or snapshot contains; edits and deletions of messages already stored (the shared insert keeps the first version; the design must say what it does with such events); downloading attachments that need a signed-in browser; other LinkedIn data (connections, posts, profile); requesting the export automatically.

## Boundary Candidates
- **Platform registration**: adding `linkedin` to `BUILTIN_PLATFORMS` and the tables keyed by it (requirements, credentials, adapter factory, label), and the token names to the allowlist in `src/secret-files.ts`, because an unlisted `_FILE` secret is not read. `simple-icons` has no LinkedIn icon, so the web UI needs the letter fallback or our own SVG. An export-only account must count as neither "misconfigured" nor "stale".
- **Export reading and parsing**: file in, neutral messages out. No database, no network.
- **API client**: HTTP, paging, headers and error meaning. No database.
- **Shared mapping**: one place that turns a neutral LinkedIn message into a chat and message row, used by both parts. The goal is that a message seen in the export, the snapshot and the change feed is stored once; this depends on unverified item 3. The rule for repeats differs per source.
- **Health and setup**: doctor checks and token setup.

## Out of Boundary
- **Unofficial access is a separate, later analysis** (next step below). This spec must not contain cookies, private endpoints, browser automation or a hidden switch for them.
- No change to the archive schema, the shared insert helpers, the daemon or the query surfaces, beyond registering the platform.
- The Facebook importer is not refactored here, unless the design finds a small part worth sharing (zip and folder reading in `source.ts` is the likely one).

## Upstream / Downstream
- **Upstream**: platform-abstraction, multi-account, incremental-sync, khipu-cli, khipu-doctor; message-events (an import must not alert on old messages).
- **Downstream**: triage-agent and notifier get LinkedIn messages through the API path only. A future unofficial live path would reuse the platform name and the shared mapping.

## Existing Spec Touchpoints
- **Extends**: none. New platform.
- **Adjacent**: facebook-direct (importer pattern, joining imported and live chats), plugin-system (a built-in `linkedin` name means a plugin can no longer use it), khipu-doctor.

## Constraints
- TypeScript on Node 24, synchronous better-sqlite3, files under 200 lines, no message text, names or ids in logs.
- No CSV library is installed. Message text contains commas, quotes and line breaks, so a real CSV parser is needed, either a small dependency or a tested one of our own.
- The token is a secret: `.env` or a `_FILE` secret, never printed.
- If the tasks phase goes past about 20 tasks, split Part 2 into its own spec (`linkedin-portability-api`) and ship Part 1 first.

## Unverified (item 1 before design, the rest during it)
1. **Gate before design: the real format of the export.** The header above comes from other people's parsers, and one guide says messages now arrive as HTML files, one per conversation. The answer decides the parser, the identity rule and the CSV dependency. Owner gate: request the export (Settings & Privacy, Data Privacy, Download your data), then record here only the header row, the file types and counts, and the file name pattern **with people's names replaced** (this repo is public). Never commit the export. If no real export is available by then, the design must cover both formats.
2. **How to tell which messages the owner sent.** Candidates: `FOLDER` equal to `SENT`, the profile present in the most conversations, or a `--me <profile-url>` option as a fallback.
3. **Whether the three sources can be matched.** The snapshot is reported to have the export's columns and no message id. The change feed has a message id, a thread id and person ids. So filling a gap from a new snapshot can store messages again that the feed already delivered, and the export and the API can disagree on text (one user says the export cuts and escapes comments). Until an eligible account proves a rule, treat "stored once" as unproven across sources.
4. **Whether the change feed returns both sent and received messages.** Not stated by LinkedIn. Its sample message event has an `actor` different from its `owner`, which suggests that received messages appear too.
5. **The scope name**: `r_dma_portability_self_serve` (LinkedIn's member page, and what worked for one user) against `r_dma_portability_member` (LinkedIn's API pages).
6. **The portability product's Terms**, which were not found during discovery. Read them before building Part 2, for limits on storage and on giving the data to an AI model.
7. **Whether change feed events carry names.** One user reports person ids only; LinkedIn's sample has a `processedActivity` with an expanded `author~`. If names are missing, take them from the snapshot and never overwrite a stored name with an id.
8. **Whether a sender stays the same between exports.** A contact who changes name or profile address could change the content-based identity and make old messages import twice.

## Next step after this spec: unofficial methods
Asked for by the owner, not started. LinkedIn's User Agreement forbids software that scrapes or copies the service, browser add-ons included (8.2, item 2), and bots or other unauthorized automated access (8.2, item 13). Accounts can be restricted, suspended or closed (3.4). Lead found so far: `mautrix-linkedin` (Go, AGPL-3.0, sign-in with browser cookies, history and live messages, whose changelog warns that LinkedIn may flag, lock or ban the account), which could follow the `fbbridge` pattern. Open questions: can it run without sending read receipts, and would a browser-based read of the owner's own inbox be safer.

## Sources
- LinkedIn: [data export](https://www.linkedin.com/help/linkedin/answer/a1339364), [portability eligibility](https://www.linkedin.com/help/linkedin/answer/a6214075), [User Agreement](https://www.linkedin.com/legal/user-agreement), [prohibited software](https://www.linkedin.com/help/linkedin/answer/a1341387)
- Microsoft Learn: [member portability](https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/member-data-portability-member/), [Snapshot API](https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/shared/member-snapshot-api), [snapshot domains](https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/shared/snapshot-domain), [Changelog API](https://learn.microsoft.com/en-us/linkedin/dma/member-data-portability/shared/member-changelog-api), [Messages API](https://learn.microsoft.com/en-us/linkedin/shared/integrations/communications/messages), [permissions](https://learn.microsoft.com/en-us/linkedin/shared/authentication/getting-access), [OAuth tokens](https://learn.microsoft.com/en-us/linkedin/shared/authentication/authorization-code-flow)
- User reports, not official: [portability API notes, October 2026](https://notes.nicolasdeville.com/api/linkedin-dma-api/), [export guide that describes HTML messages](https://takeoutday.org/guides/how-to-export-linkedin-data)
- Parsers read for the column names: `kenn-io/msgvault`, `thephm/linkedin_md`, `moritzWa/orbit`, `joy0349/panopticon`, `WireCatLabs/cli-core`
- Unofficial lead: [mautrix-linkedin](https://github.com/mautrix/linkedin), [its changelog](https://github.com/mautrix/linkedin/blob/main/CHANGELOG.md)
