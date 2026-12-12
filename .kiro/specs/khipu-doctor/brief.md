# khipu doctor: health check for the archive and the sync daemon

## Problem
The background sync daemon was crash-looping (see setup-sync-stale-path) and the archive went stale for weeks without anyone noticing. There is no single command that says whether khipuchat is healthy.

## Current State
`khipu sync-status` shows last sync times only, and misses env-configured accounts (see sync-status-env-accounts). Nothing checks the launchd agent, the log size, or the Node version against the native-module ABI lock.

## Desired Outcome
`khipu doctor` reports, with a clear ok / warn / error per check:
- whether the sync launch agent is installed and really running (not exiting and restarting);
- the last successful sync and newest archived message per platform and account, warning when nothing is new for a configurable period (default 24 h);
- the sync log size;
- the running Node version against the Node 24 ABI lock of `better-sqlite3-multiple-ciphers`;
- missing or incomplete credentials for configured platforms.
It exits non-zero when any check fails, so it can run from cron or the watch daemon.

## Scope
- New `khipu doctor` CLI command and its checks, with tests using injected launchctl, filesystem and clock.
- Out of scope: automatic repair, and push notifications (notifier spec).

## Constraints
- Read-only: never modifies the database, plist or logs.
- macOS launchd checks are skipped with an info line on Linux (cloud-deployment).
