// Shared contracts for the Zalo PC full-history importer (zalo-full-history spec).
// Types only: no runtime logic lives here.

/** A conversation as listed by Zalo PC's renderer store. */
export interface ZaloPcConversation {
  uid: string
  name: string
  /** null when Zalo PC did not say either way. */
  isGroup: boolean | null
  /** Official Account (Zalo PC sets `oaInfo`; types 5 and 7). Confirmed in task 1.3. */
  isOfficialAccount: boolean
}

/** One message row from Zalo PC's renderer store, normalized to strings. */
export interface ZaloPcRow {
  /** May carry a "_NNN" device suffix on multi-device copies. */
  msgId: string
  cliMsgId: string
  /** "0" means sent by the logged-in user. */
  fromUid: string
  /** The conversation uid. */
  toUid: string
  /** Epoch milliseconds, as a string. */
  sendDttm: string
  serverTime: string | null
  msgType: number
  /** A string for text messages, an object for media/links, null when absent. */
  message: string | Record<string, unknown> | null
  dName: string | null
}

/** Keyset cursor: fetch messages strictly older than this one. */
export interface PageCursor {
  sendDttm: string
  msgId: string
}

/** Why a renderer call failed: only 'exception' and 'decode' suggest Zalo PC internals changed. */
export type AttachCause = 'timeout' | 'protocol' | 'exception' | 'decode' | 'connect'

export type ImportStep = 'locate' | 'launch' | 'attach' | 'login' | 'shape' | 'account' | 'read'

/** Emitted by the store wait for progress lines. */
export interface WaitProgress {
  /** Milliseconds since the wait began. */
  elapsedMs: number
  /** The wait budget in milliseconds. */
  maxMs: number
  /** True only for the first event of a wait. */
  first: boolean
}

export type ImportError =
  | { kind: 'not_installed'; step: 'locate'; searched: string[] }
  /** This Zalo PC version refuses to start with a debugging port; found before touching the app. */
  | { kind: 'debugging_blocked'; step: 'locate'; zaloVersion: string }
  /** untouched: failed before Zalo PC was quit or opened, so there is nothing to relaunch. */
  | { kind: 'launch_failed'; step: 'launch'; message: string; untouched?: true }
  | { kind: 'attach_failed'; step: 'attach'; message: string; cause?: AttachCause }
  | { kind: 'not_logged_in'; step: 'login' }
  | { kind: 'shape_unrecognised'; step: 'shape'; detail: string; zaloVersion: string | null }
  /**
   * The store never became available within the wait: possibly just slow, unlike shape_unrecognised.
   * detail: the last pending state, e.g. "module loader not started", "store module not loaded yet",
   * or "renderer exception: <text>".
   */
  | { kind: 'store_not_ready'; step: 'shape'; zaloVersion: string | null; waitedMs: number; detail: string }
  | {
      kind: 'account_mismatch'
      step: 'account'
      /** null when the account has no uid yet but the uid is linked to `boundAccount`. */
      expectedUid: string | null
      actualUid: string
      boundAccount?: string
    }
  | { kind: 'uid_store_invalid'; step: 'account'; path: string }
  | { kind: 'connection_lost'; step: 'read'; conversationsDone: number }
  /** The operator pressed Ctrl-C (or the process got SIGTERM); teardown still ran. */
  | { kind: 'interrupted'; step: 'read'; conversationsDone: number }

export type Result<T> = { ok: true; value: T } | { ok: false; error: ImportError }

/** What the automatic readiness check reports before any write. */
export interface ReadinessReport {
  zaloVersion: string
  chromium: string
  ownUid: string
  ownName: string
  dmCount: number
  /** unreadable: the sample DM failed to read; the import reports it as that DM's failure. */
  sample: { name: string; oldestTs: number | null; unreadable?: boolean }
}

export interface ImportSummary {
  conversations: number
  added: number
  alreadyPresent: number
  skipped: number
  failed: Array<{ name: string; reason: string }>
}

export interface Reporter {
  info(line: string): void
  progress(name: string, read: number): void
  warn(line: string): void
}
