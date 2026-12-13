// The notifier service entry (D12, D16, D17): the body of the 'notifier' DAEMON_SERVICES entry.
// Type-only import of the daemon types: erased at compile time, so no runtime edge to the
// daemon registry. Reads the action-runner offer from shared.approvalOffer (default: none).
import type { DaemonSharedWiring, ServiceHandle } from '../daemon-services'
import { startNotifier, type StartNotifierOptions } from './runtime'

export function notifierService(params: {
  readonly env: NodeJS.ProcessEnv
  readonly mode: 'watch' | 'once'
  readonly shared: DaemonSharedWiring
}, overrides: Omit<StartNotifierOptions, 'env' | 'mode' | 'offer'> = {}): ServiceHandle | null {
  return startNotifier({ ...overrides, env: params.env, mode: params.mode, offer: params.shared.approvalOffer ?? undefined })
}
