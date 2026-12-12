import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import ts from 'typescript'

// The internet-facing ingress must not be able to reach a query surface
// (9.8, 10.1 to 10.4). This follows the runtime import closure of every ingress
// source file, which includes the module registration list.

const REPO = path.join(__dirname, '..')

const FORBIDDEN_FILES = [
  'src/mcp.ts',
  'src/tool-registry.ts',
  'src/query-handlers.ts',
  'src/ask.ts',
  'src/cli.ts',
]
const FORBIDDEN_DIRS = ['src/remote-mcp/', 'src/web/']

/** The ingress entrypoint, and the shared config and data helpers (design: IngressContracts). */
const MAY_READ_PROCESS_ENV = new Set([
  'src/ingress/server.ts',
  'src/archive-key.ts',
  'src/db-path.ts',
  'src/deployment.ts',
  'src/secret-files.ts',
  'src/db.ts',
])

const SCHEMA_REGISTRY = 'src/schema-registry.ts'
/** `src/<area>/schema.ts` or `src/<name>-schema.ts` (D6). */
const SCHEMA_MODULE = /^src\/(?:(?:[^/]+\/)*schema|[^/]+-schema)\.ts$/

interface Scan {
  /** Every file in the closure, relative to the scanned root, sorted. */
  readonly closure: readonly string[]
  readonly violations: readonly string[]
}

interface Dependency {
  /** The imported module name, or the source text of a computed one. */
  readonly specifier: string
  readonly literal: boolean
}

function parse(file: string): ts.SourceFile {
  return ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
}

function visit(node: ts.Node, each: (node: ts.Node) => void): void {
  each(node)
  ts.forEachChild(node, (child) => visit(child, each))
}

/** `import type`, `export type`, or a list whose every name is marked `type`. */
function isErased(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  const allTypes = (names: ts.NodeArray<ts.ImportSpecifier | ts.ExportSpecifier>): boolean =>
    names.length > 0 && names.every((name) => name.isTypeOnly)

  if (ts.isExportDeclaration(node)) {
    const clause = node.exportClause
    return node.isTypeOnly || (!!clause && ts.isNamedExports(clause) && allTypes(clause.elements))
  }
  const clause = node.importClause
  if (!clause) return false
  const bindings = clause.namedBindings
  return clause.isTypeOnly || (!clause.name && !!bindings && ts.isNamedImports(bindings) && allTypes(bindings.elements))
}

/** Every module the file loads at run time. */
function runtimeDependencies(source: ts.SourceFile): Dependency[] {
  const found: Dependency[] = []
  const add = (node: ts.Node): void => {
    found.push(
      ts.isStringLiteralLike(node)
        ? { specifier: node.text, literal: true }
        : { specifier: node.getText(source), literal: false },
    )
  }

  visit(source, (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !isErased(node)) add(node.moduleSpecifier)
    } else if (ts.isImportEqualsDeclaration(node)) {
      const reference = node.moduleReference
      if (!node.isTypeOnly && ts.isExternalModuleReference(reference)) add(reference.expression)
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression
      const loads =
        callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require')
      if (loads && node.arguments[0]) add(node.arguments[0])
    }
  })
  return found
}

function unwrap(node: ts.Expression): ts.Expression {
  return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)
    ? unwrap(node.expression)
    : node
}

function readsProcessEnv(source: ts.SourceFile): boolean {
  const processNames = new Set(['process'])
  let reads = false

  const isProcess = (expression: ts.Expression): boolean => {
    const node = unwrap(expression)
    if (ts.isIdentifier(node)) return processNames.has(node.text)
    return (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'process' &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'globalThis'
    )
  }

  // Imports of the process module first: they add names for the global.
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || isErased(statement)) continue
    const from = statement.moduleSpecifier
    if (!ts.isStringLiteralLike(from) || !['process', 'node:process'].includes(from.text)) continue
    const clause = statement.importClause
    if (clause?.name) processNames.add(clause.name.text)
    const bindings = clause?.namedBindings
    if (bindings && ts.isNamespaceImport(bindings)) processNames.add(bindings.name.text)
    if (bindings && ts.isNamedImports(bindings)) {
      reads ||= bindings.elements.some((name) => (name.propertyName ?? name.name).text === 'env')
    }
  }

  visit(source, (node) => {
    if (ts.isPropertyAccessExpression(node)) {
      reads ||= node.name.text === 'env' && isProcess(node.expression)
    } else if (ts.isElementAccessExpression(node)) {
      const key = node.argumentExpression
      reads ||= ts.isStringLiteralLike(key) && key.text === 'env' && isProcess(node.expression)
    } else if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name)) {
      const takesEnv = node.name.elements.some((element) => (element.propertyName ?? element.name).getText(source) === 'env')
      reads ||= takesEnv && isProcess(node.initializer)
    }
  })
  return reads
}

