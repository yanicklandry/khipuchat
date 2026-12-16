import { agentLabel } from '../src/platforms/facebook/direct/paths'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { agentPlist, parseFacebookCliArgs, runFacebookCli, type FacebookCliDeps } from '../src/platforms/facebook/direct/cli'
import type { AccountRegistry } from '../src/account-registry'

const emptyRegistry: AccountRegistry = { listAccounts: () => [], credentialsFor: () => ({ name: 'default', fields: {} }) }

let base: string
let out: string[]
let err: string[]
function deps(over: Partial<FacebookCliDeps> = {}): FacebookCliDeps {
  return {
    env: { FB_DIRECT_STATE_DIR: base, FBBRIDGE_BIN: '/opt/fbbridge' },
    registry: emptyRegistry,
    exists: (f) => fs.existsSync(f) || f === '/opt/fbbridge',
    run: vi.fn().mockResolvedValue(0),
    now: () => new Date('2026-12-17T00:00:00Z'),
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    ...over,
  }
}
beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'fb-cli-'))
  out = []
  err = []
})
afterEach(() => fs.rmSync(base, { recursive: true, force: true }))

describe('parseFacebookCliArgs', () => {
  it('parses commands and rejects bad options', () => {
    expect(parseFacebookCliArgs(['login', '--cookies', 'c.json', '--account=work'])).toEqual({ kind: 'login', account: 'work', cookies: 'c.json' })
    expect(parseFacebookCliArgs(['login'])).toMatchObject({ kind: 'error' })
    expect(parseFacebookCliArgs(['status', '--x'])).toMatchObject({ kind: 'error' })
    expect(parseFacebookCliArgs(['nope'])).toMatchObject({ kind: 'error' })
    expect(parseFacebookCliArgs([])).toEqual({ kind: 'help' })
  })
})

describe('khipu facebook login', () => {
  it('runs fbbridge login with the account state dir', async () => {
    const cookies = path.join(base, 'c.json')
    fs.writeFileSync(cookies, '{}')
    const d = deps()
    expect(await runFacebookCli(['login', '--cookies', cookies, '--account', 'work'], d)).toBe(0)
    expect(d.run).toHaveBeenCalledWith('/opt/fbbridge', ['login', '--state-dir', path.join(base, 'work'), '--cookies', cookies])
    expect(out.join('\n')).toContain('FACEBOOK_BACKEND=direct')
  })

  it('says how to build fbbridge when it is missing', async () => {
    const d = deps({ exists: () => false })
    expect(await runFacebookCli(['login', '--cookies', 'c.json'], d)).toBe(1)
    expect(err.join('\n')).toContain('tools/fbbridge/build.sh')
    expect(d.run).not.toHaveBeenCalled()
  })

  it('passes a failed exit code through', async () => {
    const cookies = path.join(base, 'c.json')
    fs.writeFileSync(cookies, '{}')
    expect(await runFacebookCli(['login', '--cookies', cookies], deps({ run: vi.fn().mockResolvedValue(3) }))).toBe(3)
  })
})

describe('khipu facebook status', () => {
  it('reports sign-in, state and pending bytes without content', async () => {
    const dir = path.join(base, 'default')
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'cookies.json'), '{"xs":"SECRET"}')
    fs.writeFileSync(path.join(dir, 'status.json'), JSON.stringify({ state: 'checkpoint', updated_at: '2026-12-16T23:00:00Z' }))
    fs.writeFileSync(path.join(dir, 'spool.ndjson'), '{"v":1,"kind":"message","text":"private words"}\n')
    expect(await runFacebookCli(['status'], deps())).toBe(0)
    const text = out.join('\n')
    expect(text).toContain('facebook/default: signed in, bridge checkpoint (60 min ago)')
    expect(text).toContain('bytes waiting for sync')
    expect(text).toContain('khipu facebook login --account default')
    expect(text).not.toContain('SECRET')
    expect(text).not.toContain('private words')
  })
})

describe('agent plist', () => {
  it('runs fbbridge directly with --launchd so SIGTERM reaches it and a needed sign-in is not restarted', () => {
    const plist = agentPlist('com.khipuchat.fbbridge.default', '/opt/fb&co/fbbridge', '/state/dir', '/state/dir/fbbridge.log')
    expect(plist).toContain('<string>/opt/fb&amp;co/fbbridge</string>\n    <string>run</string>\n    <string>--state-dir</string>\n    <string>/state/dir</string>\n    <string>--launchd</string>')
    expect(plist).not.toContain('/bin/sh')
    expect(plist).toContain('<key>SuccessfulExit</key><false/>')
  })

  it('gives distinct labels to accounts whose names differ only in punctuation', () => {
    expect(agentLabel('a_b')).not.toBe(agentLabel('a-b'))
  })
})
