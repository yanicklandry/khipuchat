/**
 * Names of Zalo direct-message chats: what counts as a real name, which name a
 * chat row receives, and the lookup of chats still named by their uid.
 */
import { getChatName, listChatsNamedByExternalId, renameChat } from '../../db'
import type { ZaloClient } from './client'
import type { ZaloUserProfile } from './user-info'
import type { Nicknames } from './nicknames'

/** A real name is non-blank after trimming and is not the contact's own uid. */
export function isRealName(value: string | null | undefined, uid: string): value is string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  return trimmed !== '' && trimmed !== uid
}

/** The display name if real, else the Zalo profile name if real, trimmed. */
export function pickProfileName({ uid, displayName, zaloName }: ZaloUserProfile): string | null {
  if (isRealName(displayName, uid)) return displayName.trim()
  if (isRealName(zaloName, uid)) return zaloName.trim()
  return null
}

/**
 * Name to write on a live chat row: a real candidate, else the stored real name,
 * else the uid as placeholder. Pass a null candidate for outgoing messages, so
 * the logged-in user's name never names the contact's chat.
 */
export function chooseChatName(account: string, uid: string, candidate: string | null): string {
  if (isRealName(candidate, uid)) return candidate.trim()
  const stored = getChatName('zalo', account, uid)
  return isRealName(stored, uid) ? stored : uid
}

/**
 * As chooseChatName, but the user's nickname for the contact wins, as in the Zalo app.
 * Without the nickname list (null) a stored real name stays: it may be a nickname.
 */
export function chooseContactName(
  account: string,
  uid: string,
  ownName: string | null,
  nicknames: Nicknames | null,
): string {
  const candidate = nicknames === null ? getChatName('zalo', account, uid) : nicknames.get(uid)
  return chooseChatName(account, uid, isRealName(candidate, uid) ? candidate : ownName)
}

export type NameLookup = Pick<ZaloClient, 'lookupProfiles'>

export interface NameResolutionOptions {
  /** Contacts per request; default 20, clamped to 1..20. */
  batchSize?: number
  /** Pause between consecutive batches; default 1500 ms. */
  pauseMs?: number
  /** Per-request timeout; default 15000 ms. */
  requestTimeoutMs?: number
  /** Injectable sleep for tests; default setTimeout-based. */
  sleep?: (ms: number) => Promise<void>
}

export interface RenamedChat {
  chatId: number
  uid: string
  name: string
}

export interface NameResolutionReport {
  /** uid-named chats found at the start of the step. */
  candidates: number
  renamed: RenamedChat[]
  /** candidates minus renamed. */
  remaining: number
  /** Batches that rejected or timed out. */
  failedBatches: number
  /** Total batches attempted. */
  batches: number
}

const MAX_BATCH_SIZE = 20
const DEFAULT_PAUSE_MS = 1500
const DEFAULT_TIMEOUT_MS = 15_000

type Candidate = { id: number; external_id: string }

function listCandidates(account: string): Candidate[] {
  try {
    return listChatsNamedByExternalId('zalo', account, 'private')
  } catch (err) {
    console.error(`[zalo] Could not list uid-named chats: ${safeErrorText(err)}`)
    return []
  }
}

/** One-line error text for the log, with uids, long numbers and quoted text removed. */
function safeErrorText(err: unknown, uids: readonly string[] = []): string {
  let text = err instanceof Error ? err.message : typeof err === 'string' ? err : 'unknown error'
  for (const uid of uids) text = text.split(`${uid}_0`).join('<redacted>').split(uid).join('<redacted>')
  return text.replace(/"[^"]*"|'[^']*'|\d{6,}(_\d+)?/g, '<redacted>').replace(/\s+/g, ' ').trim()
}

/** Rejects after `ms`; the abandoned request itself cannot be cancelled. */
async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms)
  })
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
  }
}

/** Renames the batch's chats that have a real name; a failed write skips only that chat. */
function applyProfiles(batch: Candidate[], profiles: ZaloUserProfile[], renamed: RenamedChat[]): void {
  const chatIds = new Map(batch.map((c) => [c.external_id, c.id]))
  for (const profile of profiles) {
    const chatId = chatIds.get(profile.uid)
    const name = pickProfileName(profile)
    if (chatId === undefined || name === null) continue
    try {
      renameChat(chatId, name)
      chatIds.delete(profile.uid)
      renamed.push({ chatId, uid: profile.uid, name })
    } catch (err) {
      console.error(`[zalo] Name update failed for chat ${chatId}: ${safeErrorText(err, [profile.uid, name])}`)
    }
  }
}

/**
 * Looks up every uid-named DM of the account in sequential, paused batches and
 * renames those Zalo has a name for. Never throws; no retry within a run.
 */
export async function resolveUidChatNames(
  lookup: NameLookup,
  account: string,
  options: NameResolutionOptions = {},
): Promise<NameResolutionReport> {
  const {
    batchSize = MAX_BATCH_SIZE,
    pauseMs = DEFAULT_PAUSE_MS,
    requestTimeoutMs = DEFAULT_TIMEOUT_MS,
    sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  } = options
  const report: NameResolutionReport = { candidates: 0, renamed: [], remaining: 0, failedBatches: 0, batches: 0 }

  const candidates = listCandidates(account)
  report.candidates = candidates.length
  const size = Number.isNaN(batchSize) ? MAX_BATCH_SIZE : Math.max(1, Math.min(MAX_BATCH_SIZE, Math.floor(batchSize)))
  const total = Math.ceil(candidates.length / size)

  try {
    for (let index = 0; index < total; index++) {
      if (index > 0) await sleep(pauseMs)
      const batch = candidates.slice(index * size, (index + 1) * size)
      const uids = batch.map((c) => c.external_id)
      const label = `batch ${index + 1} of ${total}`
      report.batches++
      try {
        const profiles = await withTimeout(lookup.lookupProfiles(uids), requestTimeoutMs)
        if (!profiles.some((p) => uids.includes(p.uid))) {
          console.log(`[zalo] Name lookup ${label} returned no matching profiles (${batch.length} contacts).`)
        }
        applyProfiles(batch, profiles, report.renamed)
      } catch (err) {
        report.failedBatches++
        console.error(`[zalo] Name lookup failed for ${label} (${batch.length} contacts): ${safeErrorText(err, uids)}`)
      }
    }
  } catch (err) {
    console.error(`[zalo] Name lookup stopped early: ${safeErrorText(err)}`)
  }

  report.remaining = report.candidates - report.renamed.length
  return report
}

/** Ids of the account's uid-named DMs; never throws. */
export function uidNamedChatIds(account: string): number[] {
  return listCandidates(account).map((c) => c.id)
}

/**
 * One-line summary for the sync log. The renamed count is
 * namedByCapture + report.renamed.length; null when namedByCapture and candidates are both 0.
 */
export function formatNameReport(report: NameResolutionReport, namedByCapture = 0): string | null {
  if (namedByCapture === 0 && report.candidates === 0) return null
  const failed = report.failedBatches > 0
    ? ` (${report.failedBatches} of ${report.batches} lookups failed)`
    : ''
  return `[zalo] Chat names: ${namedByCapture + report.renamed.length} renamed, ` +
    `${report.remaining} still named by uid${failed}.`
}
