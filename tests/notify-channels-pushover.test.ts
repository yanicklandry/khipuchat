import { describe, expect, it } from 'vitest'
import { createHttpPort } from '../src/notify/channels/http'
import { createPushoverAdapter } from '../src/notify/channels/pushover'
import type { ChannelMessage, PushoverTarget } from '../src/notify/types'
import { fakeFetch, fileConfig, happyChannels } from './fixtures/notify-fixtures'

const target = fileConfig().targets.find((t) => t.id === 'critical') as PushoverTarget
const SECRETS = { appToken: 'app', userKey: 'usr' }
const msg = (over: Partial<ChannelMessage> = {}): ChannelMessage => ({ title: 'T', body: 'B', urgency: 'high', openUrl: null, menuUrl: null, buttons: [], tag: 'khipu-n1', ...over })
const form = (body: string | undefined): Record<string, string> => Object.fromEntries(new URLSearchParams(body ?? ''))

describe('pushover adapter (Req 2.2, 7.2, 7.3, 7.9)', () => {
  it('sends a normal message with the link', async () => {
    const f = fakeFetch(happyChannels)
    const res = await createPushoverAdapter(createHttpPort(f), SECRETS).send({ ...target, device: 'phone', sound: 'siren' }, msg({ openUrl: 'https://x.test/o' }))
    expect(res).toEqual({ ok: true, providerRef: 'req-1', receipt: null })
    expect(f.requests[0]!.url).toBe('https://api.pushover.net/1/messages.json')
    expect(form(f.requests[0]!.body)).toEqual({ token: 'app', user: 'usr', title: 'T', message: 'B', priority: '1', tags: 'khipu-n1', url: 'https://x.test/o', url_title: 'Open', device: 'phone', sound: 'siren' })
  })

  it('sends an emergency message with retry and expiry and returns the receipt', async () => {
    const f = fakeFetch(happyChannels)
    const res = await createPushoverAdapter(createHttpPort(f), SECRETS).send(target, msg({ urgency: 'critical', menuUrl: 'https://ingress.example.test/v1/notify/a/c' }))
    expect(res).toEqual({ ok: true, providerRef: 'req-1', receipt: 'rcpt1' })
    expect(form(f.requests[0]!.body)).toMatchObject({ priority: '2', retry: '60', expire: '1800', url: 'https://ingress.example.test/v1/notify/a/c', url_title: 'Open / respond' })
  })

  it('treats the quota rejection as permanent and server errors as transient with a 5 s minimum', async () => {
    const quota = createPushoverAdapter(createHttpPort(fakeFetch(() => ({ status: 429 }))), SECRETS)
    expect(await quota.send(target, msg())).toEqual({ ok: false, kind: 'permanent', retryAfterS: null, detail: 'http 429 quota' })
    const down = createPushoverAdapter(createHttpPort(fakeFetch(() => ({ status: 500 }))), SECRETS)
    expect(await down.send(target, msg())).toEqual({ ok: false, kind: 'transient', retryAfterS: 5, detail: 'http 500' })
    const bad = createPushoverAdapter(createHttpPort(fakeFetch(() => ({ status: 400, json: { status: 0, errors: ['user key invalid'] } }))), SECRETS)
    expect(await bad.send(target, msg())).toEqual({ ok: false, kind: 'permanent', retryAfterS: null, detail: 'http 400' })
  })

  it('warns once a day on a low remaining quota', async () => {
    let now = 0
    const lines: string[] = []
    const p = createPushoverAdapter(createHttpPort(fakeFetch(() => ({ json: { status: 1, request: 'r' }, headers: { 'X-Limit-App-Remaining': '42' } }))), SECRETS, { log: (l) => lines.push(l), nowMs: () => now })
    await p.send(target, msg()); await p.send(target, msg())
    now += 86_400_000
    await p.send(target, msg())
    expect(lines).toEqual(['[notify] pushover monthly quota low: 42 messages left', '[notify] pushover monthly quota low: 42 messages left'])
  })

  it('polls and cancels receipts', async () => {
    const f = fakeFetch((req) => {
      if (req.url.includes('/receipts/acked')) return { json: { status: 1, acknowledged: 1, acknowledged_at: 1700, expired: 0 } }
      if (req.url.includes('/receipts/gone')) return { json: { status: 1, acknowledged: 0, expired: 1 } }
      if (req.url.includes('/cancel.json')) return { json: { status: 1 } }
      return { status: 503 }
    })
    const p = createPushoverAdapter(createHttpPort(f), SECRETS)
    expect(await p.pollReceipt('acked')).toEqual({ acknowledged: true, acknowledgedAt: 1700, expired: false })
    expect(await p.pollReceipt('gone')).toEqual({ acknowledged: false, acknowledgedAt: null, expired: true })
    expect(await p.pollReceipt('../x')).toMatchObject({ kind: 'permanent' })
    expect(f.requests[0]!.url).toBe('https://api.pushover.net/1/receipts/acked.json?token=app')
    expect(await p.cancelReceipt('acked')).toEqual({ ok: true })
    expect(form(f.requests.at(-1)!.body)).toEqual({ token: 'app' })
    expect(await p.pollReceipt('down')).toMatchObject({ kind: 'transient' })
    const failing = createPushoverAdapter(createHttpPort(fakeFetch(() => ({ status: 503 }))), SECRETS)
    expect(await failing.cancelReceipt('r1')).toEqual({ ok: false, retry: true })
  })
})
