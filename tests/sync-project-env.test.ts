import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { loadProjectEnv, projectDotEnv } from '../src/project-env'

// `khipu sync discord|email|facebook` run by hand without a khipu.config.json used to see no
// credentials: the one-shot scripts load no .env. Each case runs the real script in a child
// process, from a throwaway copy of the project whose client records the credentials it was
// built with and then fails, so nothing leaves the machine. The copy's project root and the run
// directory hold the only .env files; the real project .env is never reachable.

const ROOT = path.join(__dirname, '..')
const TSX_BIN = path.join(ROOT, 'node_modules', '.bin', 'tsx')
const TIMEOUT_MS = 30_000

// Fake credential values, made at run time so no token-shaped literal is committed.
const fake = (label: string): string => ['fake', label, Math.random().toString(36).slice(2, 10)].join('-')

interface Platform {
  readonly name: 'discord' | 'email' | 'facebook'
  /** The client factory the stub replaces, and the stub that records its arguments. */
  readonly factory: string
  readonly stub: string
  /** Env names the script reads, in the order the recorded values list them. */
  readonly names: readonly string[]
}

const RECORD = (names: string): string => `{
  require('node:fs').writeFileSync(process.env['KHIPU_TEST_MARKER'] as string, JSON.stringify(${names}))
  throw new Error('stub client: offline')
}
`

const PLATFORMS: readonly Platform[] = [
  {
    name: 'discord',
    factory: 'export function createDiscordClient',
    stub: `export function createDiscordClient(token: string): DiscordClient ${RECORD('[token]')}`,
    names: ['DISCORD_TOKEN'],
  },
  {
    name: 'email',
    factory: 'export function createEmailClient',
    stub: `export function createEmailClient(host: string, user: string, pass: string): EmailClient ${RECORD('[host, user, pass]')}`,
    names: ['EMAIL_IMAP_HOST', 'EMAIL_IMAP_USER', 'EMAIL_IMAP_PASS'],
  },
  {
    name: 'facebook',
    factory: 'export function createBeeperFacebookClient',
    stub: `export function createBeeperFacebookClient(accessToken: string): BeeperFacebookClient ${RECORD('[accessToken]')}`,
    names: ['BEEPER_ACCESS_TOKEN'],
  },
]

let tmp: string
let project: string
let runDir: string

beforeAll(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-sync-env-')))
  project = path.join(tmp, 'project')
  runDir = path.join(tmp, 'run')
  fs.mkdirSync(project)
  fs.mkdirSync(runDir)
  fs.cpSync(path.join(ROOT, 'src'), path.join(project, 'src'), { recursive: true })
  for (const file of ['package.json', 'tsconfig.json']) fs.copyFileSync(path.join(ROOT, file), path.join(project, file))
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(project, 'node_modules'))
  for (const p of PLATFORMS) {
    const client = path.join(project, 'src', 'platforms', p.name, 'client.ts')
    const original = fs.readFileSync(client, 'utf8')
    fs.writeFileSync(client, original.slice(0, original.indexOf(p.factory)) + p.stub)
  }
})

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true })
})

const dotEnvText = (values: readonly string[], names: readonly string[]): string =>
  names.map((name, i) => `${name}=${values[i]}\n`).join('')

/** Runs `khipu sync <platform>`'s script by hand and returns the credentials the client got. */
function syncByHand(
  p: Platform,
  processEnv: NodeJS.ProcessEnv = {},
  options: { launchedWithArchiveSetting?: boolean } = {},
): { recorded: string[] | null; stderr: string } {
  const marker = path.join(tmp, `${p.name}-${Math.random().toString(36).slice(2)}.json`)
  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HOME: tmp,
    OLLAMA_HOST: 'http://127.0.0.1:1',
    KHIPUCHAT_EMBED_MOCK: '1',
    KHIPU_DB_PATH: path.join(tmp, 'archive.db'),
    KHIPU_TEST_MARKER: marker,
    ...processEnv,
  }
  if (options.launchedWithArchiveSetting === false) delete env['KHIPU_DB_PATH']
  const result = spawnSync(process.execPath, [TSX_BIN, path.join(project, 'src', 'platforms', p.name, 'sync.ts')], {
    cwd: runDir,
    env,
    input: '',
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
  })
  const recorded = fs.existsSync(marker) ? (JSON.parse(fs.readFileSync(marker, 'utf8')) as string[]) : null
  return { recorded, stderr: result.stderr }
}

