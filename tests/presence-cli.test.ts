import { describe, it, expect, beforeEach } from 'vitest'
import * as path from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { resolveCommand } from '../src/khipu'
import { PRESENCE_USAGE, runPresenceCli, type PresenceCliDeps } from '../src/presence/cli'
import { handleGetPresence } from '../src/presence/query'
import { applyPresenceSchema } from '../src/presence/schema'
import { countFixes, recordFix } from '../src/presence/store'
import type { AgentResult } from '../src/presence/launch-agent'

const NOW_S = Date.UTC(2026, 10, 12, 19, 5, 0) / 1000
const now = () => new Date(NOW_S * 1000)
const ENV = { KHIPU_PRESENCE_PLACES: 'base=10,20,300,America/Toronto' }
const RET = { maxCount: 50, maxAgeS: 7 * 86_400 }

let db: Database.Database
let out: string[]
let err: string[]

function deps(over: Partial<PresenceCliDeps> = {}): PresenceCliDeps {
  return {
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    env: ENV,
    openDb: () => db,
    now,
    platform: 'linux',
    ...over,
  }
}

beforeEach(() => {
  db = new Database(':memory:')
  applyPresenceSchema(db)
  out = []
  err = []
  const base = { lat: 10.0001, lon: 20.0001, accuracy_m: 20, received_at: NOW_S, source_device: null, tz: null }
  recordFix(db, { ...base, device: 'phone', at: NOW_S - 120, source: 'owntracks' }, RET, NOW_S)
  recordFix(db, { ...base, device: 'laptop', at: NOW_S - 3600, source: 'laptop-agent' }, RET, NOW_S)
})

describe('khipu presence (status)', () => {
  it('prints together state with reasons, distance, place, local time and device ages (8.2)', async () => {
    expect(await runPresenceCli([], deps())).toBe(0)
    expect(out).toEqual([
      'Together: unknown (laptop_stale)',
      'Distance: 0 m',
      'Place: base',
      'Local time: Thu 14:05 (America/Toronto, from place)',
      'Phone: last fix 2 min ago (fresh), at base',
      'Laptop: last fix 1 h ago (stale), at base',
    ])
  })

  it('--json prints exactly the shared handler output', async () => {
    expect(await runPresenceCli(['--json'], deps())).toBe(0)
    expect(JSON.parse(out.join('\n'))).toEqual(handleGetPresence({ surface: 'operator' }, { db, now, env: ENV }))
    out = []
    expect(await runPresenceCli(['status', '--json', '--precise'], deps())).toBe(0)
    expect(JSON.parse(out.join('\n'))).toEqual(handleGetPresence({ surface: 'operator', precision: 'precise' }, { db, now, env: ENV }))
    expect(JSON.parse(out.join('\n')).phone.lat).toBe(10.0001)
  })

  it('shows coordinates only with --precise (9.5)', async () => {
    await runPresenceCli([], deps())
    expect(out.join('\n')).not.toContain('10.0001')
    out = []
    await runPresenceCli(['--precise'], deps())
    expect(out.join('\n')).toContain('10.0001, 20.0001 (+/- 20 m)')
  })

  it('shows the agent state on macOS', async () => {
    await runPresenceCli([], deps({ platform: 'darwin', status: () => ({ installed: true, plistPath: '/p' }), agent: { home: '/Users/test' } }))
    expect(out.at(-1)).toBe('Laptop agent: installed (log: /Users/test/Library/Logs/khipuchat-presence.log)')
  })

  it('exits 1 naming the setting on an invalid one', async () => {
    expect(await runPresenceCli([], deps({ env: { KHIPU_PRESENCE_TOGETHER_M: 'x' } }))).toBe(1)
    expect(err.join('\n')).toContain('KHIPU_PRESENCE_TOGETHER_M')
  })

  it('answers normally on an empty archive (8.4)', async () => {
    db.exec('DELETE FROM device_locations')
    expect(await runPresenceCli([], deps())).toBe(0)
    expect(out[0]).toBe('Together: unknown (phone_missing, laptop_missing)')
    expect(out).toContain('Phone: no fix')
  })

  it('rejects an unknown option or command', async () => {
    expect(await runPresenceCli(['--bogus'], deps())).toBe(1)
    expect(await runPresenceCli(['teleport'], deps())).toBe(1)
    expect(err.join('\n')).toContain('Usage: khipu presence')
  })
})

