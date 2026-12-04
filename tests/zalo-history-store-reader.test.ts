import { describe, it, expect } from 'vitest'
import { createStoreReader, CALL } from '../src/platforms/zalo/history/store-reader'
import type { CdpSession } from '../src/platforms/zalo/history/cdp'
import { PROBE, PROBE_MARK, READ_FNS, STORE_WAIT, classifyProbe, formatStoreWait, type ProbeAnswer } from '../src/platforms/zalo/history/store-probe'
import type { AttachCause, Result } from '../src/platforms/zalo/history/types'
import { createWebpack4Page } from './fixtures/webpack4-page'

type Answer = Result<unknown> | (() => Result<unknown>)

/** Fake session: answers by the call marker embedded in each expression. */
function fakeSession(answers: Partial<Record<keyof typeof CALL, Answer | Answer[]>>) {
  const seen: string[] = []
  const queues = new Map<string, Answer[]>()
  for (const [k, v] of Object.entries(answers)) queues.set(k, Array.isArray(v) ? [...v] : [v as Answer])
  const session: CdpSession = {
    async evaluate<T>(expression: string): Promise<Result<T>> {
      const key = (Object.keys(CALL) as Array<keyof typeof CALL>).find((k) => expression.includes(CALL[k]))
      if (!key) throw new Error('unknown expression')
      seen.push(expression)
      const q = queues.get(key) ?? []
      const a = q.length > 1 ? q.shift()! : q[0]
      if (!a) throw new Error(`no answer for ${key}`)
      return (typeof a === 'function' ? a() : a) as Result<T>
    },
    onClose() {},
    close() {},
  }
  return { session, seen }
}

const ok = <T>(value: T): Result<T> => ({ ok: true, value })
const fast = { sleep: async () => {}, readyTries: 3 }

const GOOD_ROW = {
  msgId: '8481248414744', cliMsgId: '1794483366795', fromUid: '1017560865672061899', toUid: '1017560865672061899',
  sendDttm: '1794483366878', serverTime: '1794483366900', msgType: 1, message: 'hello', dName: 'Linh',
}

describe('probeStore', () => {
  it('succeeds when the store and all read functions exist', async () => {
    const { session } = fakeSession({ probe: ok({ jsonp: true, store: true, missing: [] }) })
    expect(await createStoreReader(session, '26.11.10', fast).probeStore()).toEqual({ ok: true, value: true })
  })

  it('reports unrecognised shape naming the missing pieces and the Zalo version', async () => {
    const { session } = fakeSession({ probe: ok({ jsonp: true, store: true, missing: ['getConversations'] }) })
    expect(await createStoreReader(session, '27.1.0', fast).probeStore()).toEqual({
      ok: false,
      error: { kind: 'shape_unrecognised', step: 'shape', detail: 'missing store functions: getConversations', zaloVersion: '27.1.0' },
    })
  })

  it('retries while the renderer is still loading, then fails when the store module never resolves', async () => {
    const { session, seen } = fakeSession({ probe: ok({ jsonp: false, store: false, missing: [] }) })
    const r = await createStoreReader(session, '26.11.10', fast).probeStore()
    expect(r).toMatchObject({ ok: false, error: { kind: 'shape_unrecognised', detail: expect.stringMatching(/XS0u|webpackJsonp/) } })
    expect(seen.length).toBe(3)
  })
})

describe('getMe', () => {
  it('returns the logged-in user', async () => {
    const { session } = fakeSession({ me: ok({ uid: '283886062958706980', name: 'Yanick' }) })
    expect(await createStoreReader(session, null, fast).getMe()).toEqual(ok({ uid: '283886062958706980', name: 'Yanick' }))
  })

  it('polls until the uid appears', async () => {
    const { session } = fakeSession({ me: [ok({ uid: '', name: '' }), ok({ uid: '42', name: 'Y' })] })
    expect(await createStoreReader(session, null, fast).getMe()).toEqual(ok({ uid: '42', name: 'Y' }))
  })

  it('returns null (not logged in) when the uid stays empty', async () => {
    const { session } = fakeSession({ me: ok({ uid: '', name: '' }) })
    expect(await createStoreReader(session, null, fast).getMe()).toEqual(ok(null))
  })
})

