import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import type { SpawnOptions } from 'child_process'

// resolveCommand is a pure function — import it directly, no mocking needed.
import { main, resolveCommand, spawnScript, type ResolveDeps } from '../src/khipu'
import { BUILTIN_PLATFORMS, IMPORT_ONLY_PLATFORMS, SYNCED_PLATFORMS } from '../src/platforms/types'
import { resetPlatformRegistryForTests } from '../src/plugins/platform-registry'
import { createPluginRunDir, type PluginRunDir } from './helpers/plugin-run-dir'

// The real installer changes this machine, so spawn never launches it from this file:
// it records the attempt and reports success. Every other script is spawned for real.
// While `capture.active` is set, nothing is launched at all: each spawn records its script
// arguments and environment.
const { installerSpawns, capture } = vi.hoisted(() => ({
  installerSpawns: [] as string[][],
  capture: { active: false, spawns: [] as { args: string[]; env?: NodeJS.ProcessEnv }[] },
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  const { EventEmitter } = await import('events')
  const spawn = (command: string, args: readonly string[], options: SpawnOptions) => {
    if (capture.active) capture.spawns.push({ args: args.slice(1), env: options.env })
    else if (args.some((arg) => arg.endsWith('setup-sync.ts'))) installerSpawns.push([...args])
    else return actual.spawn(command, args, options)
    const child = new EventEmitter()
    process.nextTick(() => child.emit('close', 0))
    return child
  }
  return { ...actual, spawn, default: { ...actual, spawn } }
})

const SRC = path.join(__dirname, '..', 'src')

/** Keeps main() away from every real .env file. */
const noEnvFiles = (): string | null => null

// ── Helpers ────────────────────────────────────────────────────────────────────

function script(rel: string): string {
  return path.join(SRC, rel)
}

// ── Empty argv ─────────────────────────────────────────────────────────────────

describe('resolveCommand([])', () => {
  it('returns kind: help with exitCode 0', () => {
    const result = resolveCommand([])
    expect(result.kind).toBe('help')
    expect(result.exitCode).toBe(0)
  })
})

// ── Operational subcommands ────────────────────────────────────────────────────

describe('resolveCommand — operational subcommands', () => {
  const cases: [string, string][] = [
    ['mcp',         'mcp.ts'],
    ['web',         'web/server.ts'],
    ['setup-claude','setup-claude.ts'],
    ['setup-sync',  'setup-sync.ts'],
    ['setup-mcp-http', 'setup-mcp-http.ts'],
    ['setup-env',   'setup-env.ts'],
    ['index',       'index-embeddings.ts'],
  ]

  for (const [cmd, rel] of cases) {
    it(`resolveCommand(['${cmd}']) => { kind: 'run', script: src/${rel} }`, () => {
      const result = resolveCommand([cmd])
      expect(result.kind).toBe('run')
      expect(result.script).toBe(script(rel))
    })
  }
})

describe('resolveCommand: mcp --http', () => {
  it("forwards --http to src/mcp.ts", () => {
    const result = resolveCommand(['mcp', '--http'])
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('mcp.ts'))
    expect(result.args).toEqual(['--http'])
  })

  it('help text shows mcp [--http] with the remote port', () => {
    const { message } = resolveCommand([])
    expect(message).toContain('mcp [--http]               Start the MCP server (stdio, or remote HTTP on port 3335)')
  })
})

// ── sync subcommand ────────────────────────────────────────────────────────────

describe('resolveCommand — sync subcommand', () => {
  it("resolveCommand(['sync']) resolves to khipu-sync-status.ts", () => {
    const result = resolveCommand(['sync'])
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('khipu-sync-status.ts'))
    expect(result.args).toEqual([])
  })

  it("resolveCommand(['sync', 'all']) resolves to watch.ts", () => {
    const result = resolveCommand(['sync', 'all'])
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('watch.ts'))
    expect(result.args).toEqual([])
  })

  it("resolveCommand(['sync', 'all', '--once']) resolves to watch.ts with args ['--once']", () => {
    const result = resolveCommand(['sync', 'all', '--once'])
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('watch.ts'))
    expect(result.args).toEqual(['--once'])
  })

  it("resolveCommand(['sync', 'all', '--force']) resolves to watch.ts with args ['--force']", () => {
    const result = resolveCommand(['sync', 'all', '--force'])
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('watch.ts'))
    expect(result.args).toEqual(['--force'])
  })

  it("resolveCommand(['sync', 'telegram']) resolves to platforms/telegram/sync.ts", () => {
    const result = resolveCommand(['sync', 'telegram'])
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('platforms/telegram/sync.ts'))
  })

  it("resolveCommand(['sync', 'imessage']) resolves to platforms/imessage/sync.ts", () => {
    const result = resolveCommand(['sync', 'imessage'])
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('platforms/imessage/sync.ts'))
  })

  it("resolveCommand(['sync', 'bogus']) returns kind: error with exitCode 1", () => {
    const result = resolveCommand(['sync', 'bogus'])
    expect(result.kind).toBe('error')
    expect(result.exitCode).toBe(1)
  })

  it("resolveCommand(['sync', 'bogus']) error message lists valid platform names", async () => {
    const { PLATFORMS } = await import('../src/sync-all')
    const result = resolveCommand(['sync', 'bogus'])
    expect(result.kind).toBe('error')
    for (const platform of PLATFORMS) {
      expect(result.message).toContain(platform)
    }
  })
})

// ── list subcommand ────────────────────────────────────────────────────────────