const clearDotEnvs = (): void => {
  for (const dir of [project, runDir]) fs.rmSync(path.join(dir, '.env'), { force: true })
}

describe.each(PLATFORMS)('khipu sync $name by hand, no khipu.config.json', (p) => {
  const fromFile = p.names.map((n) => fake(`${n}-file`))
  const fromProcess = p.names.map((n) => fake(`${n}-process`))
  const processValues = Object.fromEntries(p.names.map((n, i) => [n, fromProcess[i]]))

  it('reads the credentials from the project .env', () => {
    clearDotEnvs()
    fs.writeFileSync(path.join(project, '.env'), dotEnvText(fromFile, p.names))

    const { recorded, stderr } = syncByHand(p)

    expect(recorded, stderr).toEqual(fromFile)
  }, TIMEOUT_MS + 5_000)

  it('lets the process env win over .env', () => {
    clearDotEnvs()
    fs.writeFileSync(path.join(project, '.env'), dotEnvText(fromFile, p.names))

    const { recorded, stderr } = syncByHand(p, processValues)

    expect(recorded, stderr).toEqual(fromProcess)
  }, TIMEOUT_MS + 5_000)

  it('reads the .env of the run directory over the project .env', () => {
    clearDotEnvs()
    const fromRunDir = p.names.map((n) => fake(`${n}-run`))
    fs.writeFileSync(path.join(project, '.env'), dotEnvText(fromFile, p.names))
    fs.writeFileSync(path.join(runDir, '.env'), dotEnvText(fromRunDir, p.names))

    const { recorded, stderr } = syncByHand(p)

    expect(recorded, stderr).toEqual(fromRunDir)
  }, TIMEOUT_MS + 5_000)

  it('does not let a run-directory .env redirect the archive', () => {
    clearDotEnvs()
    fs.writeFileSync(path.join(runDir, '.env'),
      dotEnvText(fromFile, p.names) + 'KHIPU_DB_PATH=./stray.db\nDB_KEY=stray-key\n')

    // Started without an archive setting: the run-directory .env must not supply one.
    const { recorded, stderr } = syncByHand(p, {}, { launchedWithArchiveSetting: false })

    expect(recorded, stderr).toEqual(fromFile)
    expect(fs.existsSync(path.join(runDir, 'stray.db'))).toBe(false)
    expect(fs.existsSync(path.join(project, 'khipuchat.db'))).toBe(true)
  }, TIMEOUT_MS + 5_000)

  it('still reports the missing credential when neither .env nor the process has one', () => {
    clearDotEnvs()

    const { recorded, stderr } = syncByHand(p)

    expect(recorded).toBeNull()
    expect(stderr).toContain(`[${p.name}]`)
    expect(stderr).toContain(p.names[0])
  }, TIMEOUT_MS + 5_000)
})

describe('loadProjectEnv', () => {
  const files = (byDir: Record<string, string>) => (file: string): string | null => byDir[path.dirname(file)] ?? null

  it('fills only the names the env lacks; an empty value counts as set', () => {
    const env: NodeJS.ProcessEnv = { KEPT: 'process', EMPTIED: '' }
    loadProjectEnv(env, files({ '/run': 'KEPT=file\nEMPTIED=file\nADDED=file\n' }), '/run')
    expect(env).toEqual({ KEPT: 'process', EMPTIED: '', ADDED: 'file' })
  })

  it('never copies the archive settings', () => {
    const env: NodeJS.ProcessEnv = {}
    loadProjectEnv(env, files({ '/run': 'KHIPU_DB_PATH=./x.db\nDB_KEY=k\nDB_KEY_FILE=/k\nOTHER=1\n' }), '/run')
    expect(env).toEqual({ OTHER: '1' })
  })

  it('lets the current directory win over the project root', () => {
    const read = files({ '/run': 'A=run\n' })
    expect(projectDotEnv(read, '/run')).toEqual({ A: 'run' })
    const both = (file: string): string | null => (file === '/run/.env' ? 'A=run\n' : file.endsWith('.env') ? 'A=project\nB=project\n' : null)
    expect(projectDotEnv(both, '/run')).toEqual({ A: 'run', B: 'project' })
  })
})
