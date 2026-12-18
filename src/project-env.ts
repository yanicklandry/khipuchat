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
 * Brings the project .env into `env` for a script run by hand, such as `khipu sync discord`
 * without a khipu.config.json: the one-shot platform scripts do not load .env themselves,
 * so their credentials would be empty. A name `env` already defines (an empty value
 * included) is kept, as with dotenv: the process env wins over .env.
 */
export function loadProjectEnv(
  env: NodeJS.ProcessEnv = process.env,
  readEnvFile: ReadEnvFile = readEnvFileIfPresent,
  cwd: string = process.cwd(),
): void {
  for (const [key, value] of Object.entries(projectDotEnv(readEnvFile, cwd))) {
    if (env[key] === undefined) env[key] = value
  }
}
