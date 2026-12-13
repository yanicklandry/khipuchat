// The single injected decision point for "Do it" buttons on verdict notifications (Req 8.3,
// 11.7). The default never offers anything, permanently: action-runner injects its own offer
// through the daemon wiring (DaemonSharedWiring.approvalOffer, D12, D17) and never edits this file.
import type { SuggestedAction } from '../triage/types'

export interface ApprovalOffer {
  /** Synchronous, side-effect free; called once per verdict notification at send time. */
  offer(action: SuggestedAction, decisionId: number): boolean
}

export const NO_APPROVAL_OFFER: ApprovalOffer = Object.freeze({ offer: () => false })

/** Permanently returns NO_APPROVAL_OFFER. Never edited by another spec. */
export function defaultApprovalOffer(): ApprovalOffer {
  return NO_APPROVAL_OFFER
}

let reportedThrow = false

/** Calls the offer; a throwing offer counts as false and logs one line per process. */
export function safeOffer(offer: ApprovalOffer, action: SuggestedAction, decisionId: number, log: (line: string) => void = console.error): boolean {
  try {
    return offer.offer(action, decisionId) === true
  } catch {
    if (!reportedThrow) {
      reportedThrow = true
      log('[notify] approval offer error')
    }
    return false
  }
}
