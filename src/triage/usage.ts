// The `khipu triage` usage text, shared by the router (`khipu triage --help`) and the command.
export const TRIAGE_USAGE = `Usage: khipu triage test --rules [--file <path>] [--message <id>]... [--recent <n>] [--json]
       khipu triage replay <message-id> [--rules-only] [--save] [--json]
       khipu triage log [--important] [--rule <id>] [--limit <n>] [--json]
       khipu triage show <decision-id> [--json]
       khipu triage status [--json]
       khipu triage feedback <decision-id> <not-important|important>

  test --rules   Validate the rules file and print problems and warnings; with --message or
                 --recent, show what the rules decide for those messages (no model, nothing stored)
  replay         Evaluate one archive message with the current rules and model, next to its
                 stored decision; --rules-only asks no model; --save stores it as a replay
  log            Recent decisions, newest first (default 20)
  show           One decision in full
  status         Enabled state, rules, model, consumer lag, 24 h counts, downstream consumers
  feedback       Record your judgment of a decision

See docs/TRIAGE.md.`
