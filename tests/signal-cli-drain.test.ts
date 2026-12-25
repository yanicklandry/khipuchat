import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

vi.mock('../src/platforms/signal/cli-client', async (importActual) => {
  const actual = await importActual<typeof import('../src/platforms/signal/cli-client')>()
  return { ...actual, connectSignalCli: vi.fn() }
})
vi.mock('../src/ocr', () => ({ extractText: vi.fn().mockResolvedValue('ocr text') }))

import { initDb, getDb } from '../src/db'
import { parseAccountStatuses } from '../src/doctor/sync-log'
import { connectSignalCli, type SignalCliClient } from '../src/platforms/signal/cli-client'
import { createSignalCliAdapter } from '../src/platforms/signal/cli-sync'
import { BATCH_SIZE, drainReceive } from '../src/platforms/signal/cli-drain'
import { pendingFile, readPending } from '../src/platforms/signal/cli-pending'

// Invented people, ids and texts only.
const REFUSED = 'Receive command cannot be used if messages are already being received.'
const T = 1_700_000_000_000

/** One item of the array signal-cli 0.14.11 answers `receive` with, nulls included. */
function item(n: number, message: string | null = `text ${n}`): Record<string, unknown> {
  return {
    account: '+15550000000',
    envelope: {
      source: '+15550000001', sourceNumber: '+15550000001', sourceUuid: 'u-alice', sourceName: 'Alice Example', sourceDevice: 1,
      timestamp: T + n, serverReceivedTimestamp: T + n, serverDeliveredTimestamp: T + n, isUnidentifiedSender: true,
      dataMessage: { timestamp: T + n, message, expiresInSeconds: 0, viewOnce: false },
    },
  }
}

type Receive = (push: (env: unknown) => void) => unknown
let receive: Receive
let dir: string

function fakeClient(): SignalCliClient {
  const handlers: Array<(env: never) => void> = []
  return {
    async request<T>(method: string): Promise<T> {
      if (method === 'receive') return receive((env) => handlers.forEach((h) => h(env as never))) as T
      return (method === 'listAccounts' ? [{ number: '+15550000000' }] : []) as T
    },
    onReceive: (h) => { handlers.push(h as never) },
    close: () => {},
  }
}

const adapter = () => createSignalCliAdapter('default', { name: 'default', fields: {} })
const texts = (): unknown[] => getDb().prepare('SELECT text FROM messages ORDER BY external_id').pluck().all()
const waiting = (): string => pendingFile(path.join(dir, 'a.db'), 'default')!

/** Makes the archive refuse one text, as a constraint or a full disk would. */
function refuseText(text: string): void {
  getDb().exec(`CREATE TRIGGER refuse BEFORE INSERT ON messages WHEN NEW.text = '${text}' BEGIN SELECT RAISE(ABORT, 'refused by test'); END`)
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sig-drain-'))
  initDb(path.join(dir, 'a.db'))
  receive = () => []
  vi.mocked(connectSignalCli).mockImplementation(async () => ({ ok: true, client: fakeClient() }))
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  getDb().close()
  fs.rmSync(dir, { recursive: true, force: true })
  vi.restoreAllMocks()
})

describe('a refused or failed receive', () => {
  it('fails the sync and names the daemon option and the importer', async () => {
    receive = () => { throw new Error(REFUSED) }
    await expect(adapter().syncIncremental!(getDb(), new Date(T))).rejects.toThrow(/--receive-mode=manual.*khipu import signal-daemon-log/)
  })

  it('gives one line, so khipu doctor reads it from the daemon log', async () => {
    receive = () => { throw new Error(REFUSED) }
    const err = await adapter().syncIncremental!(getDb(), new Date(T)).then(() => null, (e: Error) => e)
    const status = parseAccountStatuses(`[signal/default] error: ${err!.message}\n`).get('signal/default')
    expect(status).toMatchObject({ kind: 'error', message: expect.stringContaining('--receive-mode=manual') })
    // doctor prints the first 300 characters.
    expect(err!.message.slice(0, 300)).toContain('khipu import signal-daemon-log')
  })

  it('does not blame the receive mode for another failure', async () => {
    receive = () => { throw new Error('Error while receiving messages: connection\nreset') }
    const err = await adapter().syncIncremental!(getDb(), new Date(T)).then(() => null, (e: Error) => e)
    expect(err!.message).toContain('connection reset')
    expect(err!.message).not.toContain('--receive-mode')
  })

  it('still stores what the daemon pushed before it refused', async () => {
    receive = (push) => { push(item(1)['envelope']); throw new Error(REFUSED) }
    await expect(adapter().syncIncremental!(getDb(), new Date(T))).rejects.toThrow(/manual/)
    expect(texts()).toEqual(['text 1'])
  })

  it('fails on an answer that is not a list, and keeps it', async () => {
    receive = () => ({ messages: [item(1)] })
    await expect(adapter().syncIncremental!(getDb(), new Date(T))).rejects.toThrow(/unexpected answer/)
    expect(readPending(waiting())).toEqual([{ messages: [item(1)] }])
  })
})

