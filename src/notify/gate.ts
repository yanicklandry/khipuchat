// The delivery gate: queue, suppress as duplicate, or defer to a bucket (Req 5.2, 5.3, 6.1 to
// 6.4). Pure. Order: test rows queue; dedupe unless released; quiet hours for non-critical;
// burst unless released (critical too); hourly limit for non-critical unless released.
import type { GateCounts } from './gate-counts'
import type { QuietState } from './quiet-hours'
import type { CollapseConfig, DeferBucket, NotificationRow } from './types'

export type GateDecision =
  | { readonly kind: 'queue' }
  | { readonly kind: 'suppress'; readonly reason: 'duplicate' }
  | { readonly kind: 'defer'; readonly bucket: DeferBucket; readonly releaseAt: number }

/** A request carrying an approval subject is a distinct question: never a duplicate, never merged. */
export const isApprovalRequest = (row: Pick<NotificationRow, 'kind' | 'approval'>): boolean => row.kind === 'request' && row.approval !== null
/** Status reason of a summary with critical members: it keeps bypassing quiet hours. */
export const CRITICAL_MEMBERS = 'critical_members'

export function decideGate(row: NotificationRow, counts: GateCounts, quiet: QuietState, cfg: CollapseConfig, nowS: number): GateDecision {
  if (row.kind === 'test') return { kind: 'queue' }
  const critical = row.urgency === 'critical' || (row.kind === 'summary' && row.status_reason === CRITICAL_MEMBERS)
  if (!row.released && !isApprovalRequest(row) && counts.duplicateWithinWindow) return { kind: 'suppress', reason: 'duplicate' }
  if (!critical && quiet.active && quiet.endsAt !== null) return { kind: 'defer', bucket: 'quiet', releaseAt: quiet.endsAt }
  if (!row.released && cfg.burst_window_s > 0 && counts.burstCount >= cfg.burst_max) {
    const start = counts.burstWindowStart ?? nowS
    return { kind: 'defer', bucket: `burst:${row.collapse_key}`, releaseAt: start + cfg.burst_window_s }
  }
  if (!critical && !row.released && counts.hourlyCount >= cfg.hourly_limit) {
    return { kind: 'defer', bucket: 'rate', releaseAt: (counts.hourlyOldest ?? nowS) + 3600 }
  }
  return { kind: 'queue' }
}
