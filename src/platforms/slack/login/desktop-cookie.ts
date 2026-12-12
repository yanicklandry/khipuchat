/** Reads and decrypts the Slack desktop app's d session cookie (macOS, Chromium cookie store). */
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import * as path from 'node:path'
import type Database from 'better-sqlite3-multiple-ciphers'
import { slackDataDirs } from './desktop-tokens'
import type { DesktopDeps, DesktopResult } from './desktop-types'

const PREFIX = 'v10'
const IV = Buffer.alloc(16, ' ')
const HOST_HASH_BYTES = 32

/**
 * Chromium macOS scheme: "v10" prefix, AES-128-CBC, key = PBKDF2-SHA1(password, "saltysalt", 1003, 16),
 * IV of 16 spaces. Databases at meta version 24 or later prefix the plaintext with a 32-byte SHA-256 host hash.
 * Returns null on any error, including a result that is not printable ASCII (wrong password).
 */
export function decryptChromiumCookie(encrypted: Buffer, password: string, metaVersion: number): string | null {
  try {
    if (encrypted.length <= PREFIX.length || encrypted.subarray(0, PREFIX.length).toString('latin1') !== PREFIX) return null
    const key = pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
    const decipher = createDecipheriv('aes-128-cbc', key, IV)
    let plain = Buffer.concat([decipher.update(encrypted.subarray(PREFIX.length)), decipher.final()])
    if (metaVersion >= 24) {
      if (plain.length < HOST_HASH_BYTES) return null
      plain = plain.subarray(HOST_HASH_BYTES)
    }
    const text = plain.toString('utf8')
    // a wrong key can still pass the padding check: real cookie values are printable ASCII
    return /^[\x20-\x7e]+$/.test(text) ? text : null
  } catch {
    return null
  }
}

function findCookieFile(deps: DesktopDeps): string | null {
  for (const dir of slackDataDirs(deps.homeDir)) {
    for (const candidate of [path.join(dir, 'Cookies'), path.join(dir, 'Default', 'Cookies')]) {
      if (deps.fs.existsSync(candidate)) return candidate
    }
  }
  return null
}

interface CookieRow {
  readonly encrypted_value: Buffer | null
  readonly value: string | null
}

function readRow(db: Database.Database): { readonly row: CookieRow | undefined; readonly metaVersion: number } {
  const meta = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as { value: unknown } | undefined
  const metaVersion = meta ? Number(meta.value) || 0 : 0
  const row = db
    .prepare(
      "SELECT encrypted_value, value FROM cookies WHERE name = 'd' AND host_key IN ('.slack.com', 'slack.com') ORDER BY length(encrypted_value) DESC LIMIT 1",
    )
    .get() as CookieRow | undefined
  return { row, metaVersion }
}

/** Returns the raw (not normalized) d cookie value. Never logs values. */
export async function readDesktopCookie(deps: DesktopDeps): Promise<DesktopResult<string>> {
  if (deps.platform !== 'darwin') return { ok: false, failure: 'unsupported_host' }
  const source = findCookieFile(deps)
  if (!source) return { ok: false, failure: 'not_installed' }

  let tempDir: string | null = null
  let db: Database.Database | null = null
  try {
    tempDir = deps.fs.mkdtempSync(path.join(deps.tmpDir, 'khipu-slack-cookies-'))
    const copy = path.join(tempDir, 'Cookies')
    deps.fs.copyFileSync(source, copy)
    for (const suffix of ['-wal', '-journal']) {
      if (deps.fs.existsSync(source + suffix)) deps.fs.copyFileSync(source + suffix, copy + suffix)
    }
    db = deps.openSqlite(copy)
    const { row, metaVersion } = readRow(db)
    if (!row) return { ok: false, failure: 'cookie_unreadable' }
    if (typeof row.value === 'string' && row.value !== '') return { ok: true, value: row.value }
    if (!row.encrypted_value || row.encrypted_value.length === 0) return { ok: false, failure: 'cookie_unreadable' }

    const password = await deps.keychainPassword()
    if (password === null) return { ok: false, failure: 'keychain_denied' }
    const decrypted = decryptChromiumCookie(Buffer.from(row.encrypted_value), password, metaVersion)
    if (!decrypted) return { ok: false, failure: 'cookie_unreadable' }
    return { ok: true, value: decrypted }
  } catch {
    return { ok: false, failure: 'cookie_unreadable' }
  } finally {
    try {
      db?.close()
    } catch {
      // already closed
    }
    if (tempDir) deps.fs.rmSync(tempDir, { recursive: true, force: true })
  }
}
