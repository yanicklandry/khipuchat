/**
 * The light composition module for collaborators one in-daemon feature hands to
 * others (decisions D12, D14, D17). Used by daemon-services.ts (builds ctx.shared
 * once) and by the CLI entries `src/cli-entries/triage-cli.ts` and
 * `src/cli-entries/notify-cli.ts`, the only sanctioned outside consumers.
 *
 * Import rule (Req 11.10): only `import type` and composition functions (later:
 * action-runner's `composeActionSeams`). Never a service runtime, a start function,
 * daemon-services.ts, watch-events.ts, event-bus.ts, or db.ts, so a CLI entry can
 * load it without pulling in the daemon.
 *
 * Field ownership (decision D17): created empty here. triage-agent adds
 * `readonly actionCatalog?: ActionCatalog` (with `import type { ActionCatalog } from
 * './triage/action-catalog'`) and notifier adds `readonly approvalOffer?: ApprovalOffer`
 * (with `import type { ApprovalOffer } from './notify/approval-offer'`). action-runner
 * only fills the composeSharedWiring body, reading configuration from `env`, never
 * from process.env.
 */
import type { ActionCatalog } from './triage/action-catalog'
import type { ApprovalOffer } from './notify/approval-offer'
import { composeActionSeams } from './actions/seams'

/** Collaborators one feature hands to others. Every field is optional: absent means "use your own empty default". */
export interface DaemonSharedWiring {
  /** Added by triage-agent (D17); filled by action-runner's composeActionSeams; read by triage (daemon entry and CLI entry). */
  readonly actionCatalog?: ActionCatalog
  /** Added by notifier (D17); filled by action-runner's composeActionSeams; read by notifier (daemon entry and CLI entry). */
  readonly approvalOffer?: ApprovalOffer
}

/** Filled by action-runner (D12, D17): its catalog for triage and its Do it offer for the notifier, from `env` only. */
export function composeSharedWiring(env: NodeJS.ProcessEnv): DaemonSharedWiring {
  const seams = composeActionSeams({ env })
  return { actionCatalog: seams.catalog, approvalOffer: seams.offer }
}
