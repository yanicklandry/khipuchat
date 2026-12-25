import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as archiveChecks from '../src/doctor/archive-checks'
import { initDb, upsertChat } from '../src/db'
import { createSlackStateStore } from '../src/platforms/slack/state-store'
import { recordSkip } from '../src/platforms/slack/skips'
import { parseDoctorArgs, readFileTail, runDoctor, type ArchiveChecks, type DoctorDeps } from '../src/doctor'
import { registryFromReport } from '../src/plugins/platform-registry'

const NO_PLUGIN_LIST = { listPath: '/run/khipu.plugins.json', listPresent: false, ignoredByProfile: false, loaded: [], skipped: [] }
import type { CommandResult, CommandRunner } from '../src/sync-agent/launchctl'
import { buildPathEnv, buildSyncAgentPlist } from '../src/sync-agent/plist'
import { SYNC_AGENT_LABEL, SYNC_AGENT_LIMITS, resolveSyncAgentPaths } from '../src/sync-agent/settings'

const NOW = new Date('2026-12-12T12:00:00Z')
const nowSeconds = NOW.getTime() / 1000
const ZALO_ERROR = 'Saved Zalo session at /p/.zalo_session.json was rejected (Login failed). Remove that file and re-run to scan a new QR code.'

let home: string
let root: string
let calls: Array<[string, readonly string[]]>

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-home-'))
  root = path.join(home, 'khipuchat')
  for (const file of ['src/sync-agent/supervisor.ts', 'src/watch.ts', 'node_modules/tsx/package.json', 'bin/node']) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), '')
  }
  fs.mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true })
  fs.mkdirSync(path.join(home, 'Library', 'Logs'), { recursive: true })
  calls = []
})

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
})

const paths = () => resolveSyncAgentPaths({ projectRoot: root, homeDir: home, nodePath: path.join(root, 'bin/node') })

function installCurrentAgent(): void {
  const p = paths()
  fs.writeFileSync(p.plistPath, buildSyncAgentPlist({ label: SYNC_AGENT_LABEL, paths: p, pathEnv: buildPathEnv(p.nodePath), exitTimeoutSeconds: SYNC_AGENT_LIMITS.exitTimeoutSeconds }))
}

function writeLog(lines: string[]): void {
  fs.writeFileSync(paths().logPath, `${lines.join('\n')}\n`)
}

function writeConfig(): void {
  fs.writeFileSync(
    path.join(root, 'khipu.config.json'),
    JSON.stringify({
      telegram: [{ name: 'default', apiId: '$TELEGRAM_API_ID' }],
      slack: [{ name: 'default', token: '$SLACK_USER_TOKEN' }],
      zalo: [{ name: 'default' }],
      imessage: [{ name: 'default' }],
    }),
  )
}

const ok = (stdout = ''): CommandResult => ({ status: 0, stdout, stderr: '' })
const PRINT_RUNNING = '\tstate = running\n\truns = 1\n\tpid = 100\n'
const PRINT_CRASHED = '\tstate = spawn scheduled\n\truns = 106235\n\tlast exit code = 1\n'

function runner(print: (label: string) => CommandResult, psOutput = ` 101 100 node --import tsx ${root}/src/watch.ts\n`): CommandRunner {
  return (file, args) => {
    calls.push([file, args])
    if (file === '/bin/launchctl') return print(String(args[1]).split('/').pop() ?? '')
    if (file === '/bin/ps') return ok(psOutput)
    if (args[0] === '--version') return ok('v24.15.0\n')
    throw new Error(`unexpected command ${file}`)
  }
}

const notFound: CommandResult = { status: 113, stdout: '', stderr: 'Could not find service' }
const fresh = { recordedSyncAt: () => nowSeconds - 3600, newestMessageAt: () => nowSeconds - 7200, close: () => {} }

