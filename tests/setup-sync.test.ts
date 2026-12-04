// Installer flow against a temporary home and a fake launchctl. Nothing here
// reaches the real service manager or the real ~/Library.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installSyncAgent, replaceAgent, writeFileAtomic, type InstallDeps } from '../src/setup-sync'
import { createLaunchctlClient, type CommandResult } from '../src/sync-agent/launchctl'
import { archiveOversizedLog } from '../src/sync-agent/log-files'
import { buildPathEnv, buildSyncAgentPlist } from '../src/sync-agent/plist'
import {
  SYNC_AGENT_LABEL,
  SYNC_AGENT_LIMITS,
  resolveSyncAgentPaths,
  type SyncAgentPaths,
} from '../src/sync-agent/settings'

const limits = { ...SYNC_AGENT_LIMITS, logTotalLimitBytes: 1_000 }
const NOW = new Date(2026, 11, 4, 10, 20, 30)
const OVERSIZED_LOG = 'ERR_MODULE_NOT_FOUND\n'.repeat(100)

let root: string
let paths: SyncAgentPaths

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-setup-sync-'))
  paths = resolveSyncAgentPaths({
    projectRoot: path.join(root, 'project'),
    homeDir: path.join(root, 'home'),
    nodePath: path.join(root, 'node', 'bin', 'node'),
  })
  for (const file of [paths.nodePath, paths.supervisorScript, paths.daemonScript]) writeFile(file, '')
  fs.mkdirSync(paths.tsxPackageDir, { recursive: true })
})

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

/** The definition the previous installer wrote: it runs the removed src/sync.ts. */
function oldPlist(): string {
  const args = [
    paths.nodePath,
    paths.tsxPackageDir,
    path.join(paths.projectRoot, 'src', 'sync.ts'),
  ]
  return `<plist version="1.0"><dict>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${arg}</string>`).join('\n')}
  </array>
