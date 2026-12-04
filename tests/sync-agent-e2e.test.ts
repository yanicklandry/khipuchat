// The assembled sync agent: the installer writes the definition into a temporary
// home, and a stand-in for launchd runs exactly what that definition says (guard,
// supervisor, a harmless daemon, both streams appended to the temporary log).
// launchd is never called and src/watch.ts is never started.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createInstallDeps, installSyncAgent, type InstallDeps } from '../src/setup-sync'
import { createLaunchctlClient, runCommand, type CommandRunner, type LaunchctlClient } from '../src/sync-agent/launchctl'
import { SYNC_AGENT_LABEL } from '../src/sync-agent/settings'

// Every test here starts real processes, each loading tsx.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 })

const PROJECT_ROOT = path.resolve(__dirname, '..')
const REAL_DAEMON = path.join(PROJECT_ROOT, 'src', 'watch.ts')
const hasPlutil = process.platform === 'darwin' && fs.existsSync('/usr/bin/plutil')

/** Reports where it runs, "polls", writes to both streams and drains on SIGTERM. */
const HEALTHY_DAEMON = `const where: string = process.cwd()
console.log('stand-in cwd ' + where)
console.log('stand-in node ' + process.execPath)
console.error('stand-in error output')
process.on('SIGTERM', () => {
  console.log('stand-in draining')
  setTimeout(() => {
    console.log('stand-in stopped')
    process.exit(0)
  }, 500)
})
setInterval(() => {}, 1000)
console.log('[standin/default] polling every 300000ms')
`

const FAILING_DAEMON = `console.error('stand-in cannot load its accounts')
process.exit(1)
`

interface Definition {
  readonly ProgramArguments: string[]
  readonly WorkingDirectory: string
  readonly EnvironmentVariables: Record<string, string>
  readonly StandardOutPath: string
  readonly StandardErrorPath: string
}

let dir: string
let daemonScript: string
let agents: ChildProcess[]

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-agent-e2e-'))
  daemonScript = path.join(dir, 'stand-in-daemon.ts')
  agents = []
})

afterEach(async () => {
  // Each agent leads its own process group, so this also removes its daemon.
  for (const agent of agents) {
    const running = agent.exitCode === null && agent.signalCode === null
    try {
      process.kill(-(agent.pid as number), 'SIGKILL')
    } catch {
      // The whole group has already ended.
    }
    if (running) await once(agent, 'exit')
  }
  fs.rmSync(dir, { recursive: true, force: true })
})

/** Parsed by the system's own plist reader, as launchd would parse it. */
function readDefinition(plistPath: string): Definition {
  const result = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(`plutil failed: ${result.stderr}`)
  return JSON.parse(result.stdout) as Definition
}

/** Starts a definition with only what launchd would give it. */
function launch(definition: Definition, extraEnv: Record<string, string>): ChildProcess {
  if (definition.ProgramArguments.includes(REAL_DAEMON)) throw new Error('refusing to start the real daemon')
  const stdout = fs.openSync(definition.StandardOutPath, 'a')
  const stderr = fs.openSync(definition.StandardErrorPath, 'a')
  try {
    const [file, ...args] = definition.ProgramArguments
    const agent = spawn(file, args, {
      cwd: definition.WorkingDirectory,
      env: { ...definition.EnvironmentVariables, HOME: dir, TMPDIR: os.tmpdir(), ...extraEnv },
      stdio: ['ignore', stdout, stderr],
      detached: true,
    })
    agents.push(agent)
    return agent
  } finally {
    fs.closeSync(stdout)
    fs.closeSync(stderr)
  }
}

/** Lets only the process listing reach the system. */
const onlyPs: CommandRunner = (file, args) => {
  if (file !== '/bin/ps') throw new Error(`unexpected command in a test: ${file}`)
  return runCommand(file, args)
}

/**
 * The real installer over a temporary home with the stand-in daemon. `bootstrap`
 * launches the written definition; nothing else about the service manager is real.
 */
function setUp(options: { beforeLaunch?: () => void; env?: Record<string, string> } = {}) {
  const real = createInstallDeps({
    projectRoot: PROJECT_ROOT,
    homeDir: path.join(dir, 'home'),
    nodePath: process.execPath,
    uid: process.getuid?.() ?? 0,
    run: onlyPs,
  })
  const paths = { ...real.paths, daemonScript }
  const processes = createLaunchctlClient({ uid: 0, label: SYNC_AGENT_LABEL, run: onlyPs })
  const ok = { status: 0, stdout: '', stderr: '' }
  let agent: ChildProcess | null = null

  const launchctl: LaunchctlClient = {
    getJob: () =>
      agent === null ? null : { pid: agent.exitCode === null && agent.signalCode === null ? (agent.pid ?? null) : null },
    bootout: () => {
      throw new Error('no earlier agent exists in these tests')
    },
    waitUntilGone: async () => true,
    enable: () => ok,
    bootstrap: (plistPath) => {
      options.beforeLaunch?.()
      agent = launch(readDefinition(plistPath), options.env ?? {})
      return ok
    },
    findDaemonPid: (supervisorPid, script) => processes.findDaemonPid(supervisorPid, script),
  }

  const deps: InstallDeps = { ...real, paths, launchctl, limits: { ...real.limits, installCheckDelayMs: 1000 } }
  return {
    deps,
    paths,
    agent: (): ChildProcess => {
      if (agent === null) throw new Error('the agent was never started')
      return agent
    },
    log: (): string => fs.readFileSync(paths.logPath, 'utf8'),
  }
}