describe('getMe when logged out', () => {
  it('checks the uid before calling getMe(), so a logged-out store is not_logged_in, not a shape error', async () => {
    const { session, seen } = fakeSession({ me: ok({ uid: '', name: '' }) })
    expect(await createStoreReader(session, null, fast).getMe()).toEqual(ok(null))
    const expr = seen[0]!
    expect(expr.indexOf('getUserId()')).toBeLessThan(expr.indexOf('getMe()'))
    expect(expr).toMatch(/if \(!uid\) return/)
  })
})

describe('listConversations', () => {
  it('returns validated conversations', async () => {
    const convs = [
      { uid: '1017560865672061899', name: 'Linh', isGroup: false, isOfficialAccount: false },
      { uid: 'g99', name: 'Team', isGroup: true, isOfficialAccount: false },
    ]
    const { session } = fakeSession({ conversations: ok(convs) })
    expect(await createStoreReader(session, null, fast).listConversations()).toEqual(ok(convs))
  })

  it('never invents a name: the renderer expression falls back to an empty string, not the uid', async () => {
    const { session, seen } = fakeSession({ conversations: ok([{ uid: '42', name: '', isGroup: false, isOfficialAccount: false }]) })
    expect(await createStoreReader(session, null, fast).listConversations())
      .toEqual(ok([{ uid: '42', name: '', isGroup: false, isOfficialAccount: false }]))
    expect(seen[0]).toMatch(/c\.username \|\| ''/)
  })

  it('rejects a malformed conversation as unrecognised shape', async () => {
    const { session } = fakeSession({ conversations: ok([{ uid: 5, name: 'x', isGroup: false, isOfficialAccount: false }]) })
    expect(await createStoreReader(session, '26.11.10', fast).listConversations())
      .toMatchObject({ ok: false, error: { kind: 'shape_unrecognised', detail: expect.stringMatching(/conversation/) } })
  })
})

describe('getMessagePage', () => {
  it('returns validated rows and passes uid, limit, and cursor into the renderer call', async () => {
    const { session, seen } = fakeSession({ page: ok([GOOD_ROW]) })
    const r = await createStoreReader(session, null, fast)
      .getMessagePage('1017560865672061899', { sendDttm: '1794483366878', msgId: '8481248414744' }, 500)
    expect(r).toEqual(ok([GOOD_ROW]))
    expect(seen[0]).toContain('"1017560865672061899"')
    expect(seen[0]).toContain('"sendDttm":"1794483366878"')
    expect(seen[0]).toContain('500')
  })

  it('normalizes numeric ids to strings and missing optional fields to null', async () => {
    const { session } = fakeSession({ page: ok([{ ...GOOD_ROW, msgId: 8481248414744, serverTime: undefined, dName: undefined }]) })
    const r = await createStoreReader(session, null, fast).getMessagePage('u', null, 500)
    expect(r).toEqual(ok([{ ...GOOD_ROW, msgId: '8481248414744', serverTime: null, dName: null }]))
  })

  it('keeps object messages (media/location) as objects', async () => {
    const loc = { ...GOOD_ROW, msgType: 17, message: { title: 'Café', desc: 'HN' } }
    const { session } = fakeSession({ page: ok([loc]) })
    expect(await createStoreReader(session, null, fast).getMessagePage('u', null, 500)).toEqual(ok([loc]))
  })

  it('one malformed row fails the whole page', async () => {
    const { session } = fakeSession({ page: ok([GOOD_ROW, { ...GOOD_ROW, sendDttm: null }]) })
    expect(await createStoreReader(session, '26.11.10', fast).getMessagePage('u', null, 500))
      .toMatchObject({ ok: false, error: { kind: 'shape_unrecognised', detail: expect.stringMatching(/sendDttm/) } })
  })

  it('a null page from Zalo PC is a shape error, never an empty page (end of history)', async () => {
    const { session } = fakeSession({ page: ok(null) })
    expect(await createStoreReader(session, null, fast).getMessagePage('u', null, 500))
      .toMatchObject({ ok: false, error: { kind: 'shape_unrecognised' } })
  })

  it('a timeout stays an attach error instead of blaming the Zalo version', async () => {
    const { session } = fakeSession({ page: { ok: false, error: { kind: 'attach_failed', step: 'attach', message: 'renderer call timed out after 60000ms', cause: 'timeout' } } })
    expect(await createStoreReader(session, null, fast).getMessagePage('u', null, 500))
      .toMatchObject({ ok: false, error: { kind: 'attach_failed', message: expect.stringMatching(/timed out/) } })
  })

  it('maps a renderer exception to unrecognised shape, but passes a lost connection through', async () => {
    const thrown = fakeSession({ page: { ok: false, error: { kind: 'attach_failed', step: 'attach', message: 'TypeError: x is not a function', cause: 'exception' } } })
    expect(await createStoreReader(thrown.session, '26.11.10', fast).getMessagePage('u', null, 500))
      .toMatchObject({ ok: false, error: { kind: 'shape_unrecognised', detail: expect.stringMatching(/TypeError/) } })
    const lost = fakeSession({ page: { ok: false, error: { kind: 'connection_lost', step: 'read', conversationsDone: 0 } } })
    expect(await createStoreReader(lost.session, null, fast).getMessagePage('u', null, 500))
      .toMatchObject({ ok: false, error: { kind: 'connection_lost' } })
  })
})

