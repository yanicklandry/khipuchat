import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto'
import Database from 'better-sqlite3-multiple-ciphers'
import { decryptChromiumCookie, readDesktopCookie } from '../src/platforms/slack/login/desktop-cookie'
import { slackDataDirs, type DesktopDeps } from '../src/platforms/slack/login/desktop-tokens'

const PASSWORD = 'fake-safe-storage-password'
const COOKIE = 'xoxd-fake%2Bcookie%2Fvalue%3D'

function encrypt(plain: Buffer, password: string): Buffer {
  const key = pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
  return Buffer.concat([Buffer.from('v10'), cipher.update(plain), cipher.final()])
}

function encryptedFor(metaVersion: number, value: string, password = PASSWORD): Buffer {
  const plain = Buffer.from(value, 'utf8')
  return encrypt(metaVersion >= 24 ? Buffer.concat([randomBytes(32), plain]) : plain, password)
}

let home: string
let tmpDir: string
let password: string | null
let keychainCalls: number

function deps(platform: NodeJS.Platform = 'darwin'): DesktopDeps {
  return {
    platform,
    homeDir: home,
    fs,
    tmpDir,
    keychainPassword: async () => {
      keychainCalls++
      return password
    },
    openSqlite: (p: string) => new Database(p, { readonly: true, fileMustExist: true }),
  }
}

function writeCookieDb(file: string, metaVersion: number | null, rows: ReadonlyArray<{ host: string; name: string; value: string; encrypted: Buffer }>): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new Database(file)
  db.exec('CREATE TABLE meta (key TEXT, value TEXT); CREATE TABLE cookies (host_key TEXT, name TEXT, value TEXT, encrypted_value BLOB)')
  if (metaVersion !== null) db.prepare("INSERT INTO meta (key, value) VALUES ('version', ?)").run(String(metaVersion))
  const insert = db.prepare('INSERT INTO cookies (host_key, name, value, encrypted_value) VALUES (?, ?, ?, ?)')
  for (const row of rows) insert.run(row.host, row.name, row.value, row.encrypted)
  db.close()
}

function cookieFile(): string {
  return path.join(slackDataDirs(home)[0], 'Cookies')
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-cookie-home-'))
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-cookie-tmp-'))
  password = PASSWORD
  keychainCalls = 0
})

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

describe('decryptChromiumCookie', () => {
  it('decrypts meta version 23 and 24 values', () => {
    expect(decryptChromiumCookie(encryptedFor(23, COOKIE), PASSWORD, 23)).toBe(COOKIE)
    expect(decryptChromiumCookie(encryptedFor(24, COOKIE), PASSWORD, 24)).toBe(COOKIE)
  })

  it('returns null without the v10 prefix or with a wrong password', () => {
    expect(decryptChromiumCookie(encryptedFor(23, COOKIE).subarray(3), PASSWORD, 23)).toBeNull()
    expect(decryptChromiumCookie(encryptedFor(23, COOKIE), 'wrong-password', 23)).toBeNull()
  })
})

describe('readDesktopCookie', () => {
  for (const version of [23, 24]) {
    it(`reads and decrypts the d cookie (meta version ${version}) and removes the temp copy`, async () => {
      writeCookieDb(cookieFile(), version, [
        { host: '.example.com', name: 'd', value: '', encrypted: encryptedFor(version, 'xoxd-other-site-fake') },
        { host: '.slack.com', name: 'x', value: '', encrypted: encryptedFor(version, 'not-the-d-cookie') },
        { host: '.slack.com', name: 'd', value: '', encrypted: encryptedFor(version, COOKIE) },
      ])
      expect(await readDesktopCookie(deps())).toEqual({ ok: true, value: COOKIE })
      expect(fs.readdirSync(tmpDir)).toEqual([])
    })
  }

  it('finds the cookie store under Default/ in the App Store directory', async () => {
    writeCookieDb(path.join(slackDataDirs(home)[1], 'Default', 'Cookies'), 24, [
      { host: 'slack.com', name: 'd', value: '', encrypted: encryptedFor(24, COOKIE) },
    ])
    expect(await readDesktopCookie(deps())).toEqual({ ok: true, value: COOKIE })
  })

  it('uses a plain value without asking the keychain', async () => {
    writeCookieDb(cookieFile(), null, [{ host: '.slack.com', name: 'd', value: 'xoxd-plain-fake', encrypted: Buffer.alloc(0) }])
    expect(await readDesktopCookie(deps())).toEqual({ ok: true, value: 'xoxd-plain-fake' })
    expect(keychainCalls).toBe(0)
  })

  it('reports keychain_denied when the password is unavailable', async () => {
    writeCookieDb(cookieFile(), 24, [{ host: '.slack.com', name: 'd', value: '', encrypted: encryptedFor(24, COOKIE) }])
    password = null
    expect(await readDesktopCookie(deps())).toEqual({ ok: false, failure: 'keychain_denied' })
    expect(fs.readdirSync(tmpDir)).toEqual([])
  })

  it('reports cookie_unreadable with a wrong password', async () => {
    writeCookieDb(cookieFile(), 23, [{ host: '.slack.com', name: 'd', value: '', encrypted: encryptedFor(23, COOKIE) }])
    password = 'wrong-password'
    expect(await readDesktopCookie(deps())).toEqual({ ok: false, failure: 'cookie_unreadable' })
    expect(fs.readdirSync(tmpDir)).toEqual([])
  })

  it('reports cookie_unreadable for a corrupt database', async () => {
    fs.mkdirSync(path.dirname(cookieFile()), { recursive: true })
    fs.writeFileSync(cookieFile(), 'not a sqlite database at all, just text padding '.repeat(20))
    expect(await readDesktopCookie(deps())).toEqual({ ok: false, failure: 'cookie_unreadable' })
    expect(fs.readdirSync(tmpDir)).toEqual([])
  })

  it('reports not_installed without a cookie store and unsupported_host off macOS', async () => {
    expect(await readDesktopCookie(deps())).toEqual({ ok: false, failure: 'not_installed' })
    writeCookieDb(cookieFile(), 24, [{ host: '.slack.com', name: 'd', value: '', encrypted: encryptedFor(24, COOKIE) }])
    expect(await readDesktopCookie(deps('linux'))).toEqual({ ok: false, failure: 'unsupported_host' })
    expect(keychainCalls).toBe(0)
  })
})
