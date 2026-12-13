import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { releaseBuckets } from '../src/notify/collapse'
import { getNotification, insertNotification, listByStatus, transition, type NewNotification } from '../src/notify/store'
import type { DeferBucket } from '../src/notify/types'
import { NOW_S, openArchive } from './fixtures/notify-fixtures'

let db: Database.Database
let n = 0
beforeEach(() => { db = openArchive() })

function deferred(bucket: DeferBucket, over: Partial<NewNotification> = {}, releaseAt = NOW_S - 1): number {
  const id = insertNotification(db, {
    kind: 'verdict', source_ref: `verdict:${++n}`, decision_id: n, origin: null, urgency: 'normal', collapse_key: 'chat:3',
    content: { headline: '#08-expedition (Slack work)', summary: `item ${n}`, platform: 'slack', sender: null, reason: null, suggested_action: null, excerpt: null, footer: null, items: [], total: null },
    approval: { action_id: 'adv-report', params: {}, decision_id: null }, open_url: 'https://acme.slack.com/x', status: 'pending', status_reason: null, now: NOW_S - 300, ...over,
  }).id
  transition(db, id, { status: 'deferred', bucket, release_at: releaseAt }, NOW_S - 300)
  return id
}

describe('collapse (Req 5.4, 6.2 to 6.6)', () => {
  it('returns a single member to pending as released', () => {
    const id = deferred('quiet')
    expect(releaseBuckets(db, NOW_S)).toEqual({ released: 1, summaries: [] })
    expect(getNotification(db, id)).toMatchObject({ status: 'pending', released: true, bucket: null, release_at: null })
  })

  it('merges a three-member burst into one summary', () => {
    const ids = [deferred('burst:chat:3'), deferred('burst:chat:3', { urgency: 'high' }), deferred('burst:chat:3')]
    const result = releaseBuckets(db, NOW_S)
    expect(result.released).toBe(3)
    const summary = getNotification(db, result.summaries[0]!)!
    expect(summary).toMatchObject({ kind: 'summary', status: 'pending', released: true, urgency: 'high', approval: null, open_url: 'https://acme.slack.com/x' })
    expect(summary.content.headline).toBe('3 more important messages in #08-expedition (Slack work)')
    for (const id of ids) expect(getNotification(db, id)).toMatchObject({ status: 'merged', summary_id: summary.id, status_reason: 'burst:chat:3' })
  })

  it('lowers critical to high and drops differing Open links', () => {
    deferred('rate', { urgency: 'critical' })
    deferred('rate', { open_url: 'https://other.test/' })
    const summary = getNotification(db, releaseBuckets(db, NOW_S).summaries[0]!)!
    expect(summary).toMatchObject({ urgency: 'high', open_url: null })
    expect(summary.content.headline).toBe('2 alerts held by the hourly limit')
  })

  it('flattens an earlier summary into a quiet summary', () => {
    deferred('burst:chat:3'); deferred('burst:chat:3')
    const first = releaseBuckets(db, NOW_S).summaries[0]!
    transition(db, first, { status: 'deferred', bucket: 'quiet', release_at: NOW_S }, NOW_S)
    deferred('quiet')
    const quiet = getNotification(db, releaseBuckets(db, NOW_S).summaries[0]!)!
    expect(quiet.content.headline).toBe('3 alerts during quiet hours')
    expect(quiet.content.items).toHaveLength(3)
  })

  it('never creates a second summary for a repeated release, and leaves future members alone', () => {
    deferred('quiet'); deferred('quiet')
    const later = deferred('quiet', {}, NOW_S + 600)
    expect(releaseBuckets(db, NOW_S).summaries).toHaveLength(1)
    expect(releaseBuckets(db, NOW_S)).toEqual({ released: 0, summaries: [] })
    expect(listByStatus(db, 'pending', 10).filter((r) => r.kind === 'summary')).toHaveLength(1)
    expect(getNotification(db, later)!.status).toBe('deferred')
  })
})
