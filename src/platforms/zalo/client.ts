/**
 * ZaloClient: a narrow, mockable port over the unofficial `zca-js` library.
 *
 * Owns QR login, local session persistence (write/read cookie+imei+userAgent),
 * reconnect-from-session, friend enumeration, profile lookup, and the message
 * listener lifecycle.
 * `zca-js` is dynamically imported so tests never load or log into the real
 * library. Session credentials are stored only on the local machine and are
 * never transmitted anywhere except Zalo.
 *
 * Confirmed against zca-js@2.2.0 (see tasks.md ## Implementation Notes).
 */
import { writeFileSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { spawn } from 'child_process'
import { readSession, writeSession, resolveSessionPath, type SavedSession } from './session'
import { parseUserInfo, type ZaloUserProfile } from './user-info'
import { fetchNicknames, type NicknameApi, type Nicknames } from './nicknames'
import { catchUpOnMissedMessages, type MissedMessagesListener } from './missed-messages'

export enum ZaloThreadType {
  User = 0,
  Group = 1,
}

export interface ZaloThread {
  threadId: string
  name: string
}

export interface ZaloMessage {
  msgId: string
  threadId: string
  threadType: ZaloThreadType
  isSelf: boolean
  senderId: string | null
  senderName: string | null
  /** Raw content: string for text messages, non-string for rich/attachment content. */
  content: unknown
  /** Epoch milliseconds. */
  ts: number
  /** True when sent while khipuchat was not connected and fetched by the catch-up request. */
  missed?: boolean
}

export interface ZaloClient {
  /** Enumerate DM contacts/threads to seed chat metadata (best-effort; may be empty). */
  getFriends(): Promise<ZaloThread[]>
  /** Nicknames the user gave to contacts, or null when the list could not be read. */
  getNicknames(): Promise<Nicknames | null>
  /** Look up profiles for at most one batch of uids. Rejects on transport or API error. */
  lookupProfiles(uids: readonly string[]): Promise<ZaloUserProfile[]>
  /** Register a handler for live messages and for those missed since the last connection. */
  onMessage(handler: (msg: ZaloMessage) => void): void
  /** Begin listening (idempotent). */
  start(): void
  /**
   * Stop the listener and release the session connection. Rejects, once, when the
   * connection failed or never opened, or when Zalo did not finish sending the missed
   * messages, so the caller does not record a clean sync.
   */
  stop(): Promise<void>
}

export interface CreateZaloClientOptions {
  /** Session credential file location; defaults to a local path when omitted. */
  sessionPath?: string
  debug?: boolean
}

// ── Confirmed zca-js@2.2.0 shapes (only the fields this adapter reads) ──────────

interface RawUser { userId: string; displayName?: string; zaloName?: string }

interface RawTMessage {
  msgId: string
  uidFrom: string
  dName: string
  ts: string
  content: unknown
}

interface RawMessage {
  type: number // ThreadType: User=0, Group=1
  threadId: string
  isSelf: boolean
  data: RawTMessage
}

type RawListener = MissedMessagesListener<RawMessage> & {
  on(event: 'message', cb: (m: RawMessage) => void): void
  on(event: 'connected', cb: () => void): void
  /** An Error for one unreadable event; a `ws` error event for a socket failure. */
  on(event: 'error', cb: (err: unknown) => void): void
  start(opts?: { retryOnClose?: boolean }): void
  stop(): void
}

interface RawApi extends NicknameApi {
  listener: RawListener
  getAllFriends(count?: number, page?: number): Promise<RawUser[]>
  getUserInfo(userId: string | string[]): Promise<unknown>
}

// LoginQRCallbackEventType (zca-js): QRCodeGenerated=0, QRCodeScanned=2, GotLoginInfo=4
const QR_GENERATED = 0
const QR_SCANNED = 2
const GOT_LOGIN_INFO = 4

interface RawQrEvent {
  type: number
  data: { code?: string; image?: string; imei?: string; userAgent?: string; cookie?: unknown } | null
}

interface RawZalo {
  login(creds: SavedSession): Promise<RawApi>
  loginQR(
    options?: { userAgent?: string; language?: string; qrPath?: string },
    callback?: (event: RawQrEvent) => void,
  ): Promise<RawApi>
}

interface ZaloModule {
  Zalo: new (options?: Record<string, unknown>) => RawZalo
}


function normalize(m: RawMessage): ZaloMessage {
  return {
    msgId: m.data.msgId,
    threadId: m.threadId,
    threadType: m.type === ZaloThreadType.Group ? ZaloThreadType.Group : ZaloThreadType.User,
    isSelf: Boolean(m.isSelf),
    senderId: m.data.uidFrom || null,
    senderName: m.data.dName || null,
    content: m.data.content,
    ts: Number(m.data.ts) || 0,
  }
}

/** Why the socket failed: the error code, or its message when there is no code. */
function socketFailureReason(event: unknown): string {
  const cause = ((event as { error?: unknown } | null)?.error ?? event) as { code?: unknown; message?: unknown } | null
  return String(cause?.code || cause?.message || 'unknown reason')
}

function wrapApi(api: RawApi): ZaloClient {
  let started = false
  let connected = false
  let stopped = false
  let failure: Error | null = null
  let handler: (msg: ZaloMessage) => void = () => {}
  let missed: { isComplete(): boolean } | null = null

  // zca-js emits 'error' on an EventEmitter: with no handler, a socket failure is
  // thrown as an uncaught exception and ends the process, with every other platform.
  function watchConnection(): void {
    api.listener.on('connected', () => { connected = true })
    api.listener.on('error', (event) => {
      // Stopping before the socket opened makes ws report an abort after stop() returned.
      if (stopped) return
      if (event instanceof Error) {
        // One event zca-js could not read. Name only: a parse error can quote the message.
        console.error(`[zalo] Skipped an event that could not be read (${event.name}).`)
        return
      }
      failure ??= new Error(`Zalo connection failed (${socketFailureReason(event)}). The next sync tries again.`)
    })
  }

  return {
    async getFriends(): Promise<ZaloThread[]> {
      const users = await api.getAllFriends().catch(() => [] as RawUser[])
      return users.map((u) => ({ threadId: u.userId, name: u.displayName || u.zaloName || u.userId }))
    },
    getNicknames: () => fetchNicknames(api),
    async lookupProfiles(uids): Promise<ZaloUserProfile[]> {
      return parseUserInfo(await api.getUserInfo([...uids]), uids)
    },
    onMessage(callback): void {
      handler = callback
      api.listener.on('message', (m) => callback(normalize(m)))
    },
    start(): void {
      if (!started) {
        watchConnection()
        missed = catchUpOnMissedMessages<RawMessage>(api.listener, (m) => {
          if (!stopped) handler({ ...normalize(m), missed: true })
        })
      }
      started = true
      api.listener.start()
    },
    async stop(): Promise<void> {
      if (stopped) return
      stopped = true
      api.listener.stop()
      if (failure) throw failure
      if (started && !connected) {
        throw new Error('Zalo connection did not open before the capture window ended. The next sync tries again.')
      }
      if (missed !== null && !missed.isComplete()) {
        throw new Error('Zalo did not send all missed messages before the capture window ended. The next sync tries again.')
      }
    },
  }
}

async function loginWithQr(zalo: RawZalo, sessionPath: string): Promise<RawApi> {
  return zalo.loginQR({}, (event) => {
    // The login QR is Zalo's PNG image; `data.code` is only an identifier, and a QR
    // re-drawn from it is NOT recognised by the Zalo app as a login request.
    if (event.type === QR_GENERATED && event.data?.image) {
      const qrFile = path.join(tmpdir(), 'khipu-zalo-qr.png')
      writeFileSync(qrFile, event.data.image.replace(/^data:image\/png;base64,/, ''), 'base64')
      console.log(`[zalo] Login QR saved to ${qrFile}. Scan it with the QR scanner inside the Zalo app.`)
      if (process.platform === 'darwin') spawn('open', [qrFile], { stdio: 'ignore', detached: true }).unref()
    } else if (event.type === QR_SCANNED) {
      console.log('[zalo] QR scanned — finishing login…')
    } else if (event.type === GOT_LOGIN_INFO && event.data?.imei && event.data.userAgent) {
      writeSession(sessionPath, { imei: event.data.imei, cookie: event.data.cookie, userAgent: event.data.userAgent })
      console.log(`[zalo] Session saved to ${sessionPath}. Later syncs reconnect without a QR scan.`)
    }
  })
}

/** Why Zalo could not be reached, or null when the sign-in failed for any other reason. */
function networkFailureReason(err: unknown): string | null {
  if (!(err instanceof Error)) return null
  const fetchFailure = err instanceof TypeError && (err.message === 'fetch failed' || err.message === 'terminated')
  if (!fetchFailure && err.name !== 'TimeoutError' && err.name !== 'AbortError') return null
  const code = (err.cause as { code?: unknown } | undefined)?.code
  return typeof code === 'string' && code !== '' ? code : err.message
}

/** Logs in (saved session or QR) and resolves a connected client. */
export async function createZaloClient(opts: CreateZaloClientOptions = {}): Promise<ZaloClient> {
  const { debug = false } = opts
  const sessionPath = resolveSessionPath(opts.sessionPath)

  // Dynamic import so tests mock zca-js without touching the network.
  const mod = (await import('zca-js')) as unknown as ZaloModule
  // selfListen:true so outgoing (isSelf) DMs are captured too, for a full archive.
  const zalo = new mod.Zalo({ selfListen: true, logging: debug, checkUpdate: false })

  const saved = readSession(sessionPath)
  if (saved) {
    try {
      return wrapApi(await zalo.login(saved))
    } catch (err) {
      const unreachable = networkFailureReason(err)
      if (unreachable !== null) {
        // `khipu doctor` advises removing the file when it reads "was rejected" (src/doctor/sync-log.ts).
        throw new Error(
          `Could not reach Zalo to sign in (${unreachable}). The saved session at ${sessionPath} is kept and the next sync tries again.`,
        )
      }
      const m = err instanceof Error ? err.message : String(err)
      throw new Error(
        `Saved Zalo session at ${sessionPath} was rejected (${m}). Remove that file and re-run to scan a new QR code. ` +
          'zca-js is an unofficial client and carries account-lock risk.',
      )
    }
  }

  try {
    return wrapApi(await loginWithQr(zalo, sessionPath))
  } catch (err) {
    const m = err instanceof Error ? err.message : String(err)
    throw new Error(`Zalo QR login failed (${m}). zca-js is an unofficial client and carries account-lock risk.`)
  }
}