describe('error causes (review finding 7)', () => {
  it('a CDP protocol error stays an attach error, even with no "timed out" in it', async () => {
    const { session } = fakeSession({ page: { ok: false, error: { kind: 'attach_failed', step: 'attach', message: 'Cannot find context with specified id', cause: 'protocol' } } })
    expect(await createStoreReader(session, null, fast).getMessagePage('u', null, 500))
      .toMatchObject({ ok: false, error: { kind: 'attach_failed', cause: 'protocol' } })
  })

  it('a renderer exception whose text says "timed out" is still a shape error', async () => {
    const { session } = fakeSession({ page: { ok: false, error: { kind: 'attach_failed', step: 'attach', message: 'Error: Request timed out', cause: 'exception' } } })
    expect(await createStoreReader(session, null, fast).getMessagePage('u', null, 500))
      .toMatchObject({ ok: false, error: { kind: 'shape_unrecognised' } })
  })

  it('getMe retries a transient renderer exception while Zalo PC starts up', async () => {
    const boom = { ok: false as const, error: { kind: 'attach_failed' as const, step: 'attach' as const, message: 'TypeError: not ready', cause: 'exception' as const } }
    const { session } = fakeSession({ me: [boom, ok({ uid: '42', name: 'Y' })] })
    expect(await createStoreReader(session, null, fast).getMe()).toEqual(ok({ uid: '42', name: 'Y' }))
  })

  it('probeStore retries a transient protocol error, and reports the last error when it never clears', async () => {
    const lostCtx = { ok: false as const, error: { kind: 'attach_failed' as const, step: 'attach' as const, message: 'Cannot find context', cause: 'protocol' as const } }
    const recovers = fakeSession({ probe: [lostCtx, ok({ jsonp: true, store: true, missing: [] })] })
    expect(await createStoreReader(recovers.session, null, fast).probeStore()).toEqual(ok(true))
    const never = fakeSession({ probe: lostCtx })
    expect(await createStoreReader(never.session, null, fast).probeStore()).toMatchObject({ ok: false, error: { kind: 'attach_failed' } })
    expect(never.seen.length).toBe(3)
  })

  it('a timeout is returned at once, never retried (a hung renderer must not stall for minutes)', async () => {
    const hung = { ok: false as const, error: { kind: 'attach_failed' as const, step: 'attach' as const, message: 'renderer call timed out after 60000ms', cause: 'timeout' as const } }
    const probe = fakeSession({ probe: hung })
    expect(await createStoreReader(probe.session, null, fast).probeStore()).toMatchObject({ ok: false, error: { kind: 'attach_failed', cause: 'timeout' } })
    expect(probe.seen.length).toBe(1)
    const me = fakeSession({ me: hung })
    expect(await createStoreReader(me.session, null, fast).getMe()).toMatchObject({ ok: false, error: { kind: 'attach_failed', cause: 'timeout' } })
    expect(me.seen.length).toBe(1)
  })

  it('an undecodable result is a shape error at once, never retried', async () => {
    const bad = { ok: false as const, error: { kind: 'attach_failed' as const, step: 'attach' as const, message: 'renderer did not return a JSON string', cause: 'decode' as const } }
    const { session, seen } = fakeSession({ me: bad })
    expect(await createStoreReader(session, null, fast).getMe()).toMatchObject({ ok: false, error: { kind: 'shape_unrecognised' } })
    expect(seen.length).toBe(1)
  })

  it('a lost connection is never retried', async () => {
    const lost = { ok: false as const, error: { kind: 'connection_lost' as const, step: 'read' as const, conversationsDone: 0 } }
    const { session, seen } = fakeSession({ me: lost })
    expect(await createStoreReader(session, null, fast).getMe()).toMatchObject({ ok: false, error: { kind: 'connection_lost' } })
    expect(seen.length).toBe(1)
  })
})

