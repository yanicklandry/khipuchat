/**
 * Where the direct Facebook backend keeps its files, per account, and where the
 * fbbridge binary is. Pure path logic plus a small status-file reader.
 *
 * State directory (written by fbbridge, read here):
 *   cookies.json      the session (present = signed in)
 *   e2ee-device.db    encrypted-chat device keys
 *   spool/            records to ingest: 00000001.ndjson, ... (segments, rotated)
 *   spool.ndjson      records from bridges before segments (read first, then deleted)
 *   contacts.json     id => name cache
 *   status.json       last bridge state
 *   media/            downloaded images
 *   khipu-offset.json how far khipuchat has read the spool: { segment, offset } (written here)
 */

import fs from 'fs'
import os from 'os'
import path from 'path'

export const STATE_DIR_VAR = 'FB_DIRECT_STATE_DIR'
export const BRIDGE_BIN_VAR = 'FBBRIDGE_BIN'

/** Repository root (this file is src/platforms/facebook/direct/paths.ts). */
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..')

/**
 * State dir for an account: the account's own FB_DIRECT_STATE_DIR field, else
 * FB_DIRECT_STATE_DIR from the environment joined with the account, else
 * ~/.local/share/khipuchat/facebook/<account>. Account names never escape the
 * base folder.
 */
export function stateDirFor(
  account: string,
  fields: Readonly<Record<string, string>> = {},
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const own = fields[STATE_DIR_VAR]
  if (own) return path.resolve(own)
  const base = env[STATE_DIR_VAR] || path.join(home, '.local', 'share', 'khipuchat', 'facebook')
  return path.join(path.resolve(base), safeSegment(account))
}

/** One path segment: letters, digits, dot, dash, underscore; never "." or "..". */
export function safeSegment(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, '_')
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? '_' : cleaned
}

export function bridgeBinary(env: NodeJS.ProcessEnv = process.env): string {
  return env[BRIDGE_BIN_VAR] || path.join(REPO_ROOT, 'tools', 'fbbridge', 'bin', 'fbbridge')
}

/** The launchd label of an account's fbbridge agent: same segment as its state folder, so two accounts never share one. */
export function agentLabel(account: string): string {
  return `com.khipuchat.fbbridge.${safeSegment(account)}`
}

export const BUILD_HINT = 'Build it with: tools/fbbridge/build.sh (needs Go: brew install go)'

export const stateFiles = (dir: string) => ({
  cookies: path.join(dir, 'cookies.json'),
  /** Legacy single-file spool (segment 0). */
  spool: path.join(dir, 'spool.ndjson'),
  spoolDir: path.join(dir, 'spool'),
  contacts: path.join(dir, 'contacts.json'),
  status: path.join(dir, 'status.json'),
  offset: path.join(dir, 'khipu-offset.json'),
})

export interface BridgeStatus {
  state: string
  message?: string
  updatedAt: Date | null
  e2ee: boolean
}

/** The bridge's status.json, or null when absent or unreadable. */
export function readBridgeStatus(dir: string): BridgeStatus | null {
  let raw: unknown
  try {
    raw = JSON.parse(fs.readFileSync(stateFiles(dir).status, 'utf8'))
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const o = raw as Record<string, unknown>
  if (typeof o['state'] !== 'string') return null
  const at = typeof o['updated_at'] === 'string' ? new Date(o['updated_at']) : null
  return {
    state: o['state'],
    message: typeof o['message'] === 'string' ? o['message'] : undefined,
    updatedAt: at && !Number.isNaN(at.getTime()) ? at : null,
    e2ee: o['e2ee'] === true,
  }
}

/** States that need the owner to sign in again. */
export function needsOwner(state: string): boolean {
  return state === 'logged_out' || state === 'checkpoint'
}

/** id => name from contacts.json; empty when absent or unreadable. */
export function readContacts(dir: string): Map<string, string> {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFiles(dir).contacts, 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return new Map()
    return new Map(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'))
  } catch {
    return new Map()
  }
}