describe('manual receive mode', () => {
  it('stores the messages of the inline answer', async () => {
    receive = () => [
      item(1),
      {
        account: '+15550000000',
        envelope: {
          source: '+15550000000', sourceNumber: '+15550000000', sourceUuid: 'u-me', sourceName: 'Me Example', timestamp: T + 2,
          syncMessage: { sentMessage: { destination: '+15550000001', destinationNumber: '+15550000001', destinationUuid: 'u-alice', timestamp: T + 2, message: 'my answer' } },
        },
      },
    ]
    await adapter().syncIncremental!(getDb(), new Date(T))
    const rows = getDb().prepare('SELECT m.external_id, m.is_sender, c.external_id AS chat FROM messages m JOIN chats c ON c.id = m.chat_id ORDER BY m.timestamp').all()
    expect(rows).toEqual([
      { external_id: `u-alice.${T + 1}`, is_sender: 0, chat: 'u-alice' },
      { external_id: `self.${T + 2}`, is_sender: 1, chat: 'u-alice' },
    ])
  })

  it('ignores a notice that has an exception and no envelope', async () => {
    receive = () => [{ account: '+15550000000', exception: { message: 'x', type: 'y' } }, item(1)]
    await adapter().syncIncremental!(getDb(), new Date(T))
    expect(texts()).toEqual(['text 1'])
  })

  it('stores nothing and succeeds for the empty answers', async () => {
    const store = vi.fn(() => true)
    for (const answer of [[], {}, null, undefined]) {
      receive = () => answer
      expect(await drainReceive(fakeClient(), 1, store)).toBeNull()
    }
    expect(store).not.toHaveBeenCalled()
  })

  it('stores a full batch before it asks for the next one', async () => {
    const batches = [Array.from({ length: BATCH_SIZE }, (_, i) => item(i)), [item(BATCH_SIZE)]]
    const storedWhenAsked: number[] = []
    receive = () => { storedWhenAsked.push(texts().length); return batches.shift() }
    await adapter().syncIncremental!(getDb(), new Date(T))
    expect(storedWhenAsked).toEqual([0, BATCH_SIZE])
    expect(texts()).toHaveLength(BATCH_SIZE + 1)
  })

  it('takes no more when a batch could not be stored', async () => {
    const batch = Array.from({ length: BATCH_SIZE }, (_, i) => item(i))
    refuseText('text 7')
    const asked = vi.fn(() => batch)
    receive = asked
    await expect(adapter().syncIncremental!(getDb(), new Date(T))).rejects.toThrow(/1 received message\(s\) could not be stored/)
    expect(asked).toHaveBeenCalledTimes(1)
    expect(readPending(waiting())).toEqual([item(7)])
  })

  it('creates no chat for a typing notice or a receipt', async () => {
    const source = { source: 'u-stranger', sourceUuid: 'u-stranger', sourceName: 'Stranger', timestamp: T }
    receive = () => [{ envelope: { ...source, typingMessage: { action: 'STARTED' } } }, { envelope: { ...source, receiptMessage: { isRead: true } } }]
    await adapter().syncIncremental!(getDb(), new Date(T))
    expect(getDb().prepare('SELECT count(*) FROM chats').pluck().get()).toBe(0)
  })

  it('never names a chat after the owner, nor drops its name for an id', async () => {
    const sent = (n: number) => ({
      envelope: { sourceUuid: 'u-me', sourceName: 'Me Example', timestamp: T + n, syncMessage: { sentMessage: { destinationUuid: 'u-alice', timestamp: T + n, message: `mine ${n}` } } },
    })
    const name = () => getDb().prepare("SELECT name FROM chats WHERE external_id = 'u-alice'").pluck().get()
    receive = () => [sent(1)]
    await adapter().syncIncremental!(getDb(), new Date(T))
    expect(name()).toBe('u-alice')
    receive = () => [item(2), sent(3)]
    await adapter().syncIncremental!(getDb(), new Date(T))
    expect(name()).toBe('Alice Example')
  })
})