function deps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  const archive: ArchiveChecks = {
    ...archiveChecks,
    openArchive: () => ({ kind: 'open', reader: fresh }),
  }
  return {
    platform: 'darwin',
    nodeVersion: '24.15.0',
    execPath: path.join(root, 'bin/node'),
    uid: 501,
    projectRoot: root,
    homeDir: home,
    cwd: root,
    env: { TELEGRAM_API_ID: '1', SLACK_USER_TOKEN: 'xoxc-never-printed' },
    launchEnv: {},
    now: () => NOW,
    readFile: (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null),
    fileSize: (file) => fs.statSync(file, { throwIfNoEntry: false })?.size ?? null,
    readTail: readFileTail,
    exists: (file) => fs.existsSync(file),
    run: runner((label) => (label === SYNC_AGENT_LABEL ? ok(PRINT_RUNNING) : notFound)),
    loadArchiveChecks: async () => archive,
    loadPlatforms: () => registryFromReport(NO_PLUGIN_LIST),
    ...overrides,
  }
}

async function doctor(d: DoctorDeps, argv: string[] = []) {
  const out: string[] = []
  const err: string[] = []
  const code = await runDoctor(argv, d, { out: (line) => out.push(line), err: (line) => err.push(line) })
  return { code, out, err, text: out.join('\n') }
}

const HEALTHY_LOG = [
  '2026-12-12T06:00:00.000Z [sync-agent] started daemon pid 101',
  '[telegram/default] up to date',
  '[slack/default] synced 2 new messages',
  '[zalo/default] up to date',
  '[imessage/default] up to date',
]