describe('resolveCommand — list subcommand', () => {
  it("resolveCommand(['list']) resolves to khipu-list.ts with args []", () => {
    const result = resolveCommand(['list'])
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('khipu-list.ts'))
    expect(result.args).toEqual([])
  })

  it("resolveCommand(['list', 'chats']) resolves to khipu-list.ts with args ['chats']", () => {
    const result = resolveCommand(['list', 'chats'])
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('khipu-list.ts'))
    expect(result.args).toEqual(['chats'])
  })

  it("resolveCommand(['list', 'messages', '--type', 'text']) resolves with correct args", () => {
    const result = resolveCommand(['list', 'messages', '--type', 'text'])
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('khipu-list.ts'))
    expect(result.args).toEqual(['messages', '--type', 'text'])
  })
})

// ── Query subcommands ──────────────────────────────────────────────────────────

describe('resolveCommand — query subcommands forwarded to src/cli.ts', () => {
  const queries = [
    'search',
    'semantic-search',
    'semantic-contacts',
    'list-chats',
    'find-chat',
    'messages',
    'summary',
  ]

  for (const cmd of queries) {
    it(`resolveCommand(['${cmd}', 'extra']) forwards argv unchanged to cli.ts`, () => {
      const argv = [cmd, 'extra']
      const result = resolveCommand(argv)
      expect(result.kind).toBe('run')
      expect(result.script).toBe(script('cli.ts'))
      expect(result.args).toEqual(argv)
    })
  }
})

// ── Unknown subcommands ────────────────────────────────────────────────────────

describe('resolveCommand — unknown subcommands', () => {
  it("resolveCommand(['bogus']) returns kind: error with exitCode 1", () => {
    const result = resolveCommand(['bogus'])
    expect(result.kind).toBe('error')
    expect(result.exitCode).toBe(1)
  })

  it("resolveCommand(['bogus']) includes a message", () => {
    const result = resolveCommand(['bogus'])
    expect(result.message).toBeTruthy()
  })
})

// ── Platform-list parity integration check ────────────────────────────────────

describe('platform-list parity', () => {
  it('every PLATFORM entry resolves correctly via sync <platform>', async () => {
    const { PLATFORMS } = await import('../src/sync-all')
    for (const platform of PLATFORMS) {
      const result = resolveCommand(['sync', platform])
      expect(result.kind).toBe('run')
      expect(result.script).toBe(script(`platforms/${platform}/sync.ts`))
    }
  })
})

// ── sync <platform>@<account> parsing ────────────────────────────────────────

describe('resolveCommand — sync <platform>@<account>', () => {
  it("resolveCommand(['sync', 'telegram@myaccount'], { listAccounts: () => ['myaccount'] }) => run with args ['--account', 'myaccount']", () => {
    const result = resolveCommand(['sync', 'telegram@myaccount'], { listAccounts: () => ['myaccount'] })
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('platforms/telegram/sync.ts'))
    expect(result.args).toEqual(['--account', 'myaccount'])
  })

  it("resolveCommand(['sync', 'telegram@myaccount', '--force'], ...) => args ['--account', 'myaccount', '--force']", () => {
    const result = resolveCommand(['sync', 'telegram@myaccount', '--force'], { listAccounts: () => ['myaccount'] })
    expect(result.kind).toBe('run')
    expect(result.script).toBe(script('platforms/telegram/sync.ts'))
    expect(result.args).toEqual(['--account', 'myaccount', '--force'])
  })

  it("resolveCommand(['sync', 'telegram@unknown'], ...) => error with exitCode 1 mentioning the account", () => {
    const result = resolveCommand(['sync', 'telegram@unknown'], { listAccounts: () => ['myaccount'] })
    expect(result.kind).toBe('error')
    expect(result.exitCode).toBe(1)
    expect(result.message).toContain('unknown')
  })

  it("resolveCommand(['sync', 'bogus@myaccount'], ...) => error with exitCode 1 for invalid platform", () => {
    const result = resolveCommand(['sync', 'bogus@myaccount'], { listAccounts: () => ['myaccount'] })
    expect(result.kind).toBe('error')
    expect(result.exitCode).toBe(1)
  })

  it("resolveCommand(['sync', 'telegram@myaccount'], { listAccounts: () => [] }) => error with exitCode 1 (no accounts configured)", () => {
    const result = resolveCommand(['sync', 'telegram@myaccount'], { listAccounts: () => [] })
    expect(result.kind).toBe('error')
    expect(result.exitCode).toBe(1)
  })
})

// ── Integration: router known-platform set equals PLATFORMS ───────────────────

describe('integration: router platform set equals PLATFORMS from sync-all', () => {
  it('router accepts exactly the platforms listed in PLATFORMS and no others', async () => {
    const { PLATFORMS } = await import('../src/sync-all')

    // Build the set of platforms the router accepts via 'sync <platform>'
    const routerAccepted: string[] = []

    // Every platform in PLATFORMS must resolve to 'run'
    for (const platform of PLATFORMS) {
      const result = resolveCommand(['sync', platform])
      expect(result.kind).toBe('run')
      routerAccepted.push(platform)
    }

    // The router must NOT accept a sentinel that is not in PLATFORMS
    const sentinel = '__integration_test_sentinel__'
    expect(PLATFORMS).not.toContain(sentinel)
    const rejected = resolveCommand(['sync', sentinel])
    expect(rejected.kind).toBe('error')

    // The accepted set must match PLATFORMS exactly (same length, same members)
    expect(routerAccepted).toHaveLength(PLATFORMS.length)
    expect(new Set(routerAccepted)).toEqual(new Set(PLATFORMS))
  })
})

// ── Per-subcommand --help ─────────────────────────────────────────────────────

