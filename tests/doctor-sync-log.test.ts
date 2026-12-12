import { describe, expect, it } from 'vitest'
import {
  MAX_EXCERPT_CHARS,
  checkAccountErrors,
  checkSupervisorHistory,
  parseAccountStatuses,
  parseSupervisorEvents,
  sanitizeLogMessage,
} from '../src/doctor/sync-log'

const NODE = '/Users/example/.nvm/versions/node/v24.15.0/bin/node'
const ctx = { agentNodePath: NODE, uid: 501 }
const ZALO_ERROR =
  'Saved Zalo session at /Users/example/khipuchat/.zalo_session.json was rejected (Login failed). ' +
  'Remove that file and re-run to scan a new QR code. zca-js is an unofficial client and carries account-lock risk.'

// The shape of the live Sync log on 2026-12-12: a healthy daemon, two platforms failing every cycle.
const LIVE_LOG = [
  '2026-12-12T06:00:00.000Z [sync-agent] started daemon pid 4321',
  '[telegram/default] polling every 60000ms',
  '[telegram/default] up to date',
  '[slack/default] up to date',
  '[imessage/default] error: unable to open database file',
  '[signal/default] up to date',
  `[zalo/default] error: ${ZALO_ERROR}`,
  '[telegram/default] up to date',
  '[slack/default] synced 1 new messages',
  '[imessage/default] error: unable to open database file',
  `[zalo/default] error: ${ZALO_ERROR}`,
  '',
].join('\n')

describe('parseAccountStatuses', () => {
  it('keeps the latest result per account', () => {
    const statuses = parseAccountStatuses(LIVE_LOG)
    expect(Object.fromEntries(statuses)).toEqual({
      'telegram/default': { kind: 'ok' },
      'slack/default': { kind: 'ok' },
      'imessage/default': { kind: 'error', message: 'unable to open database file' },
      'signal/default': { kind: 'ok' },
      'zalo/default': { kind: 'error', message: ZALO_ERROR },
    })
  })

  it('clears an error after a later success', () => {
    const log = '[slack/work] error: invalid_auth\n[slack/work] synced 3 new messages\n'
    expect(parseAccountStatuses(log).get('slack/work')).toEqual({ kind: 'ok' })
  })

  it('ignores results from before the last daemon start', () => {
    const log = [
      '[whatsapp/default] error: not linked',
      '2026-12-12T06:00:00.000Z [sync-agent] started daemon pid 7',
      '[telegram/default] up to date',
    ].join('\n')
    expect([...parseAccountStatuses(log).keys()]).toEqual(['telegram/default'])
  })

  it('reads account names with spaces', () => {
    expect(parseAccountStatuses('[slack/work slack] error: invalid_auth\n').get('slack/work slack')).toEqual({
      kind: 'error',
      message: 'invalid_auth',
    })
  })

  it('ignores index errors and other lines', () => {
    const log = '[slack/default] index error: ollama down\n[imessage] skipped: requires macos\nrandom text\n'
    expect(parseAccountStatuses(log).size).toBe(0)
  })
})

describe('checkAccountErrors', () => {
  it('reports Zalo and iMessage with their fixes and nothing for healthy accounts', () => {
    const findings = checkAccountErrors(parseAccountStatuses(LIVE_LOG), ctx)
    expect(findings).toHaveLength(2)
    const [imessage, zalo] = findings
    expect(imessage).toEqual({
      status: 'error',
      check: 'sync log',
      subject: 'imessage/default',
      message: 'the last sync failed: unable to open database file',
      fix:
        `grant Full Disk Access to ${NODE} (System Settings > Privacy & Security > Full Disk Access), ` +
        'then restart the agent: launchctl kickstart -k gui/501/com.khipuchat.sync',
    })
    expect(zalo.subject).toBe('zalo/default')
    expect(zalo.message).toContain('Saved Zalo session at /Users/example/khipuchat/.zalo_session.json was rejected')
    expect(zalo.fix).toBe(
      'remove /Users/example/khipuchat/.zalo_session.json, then run "khipu sync zalo" in a terminal and scan the new QR code',
    )
  })

  it('reports an unknown error without a fix', () => {
    const [finding] = checkAccountErrors(new Map([['email/work', { kind: 'error', message: 'ETIMEDOUT' }]]), ctx)
    expect(finding).toEqual({ status: 'error', check: 'sync log', subject: 'email/work', message: 'the last sync failed: ETIMEDOUT' })
  })

  it('says so when the log holds no result yet', () => {
    expect(checkAccountErrors(new Map(), ctx)).toEqual([
      { status: 'info', check: 'sync log', message: 'no sync results since the daemon last started' },
    ])
  })
})

