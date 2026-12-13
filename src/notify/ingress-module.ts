// The `notify` ingress module, mounted at /v1/notify (Req 3.5, 9.5, 9.6, 9.9). Every route sits
// under the capability prefix /a: cloud-deployment's auth verifies the signed capability before
// routing (D3) and this module reads the verified nonce with capabilityFromLocals. GET pages
// change nothing; POST redeems once. Settings come from ctx.env only (D4); no secrets, no
// network calls. Log lines carry ids, actions and outcomes only.
import type { Request, Response, Router } from 'express'
import { capabilityFromLocals } from '../ingress/capability'
import type { IngressContext, IngressModule } from '../ingress/types'
import { recordFeedback } from '../triage/feedback'
import { peekCallback, redeemCallback } from './callbacks'
import { NOTIFY_MODULE_ID } from './callback-tokens'
import { loadNotifyFile } from './config'
import { pageLevel } from './redact'
import { ACTION_LABEL, PAGE_HEADERS, renderConfirmPage, renderMenuPage, renderResultPage } from './response-page'
import type { CallbackAction, CallbackVia } from './types'

export const NOTIFY_BODY_LIMIT_BYTES = 4096
const ACTIONS: Readonly<Record<string, CallbackAction>> = { 'not-important': 'not_important', 'do-it': 'do_it' }
const TAKEN_TEXT: Readonly<Record<CallbackAction, string>> = { not_important: 'marked not important', do_it: 'approved' }

interface PageSettings { readonly level: 'full' | 'standard'; readonly patterns: readonly RegExp[] }

function pageSettings(ctx: IngressContext): PageSettings {
  try {
    const loaded = loadNotifyFile(ctx.env)
    if (loaded.state === 'ok') return { level: pageLevel(loaded.file.redaction.default), patterns: loaded.file.redaction.patterns }
  } catch {
    // fall through: existing links keep answering at the standard level
  }
  return { level: 'standard', patterns: [] }
}

const html = (res: Response, status: number, body: string): void => { res.status(status).set(PAGE_HEADERS).type('html').send(body) }
const nonceOf = (res: Response): string | null => {
  const cap = capabilityFromLocals(res)
  return cap !== null && cap.moduleId === NOTIFY_MODULE_ID ? cap.payload : null
}

function mount(router: Router, ctx: IngressContext): void {
  const settings = pageSettings(ctx)
  const nowS = (): number => Math.floor(ctx.now().getTime() / 1000)

  router.get('/a/:cap', (req: Request, res: Response) => {
    const nonce = nonceOf(res)
    const peek = nonce === null ? { error: 'unknown' as const } : peekCallback(ctx.db, nonce, nowS())
    if ('error' in peek) { html(res, peek.error === 'expired' ? 410 : 404, renderResultPage({ title: 'Link not valid', message: peek.error === 'expired' ? 'This link has expired.' : 'This link is not known.' })); return }
    if (peek.row.action_taken !== null) { html(res, 410, renderResultPage({ title: 'Already handled', message: `This notification was already ${TAKEN_TEXT[peek.row.action_taken]}.` })); return }
    html(res, 200, renderMenuPage({ row: peek.row, level: settings.level, offered: peek.offered, cap: String(req.params['cap']), patterns: settings.patterns }))
  })

  router.get('/a/:cap/:action', (req: Request, res: Response) => {
    const action = ACTIONS[String(req.params['action'])]
    if (action === undefined) { html(res, 400, renderResultPage({ title: 'Invalid action', message: 'This action does not exist.' })); return }
    const nonce = nonceOf(res)
    const peek = nonce === null ? { error: 'unknown' as const } : peekCallback(ctx.db, nonce, nowS())
    if ('error' in peek) { html(res, peek.error === 'expired' ? 410 : 404, renderResultPage({ title: 'Link not valid', message: peek.error === 'expired' ? 'This link has expired.' : 'This link is not known.' })); return }
    if (peek.row.action_taken !== null) { html(res, 410, renderResultPage({ title: 'Already handled', message: `This notification was already ${TAKEN_TEXT[peek.row.action_taken]}.` })); return }
    if (!peek.offered.includes(action)) { html(res, 400, renderResultPage({ title: 'Not offered', message: 'This notification does not offer that action.' })); return }
    html(res, 200, renderConfirmPage({ row: peek.row, action, level: settings.level, patterns: settings.patterns }))
  })

  router.post('/a/:cap/:action', (req: Request, res: Response) => {
    const wantsHtml = (req.get('accept') ?? '').includes('text/html')
    const reply = (status: number, json: Record<string, unknown>, title: string, message: string): void => {
      if (wantsHtml) html(res, status, renderResultPage({ title, message }))
      else res.status(status).set('Cache-Control', 'no-store').json(json)
    }
    const action = ACTIONS[String(req.params['action'])]
    if (action === undefined) { ctx.log.info('rejected invalid_action'); reply(400, { error: 'invalid_action' }, 'Invalid action', 'This action does not exist.'); return }
    const nonce = nonceOf(res)
    if (nonce === null) { ctx.log.info('rejected unknown'); reply(404, { error: 'unknown' }, 'Link not valid', 'This link is not known.'); return }
    const via: CallbackVia = wantsHtml ? 'page' : 'ntfy'
    const result = redeemCallback({ db: ctx.db, recordFeedback, nowS }, { nonce, action, via })
    if (result.ok) {
      ctx.log.info(`pressed #${result.notificationId} ${action} via=${via} outcome=${result.outcome}`)
      reply(200, { ok: true, action, outcome: result.outcome }, 'Done', `${ACTION_LABEL[action]}: recorded.`)
      return
    }
    ctx.log.info(`rejected ${result.error}${result.notificationId === null ? '' : ` #${result.notificationId}`}`)
    if (result.error === 'already_handled') {
      reply(410, { error: 'already_handled', taken: result.taken }, 'Already handled', `This notification was already ${result.taken === null ? 'handled' : TAKEN_TEXT[result.taken]}.`)
    } else if (result.error === 'not_offered') reply(400, { error: 'not_offered' }, 'Not offered', 'This notification does not offer that action.')
    else if (result.error === 'expired') reply(410, { error: 'expired' }, 'Link not valid', 'This link has expired.')
    else reply(404, { error: 'unknown' }, 'Link not valid', 'This link is not known.')
  })
}

export const notifyIngressModule: IngressModule = {
  id: NOTIFY_MODULE_ID,
  bodyLimitBytes: NOTIFY_BODY_LIMIT_BYTES,
  capabilityPaths: { prefix: '/a', methods: ['GET', 'POST'] },
  mount,
}
