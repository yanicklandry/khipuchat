import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  describeDesktopFailure,
  readDesktopTokens,
  slackDataDirs,
  type DesktopDeps,
} from '../src/platforms/slack/login/desktop-tokens'

let home: string

function deps(platform: NodeJS.Platform = 'darwin'): DesktopDeps {
  return {
    platform,
    homeDir: home,
    fs,
    tmpDir: home,
    keychainPassword: async () => {
      throw new Error('keychain must not be used for tokens')
    },
    openSqlite: () => {
      throw new Error('sqlite must not be used for tokens')
    },
  }
}

function leveldbDir(dataDir: string): string {
  const dir = path.join(dataDir, 'Local Storage', 'leveldb')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-desktop-home-'))
})

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
})

describe('slackDataDirs', () => {
  it('lists the direct-download and App Store directories', () => {
    expect(slackDataDirs('/h')).toEqual([
      path.join('/h', 'Library', 'Application Support', 'Slack'),
      path.join('/h', 'Library', 'Containers', 'com.tinyspeck.slackmacgap', 'Data', 'Library', 'Application Support', 'Slack'),
    ])
  })
})

describe('readDesktopTokens', () => {
  it('finds tokens in .log and .ldb files, deduplicated in order', () => {
    const [direct, appStore] = slackDataDirs(home)
    const dir = leveldbDir(direct)
    const binary = Buffer.from([0x00, 0xff, 0x01])
    fs.writeFileSync(
      path.join(dir, '000003.log'),
      Buffer.concat([binary, Buffer.from('"token":"xoxc-1111-2222-fake-aaa","x"'), binary, Buffer.from('xoxc-1111-2222-fake-aaa')]),
    )
    fs.writeFileSync(path.join(dir, '000005.ldb'), Buffer.concat([Buffer.from('xoxc-3333-4444-fake-bbb'), binary]))
    fs.writeFileSync(path.join(dir, 'LOG'), 'xoxc-9999-ignored-file')
    fs.writeFileSync(path.join(leveldbDir(appStore), '000001.log'), 'xoxc-1111-2222-fake-aaa')

    expect(readDesktopTokens(deps())).toEqual({ ok: true, value: ['xoxc-1111-2222-fake-aaa', 'xoxc-3333-4444-fake-bbb'] })
  })

  it('reads the App Store directory alone', () => {
    const [, appStore] = slackDataDirs(home)
    fs.writeFileSync(path.join(leveldbDir(appStore), '000001.log'), 'xoxc-5555-6666-fake-ccc')
    expect(readDesktopTokens(deps())).toEqual({ ok: true, value: ['xoxc-5555-6666-fake-ccc'] })
  })

  it('reports not_installed when no data directory exists', () => {
    expect(readDesktopTokens(deps())).toEqual({ ok: false, failure: 'not_installed' })
  })

  it('reports no_tokens when the directory has none', () => {
    const [direct] = slackDataDirs(home)
    fs.writeFileSync(path.join(leveldbDir(direct), '000003.log'), 'nothing here xoxp-not-a-session')
    expect(readDesktopTokens(deps())).toEqual({ ok: false, failure: 'no_tokens' })
  })

  it('reports unsupported_host off macOS', () => {
    const [direct] = slackDataDirs(home)
    fs.writeFileSync(path.join(leveldbDir(direct), '000003.log'), 'xoxc-1111-2222-fake-aaa')
    expect(readDesktopTokens(deps('linux'))).toEqual({ ok: false, failure: 'unsupported_host' })
  })

  it('describes every failure', () => {
    for (const failure of ['unsupported_host', 'not_installed', 'no_tokens', 'keychain_denied', 'cookie_unreadable'] as const) {
      expect(describeDesktopFailure(failure).length).toBeGreaterThan(10)
    }
  })
})