describe('sanitizeLogMessage', () => {
  it('masks Slack tokens, bearer tokens and long token-like strings', () => {
    const text = 'invalid_auth for xoxc-1234-5678-abcdef, header Bearer abc.def, key a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7'
    expect(sanitizeLogMessage(text)).toBe('invalid_auth for [redacted], header Bearer [redacted], key [redacted]')
  })

  it('masks dotted tokens, key assignments and base64 with slashes', () => {
    // A made-up value in the shape of a Discord token (three dotted parts), built here so
    // that secret scanners do not mistake the test for a leaked credential.
    const discordShaped = ['MTA4NjQ2NTY0NjI4NjI0NTk3Mg', 'GxYz12', 'abcdefghijklmnopqrstuvwxyz1'].join('.')
    expect(sanitizeLogMessage(`bad token ${discordShaped} here`)).toBe('bad token [redacted] here')
    expect(sanitizeLogMessage('failed with key=ab/cdefghij, password: hunter2')).toBe('failed with key=[redacted], password: [redacted]')
    expect(sanitizeLogMessage('blob q9Zx/7Kp+Lm2Nw8Rt4Ys6Vb1Uc3Hd5==')).toBe('blob [redacted]')
  })

  it('replaces control characters so an excerpt cannot forge report lines', () => {
    expect(sanitizeLogMessage('a\n  ok    sync agent: fine\u001b[31m')).toBe('a   ok    sync agent: fine [31m')
  })

  it('keeps host names and ordinary words readable', () => {
    expect(sanitizeLogMessage('getaddrinfo ENOTFOUND api.telegram.org')).toBe('getaddrinfo ENOTFOUND api.telegram.org')
  })

  it('keeps file paths readable', () => {
    expect(sanitizeLogMessage('at /Users/example/khipuchat/.zalo_session.json')).toBe('at /Users/example/khipuchat/.zalo_session.json')
  })

  it('cuts long lines', () => {
    const cut = sanitizeLogMessage('word '.repeat(200))
    expect(cut.length).toBe(MAX_EXCERPT_CHARS + 3)
    expect(cut.endsWith('...')).toBe(true)
  })
})

describe('checkSupervisorHistory', () => {
  const now = new Date('2026-12-12T12:00:00.000Z')
  const DAY = 24 * 3_600_000
  const events = (lines: string[]) => parseSupervisorEvents(lines.join('\n'))

  it('is silent for a daemon that started and kept running', () => {
    expect(checkSupervisorHistory(events(['2026-12-12T06:00:00.000Z [sync-agent] started daemon pid 7']), now, DAY)).toEqual([])
  })

  it('reports a supervisor that gave up', () => {
    const findings = checkSupervisorHistory(
      events([
        '2026-12-12T06:00:00.000Z [sync-agent] started daemon pid 7',
        '2026-12-12T06:00:02.000Z [sync-agent] daemon exited code 1 signal null after 2 s',
        '2026-12-12T06:00:12.000Z [sync-agent] gave up after 5 consecutive startup failures (each run ended within 60 s). Fix the error shown above, then run: khipu setup-sync',
      ]),
      now,
      DAY,
    )
    expect(findings[0]).toMatchObject({ status: 'error', check: 'sync agent' })
    expect(findings[0].message).toContain('gave up after 5 consecutive startup failures')
    expect(findings[1]).toEqual({ status: 'warn', check: 'sync agent', message: 'the daemon exited unexpectedly 1 time in the last 24 h' })
  })

  it('reports the start guard refusing a missing file', () => {
    const [finding] = checkSupervisorHistory(
      events(['2026-12-12T06:00:00Z [sync-agent] cannot start: /x/src/watch.ts is missing. Fix it, then run: khipu setup-sync']),
      now,
      DAY,
    )
    expect(finding.status).toBe('error')
    expect(finding.message).toContain('/x/src/watch.ts is missing')
  })

  it('counts only unrequested exits inside the window', () => {
    const findings = checkSupervisorHistory(
      events([
        '2026-12-10T06:00:00.000Z [sync-agent] daemon exited code 1 signal null after 9 s',
        '2026-12-12T06:00:00.000Z [sync-agent] started daemon pid 7',
        '2026-12-12T07:00:00.000Z [sync-agent] daemon exited code 1 signal null after 3600 s',
        '2026-12-12T07:00:10.000Z [sync-agent] started daemon pid 8',
        '2026-12-12T08:00:00.000Z [sync-agent] stop requested',
        '2026-12-12T08:00:01.000Z [sync-agent] daemon exited code 0 signal null after 3591 s',
        '2026-12-12T08:00:01.000Z [sync-agent] stopped',
        '2026-12-12T08:01:00.000Z [sync-agent] started daemon pid 9',
      ]),
      now,
      DAY,
    )
    expect(findings).toEqual([{ status: 'warn', check: 'sync agent', message: 'the daemon exited unexpectedly 1 time in the last 24 h' }])
  })
})
