import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import {
  ackApprovals, getApprovalConsumerStatus, insertApproval, readApprovals, registerApprovalConsumer, removeApprovalConsumer,
} from '../src/notify/approvals'
import { NOW_S, openArchive } from './fixtures/notify-fixtures'

let db: Database.Database
beforeEach(() => { db = openArchive() })
const approve = (notificationId: number): number => insertApproval(db, {
  notification_id: notificationId, decision_id: 7, request_origin: null, request_key: null, action_id: 'adv-report', params: { t: notificationId }, approved_at: NOW_S, approved_via: 'page',
})

describe('approval feed (Req 11.5, 11.6)', () => {
  it('registers at now or beginning, idempotently', () => {
    approve(1); approve(2)
    expect(registerApprovalConsumer('late')).toBe(2)
    expect(registerApprovalConsumer('early', { startFrom: 'beginning' })).toBe(0)
    approve(3)
    expect(registerApprovalConsumer('late', { startFrom: 'beginning' })).toBe(2)
    expect(readApprovals('late').records.map((r) => r.notification_id)).toEqual([3])
  })

  it('reads in order with limit clamping, never writing', () => {
    for (let i = 1; i <= 5; i++) approve(i)
    registerApprovalConsumer('runner', { startFrom: 'beginning' })
    const batch = readApprovals('runner', { limit: 2 })
    expect(batch.records.map((r) => r.approval_id)).toEqual([1, 2])
    expect(batch.ackId).toBe(2)
    expect(batch.records[0]).toMatchObject({ action_id: 'adv-report', params: { t: 1 }, decision_id: 7, approved_via: 'page' })
    expect(readApprovals('runner', { limit: 0 }).records).toHaveLength(1)
    expect(readApprovals('runner').records).toHaveLength(5)
  })

  it('acks monotonically with range checks and the feed error codes', () => {
    approve(1); approve(2)
    registerApprovalConsumer('runner', { startFrom: 'beginning' })
    expect(ackApprovals('runner', 2)).toBe(2)
    expect(ackApprovals('runner', 1)).toBe(2)
    expect(() => ackApprovals('runner', 3)).toThrow(expect.objectContaining({ code: 'ack_out_of_range' }))
    expect(() => ackApprovals('runner', -1)).toThrow(expect.objectContaining({ code: 'invalid_ack' }))
    expect(() => readApprovals('ghost')).toThrow(expect.objectContaining({ code: 'unknown_consumer' }))
    expect(() => registerApprovalConsumer('Bad Name')).toThrow(expect.objectContaining({ code: 'invalid_consumer_name' }))
    expect(removeApprovalConsumer('runner')).toBe(true)
    expect(removeApprovalConsumer('runner')).toBe(false)
  })

  it('rejects a second approval for the same notification', () => {
    approve(1)
    expect(() => approve(1)).toThrow(/UNIQUE/)
  })

  it('reports consumer status lag', () => {
    approve(1); approve(2); approve(3)
    registerApprovalConsumer('runner', { startFrom: 'beginning' })
    ackApprovals('runner', 1)
    expect(getApprovalConsumerStatus().map(({ consumer, last_approval_id, pending }) => ({ consumer, last_approval_id, pending })))
      .toEqual([{ consumer: 'runner', last_approval_id: 1, pending: 2 }])
  })
})
