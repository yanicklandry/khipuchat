// Test fixture: a stand-in sync daemon that runs the queued action runs of a temp archive with
// the real action runner, until the test kills it with SIGKILL (a simulated crash).
// argv: <archive path> <actions config path> <watchdog: on | off>. Run with `node --import tsx`.
import { initDb } from '../../../src/db'
import { startActionRunner } from '../../../src/actions/runtime'

const [dbPath, configPath, watchdog] = process.argv.slice(2)
const db = initDb(dbPath)
const runtime = startActionRunner({
  env: { KHIPU_ACTIONS_CONFIG: configPath }, mode: 'once', db, watchdog: watchdog !== 'off', killGraceMs: 300,
  isAlive: () => false, log: (line) => { process.stderr.write(`${line}\n`) },
})
if (runtime === null) process.exit(3)
void runtime.runPending(Date.now() + 60_000)
