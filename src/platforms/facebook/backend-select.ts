/**
 * Which Facebook backend `FACEBOOK_BACKEND` selects. This module has no imports
 * on purpose: the platform capability gate and the account registry read it,
 * and every platform sync entry imports the gate.
 */

export type FacebookBackend = 'beeper' | 'direct'

export function selectedFacebookBackend(env: NodeJS.ProcessEnv = process.env): FacebookBackend {
  return (env['FACEBOOK_BACKEND'] ?? '').trim().toLowerCase() === 'direct' ? 'direct' : 'beeper'
}
