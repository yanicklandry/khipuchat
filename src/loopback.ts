import { isIPv4 } from 'node:net'

// Shared by the web UI and the remote MCP settings, so neither depends on the other.

/** Whether a listen host is reachable from this machine only: 127.0.0.0/8, ::1, localhost. */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1')
  if (h === 'localhost' || h === '::1') return true
  const v4 = h.startsWith('::ffff:') ? h.slice('::ffff:'.length) : h
  return isIPv4(v4) && v4.startsWith('127.')
}
