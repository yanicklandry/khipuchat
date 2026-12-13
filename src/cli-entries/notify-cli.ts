// Entry of `khipu notify`: the only place that builds the shared wiring for the notify
// commands, so the approval offer arrives by injection (D14). Nothing else.
import { loadNotifyCliEnv, runNotifyCli } from '../notify/cli'
import { composeSharedWiring } from '../daemon-wiring'

loadNotifyCliEnv()
const shared = composeSharedWiring(process.env)
runNotifyCli(process.argv.slice(2), { offer: shared.approvalOffer })
  .then((code) => { process.exitCode = code })
  .catch((err: unknown) => {
    process.stderr.write(`khipu notify: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exitCode = 1
  })
