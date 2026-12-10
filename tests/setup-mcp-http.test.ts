import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CommandResult, LaunchctlClient } from '../src/sync-agent/launchctl'
import {
  MCP_HTTP_AGENT_LABEL,
  MCP_HTTP_AGENT_LIMITS,
  buildMcpHttpAgentPlist,
  checkAgentConfig,
  formatInstallOutcome,
  healthUrl,
  installMcpHttpAgent,
  resolveMcpHttpAgentPaths,
  runSetupMcpHttp,
  uninstallMcpHttpAgent,
  type HealthResult,
  type McpHttpAgentDeps,
} from '../src/setup-mcp-http'

const TOKEN = 'a'.repeat(64)
const OK: CommandResult = { status: 0, stdout: '', stderr: '' }

let home: string
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-mcp-agent-'))
})
afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
})

function paths() {
  return resolveMcpHttpAgentPaths({ projectRoot: '/proj ect', homeDir: home, nodePath: '/opt/node/bin/node' })
}

interface Fake {
  deps: McpHttpAgentDeps
  calls: string[]
  files: Map<string, string>
}

function fakeDeps(options: {
  env?: string | null
  platform?: NodeJS.Platform
  loaded?: boolean
  /** Health answers in order; the last one repeats. */
  health?: HealthResult[]
  pids?: (number | null)[]
}): Fake {
  const p = paths()
  const calls: string[] = []
  const files = new Map<string, string>()
  if (options.env !== null) files.set(p.envFile, options.env ?? `MCP_TOKEN_MUSE=${TOKEN}\nMCP_TOOLS_MUSE=list_chats\n`)
  let loaded = options.loaded ?? false
  const health = [...(options.health ?? ['down', 'ok'])]
  const pids = [...(options.pids ?? [4242])]
  const launchctl: LaunchctlClient = {
    getJob: () => (loaded ? { pid: pids.length > 1 ? pids.shift()! : pids[0] } : null),
    bootout: () => {
      calls.push('bootout')
      loaded = false
      return OK
    },
    waitUntilGone: async () => !loaded,
    enable: () => {
      calls.push('enable')
      return OK
    },
    bootstrap: (plistPath) => {
      calls.push(`bootstrap ${plistPath}`)
      loaded = true
      return OK
    },
    findDaemonPid: () => null,
  }
  return {
    calls,
    files,
    deps: {
      paths: p,
      limits: { ...MCP_HTTP_AGENT_LIMITS, readyTimeoutMs: 2_000 },
      facts: () => ({ platform: options.platform ?? 'darwin', nodeVersion: 'v24.1.0', exists: () => true }),
      launchctl,
      readFile: (file) => files.get(file) ?? null,
      writeFileAtomic: (file, content) => {
        calls.push(`write ${file}`)
        files.set(file, content)
      },
      removeFile: (file) => {
        calls.push(`remove ${file}`)
        files.delete(file)
      },
      ensureDir: () => {},
      rotateLog: () => ({ kind: 'unchanged' }),
      probeHealth: async () => (health.length > 1 ? health.shift()! : health[0]),
      logTail: () => ['remote MCP: EADDRINUSE'],
      sleep: async () => {},
    },
  }
}

describe('buildMcpHttpAgentPlist', () => {
  it('runs khipu mcp --http from the project, at load, restarting only after a failed exit', () => {
    const p = paths()
    const xml = buildMcpHttpAgentPlist({ paths: p, limits: MCP_HTTP_AGENT_LIMITS })
    const file = path.join(home, 'agent.plist')
    fs.writeFileSync(file, xml)
    const parsed = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })
    if (parsed.status !== 0) {
      // plutil is macOS only; check the raw XML elsewhere.
      expect(xml).toContain('<string>--http</string>')
      return
    }
    const plist = JSON.parse(parsed.stdout)
    expect(plist.Label).toBe(MCP_HTTP_AGENT_LABEL)
    expect(plist.ProgramArguments).toEqual(['/opt/node/bin/node', '/proj ect/bin/khipu', 'mcp', '--http'])
    expect(plist.WorkingDirectory).toBe('/proj ect')
    expect(plist.RunAtLoad).toBe(true)
    expect(plist.KeepAlive).toEqual({ SuccessfulExit: false })
    expect(plist.ThrottleInterval).toBe(30)
    expect(plist.StandardErrorPath).toBe(p.logPath)
    expect(plist.EnvironmentVariables.PATH.startsWith('/opt/node/bin:')).toBe(true)
  })
})

describe('healthUrl', () => {
  it('probes loopback for wildcard addresses and brackets IPv6', () => {
    expect(healthUrl({ host: '127.0.0.1', port: 3335 })).toBe('http://127.0.0.1:3335/healthz')
    expect(healthUrl({ host: '0.0.0.0', port: 9 })).toBe('http://127.0.0.1:9/healthz')
    expect(healthUrl({ host: '::', port: 9 })).toBe('http://[::1]:9/healthz')
  })
})

