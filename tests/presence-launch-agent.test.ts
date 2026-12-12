import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { LaunchdDeps } from '../src/launchd-plist'
import {
  AGENT_LABEL,
  agentJob,
  agentStatus,
  buildAgentPlist,
  installAgent,
  uninstallAgent,
  type AgentDeps,
  type AgentPlistInput,
} from '../src/presence/launch-agent'

const TOKEN = 'tok-0123456789abcdef0123456789abcdef'
const BIN = '/opt/homebrew/bin/CoreLocationCLI'
const PLIST = `/Users/test/Library/LaunchAgents/${AGENT_LABEL}.plist`
const INPUT: AgentPlistInput = {
  nodePath: '/usr/local/bin/node',
  tsxPath: '/proj/node_modules/tsx/dist/cli.mjs',
  cliScript: '/proj/src/presence/cli.ts',
  projectRoot: '/proj',
  coreLocationBin: BIN,
  intervalMin: 5,
  logPath: '/Users/test/Library/Logs/khipuchat-presence.log',
}

function fake(over: Partial<AgentDeps> = {}) {
  const files = new Map<string, string>()
  const calls: string[][] = []
  const located: string[] = []
  let loaded = false
  const deps: AgentDeps = {
    platform: 'darwin',
    uid: 501,
    home: '/Users/test',
    nodePath: '/usr/local/bin/node',
    projectRoot: '/proj',
    env: { KHIPU_PRESENCE_URL: 'https://khipu.example.com', KHIPU_PRESENCE_TOKEN: TOKEN, PATH: '/usr/bin' },
    exists: (p) => p === BIN,
    fs: { writeFile: (p, s) => void files.set(p, s), exists: (p) => files.has(p), remove: (p) => void files.delete(p) },
    launchctl: ((args) => {
      calls.push([...args])
      if (args[0] === 'bootout') {
        if (!loaded) return { code: 3, stderr: 'Boot-out failed: 3: No such process' }
        loaded = false
      }
      if (args[0] === 'print' && !loaded) return { code: 113, stderr: 'Could not find service' }
      if (args[0] === 'bootstrap') loaded = true
      return { code: 0, stderr: '' }
    }) as LaunchdDeps['launchctl'],
    sleep: () => {},
    locate: async (bin) => {
      located.push(bin)
      return { ok: true, fix: { lat: 10, lon: 20, accuracy_m: 30 } }
    },
    ...over,
  }
  return { deps, files, calls, located }
}

describe('agentJob', () => {
  it('runs the reporter every 5 minutes and at load, in the GUI session only (4.1)', () => {
    const job = agentJob(INPUT)
    expect(job).toEqual({
      label: AGENT_LABEL,
      programArguments: ['/usr/local/bin/node', '/proj/node_modules/tsx/dist/cli.mjs', '/proj/src/presence/cli.ts', 'report', '--corelocation', BIN],
      workingDirectory: '/proj',
      startCalendarInterval: [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55].map((Minute) => ({ Minute })),
      runAtLoad: true,
      sessionType: 'Aqua',
      processType: 'Background',
      stdoutPath: INPUT.logPath,
      stderrPath: INPUT.logPath,
    })
    expect(agentJob({ ...INPUT, intervalMin: 15 }).startCalendarInterval).toHaveLength(4)
  })

  it('carries no environment and no secret (4.4)', () => {
    expect(agentJob(INPUT).environment).toBeUndefined()
    const xml = buildAgentPlist(INPUT)
    expect(xml).not.toContain('EnvironmentVariables')
    expect(xml).not.toContain('KeepAlive')
    expect(xml).toContain('<string>com.khipuchat.presence-reporter</string>')
  })

  it('builds no plist text itself: the shared helper does (4.6)', () => {
    const text = fs.readFileSync(path.join(__dirname, '..', 'src', 'presence', 'launch-agent.ts'), 'utf8')
    expect(text).not.toMatch(/<plist|<key>|<dict>/)
    expect(text).toContain("from '../launchd-plist'")
  })
})