describe('khipu presence report', () => {
  it('exits 2 on missing settings without locating', async () => {
    expect(await runPresenceCli(['report'], deps({ env: {} }))).toBe(2)
    expect(err.join('\n')).toContain('KHIPU_PRESENCE_URL')
  })

  it('passes --corelocation and prints the outcome', async () => {
    const seen: (string | undefined)[] = []
    const code = await runPresenceCli(['report', '--corelocation', '/x/CoreLocationCLI'], deps({
      report: async (d) => {
        seen.push(d?.coreLocationBin)
        return { ok: true, recorded: true, at: NOW_S }
      },
    }))
    expect(code).toBe(0)
    expect(seen).toEqual(['/x/CoreLocationCLI'])
    expect(out).toEqual(['report recorded at=2026-11-12T19:05:00.000Z'])
  })

  it('exits 1 on a location or post failure', async () => {
    const code = await runPresenceCli(['report'], deps({ report: async () => ({ ok: false, error: { kind: 'unreachable', message: 'down' } }) }))
    expect(code).toBe(1)
    expect(err).toEqual(['Could not reach the khipuchat server: down'])
  })
})

describe('khipu presence install-agent and uninstall-agent', () => {
  const result = (r: AgentResult) => async () => r

  it('exit codes follow the agent manager outcome (4.5)', async () => {
    expect(await runPresenceCli(['install-agent'], deps({ install: result({ ok: true, action: 'installed' }), agent: { home: '/h' } }))).toBe(0)
    expect(out).toEqual(['Laptop agent installed.', 'Log: /h/Library/Logs/khipuchat-presence.log'])
    expect(await runPresenceCli(['install-agent'], deps({ install: result({ ok: false, reason: 'permission-denied', message: 'grant it' }) }))).toBe(1)
    expect(err).toEqual(['grant it'])
    expect(await runPresenceCli(['uninstall-agent'], deps({ uninstall: () => ({ ok: true, action: 'absent' }) }))).toBe(0)
    expect(out.at(-1)).toBe('No laptop agent was installed.')
  })

  it('refuses on a non-macOS host through the real manager (4.3)', async () => {
    expect(await runPresenceCli(['install-agent'], deps({ platform: 'linux' }))).toBe(1)
    expect(err.join('\n')).toContain('only on macOS')
    expect(await runPresenceCli(['uninstall-agent'], deps({ platform: 'linux' }))).toBe(1)
  })
})

describe('khipu presence forget', () => {
  it('refuses without --yes when not on a terminal (5.5)', async () => {
    expect(await runPresenceCli(['forget'], deps({ isTTY: false }))).toBe(1)
    expect(err.join('\n')).toContain('--yes')
    expect(countFixes(db)).toEqual({ phone: 1, laptop: 1 })
  })

  it('asks on a terminal and deletes on yes', async () => {
    expect(await runPresenceCli(['forget'], deps({ isTTY: true, ask: async () => 'no' }))).toBe(1)
    expect(countFixes(db).phone).toBe(1)
    expect(await runPresenceCli(['forget'], deps({ isTTY: true, ask: async () => 'YES ' }))).toBe(0)
    expect(out.at(-1)).toBe('Deleted 2 location fixes.')
  })

  it('deletes with --yes and prints the count', async () => {
    expect(await runPresenceCli(['forget', '--yes'], deps({ isTTY: false }))).toBe(0)
    expect(out).toEqual(['Deleted 2 location fixes.'])
    expect(countFixes(db)).toEqual({ phone: 0, laptop: 0 })
  })
})

describe('khipu router', () => {
  it('routes presence and its arguments to src/presence/cli.ts', () => {
    expect(resolveCommand(['presence', 'forget', '--yes'])).toEqual({
      kind: 'run',
      script: path.join(__dirname, '..', 'src', 'presence', 'cli.ts'),
      args: ['forget', '--yes'],
    })
    expect(resolveCommand(['presence'])).toMatchObject({ kind: 'run', args: [] })
  })

  it('lists presence in the root usage and shows the same help as the script', () => {
    expect(resolveCommand([]).message).toMatch(/^  presence \[status\|report/m)
    expect(resolveCommand(['presence', '--help'])).toEqual({ kind: 'help', exitCode: 0, message: PRESENCE_USAGE })
  })
})
