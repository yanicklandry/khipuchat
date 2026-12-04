import { describe, it, expect, beforeEach, vi } from 'vitest'

// zca-js and the session file are both replaced, so no real library is loaded,
// no credential is read and nothing is sent to Zalo (6.1).
const zca = vi.hoisted(() => ({ getUserInfo: vi.fn(), login: vi.fn(), loginQR: vi.fn() }))
vi.mock('zca-js', () => ({
  Zalo: class {
    login = zca.login
    loginQR = zca.loginQR
  },
}))
vi.mock('../src/platforms/zalo/session', () => ({
  resolveSessionPath: () => '/nonexistent/zalo-session.json',
  readSession: () => ({ imei: 'fake', cookie: [], userAgent: 'fake' }),
  writeSession: vi.fn(),
}))

import { parseUserInfo } from '../src/platforms/zalo/user-info'
import { createZaloClient } from '../src/platforms/zalo/client'

describe('parseUserInfo', () => {
  const entry = (userId: unknown, displayName: unknown = 'Display', zaloName: unknown = 'Profile') =>
    ({ userId, displayName, zaloName })
  const parse = (changed: Record<string, unknown>, requested = ['111', '222']) =>
    parseUserInfo({ changed_profiles: changed }, requested)
  const expected = (uid: string) => ({ uid, displayName: 'Display', zaloName: 'Profile' })

  it('accepts bare and suffixed keys', () => {
    expect(parse({ '111': entry('111'), '222_0': entry('222_0') })).toEqual([expected('111'), expected('222')])
  })

  it('prefers a requested userId over the key', () => {
    expect(parse({ '222_0': entry('111') })).toEqual([expected('111')])
  })

  it('falls back to the key when userId is missing, not a string or not requested', () => {
    expect(parse({ '111_0': entry(undefined) })).toEqual([expected('111')])
    expect(parse({ '111_0': entry(111) })).toEqual([expected('111')])
    expect(parse({ '111_0': entry('999') })).toEqual([expected('111')])
  })

  it('drops entries that match no requested uid', () => {
    expect(parse({ '999_0': entry('999'), '222': entry('222') })).toEqual([expected('222')])
  })

  it('returns at most one profile per uid', () => {
    expect(parse({ '111': entry('111'), '111_0': entry('111') })).toEqual([expected('111')])
  })

  it('passes name fields through untrimmed, with non-strings as null', () => {
    expect(parse({ '111': entry('111', '  Lan  ', ''), '222': { userId: '222', displayName: 7 } })).toEqual([
      { uid: '111', displayName: '  Lan  ', zaloName: '' },
      { uid: '222', displayName: null, zaloName: null },
    ])
  })

  it('ignores the unchanged list', () => {
    expect(parseUserInfo({ unchanged_profiles: { '111': entry('111') } }, ['111'])).toEqual([])
    expect(parseUserInfo({ changed_profiles: {}, unchanged_profiles: { '111': 1 } }, ['111'])).toEqual([])
  })

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', 'nope'],
    ['an empty object', {}],
    ['a null list', { changed_profiles: null }],
    ['a string list', { changed_profiles: 'nope' }],
    ['an array list', { changed_profiles: [entry('111')] }],
    ['non-object entries', { changed_profiles: { '111': null, '222': 'Lan' } }],
  ])('returns nothing for %s', (_label, raw) => {
    expect(parseUserInfo(raw, ['111', '222'])).toEqual([])
  })
})

describe('ZaloClient.lookupProfiles', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    zca.login.mockResolvedValue({ getUserInfo: zca.getUserInfo })
  })

  it('requests one batch once through the logged-in session and parses the response', async () => {
    zca.getUserInfo.mockResolvedValue({
      changed_profiles: {
        '111_0': { userId: '111', displayName: 'Lan', zaloName: 'lan.n' },
        '999_0': { userId: '999', displayName: 'Stranger' },
      },
    })
    const client = await createZaloClient()

    await expect(client.lookupProfiles(['111', '222'])).resolves.toEqual([
      { uid: '111', displayName: 'Lan', zaloName: 'lan.n' },
    ])
    expect(zca.getUserInfo.mock.calls).toEqual([[['111', '222']]])
    expect(zca.login).toHaveBeenCalledTimes(1)
    expect(zca.loginQR).not.toHaveBeenCalled()
  })

  it('surfaces transport errors without retrying', async () => {
    const failure = new Error('rate limited')
    zca.getUserInfo.mockRejectedValue(failure)
    const client = await createZaloClient()

    await expect(client.lookupProfiles(['111'])).rejects.toBe(failure)
    expect(zca.getUserInfo).toHaveBeenCalledTimes(1)
  })
})
