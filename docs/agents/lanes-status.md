# Lanes status

The control session keeps this page current (see `parallel-lanes.md` section 5). Updated 2026-12-12, 14:30 (UTC+8).

## The 7 queued items and their lanes

`tukuy status` listed 7 `ready` items. A lane starts only when the items it depends on are merged, and at most 4 lanes run at once, so the last three wait their turn. Two more lanes (A and B) handled work that was not in that list.

| Item | Lane | State | Waits for |
|---|---|---|---|
| message-events | C | PR #15 merged. Follow-up PR #17 (daemon sync time, D1) waits for the owner | owner decision on PR #17 |
| khipu-doctor | E | working | none |
| slack-all-workspaces | F | started | none |
| presence-context | G | started | none |
| triage-agent | none yet | not started | presence-context merged (llm-provider and message-events are merged) |
| notifier | none yet | not started | triage-agent, slack-all-workspaces |
| action-runner | none yet | not started | notifier |

Outside the 7:

| Item | Lane | State |
|---|---|---|
| setup-sync-stale-path (background sync) | A | done: PR #13, agent reinstalled without WhatsApp, validation GO |
| cloud-deployment re-validation | B | done: PR #14, validation GO |
| search fix (issue #9) | B | done: PR #12 |
| dependency alerts | B | working |
| llm-provider | D | done: PR #16 |

## What the owner needs to do

Decisions lanes are waiting on:
- [ ] PR #17: how to land the daemon sync-time write (D1). Options (a), (b) and (c) are in the PR description; the lane recommends (a).

Gates later lanes will raise (have them ready):
- [ ] slack-all-workspaces: Slack session tokens (`xoxc` and the `d` cookie) for a live check.
- [ ] presence-context: macOS location permission, and OwnTracks on the phone.
- [ ] notifier: an ntfy topic, a Pushover account or a Telegram bot.
- [ ] action-runner: the command that generates the ADV report.
- [ ] llm-provider (optional): a live Muse Spark check with a real key; the command is in PR #16.

Hands-on, no lane can do these:
- [ ] Zalo: the saved session was rejected. Remove `.zalo_session.json`, run `node bin/khipu sync zalo` (Node 24) and scan the QR code.
- [ ] iMessage: give Full Disk Access to the Node 24 binary (`$HOME/.nvm/versions/node/v24.15.0/bin/node`), then restart the agent: `launchctl kickstart -k gui/$(id -u)/com.khipuchat.sync`.
- [ ] zalo-history-probe-window task 4: run `node bin/khipu import zalo-history` on Zalo PC once logged in and once logged out.
- [ ] WhatsApp: wait for a whatsapp-web.js release with the pairing fixes (see `patches/README.md`), then link again.
- [ ] Optional: publish the remote MCP endpoint (Tailscale Funnel), delete the old Zalo backup.

## How to continue

- **The control session is still open:** nothing to do but answer its grouped questions. It starts the next lane as soon as one merges.
- **After a break or a new day:** open Claude Code in the repo and say:
  > Follow `docs/agents/parallel-lanes.md`. Read `docs/agents/lanes-status.md` first and continue from there.
- **Do not run `tukuy` (the pipeline) while lanes are working.** It would build the same specs a second time. `tukuy status` and `tukuy progress` only read and are safe.
