import { describe, expect, it } from 'vitest'
import { createHttpPort } from '../src/notify/channels/http'
import { createNtfyAdapter } from '../src/notify/channels/ntfy'
import type { ChannelMessage, NtfyTarget } from '../src/notify/types'
import { fakeFetch, fileConfig } from './fixtures/notify-fixtures'

const laptop = fileConfig().targets.find((t) => t.id === 'laptop') as NtfyTarget
const msg = (over: Partial<ChannelMessage> = {}): ChannelMessage => ({ title: 'T', body: 'B', urgency: 'normal', openUrl: null, menuUrl: null, buttons: [], tag: 'khipu-n1', ...over })

describe('ntfy adapter (Req 2.2, 7.1)', () => {
  it('publishes JSON to the server root for each urgency', async () => {
    const f = fakeFetch(() => ({ json: { id: 'abc' } }))
    const ntfy = createNtfyAdapter(createHttpPort(f), null)
    for (const urgency of ['low', 'normal', 'high', 'critical'] as const) {
      expect(await ntfy.send(laptop, msg({ urgency }))).toEqual({ ok: true, providerRef: 'abc', receipt: null })
    }
    expect(f.requests.map((r) => r.url)).toEqual(Array(4).fill('https://ntfy.example.test/'))
    expect(f.requests.map((r) => JSON.parse(r.body!))).toEqual([
      { topic: 'laptop-topic', title: 'T', message: 'B', priority: 2, tags: [] },
      { topic: 'laptop-topic', title: 'T', message: 'B', priority: 3, tags: [] },
      { topic: 'laptop-topic', title: 'T', message: 'B', priority: 4, tags: ['warning'] },
      { topic: 'laptop-topic', title: 'T', message: 'B', priority: 5, tags: ['rotating_light'] },
    ])
    expect(f.requests[0]!.headers).toEqual({ 'Content-Type': 'application/json' })
  })

  it('adds the click link and up to three actions', async () => {
    const f = fakeFetch()
    await createNtfyAdapter(createHttpPort(f), null).send(laptop, msg({
      openUrl: 'https://acme.slack.com/x', menuUrl: 'https://ingress.example.test/v1/notify/a/cap',
      buttons: [
        { kind: 'open', label: 'Open', url: 'https://acme.slack.com/x' },
        { kind: 'action', action: 'do_it', label: 'Do it', url: 'https://ingress.example.test/v1/notify/a/cap/do_it', telegramData: null },
        { kind: 'action', action: 'not_important', label: 'Not important', url: 'https://ingress.example.test/v1/notify/a/cap/not_important', telegramData: null },
        { kind: 'action', action: 'not_important', label: 'Not important', url: 'https://x.test/4', telegramData: null },
      ],
    }))
    const body = JSON.parse(f.requests[0]!.body!)
    expect(body.click).toBe('https://ingress.example.test/v1/notify/a/cap')
    expect(body.actions).toEqual([
      { action: 'view', label: 'Open', url: 'https://acme.slack.com/x' },
      { action: 'http', label: 'Do it', url: 'https://ingress.example.test/v1/notify/a/cap/do_it', method: 'POST', clear: true },
      { action: 'http', label: 'Not important', url: 'https://ingress.example.test/v1/notify/a/cap/not_important', method: 'POST', clear: true },
    ])
  })

  it('sends the bearer token and the cache opt-out, and maps failures', async () => {
    const f = fakeFetch((_r, i) => (i === 0 ? {} : { status: 502 }))
    const ntfy = createNtfyAdapter(createHttpPort(f), 'tok')
    await ntfy.send({ ...laptop, cache: false }, msg({ openUrl: 'https://x.test/' }))
    expect(f.requests[0]!.headers).toMatchObject({ Authorization: 'Bearer tok', 'X-Cache': 'no' })
    expect(JSON.parse(f.requests[0]!.body!).click).toBe('https://x.test/')
    expect(await ntfy.send(laptop, msg())).toEqual({ ok: false, kind: 'transient', retryAfterS: null, detail: 'http 502' })
  })
})
