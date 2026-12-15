// Test fixture: starts a watchdog with a node binary that does not exist (review finding 1).
// Run detached with `node --import tsx`: if the failed start signalled pid 0, it would kill only
// this fixture's own group. Prints "alive <null|dog>" and exits 0 when it survives.
import { startWatchdog } from '../../../src/actions/proc'

const dog = startWatchdog(process.pid, { nodePath: '/nonexistent/khipu-node', pollMs: 50 })
setTimeout(() => { process.stdout.write(`alive ${dog === null ? 'null' : 'dog'}\n`); process.exit(0) }, 500)