describe('resolveCommand — per-subcommand --help', () => {
  it("resolveCommand(['ask', '--help']) lists every LLM setting (llm-provider Req 8.4)", () => {
    const result = resolveCommand(['ask', '--help'])
    expect(result.kind).toBe('help')
    if (result.kind !== 'help') return
    for (const name of ['KHIPU_LLM_PROVIDER', 'KHIPU_LLM_BASE_URL', 'KHIPU_LLM_MODEL', 'KHIPU_LLM_API_KEY', 'KHIPU_LLM_ALLOW_CLOUD',
      'KHIPU_LLM_FALLBACK', 'KHIPU_LLM_CALL_LOG', 'KHIPU_LLM_LOG_CONTENT', 'KHIPU_LLM_TIMEOUT_MS', 'KHIPU_LLM_LOCAL_HOSTS']) {
      expect(result.message).toContain(name)
    }
  })

  it("resolveCommand(['mcp', '--help']) documents --http and the MCP_TOKEN setting", () => {
    const result = resolveCommand(['mcp', '--help'])
    expect(result.kind).toBe('help')
    expect(result.exitCode).toBe(0)
    expect(result.message).toContain('--http')
    expect(result.message).toContain('MCP_TOKEN_<CLIENT>')
  })

  it("resolveCommand(['search', '--help']) returns kind: help with exitCode 0", () => {
    const result = resolveCommand(['search', '--help'])
    expect(result.kind).toBe('help')
    expect(result.exitCode).toBe(0)
  })

  it("resolveCommand(['search', '--help']) message contains 'search'", () => {
    const result = resolveCommand(['search', '--help'])
    expect(result.message).toContain('search')
  })

  it("resolveCommand(['list', '--help']) returns kind: help with exitCode 0", () => {
    const result = resolveCommand(['list', '--help'])
    expect(result.kind).toBe('help')
    expect(result.exitCode).toBe(0)
  })

  it("resolveCommand(['list', '--help']) message contains 'list'", () => {
    const result = resolveCommand(['list', '--help'])
    expect(result.message).toContain('list')
  })

  it("resolveCommand(['sync', '--help']) returns kind: help with exitCode 0", () => {
    const result = resolveCommand(['sync', '--help'])
    expect(result.kind).toBe('help')
    expect(result.exitCode).toBe(0)
  })

  it("resolveCommand(['sync', '--help']) message contains 'sync'", () => {
    const result = resolveCommand(['sync', '--help'])
    expect(result.message).toContain('sync')
  })

  it("resolveCommand(['sync', '--help']) message exposes --once flag", () => {
    const result = resolveCommand(['sync', '--help'])
    expect(result.kind).toBe('help')
    expect(result.message).toContain('--once')
  })

  it("resolveCommand(['--help']) root usage exposes 'sync all [--once]'", () => {
    const result = resolveCommand(['--help'])
    expect(result.kind).toBe('help')
    expect(result.message).toContain('--once')
  })

  it("resolveCommand(['--help']) returns kind: help with exitCode 0 and message contains 'khipu'", () => {
    const result = resolveCommand(['--help'])
    expect(result.kind).toBe('help')
    expect(result.exitCode).toBe(0)
    expect(result.message).toContain('khipu')
  })

  it("resolveCommand(['--help']) root usage lists 'setup-env' alongside setup-claude/setup-sync", () => {
    const result = resolveCommand(['--help'])
    expect(result.kind).toBe('help')
    expect(result.message).toContain('setup-env')
  })

  it("resolveCommand(['search', '-h']) returns kind: help with exitCode 0 (short flag works)", () => {
    const result = resolveCommand(['search', '-h'])
    expect(result.kind).toBe('help')
    expect(result.exitCode).toBe(0)
  })

  it("resolveCommand(['unknowncmd']) still returns kind: error with exitCode 1", () => {
    const result = resolveCommand(['unknowncmd'])
    expect(result.kind).toBe('error')
    expect(result.exitCode).toBe(1)
  })
})

// ── Integration: main() propagates non-zero child exit code ──────────────────

describe('integration: exit-code propagation', () => {
  it('spawnScript propagates non-zero exit code from spawned child process', async () => {
    // Call spawnScript() from src/khipu.ts directly with the fixture.
    // This verifies the actual spawn-and-propagate wiring in khipu.ts — if
    // main() had a bug returning 0 instead of the real code, this would catch it.
    const fixture = path.join(__dirname, 'fixtures', 'exit-nonzero.ts')
    const exitCode = await spawnScript(fixture, [])
    expect(exitCode).toBe(42)
  }, 15_000)

  it('forwards SIGTERM to the child and removes its signal handlers afterwards', async () => {
    const before = ['SIGTERM', 'SIGHUP', 'SIGINT'].map((s) => process.listenerCount(s))
    const existing = new Set(process.listeners('SIGTERM'))
    const fixture = path.join(__dirname, 'fixtures', 'exit-on-sigterm.ts')
    const done = spawnScript(fixture, [])
    const added = process.listeners('SIGTERM').filter((l) => !existing.has(l))
    expect(added).toHaveLength(1)
    // Give tsx time to start the child and install its SIGTERM handler.
    await new Promise((r) => setTimeout(r, 3000))
    ;(added[0] as () => void)()
    expect(await done).toBe(7)
    expect(['SIGTERM', 'SIGHUP', 'SIGINT'].map((s) => process.listenerCount(s))).toEqual(before)
  }, 20_000)
})

// ── import subcommand (zalo-full-history 3.4) ─────────────────────────────────

