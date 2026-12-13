// Account health changes => system alert rows (Req 10.1 to 10.6). First run: one alert per
// account currently in an alerted status, position set to the newest seq. Later runs: alerts on
// changes into alerted statuses, a low-urgency "resolved" alert when an alerted account is ok
// again. The position moves in the same transaction as each insert. Times are unix seconds (D8).
import type Database from 'better-sqlite3-multiple-ciphers'
import { listAccountHealth, type AccountHealth } from '../account-health'
import { buildHealthContent } from './content'
import { deleteState, getState, setState } from './state'
import { insertNotification } from './store'
import type { NotifyFileConfig } from './types'

export const HEALTH_SEQ_KEY = 'health_seq'
const alertedKey = (h: Pick<AccountHealth, 'platform' | 'account'>): string => `health_alerted:${h.platform}/${h.account}`

export interface HealthIntakeDeps {
  readonly db: Database.Database
  readonly file: NotifyFileConfig
  readonly nowS: () => number
  readonly log: (line: string) => void
}

function alert(deps: HealthIntakeDeps, h: AccountHealth, kind: 'problem' | 'resolved', now: number): void {
  const out = insertNotification(deps.db, {
    kind: 'health', source_ref: `health:${h.platform}/${h.account}:${h.seq}${kind === 'resolved' ? ':resolved' : ''}`,
    decision_id: null, origin: null, urgency: kind === 'resolved' ? 'low' : deps.file.system_alerts.urgency,
    collapse_key: `health:${h.platform}/${h.account}`, content: buildHealthContent(h, kind), approval: null, open_url: null,
    status: 'pending', status_reason: null, now,
  })
  if (out.created) deps.log(`[notify] queued #${out.id} health ${h.platform}/${h.account} ${kind === 'resolved' ? 'resolved' : h.status}`)
}

/** Returns the number of health rows examined. */
export function intakeHealth(deps: HealthIntakeDeps): number {
  const { db } = deps
  const now = deps.nowS()
  const alerted = deps.file.system_alerts.statuses as readonly string[]
  const stored = getState(db, HEALTH_SEQ_KEY)
  if (stored === null) {
    const all = listAccountHealth(db)
    db.transaction(() => {
      for (const h of all) {
        if (!alerted.includes(h.status)) continue
        alert(deps, h, 'problem', now)
        setState(db, alertedKey(h), h.status, now)
      }
      setState(db, HEALTH_SEQ_KEY, String(all.reduce((m, h) => Math.max(m, h.seq), 0)), now)
    }).immediate()
    return all.length
  }
  const changes = listAccountHealth(db, { afterSeq: Number(stored) || 0 })
  for (const h of changes) {
    db.transaction(() => {
      if (alerted.includes(h.status)) {
        alert(deps, h, 'problem', now)
        setState(db, alertedKey(h), h.status, now)
      } else if (h.status === 'ok' && getState(db, alertedKey(h)) !== null) {
        if (deps.file.system_alerts.notify_resolved) alert(deps, h, 'resolved', now)
        deleteState(db, alertedKey(h))
      }
      setState(db, HEALTH_SEQ_KEY, String(h.seq), now)
    }).immediate()
  }
  return changes.length
}