</dict></plist>
`
}

function currentPlist(): string {
  return buildSyncAgentPlist({
    label: SYNC_AGENT_LABEL,
    paths,
    pathEnv: buildPathEnv(paths.nodePath),
    exitTimeoutSeconds: limits.exitTimeoutSeconds,
  })
}

interface ServiceOptions {
  readonly loaded?: boolean
  /** The old job stays loaded after bootout. */
  readonly stuck?: boolean
  readonly results?: Partial<Record<'bootout' | 'enable' | 'bootstrap', CommandResult>>
}

/** The real launchctl client over a fake command runner. */
function fakeService(events: string[], options: ServiceOptions = {}) {
  let loaded = options.loaded ?? false
  return createLaunchctlClient({
    uid: 501,
    label: SYNC_AGENT_LABEL,
    run: (_file, args) => {
      const command = args[0] as 'print' | 'bootout' | 'enable' | 'bootstrap'
      events.push(command)
      if (command === 'print') {
        return loaded ? { status: 0, stdout: '', stderr: '' } : { status: 113, stdout: '', stderr: '' }
      }
      if (command === 'bootout' && !options.stuck) loaded = false
      return options.results?.[command] ?? { status: 0, stdout: '', stderr: '' }
    },
  })
}

function setup(service: ServiceOptions = {}, overrides: Partial<InstallDeps> = {}) {
  const events: string[] = []
  const sleeps: number[] = []
  const deps: InstallDeps = {
    paths,
    limits,
    facts: () => ({
      platform: 'darwin',
      nodeVersion: '24.15.0',
      exists: (file) => fs.existsSync(file),
      logSizeBytes: fs.statSync(paths.logPath, { throwIfNoEntry: false })?.size ?? null,
      freeBytesInLogDir: null,
    }),
    launchctl: fakeService(events, service),
    readFile: (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    logSize: () => fs.statSync(paths.logPath, { throwIfNoEntry: false })?.size ?? 0,
    readLogFrom: () => '',
    writeFileAtomic: (file, content, mode) => {
      events.push('write-plist')
      writeFileAtomic(file, content, mode)
    },
    ensureDir: (dir) => {
      fs.mkdirSync(dir, { recursive: true })
    },
    archiveLog: async (logPath, totalLimitBytes, now) => {
      events.push('archive')
      return archiveOversizedLog(logPath, totalLimitBytes, now)
    },
    sleep: async (ms) => {
      sleeps.push(ms)
    },
    now: () => NOW,
    ...overrides,
  }
  return { deps, events, sleeps }
}

/** The calls that change something, without the read-only job lookups. */
function changes(events: readonly string[]): string[] {
  return events.filter((event) => event !== 'print')
}

describe('refusal', () => {
  it('reports every problem and changes nothing', async () => {
    writeFile(paths.plistPath, oldPlist())
    writeFile(paths.logPath, OVERSIZED_LOG)
    fs.rmSync(paths.daemonScript)
    const { deps, events } = setup({ loaded: true })
    const facts = deps.facts
    const refusing = { ...deps, facts: () => ({ ...facts(), nodeVersion: '22.1.0' }) }

    const outcome = await installSyncAgent(refusing)

    expect(outcome).toEqual({
      kind: 'refused',
      problems: [
        { kind: 'wrong-node', found: '22.1.0', required: '24' },
        { kind: 'missing-file', role: 'daemon-script', path: paths.daemonScript },
      ],
    })
    expect(events).toEqual([])
    expect(fs.readFileSync(paths.plistPath, 'utf8')).toBe(oldPlist())
    expect(fs.readFileSync(paths.logPath, 'utf8')).toBe(OVERSIZED_LOG)
    expect(fs.readdirSync(path.dirname(paths.logPath))).toEqual([path.basename(paths.logPath)])
    expect(fs.readdirSync(path.dirname(paths.plistPath))).toEqual([path.basename(paths.plistPath)])
  })

  it('creates no directory when refusing on another operating system', async () => {
    const { deps, events } = setup()
    const facts = deps.facts

    const outcome = await installSyncAgent({ ...deps, facts: () => ({ ...facts(), platform: 'linux' }) })

    expect(outcome.kind).toBe('refused')
    expect(events).toEqual([])
    expect(fs.existsSync(path.join(root, 'home'))).toBe(false)
  })
})

describe('replacing the agent', () => {
  it('unloads, waits, writes and registers in that order over the broken agent', async () => {
    writeFile(paths.plistPath, oldPlist())
    const { deps, events } = setup({ loaded: true })

    const result = await replaceAgent(deps)

    expect(events).toEqual(['print', 'bootout', 'print', 'archive', 'write-plist', 'enable', 'bootstrap'])
    expect(result).toEqual({
      kind: 'registered',
      brokenTargets: [path.join(paths.projectRoot, 'src', 'sync.ts')],
      archivedLogPath: null,
      logOffset: 0,
    })
    expect(fs.readFileSync(paths.plistPath, 'utf8')).toBe(currentPlist())
    expect(fs.statSync(paths.plistPath).mode & 0o777).toBe(0o644)
    expect(fs.readdirSync(path.dirname(paths.plistPath))).toEqual([path.basename(paths.plistPath)])
  })

  it('installs on a clean home without unloading anything, creating both directories', async () => {
    const { deps, events } = setup()

    const result = await replaceAgent(deps)

    expect(changes(events)).toEqual(['archive', 'write-plist', 'enable', 'bootstrap'])
    expect(result).toMatchObject({ kind: 'registered', brokenTargets: [] })
    expect(fs.existsSync(paths.plistPath)).toBe(true)
    expect(fs.existsSync(path.dirname(paths.logPath))).toBe(true)
  })

  it('does not call a healthy agent broken when its log is absent', async () => {
    writeFile(paths.plistPath, currentPlist())
    const { deps } = setup({ loaded: true })

    expect(await replaceAgent(deps)).toMatchObject({ kind: 'registered', brokenTargets: [] })
  })

  it('records the log size just before registering', async () => {
    writeFile(paths.logPath, 'earlier run\n')
    const { deps } = setup()

    expect(await replaceAgent(deps)).toMatchObject({ logOffset: 12, archivedLogPath: null })
  })

  it('archives an oversized log after the unload and before registering', async () => {
    writeFile(paths.logPath, OVERSIZED_LOG)
    const { deps, events } = setup({ loaded: true })

    const result = await replaceAgent(deps)

    const archivePath = `${paths.logPath}.20261204-102030.gz`
    expect(result).toMatchObject({ kind: 'registered', archivedLogPath: archivePath, logOffset: 0 })
    expect(gunzipSync(fs.readFileSync(archivePath)).toString()).toBe(OVERSIZED_LOG)
    expect(fs.readFileSync(paths.logPath, 'utf8')).toBe('')
    expect(changes(events)).toEqual(['bootout', 'archive', 'write-plist', 'enable', 'bootstrap'])
  })

  it('goes on when bootout reports a failure but the job is gone', async () => {
    const { deps } = setup({
      loaded: true,
      results: { bootout: { status: -1, stdout: '', stderr: 'spawnSync /bin/launchctl ETIMEDOUT' } },
    })

    expect((await replaceAgent(deps)).kind).toBe('registered')
  })
})

describe('failing stages', () => {
  beforeEach(() => {
    writeFile(paths.plistPath, oldPlist())
    writeFile(paths.logPath, OVERSIZED_LOG)
  })

  function expectNothingReplaced(): void {
    expect(fs.readFileSync(paths.plistPath, 'utf8')).toBe(oldPlist())
    expect(fs.readFileSync(paths.logPath, 'utf8')).toBe(OVERSIZED_LOG)
  }

  it('stops at stop-old-agent when the old job stays loaded', async () => {
    const { deps, events, sleeps } = setup({ loaded: true, stuck: true })

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({
      kind: 'failed',
      stage: 'stop-old-agent',
      logPath: paths.logPath,
      logTail: [],
    })
    expect(changes(events)).toEqual(['bootout'])
    expect(sleeps.reduce((total, ms) => total + ms, 0)).toBe(limits.unloadWaitTimeoutMs)
    expectNothingReplaced()
  })

  it('stops at archive-log with the whole archive error and does not register', async () => {
    const error = `unexpected end of file; the log may have lost content, so the archive (possibly incomplete) was kept at ${paths.logPath}.20261204-102030.gz`
    const { deps, events } = setup(
      { loaded: true },
      { archiveLog: async () => ({ kind: 'failed', error }) },
    )

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'failed', stage: 'archive-log' })
    expect(outcome.kind === 'failed' && outcome.message).toContain(error)
    expect(changes(events)).toEqual(['bootout'])
    expectNothingReplaced()
  })

  it('turns an error thrown while archiving into a failure at archive-log', async () => {
    const { deps, events } = setup({}, { archiveLog: vi.fn().mockRejectedValue(new Error('EIO: read')) })

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'failed', stage: 'archive-log', message: 'EIO: read' })
    expect(changes(events)).toEqual([])
  })

  it('turns an error writing the definition into a failure at write-plist', async () => {
    const message = `EACCES: permission denied, open '${paths.plistPath}'`
    const { deps, events } = setup(
      {},
      {
        writeFileAtomic: () => {
          throw new Error(message)
        },
      },
    )

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'failed', stage: 'write-plist', message })
    expect(changes(events)).toEqual(['archive'])
  })

  it('stops at register with launchctl stderr when bootstrap fails', async () => {
    const { deps } = setup({
      results: { bootstrap: { status: 5, stdout: '', stderr: 'Bootstrap failed: 5: Input/output error\n' } },
    })

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'failed', stage: 'register', logPath: paths.logPath })
    expect(outcome.kind === 'failed' && outcome.message).toContain('Bootstrap failed: 5: Input/output error')
  })

  it('does not bootstrap when enable fails', async () => {
    const { deps, events } = setup({
      results: { enable: { status: 1, stdout: '', stderr: 'Operation not permitted' } },
    })

    const outcome = await installSyncAgent(deps)

    expect(outcome).toMatchObject({ kind: 'failed', stage: 'register' })
    expect(outcome.kind === 'failed' && outcome.message).toContain('Operation not permitted')
    expect(events).not.toContain('bootstrap')
  })

  it('turns an error reading the log size into a failure at register', async () => {
    const { deps, events } = setup(
      {},
      {
        logSize: () => {
          throw new Error('EPERM: stat')
        },
      },
    )

    expect(await installSyncAgent(deps)).toMatchObject({ kind: 'failed', stage: 'register' })
    expect(events).not.toContain('bootstrap')
  })

  it('turns an unreadable existing definition into a failure before anything changes', async () => {
    const { deps, events } = setup(
      { loaded: true },
      {
        readFile: () => {
          throw new Error('EACCES: read')
        },
      },
    )

    expect(await installSyncAgent(deps)).toMatchObject({ kind: 'failed', stage: 'stop-old-agent' })
    expect(events).toEqual([])
    expectNothingReplaced()
  })
})

describe('installSyncAgent after registration', () => {
  it('registers but never reports installed while the daemon is unverified', async () => {
    const { deps, events } = setup()

    const outcome = await installSyncAgent(deps)

    expect(changes(events)).toEqual(['archive', 'write-plist', 'enable', 'bootstrap'])
    expect(outcome).toMatchObject({ kind: 'failed', stage: 'post-check', logPath: paths.logPath })
  })
})

describe('writeFileAtomic', () => {
  it('replaces the file with the requested mode whatever the umask', () => {
    const target = path.join(root, 'agent.plist')
    fs.writeFileSync(target, 'old', { mode: 0o600 })
    const previous = process.umask(0o077)
    try {
      writeFileAtomic(target, 'new', 0o644)
    } finally {
      process.umask(previous)
    }

    expect(fs.readFileSync(target, 'utf8')).toBe('new')
    expect(fs.statSync(target).mode & 0o777).toBe(0o644)
  })

  it('leaves no temporary file when the rename fails', () => {
    const dir = path.join(root, 'out')
    const target = path.join(dir, 'agent.plist')
    fs.mkdirSync(path.join(target, 'occupied'), { recursive: true })

    expect(() => writeFileAtomic(target, 'new', 0o644)).toThrow()
    expect(fs.readdirSync(dir)).toEqual(['agent.plist'])
  })
})
