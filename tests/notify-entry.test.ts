import { describe, it, expect, vi } from 'vitest'
import type { ApprovalOffer } from '../src/notify/approval-offer'

const approvalOffer: ApprovalOffer = { offer: () => true }
const runNotifyCli = vi.fn(async () => 4)
const loadNotifyCliEnv = vi.fn()

vi.mock('../src/daemon-wiring', () => ({ composeSharedWiring: () => ({ approvalOffer }) }))
vi.mock('../src/notify/cli', () => ({ runNotifyCli, loadNotifyCliEnv }))

describe('khipu notify entry script (Req 11.7, D14, D17)', () => {
  it('passes shared.approvalOffer from the wiring to runNotifyCli and sets the exit code', async () => {
    const before = process.exitCode
    await import('../src/cli-entries/notify-cli')
    await vi.waitFor(() => { expect(process.exitCode).toBe(4) })
    process.exitCode = before
    expect(loadNotifyCliEnv).toHaveBeenCalledOnce()
    expect(runNotifyCli).toHaveBeenCalledWith(process.argv.slice(2), { offer: approvalOffer })
  })
})