describe('read-only guarantee', () => {
  it('never calls network, decryption, or write modules', async () => {
    const { session, seen } = fakeSession({
      probe: ok({ jsonp: true, store: true, missing: [] }),
      me: ok({ uid: '1', name: 'a' }),
      conversations: ok([]),
      page: ok([]),
    })
    const r = createStoreReader(session, null, fast)
    await r.probeStore(); await r.getMe(); await r.listConversations(); await r.getMessagePage('u', null, 5)
    const all = seen.join('\n')
    expect(all).not.toMatch(/fBUP|z0WU|decode|fetch\(|XMLHttpRequest|\.(delete|remove|update|insert|save|send|set|put|clear)\w*\(/i)
  })
})

const answerOf = (page: ReturnType<typeof createWebpack4Page>) => JSON.parse(page.evaluate(PROBE)) as ProbeAnswer
const NOT_BOOTED = { loader: false, loaded: false, missing: [] }
const NOT_LOADED = { loader: true, loaded: false, missing: [] }
const READY = { loader: true, loaded: true, missing: [] }

describe('store check against a webpack 4 page', () => {
  it('adds nothing while webpackJsonp does not exist', () => {
    const page = createWebpack4Page()
    expect(answerOf(page)).toEqual(NOT_BOOTED)
    expect(page.jsonpLength()).toBeNull()
  })

  it('adds no entry to the plain pre-boot array, so boot replays nothing of ours', () => {
    const page = createWebpack4Page()
    page.loadChunk()
    expect(answerOf(page)).toEqual(NOT_BOOTED)
    expect(page.jsonpLength()).toBe(1)
    page.boot()
    expect(page.cachedModules()).toEqual([])
  })

  it('never caches the store module before the app loads it, and turns ready once the app has', () => {
    const page = createWebpack4Page()
    page.boot()
    expect(answerOf(page)).toEqual(NOT_LOADED)
    expect(page.cachedModules()).not.toContain('XS0u')

    page.defineStore({ functions: READ_FNS })
    expect(answerOf(page)).toEqual(NOT_LOADED)
    expect(page.cachedModules()).not.toContain('XS0u')

    page.appRequiresStore()
    expect(answerOf(page)).toEqual(READY)
  })

  it('keeps working on repeated checks: one jsonp entry each, one cached helper, no window property', () => {
    const page = createWebpack4Page()
    page.boot()
    page.defineStore({ functions: READ_FNS })
    page.appRequiresStore()
    const entries = page.jsonpLength()!
    const keys = page.windowKeys()
    for (let i = 0; i < 3; i++) expect(answerOf(page)).toEqual(READY)
    expect(page.jsonpLength()).toBe(entries + 3)
    expect(page.cachedModules().sort()).toEqual(['XS0u', 'khipu-require'])
    expect(page.windowKeys()).toEqual(keys)
  })

  it('stays pending when the app\'s own require of the store failed (cache entry never marked loaded)', () => {
    const page = createWebpack4Page()
    page.boot()
    expect(() => page.appRequiresStore()).toThrow()
    expect(page.cachedModules()).toContain('XS0u')
    expect(answerOf(page)).toEqual(NOT_LOADED)
  })

  it('names the read functions and the default export an app-loaded store lacks', () => {
    const partial = createWebpack4Page()
    partial.boot()
    partial.defineStore({ functions: ['getUserId', 'getMe'] })
    partial.appRequiresStore()
    expect(answerOf(partial)).toEqual({ ...READY, missing: ['getConversations', 'getMessageFromConversationByLimit'] })

    const noDefault = createWebpack4Page()
    noDefault.boot()
    noDefault.defineStore({ defaultExport: false })
    noDefault.appRequiresStore()
    expect(answerOf(noDefault)).toEqual({ ...READY, missing: ['default export'] })
  })

  it('reports a loader without a module cache', () => {
    const expression = `var window = { webpackJsonp: { push: () => ({}) } }; ${PROBE}`
    expect(JSON.parse(createWebpack4Page().evaluate(expression))).toEqual({ ...NOT_LOADED, missing: ['module cache'] })
  })

  it('is marked as the probe call and stays read-only', () => {
    expect(PROBE_MARK).toBe(CALL.probe)
    expect(PROBE.startsWith(PROBE_MARK)).toBe(true)
    expect(PROBE).not.toMatch(/fBUP|z0WU|decode|fetch\(|XMLHttpRequest|\.(delete|remove|update|insert|save|send|set|put|clear)\w*\(/i)
    expect(PROBE).not.toMatch(/\[\["XS0u"\]\]|\[\['XS0u'\]\]|req\(/)
  })
})

describe('classifyProbe', () => {
  const classify = (r: Result<ProbeAnswer>) => classifyProbe(r, '26.11.10')
  const failure = (cause: AttachCause, message: string) =>
    ({ kind: 'attach_failed' as const, step: 'attach' as const, message, cause })
  const shape = (detail: string, zaloVersion: string | null = '26.11.10') =>
    ({ status: 'failed', error: { kind: 'shape_unrecognised', step: 'shape', detail, zaloVersion } })

  it('is ready when the store is loaded and nothing is missing', () => {
    expect(classify(ok(READY))).toEqual({ status: 'ready', value: true })
  })

  it('is pending while the loader has not booted or the store is not loaded', () => {
    expect(classify(ok(NOT_BOOTED))).toEqual({ status: 'pending', note: 'module loader not started' })
    expect(classify(ok(NOT_LOADED))).toEqual({ status: 'pending', note: 'store module not loaded yet' })
  })

  it('fails at once, naming missing pieces and the Zalo version (or null)', () => {
    expect(classify(ok({ ...READY, missing: ['getMe', 'getConversations'] })))
      .toEqual(shape('missing store functions: getMe, getConversations'))
    expect(classify(ok({ ...NOT_LOADED, missing: ['module cache'] }))).toEqual(shape('missing loader pieces: module cache'))
    expect(classifyProbe(ok({ ...READY, missing: ['default export'] }), null))
      .toEqual(shape('missing store functions: default export', null))
  })

  it('fails on an undecodable answer with the reader\'s detail text', () => {
    expect(classify({ ok: false, error: failure('decode', 'renderer returned invalid JSON') }))
      .toEqual(shape('renderer call failed: renderer returned invalid JSON'))
  })

  it('keeps waiting on a renderer exception, without keeping the error', () => {
    expect(classify({ ok: false, error: failure('exception', 'TypeError: not ready') }))
      .toEqual({ status: 'pending', note: 'renderer exception: TypeError: not ready' })
  })

  it('keeps waiting on a protocol error and keeps it for the timeout decision', () => {
    const error = failure('protocol', 'Cannot find context')
    expect(classify({ ok: false, error })).toEqual({ status: 'pending', note: 'protocol error: Cannot find context', error })
  })

  it('stops at once on a hung check or a lost connection', () => {
    const hung = failure('timeout', 'renderer call timed out after 60000ms')
    expect(classify({ ok: false, error: hung })).toEqual({ status: 'failed', error: hung })
    const lost = { kind: 'connection_lost' as const, step: 'read' as const, conversationsDone: 0 }
    expect(classify({ ok: false, error: lost })).toEqual({ status: 'failed', error: lost })
  })
})

describe('store wait policy and progress wording', () => {
  it('waits 180 s, checking every 2 s, with notices at 10 s then every 30 s', () => {
    expect(STORE_WAIT).toEqual({ budgetMs: 180_000, intervalMs: 2_000, firstNoticeMs: 10_000, noticeEveryMs: 30_000 })
  })

  it('words the first line and mentions the first launch after an update', () => {
    expect(formatStoreWait({ elapsedMs: 10_999, maxMs: 180_000, first: true })).toBe(
      'Waiting for Zalo PC to finish loading (10s so far, up to 180s). This can take longer on the first launch after an update.',
    )
  })

  it('words later lines with time waited and maximum, in whole seconds rounded down', () => {
    expect(formatStoreWait({ elapsedMs: 40_500, maxMs: 180_000, first: false }))
      .toBe('Still waiting for Zalo PC to finish loading: 40s of up to 180s.')
  })
})
