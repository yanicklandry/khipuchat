// The doctor's usage text, shared by the router (`khipu doctor --help`) and the entry.
export const DEFAULT_STALE_HOURS = 24

export const DOCTOR_USAGE = `Usage: khipu doctor [--stale-hours <n>]

Check that khipuchat is healthy, without changing anything: the background sync agent
(installed, running, not crash-looping), each platform account's last sync and newest
message, the errors the daemon keeps hitting (with their fix), the Sync log size, the
Node version (Node 24 only), missing credentials and the remote MCP agent if installed.

Each finding is ok, info, warn or error. Exits 1 when any finding is an error, 0 otherwise,
so it can run from cron. On a host without launchd (Linux), the agent checks are skipped.

  --stale-hours <n>   Warn when an account has not synced, or has no new message, for
                      more than n hours (default ${DEFAULT_STALE_HOURS})`
