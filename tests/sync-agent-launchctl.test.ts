import { describe, expect, it, vi } from 'vitest'
import {
  createLaunchctlClient,
  findDaemonChild,
  parsePrintLastExitCode,
  parsePrintPid,
  parsePrintRuns,
  runCommand,
  type CommandResult,
  type CommandRunner,
} from '../src/sync-agent/launchctl'

const LABEL = 'com.khipuchat.sync'
const DAEMON = '/Users/example/khipuchat/src/watch.ts'

// `launchctl print gui/<uid>/com.khipuchat.sync`, recorded on macOS and trimmed.
const PRINT_WITHOUT_PID = `gui/501/com.khipuchat.sync = {
\tactive count = 0
\tpath = /Users/example/Library/LaunchAgents/com.khipuchat.sync.plist
\ttype = LaunchAgent
\tstate = spawn scheduled

\tprogram = /Users/example/.nvm/versions/node/v24.15.0/bin/node
\targuments = {
\t\t/Users/example/.nvm/versions/node/v24.15.0/bin/node
\t\t/Users/example/khipuchat/node_modules/.bin/tsx
\t\t/Users/example/khipuchat/src/sync.ts
\t}

\tworking directory = /Users/example/khipuchat

\tenvironment = {
\t\tOSLogRateLimit => 64
\t\tXPC_SERVICE_NAME => com.khipuchat.sync
\t}

\tdomain = gui/501 [100015]
\tasid = 100015
\tminimum runtime = 10
\texit timeout = 5
\truns = 106235
\tlast exit code = 1

\tresource coalition = {
\t\tID = 1349
\t\ttype = resource
\t\tstate = active
\t\tactive count = 1
\t\tname = com.khipuchat.sync
\t}

\tjob state = exited
\tproperties = keepalive | runatload | inferred program
}
`

const PRINT_WITH_PID = PRINT_WITHOUT_PID.replace(
  '\tstate = spawn scheduled\n',
  '\tstate = running\n',
).replace('\truns = 106235\n', '\truns = 1\n\tpid = 4321\n')

// `ps -A -ww -o pid=,ppid=,command=`
const PS_OUTPUT = `    1     0 /sbin/launchd
  900     1 /bin/zsh -il
  950   900 node /Users/example/khipuchat/bin/khipu sync all
  951   950 /usr/local/bin/node --import tsx ${DAEMON}
 4321     1 /usr/local/bin/node --import tsx /Users/example/khipuchat/src/sync-agent/supervisor.ts /Users/example/Library/Logs/khipuchat-sync.log ${DAEMON}
 4330  4321 /Users/example/khipuchat/node_modules/@esbuild/darwin-arm64/bin/esbuild --service=0.27.0 --ping
 4400  4321 /usr/local/bin/node --import tsx ${DAEMON}
`

const NOT_FOUND: CommandResult = {
  status: 113,
  stdout: '',
  stderr: `Bad request.\nCould not find service "${LABEL}" in domain for user gui: 501\n`,
}

function ok(stdout = ''): CommandResult {
  return { status: 0, stdout, stderr: '' }
}

function fakeRunner(respond: (file: string, args: readonly string[]) => CommandResult) {
  return vi.fn<CommandRunner>(respond)
}

function clientWith(run: CommandRunner) {
  return createLaunchctlClient({ uid: 501, label: LABEL, run })
}

function recordingSleep() {
  return vi.fn(async (_ms: number) => {})
}

function totalSlept(sleep: ReturnType<typeof recordingSleep>): number {
  return sleep.mock.calls.reduce((total, [ms]) => total + ms, 0)
}

describe('parsePrintPid', () => {
  it('reads the pid of a running job', () => {
    expect(parsePrintPid(PRINT_WITH_PID)).toBe(4321)
  })

  it('returns null for a loaded job with no process', () => {
    expect(parsePrintPid(PRINT_WITHOUT_PID)).toBeNull()
  })

  it('ignores a pid line inside a nested block', () => {
    const nested = PRINT_WITHOUT_PID.replace('\t\tID = 1349\n', '\t\tID = 1349\n\t\tpid = 77\n')
    expect(parsePrintPid(nested)).toBeNull()
  })
})

describe('findDaemonChild', () => {
  it('picks the supervisor child running the daemon and ignores a daemon started elsewhere', () => {
    expect(findDaemonChild(PS_OUTPUT, 4321, DAEMON)).toBe(4400)
  })

  it('returns null when the supervisor has no daemon child', () => {
    const withoutDaemon = PS_OUTPUT.replace(/^ 4400 .*\n/m, '')
    expect(findDaemonChild(withoutDaemon, 4321, DAEMON)).toBeNull()
  })

  it('does not return the supervisor itself, whose arguments also name the daemon', () => {
    expect(findDaemonChild(PS_OUTPUT, 1, '/Users/example/other/src/watch.ts')).toBeNull()
    expect(findDaemonChild(PS_OUTPUT, 4400, DAEMON)).toBeNull()
  })

  it('matches a daemon path containing spaces', () => {
    const script = '/Users/example/My Projects/khipuchat/src/watch.ts'
    const output = ` 12  10 /usr/local/bin/node --import tsx ${script}\n`
    expect(findDaemonChild(output, 10, script)).toBe(12)
  })
})