/** The file a relative specifier loads, or null when there is none. */
function resolveRelative(importer: string, specifier: string): string | null {
  const target = path.resolve(path.dirname(importer), specifier)
  const candidates = [
    target,
    `${target}.ts`,
    `${target}.tsx`,
    target.replace(/\.js$/, '.ts'),
    path.join(target, 'index.ts'),
  ]
  return candidates.find((file) => fs.existsSync(file) && fs.statSync(file).isFile()) ?? null
}

function scanIngress(root: string): Scan {
  const relative = (file: string): string => path.relative(root, file).split(path.sep).join('/')
  const ingress = path.join(root, 'src', 'ingress')
  const entries = fs
    .readdirSync(ingress, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts'))
    .sort()
    .map((file) => path.join(ingress, file))

  // Breadth first, so each reported chain is a shortest one.
  const chains = new Map<string, string[]>(entries.map((file) => [file, [relative(file)]]))
  const queue = [...entries]
  const violations: string[] = []

  for (let next = 0; next < queue.length; next++) {
    const file = queue[next]
    const name = relative(file)
    const chain = chains.get(file)!

    if (FORBIDDEN_FILES.includes(name) || FORBIDDEN_DIRS.some((dir) => name.startsWith(dir))) {
      violations.push(`forbidden module: ${chain.join(' => ')}`)
      continue
    }
    if (!/\.tsx?$/.test(name)) continue

    const source = parse(file)
    if (!MAY_READ_PROCESS_ENV.has(name) && readsProcessEnv(source)) violations.push(`reads process.env: ${name}`)

    for (const { specifier, literal } of runtimeDependencies(source)) {
      const isRelative = literal && specifier.startsWith('.')
      const target = isRelative ? resolveRelative(file, specifier) : null
      const shown = literal ? `'${specifier}'` : specifier

      if (SCHEMA_MODULE.test(name)) {
        violations.push(`schema module imports more than types: ${shown} in ${name}`)
      }
      if (name === SCHEMA_REGISTRY && !(target && SCHEMA_MODULE.test(relative(target)))) {
        violations.push(`schema registry imports more than schema modules: ${shown} in ${name}`)
      }
      if (!isRelative) continue
      if (!target) {
        violations.push(`unresolved import: ${shown} in ${name}`)
      } else if (!chains.has(target)) {
        chains.set(target, [...chain, relative(target)])
        queue.push(target)
      }
    }
  }

  return { closure: queue.map(relative).sort(), violations }
}

// ── Fixture trees ─────────────────────────────────────────────────────────────

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-isolation-'))
  tempRoots.push(root)
  return root
}

function writeTree(files: Record<string, string>): string {
  const root = tempRoot()
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
    fs.writeFileSync(path.join(root, file), text)
  }
  return root
}

/** A registered module at `src/feature/route.ts`, plus whatever it depends on. */
function scanModule(route: string, others: Record<string, string> = {}): Scan {
  return scanIngress(
    writeTree({
      'src/ingress/modules.ts': "import { route } from '../feature/route'\nexport const MODULES = [route]\n",
      'src/feature/route.ts': route,
      ...others,
    }),
  )
}

const EMPTY = 'export const x = 1\n'

// ── The current tree ──────────────────────────────────────────────────────────

