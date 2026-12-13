import { describe, it, expect } from 'vitest'
import { createRulesSource, fingerprintOf, loadRulesFile, type RulesSourceDeps } from '../src/triage/rules-source'

const valid = (id: string): string => JSON.stringify({ version: 1, rules: [{ id, policy: 'skip' }] })

function fakeFs(initial: string | null): RulesSourceDeps & { set(text: string | null): void; logs: string[] } {
  let text = initial
  let mtime = 1
  const logs: string[] = []
  return {
    logs,
    set(next) { text = next; mtime += 1 },
    readFile: () => {
      if (text === null) throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' })
      return text
    },
    statMtimeMs: () => (text === null ? null : mtime),
    log: (line) => { logs.push(line) },
  }
}

describe('loadRulesFile (Req 2.8)', () => {
  it('fingerprints the content with 12 hex characters that change with the content', () => {
    const fs = fakeFs(valid('a'))
    const first = loadRulesFile('/r.json', fs)
    fs.set(valid('b'))
    const second = loadRulesFile('/r.json', fs)
    if (!first.ok || !second.ok) throw new Error('expected valid')
    expect(first.ruleSet.fingerprint).toMatch(/^[0-9a-f]{12}$/)
    expect(first.ruleSet.fingerprint).toBe(fingerprintOf(valid('a')))
    expect(second.ruleSet.fingerprint).not.toBe(first.ruleSet.fingerprint)
  })

  it('reports missing and invalid distinctly', () => {
    expect(loadRulesFile('/r.json', fakeFs(null))).toMatchObject({ ok: false, missing: true })
    const bad = loadRulesFile('/r.json', fakeFs('{"version":2}'))
    expect(bad).toMatchObject({ ok: false, missing: false })
    if (!bad.ok) expect(bad.problems[0].path).toBe('version')
  })
})

describe('createRulesSource (Req 2.5, 2.6)', () => {
  function start(): ReturnType<typeof fakeFs> & { source: ReturnType<typeof createRulesSource> } {
    const fs = fakeFs(valid('a'))
    const load = loadRulesFile('/r.json', fs)
    if (!load.ok) throw new Error('expected valid')
    return Object.assign(fs, { source: createRulesSource('/r.json', load.ruleSet, fs) })
  }

  it('switches to a valid edit on the next use', () => {
    const s = start()
    expect(s.source.current().rules[0].id).toBe('a')
    s.set(valid('b'))
    expect(s.source.current().rules[0].id).toBe('b')
    expect(s.logs.filter((l) => l.includes('rules reloaded'))).toHaveLength(1)
  })

  it('keeps the last valid rules on an invalid edit and logs once per change', () => {
    const s = start()
    const before = s.source.current().fingerprint
    s.set('{"version": 1, "rules": [{"id": "x"}]}')
    expect(s.source.current().fingerprint).toBe(before)
    expect(s.source.current().fingerprint).toBe(before)
    const failures = s.logs.filter((l) => l.includes('rules reload failed'))
    expect(failures).toEqual([`[triage] rules reload failed (1 problems); keeping version ${before}`])
    expect(s.logs.some((l) => l.includes('rules[0](x).policy'))).toBe(true)
  })

  it('keeps the last valid rules when the file disappears', () => {
    const s = start()
    s.set(null)
    expect(s.source.current().rules[0].id).toBe('a')
    expect(s.logs.some((l) => l.includes('rules reload failed'))).toBe(true)
  })
})

describe('createRulesSource racy timestamps (Req 2.5)', () => {
  it('picks up a second save that kept the same mtime while the file was recent', () => {
    let text = valid('a')
    let clock = 10_000
    const logs: string[] = []
    const deps: RulesSourceDeps = {
      readFile: () => text, statMtimeMs: () => 9_500, log: (l) => { logs.push(l) }, nowMs: () => clock,
    }
    const first = loadRulesFile('/r.json', deps)
    if (!first.ok) throw new Error('expected valid')
    const source = createRulesSource('/r.json', first.ruleSet, deps)
    text = valid('b') // same one-second mtime tick
    expect(source.current().rules[0]?.id).toBe('b')
    expect(logs).toEqual([`[triage] rules reloaded version ${fingerprintOf(valid('b'))}`])
    clock = 20_000
    expect(source.current().rules[0]?.id).toBe('b') // settled: re-read once, then stable
    text = valid('c')
    expect(source.current().rules[0]?.id).toBe('b') // old mtime, out of the racy window: not re-read
  })
})
