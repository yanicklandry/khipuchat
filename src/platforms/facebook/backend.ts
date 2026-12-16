/**
 * Facebook backend selector: `beeper` (default, unchanged) or `direct` (the
 * fbbridge spool, no Beeper). Both emit `platform: 'facebook'`, so query
 * surfaces cannot tell them apart. `direct` never needs BEEPER_ACCESS_TOKEN.
 */

import type { AdapterFactory } from '../types'
import { createFacebookAdapter } from './sync'
import { createFacebookDirectAdapter } from './direct/sync'
import { selectedFacebookBackend } from './backend-select'

export { selectedFacebookBackend }
export type { FacebookBackend } from './backend-select'

export function resolveFacebookFactory(env: NodeJS.ProcessEnv = process.env): AdapterFactory {
  return selectedFacebookBackend(env) === 'direct' ? createFacebookDirectAdapter : createFacebookAdapter
}
