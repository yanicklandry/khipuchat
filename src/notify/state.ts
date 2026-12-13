// notify_state: a small key-value store for positions that must survive restarts (Req 9.9,
// 10.5). Keys: 'health_seq', 'health_alerted:<platform>/<account>', 'telegram_offset'.
import type Database from 'better-sqlite3-multiple-ciphers'

export function getState(db: Database.Database, key: string): string | null {
  const v = db.prepare('SELECT value FROM notify_state WHERE key = ?').pluck().get(key) as string | undefined
  return v ?? null
}

export function setState(db: Database.Database, key: string, value: string, nowS: number): void {
  db.prepare(`INSERT INTO notify_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, value, nowS)
}

export function deleteState(db: Database.Database, key: string): void {
  db.prepare('DELETE FROM notify_state WHERE key = ?').run(key)
}
