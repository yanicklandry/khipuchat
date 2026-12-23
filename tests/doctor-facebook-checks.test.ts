import { describe, it, expect } from 'vitest'
import { checkFacebookDirect, FB_STATUS_STALE_MS, type FacebookAccountFacts } from '../src/doctor/facebook-checks'

const NOW = new Date('2026-12-17T12:00:00Z')
const account = (over: Partial<FacebookAccountFacts> = {}): FacebookAccountFacts => ({
  account: 'default',
  stateDir: '/state/default',
  signedIn: true,
  status: { state: 'running', updatedAt: new Date(NOW.getTime() - 60_000), e2ee: true },
  agentLabel: 'com.khipuchat.fbbridge.default',
  ...over,
})
const facts = (accounts: FacebookAccountFacts[], built = true) => ({ backend: 'direct' as const, binary: '/repo/tools/fbbridge/bin/fbbridge', built, listed: true, accounts, now: NOW })

describe('checkFacebookDirect', () => {
  it('says nothing on the Beeper backend', () => {
    expect(checkFacebookDirect({ ...facts([account()]), backend: 'beeper' })).toEqual([])
  })

  it('is ok when running with encrypted chats, info without them', () => {
    expect(checkFacebookDirect(facts([account()]))).toEqual([
      { status: 'ok', check: 'facebook', subject: 'facebook/default', message: 'fbbridge running, encrypted chats included' },
    ])
    const [f] = checkFacebookDirect(facts([account({ status: { state: 'running', updatedAt: NOW, e2ee: false } })]))
    expect(f).toMatchObject({ status: 'info', fix: expect.stringContaining('khipu facebook login --account default') })
  })

  it('errors when the bridge is not built or the account is not signed in', () => {
    const out = checkFacebookDirect(facts([account({ signedIn: false })], false))
    expect(out[0]).toMatchObject({ status: 'error', message: expect.stringContaining('not built'), fix: expect.stringContaining('build.sh') })
    expect(out[1]).toMatchObject({ status: 'error', subject: 'facebook/default', message: 'not signed in to Messenger' })
  })

  it('warns when khipu.config.json does not list facebook', () => {
    const out = checkFacebookDirect({ ...facts([account()]), listed: false })
    expect(out[0]).toMatchObject({ status: 'warn', message: expect.stringContaining('does not list facebook'), fix: expect.stringContaining('"facebook": [{ "name": "default" }]') })
    expect(out).toHaveLength(2)
  })

  it('errors for checkpoint and logged-out with the sign-in fix', () => {
    for (const state of ['checkpoint', 'logged_out']) {
      const [f] = checkFacebookDirect(facts([account({ status: { state, updatedAt: NOW, e2ee: true } })]))
      expect(f).toMatchObject({ status: 'error', fix: expect.stringContaining('facebook.com') })
    }
  })

  it('warns when never run, stopped, errored or stale while running', () => {
    const never = checkFacebookDirect(facts([account({ status: null })]))[0]!
    expect(never).toMatchObject({ status: 'warn', message: expect.stringContaining('never run'), fix: expect.stringContaining('launchctl bootstrap') })
    for (const state of ['stopped', 'error']) {
      expect(checkFacebookDirect(facts([account({ status: { state, updatedAt: NOW, e2ee: false } })]))[0]).toMatchObject({ status: 'warn', fix: expect.stringContaining('kickstart') })
    }
    const stale = checkFacebookDirect(facts([account({ status: { state: 'running', updatedAt: new Date(NOW.getTime() - FB_STATUS_STALE_MS - 60_000), e2ee: true } })]))[0]!
    expect(stale).toMatchObject({ status: 'warn', message: expect.stringContaining('31 min old') })
  })

  it('never prints the status message text from the bridge', () => {
    const out = checkFacebookDirect(facts([account({ status: { state: 'error', message: 'secret-ish detail', updatedAt: NOW, e2ee: false } })]))
    expect(JSON.stringify(out)).not.toContain('secret-ish')
  })
})