describe('checkAgentConfig', () => {
  it('accepts a valid .env and resolves token files', () => {
    const result = checkAgentConfig('MCP_TOKEN_MUSE_FILE=/t\nMCP_HTTP_PORT=4000\n', () => `${TOKEN}\n`)
    expect(result.ok && result.config.port).toBe(4000)
    expect(result.ok && result.config.clients.map((c) => c.name)).toEqual(['muse'])
  })

  it('rejects a missing .env, no client, a short token and an unreadable token file', () => {
    expect(checkAgentConfig(null)).toMatchObject({ ok: false, message: expect.stringContaining('no .env') })
    expect(checkAgentConfig('OTHER=1\n').ok).toBe(false)
    expect(checkAgentConfig('MCP_TOKEN_MUSE=short\n').ok).toBe(false)
    const unreadable = checkAgentConfig('MCP_TOKEN_MUSE_FILE=/nope\n', () => {
      throw new Error('ENOENT')
    })
    expect(unreadable).toMatchObject({ ok: false, message: expect.stringContaining('MCP_TOKEN_MUSE_FILE') })
  })
})

describe('installMcpHttpAgent', () => {
  it('writes and registers the agent, then reports it healthy', async () => {
    const fake = fakeDeps({})
    const outcome = await installMcpHttpAgent(fake.deps)
    expect(outcome).toEqual({
      kind: 'installed',
      pid: 4242,
      url: 'http://127.0.0.1:3335/healthz',
      clients: ['muse'],
    })
    expect(fake.calls).toEqual([`write ${fake.deps.paths.plistPath}`, 'enable', `bootstrap ${fake.deps.paths.plistPath}`])
    expect(fake.files.get(fake.deps.paths.plistPath)).toContain('<string>--http</string>')
    expect(formatInstallOutcome(outcome, fake.deps.paths).exitCode).toBe(0)
  })

  it('replaces an agent that is already loaded', async () => {
    const fake = fakeDeps({ loaded: true })
    const outcome = await installMcpHttpAgent(fake.deps)
    expect(outcome.kind).toBe('installed')
    expect(fake.calls[0]).toBe('bootout')
  })

  it('refuses without changing anything when the .env has no valid client', async () => {
    const fake = fakeDeps({ env: 'MCP_TOKEN_MUSE=short\n' })
    const outcome = await installMcpHttpAgent(fake.deps)
    expect(outcome.kind).toBe('refused')
    expect(fake.calls).toEqual([])
    const { lines, exitCode } = formatInstallOutcome(outcome, fake.deps.paths)
    expect(exitCode).toBe(1)
    expect(lines.join('\n')).toContain('not variables set in your shell')
    expect(lines.at(-1)).toBe('Nothing was changed.')
  })

  it('refuses off macOS and on another Node major', async () => {
    const linux = fakeDeps({ platform: 'linux' })
    expect(await installMcpHttpAgent(linux.deps)).toMatchObject({ kind: 'refused' })
    const node22 = fakeDeps({})
    const deps = { ...node22.deps, facts: () => ({ platform: 'darwin' as const, nodeVersion: 'v22.0.0', exists: () => true }) }
    expect(await installMcpHttpAgent(deps)).toMatchObject({ kind: 'refused', problems: [expect.stringContaining('Node 24')] })
    expect(linux.calls).toEqual([])
    expect(node22.calls).toEqual([])
  })

  it('refuses when another process already serves the port', async () => {
    const fake = fakeDeps({ health: ['ok'] })
    const outcome = await installMcpHttpAgent(fake.deps)
    expect(outcome).toMatchObject({ kind: 'refused', problems: [expect.stringContaining('already serving')] })
    expect(fake.calls).toEqual([])
  })

  it('fails at post-check with the log tail when the endpoint never answers', async () => {
    const fake = fakeDeps({ health: ['down'] })
    const outcome = await installMcpHttpAgent(fake.deps)
    expect(outcome).toMatchObject({ kind: 'failed', stage: 'post-check', logTail: ['remote MCP: EADDRINUSE'] })
    expect(formatInstallOutcome(outcome, fake.deps.paths).lines.join('\n')).toContain('EADDRINUSE')
  })

  it('fails when the process changes right after starting', async () => {
    const fake = fakeDeps({ pids: [100, 200] })
    expect(await installMcpHttpAgent(fake.deps)).toMatchObject({ kind: 'failed', stage: 'post-check' })
  })
})

describe('uninstallMcpHttpAgent', () => {
  it('stops the agent and removes its definition', async () => {
    const fake = fakeDeps({ loaded: true })
    fake.files.set(fake.deps.paths.plistPath, '<plist/>')
    expect(await uninstallMcpHttpAgent(fake.deps)).toEqual({ kind: 'removed' })
    expect(fake.calls).toEqual(['bootout', `remove ${fake.deps.paths.plistPath}`])
  })

  it('reports nothing to do when not installed', async () => {
    const fake = fakeDeps({})
    expect(await uninstallMcpHttpAgent(fake.deps)).toEqual({ kind: 'not-installed' })
    expect(fake.calls).toEqual([])
  })
})

describe('runSetupMcpHttp', () => {
  it('rejects unknown arguments before doing anything', async () => {
    const errors: string[] = []
    const exitCode = await runSetupMcpHttp(
      ['--force'],
      () => {
        throw new Error('must not be called')
      },
      { log: () => {}, error: (line: string) => errors.push(line) },
    )
    expect(exitCode).toBe(1)
    expect(errors[0]).toContain('unknown argument "--force"')
  })

  it('routes --uninstall to the uninstaller', async () => {
    const fake = fakeDeps({})
    const lines: string[] = []
    const exitCode = await runSetupMcpHttp(['--uninstall'], () => fake.deps, {
      log: (line: string) => lines.push(line),
      error: (line: string) => lines.push(line),
    })
    expect(exitCode).toBe(0)
    expect(lines).toEqual(['Remote MCP agent is not installed. Nothing was changed.'])
  })
})
