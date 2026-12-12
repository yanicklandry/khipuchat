# Parallel lanes: build every open khipuchat item, review, merge

A playbook for Claude Code, adapted from `tran-track/docs/agents/parallel-lanes.md`. One **control session** reads what is left, starts **lane sessions** (one worktree, branch and PR each), and each lane builds, reviews adversarially, tests, merges and closes itself out.

## Simple usage
1. Open Claude Code in the repo and say:
   > Follow `docs/agents/parallel-lanes.md` for this repo. This repo is solely mine: you and every lane may commit, push and merge PRs into `master`.
2. That session becomes the control session: it shows the wave plan and starts up to 4 lane sessions. Leave it open.
3. Answer the questions it groups for you (owner gates). Nothing else is needed while lanes work.
4. Check where things stand at any time in `docs/agents/lanes-status.md` (who builds what, what waits for you) or with `/tukuy-progress` (what is left, in order).
5. To continue later, say: "Follow `docs/agents/parallel-lanes.md`. Read `docs/agents/lanes-status.md` first and continue from there."

Never run `tukuy` (the pipeline) while lanes are working: it would build the same specs again.

## 0. Permissions
- khipuchat is a personal project: lanes commit, push their branch, open the PR (with its description) and merge it into `master` without asking.
- **No PR comments, issue comments or reviews** on GitHub unless the owner asks for them in the starting prompt. Put the review findings and their fixes in the PR description instead.
- Always forbidden: force-push; rebase, amend or squash of a pushed branch (merge `origin/master` into it instead); committing secrets, `.env`, session files, `khipuchat.db` or any private message data; deploying, creating cloud accounts, tokens or secrets; publishing the MCP endpoint (Tailscale Funnel); anything `CLAUDE.md` forbids.

## 1. Read the project first (control session)
- `CLAUDE.md`, `README.md`, `.kiro/steering/` (product, tech, structure, roadmap).
- Specs and order: `.kiro/steering/roadmap.md` (Phase 5 and 6 dependencies), `.kiro/specs/<slug>/` (brief, requirements, design, tasks), `.kiro/specs/phase5-cross-spec-decisions.md` (D1 to D18, binding on every Phase 5 spec), `.tukuy/queue.json` (`ready` = to build, `done` = skip, `failed` / `in-progress` = look at the spec's tasks.md and logs).
- Checks, all under **Node 24** (the native SQLite module is ABI-locked; `export PATH=$HOME/.nvm/versions/node/v24.15.0/bin:$PATH`):
  - `npm ci` in a fresh worktree (its `postinstall` applies `patches/`; never `--ignore-scripts`)
  - `npm run typecheck`
  - `npm test`
  - CI (`.github/workflows/ci.yml`) also builds and smoke-tests the Docker image.
- Each spec's owner gates (see section 4).

## 2. Plan the waves
- A spec starts only when every spec it depends on is merged (roadmap "Dependencies").
- Shared files: `src/khipu.ts` (CLI router), `src/watch.ts`, `src/db.ts`, `package.json` / `package-lock.json`. Additive edits from two lanes are fine; merge `origin/master` before merging the PR and re-run the checks. A lane that changes dependencies runs `npm install` after that merge so the lockfile stays consistent.
- `.tukuy/queue.json` and the roadmap checkboxes are updated by the **control session** after each merge, not by lanes, so lanes never conflict on them.
- At most 4 lanes at once.

Show the wave plan (wave, lane, items, depends on, gate) before starting, then start wave 1 without waiting unless something is unclear.

## 3. Each lane, in order
1. **Worktree and branch** `feat/<slug>` (or `fix/<slug>`) from the latest `origin/master`, then `npm ci` under Node 24.
2. **Spec**: if only a brief exists, write requirements, design and tasks next to it (Kiro style, `/kiro-spec-requirements`, `/kiro-spec-design`, `/kiro-spec-tasks`), then implement with `/kiro-impl <slug>` task by task. Approved specs go straight to `/kiro-impl`.
3. **Checks**: typecheck and the full test suite, all green before going on.
4. **PR**: push, open a PR with what changed, why, and how to test (folder, command, expected result).
5. **Adversarial review**: start a fresh review subagent and give it the diff, not your conclusions. It tries to break the change: data loss or archive corruption, private data leaving the machine, auth and permissions, race conditions in the daemon, wrong states or labels, error paths, and claims about libraries checked against their source in `node_modules`. It reports findings ranked, each marked CONFIRMED or PLAUSIBLE.
6. **Fix** every confirmed finding (and plausible ones that are cheap), add a test per fix where possible, re-run the checks, and add a "Review" section to the PR description: findings and how each was fixed.
7. **Validate** a spec with `/kiro-validate-impl <slug>` when all its tasks are done; a NO-GO is fixed in the same PR.
8. **Merge**: merge `origin/master` into the branch if it moved, re-run the checks, then `gh pr merge --merge --delete-branch`.
9. **Close out**: run `/close-conversation` in the lane. The lane is finished only when it reports "All green, safe to close". Its last message is `LANE DONE <slug> <PR url>` (or `LANE WAITING <slug> <question>`).

## 4. Owner gates: stop, never guess
At a gate:
- Push the work done so far and keep the PR open (merge the parts that do not depend on the answer only if they stand on their own).
- Add a checkbox `Waiting for owner: <question>` to the PR body.
- End with `LANE WAITING <slug> <question>`. The control session groups every open question into one message.

Known khipuchat gates:
- Anything that starts a real messaging session on this Mac: `src/watch.ts`, a real `khipu sync <platform>`, installing a LaunchAgent. WhatsApp and Zalo can open a QR login with nobody watching; never run them unstubbed "to check".
- Real credentials or accounts: Slack session tokens, Muse Spark / OpenAI-compatible API keys, ntfy, Pushover, Telegram bot, OwnTracks.
- macOS permission prompts (location for presence-context).
- Exposing an endpoint to the internet, cloud servers, deploys.
- Deleting archive data or backups.
- Product choices left open in a spec (for example what "generate the ADV report" runs, for action-runner).

## 5. The control session
- Writes no code itself.
- Keeps one status table: lane, items, branch, PR, state (working, review, merged, waiting for owner).
- When a lane starts: moves its spec to `in-progress` in `.tukuy/queue.json`. After each merge: moves it to `done`. One small commit on `master` each time, then it starts the next wave as soon as its dependencies are merged. Does not poll lanes; reacts to their reports.
- Keeps `docs/agents/lanes-status.md` current: the queued items and their lanes, and everything that waits for the owner.
- Groups the owner's questions into one message.
- At the end: lists what was merged and what waits for the owner, gives how to run the final `master` (`node bin/khipu ...` under Node 24), then runs `/close-conversation` itself.

## Progress view: `/tukuy-progress`
`tukuy progress --json` (shown by the `/tukuy-progress` skill) still works here and only reads. Keep it for "what is left, in what order", with these limits:
- It reads `.tukuy/queue.json`, so it is only right if the control session moves specs to `in-progress` and `done` as lanes start and merge.
- Its minutes come from past tukuy pipeline runs (about 21 per spec). A lane also writes a PR, gets a review, fixes and merges, so it takes longer: read the numbers as relative sizes.
- It does not know about lanes, PRs or owner gates. Its "needs you" list stays empty even when a PR waits for the owner, and it does not list work outside the queue (dependency bumps, PR fixes). `lanes-status.md` covers those.

## Style
No em dash and no `->` in files or messages (use `:` and `=>`).
