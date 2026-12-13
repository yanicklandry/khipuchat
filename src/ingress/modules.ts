import type { IngressModule } from './types'
import { presenceIngressModule } from '../presence/ingress-module'
import { notifyIngressModule } from '../notify/ingress-module'

// The single, auditable list of internet-facing route modules. A feature joins
// the ingress with one import and one entry here, and nowhere else.
export const INGRESS_MODULES: readonly IngressModule[] = [presenceIngressModule, notifyIngressModule]
