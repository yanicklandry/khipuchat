import { describe, it, expect } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as dotenv from 'dotenv'
import { loadIngressConfig } from '../src/ingress/config'
import { parseRemoteMcpConfig } from '../src/remote-mcp/config'
import { SECRET_NAMES, SECRET_NAME_PATTERNS } from '../src/secret-files'
import { resolveWebBind } from '../src/web/bind'
import { resolvePresenceConfig, resolveReporterConfig } from '../src/presence/config'

// Keeps the environment template, compose file, Dockerfile, and build context
// exclusions consistent. Static checks only: no Docker, no real .env, and no YAML
// dependency. Each check returns its violations, so the same function is proven
// against both the committed files and deliberately broken copies of them.

const ROOT = path.resolve(__dirname, '..')
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8')

const TEMPLATE = read('.env.example')
const COMPOSE = read('docker-compose.yml')
const DOCKERFILE = read('Dockerfile')
const DOCKERIGNORE = read('.dockerignore')

// ── Compose: a minimal indentation tree ───────────────────────────────────────

interface Node {
  readonly text: string
  readonly indent: number
  readonly children: Node[]
}

function parseTree(yaml: string): Node {
  const root: Node = { text: '', indent: -1, children: [] }
  const stack: Node[] = [root]
  for (const raw of yaml.split('\n')) {
    const line = raw.replace(/(^|\s)#.*$/, '').trimEnd()
    if (line === '') continue
    const indent = line.length - line.trimStart().length
    while (stack[stack.length - 1].indent >= indent) stack.pop()
    const node: Node = { text: line.trim(), indent, children: [] }
    stack[stack.length - 1].children.push(node)
    stack.push(node)
  }
  return root
}

const keyOf = (node: Node): string => node.text.split(':')[0]
const valueOf = (node: Node): string => node.text.slice(keyOf(node).length + 1).trim()
const child = (node: Node | undefined, key: string): Node | undefined =>
  node?.children.find((c) => keyOf(c) === key)
const unquote = (value: string): string => value.replace(/^(["'])(.*)\1$/, '$2')
const listItems = (node: Node): string[] =>
  node.children.map((c) => unquote(c.text.replace(/^-\s*/, '')))
const descendants = (node: Node): Node[] =>
  node.children.flatMap((c) => [c, ...descendants(c)])
const mapEntries = (node: Node): [string, string][] =>
  node.children.filter((c) => keyOf(c) !== '<<').map((c) => [keyOf(c), unquote(valueOf(c))])

// ── Compose checks ────────────────────────────────────────────────────────────

const PINNED_SHARED: Record<string, string> = {
  KHIPU_DEPLOYMENT: 'server',
  KHIPU_DB_PATH: '/app/data/khipuchat.db',
  MEDIA_DIR: '/app/data/media',
  KHIPU_OCR_CACHE_DIR: '/home/node/.cache/khipuchat/tesseract',
}

const PINNED_PER_SERVICE: Record<string, Record<string, string>> = {
  sync: {},
  web: { WEB_HOST: '0.0.0.0', WEB_PORT: '3333' },
  ingress: { INGRESS_HOST: '0.0.0.0', INGRESS_PORT: '3334' },
  'mcp-http': { MCP_HTTP_HOST: '0.0.0.0', MCP_HTTP_PORT: '3335' },
}

const MODEL_CACHE_PATH = '/home/node/.cache/khipuchat'

function composeViolations(yaml: string): string[] {
  const out: string[] = []
  const tree = parseTree(yaml)
  const anchor = tree.children.find((c) => c.text === 'x-khipu: &khipu')
  const sharedEnv = tree.children.find((c) => c.text === 'x-khipu-env: &khipu-env')
  const services = child(tree, 'services')?.children ?? []
  const pinned = Object.fromEntries(sharedEnv ? mapEntries(sharedEnv) : [])

  // Log limits (4.6) and the settings every service inherits.
  const logging = child(anchor, 'logging')
  const options = child(logging, 'options')
  if (valueOf(child(logging, 'driver') ?? { text: '', indent: 0, children: [] }) !== 'json-file') {
    out.push('anchor: logging driver is not json-file')
  }
  for (const limit of ['max-size', 'max-file']) {
    if (!child(options, limit)) out.push(`anchor: logging has no ${limit}`)
  }
  if (!anchor?.children.some((c) => c.text === 'environment: *khipu-env')) {
    out.push('anchor: environment is not *khipu-env')
  }

  for (const name of Object.keys(PINNED_PER_SERVICE)) {
    if (!services.some((s) => keyOf(s) === name)) out.push(`${name}: service is missing`)
  }

  for (const service of services) {
    const name = keyOf(service)
    if (!service.children.some((c) => c.text === '<<: *khipu')) {
      out.push(`${name}: does not use the shared anchor`)
    }
    // YAML merge is shallow: any of these keys would replace the shared value.
    for (const key of ['logging', 'volumes', 'env_file', 'restart', 'entrypoint']) {
      if (child(service, key)) out.push(`${name}: overrides ${key}`)
    }

    // Container-fixed settings must be pinned for each service (1.5, 2.1, 3.1).
    const environment = child(service, 'environment')
    let effective = pinned
    if (environment && valueOf(environment) !== '*khipu-env') {
      if (!environment.children.some((c) => c.text === '<<: *khipu-env')) {
        out.push(`${name}: environment does not merge *khipu-env`)
        effective = {}
      }
      effective = { ...effective, ...Object.fromEntries(mapEntries(environment)) }
    }
    const expected = { ...PINNED_SHARED, ...PINNED_PER_SERVICE[name] }
    for (const [key, value] of Object.entries(expected)) {
      if (effective[key] !== value) out.push(`${name}: ${key} is not pinned to ${value}`)
    }
  }

  // Published ports stay on the host loopback interface (7.8, 11.3).
  for (const ports of descendants(tree).filter((n) => keyOf(n) === 'ports')) {
    const items = listItems(ports)
    if (valueOf(ports) !== '' || items.length === 0) out.push(`ports: not a block list: ${ports.text}`)
    for (const item of items) {
      if (!item.startsWith('127.0.0.1:')) out.push(`ports: ${item} is not loopback-only`)
    }
  }

  // The sync daemon is the long-running process itself (4.1).
  const sync = services.find((s) => keyOf(s) === 'sync')
  const command = child(sync, 'command')
  if (!command || valueOf(command).replace(/\s/g, '') !== '["khipu","sync","all"]') {
    out.push('sync: command is not the exec-form daemon without a shell loop')
  }

  // The data volume is a directory (3.1) and caches are a separate volume (3.4).
  const mounts = descendants(tree)
    .filter((n) => n.text.startsWith('- '))
    .map((n) => unquote(n.text.slice(2)))
    .filter((item) => /^[^:\s]+:\/[^:]*(:\w+)?$/.test(item) && !item.startsWith('127.'))
    .map((item) => item.split(':'))
  for (const [source, target] of mounts) {
    if (/\.db$/.test(target)) out.push(`volumes: ${source} is mounted at a database file path ${target}`)
    if (source === 'khipu-data' && target !== '/app/data') out.push(`volumes: khipu-data at ${target}`)
    if (source === 'model-cache' && target !== MODEL_CACHE_PATH) out.push(`volumes: model-cache at ${target}`)
  }
  const shared = child(anchor, 'volumes')
  const sharedMounts = shared ? listItems(shared) : []
  for (const mount of ['khipu-data:/app/data', `model-cache:${MODEL_CACHE_PATH}`]) {
    if (!sharedMounts.includes(mount)) out.push(`volumes: anchor does not mount ${mount}`)
  }
  for (const volume of ['khipu-data', 'model-cache']) {
    if (!child(child(tree, 'volumes'), volume)) out.push(`volumes: ${volume} is not declared`)
  }

  return out
}

// ── Dockerfile and build context checks ───────────────────────────────────────

const instructions = (dockerfile: string): string[] =>
  dockerfile
    .replace(/\\\r?\n/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))

function dockerfileViolations(dockerfile: string): string[] {
  const out: string[] = []
  const lines = instructions(dockerfile)
  const froms = lines.filter((l) => /^FROM\s/i.test(l))
  if (froms.length === 0) out.push('Dockerfile: no FROM line')
  for (const from of froms) {
    if (!/^FROM\s+node:24(-[\w.-]+)?(\s+AS\s+\w+)?$/i.test(from)) out.push(`Dockerfile: base is not Node 24: ${from}`)
  }
  const runtime = lines.slice(lines.lastIndexOf(froms[froms.length - 1]))
  const users = runtime.filter((l) => /^USER\s/i.test(l))
  if (users[users.length - 1]?.split(/\s+/)[1] !== 'node') out.push('Dockerfile: runtime stage does not end as USER node')
  return out
}

const dockerfileEnvNames = (dockerfile: string): string[] =>
  instructions(dockerfile)
    .filter((l) => /^ENV\s/i.test(l))
    .flatMap((l) => [...l.matchAll(/\s([A-Z][A-Z0-9_]*)=/g)].map((m) => m[1]))

/** Each must be excluded at any depth: a "**\/" pattern with no later negation. */
const REQUIRED_EXCLUSIONS = [
  '.env',
  '.env.*',
  '*.db',
  '*.db-*',
  '.zalo_session.json',
  '.zalo_uids.json',
  '.wwebjs_auth',
  'khipu.config.json',
]

function dockerignoreViolations(dockerignore: string): string[] {
  const patterns = dockerignore.split('\n').map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'))
  return [
    ...REQUIRED_EXCLUSIONS.filter((p) => !patterns.includes(`**/${p}`)).map(
      (p) => `.dockerignore: ${p} is not excluded at any depth`,
    ),
    ...patterns.filter((p) => p.startsWith('!')).map((p) => `.dockerignore: negation ${p}`),
  ]
}

// ── Settings the template must carry ──────────────────────────────────────────

/** The setting names a reader actually looks up, observed through a recording env. */
function settingsReadBy(values: NodeJS.ProcessEnv, reader: (env: NodeJS.ProcessEnv) => unknown): string[] {
  const seen = new Set<string>()
  reader(
    new Proxy(values, {
      get(target, key: string) {
        seen.add(key)
        return target[key]
      },
    }),
  )
  return [...seen]
}

const longToken = 'x'.repeat(32)
const ingressSettings = settingsReadBy({ INGRESS_TOKEN: longToken }, (env) => loadIngressConfig(env, []))
const webSettings = settingsReadBy({ WEB_HOST: '0.0.0.0', WEB_USER: 'u', WEB_PASS: 'p' }, resolveWebBind)
const remoteMcpSettings = settingsReadBy({ MCP_TOKEN_TEST: longToken }, (env) => parseRemoteMcpConfig(env, []))
  .filter((name) => name !== 'MCP_TOKEN_TEST')

const presenceSettings = [
  ...settingsReadBy({}, resolvePresenceConfig),
  ...settingsReadBy({ KHIPU_PRESENCE_URL: 'https://h', KHIPU_PRESENCE_TOKEN: 't' }, resolveReporterConfig),
]

const signalSettings = [
  'src/account-registry.ts',
  ...fs.readdirSync(path.join(ROOT, 'src/platforms/signal'), { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts')).map((f) => `src/platforms/signal/${f}`),
].flatMap((file) => [...read(file).matchAll(/['"](SIGNAL_[A-Z0-9_]+)['"]/g)].map((m) => m[1]))

const composeEnvironmentKeys = descendants(parseTree(COMPOSE))
  .filter((n) => n.text.startsWith('x-khipu-env:') || keyOf(n) === 'environment')
  .flatMap((n) => mapEntries(n).map(([key]) => key))
const composeInterpolations = [...COMPOSE.matchAll(/(?<!\$)\$\{?([A-Z][A-Z0-9_]*)/g)].map((m) => m[1])

const REQUIRED_SETTINGS = [
  ...new Set([
    ...composeEnvironmentKeys,
    ...composeInterpolations,
    ...dockerfileEnvNames(DOCKERFILE),
    ...ingressSettings,
    ...webSettings,
    ...remoteMcpSettings,
    ...signalSettings,
    ...presenceSettings,
    'KHIPU_DB_PATH',
    'KHIPU_DEPLOYMENT',
    'KHIPU_OCR_CACHE_DIR',
    'MEDIA_DIR',
    'DB_KEY',
  ]),
].sort()

/** Settings that behave sensibly when absent, so the template must not assign them. */
const DEFAULTED_SETTINGS = [
  ...new Set([
    ...dockerfileEnvNames(DOCKERFILE),
    ...signalSettings,
    ...presenceSettings,
    'KHIPU_DB_PATH',
    'KHIPU_DEPLOYMENT',
    'KHIPU_OCR_CACHE_DIR',
    'MEDIA_DIR',
    'WEB_HOST',
    'WEB_PORT',
    'INGRESS_HOST',
    'INGRESS_PORT',
    'INGRESS_TRUST_PROXY',
    'MCP_HTTP_HOST',
    'MCP_HTTP_PORT',
    'MCP_ALLOWED_ORIGINS',
  ]),
]

// ── Template checks ───────────────────────────────────────────────────────────

const COMMENTED_SETTING = /^#\s*([A-Z][A-Z0-9_]*)=(.*)$/

function templateViolations(template: string): string[] {
  const out: string[] = []
  const lines = template.split('\n')
  const active = dotenv.parse(template)
  const lineOf = (name: string): number =>
    lines.findIndex((l) => l.startsWith(`${name}=`) || COMMENTED_SETTING.exec(l)?.[1] === name)

  for (const name of REQUIRED_SETTINGS) {
    const index = lineOf(name)
    if (index < 0) {
      out.push(`${name}: missing`)
      continue
    }
    const above = lines[index - 1] ?? ''
    if (!above.startsWith('# ') || COMMENTED_SETTING.test(above)) out.push(`${name}: no description line above it`)
  }

  for (const name of SECRET_NAMES) {
    if (lineOf(name) < 0) out.push(`${name}: secret name missing`)
  }

  for (const name of DEFAULTED_SETTINGS) {
    if (name in active) out.push(`${name}: has a default but is actively assigned`)
  }

  for (const [name, value] of Object.entries(active)) {
    if (value !== '') out.push(`${name}: active assignment carries a value`)
  }
  for (const line of lines) {
    const match = COMMENTED_SETTING.exec(line)
    if (match && SECRET_NAMES.includes(match[1]) && match[2] !== '') out.push(`${match[1]}: secret carries a value`)
  }

  const fileNote = /Only these names accept it:\n((?:# {3}.*\n)+)/.exec(template)?.[1] ?? ''
  const fileNames = fileNote.replace(/#/g, ' ').split(/\s+/).filter((name) => name !== '')
  if ([...fileNames].sort().join() !== [...SECRET_NAMES].sort().join()) {
    out.push('secret file note: does not list exactly the fixed secret names')
  }

  // Name patterns are described with a placeholder such as MCP_TOKEN_<CLIENT>.
  const placeholders = [...template.matchAll(/\b([A-Z][A-Z0-9_]*_)<[A-Z_]+>/g)].map((m) => `${m[1]}EXAMPLE`)
  for (const pattern of SECRET_NAME_PATTERNS) {
    if (!placeholders.some((name) => pattern.test(name))) out.push(`pattern ${pattern.source}: not described`)
  }
  for (const prefix of ['SLACK_TOKEN_<', 'SLACK_COOKIE_<', 'MCP_TOOLS_<', '<NAME>_FILE']) {
    if (!template.includes(prefix)) out.push(`${prefix}: not described`)
  }
  if (template.includes('SYNC_INTERVAL')) out.push('SYNC_INTERVAL: obsolete setting still present')

  return out
}

// ── Tests ─────────────────────────────────────────────────────────────────────

/** A broken copy of a committed file; fails loudly if the edit no longer applies. */
function broken(content: string, search: string | RegExp, replacement: string): string {
  const result = content.replace(search, replacement)
  expect(result, `mutation ${String(search)} did not apply`).not.toBe(content)
  return result
}

describe('environment template', () => {
  it('derives the settings from the compose file, image, and config readers', () => {
    expect(ingressSettings).toEqual(
      expect.arrayContaining(['INGRESS_TOKEN', 'INGRESS_SIGNING_KEY', 'INGRESS_HOST', 'INGRESS_PORT', 'INGRESS_TRUST_PROXY']),
    )
    expect(webSettings).toEqual(expect.arrayContaining(['WEB_HOST', 'WEB_PORT', 'WEB_USER', 'WEB_PASS']))
    expect(remoteMcpSettings).toEqual(expect.arrayContaining(['MCP_HTTP_HOST', 'MCP_HTTP_PORT', 'MCP_ALLOWED_ORIGINS']))
    expect(signalSettings).toEqual(expect.arrayContaining(['SIGNAL_BACKEND', 'SIGNAL_CLI_SOCKET']))
    expect(composeEnvironmentKeys).toEqual(expect.arrayContaining(Object.keys(PINNED_SHARED)))
    expect(dockerfileEnvNames(DOCKERFILE)).toEqual(expect.arrayContaining(['NODE_ENV', 'INGRESS_HOST']))
  })

  it('lists every setting and secret name, and assigns nothing that has a default', () => {
    expect(templateViolations(TEMPLATE)).toEqual([])
  })

  it('detects a missing setting, a missing secret name, and a missing description', () => {
    expect(templateViolations(broken(TEMPLATE, /^# INGRESS_TRUST_PROXY=.*$/m, ''))).toContain(
      'INGRESS_TRUST_PROXY: missing',
    )
    expect(templateViolations(broken(TEMPLATE, /^# NTFY_TOKEN=$/m, ''))).toContain('NTFY_TOKEN: secret name missing')
    expect(templateViolations(broken(TEMPLATE, /^(# WEB_PORT=.*)$/m, '\n$1'))).toContain(
      'WEB_PORT: no description line above it',
    )
  })

  it('detects an active assignment of a defaulted setting, a value, and obsolete settings', () => {
    expect(templateViolations(broken(TEMPLATE, /^# MEDIA_DIR=.*$/m, 'MEDIA_DIR='))).toContain(
      'MEDIA_DIR: has a default but is actively assigned',
    )
    expect(templateViolations(broken(TEMPLATE, /^INGRESS_TOKEN=$/m, 'INGRESS_TOKEN=abc'))).toContain(
      'INGRESS_TOKEN: active assignment carries a value',
    )
    expect(templateViolations(`${TEMPLATE}\nSYNC_INTERVAL=60\n`)).toContain(
      'SYNC_INTERVAL: obsolete setting still present',
    )
  })

  it('detects a stale list of names that accept a secret file', () => {
    expect(templateViolations(broken(TEMPLATE, ' MCP_SECRET\n', '\n'))).toContain(
      'secret file note: does not list exactly the fixed secret names',
    )
  })

  it('detects an undescribed name pattern', () => {
    const without = broken(TEMPLATE, /INGRESS_TOKEN_</g, 'INGRESS_TOKEN <')
    expect(templateViolations(without).join('\n')).toContain('pattern ^INGRESS_TOKEN_')
  })
})

describe('compose definition', () => {
  it('has persistent directory data, separate cache, loopback ports, log limits, and pinned settings', () => {
    expect(composeViolations(COMPOSE)).toEqual([])
  })

  it.each([
    ['data volume at a database file', /khipu-data:\/app\/data$/m, 'khipu-data:/app/data/khipuchat.db', 'database file path'],
    ['model cache inside the data volume', /- model-cache:\S+/, '- khipu-data:/home/node/.cache/khipuchat', 'volumes:'],
    ['undeclared model cache volume', /^ {2}model-cache:$/m, '', 'model-cache is not declared'],
    ['port on all interfaces', '"127.0.0.1:3334:3334"', '"3334:3334"', 'not loopback-only'],
    ['shell loop around sync', '["khipu", "sync", "all"]', '["sh", "-c", "while true; do khipu sync all; sleep 60; done"]', 'shell loop'],
    ['service without the anchor', /web:\n {4}<<: \*khipu\n/, 'web:\n', 'web: does not use the shared anchor'],
    ['no log size limit', /^ +max-size:.*$/m, '', 'no max-size'],
    ['service replacing logging', /command: \["khipu", "web"\]/, 'command: ["khipu", "web"]\n    logging:\n      driver: local', 'web: overrides logging'],
    ['unpinned shared setting', /^ {2}KHIPU_DEPLOYMENT: server$/m, '', 'KHIPU_DEPLOYMENT is not pinned'],
    ['service dropping the shared map', /<<: \*khipu-env\n(\s+)WEB_HOST/, '$1WEB_HOST', 'web: environment does not merge'],
    ['unpinned service setting', /^ +INGRESS_HOST: .*$/m, '', 'INGRESS_HOST is not pinned'],
  ])('detects %s', (_label, search, replacement, expected) => {
    expect(composeViolations(broken(COMPOSE, search, replacement)).join('\n')).toContain(expected)
  })
})

describe('container image', () => {
  it('uses Node 24 in every stage and ends as the non-root user', () => {
    expect(dockerfileViolations(DOCKERFILE)).toEqual([])
  })

  it('detects another base image and a root runtime', () => {
    expect(dockerfileViolations(broken(DOCKERFILE, /node:24-bookworm-slim AS/, 'node:20-slim AS')).join()).toContain(
      'not Node 24',
    )
    expect(dockerfileViolations(broken(DOCKERFILE, /^USER node$/m, '')).join()).toContain('USER node')
    expect(dockerfileViolations(`${DOCKERFILE}\nUSER root\n`).join()).toContain('USER node')
  })

  it('keeps secrets, sessions, and databases out of the build context', () => {
    expect(dockerignoreViolations(DOCKERIGNORE)).toEqual([])
  })

  it.each(REQUIRED_EXCLUSIONS)('detects a build context that no longer excludes %s', (pattern) => {
    const without = broken(DOCKERIGNORE, `**/${pattern}\n`, '')
    expect(dockerignoreViolations(without)).toContain(`.dockerignore: ${pattern} is not excluded at any depth`)
  })
})
