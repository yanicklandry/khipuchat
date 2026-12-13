// composeActionSeams: the catalog for triage and the offer for the notifier over one shared
// registry (Req 3.1 to 3.5, 13.5; D12, D14, D15). Imported outside src/actions only by
// src/daemon-wiring.ts. Cheap and side-effect free: no file read and no database access until
// the first call; settings come only from the env passed in, never process.env.
import type { ActionCatalog } from '../triage/action-catalog'
import type { ApprovalOffer } from '../notify/approval-offer'
import { createActionCatalog } from './catalog-view'
import { createApprovalOffer, type OfferDeps } from './offer-view'
import { getSharedRegistry, type RegistrySource } from './registry'

export interface ActionSeams { readonly catalog: ActionCatalog; readonly offer: ApprovalOffer }
export interface ComposeSeamsOptions {
  readonly env: Readonly<Record<string, string | undefined>>
  /** default getSharedRegistry(env) */
  readonly registry?: RegistrySource
  readonly offerDeps?: OfferDeps
}

const EMPTY: ActionSeams = Object.freeze({ catalog: Object.freeze({ listActions: () => [] }), offer: Object.freeze({ offer: () => false }) })

export function composeActionSeams(options: ComposeSeamsOptions): ActionSeams {
  try {
    const registry = options.registry ?? getSharedRegistry(options.env)
    return { catalog: createActionCatalog(registry), offer: createApprovalOffer(registry, options.offerDeps) }
  } catch {
    return EMPTY
  }
}
