// Pushover emergency follow-ups (Req 7.9, 9.7): polls open receipts and records the
// acknowledgment or the expiry; cancels receipts whose notification was answered elsewhere.
// One Pushover request in flight at a time.
import type Database from 'better-sqlite3-multiple-ciphers'
import { isFailure } from './channels/http'
import type { PushoverReceipts } from './channels/pushover'
import { toRow } from './store'
import { transition } from './store'
import type { NotificationRow } from './types'

export const FOLLOWUP_INTERVAL_MS = 30_000

export interface FollowupDeps {
  readonly db: Database.Database
  readonly pushover: PushoverReceipts
  readonly nowS: () => number
  readonly log: (line: string) => void
}

function open(db: Database.Database): NotificationRow[] {
  return (db.prepare(`SELECT * FROM notifications WHERE followup IS NOT NULL AND channel = 'pushover' AND provider_ref IS NOT NULL ORDER BY id LIMIT 50`)
    .all() as Record<string, unknown>[]).map(toRow)
}

/** Processes every open follow-up sequentially. Returns how many rows changed. */
export async function runFollowups(deps: FollowupDeps): Promise<number> {
  let changed = 0
  for (const row of open(deps.db)) {
    const receipt = row.provider_ref as string
    if (row.followup === 'cancel') {
      const res = await deps.pushover.cancelReceipt(receipt)
      if (res.ok || res.retry !== true) {
        transition(deps.db, row.id, { followup: null }, deps.nowS())
        changed += 1
      }
      continue
    }
    const status = await deps.pushover.pollReceipt(receipt)
    if (isFailure(status)) {
      if (status.kind === 'permanent') { transition(deps.db, row.id, { followup: null }, deps.nowS()); changed += 1 }
      continue
    }
    if (status.acknowledged) {
      const at = status.acknowledgedAt ?? deps.nowS()
      const n = deps.db.prepare(`UPDATE notifications SET acked_at = COALESCE(acked_at, ?), ack_via = COALESCE(ack_via, 'pushover'), followup = NULL, updated_at = ?
        WHERE id = ? AND followup = 'receipt'`).run(at, deps.nowS(), row.id).changes
      if (n > 0) { deps.log(`[notify] acked #${row.id} via=pushover`); changed += 1 }
    } else if (status.expired) {
      transition(deps.db, row.id, { followup: null }, deps.nowS())
      changed += 1
    }
  }
  return changed
}
