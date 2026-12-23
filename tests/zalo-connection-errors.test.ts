import { EventEmitter } from 'events'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

/**
 * A Zalo socket failure must fail one sync cycle, never the whole process.
 * The fake listener is a real EventEmitter, like zca-js's own: emitting 'error'
 * with no handler throws, which is what used to stop the daemon. zca-js, the
 * session file and the network are never touched.
 */
const zca = vi.hoisted(() => ({ login: vi.fn() }))
vi.mock('zca-js', () => ({
  Zalo: class {
    login = zca.login
  },
}))
vi.mock('../src/platforms/zalo/session', () => ({
  resolveSessionPath: () => '/nonexistent/zalo-session.json',
  readSession: () => ({ imei: 'fake', cookie: [], userAgent: 'fake' }),
  writeSession: vi.fn(),
}))

import { createZaloClient, type ZaloClient } from '../src/platforms/zalo/client'
import { createZaloAdapter, runBackfillImpl } from '../src/platforms/zalo/sync'
import { getDb, initDb } from '../src/db'
import { fixFor } from '../src/doctor/sync-log'

const CLOSED_EARLY = 'WebSocket was closed before the connection was established'

/** The shape `ws` passes to onerror: an event that carries the error, not an Error. */
const socketError = (error: Error) => ({ type: 'error', error, message: error.message })

class FakeListener extends EventEmitter {
  constructor(private readonly onStart: (listener: FakeListener) => void) {
    super()
  }
  start(): void {
    this.onStart(this)
  }
  stop(): void {
    // ws reports the aborted handshake on a later tick, after stop() returned.
    if (this.connecting) process.nextTick(() => this.emit('error', socketError(new Error(CLOSED_EARLY))))
    this.connecting = false
  }
  connecting = false
  /** Zalo holds no missed message in these tests. */
  requestOldMessages(): void {
    this.emit('old_messages', [], 0)
  }
  open(): void {
    this.emit('connected')
    this.emit('cipher_key', 'fake-key')
  }
}

const rawMessage = (msgId: string) => ({
  type: 0,
  threadId: 'u-alice',
  isSelf: false,
  data: { msgId, uidFrom: 'u-alice', dName: 'Alice', ts: '1700000000000', content: 'Hello' },
})

function useListener(onStart: (listener: FakeListener) => void): void {
  zca.login.mockResolvedValueOnce({
    listener: new FakeListener(onStart),
    getAllFriends: async () => [], getAliasList: async () => ({ items: [] }),
    getUserInfo: async () => ({}),
  })
}

async function clientWith(onStart: (listener: FakeListener) => void): Promise<ZaloClient> {
  useListener(onStart)
  return createZaloClient()
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve))
const storedIds = () =>
  (getDb().prepare('SELECT external_id FROM messages ORDER BY external_id').all() as { external_id: string }[]).map(
    (r) => r.external_id,
  )

describe('Zalo connection errors', () => {
  let errorLog: ReturnType<typeof vi.spyOn>
  beforeEach(() => {
    initDb(':memory:')
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'log').mockImplementation(() => {})
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('fails the cycle when the socket never opened, and survives the late abort error', async () => {
    const client = await clientWith((l) => { l.connecting = true })
    await expect(runBackfillImpl(client, 'default', 0)).rejects.toThrow('Zalo connection did not open')
    // An unhandled 'error' event here would fail the whole vitest run.
    await nextTurn()
  })

  it('fails the cycle with the cause when the socket errors, instead of throwing out of the event', async () => {
    const unreachable = Object.assign(new AggregateError([], ''), { code: 'EHOSTUNREACH' })
    const client = await clientWith((l) => { l.emit('error', socketError(unreachable)) })
    await expect(runBackfillImpl(client, 'default', 0)).rejects.toThrow(/Zalo connection failed \(EHOSTUNREACH\)/)
  })

  it('keeps the messages captured before the connection dropped', async () => {
    const client = await clientWith((l) => {
      l.open()
      l.emit('message', rawMessage('m-1'))
      l.emit('error', socketError(new Error('read ECONNRESET')))
    })
    await expect(runBackfillImpl(client, 'default', 0)).rejects.toThrow('read ECONNRESET')
    expect(storedIds()).toEqual(['m-1'])
  })

  it('logs one unreadable event without its content and goes on capturing', async () => {
    const client = await clientWith((l) => {
      l.open()
      l.emit('error', new SyntaxError('Unexpected token in "private words"'))
      l.emit('message', rawMessage('m-2'))
    })
    await runBackfillImpl(client, 'default', 0)
    expect(storedIds()).toEqual(['m-2'])
    const logged = errorLog.mock.calls.flat().join(' ')
    expect(logged).toContain('SyntaxError')
    expect(logged).not.toContain('private words')
  })

  it('completes normally on a healthy connection, and stopping twice is harmless', async () => {
    const client = await clientWith((l) => { l.open() })
    await expect(runBackfillImpl(client, 'default', 0)).resolves.toBeUndefined()
    await expect(client.stop()).resolves.toBeUndefined()
  })

  it('stopping a client that never started is not a connection failure', async () => {
    const client = await clientWith(() => {})
    await expect(client.stop()).resolves.toBeUndefined()
  })

  it('makes the adapter reject, so the sync point does not move', async () => {
    vi.stubEnv('ZALO_CAPTURE_WINDOW_MS', '0')
    useListener((l) => { l.connecting = true })
    const adapter = createZaloAdapter('default', { name: 'default', fields: {} })
    await expect(adapter.syncIncremental!(getDb(), new Date(0))).rejects.toThrow(/Zalo connection/)
    await nextTurn()
  })
})

describe('Zalo sign-in errors with a saved session', () => {
  const signInError = async (err: unknown): Promise<string> => {
    zca.login.mockRejectedValueOnce(err)
    return createZaloClient().then(() => 'signed in', (e: Error) => e.message)
  }
  const fetchFailed = (code: string) =>
    new TypeError('fetch failed', { cause: Object.assign(new Error(`connect ${code}`), { code }) })
  const doctorFix = (message: string) => fixFor('zalo', message, { agentNodePath: '/node', uid: 501 })

  it.each([
    ['an unreachable host', fetchFailed('EHOSTUNREACH'), 'EHOSTUNREACH'],
    ['a failed fetch with no cause', new TypeError('fetch failed'), 'fetch failed'],
    ['a connection cut while reading', new TypeError('terminated'), 'terminated'],
    ['a timeout', new DOMException('The operation timed out', 'TimeoutError'), 'The operation timed out'],
  ])('keeps the session and gives no advice to remove it after %s', async (_label, err, reason) => {
    const message = await signInError(err)
    expect(message).toContain(`Could not reach Zalo to sign in (${reason})`)
    expect(message).toContain('is kept')
    expect(message).not.toMatch(/rejected|remove/i)
    expect(doctorFix(message)).toBeNull()
  })

  it.each([
    ['Zalo refuses the login', Object.assign(new Error('Login refused'), { name: 'ZcaApiError', code: null })],
    ['the session file is unusable', new TypeError('cookieArr.forEach is not a function')],
  ])('still says to remove the session when %s', async (_label, err) => {
    const message = await signInError(err)
    expect(message).toContain('was rejected')
    expect(doctorFix(message)).toContain('remove /nonexistent/zalo-session.json')
  })
})
