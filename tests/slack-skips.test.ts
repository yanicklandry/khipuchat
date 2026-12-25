/** `khipu doctor` shows the Slack conversations the sync keeps skipping. Real cycles against FakeSlack. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type Database from 'better-sqlite3-multiple-ciphers'
import { initDb } from '../src/db'
import { openArchiveReadOnly } from '../src/db-readonly'
import { checkSlackSkips } from '../src/doctor/slack-checks'
import { createCycleSession, runSlackCycle, type CycleSession } from '../src/platforms/slack/cycle'
import { recordSkip } from '../src/platforms/slack/skips'
import { createSlackStateStore } from '../src/platforms/slack/state-store'
import { FakeClock, FakeSlack, channel, json, msg, workspace, type FakeCall } from './helpers/fake-slack'

const TOKEN = 'xoxc-1-2-3-skipsfake'
const COOKIE = 'xoxd-skipscookie'
const HOUR = 3_600_000

let dir: string
let dbPath: string
let db: Database.Database
let slack: FakeSlack
let clock: FakeClock
let session: CycleSession
let fields: Record<string, string>

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-skips-'))
  dbPath = path.join(dir, 'khipuchat.db')
  db = initDb(dbPath)
  slack = new FakeSlack(workspace({ token: TOKEN, cookie: COOKIE, teamId: 'T1' }))
  clock = new FakeClock()
  session = createCycleSession()
  fields = { SLACK_USER_TOKEN: TOKEN, SLACK_COOKIE: COOKIE }
  slack.ws('T1').conversations.push(channel('C0000001', 'general'), channel('C0000002', 'engineering-announcements'))
  slack.post('T1', 'C0000001', msg('1699999000.000001'))
  slack.post('T1', 'C0000002', msg('1699999000.000002'))
})

afterEach(() => {
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
})

async function cycles(count: number, advanceMs = HOUR): Promise<void> {
  for (let i = 0; i < count; i++) {
    await runSlackCycle({
      db, account: 'acme', fields, env: {}, clock, fetch: slack.fetch,
      historical: (fn) => fn(), log: () => {}, session,
    }, { mode: 'daemon', force: false })
    clock.advance(advanceMs)
  }
}

function findings() {
  const reader = openArchiveReadOnly(dbPath, undefined)
  try {
    return checkSlackSkips({ accounts: [{ platform: 'slack', account: 'acme' }], reader, now: new Date(clock.now()) })
  } finally {
    reader.close()
  }
}

/** Fails history reads of one conversation while `active()` holds. */
function failHistory(channelId: string, response: () => Response, when: (c: FakeCall) => boolean = () => true): { stop(): void } {
  let on = true
  slack.overrides.push((c) => (on && c.method === 'conversations.history' && c.params['channel'] === channelId && when(c) ? response() : null))
  return { stop: () => { on = false } }
}

const apiError = () => json({ ok: false, error: 'invalid_ts_oldest' })
const serverError = () => json({}, 503)
const rateLimited = () => json({ ok: false, error: 'ratelimited' }, 429, { 'Retry-After': '600' })

/** A late-reply scan reads from the start of the thread window, a whole second; a poll from the last message. */
const isScan = (c: FakeCall): boolean => c.params['oldest']?.endsWith('.000000') === true
const rows = () => db.prepare('SELECT stage FROM slack_skips WHERE channel_id = ? ORDER BY stage').pluck().all('C0000001')
const storedTexts = () => db.prepare('SELECT text FROM messages').pluck().all()

