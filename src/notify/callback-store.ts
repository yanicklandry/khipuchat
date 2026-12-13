// The notify_callbacks table: one row per send that carries buttons, keyed by the sha256 of
// its random nonce (the nonce itself is never stored). Req 9.1, 9.4.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { CallbackAction } from './types'

export interface CallbackRow {
  readonly id: number; readonly notification_id: number; readonly via: 'link' | 'telegram'
  readonly actions: readonly CallbackAction[]; readonly expires_at: number
  readonly used_at: number | null; readonly used_action: CallbackAction | null
}

interface DbCallback {
  id: number; notification_id: number; via: 'link' | 'telegram'; actions: string; expires_at: number
  used_at: number | null; used_action: CallbackAction | null
}

export function insertCallback(db: Database.Database, input: {
  readonly notificationId: number; readonly nonceHash: string; readonly via: 'link' | 'telegram'
  readonly actions: readonly CallbackAction[]; readonly expiresAt: number; readonly now: number
}): number {
  return Number(db.prepare(`INSERT INTO notify_callbacks (notification_id, nonce_hash, via, actions, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(input.notificationId, input.nonceHash, input.via, JSON.stringify(input.actions), input.expiresAt, input.now).lastInsertRowid)
}

export function findCallbackByHash(db: Database.Database, nonceHash: string): CallbackRow | null {
  const r = db.prepare('SELECT id, notification_id, via, actions, expires_at, used_at, used_action FROM notify_callbacks WHERE nonce_hash = ?')
    .get(nonceHash) as DbCallback | undefined
  return r === undefined ? null : { ...r, actions: JSON.parse(r.actions) as CallbackAction[] }
}

export function markCallbackUsed(db: Database.Database, id: number, action: CallbackAction, nowS: number): void {
  db.prepare('UPDATE notify_callbacks SET used_at = ?, used_action = ? WHERE id = ?').run(nowS, action, id)
}

export function deleteCallback(db: Database.Database, id: number): void {
  db.prepare('DELETE FROM notify_callbacks WHERE id = ?').run(id)
}

export function deleteCallbacksFor(db: Database.Database, notificationId: number): void {
  db.prepare('DELETE FROM notify_callbacks WHERE notification_id = ?').run(notificationId)
}