describe('resolveCommand — import subcommand', () => {
  const ZALO_HISTORY = path.join(SRC, 'platforms', 'zalo', 'history', 'cli.ts')

  it("routes ['import', 'zalo-history', '--account', 'work'] to the zalo history entry with its args", () => {
    expect(resolveCommand(['import', 'zalo-history', '--account', 'work'])).toEqual({
      kind: 'run', script: ZALO_HISTORY, args: ['--account', 'work'],
    })
  })

  it('forwards --help after the target to the entry itself', () => {
    expect(resolveCommand(['import', 'zalo-history', '--help'])).toEqual({ kind: 'run', script: ZALO_HISTORY, args: ['--help'] })
  })

  it("rejects an unknown import target: ['import', 'foo']", () => {
    const result = resolveCommand(['import', 'foo'])
    expect(result.kind).toBe('error')
    expect(result.exitCode).toBe(1)
    expect(result.message).toMatch(/foo[\s\S]*zalo-history/)
  })

  it("['import'] with no target is an error showing the import usage", () => {
    expect(resolveCommand(['import'])).toMatchObject({ kind: 'error', exitCode: 1, message: expect.stringMatching(/khipu import zalo-history/) })
  })

  it("'khipu import --help' shows the import usage", () => {
    expect(resolveCommand(['import', '--help'])).toMatchObject({ kind: 'help', exitCode: 0, message: expect.stringMatching(/khipu import zalo-history/) })
  })

  it('the root usage lists the import command', () => {
    expect(resolveCommand([]).message).toMatch(/import zalo-history/)
  })
})

// ── facebook-direct routes ───────────────────────────────────────────────────

describe('resolveCommand: facebook-direct', () => {
  const FB_CLI = path.join(SRC, 'platforms', 'facebook', 'direct', 'cli.ts')
  const FB_EXPORT = path.join(SRC, 'platforms', 'facebook', 'export', 'cli.ts')

  it('routes khipu facebook <command> to the direct backend CLI', () => {
    expect(resolveCommand(['facebook', 'login', '--cookies', 'c.json'])).toEqual({ kind: 'run', script: FB_CLI, args: ['login', '--cookies', 'c.json'] })
    expect(resolveCommand(['facebook', 'status'])).toEqual({ kind: 'run', script: FB_CLI, args: ['status'] })
  })

  it('shows the facebook usage for --help', () => {
    expect(resolveCommand(['facebook', '--help'])).toMatchObject({ kind: 'help', exitCode: 0, message: expect.stringMatching(/agent-plist/) })
  })

  it('routes khipu import facebook-export with every path and option', () => {
    expect(resolveCommand(['import', 'facebook-export', 'a.zip', 'b.zip', '--me', 'X'])).toEqual({
      kind: 'run', script: FB_EXPORT, args: ['a.zip', 'b.zip', '--me', 'X'],
    })
  })

  it('routes khipu import signal-daemon-log and lists it', () => {
    expect(resolveCommand(['import', 'signal-daemon-log', '--dry-run'])).toEqual({
      kind: 'run', script: expect.stringMatching(/platforms\/signal\/log-import\/cli\.ts$/), args: ['--dry-run'],
    })
    expect(resolveCommand([]).message).toMatch(/import signal-daemon-log/)
    expect(resolveCommand(['import', '--help']).message).toMatch(/signal-daemon-log/)
  })

  it('routes khipu import linkedin-export with every argument, --help included, and lists it (linkedin-sync 1.9)', () => {
    for (const rest of [['my export.zip', '--account', 'work', '--me=x'], ['--help'], []]) {
      expect(resolveCommand(['import', 'linkedin-export', ...rest])).toEqual({
        kind: 'run', script: script('platforms/linkedin/export/cli.ts'), args: rest,
      })
    }
    expect(resolveCommand([]).message).toMatch(/^  import linkedin-export <folder-or-zip>$/m)
    const target = expect.stringMatching(/^  linkedin-export +\S/m)
    expect(resolveCommand(['import'])).toMatchObject({ kind: 'error', exitCode: 1, message: target })
    expect(resolveCommand(['import', '--help'])).toMatchObject({ kind: 'help', exitCode: 0, message: target })
  })

  it('lists both in the usage texts', () => {
    expect(resolveCommand([]).message).toMatch(/import facebook-export/)
    expect(resolveCommand([]).message).toMatch(/facebook login\|status\|agent-plist/)
    expect(resolveCommand(['import', '--help']).message).toMatch(/facebook-export/)
  })
})

// ── setup-sync help (setup-sync-stale-path 3.3) ──────────────────────────────

describe('khipu setup-sync help', () => {
  // Proves the spawn guard is active before any test here can reach the router. The path
  // does not exist, so nothing runs even without the guard; a failure here skips the block.
  beforeAll(async () => {
    await spawnScript('/nonexistent-khipu-guard/setup-sync.ts', [])
    expect(installerSpawns).toHaveLength(1)
  }, 15_000)

  beforeEach(() => {
    installerSpawns.length = 0
  })

  async function runMain(argv: readonly string[]) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const exitCode = await main(argv, process.env, noEnvFiles)
      return { exitCode, stdout: log.mock.calls.join('\n'), stderr: error.mock.calls.join('\n') }
    } finally {
      log.mockRestore()
      error.mockRestore()
    }
  }

  for (const flag of ['--help', '-h']) {
    it(`'khipu setup-sync ${flag}' prints its usage and exits 0 without running the installer`, async () => {
      const { exitCode, stdout } = await runMain(['setup-sync', flag])
      expect(installerSpawns).toEqual([])
      expect(exitCode).toBe(0)
      expect(stdout).toMatch(/^Usage: khipu setup-sync\n/)
      expect(stdout).toContain('macOS only')
    })
  }

  it("'khipu help setup-sync' is rejected like any 'help <command>', without running the installer", async () => {
    const { exitCode, stderr } = await runMain(['help', 'setup-sync'])
    expect(installerSpawns).toEqual([])
    expect(exitCode).toBe(1)
    expect(stderr).toContain('Unknown command: "help"')
  })

  it('the root usage describes setup-sync as installing the macOS background sync agent', () => {
    expect(resolveCommand([]).message).toContain('setup-sync                 Install the macOS background sync agent\n')
  })
})

