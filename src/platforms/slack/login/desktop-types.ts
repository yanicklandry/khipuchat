/** Shared types and real dependencies for reading the Slack desktop app session on macOS. */
import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import Database from 'better-sqlite3-multiple-ciphers'

export type DesktopFailure = 'unsupported_host' | 'not_installed' | 'no_tokens' | 'keychain_denied' | 'cookie_unreadable'

export type DesktopResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly failure: DesktopFailure }

export interface DesktopDeps {
  readonly platform: NodeJS.Platform
  readonly homeDir: string
  readonly fs: Pick<typeof import('node:fs'), 'existsSync' | 'readdirSync' | 'readFileSync' | 'copyFileSync' | 'mkdtempSync' | 'rmSync'>
  readonly tmpDir: string
  /** The real one runs: security find-generic-password -w -s "Slack Safe Storage" */
  readonly keychainPassword: () => Promise<string | null>
  /** Opens the database read-only. */
  readonly openSqlite: (path: string) => Database.Database
}

export function describeDesktopFailure(failure: DesktopFailure): string {
  switch (failure) {
    case 'unsupported_host':
      return 'desktop import is only supported on macOS'
    case 'not_installed':
      return 'the Slack desktop app data was not found (is the app installed and signed in?)'
    case 'no_tokens':
      return 'no session token was found in the Slack desktop app data'
    case 'keychain_denied':
      return 'access to the "Slack Safe Storage" keychain item was denied or it does not exist'
    case 'cookie_unreadable':
      return 'the Slack desktop session cookie could not be read or decrypted'
  }
}

function readKeychainPassword(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('security', ['find-generic-password', '-w', '-s', 'Slack Safe Storage'], (error, stdout) => {
      if (error) {
        resolve(null)
        return
      }
      const password = String(stdout).replace(/\r?\n$/, '')
      resolve(password === '' ? null : password)
    })
  })
}

/** Real dependencies. Never used by tests. */
export function defaultDesktopDeps(): DesktopDeps {
  return {
    platform: process.platform,
    homeDir: os.homedir(),
    fs,
    tmpDir: os.tmpdir(),
    keychainPassword: readKeychainPassword,
    openSqlite: (path: string) => new Database(path, { readonly: true, fileMustExist: true }),
  }
}
