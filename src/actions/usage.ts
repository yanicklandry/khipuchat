// `khipu action` help text, a leaf so the command router can show it without loading the CLI.
export const ACTIONS_USAGE = `Usage: khipu action check
       khipu action list
       khipu action log [--action <id>] [--status <status>] [--limit <n>]
       khipu action show <run id>
       khipu action run <action id> [--param name=value]... [--queue] [--dry-run]
       khipu action approve <run id>
       khipu action cancel <run id>

  check      Validate khipu.actions.json and check each command on this host (non-zero on a problem)
  list       Each action with its policy, effective auto state, host, enabled state and parameters
  log        Recent runs, newest first (default 20)
  show       One run in full, with its output excerpts
  run        Run an action now with the same checks and limits as any run, and print the outcome
    --queue    Queue it for the daemon instead of running it here
    --dry-run  Print the command, arguments and parameter environment; execute and record nothing
  approve    Approve a run awaiting approval (queues it for the daemon)
  cancel     Cancel a run awaiting approval or queued

See docs/ACTIONS.md.`