describe('doctor: skipped Slack conversations', () => {
  it('warns with the name, reason and start of a conversation that keeps failing', async () => {
    const start = clock.now()
    failHistory('C0000002', apiError)
    await cycles(4)
    const [finding, ...rest] = findings()
    expect(rest).toEqual([])
    expect(finding).toMatchObject({ status: 'warn', check: 'slack conversations', subject: 'slack/acme' })
    expect(finding.message).toContain('1 conversation(s)')
    expect(finding.message).toContain('engineering-announcements')
    expect(finding.message).toContain('api: invalid_ts_oldest')
    expect(finding.message).toContain(`since ${new Date(start).toISOString().slice(0, 16).replace('T', ' ')}Z`)
    expect(finding.message).not.toContain('general')
  })

  it('stays quiet after one transient failure', async () => {
    const failure = failHistory('C0000001', serverError)
    await cycles(1)
    failure.stop()
    expect(findings()).toEqual([])
  })

  it('stays quiet while the failures are few or cover only a few minutes', async () => {
    failHistory('C0000001', serverError)
    await cycles(2)
    expect(findings()).toEqual([])
    fields = { ...fields, SLACK_WATCH_CHANNELS: 'general' }
    db.prepare('DELETE FROM slack_skips').run()
    await cycles(10, 61_000)
    expect(findings()).toEqual([])
    await cycles(30, 61_000)
    expect(findings()[0].message).toContain('transient: HTTP 503')
  })

  it('clears once the conversation is read again', async () => {
    const failure = failHistory('C0000001', apiError)
    await cycles(4)
    expect(findings()).toHaveLength(1)
    failure.stop()
    await cycles(1)
    expect(findings()).toEqual([])
    expect(db.prepare('SELECT COUNT(*) FROM slack_skips').pluck().get()).toBe(0)
  })

  it('keeps the record through cycles that run out of time or are rate limited', async () => {
    const failure = failHistory('C0000001', apiError)
    await cycles(4)
    failure.stop()
    failHistory('C0000001', rateLimited)
    await cycles(2)
    expect(findings()).toHaveLength(1)
  })

  it('keeps a failing history import while newer messages are still read', async () => {
    slack.pageSize = 1
    slack.post('T1', 'C0000001', msg('1699998000.000001'))
    failHistory('C0000001', apiError, (c) => c.params['latest'] !== undefined)
    await cycles(5)
    expect(findings()[0].message).toContain('history import, api: invalid_ts_oldest')
  })

  it('still reads new messages of a conversation whose history import keeps failing', async () => {
    slack.pageSize = 1
    slack.post('T1', 'C0000001', msg('1699998000.000001'))
    failHistory('C0000001', apiError, (c) => c.params['latest'] !== undefined)
    await cycles(3, 61_000)
    slack.post('T1', 'C0000001', msg('1700000100.000001', 'later'))
    await cycles(10, 61_000)
    expect(storedTexts()).toContain('later')
  })

  it('reports a failing read before a longer failing history import', async () => {
    slack.pageSize = 1
    slack.post('T1', 'C0000001', msg('1699998000.000001'))
    failHistory('C0000001', apiError, (c) => c.params['latest'] !== undefined)
    await cycles(3)
    failHistory('C0000001', () => json({ ok: false, error: 'invalid_ts_latest' }))
    await cycles(5)
    expect(findings()[0].message).toContain(': api: invalid_ts_latest)')
    expect(findings()[0].message).not.toContain('history import')
  })

  for (const [half, latestSet] of [['older pages', true], ['newest page', false]] as const) {
    it(`warns when the thread scan of the ${half} keeps failing while the other half works`, async () => {
      slack.pageSize = 1
      // Enough pages for the pass through older messages to still be running at the end.
      for (let i = 0; i < 80; i++) slack.post('T1', 'C0000001', msg(`${1699990000 + i}.000001`))
      fields = { ...fields, SLACK_WATCH_CHANNELS: 'C0000001' }
      await cycles(6, 61_000)
      failHistory('C0000001', apiError, (c) => isScan(c) && (c.params['latest'] !== undefined) === latestSet)
      await cycles(80, 61_000)
      expect(findings()[0]?.message).toContain('thread scan')
    })
  }

  it('forgets a failing older-page scan once the conversation is no longer polled often enough to run it', async () => {
    slack.pageSize = 1
    for (let i = 0; i < 80; i++) slack.post('T1', 'C0000001', msg(`${1699990000 + i}.000001`))
    fields = { ...fields, SLACK_WATCH_CHANNELS: 'C0000001' }
    await cycles(6, 61_000)
    failHistory('C0000001', apiError, (c) => isScan(c) && c.params['latest'] !== undefined)
    await cycles(80, 61_000)
    expect(findings()).toHaveLength(1)
    fields = { ...fields, SLACK_WATCH_CHANNELS: '' }
    await cycles(1)
    expect(findings()).toEqual([])
  })

  it('forgets a failing older-page scan once no older page is left', async () => {
    fields = { ...fields, SLACK_WATCH_CHANNELS: 'C0000001' }
    await cycles(1)
    recordSkip(db, 'acme', 'C0000001', 'scan', 'api: x', 1)
    recordSkip(db, 'acme', 'C0000001', 'scan_older', 'api: x', 1)
    // The newest page was just read, and the pass position aged out of the thread window: nothing to read.
    createSlackStateStore(db).saveThreadScan({ account: 'acme', channelId: 'C0000001', baselineTs: '1.000000', beforeTs: '1.000000', scannedAt: clock.now() })
    await cycles(1)
    expect(rows()).toEqual(['scan'])
  })

  it('keeps a failing scan record when the next scan is rate limited', async () => {
    fields = { ...fields, SLACK_WATCH_CHANNELS: 'C0000001' }
    await cycles(1)
    recordSkip(db, 'acme', 'C0000001', 'scan', 'api: x', 1)
    failHistory('C0000001', rateLimited, isScan)
    await cycles(1)
    expect(rows()).toEqual(['scan'])
  })

  it('keeps the record when the gap closes but the newer read fails', async () => {
    await cycles(1)
    recordSkip(db, 'acme', 'C0000001', 'read', 'api: x', 1)
    slack.post('T1', 'C0000001', msg('1699999100.000001', 'in the gap'))
    createSlackStateStore(db).setPending('acme', 'C0000001', '1699999200.000001', '1699999300.000001')
    failHistory('C0000001', apiError, (c) => c.params['oldest'] === '1699999300.000001')
    await cycles(1)
    expect(storedTexts()).toContain('in the gap')
    expect(rows()).toEqual(['read'])
  })

  it('keeps tokens out of reasons and out of odd names', async () => {
    slack.ws('T1').conversations.push(channel('C0000003', '550e8400-e29b-41d4-a716-446655440000'))
    failHistory('C0000003', apiError)
    failHistory('C0000001', () => { throw new Error('boom Ab12cd34Ef56gh78Ij90kl') })
    await cycles(4)
    const [finding] = findings()
    expect(finding.message).toContain('boom [redacted]')
    expect(finding.message).not.toContain('Ab12cd34')
    expect(finding.message).toContain('[redacted] C0000003')
    expect(finding.message).not.toContain('446655440000')
  })

  it('says so when the skip rows cannot be read', () => {
    const [finding] = checkSlackSkips({
      accounts: [{ platform: 'slack', account: 'acme' }],
      reader: { slackSkips: () => { throw new Error('query failed') } },
      now: new Date(clock.now()),
    })
    expect(finding).toMatchObject({ status: 'warn', message: 'not checked: query failed' })
  })

  it('drops an excluded conversation', async () => {
    failHistory('C0000001', apiError)
    await cycles(4)
    expect(findings()).toHaveLength(1)
    fields = { ...fields, SLACK_EXCLUDE_CHANNELS: 'C0000001' }
    await cycles(1)
    expect(findings()).toEqual([])
  })

  it('ignores a conversation that was left', async () => {
    failHistory('C0000001', apiError)
    await cycles(4)
    expect(findings()).toHaveLength(1)
    slack.ws('T1').conversations.splice(0, 1)
    await cycles(1)
    expect(findings()).toEqual([])
  })

  it('suggests excluding a conversation that is gone', async () => {
    failHistory('C0000001', () => json({ ok: false, error: 'channel_not_found' }))
    await cycles(4)
    expect(findings()[0].fix).toContain("add C0000001 to SLACK_EXCLUDE_CHANNELS in the account's khipu.config.json entry, or in .env without one")
  })

  it('keeps tokens out of names and counts the conversations it does not list', async () => {
    const w = slack.ws('T1')
    for (let i = 3; i <= 9; i++) w.conversations.push(channel(`C000000${i}`, i === 3 ? 'xoxc-12345-abcdefabcdefabcdefabcdef' : `room-${i}`))
    slack.overrides.push((c) => (c.method === 'conversations.history' ? apiError() : null))
    await cycles(4)
    const [finding] = findings()
    expect(finding.message).toContain('9 conversation(s)')
    expect(finding.message).toContain('and 4 more')
    expect(finding.message).not.toContain('abcdefabcdef')
  })

  it('says nothing and writes nothing on an archive without the skip table', async () => {
    db.exec('DROP TABLE slack_skips')
    db.pragma('wal_checkpoint(TRUNCATE)')
    const before = fs.readFileSync(dbPath)
    expect(findings()).toEqual([])
    expect(fs.readFileSync(dbPath).equals(before)).toBe(true)
    expect(db.prepare("SELECT COUNT(*) FROM sqlite_master WHERE name = 'slack_skips'").pluck().get()).toBe(0)
  })
})