describe('ingress isolation: the current tree', () => {
  const scan = scanIngress(REPO)

  it('has no violation', () => {
    expect(scan.violations).toEqual([])
  })

  it('follows the real import chains, so it cannot pass vacuously', () => {
    expect(scan.closure).toEqual(
      expect.arrayContaining([
        'src/ingress/app.ts',
        'src/ingress/auth.ts',
        'src/ingress/capability.ts',
        'src/ingress/config.ts',
        'src/ingress/modules.ts',
        'src/ingress/server.ts',
        'src/ingress/types.ts',
        'src/archive-key.ts',
        'src/db.ts',
        'src/db-path.ts',
        'src/deployment.ts',
        'src/secret-files.ts',
        // Reached only through src/db.ts.
        'src/db-migrations.ts',
        'src/vec-db.ts',
        // The presence module (presence-context) and everything it loads.
        'src/presence/ingress-module.ts',
        'src/presence/routes.ts',
        'src/presence/config.ts',
        'src/presence/payloads.ts',
        'src/presence/store.ts',
        'src/presence/schema.ts',
      ]),
    )
    // The query side of presence reads the global env and the archive helpers; it stays out.
    expect(scan.closure).not.toContain('src/presence/query.ts')
    expect(scan.closure).not.toContain('src/presence/snapshot.ts')
    expect(scan.closure).not.toContain('src/mcp.ts')
    expect(scan.closure.filter((file) => file.startsWith('src/remote-mcp/'))).toEqual([])
  })

  it('forbids modules that really exist, so a rename cannot hollow out a rule', () => {
    for (const entry of [...FORBIDDEN_FILES, ...FORBIDDEN_DIRS]) {
      expect(fs.existsSync(path.join(REPO, entry)), entry).toBe(true)
    }
  })

  it('fails on a copy of the tree with a forbidden import two hops from an ingress file', () => {
    const root = tempRoot()
    fs.cpSync(path.join(REPO, 'src'), path.join(root, 'src'), { recursive: true })
    // ingress/server.ts => db.ts => db-migrations.ts => query-handlers.ts
    fs.appendFileSync(path.join(root, 'src', 'db-migrations.ts'), "\nimport './query-handlers'\n")

    expect(scanIngress(root).violations).toContain(
      'forbidden module: src/ingress/server.ts => src/db.ts => src/db-migrations.ts => src/query-handlers.ts',
    )
  })
})

// ── The closure rules ─────────────────────────────────────────────────────────

