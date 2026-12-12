import * as fs from 'node:fs'
import * as path from 'node:path'
import * as dotenv from 'dotenv'
import { PROJECT_ROOT } from './db-path'
import { formatSecretFileError, resolveSecretFiles } from './secret-files'

// The archive key, for every process that opens the archive, routed or not.
// Many direct starts (the Claude Desktop MCP as `tsx src/mcp.ts`, most `npm run`
// scripts) load no .env at all, and the khipu router is not there to resolve
// DB_KEY_FILE for them; without this they would create an unencrypted archive.

const KEY = 'DB_KEY'
const KEY_FILE = 'DB_KEY_FILE'

/** Contents of the project-root .env file, null when absent or unreadable. */
export type ReadProjectEnv = () => string | null

function readProjectEnvFile(): string | null {
  try {
    return fs.readFileSync(path.join(PROJECT_ROOT, '.env'), 'utf8')
  } catch {
    return null // a missing or unreadable file means "not set"
  }
}

/** The two key settings: the process env first, then the project .env (nothing else is loaded). */
function keySettings(env: NodeJS.ProcessEnv, readProjectEnv: ReadProjectEnv): NodeJS.ProcessEnv {
  if (env[KEY] || env[KEY_FILE]) return { [KEY]: env[KEY], [KEY_FILE]: env[KEY_FILE] }
  const text = readProjectEnv()
  const project = text === null ? {} : dotenv.parse(text)
  return { [KEY]: project[KEY], [KEY_FILE]: project[KEY_FILE] }
}

/** True when an archive key is configured, without reading the key file. */
export function archiveKeyConfigured(
  env: NodeJS.ProcessEnv = process.env,
  readProjectEnv: ReadProjectEnv = readProjectEnvFile,
): boolean {
  const settings = keySettings(env, readProjectEnv)
  return Boolean(settings[KEY] || settings[KEY_FILE])
}

/**
 * DB_KEY, or the contents of DB_KEY_FILE (one trailing newline removed), or undefined
 * when neither is set. A set DB_KEY wins over DB_KEY_FILE: callers that resolve secret
 * files in process (ingress, backup) keep DB_KEY_FILE next to the value they derived from
 * it, and report a real conflict themselves first. Throws the standard one-line message,
 * naming the setting and path but never the key, for an unreadable or empty key file.
 */
export function resolveArchiveKey(
  env: NodeJS.ProcessEnv = process.env,
  readProjectEnv: ReadProjectEnv = readProjectEnvFile,
): string | undefined {
  const settings = keySettings(env, readProjectEnv)
  if (settings[KEY]) return settings[KEY]
  const secrets = resolveSecretFiles({ [KEY_FILE]: settings[KEY_FILE] })
  if (!secrets.ok) throw new Error(formatSecretFileError(secrets.error))
  return secrets.env[KEY] || undefined
}
