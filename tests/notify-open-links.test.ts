import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3-multiple-ciphers'
import { resolveOpenUrl } from '../src/notify/open-links'
import type { VerdictSource } from '../src/triage/outbox'
import { seedChat, storePlain } from './fixtures/triage-fixtures'
import { openArchive, saveSlackIdentity, seedExpeditionVerdict } from './fixtures/notify-fixtures'

const SOURCE = { platform: 'slack' } as VerdictSource
let db: Database.Database
beforeEach(() => { db = openArchive() })

describe('open links (Req 1.7, 8.1)', () => {
  it('builds the expedition Slack permalink from the stored workspace URL', () => {
    saveSlackIdentity()
    const { messageId } = seedExpeditionVerdict({ ts: '1700000123.000456' })
    expect(resolveOpenUrl({ db, templates: {} }, messageId, SOURCE)).toBe('https://acme.slack.com/archives/C08EXP/p1700000123000456')
  })

  it('returns null for a Slack account without a stored identity, a missing row or a missing source', () => {
    const { messageId } = seedExpeditionVerdict()
    expect(resolveOpenUrl({ db, templates: {} }, messageId, SOURCE)).toBeNull()
    expect(resolveOpenUrl({ db, templates: {} }, 999_999, SOURCE)).toBeNull()
    saveSlackIdentity()
    expect(resolveOpenUrl({ db, templates: {} }, messageId, null)).toBeNull()
  })

  it('applies a template for another platform, URL-encoding the values', () => {
    const chat = seedChat({ platform: 'telegram', account: 'default', externalId: '-100 7', name: 'g', type: 'group' })
    const msg = storePlain(chat, { external_id: '55' })
    expect(resolveOpenUrl({ db, templates: { telegram: 'tg://openmessage?chat_id={chat_external_id}&message_id={message_external_id}' } }, msg, SOURCE))
      .toBe('tg://openmessage?chat_id=-100%207&message_id=55')
    expect(resolveOpenUrl({ db, templates: {} }, msg, SOURCE)).toBeNull()
  })

  it('lets a template override the Slack default, and rejects disallowed or over-long results', () => {
    saveSlackIdentity()
    const { messageId } = seedExpeditionVerdict()
    expect(resolveOpenUrl({ db, templates: { slack: 'slack://channel?id={chat_external_id}' } }, messageId, SOURCE)).toBe('slack://channel?id=C08EXP')
    expect(resolveOpenUrl({ db, templates: { slack: 'javascript:{chat_external_id}' } }, messageId, SOURCE)).toBeNull()
    expect(resolveOpenUrl({ db, templates: { slack: `https://x.test/${'a'.repeat(600)}` } }, messageId, SOURCE)).toBeNull()
  })
})
