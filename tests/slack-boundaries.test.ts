/** Static boundary checks for the Slack modules and the account health store (task 8.3). */
import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'

const SRC = path.join(__dirname, '..', 'src')

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name)
    return e.isDirectory() ? walk(full) : e.name.endsWith('.ts') ? [full] : []
  })
}

const SLACK_FILES = [
  ...walk(path.join(SRC, 'platforms', 'slack')),
  path.join(SRC, 'account-health.ts'),
  path.join(SRC, 'account-health-schema.ts'),
]

/** Every module specifier of static imports, re-exports and dynamic imports. */
function specifiers(source: string): Array<{ spec: string; typeOnly: boolean }> {
  const out: Array<{ spec: string; typeOnly: boolean }> = []
  for (const m of source.matchAll(/^\s*(import|export)\s+(type\s+)?[^'";]*?from\s+['"]([^'"]+)['"]/gms)) out.push({ spec: m[3], typeOnly: m[2] !== undefined })
  for (const m of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) out.push({ spec: m[1], typeOnly: false })
  for (const m of source.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push({ spec: m[1], typeOnly: false })
  return out
}

const read = (file: string): string => fs.readFileSync(file, 'utf8')
const rel = (file: string): string => path.relative(SRC, file)

describe('Slack module boundaries', () => {
  it('covers the Slack modules', () => {
    expect(SLACK_FILES.length).toBeGreaterThan(20)
  })

  it('imports no Beeper, event store, event bus or notifier module', () => {
    const forbidden = /beeper|event-store|event-bus|event-signal|notifier/i
    const hits = SLACK_FILES.flatMap((f) => specifiers(read(f)).filter((s) => forbidden.test(s.spec)).map((s) => `${rel(f)}: ${s.spec}`))
    expect(hits).toEqual([])
  })

  it('keeps the two schema modules DDL-only: type imports alone', () => {
    for (const f of [path.join(SRC, 'platforms', 'slack', 'schema.ts'), path.join(SRC, 'account-health-schema.ts')]) {
      const specs = specifiers(read(f))
      expect(specs.length).toBeGreaterThan(0)
      expect(specs.filter((s) => !s.typeOnly).map((s) => `${rel(f)}: ${s.spec}`)).toEqual([])
    }
  })

  it('never writes the platform sync time (decision D1)', () => {
    const hits = SLACK_FILES.filter((f) => /setPlatformLastSyncedAt|INSERT\s+(OR\s+REPLACE\s+)?INTO\s+sync_state/i.test(read(f))).map(rel)
    expect(hits).toEqual([])
  })
})
