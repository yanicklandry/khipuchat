import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { staticImports } from './helpers/imports'

// Import isolation of the triage feature (Req 10.9, 13.2 to 13.4, decision D14).
const ROOT = path.join(__dirname, '..')
const exists = (rel: string): boolean => fs.existsSync(path.join(ROOT, rel)) && fs.statSync(path.join(ROOT, rel)).isFile()
const TRIAGE_FILES = fs.readdirSync(path.join(ROOT, 'src/triage')).filter((f) => f.endsWith('.ts')).map((f) => `src/triage/${f}`)

type Imports = (file: string) => ReadonlyArray<{ from: string; typeOnly: boolean }>

function resolveSpec(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null
  const base = path.posix.join(path.posix.dirname(from), spec)
  return [`${base}.ts`, `${base}/index.ts`, base].find(exists) ?? null
}

/** Files reached through runtime (non type-only) imports, starting from the roots. */
function runtimeClosure(roots: readonly string[], imports: Imports, resolve = resolveSpec): Set<string> {
  const seen = new Set<string>()
  const stack = [...roots]
  while (stack.length > 0) {
    const file = stack.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    for (const i of imports(file)) {
      if (i.typeOnly) continue
      const target = resolve(file, i.from)
      if (target !== null) stack.push(target)
    }
  }
  return seen
}

const FORBIDDEN = [
  /^src\/tool-registry/, /^src\/mcp/, /^src\/query-handlers/, /^src\/web\//, /^src\/ask/, /^src\/cli\.ts$/,
  /^src\/daemon-services\.ts$/, /^src\/daemon-wiring\.ts$/, /^src\/watch/, /^src\/actions\//,
  /^src\/llm-/, /^src\/presence\//, /^src\/triage\/(judge|pipeline|consumer|runtime|context|prompt|service|cli)/,
]
const ALLOWED = [/^src\/db\.ts$/, /^src\/schema-registry\.ts$/, /(^|\/|-)schema\.ts$/]

function violations(files: Iterable<string>): string[] {
  return [...files].filter((f) => FORBIDDEN.some((re) => re.test(f)) && !ALLOWED.some((re) => re.test(f))).sort()
}

describe('hand-off feed and feedback isolation (Req 10.9, 13.2)', () => {
  it('outbox.ts and feedback.ts reach no query surface, daemon, model, presence or action-runner module', () => {
    const closure = runtimeClosure(['src/triage/outbox.ts', 'src/triage/feedback.ts'], staticImports)
    expect(closure.has('src/db.ts')).toBe(true)
    expect(violations(closure)).toEqual([])
  })

  it('the check fails when a forbidden import is added to a fixture graph', () => {
    const graph: Record<string, Array<{ from: string; typeOnly: boolean }>> = {
      'src/triage/outbox.ts': [{ from: '../db', typeOnly: false }, { from: './helper', typeOnly: false }, { from: '../tool-registry', typeOnly: true }],
      'src/triage/helper.ts': [{ from: '../presence/snapshot', typeOnly: false }],
      'src/db.ts': [{ from: './presence/schema', typeOnly: false }],
    }
    const resolve = (from: string, spec: string): string => `${path.posix.join(path.posix.dirname(from), spec)}.ts`
    const closure = runtimeClosure(['src/triage/outbox.ts'], (f) => graph[f] ?? [], resolve)
    expect(violations(closure)).toEqual(['src/presence/snapshot.ts'])
  })

  it('the triage schema module imports only types', () => {
    expect(staticImports('src/triage/schema.ts').every((i) => i.typeOnly)).toBe(true)
  })
})

describe('triage tree dependency rules (Req 13.3, 13.4, D14)', () => {
  const resolved = (file: string): Array<{ target: string | null; from: string; typeOnly: boolean }> =>
    staticImports(file).map((i) => ({ ...i, target: resolveSpec(file, i.from) }))

  it('no triage file imports watch.ts, the daemon wiring or action-runner modules', () => {
    const bad = TRIAGE_FILES.flatMap((f) => resolved(f)
      .filter((i) => i.target !== null && (/^src\/watch\.ts$|^src\/daemon-wiring\.ts$|^src\/actions\//.test(i.target)))
      .map((i) => `${f} => ${i.from}`))
    expect(bad).toEqual([])
  })

  it('only service.ts references the daemon services list, type-only', () => {
    const refs = TRIAGE_FILES.flatMap((f) => resolved(f).filter((i) => i.target === 'src/daemon-services.ts').map((i) => ({ f, typeOnly: i.typeOnly })))
    expect(refs).toEqual([{ f: 'src/triage/service.ts', typeOnly: true }])
  })

  it('the entry script imports only the daemon wiring and the triage CLI', () => {
    const targets = resolved('src/cli-entries/triage-cli.ts').map((i) => i.target).sort()
    expect(targets).toEqual(['src/daemon-wiring.ts', 'src/triage/cli.ts'])
  })

  it('no Beeper import and no package outside the existing manifest', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> }
    const deps = new Set(Object.keys(pkg.dependencies ?? {}))
    const external = TRIAGE_FILES.flatMap((f) => staticImports(f).map((i) => i.from)).filter((s) => !s.startsWith('.'))
    expect(external.filter((s) => /beeper/i.test(s))).toEqual([])
    expect(external.filter((s) => !s.startsWith('node:') && !deps.has(s))).toEqual([])
  })

  it('uses no network primitive outside the model client', () => {
    const NETWORK = /\bfetch\s*\(|new\s+WebSocket\b|['"](node:)?(http|https|net|tls|dgram)['"]|\bundici\b/
    const bad = TRIAGE_FILES.filter((f) => NETWORK.test(fs.readFileSync(path.join(ROOT, f), 'utf8')))
    expect(bad).toEqual([])
  })
})