describe('runDoctor', () => {
  it('passes a healthy install with exit 0', async () => {
    installCurrentAgent()
    writeLog(HEALTHY_LOG)
    writeConfig()
    const { code, text } = await doctor(deps())
    expect(text).not.toMatch(/^\s+(error|warn) /m)
    expect(text).toContain('ok    sync agent: running (supervisor pid 100, daemon pid 101)')
    expect(text).toContain('ok    node sync agent: Node 24.15.0')
    expect(text).toContain('info  remote MCP agent: not installed')
    expect(text).toContain('ok    freshness zalo/default: last recorded sync 1 h ago, newest message 2 h ago')
    expect(code).toBe(0)
  })

  it('names the Slack conversations the sync keeps skipping and writes nothing to the archive', async () => {
    installCurrentAgent()
    writeLog(HEALTHY_LOG)
    writeConfig()
    const dbPath = path.join(home, 'archive.db')
    const db = initDb(dbPath)
    try {
      const chatId = upsertChat({ external_id: 'C0000001', account: 'default', name: 'general', type: 'group', username: null, platform: 'slack' })
      createSlackStateStore(db).upsertChannel('default', 'C0000001', chatId, {})
      for (const ago of [7200, 3600, 60]) recordSkip(db, 'default', 'C0000001', 'read', 'api: invalid_ts_oldest', nowSeconds - ago)
      const files = () => [dbPath, `${dbPath}-wal`].map((f) => fs.readFileSync(f))
      const before = files()
      const { code, text } = await doctor(deps({ loadArchiveChecks: async () => archiveChecks, launchEnv: { KHIPU_DB_PATH: dbPath } }))
      expect(text).toContain('warn  slack conversations slack/default: 1 conversation(s) skipped by the sync')
      expect(text).toContain('general (since 2026-12-12 10:00Z, 2 h: api: invalid_ts_oldest)')
      expect(files().every((bytes, i) => bytes.equals(before[i]))).toBe(true)
      expect(code).toBe(0)
    } finally {
      db.close()
    }
  })

  it('checks the direct Facebook backend only when FACEBOOK_BACKEND=direct', async () => {
    installCurrentAgent()
    writeLog(HEALTHY_LOG)
    writeConfig()
    expect((await doctor(deps())).text).not.toContain('facebook/default')
    const stateBase = path.join(home, 'fbstate')
    const env = { TELEGRAM_API_ID: '1', SLACK_USER_TOKEN: 'xoxc-never-printed', FACEBOOK_BACKEND: 'direct', FB_DIRECT_STATE_DIR: stateBase, FBBRIDGE_BIN: path.join(home, 'no-fbbridge') }
    const { code, text } = await doctor(deps({ env }))
    expect(text).toContain('fbbridge is not built')
    expect(text).toContain('khipu.config.json does not list facebook')
    expect(text).toMatch(/error\s+facebook facebook\/default: not signed in to Messenger/)
    expect(code).not.toBe(0)
  })

  it('reports the Mac of 2026-12-12: healthy daemon, Zalo and iMessage failing every cycle', async () => {
    installCurrentAgent()
    writeConfig()
    writeLog([
      '2026-12-12T06:00:00.000Z [sync-agent] started daemon pid 101',
      '[telegram/default] up to date',
      '[slack/default] up to date',
      '[imessage/default] error: unable to open database file',
      `[zalo/default] error: ${ZALO_ERROR}`,
    ])
    const { code, out } = await doctor(deps())
    const errors = out.filter((line) => line.startsWith('  error'))
    expect(errors).toEqual([
      '  error sync log imessage/default: the last sync failed: unable to open database file',
      `  error sync log zalo/default: the last sync failed: ${ZALO_ERROR}`,
    ])
    expect(out).toContain(
      `        fix: grant Full Disk Access to ${root}/bin/node (System Settings > Privacy & Security > Full Disk Access), then restart the agent: launchctl kickstart -k gui/501/com.khipuchat.sync`,
    )
    expect(out).toContain('        fix: remove /p/.zalo_session.json, then run "khipu sync zalo" in a terminal and scan the new QR code')
    expect(code).toBe(1)
  })

  it('reports the old crash loop: deleted script, no process, 325 MB log', async () => {
    fs.writeFileSync(
      paths().plistPath,
      `<plist><dict><key>ProgramArguments</key><array><string>${root}/bin/node</string><string>${root}/node_modules/.bin/tsx</string><string>${root}/src/sync.ts</string></array></dict></plist>`,
    )
    writeLog(['Error: Cannot find module src/sync.ts'])
    writeConfig()
    const logPath = paths().logPath
    const { code, out } = await doctor(
      deps({
        run: runner((label) => (label === SYNC_AGENT_LABEL ? ok(PRINT_CRASHED) : notFound)),
        fileSize: (file) => (file === logPath ? 325_000_000 : null),
      }),
    )
    const errors = out.filter((line) => line.startsWith('  error'))
    expect(errors).toEqual([
      `  error sync agent: the definition runs files that no longer exist: ${root}/node_modules/.bin/tsx, ${root}/src/sync.ts`,
      '  error sync agent: loaded but not running (launched 106235 times, last exit code 1)',
      `  error log size: 325.0 MB (${logPath} and its rotated copy), far above the 20 MB bound`,
    ])
    expect(code).toBe(1)
  })

  it('replaces the launchd checks with one info line on Linux and runs no command', async () => {
    writeConfig()
    const { out } = await doctor(deps({ platform: 'linux' }))
    expect(out).toContain('  info  launch agents: launchd checks do not apply on this host (linux)')
    expect(out.some((line) => line.includes('sync agent'))).toBe(false)
    expect(out.find((line) => line.includes('sync log'))).toMatch(/^ {2}info /)
    expect(calls).toEqual([])
  })

  it('keeps the other checks when the native SQLite module cannot load', async () => {
    installCurrentAgent()
    writeLog(HEALTHY_LOG)
    writeConfig()
    const { code, out } = await doctor(
      deps({
        nodeVersion: '22.11.0',
        loadArchiveChecks: () =>
          Promise.reject(new Error('The module was compiled against NODE_MODULE_VERSION 137.\nThis version requires 127.')),
      }),
    )
    expect(out).toContain('  error node: Node 22.11.0 is running, but the native SQLite module is locked to Node 24')
    expect(out).toContain(
      '  error node: the native SQLite module cannot load, so the archive was not checked: The module was compiled against NODE_MODULE_VERSION 137.',
    )
    expect(out.some((line) => line.startsWith('  ok    credentials'))).toBe(true)
    expect(code).toBe(1)
  })

  it('reports a check that throws and runs the rest', async () => {
    writeConfig()
    const { out } = await doctor(
      deps({
        run: () => {
          throw new Error('spawn failed')
        },
      }),
    )
    expect(out).toContain('  error sync agent: check failed: spawn failed')
    expect(out.some((line) => line.includes('credentials'))).toBe(true)
  })

  it('only reads: launchctl print, ps and node --version are the only commands', async () => {
    installCurrentAgent()
    fs.writeFileSync(path.join(home, 'Library/LaunchAgents/com.khipuchat.mcp-http.plist'), '<plist/>')
    writeLog(HEALTHY_LOG)
    writeConfig()
    const before = fs.readdirSync(home, { recursive: true }).sort()
    await doctor(deps())
    expect(fs.readdirSync(home, { recursive: true }).sort()).toEqual(before)
    for (const [file, args] of calls) {
      const allowed =
        (file === '/bin/launchctl' && args[0] === 'print') ||
        file === '/bin/ps' ||
        (file === path.join(root, 'bin/node') && args.length === 1 && args[0] === '--version')
      expect(allowed, `${file} ${args.join(' ')}`).toBe(true)
    }
    expect(calls.filter(([file]) => file === '/bin/launchctl').map(([, args]) => args[1])).toEqual([
      `gui/501/${SYNC_AGENT_LABEL}`,
      'gui/501/com.khipuchat.mcp-http',
    ])
  })

  it('never prints a credential value', async () => {
    installCurrentAgent()
    writeConfig()
    writeLog([...HEALTHY_LOG, '[slack/default] error: invalid_auth xoxc-never-printed'])
    const { text } = await doctor(deps())
    expect(text).not.toContain('xoxc-never-printed')
  })

  it('warns when the Sync log cannot be read on macOS', async () => {
    installCurrentAgent()
    writeConfig()
    const { out } = await doctor(deps())
    expect(out).toContain(`  warn  sync log: cannot read the Sync log at ${paths().logPath}`)
  })

  it('applies --stale-hours', async () => {
    installCurrentAgent()
    writeLog(HEALTHY_LOG)
    writeConfig()
    const { out } = await doctor(deps(), ['--stale-hours', '1.5'])
    expect(out.filter((line) => line.startsWith('  warn  freshness'))).toHaveLength(4)
  })

  it('prints the usage for --help and refuses bad options without running checks', async () => {
    expect((await doctor(deps(), ['--help'])).code).toBe(0)
    const bad = await doctor(deps(), ['--stale-hours', '-3'])
    expect(bad.code).toBe(2)
    expect(bad.err.join('\n')).toContain('Usage: khipu doctor')
    expect(bad.out).toEqual([])
    expect(calls).toEqual([])
  })
})

