import { describe, expect, it } from 'vitest'
import { NO_APPROVAL_OFFER, defaultApprovalOffer, safeOffer } from '../src/notify/approval-offer'
import type { SuggestedAction } from '../src/triage/types'

const action: SuggestedAction = { action_id: 'reply', params: {} } as unknown as SuggestedAction

describe('approval offer (Req 8.3, 11.7)', () => {
  it('defaults to never offering', () => {
    expect(defaultApprovalOffer()).toBe(NO_APPROVAL_OFFER)
    expect(safeOffer(defaultApprovalOffer(), action, 1)).toBe(false)
    expect(Object.isFrozen(NO_APPROVAL_OFFER)).toBe(true)
  })

  it('uses an injected offer, and counts only true as yes', () => {
    const seen: number[] = []
    expect(safeOffer({ offer: (_a, id) => { seen.push(id); return true } }, action, 7)).toBe(true)
    expect(safeOffer({ offer: () => 1 as unknown as boolean }, action, 8)).toBe(false)
    expect(seen).toEqual([7])
  })

  it('treats a throwing offer as false and logs one line per process, without the error text', () => {
    const lines: string[] = []
    const boom = { offer: (): boolean => { throw new Error('secret detail') } }
    expect(safeOffer(boom, action, 1, (l) => lines.push(l))).toBe(false)
    expect(safeOffer(boom, action, 2, (l) => lines.push(l))).toBe(false)
    expect(lines).toEqual(['[notify] approval offer error'])
  })
})
