import { isLoopbackHost } from '../loopback'

// Where the web UI listens, and the guard against exposing the archive without
// credentials. Pure: the env is injected and nothing is read besides it.

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 3333

export type WebBindResult =
  | { readonly ok: true; readonly host: string; readonly port: number }
  | { readonly ok: false; readonly message: string }

/** Null when the setting is not a port number. */
function parsePort(raw: string): number | null {
  const port = /^\d+$/.test(raw) ? Number(raw) : 0
  return port >= 1 && port <= 65535 ? port : null
}

/** WEB_HOST default 127.0.0.1, WEB_PORT default 3333. Non-loopback requires WEB_USER and WEB_PASS. */
export function resolveWebBind(env: NodeJS.ProcessEnv = process.env): WebBindResult {
  const host = env['WEB_HOST']?.trim() || DEFAULT_HOST
  const rawPort = env['WEB_PORT']?.trim()
  const port = rawPort ? parsePort(rawPort) : DEFAULT_PORT
  if (port === null) {
    return { ok: false, message: `Web UI: WEB_PORT must be an integer from 1 to 65535 (got ${JSON.stringify(rawPort)}).` }
  }
  // The same truthiness test the routes use to decide whether to ask for a password.
  if (!isLoopbackHost(host) && !(env['WEB_USER'] && env['WEB_PASS'])) {
    return {
      ok: false,
      message: `Web UI: basic-auth credentials are required to listen on non-loopback host ${JSON.stringify(host)}; set both WEB_USER and WEB_PASS.`,
    }
  }
  return { ok: true, host, port }
}
