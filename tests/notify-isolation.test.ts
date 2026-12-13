import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { staticImports } from './helpers/imports'

// Import isolation of the notifier (Req 3.4, 3.5, 7.4, 11.7; D12, D14, D16, D17).
const ROOT = path.join(__dirname, '..')
const exists = (rel: string): boolean => fs.existsSync(path.join(ROOT, rel)) && fs.statSync(path.join(ROOT, rel)).isFile()
function walk(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`
    return fs.statSync(path.join(ROOT, rel)).isDirectory() ? walk(rel) : rel.endsWith('.ts') ? [rel] : []
  })
}
const NOTIFY_FILES = walk('src/notify')

type Import = { from: string; typeOnly: boolean }
type Imports = (file: string) => readonly Import[]
type Resolve = (from: string, spec: string) => string | null

function resolveSpec(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null
  const base = path.posix.join(path.posix.dirname(from), spec)
  return [`${base}.ts`, `${base}/index.ts`, base].find(exists) ?? null
}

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

/** Rules for the light entry points (ingress module, request API, approval feed). */
export interface IsolationRules {
  readonly entries: readonly string[]
  readonly forbidden: readonly RegExp[]
  readonly allowed: readonly RegExp[]
}
const LIGHT_RULES: IsolationRules = {
  entries: ['src/notify/ingress-module.ts', 'src/notify/requests.ts', 'src/notify/approvals.ts'],
  forbidden: [
    /^src\/notify\/channels\//, /^src\/notify\/(runtime|dispatcher|deliver|followups|telegram-poller|intake-verdicts|intake-health|service|cli[-.])/,
    /^src\/presence\//, /^src\/llm-/, /^src\/triage\/(judge|pipeline|consumer|runtime|context|prompt|service|cli)/,
    /^src\/daemon-services\.ts$/, /^src\/daemon-wiring\.ts$/, /^src\/watch/, /^src\/actions\//, /^src\/mcp/, /^src\/web\//,
  ],
  allowed: [/^src\/db\.ts$/, /^src\/schema-registry\.ts$/, /(^|\/|-)schema\.ts$/],
}

export function isolationViolations(rules: IsolationRules, imports: Imports, resolve: Resolve): string[] {
  const closure = runtimeClosure(rules.entries, imports, resolve)
  return [...closure].filter((f) => rules.forbidden.some((re) => re.test(f)) && !rules.allowed.some((re) => re.test(f))).sort()
}

/** Per-file rules for every file under src/notify (D14, D16, D17). */
export function treeViolations(files: readonly string[], imports: Imports, resolve: Resolve): string[] {
  const bad: string[] = []
  for (const f of files) {
    for (const i of imports(f)) {
      const target = resolve(f, i.from)
      const spec = i.from
      if (/beeper/i.test(spec)) bad.push(`${f}: beeper ${spec}`)
      if (target === null) {
        if (/^(telegram|whatsapp-web\.js|@slack\/|discord|signal|zca-js)/.test(spec)) bad.push(`${f}: sync client ${spec}`)
        continue
      }
      if (/^src\/platforms\//.test(target) && !/^src\/platforms\/(types|slack\/state-store)\.ts$/.test(target)) bad.push(`${f}: platform ${target}`)
      if (/^src\/watch\.ts$/.test(target) || /^src\/actions\//.test(target) || /action-runner/.test(target)) bad.push(`${f}: ${target}`)
      if (target === 'src/daemon-wiring.ts' && !i.typeOnly) bad.push(`${f}: runtime daemon-wiring`)
      if (target === 'src/daemon-services.ts' && (f !== 'src/notify/service.ts' || !i.typeOnly)) bad.push(`${f}: daemon-services${i.typeOnly ? ' (type)' : ''}`)
    }
  }
  return bad
}

const stripComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

describe('notifier light entry points (Req 11.7, 3.5)', () => {
  it('the ingress module, request API and approval feed reach no channel, runtime, presence or LLM module', () => {
    const closure = runtimeClosure(LIGHT_RULES.entries, staticImports, resolveSpec)
    expect(closure.has('src/notify/store.ts')).toBe(true)
    expect(isolationViolations(LIGHT_RULES, staticImports, resolveSpec)).toEqual([])
  })

  it('no file reached from the ingress module reads process.env', () => {
    const closure = runtimeClosure(['src/notify/ingress-module.ts'], staticImports, resolveSpec)
    const readers = [...closure].filter((f) => f.startsWith('src/notify/') && /process\.env\b/.test(stripComments(fs.readFileSync(path.join(ROOT, f), 'utf8'))))
    expect(readers).toEqual([])
  })

  it('fails on a synthetic forbidden import', () => {
    const graph: Record<string, Import[]> = {
      'src/notify/requests.ts': [{ from: './store', typeOnly: false }, { from: './channels/ntfy', typeOnly: true }],
      'src/notify/store.ts': [{ from: './dispatcher', typeOnly: false }],
      'src/notify/ingress-module.ts': [], 'src/notify/approvals.ts': [{ from: './schema', typeOnly: false }],
    }
    const resolve: Resolve = (from, spec) => `${path.posix.join(path.posix.dirname(from), spec)}.ts`
    expect(isolationViolations(LIGHT_RULES, (f) => graph[f] ?? [], resolve)).toEqual(['src/notify/dispatcher.ts'])
  })
})

describe('notifier tree rules (D14, D16, D17)', () => {
  it('passes on the real tree', () => {
    expect(treeViolations(NOTIFY_FILES, staticImports, resolveSpec)).toEqual([])
    const serviceRefs = NOTIFY_FILES.flatMap((f) => staticImports(f).filter((i) => resolveSpec(f, i.from) === 'src/daemon-services.ts').map((i) => ({ f, typeOnly: i.typeOnly })))
    expect(serviceRefs).toEqual([{ f: 'src/notify/service.ts', typeOnly: true }])
  })

  it('fails on synthetic violations: a type import elsewhere, a value import in service.ts, wiring, sync clients', () => {
    const graph: Record<string, Import[]> = {
      'src/notify/runtime.ts': [{ from: '../daemon-services', typeOnly: true }, { from: '../daemon-wiring', typeOnly: false }],
      'src/notify/service.ts': [{ from: '../daemon-services', typeOnly: false }],
      'src/notify/deliver.ts': [{ from: 'telegram', typeOnly: false }, { from: '../platforms/telegram/client', typeOnly: false }, { from: '@beeper/desktop-api', typeOnly: false }],
      'src/notify/content.ts': [{ from: '../watch', typeOnly: false }, { from: '../daemon-wiring', typeOnly: true }],
    }
    const resolve: Resolve = (from, spec) => (spec.startsWith('.') ? `${path.posix.join(path.posix.dirname(from), spec)}.ts` : null)
    expect(treeViolations(Object.keys(graph), (f) => graph[f] ?? [], resolve)).toEqual([
      'src/notify/runtime.ts: daemon-services (type)',
      'src/notify/runtime.ts: runtime daemon-wiring',
      'src/notify/service.ts: daemon-services',
      'src/notify/deliver.ts: sync client telegram',
      'src/notify/deliver.ts: platform src/platforms/telegram/client.ts',
      'src/notify/deliver.ts: beeper @beeper/desktop-api',
      'src/notify/content.ts: src/watch.ts',
    ])
  })

  it('the entry script imports only the daemon wiring and the notify CLI', () => {
    const targets = staticImports('src/cli-entries/notify-cli.ts').map((i) => resolveSpec('src/cli-entries/notify-cli.ts', i.from)).sort()
    expect(targets).toEqual(['src/daemon-wiring.ts', 'src/notify/cli.ts'])
  })

  it('every notifier transaction is IMMEDIATE (the ingress writes from another process)', () => {
    const files = NOTIFY_FILES.filter((f) => fs.readFileSync(path.join(ROOT, f), 'utf8').includes('.transaction('))
    expect(files.length).toBeGreaterThan(0)
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8')
      expect(src.split('.transaction(').length - 1, f).toBe(src.split('.immediate()').length - 1)
    }
  })

  it('the schema module imports only types, and only channels/http.ts calls fetch', () => {
    expect(staticImports('src/notify/schema.ts').every((i) => i.typeOnly)).toBe(true)
    const NETWORK = /\bfetch\s*\(|globalThis\.fetch|new\s+WebSocket\b|(from|require\()\s*['"](node:)?(http|https|net|tls|dgram)['"]|\bundici\b/
    expect(NOTIFY_FILES.filter((f) => NETWORK.test(stripComments(fs.readFileSync(path.join(ROOT, f), 'utf8'))))).toEqual(['src/notify/channels/http.ts'])
  })
})
