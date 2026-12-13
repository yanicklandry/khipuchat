// Entry of `khipu triage`: the only place that builds the shared wiring for the triage
// commands, so the action catalog arrives by injection (D14). Nothing else.
import { loadTriageCliEnv, runTriageCli } from '../triage/cli'
import { composeSharedWiring } from '../daemon-wiring'

loadTriageCliEnv()
const shared = composeSharedWiring(process.env)
runTriageCli(process.argv.slice(2), { catalog: shared.actionCatalog })
  .then((code) => { process.exitCode = code })
  .catch((err: unknown) => {
    process.stderr.write(`khipu triage: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  })
