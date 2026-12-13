// ntfy JSON publish to the server root (Req 2.2, 7.1): topic, title, message, priority, tags,
// click, and up to three actions (Open as a view action; Do it and Not important as POST http
// actions that clear on success). Bearer token when NTFY_TOKEN is set; X-Cache: no when the
// target turns caching off.
import { URGENCY_PRIORITY, type ChannelAdapter, type ChannelMessage, type NtfyTarget, type SendOutcome } from '../types'
import { isFailure, type HttpPort } from './http'

const TAGS: Readonly<Record<string, string[]>> = { low: [], normal: [], high: ['warning'], critical: ['rotating_light'] }

export function ntfyPayload(target: NtfyTarget, m: ChannelMessage): Record<string, unknown> {
  const actions: Record<string, unknown>[] = []
  for (const b of m.buttons) {
    if (actions.length >= 3) break
    if (b.kind === 'open') actions.push({ action: 'view', label: 'Open', url: b.url })
    else if (b.url !== null) actions.push({ action: 'http', label: b.label, url: b.url, method: 'POST', clear: true })
  }
  const click = m.menuUrl ?? m.openUrl
  return {
    topic: target.topic, title: m.title, message: m.body, priority: URGENCY_PRIORITY[m.urgency].ntfy,
    tags: TAGS[m.urgency], ...(click !== null ? { click } : {}), ...(actions.length > 0 ? { actions } : {}),
  }
}

export function createNtfyAdapter(http: HttpPort, token: string | null): ChannelAdapter {
  return {
    channel: 'ntfy',
    async send(target, message): Promise<SendOutcome> {
      if (target.channel !== 'ntfy') return { ok: false, kind: 'permanent', retryAfterS: null, detail: 'wrong channel' }
      const headers: Record<string, string> = {}
      if (token !== null) headers['Authorization'] = `Bearer ${token}`
      if (!target.cache) headers['X-Cache'] = 'no'
      const res = await http.request({ method: 'POST', url: `${target.server}/`, headers, json: ntfyPayload(target, message) })
      if (isFailure(res)) return { ok: false, kind: res.kind, retryAfterS: res.retryAfterS, detail: res.detail }
      const id = typeof res.json === 'object' && res.json !== null ? (res.json as { id?: unknown }).id : undefined
      return { ok: true, providerRef: typeof id === 'string' ? id : null, receipt: null }
    },
  }
}
