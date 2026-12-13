// The `khipu notify` usage text, shared by the router (`khipu notify --help`) and the command.
export const NOTIFY_USAGE = `Usage: khipu notify status
       khipu notify log [--limit <n>] [--status <status>] [--text]
       khipu notify test [--target <id>] [--urgency <low|normal|high|critical>] [--dry-run]

  status   Enabled state, targets and credential presence (never values), callback links,
           verdict feed lag, counts for the last 24 h, last failure per target
  log      Recent notifications, newest first (default 20, max 500); --text adds the sent text
  test     Send one test notification through the route for the current presence, bypassing
           quiet hours and collapse; --target sends to one target; --dry-run sends nothing

See docs/NOTIFY.md.`