describe('ingress isolation: forbidden modules', () => {
  it.each([...FORBIDDEN_FILES, 'src/remote-mcp/app.ts', 'src/web/routes.ts'])(
    'fails on %s two hops from the registration list',
    (forbidden) => {
      const specifier = `../${forbidden.slice('src/'.length, -'.ts'.length)}`
      const scan = scanModule("import './store'\nexport const route = 1\n", {
        'src/feature/store.ts': `import '${specifier}'\n`,
        [forbidden]: EMPTY,
      })

      expect(scan.violations).toEqual([
        `forbidden module: src/ingress/modules.ts => src/feature/route.ts => src/feature/store.ts => ${forbidden}`,
      ])
    },
  )

  it.each([
    ['a default import', "import q from '../query-handlers'\nexport const route = q\n"],
    ['a mixed type and value import', "import { type A, b } from '../query-handlers'\nexport const route = b\n"],
    ['a named re-export', "export { x as route } from '../query-handlers'\n"],
    ['a star re-export', "export * from '../query-handlers'\n"],
    ['a dynamic import', "export const route = () => import('../query-handlers')\n"],
    ['a template literal dynamic import', 'export const route = () => import(`../query-handlers`)\n'],
    ['a require call', "export const route = () => require('../query-handlers')\n"],
    ['an import-equals require', "import q = require('../query-handlers')\nexport const route = q\n"],
    ['a .js specifier', "import '../query-handlers.js'\nexport const route = 1\n"],
  ])('follows %s', (_name, route) => {
    const scan = scanModule(route, { 'src/query-handlers.ts': EMPTY })

    expect(scan.violations).toEqual([
      'forbidden module: src/ingress/modules.ts => src/feature/route.ts => src/query-handlers.ts',
    ])
  })

  it('follows a directory import to its index file', () => {
    const scan = scanModule("import '../web'\nexport const route = 1\n", { 'src/web/index.ts': EMPTY })

    expect(scan.violations).toEqual([
      'forbidden module: src/ingress/modules.ts => src/feature/route.ts => src/web/index.ts',
    ])
  })

  it('starts from every ingress source file, not only the registration list', () => {
    const scan = scanIngress(
      writeTree({
        'src/ingress/modules.ts': EMPTY,
        'src/ingress/nested/extra.ts': "import '../../ask'\n",
        'src/ask.ts': EMPTY,
      }),
    )

    expect(scan.violations).toEqual(['forbidden module: src/ingress/nested/extra.ts => src/ask.ts'])
  })

  it('skips type-only imports and re-exports, which are erased', () => {
    const scan = scanModule(
      [
        "import type { A } from '../query-handlers'",
        "import { type B } from '../mcp'",
        "export type { C } from '../cli'",
        "export { type D } from '../ask'",
        "export type E = import('../tool-registry').E",
        'export const route = 1',
      ].join('\n'),
      Object.fromEntries(FORBIDDEN_FILES.map((file) => [file, EMPTY])),
    )

    expect(scan.violations).toEqual([])
    expect(scan.closure).toEqual(['src/feature/route.ts', 'src/ingress/modules.ts'])
  })

  it('ignores imports that appear only in comments and strings', () => {
    const scan = scanModule("// import '../mcp'\nexport const route = \"import '../mcp'\"\n", {
      'src/mcp.ts': EMPTY,
    })

    expect(scan.violations).toEqual([])
  })

  it('terminates on an import cycle', () => {
    const scan = scanModule("import './store'\nexport const route = 1\n", {
      'src/feature/store.ts': "import './route'\n",
    })

    expect(scan.violations).toEqual([])
    expect(scan.closure).toContain('src/feature/store.ts')
  })

  it('fails on a relative import it cannot resolve, rather than skipping it', () => {
    const scan = scanModule("import './missing'\nexport const route = 1\n")

    expect(scan.violations).toEqual(["unresolved import: './missing' in src/feature/route.ts"])
  })
})

// ── Schema modules and the schema registry (10.4) ─────────────────────────────

const DDL_ONLY = [
  "import type Database from 'better-sqlite3-multiple-ciphers'",
  "import { type Row } from '../feature/types'",
  'export function applyFeatureSchema(db: Database.Database): void {}',
].join('\n')

const registryOf = (...specifiers: string[]): string =>
  [
    "import type Database from 'better-sqlite3-multiple-ciphers'",
    ...specifiers.map((specifier) => `import '${specifier}'`),
    'export const SCHEMA_MODULES = []',
  ].join('\n')

const USES_REGISTRY = "import '../schema-registry'\nexport const route = 1\n"