async function exitOf(agent: ChildProcess): Promise<[number | null, NodeJS.Signals | null]> {
  return agent.exitCode === null && agent.signalCode === null
    ? ((await once(agent, 'exit')) as [number | null, NodeJS.Signals | null])
    : [agent.exitCode, agent.signalCode]
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe.runIf(hasPlutil)('assembled sync agent', () => {
  it('starts the daemon from the written definition, logs its output and stops cleanly', async () => {
    fs.writeFileSync(daemonScript, HEALTHY_DAEMON)
    const { deps, paths, agent, log } = setUp()

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'installed' })
    if (outcome.kind !== 'installed') return
    const { daemonPid } = outcome.report
    // The guard replaced itself with the supervisor: the daemon is the agent's own child.
    expect(daemonPid).not.toBe(agent().pid)
    expect(log()).toContain(`[sync-agent] started daemon pid ${daemonPid}\n`)
    expect(log()).toContain(`stand-in cwd ${fs.realpathSync(PROJECT_ROOT)}\n`)
    expect(log()).toContain(`stand-in node ${fs.realpathSync(process.execPath)}\n`)
    expect(log()).toContain('stand-in error output\n')
    expect(log()).toContain('[standin/default] polling every 300000ms\n')
    expect(readDefinition(paths.plistPath).ProgramArguments).toContain(daemonScript)

    // What `launchctl bootout` sends: SIGTERM to the job's process.
    agent().kill('SIGTERM')

    expect(await exitOf(agent())).toEqual([0, null])
    expect(isAlive(daemonPid)).toBe(false)
    const lines = log().trimEnd().split('\n')
    const at = (text: string): number => lines.findIndex((line) => line.includes(text))
    expect(at('[sync-agent] stop requested')).toBeGreaterThan(-1)
    expect(at('stand-in draining')).toBeGreaterThan(-1)
    expect(at('stand-in stopped')).toBeGreaterThan(at('stand-in draining'))
    expect(at('[sync-agent] daemon exited code 0 signal null')).toBeGreaterThan(at('stand-in stopped'))
    expect(lines.at(-1)).toMatch(/\[sync-agent\] stopped$/)
    expect(log()).not.toContain('restarting')
  })

  /** The installer must quote the agent's own line, not run into its readiness timeout. */
  async function expectFailureLine(
    { deps, log }: ReturnType<typeof setUp>,
    line: RegExp,
  ): Promise<void> {
    const outcome = await installSyncAgent(deps)

    const written = log().split('\n').find((candidate) => line.test(candidate))
    expect(written).toBeDefined()
    expect(outcome).toMatchObject({
      kind: 'failed',
      stage: 'post-check',
      message: `The daemon did not start: ${written}`,
    })
  }

  it("recognizes the guard's line for a file that is missing at launch", async () => {
    fs.writeFileSync(daemonScript, HEALTHY_DAEMON)
    // Present for the precondition checks, gone when the agent starts.
    const setup = setUp({ beforeLaunch: () => fs.rmSync(daemonScript) })

    await expectFailureLine(setup, /\[sync-agent\] cannot start: .*stand-in-daemon\.ts is missing\./)

    expect(await exitOf(setup.agent())).toEqual([0, null])
  })

  it("recognizes the supervisor's line for a daemon that exits", async () => {
    fs.writeFileSync(daemonScript, FAILING_DAEMON)
    const setup = setUp()

    await expectFailureLine(setup, /\[sync-agent\] daemon exited code 1 signal null after \d+ s$/)

    expect(setup.log()).toContain('stand-in cannot load its accounts\n')
    // Stopped while it waits to restart.
    setup.agent().kill('SIGTERM')
    expect(await exitOf(setup.agent())).toEqual([0, null])
  })

  it("recognizes the supervisor's line for a daemon that cannot be launched", async () => {
    fs.writeFileSync(daemonScript, HEALTHY_DAEMON)
    // Only inside the supervisor: the Node it would start the daemon with is gone.
    const preload = path.join(dir, 'missing-daemon-node.mjs')
    const missingNode = path.join(dir, 'no-such-node')
    fs.writeFileSync(preload, `process.execPath = ${JSON.stringify(missingNode)}\n`)
    const setup = setUp({ env: { NODE_OPTIONS: `--import ${pathToFileURL(preload).href}` } })

    await expectFailureLine(setup, /\[sync-agent\] cannot start daemon: .*ENOENT/)

    setup.agent().kill('SIGTERM')
    expect(await exitOf(setup.agent())).toEqual([0, null])
  })
})
