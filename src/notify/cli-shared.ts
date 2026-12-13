// Shared types of the `khipu notify` subcommands.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { PresenceSnapshot } from '../presence/types'
import type { ApprovalOffer } from './approval-offer'
import type { FetchLike } from './channels/http'

export interface RunNotifyCliOptions {
  /** from the entry script (shared.approvalOffer); default defaultApprovalOffer() */
  readonly offer?: ApprovalOffer
  /** default process.env */
  readonly env?: NodeJS.ProcessEnv
  readonly out?: (line: string) => void
  readonly err?: (line: string) => void
  /** test seams */
  readonly openDb?: () => Database.Database
  readonly fetchImpl?: FetchLike
  readonly nowMs?: () => number
  readonly presence?: () => PresenceSnapshot | null
  readonly readFile?: (path: string) => string | null
}

export interface NotifyCliCtx {
  readonly out: (line: string) => void
  readonly err: (line: string) => void
  readonly env: NodeJS.ProcessEnv
  readonly offer: ApprovalOffer
  readonly db: () => Database.Database
  readonly nowMs: () => number
  readonly options: RunNotifyCliOptions
  readonly values: Readonly<Record<string, string | boolean | undefined>>
}

export const iso = (s: number | null): string => (s === null ? '-' : new Date(s * 1000).toISOString().replace('.000Z', 'Z'))
