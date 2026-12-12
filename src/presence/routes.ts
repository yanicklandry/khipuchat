// The two presence POST handlers on the ingress. Auth and body parsing are the ingress's.
// Logs name role, source, device id and fix time only: never coordinates (5.6).
import type { Request, RequestHandler, Response } from 'express'
import type { IngressContext } from '../ingress/types'
import type { PresenceConfig } from './config'
import { parseOwnTracks, parseReport } from './payloads'
import { recordFix } from './store'
import type { NewFix } from './types'

const iso = (s: number): string => new Date(s * 1000).toISOString()
const nowS = (ctx: IngressContext): number => Math.floor(ctx.now().getTime() / 1000)

/** Device id as it may appear in a log line: short, no control characters. */
const safeId = (id: string | null | undefined): string => (id ?? '-').replace(/[^\x21-\x7e]/g, '?').slice(0, 64)

function firstString(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0]
  return undefined
}

function store(ctx: IngressContext, cfg: PresenceConfig, fix: NewFix, now: number): boolean {
  const result = recordFix(ctx.db, fix, cfg.retention, now)
  const what = `${fix.device} ${fix.source} device=${safeId(fix.source_device)} at=${iso(fix.at)}`
  if (!result.recorded) ctx.log.info(`duplicate ${what}`)
  else if (!result.kept) ctx.log.info(`superseded ${what} (older than the ${cfg.retention.maxCount} newest fixes, not kept)`)
  else ctx.log.info(`fix ${what}`)
  return result.recorded
}

export function handleOwnTracksPost(ctx: IngressContext, cfg: PresenceConfig): RequestHandler {
  return (req: Request, res: Response) => {
    const now = nowS(ctx)
    const parsed = parseOwnTracks(
      {
        body: req.body,
        deviceHeader: req.get('x-limit-d'),
        deviceQuery: firstString(req.query['d']),
      },
      cfg,
      now,
    )
    if (parsed.kind === 'invalid') {
      ctx.log.warn(`rejected owntracks field=${parsed.error.field}`)
      res.status(400).json({ error: 'invalid_location', field: parsed.error.field })
      return
    }
    if (parsed.kind === 'ignored') {
      const line = `ignored owntracks type=${parsed.type ?? '-'} reason=${parsed.reason}`
      if (parsed.reason === 'unknown-device') ctx.log.warn(`${line} device=${safeId(parsed.device)}`)
      else ctx.log.info(line)
      res.json([])
      return
    }
    store(ctx, cfg, parsed.fix, now)
    res.json([])
  }
}

export function handleReportPost(ctx: IngressContext, cfg: PresenceConfig): RequestHandler {
  return (req: Request, res: Response) => {
    const now = nowS(ctx)
    const parsed = parseReport(req.body, cfg, now)
    if (parsed.kind === 'invalid') {
      ctx.log.warn(`rejected report field=${parsed.error.field}`)
      res.status(400).json({ error: 'invalid_report', field: parsed.error.field, message: parsed.error.message })
      return
    }
    if (parsed.kind === 'ignored') {
      ctx.log.info('ignored report reason=too-old')
      res.json({ ok: true, recorded: false, reason: 'too_old' })
      return
    }
    const recorded = store(ctx, cfg, parsed.fix, now)
    res.json(recorded ? { ok: true, recorded: true } : { ok: true, recorded: false, reason: 'duplicate' })
  }
}