describe('ingress isolation: schema modules and registry', () => {
  it('permits DDL-only schema modules and the registry', () => {
    const scan = scanModule(USES_REGISTRY, {
      'src/schema-registry.ts': registryOf('./presence/schema', './slack-schema'),
      'src/presence/schema.ts': DDL_ONLY,
      'src/slack-schema.ts': "import type Database from 'better-sqlite3-multiple-ciphers'\n",
      'src/feature/types.ts': 'export interface Row { id: number }\n',
    })

    expect(scan.violations).toEqual([])
    expect(scan.closure).toEqual(
      expect.arrayContaining(['src/schema-registry.ts', 'src/presence/schema.ts', 'src/slack-schema.ts']),
    )
  })

  it.each([
    ['a relative module', "import '../db'", '../db'],
    ['a Node built-in', "import * as fs from 'node:fs'", 'node:fs'],
    ['the SQLite driver as a value', "import Database from 'better-sqlite3-multiple-ciphers'", 'better-sqlite3-multiple-ciphers'],
    ['a re-export', "export * from '../db'", '../db'],
    ['a dynamic import', "export const load = () => import('../db')", '../db'],
  ])('fails when a <area>/schema.ts imports %s', (_name, line, specifier) => {
    const scan = scanModule("import '../presence/schema'\nexport const route = 1\n", {
      'src/presence/schema.ts': `${line}\n`,
      'src/db.ts': EMPTY,
    })

    expect(scan.violations).toEqual([
      `schema module imports more than types: '${specifier}' in src/presence/schema.ts`,
    ])
  })

  it('fails when a <name>-schema.ts imports a runtime module', () => {
    const scan = scanModule("import '../slack-schema'\nexport const route = 1\n", {
      'src/slack-schema.ts': "import './db'\n",
      'src/db.ts': EMPTY,
    })

    expect(scan.violations).toEqual(["schema module imports more than types: './db' in src/slack-schema.ts"])
  })

  it('fails when a schema module imports something computed', () => {
    const scan = scanModule("import '../slack-schema'\nexport const route = 1\n", {
      'src/slack-schema.ts': 'export const load = (name: string) => import(name)\n',
    })

    expect(scan.violations).toEqual(['schema module imports more than types: name in src/slack-schema.ts'])
  })

  it.each([
    ['a relative module that is not a schema module', './db'],
    ['a package', 'dotenv'],
  ])('fails when the registry imports %s', (_name, specifier) => {
    const scan = scanModule(USES_REGISTRY, {
      'src/schema-registry.ts': registryOf(specifier),
      'src/db.ts': EMPTY,
    })

    expect(scan.violations).toEqual([
      `schema registry imports more than schema modules: '${specifier}' in src/schema-registry.ts`,
    ])
  })

  it('does not let the registry or a schema module hide a forbidden module', () => {
    const scan = scanModule(USES_REGISTRY, {
      'src/schema-registry.ts': registryOf('./slack-schema'),
      'src/slack-schema.ts': "import './query-handlers'\n",
      'src/query-handlers.ts': EMPTY,
    })

    expect(scan.violations).toEqual([
      "schema module imports more than types: './query-handlers' in src/slack-schema.ts",
      'forbidden module: src/ingress/modules.ts => src/feature/route.ts => src/schema-registry.ts => src/slack-schema.ts => src/query-handlers.ts',
    ])
  })
})

// ── The global process environment (9.8) ──────────────────────────────────────

describe('ingress isolation: process environment', () => {
  it.each([
    ['process.env.X', "export const route = process.env.X\n"],
    ["process.env['X']", "export const route = process.env['X']\n"],
    ["process['env']", "export const route = process['env']\n"],
    ['globalThis.process.env', 'export const route = globalThis.process.env\n'],
    ['a cast process', 'export const route = (process as any).env\n'],
    ['a destructured env', 'const { env } = process\nexport const route = env\n'],
    ['a renamed destructured env', 'const { env: e } = process\nexport const route = e\n'],
    ['an env import', "import { env } from 'node:process'\nexport const route = env\n"],
    ['a renamed process import', "import * as p from 'process'\nexport const route = p.env\n"],
  ])('fails on %s in a module two hops from the registration list', (_name, store) => {
    const scan = scanModule("export { route } from './store'\n", { 'src/feature/store.ts': store })

    expect(scan.violations).toEqual(['reads process.env: src/feature/store.ts'])
  })

  it('accepts an injected env, other process members, and mentions in comments and types', () => {
    const scan = scanModule(
      [
        '// process.env is not read here',
        'export type Env = typeof process.env',
        "export const route = (ctx: { env: NodeJS.ProcessEnv }) => [ctx.env['X'], process.pid, 'process.env']",
      ].join('\n'),
    )

    expect(scan.violations).toEqual([])
  })

  it.each([...MAY_READ_PROCESS_ENV])('allows the read in %s', (file) => {
    const scan = scanIngress(
      writeTree({
        'src/ingress/modules.ts': EMPTY,
        'src/ingress/server.ts': "import '../archive-key'\nimport '../db-path'\nimport '../deployment'\nimport '../secret-files'\nimport '../db'\n",
        'src/archive-key.ts': EMPTY,
        'src/db-path.ts': EMPTY,
        'src/deployment.ts': EMPTY,
        'src/secret-files.ts': EMPTY,
        'src/db.ts': EMPTY,
        [file]: 'export const x = process.env.X\n',
      }),
    )

    expect(scan.violations).toEqual([])
    expect(scan.closure).toContain(file)
  })
})