describe('the linked check', () => {
  const failing = (message: string): void => {
    vi.mocked(connectSignalCli).mockImplementation(async () => {
      const client = fakeClient()
      const request = client.request.bind(client)
      client.request = (async (method: string, params?: never) => {
        if (method === 'listAccounts') throw new Error(message)
        return request(method, params)
      }) as SignalCliClient['request']
      return { ok: true, client }
    })
  }

  it('drains a daemon started for one account, which has no listAccounts', async () => {
    failing('Method not implemented')
    receive = () => [item(1)]
    await adapter().syncIncremental!(getDb(), new Date(T))
    expect(texts()).toEqual(['text 1'])
  })

  it('fails the sync when the daemon cannot answer', async () => {
    failing('signal-cli socket closed')
    await expect(adapter().syncIncremental!(getDb(), new Date(T))).rejects.toThrow(/which accounts are linked: signal-cli socket closed/)
  })
})

describe('an envelope that cannot be stored', () => {
  it('does not stop the others, fails the sync, and is stored by a later one', async () => {
    refuseText('text 2')
    receive = () => [item(1), item(2), item(3)]
    await expect(adapter().syncIncremental!(getDb(), new Date(T))).rejects.toThrow(/1 received message\(s\) could not be stored \(refused by test\).*tried again/)
    expect(texts()).toEqual(['text 1', 'text 3'])
    expect(readPending(waiting())).toEqual([item(2)])
    expect(fs.statSync(waiting()).mode & 0o777).toBe(0o600)

    // The cause is still there: it stays, and new messages keep coming in.
    receive = () => [item(4)]
    await expect(adapter().syncIncremental!(getDb(), new Date(T))).rejects.toThrow(/could not be stored/)
    expect(readPending(waiting())).toEqual([item(2)])

    getDb().exec('DROP TRIGGER refuse')
    receive = () => []
    await adapter().syncIncremental!(getDb(), new Date(T))
    expect(texts()).toEqual(['text 1', 'text 2', 'text 3', 'text 4'])
    expect(fs.existsSync(waiting())).toBe(false)
  })

  it('keeps an item it cannot read', async () => {
    const odd = { account: '+15550000000', envelope: { timestamp: 'not a number' } }
    receive = () => [odd, item(1)]
    await expect(adapter().syncIncremental!(getDb(), new Date(T))).rejects.toThrow(/cannot read/)
    expect(texts()).toEqual(['text 1'])
    expect(readPending(waiting())).toEqual([odd])
  })

  it('leaves items another sync added meanwhile', async () => {
    fs.writeFileSync(waiting(), `${JSON.stringify(item(1))}\n`)
    receive = () => { fs.appendFileSync(waiting(), `${JSON.stringify(item(2))}\n`); return [] }
    await adapter().syncIncremental!(getDb(), new Date(T))
    expect(texts()).toEqual(['text 1'])
    expect(readPending(waiting())).toEqual([item(2)])
  })

  it('says how to recover when the item cannot be kept either', async () => {
    refuseText('text 1')
    fs.mkdirSync(`${waiting()}.${process.pid}.tmp`)
    receive = () => [item(1)]
    await expect(adapter().syncIncremental!(getDb(), new Date(T))).rejects.toThrow(/nor kept.*khipu import signal-daemon-log/)
  })

  it('takes nothing from the daemon while the waiting file cannot be read', async () => {
    fs.mkdirSync(waiting())
    const asked = vi.fn(() => [])
    receive = asked
    await expect(adapter().syncIncremental!(getDb(), new Date(T))).rejects.toThrow()
    expect(asked).not.toHaveBeenCalled()
  })
})
