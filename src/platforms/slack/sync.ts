// Stays above dotenv: LAUNCH_ENV must be captured before the run-directory .env is loaded.
import { LAUNCH_ENV, resolveDbPathOrExit } from '../../db-path'
import 'dotenv/config'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../../db'
import { exitIfHostUnsupported } from '../../platform-capabilities'
import { parseSyncArgs, runSyncEntrypoint } from '../../sync-runner'
import { runIngest } from '../../ingest-context'
import { isIndexed } from '../../vec-db'
import { embedNewChats, embedNewMessages } from '../../index-embeddings'
import type { Platform, PlatformAdapter } from '../types'
import type { AccountCredentials } from '../../account-registry'
import { createCycleSession, runSlackCycle, SlackCycleError, type CycleContext } from './cycle'
import { systemClock } from './rate-limiter'
import { redactSecrets } from './redact'
import type { CycleMode } from './scheduler'
import { resolveSlackSettings } from './settings'

export { hashStr, mapChat, mapMessage } from './mapping'
export { SlackCycleError } from './cycle'

export interface SlackAdapterOptions {
  /** default 'daemon' */
  readonly mode?: CycleMode
  /** one-shot --force: re-read every conversation's history */
  readonly force?: boolean
  readonly deps?: Partial<Pick<CycleContext, 'clock' | 'fetch' | 'env' | 'log' | 'historical' | 'embed'>>
}

/**
 * Runs history reads inside a message-events backfill scope. Inside a daemon cycle it
 * nests in runAdapterCycle's outer scope, which counts its events (decision D11).
 */
export async function defaultHistorical<T>(fn: () => Promise<T>): Promise<T> {
  const outcome = await runIngest('backfill', fn)
  if (outcome.ok) return outcome.result
  throw outcome.error
}

async function defaultEmbed(chatIds: readonly number[]): Promise<void> {
  if (isIndexed('messages')) await embedNewMessages([...chatIds])
  if (isIndexed('chats')) await embedNewChats([...chatIds])
}

/**
 * One adapter per Slack account (one workspace). In daemon mode both entry points
 * resolve after every cycle report, auth failures and skips included, so the daemon
 * never fails on Slack errors (9.5) and message-events records the sync time (D1).
 * In one-shot mode a misconfiguration or failed identity check rejects.
 */
export function createSlackAdapter(
  account: string, credentials: AccountCredentials, options: SlackAdapterOptions = {},
): PlatformAdapter {
  const mode = options.mode ?? 'daemon'
  const deps = options.deps ?? {}
  const env = deps.env ?? process.env
  const log = deps.log ?? ((line: string) => console.log(line))
  const session = createCycleSession()
  let running = false

  const cycle = async (db: Database.Database): Promise<void> => {
    if (running) {
      log(`[slack/${account}] previous cycle still running; skipped`)
      return
    }
    running = true
    try {
      await runSlackCycle({
        db, account, fields: credentials.fields, env, session, log,
        clock: deps.clock ?? systemClock,
        fetch: deps.fetch ?? globalThis.fetch,
        historical: deps.historical ?? defaultHistorical,
        // The daemon rebuilds embeddings itself after a cycle with new messages.
        embed: deps.embed ?? (mode === 'one-shot' ? defaultEmbed : undefined),
      }, { mode, force: options.force === true })
    } catch (err) {
      if (err instanceof SlackCycleError) throw err
      const message = err instanceof Error ? err.message : String(err)
      throw new Error(redactSecrets(message, Object.values(credentials.fields)))
    } finally {
      running = false
    }
  }

  return {
    platform: 'slack' as Platform,
    account,
    pollIntervalMs: resolveSlackSettings(credentials.fields, env).settings.watchedIntervalMs,
    runBackfill: cycle,
    // `since` is ignored: read positions are kept per conversation.
    syncIncremental: (db: Database.Database) => cycle(db),
    startListener(_db: Database.Database): void {},
  }
}

export const slackAdapter: PlatformAdapter = createSlackAdapter('default', {
  name: 'default',
  fields: {
    SLACK_USER_TOKEN: process.env['SLACK_USER_TOKEN'] ?? '',
    SLACK_COOKIE: process.env['SLACK_COOKIE'] ?? '',
  },
})

async function main(): Promise<void> {
  exitIfHostUnsupported('slack')
  const db = initDb(resolveDbPathOrExit({ env: LAUNCH_ENV }))
  const { force } = parseSyncArgs(process.argv)
  await runSyncEntrypoint('slack', (a, c) => createSlackAdapter(a, c, { mode: 'one-shot', force }), db, process.argv)
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
}
