// The verdict and approval intakes over the triage verdict feed and the notifier approval feed,
// as the consumer `action-runner` on both (Req 4.1, 4.2, 4.4, 4.10, 5.6, 11.4).
import type Database from 'better-sqlite3-multiple-ciphers'
import { ackApprovals, readApprovals, registerApprovalConsumer, type ApprovalRecord } from '../notify/approvals'
import { ackVerdicts, readVerdicts, registerVerdictConsumer, type VerdictRecord } from '../triage/outbox'
import { createIntake, type FeedPort, type Intake } from './intake-common'
import { paramsHash } from './params-schema'
import { configVersion } from './run-context'
import type { RegistrySource } from './registry'
import type { RunService } from './run-service'
import { insertRun } from './run-store'

export const CONSUMER = 'action-runner'

export function verdictFeed(): FeedPort<VerdictRecord> {
  return {
    register: () => registerVerdictConsumer(CONSUMER, { startFrom: 'now' }),
    read: (limit) => readVerdicts(CONSUMER, { limit }),
    ack: (id) => ackVerdicts(CONSUMER, id),
  }
}

export function approvalFeed(db: Database.Database): FeedPort<ApprovalRecord> {
  return {
    register: () => registerApprovalConsumer(CONSUMER, { startFrom: 'now' }, db),
    read: (limit) => readApprovals(CONSUMER, { limit }, db),
    ack: (id) => ackApprovals(CONSUMER, id, db),
  }
}

interface IntakeDeps { readonly db: Database.Database; readonly registry: RegistrySource; readonly service: RunService; readonly nowS: () => number; readonly log: (line: string) => void }

export function createVerdictIntake(deps: IntakeDeps & { readonly feed: FeedPort<VerdictRecord> }): Intake {
  return createIntake({
    name: 'verdict', feed: deps.feed, idOf: (r) => r.decision_id, log: deps.log,
    handle: (r) => { deps.service.createFromVerdict(r) },
    giveUp: (r) => {
      const sa = r.verdict.suggested_action
      if (sa === null) return
      insertRun(deps.db, {
        action_id: sa.id, params: sa.params, params_hash: paramsHash(sa.params), source: 'verdict', decision_id: r.decision_id, decision_outcome: r.outcome,
        approval_id: null, notification_id: null, suggested_at: r.created_at, target_host: 'server', timeout_s: 0, config_version: configVersion(deps.registry),
      }, { status: 'rejected', reason: 'internal_error' }, deps.nowS())
    },
  })
}

export function createApprovalIntake(deps: IntakeDeps & { readonly feed: FeedPort<ApprovalRecord> }): Intake {
  return createIntake({
    name: 'approval', feed: deps.feed, idOf: (r) => r.approval_id, log: deps.log,
    handle: (r) => { deps.service.createFromApproval(r) },
    giveUp: (r) => {
      insertRun(deps.db, {
        action_id: r.action_id, params: r.params, params_hash: paramsHash(r.params), source: 'approval', decision_id: r.decision_id, decision_outcome: null,
        approval_id: r.approval_id, notification_id: r.notification_id, suggested_at: null, target_host: 'server', timeout_s: 0,
        config_version: configVersion(deps.registry),
      }, { status: 'rejected', reason: 'internal_error', approved_by: r.approved_via, approved_at: r.approved_at, report_state: 'pending' }, deps.nowS())
    },
  })
}
