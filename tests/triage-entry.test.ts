import { describe, it, expect, vi } from 'vitest'
import type { ActionCatalog } from '../src/triage/action-catalog'

const catalog: ActionCatalog = { listActions: () => [] }
const runTriageCli = vi.fn(async () => 3)
const loadTriageCliEnv = vi.fn()

vi.mock('../src/daemon-wiring', () => ({ composeSharedWiring: () => ({ actionCatalog: catalog }) }))
vi.mock('../src/triage/cli', () => ({ runTriageCli, loadTriageCliEnv }))

describe('khipu triage entry script (Req 12.1, D14)', () => {
  it('passes shared.actionCatalog from the wiring to runTriageCli and sets the exit code', async () => {
    const before = process.exitCode
    await import('../src/cli-entries/triage-cli')
    await vi.waitFor(() => { expect(process.exitCode).toBe(3) })
    process.exitCode = before
    expect(loadTriageCliEnv).toHaveBeenCalledOnce()
    expect(runTriageCli).toHaveBeenCalledWith(process.argv.slice(2), { catalog })
  })
})