describe('parsePrintRuns and parsePrintLastExitCode', () => {
  it('read the crash-looping job of the recorded output', () => {
    expect(parsePrintRuns(PRINT_WITHOUT_PID)).toBe(106235)
    expect(parsePrintLastExitCode(PRINT_WITHOUT_PID)).toBe(1)
  })

  it('return null when launchd has not recorded them', () => {
    const fresh = '\tstate = running\n\tlast exit code = (never exited)\n'
    expect(parsePrintRuns(fresh)).toBeNull()
    expect(parsePrintLastExitCode(fresh)).toBeNull()
  })

  it('ignore fields of nested blocks', () => {
    const nested = '\tendpoints = {\n\t\truns = 9\n\t\tlast exit code = 3\n\t}\n'
    expect(parsePrintRuns(nested)).toBeNull()
    expect(parsePrintLastExitCode(nested)).toBeNull()
  })
})

describe('createLaunchctlClient', () => {
  it('looks up the job in the user gui domain', () => {
    const run = fakeRunner(() => ok(PRINT_WITH_PID))

    expect(clientWith(run).getJob()).toEqual({ pid: 4321, runs: 1, lastExitCode: 1 })
    expect(run.mock.calls).toEqual([['/bin/launchctl', ['print', `gui/501/${LABEL}`]]])
  })

  it('reports a loaded job without a process', () => {
    expect(clientWith(fakeRunner(() => ok(PRINT_WITHOUT_PID))).getJob()).toEqual({
      pid: null,
      runs: 106235,
      lastExitCode: 1,
    })
  })

  it('returns null when launchctl cannot find the job', () => {
    expect(clientWith(fakeRunner(() => NOT_FOUND)).getJob()).toBeNull()
  })

  it('does not treat a failed lookup as proof that the job is gone', () => {
    const run = fakeRunner(() => ({ status: -1, stdout: '', stderr: 'spawnSync ETIMEDOUT' }))
    expect(clientWith(run).getJob()).toEqual({ pid: null })
  })

  it('unloads, enables and registers with argument arrays and returns the results', () => {
    const failure: CommandResult = { status: 5, stdout: '', stderr: 'Bootstrap failed: 5' }
    const run = fakeRunner((_file, args) => (args[0] === 'bootstrap' ? failure : ok()))
    const client = clientWith(run)
    const plist = '/Users/example/Library/LaunchAgents/com.khipuchat.sync.plist'

    expect(client.bootout()).toEqual(ok())
    expect(client.enable()).toEqual(ok())
    expect(client.bootstrap(plist)).toEqual(failure)
    expect(run.mock.calls).toEqual([
      ['/bin/launchctl', ['bootout', `gui/501/${LABEL}`]],
      ['/bin/launchctl', ['enable', `gui/501/${LABEL}`]],
      ['/bin/launchctl', ['bootstrap', 'gui/501', plist]],
    ])
  })

  it('finds the daemon pid from an untruncated process listing', () => {
    const run = fakeRunner(() => ok(PS_OUTPUT))

    expect(clientWith(run).findDaemonPid(4321, DAEMON)).toBe(4400)
    expect(run.mock.calls).toEqual([['/bin/ps', ['-A', '-ww', '-o', 'pid=,ppid=,command=']]])
  })

  it('returns no daemon pid when the process listing fails', () => {
    const run = fakeRunner(() => ({ status: 1, stdout: PS_OUTPUT, stderr: 'ps: error' }))
    expect(clientWith(run).findDaemonPid(4321, DAEMON)).toBeNull()
  })
})

describe('waitUntilGone', () => {
  it('returns at once, without sleeping, when the job is already gone', async () => {
    const sleep = recordingSleep()

    await expect(clientWith(fakeRunner(() => NOT_FOUND)).waitUntilGone(45_000, sleep)).resolves.toBe(true)
    expect(sleep).not.toHaveBeenCalled()
  })

  it('polls every 500 ms until the job disappears', async () => {
    let lookups = 0
    const run = fakeRunner(() => (++lookups < 4 ? ok(PRINT_WITH_PID) : NOT_FOUND))
    const sleep = recordingSleep()

    await expect(clientWith(run).waitUntilGone(45_000, sleep)).resolves.toBe(true)
    expect(sleep.mock.calls).toEqual([[500], [500], [500]])
  })

  it('returns false at the timeout when the job stays loaded', async () => {
    const run = fakeRunner(() => ok(PRINT_WITH_PID))
    const sleep = recordingSleep()

    await expect(clientWith(run).waitUntilGone(45_000, sleep)).resolves.toBe(false)
    expect(totalSlept(sleep)).toBe(45_000)
    expect(run).toHaveBeenCalledTimes(91)
  })

  it('does not sleep past a timeout that is not a multiple of the interval', async () => {
    const sleep = recordingSleep()

    await expect(clientWith(fakeRunner(() => ok(PRINT_WITH_PID))).waitUntilGone(1_200, sleep)).resolves.toBe(false)
    expect(sleep.mock.calls).toEqual([[500], [500], [200]])
  })
})

describe('runCommand', () => {
  it('passes arguments literally, with no shell', () => {
    expect(runCommand('/bin/echo', ['$HOME; exit 3'])).toEqual(ok('$HOME; exit 3\n'))
  })

  it('returns the exit status and stderr of a failing command', () => {
    const result = runCommand(process.execPath, ['-e', 'process.stderr.write("no"); process.exit(7)'])
    expect(result).toEqual({ status: 7, stdout: '', stderr: 'no' })
  })

  it('reports a program that cannot be launched instead of throwing', () => {
    const result = runCommand('/Users/example/missing-program', [])
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('ENOENT')
  })

  it('keeps output larger than the spawnSync default buffer', () => {
    const result = runCommand(process.execPath, ['-e', 'process.stdout.write("x".repeat(3_000_000))'])
    expect(result.status).toBe(0)
    expect(result.stdout).toHaveLength(3_000_000)
  })
})
