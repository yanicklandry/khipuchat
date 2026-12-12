import { describe, it, expect } from 'vitest'
import { parseSlackCredentials, fingerprintOf, normalizeCookie, classifySlackError } from '../src/platforms/slack/auth'
import { redactSecrets } from '../src/platforms/slack/redact'
import { compareTs, maxTs, tsToEpochSeconds } from '../src/platforms/slack/ts'

const XOXC = 'xoxc-1111-2222-3333-abcdefabcdef'
const XOXP = 'xoxp-9999-8888-7777-fedcbafedcba'
const COOKIE_RAW = 'xoxd-AbC/dEf+GhI=='

describe('Slack timestamps', () => {
  it('orders close timestamps without float loss', () => {
    expect(compareTs('1700000000.000100', '1700000000.000099')).toBeGreaterThan(0)
    expect(compareTs('1700000000.000001', '1700000000.000010')).toBeLessThan(0)
    expect(compareTs('1700000000.5', '1700000000.500000')).toBe(0)
    expect(compareTs('1699999999.999999', '1700000000.000000')).toBeLessThan(0)
  })
  it('picks the max and treats null as oldest', () => {
    expect(maxTs(null, '1.000002')).toBe('1.000002')
    expect(maxTs('1.000003', null)).toBe('1.000003')
    expect(maxTs('1.000003', '1.000020')).toBe('1.000020')
  })
  it('converts to epoch seconds', () => {
    expect(tsToEpochSeconds('1700000000.999999')).toBe(1700000000)
  })
})

describe('parseSlackCredentials', () => {
  it('selects the session backend for xoxc with a cookie', () => {
    const r = parseSlackCredentials({ SLACK_USER_TOKEN: XOXC, SLACK_COOKIE: COOKIE_RAW })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.credentials.backend).toBe('session')
    expect(r.credentials.cookie).toBe(encodeURIComponent(COOKIE_RAW))
  })
  it('reports a missing cookie for xoxc without one', () => {
    const r = parseSlackCredentials({ SLACK_USER_TOKEN: XOXC })
    expect(r).toMatchObject({ ok: false, problem: 'missing_cookie' })
    if (!r.ok) expect(r.message).not.toContain(XOXC)
  })
  it('selects the app backend for xoxp without a cookie', () => {
    const r = parseSlackCredentials({ SLACK_USER_TOKEN: XOXP })
    expect(r).toMatchObject({ ok: true, credentials: { backend: 'app', cookie: null } })
  })
  it('reports a missing token', () => {
    expect(parseSlackCredentials({})).toMatchObject({ ok: false, problem: 'missing_token' })
    expect(parseSlackCredentials({ SLACK_USER_TOKEN: '  ' })).toMatchObject({ ok: false, problem: 'missing_token' })
  })
  it('rejects other prefixes without echoing the token', () => {
    const bot = 'xoxb-123-456-secretsecret'
    const r = parseSlackCredentials({ SLACK_USER_TOKEN: bot })
    expect(r).toMatchObject({ ok: false, problem: 'unsupported_token' })
    if (!r.ok) expect(r.message).not.toContain('secretsecret')
    const other = parseSlackCredentials({ SLACK_USER_TOKEN: 'hunter2-plain' })
    expect(other).toMatchObject({ ok: false, problem: 'unsupported_token' })
    if (!other.ok) expect(other.message).not.toContain('hunter2')
  })
})

describe('normalizeCookie and fingerprintOf', () => {
  it('strips d= and encodes a raw value once', () => {
    expect(normalizeCookie(` d=${COOKIE_RAW}; Path=/ `)).toBe(encodeURIComponent(COOKIE_RAW))
    const encoded = encodeURIComponent(COOKIE_RAW)
    expect(normalizeCookie(encoded)).toBe(encoded)
  })
  it('is stable, short and secret free', () => {
    const a = fingerprintOf(XOXC, 'cookie')
    expect(a).toBe(fingerprintOf(XOXC, 'cookie'))
    expect(a).toMatch(/^[0-9a-f]{12}$/)
    expect(a).not.toBe(fingerprintOf(XOXC, 'other'))
    expect(XOXC).not.toContain(a)
  })
})

describe('classifySlackError', () => {
  it.each(['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'])('%s is auth', (code) => {
    expect(classifySlackError(code)).toBe('auth')
  })
  it.each(['enterprise_is_restricted', 'team_access_not_granted', 'org_login_required'])('%s is restricted', (code) => {
    expect(classifySlackError(code)).toBe('restricted')
  })
  it.each(['channel_not_found', 'not_in_channel', 'missing_scope', 'is_archived'])('%s is conversation', (code) => {
    expect(classifySlackError(code)).toBe('conversation')
  })
  it('maps anything else to api', () => {
    expect(classifySlackError('fatal_error')).toBe('api')
  })
})

describe('redactSecrets', () => {
  it('removes exact secrets, their encoded forms and any xox token', () => {
    const cookie = encodeURIComponent(COOKIE_RAW)
    const text = `failed with ${XOXC} and d=${cookie} raw ${COOKIE_RAW} other xoxp-1-2-3 done`
    const out = redactSecrets(text, [XOXC, cookie])
    expect(out).not.toContain(XOXC)
    expect(out).not.toContain(cookie)
    expect(out).not.toContain(COOKIE_RAW)
    expect(out).not.toContain('xoxp-1-2-3')
    expect(out).toContain('[redacted]')
    expect(out).toContain('done')
  })
})