// ── ingress and backup subcommands (cloud-deployment 7) ──────────────────────

describe('resolveCommand: ingress and backup', () => {
  it("routes ['ingress'] to src/ingress/server.ts", () => {
    expect(resolveCommand(['ingress'])).toEqual({ kind: 'run', script: script('ingress/server.ts'), args: [] })
  })

  it("routes ['backup', '--out', 'copy.db'] to src/backup.ts with its args", () => {
    expect(resolveCommand(['backup', '--out', 'copy.db'])).toEqual({
      kind: 'run', script: script('backup.ts'), args: ['--out', 'copy.db'],
    })
  })

  it('the root usage has a line for each', () => {
    const { message } = resolveCommand([])
    expect(message).toMatch(/^  ingress +\S/m)
    expect(message).toMatch(/^  backup \[--out <path>\] +\S/m)
  })

  for (const command of ['ingress', 'backup']) {
    it(`'khipu ${command} --help' shows its usage instead of starting it`, () => {
      expect(resolveCommand([command, '--help'])).toMatchObject({
        kind: 'help', exitCode: 0, message: expect.stringContaining(`Usage: khipu ${command}`),
      })
    })
  }
})

// ── doctor (khipu-doctor) ─────────────────────────────────────────────────────

describe('resolveCommand: doctor', () => {
  it("routes ['doctor', '--stale-hours', '48'] to src/doctor.ts with its args", () => {
    expect(resolveCommand(['doctor', '--stale-hours', '48'])).toEqual({
      kind: 'run', script: script('doctor.ts'), args: ['--stale-hours', '48'],
    })
  })

  it('the root usage has a line for it', () => {
    expect(resolveCommand([]).message).toMatch(/^  doctor \[--stale-hours <n>\] +\S/m)
  })

  it("'khipu doctor --help' shows its usage instead of running the checks", () => {
    expect(resolveCommand(['doctor', '--help'])).toMatchObject({
      kind: 'help', exitCode: 0, message: expect.stringContaining('Usage: khipu doctor [--stale-hours <n>]'),
    })
  })
})

// ── action (action-runner 8.3) ───────────────────────────────────────────────

describe('resolveCommand: action', () => {
  it("routes ['action', 'list'] to src/actions/cli.ts with its args", () => {
    expect(resolveCommand(['action', 'list'])).toEqual({ kind: 'run', script: script('actions/cli.ts'), args: ['list'] })
  })

  it('the root usage has a line for it, and --help shows its usage', () => {
    expect(resolveCommand([]).message).toMatch(/^  action \[check\|list\|log\|show\|run\|approve\|cancel\]$/m)
    expect(resolveCommand(['action', '--help'])).toMatchObject({ kind: 'help', exitCode: 0, message: expect.stringContaining('Usage: khipu action check') })
  })
})

// ── secret files (cloud-deployment 7) ────────────────────────────────────────

describe('main: secret files', () => {
  let dir: string
  let previousCwd: string

  // Proves nothing can be launched before any test here reaches the router.
  beforeAll(async () => {
    capture.active = true
    await spawnScript('/nonexistent-khipu-guard/guard.ts', [])
    expect(capture.spawns).toHaveLength(1)
    // An empty run directory, so the account check never reads the project's registry file.
    previousCwd = process.cwd()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-secrets-'))
    process.chdir(dir)
  }, 15_000)

  afterAll(() => {
    capture.active = false
    if (previousCwd) process.chdir(previousCwd)
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    capture.spawns.length = 0
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function secretFile(name: string, contents: string): string {
    const file = path.join(dir, name)
    fs.writeFileSync(file, contents)
    return file
  }

  it('gives the child the file value and drops the consumed file setting only', async () => {
    const env = {
      DB_KEY_FILE: secretFile('db-key', 'from-file\n'),
      SLACK_TOKEN_ACME_FILE: secretFile('slack', 'slack-value'),
      UNRELATED_FILE: '/not/a/secret',
      INGRESS_TOKEN_FILE: '',
      PLAIN: 'kept',
    }
    const original = { ...env }

    expect(await main(['web'], env, noEnvFiles)).toBe(0)

    expect(capture.spawns).toHaveLength(1)
    expect(capture.spawns[0].args).toEqual([script('web/server.ts')])
    expect(capture.spawns[0].env).toEqual({
      DB_KEY: 'from-file',
      SLACK_TOKEN_ACME: 'slack-value',
      UNRELATED_FILE: '/not/a/secret',
      INGRESS_TOKEN_FILE: '',
      PLAIN: 'kept',
    })
    expect(env).toEqual(original)
  })

  it('resolves the web credentials for khipu web', async () => {
    const env = { WEB_USER_FILE: secretFile('user', 'admin\n'), WEB_PASS_FILE: secretFile('pass', 'hunter2\n') }
    expect(await main(['web'], env, noEnvFiles)).toBe(0)
    expect(capture.spawns[0].env).toEqual({ WEB_USER: 'admin', WEB_PASS: 'hunter2' })
  })

  it('resolves before the account check reads credentials', async () => {
    const env = { DISCORD_TOKEN_FILE: secretFile('discord', 'discord-value') }
    vi.spyOn(console, 'error').mockImplementation(() => {})

    expect(await main(['sync', 'discord@default'], env, noEnvFiles)).toBe(0)

    expect(capture.spawns[0].args).toEqual([script('platforms/discord/sync.ts'), '--account', 'default'])
    expect(capture.spawns[0].env).toEqual({ DISCORD_TOKEN: 'discord-value' })
  })

  const failures: [string, () => NodeJS.ProcessEnv, RegExp][] = [
    ['a value and file conflict',
      () => ({ DB_KEY: 'plain-value', DB_KEY_FILE: secretFile('conflict', 'file-value') }),
      /^DB_KEY and DB_KEY_FILE are both set/],
    ['an unreadable file',
      () => ({ DB_KEY_FILE: path.join(dir, 'missing') }),
      /^DB_KEY_FILE: cannot read the file ".*missing"$/],
    ['an empty file',
      () => ({ DB_KEY_FILE: secretFile('empty', '\n') }),
      /^DB_KEY_FILE: the file ".*empty" is empty$/],
  ]

  for (const [label, env, message] of failures) {
    it(`exits 1 on ${label} without spawning anything`, async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})

      for (const argv of [['web'], ['backup'], ['sync', 'discord@default']]) {
        error.mockClear()
        expect(await main(argv, env(), noEnvFiles)).toBe(1)
        expect(error.mock.calls).toEqual([[expect.stringMatching(message)]])
        expect(error.mock.calls.join()).not.toMatch(/plain-value|file-value/)
      }
      expect(capture.spawns).toEqual([])
    })
  }

  it('still runs khipu doctor with a broken secret file, which reports it itself', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const env = { DB_KEY_FILE: path.join(dir, 'moved-away') }
    expect(await main(['doctor'], env, noEnvFiles)).toBe(0)
    expect(error).not.toHaveBeenCalled()
    expect(capture.spawns).toHaveLength(1)
    expect(capture.spawns[0].args).toEqual([script('doctor.ts')])
    expect(capture.spawns[0].env).toEqual(env)
  })
})

