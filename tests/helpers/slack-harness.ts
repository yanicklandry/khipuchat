import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../../src/db'
import { parseSlackCredentials } from '../../src/platforms/slack/auth'
import { createSlackClient, type SlackClient } from '../../src/platforms/slack/client'
import { createRateLimiter } from '../../src/platforms/slack/rate-limiter'
import { resolveSlackSettings, type SlackSettings } from '../../src/platforms/slack/settings'
import { createSlackStateStore, type SlackStateStore } from '../../src/platforms/slack/state-store'
import { createSlackTransport } from '../../src/platforms/slack/transport'
import { makeStoreMessage, type ChannelSyncDeps } from '../../src/platforms/slack/channel-sync'
import { FakeClock, FakeSlack, workspace } from './fake-slack'

export const TOKEN = 'xoxp-1-2-3-harnessfake'

export interface Harness {
  db: Database.Database
  slack: FakeSlack
  clock: FakeClock
  client: SlackClient
  store: SlackStateStore
  settings: SlackSettings
  deps: ChannelSyncDeps
  historicalCalls: number
  logs: string[]
}

export function harness(fields: Record<string, string> = {}): Harness {
  const db = initDb(':memory:')
  const slack = new FakeSlack(workspace({ token: TOKEN, teamId: 'T1' }))
  const clock = new FakeClock()
  const cred = parseSlackCredentials({ SLACK_USER_TOKEN: TOKEN })
  if (!cred.ok) throw new Error('bad test token')
  const client = createSlackClient(createSlackTransport(cred.credentials, { fetch: slack.fetch, clock, limiter: createRateLimiter(clock) }))
  const store = createSlackStateStore(db)
  const settings = resolveSlackSettings(fields, {}).settings
  const h: Harness = {
    db, slack, clock, client, store, settings, historicalCalls: 0, logs: [],
    deps: undefined as unknown as ChannelSyncDeps,
  }
  h.deps = {
    client, store, account: 'acme', settings,
    storeMessage: makeStoreMessage(client, 'USELF', () => null),
    identity: { teamId: 'T1', teamName: 'T1', url: '', userId: 'USELF', userName: 'me', enterpriseId: null },
    now: () => clock.now(),
    historical: async (fn) => { h.historicalCalls++; return fn() },
  }
  return h
}

export function messagesOf(db: Database.Database, chatId: number): Array<{ external_id: string; text: string | null; reply_to_external_id: string | null; is_sender: number; sender_name: string | null }> {
  return db.prepare('SELECT external_id, text, reply_to_external_id, is_sender, sender_name FROM messages WHERE chat_id = ? ORDER BY external_id').all(chatId) as never
}
