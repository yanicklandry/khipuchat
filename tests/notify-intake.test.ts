import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { getVerdictConsumerStatus, registerVerdictConsumer } from '../src/triage/outbox'
import { NOTIFIER_CONSUMER, intakeVerdicts, type VerdictIntakeDeps } from '../src/notify/intake-verdicts'
import { HEALTH_SEQ_KEY, intakeHealth, type HealthIntakeDeps } from '../src/notify/intake-health'
import { getState } from '../src/notify/state'
import { insertNotification, listByStatus } from '../src/notify/store'
import { NOW_S, fakeClock, fileConfig, openArchive, recordHealth, saveSlackIdentity, seedExpeditionVerdict, seedMissingSourceVerdict } from './fixtures/notify-fixtures'

let db: Database.Database
let lines: string[]
beforeEach(() => { db = openArchive(); lines = [] })
const all = () => db.prepare('SELECT * FROM notifications ORDER BY id').all() as Array<Record<string, unknown>>
const position = () => getVerdictConsumerStatus().find((c) => c.consumer === NOTIFIER_CONSUMER)?.last_decision_id

describe('verdict intake (Req 1.1, 1.2, 1.4 to 1.7)', () => {
  const deps = (over: Partial<VerdictIntakeDeps> = {}): VerdictIntakeDeps => ({ db, file: fileConfig(), nowS: () => NOW_S, log: (l) => lines.push(l), ...over })

  it('starts at the newest decision on first registration', () => {
    seedExpeditionVerdict()
    registerVerdictConsumer(NOTIFIER_CONSUMER)
    expect(intakeVerdicts(deps())).toEqual({ examined: 0, inserted: 0, advanced: false })
    const { decisionId } = seedExpeditionVerdict()
    expect(intakeVerdicts(deps())).toMatchObject({ examined: 1, inserted: 1 })
    expect(all()[0]).toMatchObject({ decision_id: decisionId, source_ref: `decision:${decisionId}`, status: 'pending' })
  })

  it('creates exactly one row per decision under redelivery and acks after the insert', () => {
    registerVerdictConsumer(NOTIFIER_CONSUMER)
    saveSlackIdentity()
    const { decisionId, chatId } = seedExpeditionVerdict({ action: { id: 'adv-report', params: { t: 'T-123' } }, ts: '1700000001.000100' })
    intakeVerdicts(deps())
    expect(position()).toBe(decisionId)
    db.prepare(`UPDATE triage_verdict_cursors SET last_decision_id = 0 WHERE consumer = ?`).run(NOTIFIER_CONSUMER)
    expect(intakeVerdicts(deps())).toMatchObject({ examined: 1, inserted: 0, advanced: true })
    const rows = listByStatus(db, 'pending', 10)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      urgency: 'high', collapse_key: `chat:${chatId}`, open_url: 'https://acme.slack.com/archives/C08EXP/p1700000001000100',
      approval: { action_id: 'adv-report', params: { t: 'T-123' }, decision_id: decisionId },
    })
    expect(rows[0]!.content.headline).toBe('#08-expedition (Slack work)')
    expect(lines).toEqual([`[notify] queued #${rows[0]!.id} verdict decision=${decisionId} urgency=high`])
  })

  it('suppresses stale verdicts and keeps a missing-source row', () => {
    registerVerdictConsumer(NOTIFIER_CONSUMER)
    seedExpeditionVerdict({ createdAt: NOW_S - 21601 })
    const gone = seedMissingSourceVerdict()
    intakeVerdicts(deps())
    const rows = all()
    expect(rows[0]).toMatchObject({ status: 'suppressed', status_reason: 'stale', open_url: null })
    expect(rows[1]).toMatchObject({ decision_id: gone, status: 'pending', collapse_key: `decision:${gone}` })
    expect(JSON.parse(rows[1]!['content_json'] as string).headline).toBe('Important message (source unavailable)')
  })

  it('leaves the batch unacknowledged after an insert failure', () => {
    registerVerdictConsumer(NOTIFIER_CONSUMER)
    seedExpeditionVerdict(); seedExpeditionVerdict()
    let calls = 0
    const failing: VerdictIntakeDeps['insert'] = (d, n) => {
      calls += 1
      if (calls === 2) throw new Error('disk full')
      return insertNotification(d, n)
    }
    expect(() => intakeVerdicts(deps({ insert: failing }))).toThrow('disk full')
    expect(position()).toBe(0)
    expect(all()).toHaveLength(0)
    expect(intakeVerdicts(deps())).toMatchObject({ inserted: 2 })
  })
})

describe('health intake (Req 10.1 to 10.6)', () => {
  const clock = fakeClock()
  const deps = (over: Record<string, unknown> = {}): HealthIntakeDeps => ({ db, file: fileConfig(over), nowS: clock.nowS, log: (l) => lines.push(l) })
  const health = () => all().filter((r) => r['kind'] === 'health')

  it('alerts on first run for every alerted account and stores the newest seq', () => {
    recordHealth({ status: 'needs_reauth', reason: 'invalid_auth', detail: 'Token rejected', now: NOW_S - 100 })
    recordHealth({ account: 'side', status: 'ok' })
    recordHealth({ platform: 'telegram', account: 'default', status: 'restricted', detail: 'Flood wait' })
    intakeHealth(deps())
    const rows = health()
    expect(rows.map((r) => r['source_ref'])).toEqual(['health:slack/work:1', 'health:telegram/default:3'])
    expect(rows[0]).toMatchObject({ urgency: 'high', created_at: NOW_S, collapse_key: 'health:slack/work' })
    expect(JSON.parse(rows[0]!['content_json'] as string)).toMatchObject({ headline: 'Slack work: needs re-auth', footer: 'Run: khipu slack login --account work' })
    expect(getState(db, HEALTH_SEQ_KEY)).toBe('3')
  })

  it('alerts on a transition, sends a low resolution, ignores other statuses, and never repeats after a restart', () => {
    intakeHealth(deps())
    expect(getState(db, HEALTH_SEQ_KEY)).toBe('0')
    recordHealth({ status: 'degraded' })
    intakeHealth(deps())
    expect(health()).toHaveLength(0)
    recordHealth({ status: 'needs_reauth', reason: 'invalid_auth' })
    intakeHealth(deps())
    recordHealth({ status: 'ok' })
    intakeHealth(deps())
    intakeHealth(deps())
    const rows = health()
    expect(rows.map((r) => [r['urgency'], JSON.parse(r['content_json'] as string).headline])).toEqual([
      ['high', 'Slack work: needs re-auth'], ['low', 'Slack work: healthy again'],
    ])
    expect(rows[1]!['source_ref']).toMatch(/:resolved$/)
  })

  it('skips resolved alerts when turned off', () => {
    intakeHealth(deps())
    recordHealth({ status: 'misconfigured' })
    intakeHealth(deps({ system_alerts: { notify_resolved: false } }))
    recordHealth({ status: 'ok' })
    intakeHealth(deps({ system_alerts: { notify_resolved: false } }))
    expect(health()).toHaveLength(1)
  })
})