// ── _FILE settings written in .env (cloud-deployment 6.2) ────────────────────

describe('main: <NAME>_FILE settings written in .env', () => {
  const PROJECT_ENV = path.join(__dirname, '..', '.env')
  let dir: string
  let previousCwd: string

  // Proves nothing can be launched before any test here reaches the router.
  beforeAll(async () => {
    capture.active = true
    capture.spawns.length = 0
    await spawnScript('/nonexistent-khipu-guard/guard.ts', [])
    expect(capture.spawns).toHaveLength(1)
    previousCwd = process.cwd()
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-dotenv-')))
    process.chdir(dir)
  }, 15_000)

  afterAll(() => {
    capture.active = false
    if (previousCwd) process.chdir(previousCwd)
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    capture.spawns.length = 0
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function secretFile(name: string, contents: string): string {
    const file = path.join(dir, name)
    fs.writeFileSync(file, contents)
    return file
  }

  /** The two .env files the router may read; any other path is a test failure. */
  function envFiles(files: { cwd?: string; project?: string }) {
    return (file: string): string | null => {
      if (file === path.join(dir, '.env')) return files.cwd ?? null
      if (file === PROJECT_ENV) return files.project ?? null
      throw new Error(`unexpected .env read: ${file}`)
    }
  }

  async function childEnvFor(env: NodeJS.ProcessEnv, files: { cwd?: string; project?: string }) {
    expect(await main(['web'], env, envFiles(files))).toBe(0)
    expect(capture.spawns).toHaveLength(1)
    return capture.spawns[0].env
  }

  for (const where of ['cwd', 'project'] as const) {
    it(`resolves a value written only in the ${where} .env and blanks the setting for the child`, async () => {
      const env = { PLAIN: 'kept' }
      const text = `DB_KEY_FILE=${secretFile('only', 'from-dotenv\n')}\nUNRELATED=x\nDISCORD_TOKEN=plain-in-file\n`

      expect(await childEnvFor(env, { [where]: text })).toEqual({ PLAIN: 'kept', DB_KEY: 'from-dotenv', DB_KEY_FILE: '' })
      expect(env).toEqual({ PLAIN: 'kept' })
      expect(process.env['UNRELATED']).toBeUndefined()
    })
  }

  it('prefers the process env, then the cwd .env, then the project .env, per setting', async () => {
    const env = { DB_KEY_FILE: secretFile('p-db', 'db-from-process') }
    const childEnv = await childEnvFor(env, {
      cwd: `DB_KEY_FILE=/nonexistent\nWEB_USER_FILE=${secretFile('c-user', 'user-from-cwd')}\n`,
      project: [
        'DB_KEY_FILE=/nonexistent',
        'WEB_USER_FILE=/nonexistent',
        `WEB_PASS_FILE=${secretFile('r-pass', 'pass-from-project')}`,
      ].join('\n'),
    })

    expect(childEnv).toEqual({
      DB_KEY: 'db-from-process', DB_KEY_FILE: '',
      WEB_USER: 'user-from-cwd', WEB_USER_FILE: '',
      WEB_PASS: 'pass-from-project', WEB_PASS_FILE: '',
    })
  })

  it('deletes a consumed setting that no .env file defines', async () => {
    const env = { DB_KEY_FILE: secretFile('db', 'value') }
    expect(await childEnvFor(env, { cwd: 'OTHER=1\n' })).toStrictEqual({ DB_KEY: 'value' })
  })

  it('treats an empty process setting as not set, without falling back to .env', async () => {
    const env = { DB_KEY_FILE: '' }
    expect(await childEnvFor(env, { cwd: 'DB_KEY_FILE=/nonexistent\n' })).toEqual({ DB_KEY_FILE: '' })
  })

  it('lets an empty _FILE line in the cwd .env hide the project .env one', async () => {
    const project = `DB_KEY_FILE=${secretFile('hidden', 'project-value')}\n`

    expect(await childEnvFor({}, { cwd: 'DB_KEY_FILE=\n', project })).toStrictEqual({})
  })

  it('leaves the child env unchanged when no .env file setting applies', async () => {
    const env = { PLAIN: 'kept', INGRESS_TOKEN_FILE: '' }
    const text = 'DB_KEY=plain\nSLACK_USER_TOKEN=plain\nUNRELATED_FILE=/nonexistent\nWEB_PASS_FILE=\nKHIPU_DB_PATH=/x\n'

    expect(await childEnvFor(env, { cwd: text, project: text })).toStrictEqual(env)
  })

  it('lets the account check see a credential supplied only through .env', async () => {
    const cwd = `DISCORD_TOKEN_FILE=${secretFile('discord', 'discord-value')}\n`

    expect(await main(['sync', 'discord@default'], {}, envFiles({ cwd }))).toBe(0)

    expect(capture.spawns[0].env).toEqual({ DISCORD_TOKEN: 'discord-value', DISCORD_TOKEN_FILE: '' })
  })

  const failures: [string, () => [NodeJS.ProcessEnv, { cwd?: string; project?: string }], RegExp][] = [
    ['a .env file setting and a process value',
      () => [{ DB_KEY: 'plain-value' }, { cwd: `DB_KEY_FILE=${secretFile('c1', 'file-value')}\n` }],
      /^DB_KEY and DB_KEY_FILE are both set/],
    ['a process file setting and a .env value',
      () => [{ DB_KEY_FILE: secretFile('c2', 'file-value') }, { project: 'DB_KEY=plain-value\n' }],
      /^DB_KEY and DB_KEY_FILE are both set/],
    ['both written across the two .env files',
      () => [{}, { cwd: 'DB_KEY=plain-value\n', project: `DB_KEY_FILE=${secretFile('c3', 'file-value')}\n` }],
      /^DB_KEY and DB_KEY_FILE are both set/],
    ['an unreadable file named in .env',
      () => [{}, { project: `DB_KEY_FILE=${path.join(dir, 'missing')}\n` }],
      /^DB_KEY_FILE: cannot read the file ".*missing"$/],
    ['an empty file named in .env',
      () => [{}, { cwd: `DB_KEY_FILE=${secretFile('blank', '\n')}\n` }],
      /^DB_KEY_FILE: the file ".*blank" is empty$/],
  ]

  for (const [label, setup, message] of failures) {
    it(`exits 1 on ${label} without spawning anything`, async () => {
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})
      const [env, files] = setup()

      expect(await main(['web'], env, envFiles(files))).toBe(1)

      expect(error.mock.calls).toEqual([[expect.stringMatching(message)]])
      expect(error.mock.calls.join()).not.toMatch(/plain-value|file-value/)
      expect(capture.spawns).toEqual([])
    })
  }
})

