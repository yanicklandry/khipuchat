import * as fs from 'node:fs'
import * as path from 'node:path'
import * as dotenv from 'dotenv'

// The one place that decides where the archive file, and the feature data files
// next to it, live. Resolving is free of side effects: only the writer step,
// ensureArchiveDir, creates anything.

const SETTING = 'KHIPU_DB_PATH'
const DB_FILE_NAME = 'khipuchat.db'
const IN_MEMORY = ':memory:'

/**
 * The archive setting as the process was started with it. An entrypoint that
 * loads a run-directory .env must import this module before dotenv and resolve
 * with this, so that file cannot pose as a process value.
 */
export const LAUNCH_ENV: NodeJS.ProcessEnv = { [SETTING]: process.env[SETTING] }

export const PROJECT_ROOT = path.resolve(__dirname, '..')
export const DEFAULT_DB_PATH = path.join(PROJECT_ROOT, DB_FILE_NAME)

export class DbPathError extends Error {
  constructor(readonly dbPath: string) {
    super(
      `${SETTING} "${dbPath}" is a directory; set it to a file path such as ${path.join(dbPath, DB_FILE_NAME)}`,
    )
    this.name = 'DbPathError'
  }
}

export interface ResolveDbPathOptions {
  readonly env?: NodeJS.ProcessEnv
  /** A command argument such as --db; wins over every setting. */
  readonly explicit?: string
  readonly cwd?: string
  /** Contents of the project-root .env file, null when absent or unreadable. */
  readonly readProjectEnv?: () => string | null
}

function readProjectEnvFile(): string | null {
  try {
    return fs.readFileSync(path.join(PROJECT_ROOT, '.env'), 'utf8')
  } catch {
    return null // a missing or unreadable file means "not set"
  }
}

/** Only the archive setting is taken from the file; nothing else is loaded. */
function projectSetting(readProjectEnv: () => string | null): string | undefined {
  const text = readProjectEnv()
  return text === null ? undefined : dotenv.parse(text)[SETTING]
}

function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory()
  } catch {
    return false // absent or unreachable: opening the archive reports that itself
  }
}

/** Returns the absolute archive path (or ':memory:'). Throws DbPathError. Creates nothing. */
export function resolveDbPath(opts: ResolveDbPathOptions = {}): string {
  const { env = process.env, explicit, cwd = process.cwd(), readProjectEnv = readProjectEnvFile } = opts
  const configured = explicit || env[SETTING] || projectSetting(readProjectEnv)
  if (configured === IN_MEMORY) return IN_MEMORY
  const resolved = configured ? path.resolve(cwd, configured) : DEFAULT_DB_PATH
  if (isDirectory(resolved)) throw new DbPathError(resolved)
  return resolved
}

/** For entrypoints: reports a refused location on one line and exits 1. */
export function resolveDbPathOrExit(opts: ResolveDbPathOptions = {}): string {
  try {
    return resolveDbPath(opts)
  } catch (err) {
    if (!(err instanceof DbPathError)) throw err
    process.stderr.write(`${err.message}\n`)
    process.exit(1)
  }
}

/** Creates the missing parent directory of the archive. For writers only. */
export function ensureArchiveDir(dbPath: string): void {
  if (dbPath === IN_MEMORY) return
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
}

export interface ResolveDataFileOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
}

/**
 * Feature data files and the setting that overrides each location. Owners pass
 * their own pair to resolveDataFile. The account registry (khipu.config.json)
 * is not one of them: it keeps its own location rules.
 */
export const KNOWN_DATA_FILES: readonly {
  readonly name: string
  readonly envVar: string
  readonly owner: string
}[] = [
  { name: 'khipu.triage.json', envVar: 'KHIPU_TRIAGE_CONFIG', owner: 'triage-agent' },
  { name: 'khipu.notify.json', envVar: 'KHIPU_NOTIFY_CONFIG', owner: 'notifier' },
  { name: 'khipu.actions.json', envVar: 'KHIPU_ACTIONS_CONFIG', owner: 'action-runner' },
  { name: 'khipu.plugins.json', envVar: 'KHIPU_PLUGINS_CONFIG', owner: 'plugin-system' },
]

function isBareFileName(name: string): boolean {
  return !['', '.', '..'].includes(name) && !/[/\\]/.test(name)
}

/**
 * Returns where a feature data file lives: its setting when provided, otherwise
 * next to the archive. Never touches the data file itself. Throws TypeError for
 * a name that is not a bare file name, and DbPathError from resolveDbPath.
 */
export function resolveDataFile(name: string, envVar: string, opts: ResolveDataFileOptions = {}): string {
  const { env = process.env, cwd = process.cwd() } = opts
  if (!isBareFileName(name)) {
    throw new TypeError(`data file name "${name}" must be a file name without a directory`)
  }
  const configured = env[envVar]
  if (configured) return path.resolve(cwd, configured)
  const dbPath = resolveDbPath({ env, cwd })
  return path.join(path.dirname(dbPath === IN_MEMORY ? DEFAULT_DB_PATH : dbPath), name)
}
