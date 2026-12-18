import * as fs from 'fs'
import * as path from 'path'
import * as dotenv from 'dotenv'
import { PROJECT_ROOT } from './db-path'

/** Contents of a .env file, null when it is absent or unreadable. */
export type ReadEnvFile = (file: string) => string | null

export function readEnvFileIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/**
 * What the .env of the project root and of the current directory define; the latter wins.
 * Parsed only, nothing reaches process.env.
 */
export function projectDotEnv(
  readEnvFile: ReadEnvFile = readEnvFileIfPresent,
  cwd: string = process.cwd(),
): Record<string, string> {
  const dirs = [PROJECT_ROOT, cwd]
  return Object.assign({}, ...dirs.map((dir) => dotenv.parse(readEnvFile(path.join(dir, '.env')) ?? '')))
}

/**
 * The archive settings are never copied into the env: the archive path and key modules read
 * the project .env themselves, and a run-directory .env must not redirect the archive or
 * replace its key (see LAUNCH_ENV in db-path.ts).
 */
const ARCHIVE_SETTINGS: ReadonlySet<string> = new Set(['KHIPU_DB_PATH', 'DB_KEY', 'DB_KEY_FILE'])

/**
 * Brings the project .env into `env` for a script run by hand, such as `khipu sync discord`
 * without a khipu.config.json: the one-shot platform scripts do not load .env themselves,
 * so their credentials would be empty. Archive settings are skipped. A name `env` already defines (an empty value
 * included) is kept, as with dotenv: the process env wins over .env.
 */
export function loadProjectEnv(
  env: NodeJS.ProcessEnv = process.env,
  readEnvFile: ReadEnvFile = readEnvFileIfPresent,
  cwd: string = process.cwd(),
): void {
  for (const [key, value] of Object.entries(projectDotEnv(readEnvFile, cwd))) {
    if (env[key] === undefined && !ARCHIVE_SETTINGS.has(key)) env[key] = value
  }
}