// ── host refusal before the account check (cloud-deployment 5.6) ─────────────

describe('main: sync <platform>@<account> on an unsupported host', () => {
  let dir: string
  let previousCwd: string

  // Proves nothing can be launched before any test here reaches the router.
  beforeAll(async () => {
    capture.active = true
    capture.spawns.length = 0
    await spawnScript('/nonexistent-khipu-guard/guard.ts', [])
    expect(capture.spawns).toHaveLength(1)
    // An empty run directory, so the account check never reads the project's registry file.
    previousCwd = process.cwd()
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-host-'))
    process.chdir(dir)
  }, 15_000)

  afterAll(() => {
    capture.active = false
    if (previousCwd) process.chdir(previousCwd)
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    capture.spawns.length = 0
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function run(target: string, env: NodeJS.ProcessEnv) {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitCode = await main(['sync', target], env, noEnvFiles)
    expect(capture.spawns).toEqual([])
    return { exitCode, errors: error.mock.calls }
  }

  for (const [platform, account] of [['signal', 'default'], ['facebook', 'default'], ['whatsapp', 'other']]) {
    it(`'khipu sync ${platform}@${account}' names the platform and the unmet requirement`, async () => {
      const { exitCode, errors } = await run(`${platform}@${account}`, { KHIPU_DEPLOYMENT: 'server' })
      expect(exitCode).toBe(1)
      expect(errors).toEqual([[
        `khipu sync ${platform}: ${platform} requires local-session, which this host does not provide (deployment: server)`,
      ]])
    })
  }

  const unchanged: [string, string, NodeJS.ProcessEnv][] = [
    ['a local host', 'signal@default', {}],
    ['a server host with the signal-cli backend', 'signal@other', { KHIPU_DEPLOYMENT: 'server', SIGNAL_BACKEND: 'cli' }],
  ]

  for (const [label, target, env] of unchanged) {
    it(`keeps the account error on ${label}`, async () => {
      const { exitCode, errors } = await run(target, env)
      expect(exitCode).toBe(1)
      expect(errors).toEqual([[`Account "${target.split('@')[1]}" is not configured for platform "signal"`]])
    })
  }

  it('prints one line for an unrecognized KHIPU_DEPLOYMENT', async () => {
    const { exitCode, errors } = await run('signal@default', { KHIPU_DEPLOYMENT: 'cloud' })
    expect(exitCode).toBe(1)
    expect(errors).toEqual([['KHIPU_DEPLOYMENT "cloud" is not recognized; use "local" or "server"']])
  })
})

// ── triage (triage-agent) ─────────────────────────────────────────────────────

describe('resolveCommand: triage', () => {
  it("routes ['triage', 'log', '--json'] to src/cli-entries/triage-cli.ts with its args", () => {
    expect(resolveCommand(['triage', 'log', '--json'])).toEqual({
      kind: 'run', script: script('cli-entries/triage-cli.ts'), args: ['log', '--json'],
    })
  })

  it("'khipu triage --help' shows its usage", () => {
    expect(resolveCommand(['triage', '--help'])).toMatchObject({
      kind: 'help', exitCode: 0, message: expect.stringContaining('Usage: khipu triage test --rules'),
    })
  })

  it('the root usage has a line for it', () => {
    expect(resolveCommand([]).message).toMatch(/^  triage \[test\|replay\|log\|show\|status\|feedback\]$/m)
  })
})

// ── import-only platforms (linkedin-sync 8.1, 8.5) ───────────────────────────

const LINKEDIN_ANSWER = 'LinkedIn is imported, not synced. Run: khipu import linkedin-export <folder-or-zip>'

/** Every form that names LinkedIn as the platform to sync. */
const LINKEDIN_SYNC_ARGS: readonly (readonly string[])[] = [
  ['linkedin'],
  ['linkedin@work'],
  ['linkedin@default'],
  ['linkedin@'],
  ['linkedin@a@b'],
  ['linkedin', '--force'],
  ['linkedin', '--help'],
  ['linkedin@work', '--force'],
]

describe('resolveCommand: sync of an import-only platform', () => {
  function neverCalled(name: string) {
    return (): never => {
      throw new Error(`${name} must not be called`)
    }
  }

  const noLookups: ResolveDeps = {
    listAccounts: neverCalled('listAccounts'),
    hostRefusal: neverCalled('hostRefusal'),
    pluginPlatforms: neverCalled('pluginPlatforms'),
    pluginHint: neverCalled('pluginHint'),
  }

  for (const args of LINKEDIN_SYNC_ARGS) {
    it(`'khipu sync ${args.join(' ')}' answers with the import command, without any lookup`, () => {
      expect(resolveCommand(['sync', ...args], noLookups)).toEqual({ kind: 'error', message: LINKEDIN_ANSWER, exitCode: 1 })
    })
  }

  it('answers the same when accounts and a plugin of that name are listed', () => {
    const deps: ResolveDeps = { listAccounts: () => ['work'], pluginPlatforms: () => ['linkedin'] }
    for (const target of ['linkedin', 'linkedin@work']) {
      expect(resolveCommand(['sync', target], deps)).toEqual({ kind: 'error', message: LINKEDIN_ANSWER, exitCode: 1 })
    }
  })

  it('names an import command for every import-only platform', () => {
    for (const platform of IMPORT_ONLY_PLATFORMS) {
      expect(resolveCommand(['sync', platform], noLookups)).toMatchObject({
        kind: 'error', exitCode: 1, message: expect.stringMatching(/ is imported, not synced\. Run: khipu import \S+/),
      })
    }
  })

  for (const name of ['LinkedIn', 'linkedin-export', 'xlinkedin', 'constructor', '@linkedin']) {
    it(`leaves 'khipu sync ${name}' an unknown platform`, () => {
      const platform = name.split('@')[0]
      expect(resolveCommand(['sync', name], { listAccounts: neverCalled('listAccounts') })).toEqual({
        kind: 'error',
        message: `Unknown platform: "${platform}". Known platforms: ${SYNCED_PLATFORMS.join(', ')}`,
        exitCode: 1,
      })
    })
  }

  it('lists synced names in the sync help, and all built-in names in the search platform filter', () => {
    expect(resolveCommand(['sync', '--help']).message).toContain(`Sync a single platform (${SYNCED_PLATFORMS.join(', ')})`)
    expect(resolveCommand(['search', '--help']).message).toContain(`Filter by platform (${BUILTIN_PLATFORMS.join(', ')})`)
  })
})

describe('main: sync of an import-only platform', () => {
  let runDir: PluginRunDir
  let marker: string
  let previousCwd: string

  // A run directory where both lookups leave a trace: the account file cannot be parsed,
  // and the listed plugin writes a file when it is loaded.
  beforeEach(() => {
    capture.active = true
    capture.spawns.length = 0
    previousCwd = process.cwd()
    runDir = createPluginRunDir({ plugins: [{ entry: './tracer' }] })
    marker = path.join(runDir.dir, 'plugin-loaded')
    fs.mkdirSync(path.join(runDir.dir, 'tracer'))
    fs.writeFileSync(
      path.join(runDir.dir, 'tracer', 'index.js'),
      `require('fs').writeFileSync(${JSON.stringify(marker)}, '')\n`,
    )
    fs.writeFileSync(runDir.configPath, '{ not json')
    process.chdir(runDir.dir)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    process.chdir(previousCwd)
    resetPlatformRegistryForTests()
    runDir.cleanup()
    capture.active = false
  })

  async function run(args: readonly string[]) {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const exitCode = await main(['sync', ...args], runDir.env, noEnvFiles)
    return { exitCode, errors: error.mock.calls }
  }

  for (const args of LINKEDIN_SYNC_ARGS) {
    it(`'khipu sync ${args.join(' ')}' prints the import command and exits 1, reading no accounts and no plugin`, async () => {
      expect(await run(args)).toEqual({ exitCode: 1, errors: [[LINKEDIN_ANSWER]] })
      expect(fs.existsSync(marker)).toBe(false)
      expect(capture.spawns).toEqual([])
    })
  }

  it('control: another name does load the plugin, and another account does read the account file', async () => {
    expect((await run(['nope'])).exitCode).toBe(1)
    expect(fs.existsSync(marker)).toBe(true)
    await expect(async () => run(['signal@work'])).rejects.toThrow(/JSON/)
  })
})
