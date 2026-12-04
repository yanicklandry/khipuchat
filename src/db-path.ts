import * as fs from 'node:fs'
import * as path from 'node:path'
import * as dotenv from 'dotenv'

// The one place that decides where the archive file lives. Resolving is free of
// side effects: only the writer step, ensureArchiveDir, creates anything.

const SETTING = 'KHIPU_DB_PATH'
const DB_FILE_NAME = 'khipuchat.db'
const IN_MEMORY = ':memory:'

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

/** Creates the missing parent directory of the archive. For writers only. */
export function ensureArchiveDir(dbPath: string): void {
  if (dbPath === IN_MEMORY) return
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
}
