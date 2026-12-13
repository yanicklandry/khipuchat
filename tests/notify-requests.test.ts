import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { applyNotifySchema } from '../src/notify/schema'
import { queueNotification, type NotificationRequest } from '../src/notify/requests'
import { getNotification } from '../src/notify/store'
import { NOW_S, openArchive } from './fixtures/notify-fixtures'

const ok: NotificationRequest = { origin: 'action-runner', key: 'run:42', urgency: 'high', title: 'Report ready', body: 'The ADV report for T-123 is drafted.' }

describe('notification requests (Req 2.5, 11.1 to 11.3)', () => {
  it('returns each documented error code without throwing', () => {
    const db = openArchive()
    const bad: Array<[Partial<NotificationRequest> & Record<string, unknown>, string]> = [
      [{ origin: 'Action Runner' }, 'invalid_origin'],
      [{ key: '-bad' }, 'invalid_key'],
      [{ urgency: 'urgent' as 'high' }, 'invalid_urgency'],
      [{ title: '' }, 'invalid_title'],
      [{ title: 'two\nlines' }, 'invalid_title'],
      [{ title: 'x'.repeat(121) }, 'invalid_title'],
      [{ body: 'x'.repeat(1001) }, 'invalid_body'],
      [{ open_url: 'http://example.test' }, 'invalid_open_url'],
      [{ open_url: 'https://user:pw@example.test' }, 'invalid_open_url'],
      [{ collapse_key: 'BAD KEY' }, 'invalid_collapse_key'],
      [{ approval: { action_id: 'Bad', params: {}, decision_id: null } }, 'invalid_approval'],
      [{ approval: { action_id: 'adv-report', params: [] } as never }, 'invalid_approval'],
      [{ approval: { action_id: 'adv-report', params: { big: 'x'.repeat(4000) }, decision_id: null } }, 'invalid_approval'],
      [{ approval: { action_id: 'adv-report', params: {}, extra: 1 } as never }, 'invalid_approval'],
    ]
    for (const [over, code] of bad) {
      const r = queueNotification({ ...ok, ...over } as NotificationRequest, db, NOW_S)
      expect(r.ok === false && r.error, JSON.stringify(over).slice(0, 60)).toBe(code)
    }
    expect(queueNotification(null as unknown as NotificationRequest, db, NOW_S)).toMatchObject({ ok: false })
  })

  it('inserts a pending request once per origin and key', () => {
    const db = openArchive()
    const first = queueNotification(ok, db, NOW_S)
    const again = queueNotification({ ...ok, title: 'Changed' }, db, NOW_S + 1)
    expect(first).toMatchObject({ ok: true, created: true })
    expect(again).toEqual({ ok: true, notification_id: (first as { notification_id: number }).notification_id, created: false })
    const row = getNotification(db, (first as { notification_id: number }).notification_id)!
    expect(row).toMatchObject({ kind: 'request', status: 'pending', origin: 'action-runner', source_ref: 'request:action-runner:run:42', collapse_key: 'request:action-runner', urgency: 'high' })
    expect(row.content).toMatchObject({ headline: 'Report ready', summary: 'The ADV report for T-123 is drafted.' })
  })

  it('stores an approval subject and its decision id', () => {
    const db = openArchive()
    const r = queueNotification({ ...ok, key: 'k2', approval: { action_id: 'adv-report', params: { ticket: 'T-123' }, decision_id: 9 } }, db, NOW_S)
    const row = getNotification(db, (r as { notification_id: number }).notification_id)!
    expect(row.approval).toEqual({ action_id: 'adv-report', params: { ticket: 'T-123' }, decision_id: 9 })
    expect(row.decision_id).toBe(9)
  })

  it('works on a database handle passed explicitly from another process-style setup', () => {
    openArchive()
    const other = new Database(':memory:')
    applyNotifySchema(other)
    const r = queueNotification({ ...ok, key: 'other' }, other, NOW_S)
    expect(r.ok).toBe(true)
    expect(other.prepare('SELECT COUNT(*) FROM notifications').pluck().get()).toBe(1)
    other.close()
  })
})
