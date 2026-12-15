import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { staticImports } from './helpers/imports'

// Static scope and isolation of the action runner (Req 13.1 to 13.3; D6, D14, D15, D16).
const ROOT = path.join(__dirname, '..')
const exists = (rel: string): boolean => fs.existsSync(path.join(ROOT, rel)) && fs.statSync(path.join(ROOT, rel)).isFile()
function walk(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`
    return fs.statSync(path.join(ROOT, rel)).isDirectory() ? walk(rel) : rel.endsWith('.ts') ? [rel] : []
  })
}
const ACTION_FILES = walk('src/actions')
const read = (f: string): string => fs.readFileSync(path.join(ROOT, f), 'utf8')
const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

type Import = { from: string; typeOnly: boolean }
type Imports = (file: string) => readonly Import[]
type Resolve = (from: string, spec: string) => string | null
function resolveSpec(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null
  const base = path.posix.join(path.posix.dirname(from), spec)
  return [`${base}.ts`, `${base}/index.ts`, base].find(exists) ?? null
}

/** Project files reached at runtime from the roots (type-only imports are erased). */
function runtimeClosure(roots: readonly string[], imports: Imports, resolve: Resolve): Set<string> {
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

export interface ChainRule { readonly entry: string; readonly allowed: readonly RegExp[] }
const ALWAYS: readonly RegExp[] = [/^src\/schema-registry\.ts$/, /^src\/[a-z-]+\/schema\.ts$/]
const CATALOG_ALLOWED: readonly RegExp[] = [
  /^src\/(deployment|secret-files|db-path|archive-key)\.ts$/,
  /^src\/actions\/(types|settings|params-schema|config-parse|config-fields|registry|catalog-view)\.ts$/,
]
const CATALOG_RULE: ChainRule = { entry: 'src/actions/catalog-view.ts', allowed: CATALOG_ALLOWED }
// db.ts brings the schema registry and the DDL-only schema modules (D6); invocation.ts is the pure argument builder.
const OFFER_RULE: ChainRule = {
  entry: 'src/actions/offer-view.ts',
  allowed: [...CATALOG_ALLOWED, /^src\/actions\/(policy|invocation|offer-view|runner-state)\.ts$/, /^src\/db\.ts$/, /^src\/triage\/(decision-store|decision-rows|types)\.ts$/],
}
const SEAMS_RULE: ChainRule = { entry: 'src/actions/seams.ts', allowed: [...OFFER_RULE.allowed, /^src\/actions\/seams\.ts$/] }

/** Files reached from the entry that no rule allows; db.ts is a leaf here (its own closure is checked by its owners). */
export function chainViolations(rule: ChainRule, imports: Imports, resolve: Resolve): string[] {
  const closure = runtimeClosure([rule.entry], (f) => (f === 'src/db.ts' ? [] : imports(f)), resolve)
  return [...closure].filter((f) => ![...rule.allowed, ...ALWAYS].some((re) => re.test(f))).sort()
}

const SHELL = /shell\s*:\s*true|(?<![.\w])exec(Sync)?\s*\(|execFile|spawnSync|fork\s*\(/

/** Per-file rules for every file under src/actions. */
export function treeViolations(files: readonly string[], imports: Imports, resolve: Resolve, source: (f: string) => string): string[] {
  const bad: string[] = []
  for (const f of files) {
    for (const i of imports(f)) {
      const spec = i.from
      const target = resolve(f, spec)
      if (/beeper/i.test(spec)) bad.push(`${f}: beeper ${spec}`)
      if (target === null) {
        if (/^(telegram|whatsapp-web\.js|@slack\/|discord|signal|zca-js)/.test(spec)) bad.push(`${f}: messaging client ${spec}`)
        // executor.ts spawns the user's command; proc.ts only /bin/ps and the node watchdog.
        if (/^(node:)?child_process$/.test(spec) && f !== 'src/actions/executor.ts' && f !== 'src/actions/proc.ts') bad.push(`${f}: child_process`)
        continue
      }
      if (/^src\/platforms\//.test(target)) bad.push(`${f}: platform ${target}`)
      if (target === 'src/daemon-wiring.ts') bad.push(`${f}: daemon-wiring${i.typeOnly ? ' (type)' : ''}`)
      if (target === 'src/daemon-services.ts' && (f !== 'src/actions/service.ts' || !i.typeOnly)) bad.push(`${f}: daemon-services${i.typeOnly ? ' (type)' : ''}`)
      if (/^src\/watch/.test(target)) bad.push(`${f}: ${target}`)
    }
    const text = stripComments(source(f))
    if (SHELL.test(text)) bad.push(`${f}: shell or exec form`)
    if (/\bensure\w*Schema\b/.test(text)) bad.push(`${f}: lazy schema function`)
  }
  return bad
}

describe('seam chains (D14, Req 13.1)', () => {
  it('the catalog view, offer view and seam composition reach only their allowed modules', () => {
    for (const rule of [CATALOG_RULE, OFFER_RULE, SEAMS_RULE]) expect(chainViolations(rule, staticImports, resolveSpec), rule.entry).toEqual([])
    expect(runtimeClosure([CATALOG_RULE.entry], staticImports, resolveSpec).has('src/db.ts')).toBe(false)
  })

  it('seams.ts imports only the two views and the registry at runtime', () => {
    const targets = staticImports('src/actions/seams.ts').filter((i) => !i.typeOnly).map((i) => resolveSpec('src/actions/seams.ts', i.from)).sort()
    expect(targets).toEqual(['src/actions/catalog-view.ts', 'src/actions/offer-view.ts', 'src/actions/registry.ts'])
  })

  it('composition code never reads process.env (D15)', () => {
    const composition = ['seams', 'catalog-view', 'offer-view', 'registry', 'settings', 'config-parse', 'config-fields', 'params-schema', 'policy', 'invocation', 'runtime', 'service']
    const readers = composition.map((n) => `src/actions/${n}.ts`).filter((f) => /process\.env\b/.test(stripComments(read(f))))
    expect(readers).toEqual([])
  })

  it('fails on a synthetic chain that reaches the executor', () => {
    const graph: Record<string, Import[]> = {
      'src/actions/catalog-view.ts': [{ from: './registry', typeOnly: false }, { from: './run-store', typeOnly: true }],
      'src/actions/registry.ts': [{ from: './executor', typeOnly: false }],
    }
    const resolve: Resolve = (from, spec) => `${path.posix.join(path.posix.dirname(from), spec)}.ts`
    expect(chainViolations(CATALOG_RULE, (f) => graph[f] ?? [], resolve)).toEqual(['src/actions/executor.ts'])
  })
})

describe('who imports the action runner (D14, D16, Req 13.2)', () => {
  const OUTSIDE = walk('src').filter((f) => !f.startsWith('src/actions/'))
  const importers = (target: string): string[] => OUTSIDE.filter((f) => staticImports(f).some((i) => resolveSpec(f, i.from) === target)).sort()

  it('only daemon-wiring imports the seams and only daemon-services imports the service entry', () => {
    expect(importers('src/actions/seams.ts')).toEqual(['src/daemon-wiring.ts'])
    expect(importers('src/actions/service.ts')).toEqual(['src/daemon-services.ts'])
    expect(importers('src/actions/schema.ts')).toEqual(['src/schema-registry.ts'])
  })

  it('no triage or notifier file imports the action runner or a daemon module at runtime', () => {
    const files = [...walk('src/triage'), ...walk('src/notify')]
    const bad = files.flatMap((f) => staticImports(f).map((i) => ({ i, target: resolveSpec(f, i.from) }))
      .filter(({ i, target }) => target !== null && (target.startsWith('src/actions/') || (!i.typeOnly && /^src\/daemon-(wiring|services)\.ts$/.test(target))))
      .map(({ target }) => `${f}: ${target}`))
    expect(bad).toEqual([])
  })
})

describe('action runner tree rules (Req 13.3; D6, D16)', () => {
  it('passes on the real tree', () => {
    expect(treeViolations(ACTION_FILES, staticImports, resolveSpec, read)).toEqual([])
    expect(staticImports('src/actions/schema.ts').every((i) => i.typeOnly)).toBe(true)
    const childProcess = staticImports('src/actions/executor.ts').filter((i) => /child_process/.test(i.from))
    expect(childProcess).toHaveLength(1)
    expect(read('src/actions/executor.ts')).toMatch(/import \{ spawn as nodeSpawn \} from 'node:child_process'/)
    expect(read('src/actions/executor.ts')).toMatch(/shell:\s*false/)
    const procSpawn = staticImports('src/actions/proc.ts').filter((i) => /child_process/.test(i.from))
    expect(procSpawn).toHaveLength(1)
    expect(read('src/actions/proc.ts')).toMatch(/import \{ spawn \} from 'node:child_process'/)
    expect(read('src/actions/proc.ts').match(/spawn\(/g)).toHaveLength(2)
    expect(read('src/actions/proc.ts').match(/shell: false/g)).toHaveLength(2)
  })

  it('fails on injected violations: shell option, exec, platform and beeper imports, daemon modules, lazy schema', () => {
    const graph: Record<string, Import[]> = {
      'src/actions/worker.ts': [{ from: '../daemon-services', typeOnly: true }, { from: '../daemon-wiring', typeOnly: false }],
      'src/actions/service.ts': [{ from: '../daemon-services', typeOnly: false }],
      'src/actions/reporter.ts': [{ from: '../platforms/telegram/client', typeOnly: false }, { from: '@beeper/desktop-api', typeOnly: false }, { from: 'node:child_process', typeOnly: false }],
    }
    const src: Record<string, string> = {
      'src/actions/worker.ts': "spawn(file, args, { shell: true })",
      'src/actions/service.ts': "import { execSync } from 'node:child_process'\nexecSync('ls')",
      'src/actions/reporter.ts': 'export function ensureActionsSchema() {}',
    }
    const resolve: Resolve = (from, spec) => (spec.startsWith('.') ? `${path.posix.join(path.posix.dirname(from), spec)}.ts` : null)
    expect(treeViolations(Object.keys(graph), (f) => graph[f] ?? [], resolve, (f) => src[f] ?? '')).toEqual([
      'src/actions/worker.ts: daemon-services (type)',
      'src/actions/worker.ts: daemon-wiring',
      'src/actions/worker.ts: shell or exec form',
      'src/actions/service.ts: daemon-services',
      'src/actions/service.ts: shell or exec form',
      'src/actions/reporter.ts: platform src/platforms/telegram/client.ts',
      'src/actions/reporter.ts: beeper @beeper/desktop-api',
      'src/actions/reporter.ts: child_process',
      'src/actions/reporter.ts: lazy schema function',
    ])
  })

  it('every action-runner transaction is IMMEDIATE (the CLI writes from another process)', () => {
    const files = ACTION_FILES.filter((f) => read(f).includes('.transaction('))
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) expect(read(f).split('.transaction(').length - 1, f).toBe(read(f).split('.immediate()').length - 1)
  })

  it('the ingress chain is checked only once the laptop milestone files exist', () => {
    const files = ['src/actions/ingress-module.ts', 'src/actions/laptop-routes.ts'].filter(exists)
    if (files.length === 0) return
    const closure = runtimeClosure(files, staticImports, resolveSpec)
    const allowed = [/^src\/actions\/(types|settings|run-store|ingress-module|laptop-routes)\.ts$/, /^src\/(deployment|db-path|archive-key)\.ts$/, /^src\/ingress\/types\.ts$/]
    expect([...closure].filter((f) => !allowed.some((re) => re.test(f)))).toEqual([])
    expect([...closure].filter((f) => /process\.env\b/.test(stripComments(read(f))) && f.startsWith('src/actions/'))).toEqual([])
  })
})
