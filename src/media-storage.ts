import * as fs from 'fs'
import * as path from 'path'
import * as dotenv from 'dotenv'
import { PROJECT_ROOT } from './db-path'
import { readEnvFileIfPresent, type ReadEnvFile } from './project-env'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface StoreMediaInput {
  platform: string
  chatId: number | string
  externalId: string
  ext: string   // e.g. 'jpg' — caller-provided, NO leading dot
  data: Buffer
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * The absolute folder photos are stored in: MEDIA_DIR from the environment, else from the
 * project .env, else `media`. A relative value starts at the project root, never at the
 * directory a command is run from: the archive keeps absolute paths, so photos stored next
 * to some other folder break as soon as that folder moves.
 */
export function resolveMediaDir(
  env: NodeJS.ProcessEnv = process.env,
  readEnvFile: ReadEnvFile = readEnvFileIfPresent,
): string {
  const configured = env['MEDIA_DIR'] || dotenv.parse(readEnvFile(path.join(PROJECT_ROOT, '.env')) ?? '')['MEDIA_DIR']
  return path.resolve(PROJECT_ROOT, configured || 'media')
}

/**
 * Returns the absolute path for a media file without writing anything.
 * Path convention: <mediaDir>/<platform>/<chatId>/<externalId>.<ext>
 *
 * Reads MEDIA_DIR from the environment at call time so tests can override it.
 */
export function mediaPathFor(input: Omit<StoreMediaInput, 'data'>): string {
  const { platform, chatId, externalId, ext } = input
  return path.join(resolveMediaDir(), platform, String(chatId), `${externalId}.${ext}`)
}

/**
 * Writes `data` to the resolved path, creating parent directories as needed.
 * Returns the absolute path written. Idempotent — a second call overwrites.
 * Throws on write failure (caller is responsible for handling errors).
 */
export function storeMedia(input: StoreMediaInput): string {
  const filePath = mediaPathFor(input)
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  // Written aside then renamed: a crash never leaves a cut-off file under the final name.
  const partial = `${filePath}.${process.pid}.tmp`
  try {
    fs.writeFileSync(partial, input.data)
    fs.renameSync(partial, filePath)
  } catch (err) {
    fs.rmSync(partial, { force: true })
    throw err
  }
  return filePath
}
