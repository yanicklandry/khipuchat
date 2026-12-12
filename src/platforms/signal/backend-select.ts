/**
 * Which Signal backend `SIGNAL_BACKEND` selects. This module has no imports on
 * purpose: the platform capability gate reads it, and every platform sync entry
 * imports the gate.
 */

export type SignalBackend = 'beeper' | 'cli'

export function selectedSignalBackend(env: NodeJS.ProcessEnv = process.env): SignalBackend {
  return (env['SIGNAL_BACKEND'] ?? '').toLowerCase() === 'cli' ? 'cli' : 'beeper'
}