describe('runDoctor: settings', () => {
  it('gates platforms by the injected host, not the machine running the tests', async () => {
    writeConfig()
    const linux = await doctor(deps({ platform: 'linux' }))
    expect(linux.out.find((line) => line.includes('freshness imessage/default'))).toMatch(/^ {2}info .*requires macos/)
    installCurrentAgent()
    writeLog(HEALTHY_LOG)
    const mac = await doctor(deps({ platform: 'darwin' }))
    expect(mac.out.find((line) => line.includes('freshness imessage/default'))).toMatch(/^ {2}ok /)
  })

  it('reports a broken secret file and still runs every check', async () => {
    installCurrentAgent()
    writeLog(HEALTHY_LOG)
    writeConfig()
    const { out } = await doctor(deps({ env: { TELEGRAM_API_ID: '1', SLACK_USER_TOKEN_FILE: path.join(home, 'gone') } }))
    expect(out.find((line) => line.includes('secret files'))).toMatch(/^ {2}error secret files: SLACK_USER_TOKEN_FILE/)
    expect(out.some((line) => line.startsWith('  ok    sync agent'))).toBe(true)
  })

  it('counts a variable given through a secret file as set', async () => {
    installCurrentAgent()
    writeLog(HEALTHY_LOG)
    writeConfig()
    const tokenFile = path.join(home, 'slack-token')
    fs.writeFileSync(tokenFile, 'xoxc-from-file\n')
    const { out, text } = await doctor(deps({ env: { TELEGRAM_API_ID: '1', SLACK_USER_TOKEN_FILE: tokenFile } }))
    expect(out.find((line) => line.includes(' credentials'))).toMatch(/^ {2}ok /)
    expect(text).not.toContain('xoxc-from-file')
  })

  it('takes the archive path from the process environment, never from the .env', async () => {
    installCurrentAgent()
    writeConfig()
    let opened = ''
    const archive: ArchiveChecks = {
      ...archiveChecks,
      openArchive: (dbPath) => {
        opened = dbPath
        return { kind: 'open', reader: fresh }
      },
    }
    await doctor(
      deps({
        env: { TELEGRAM_API_ID: '1', SLACK_USER_TOKEN: 't', KHIPU_DB_PATH: '/from/dotenv.db' },
        launchEnv: { KHIPU_DB_PATH: '/from/launch.db' },
        loadArchiveChecks: async () => archive,
      }),
    )
    expect(opened).toBe('/from/launch.db')
  })

  it('warns about a quarantined chat with the retry command, and honours KHIPU_QUARANTINE_RETRY_HOURS', async () => {
    installCurrentAgent()
    writeConfig()
    const reader = {
      ...fresh,
      chatFailures: (platform: string) => platform !== 'telegram' ? [] : [{
        platform: 'telegram', account: 'default', chatExternalId: '1', chatLabel: 'Gone chat', consecutiveFailures: 6,
        firstFailedAt: nowSeconds - 30 * 3600, lastAttemptAt: nowSeconds - 3600, lastError: 'CHANNEL_PRIVATE',
        sinceAt: nowSeconds - 30 * 3600, quarantinedAt: nowSeconds - 6 * 3600,
      }],
    }
    const archive: ArchiveChecks = { ...archiveChecks, openArchive: () => ({ kind: 'open', reader }) }
    const { text } = await doctor(deps({
      env: { TELEGRAM_API_ID: '1', SLACK_USER_TOKEN: 't', KHIPU_QUARANTINE_RETRY_HOURS: '6' },
      loadArchiveChecks: async () => archive,
    }))
    expect(text).toContain('chat quarantine')
    expect(text).toContain('1 chat(s) quarantined, skipped by every sync and retried every 6 h')
    expect(text).toContain('Gone chat (failing 30 h, 6 runs: CHANNEL_PRIVATE)')
    expect(text).toContain('node bin/khipu sync telegram --backfill-only --retry-quarantined')
  })

  it('does not quote an invalid config file in any finding', async () => {
    installCurrentAgent()
    fs.writeFileSync(path.join(root, 'khipu.config.json'), '{"slack":[{"name":"a","cookie":hunter2secretpw}]}')
    const { out, text } = await doctor(deps())
    expect(out).toContain('  error credentials: khipu.config.json is not valid JSON')
    expect(text).not.toContain('hunter2')
  })
})

describe('parseDoctorArgs', () => {
  it.each([
    [[], { kind: 'run', staleHours: 24 }],
    [['--stale-hours', '48'], { kind: 'run', staleHours: 48 }],
    [['--stale-hours=6'], { kind: 'run', staleHours: 6 }],
    [['-h'], { kind: 'help' }],
    [['--stale-hours'], { kind: 'error', message: '--stale-hours needs a positive number of hours' }],
    [['--stale-hours', 'abc'], { kind: 'error', message: '--stale-hours needs a positive number of hours' }],
    [['--json'], { kind: 'error', message: 'Unknown option: "--json"' }],
  ])('%j', (argv, expected) => {
    expect(parseDoctorArgs(argv)).toEqual(expected)
  })
})

describe('readFileTail', () => {
  it('reads only the end, from a line start', () => {
    const file = path.join(home, 'log')
    fs.writeFileSync(file, 'first line\nsecond line\nthird\n')
    expect(readFileTail(file, 14)).toBe('third\n')
    expect(readFileTail(file, 1000)).toBe('first line\nsecond line\nthird\n')
    expect(readFileTail(path.join(home, 'missing'), 10)).toBeNull()
  })
})