describe('installAgent', () => {
  it('checks location in the foreground, then installs through the shared helper (4.2, 4.6)', async () => {
    const { deps, files, calls, located } = fake()
    expect(await installAgent(deps)).toEqual({ ok: true, action: 'installed' })
    expect(located).toEqual([BIN])
    expect(calls.map((c) => c[0])).toEqual(['bootout', 'enable', 'bootstrap'])
    expect(calls.at(-1)).toEqual(['bootstrap', 'gui/501', PLIST])
    const xml = files.get(PLIST)!
    expect(xml).toBe(buildAgentPlist({ ...INPUT }))
    expect(xml).not.toContain(TOKEN)
  })

  it('replaces an installed agent: boot out before bootstrap (4.5)', async () => {
    const { deps, calls } = fake()
    await installAgent(deps)
    calls.length = 0
    expect(await installAgent(deps)).toEqual({ ok: true, action: 'replaced' })
    expect(calls.map((c) => c[0])).toEqual(['bootout', 'print', 'enable', 'bootstrap'])
  })

  it('writes nothing when permission is denied and points to System Settings (4.2)', async () => {
    const { deps, files, calls } = fake({ locate: async () => ({ ok: false, error: { kind: 'denied' } }) })
    const result = await installAgent(deps)
    expect(result).toMatchObject({ ok: false, reason: 'permission-denied' })
    expect(!result.ok && result.message).toContain('System Settings')
    expect(files.size + calls.length).toBe(0)
  })

  it('writes nothing on another location failure', async () => {
    const { deps, files } = fake({ locate: async () => ({ ok: false, error: { kind: 'no-fix' } }) })
    expect(await installAgent(deps)).toMatchObject({ ok: false, reason: 'location-failed' })
    expect(files.size).toBe(0)
  })

  it('refuses off macOS without looking anything up (4.3)', async () => {
    const { deps, files, calls, located } = fake({ platform: 'linux' })
    expect(await installAgent(deps)).toMatchObject({ ok: false, reason: 'not-macos' })
    expect(files.size + calls.length + located.length).toBe(0)
  })

  it('requires the reporter settings and an https URL', async () => {
    expect(await installAgent(fake({ env: {} }).deps)).toMatchObject({ ok: false, reason: 'config' })
    const insecure = fake({ env: { KHIPU_PRESENCE_URL: 'http://khipu.example.com', KHIPU_PRESENCE_TOKEN: TOKEN } })
    expect(await installAgent(insecure.deps)).toMatchObject({ ok: false, reason: 'config' })
    expect(insecure.located).toEqual([])
  })

  it('reports a missing CoreLocationCLI', async () => {
    const { deps, located } = fake({ exists: () => false })
    const result = await installAgent(deps)
    expect(result).toMatchObject({ ok: false, reason: 'location-failed' })
    expect(!result.ok && result.message).toContain('brew install --cask corelocationcli')
    expect(located).toEqual([])
  })
})

describe('uninstallAgent and agentStatus', () => {
  it('removes an installed agent and reports absent afterwards (4.5)', async () => {
    const { deps, files } = fake()
    await installAgent(deps)
    expect(agentStatus(deps)).toEqual({ installed: true, plistPath: PLIST })
    expect(uninstallAgent(deps)).toEqual({ ok: true, action: 'removed' })
    expect(files.size).toBe(0)
    const notLoaded = fake({ launchctl: () => ({ code: 113, stderr: 'not found' }) })
    expect(uninstallAgent(notLoaded.deps)).toEqual({ ok: true, action: 'absent' })
  })

  it('refuses off macOS', () => {
    expect(uninstallAgent(fake({ platform: 'linux' }).deps)).toMatchObject({ ok: false, reason: 'not-macos' })
  })
})
