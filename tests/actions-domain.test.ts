import { describe, expect, it } from 'vitest'
import { admit, type AdmissionInput } from '../src/actions/admission'
import { buildInvocation, paramEnvName } from '../src/actions/invocation'
import { parseResultLines, TailBuffer } from '../src/actions/output'
import { buildResultRequest, isReportable } from '../src/actions/report-content'
import type { ActionRun } from '../src/actions/types'
import { NOW_S, definition } from './fixtures/actions-fixtures'

const ctx = { runId: 42, processEnv: { HOME: '/home/u', LANG: 'en_US.UTF-8', DB_KEY: 'secret', INGRESS_TOKEN: 'tok', ADV_TOOL_TOKEN: 'tool', PATH: '/evil' }, platform: 'linux' as const }
const NOTE = { type: 'object', additionalProperties: false, required: ['note', 'n'], properties: { note: { type: 'string', pattern: '^[\\s\\S]{0,64}$' }, n: { type: 'integer' } } }

describe('invocation builder (Req 2.7, 7.1 to 7.4, 7.9)', () => {
  it('passes values with spaces, quotes, and shell characters as single unchanged arguments', () => {
    const def = definition({ params: NOTE, args: ['${note}', '--n=${n}', 'pre ${note} post', 'literal'] })
    const value = `a b "c" 'd' $(rm -rf /) ; | & \`x\` *`
    const r = buildInvocation(def, { note: value, n: -3 }, ctx)
    if (!r.ok) throw new Error('expected ok')
    expect(r.invocation.file).toBe(def.command)
    expect(r.invocation.args).toEqual([value, '--n=-3', `pre ${value} post`, 'literal'])
    expect(r.invocation.cwd).toBeNull()
  })

  it('rejects a value that would start an argument with a hyphen, whatever its type', () => {
    const def = definition({ params: NOTE, args: ['${note}', '${n}'] })
    expect(buildInvocation(def, { note: '--delete', n: 1 }, ctx)).toEqual({ ok: false, reason: 'option_like_value', failing: ['note'] })
    expect(buildInvocation(def, { note: 'ok', n: -1 }, ctx)).toEqual({ ok: false, reason: 'option_like_value', failing: ['n'] })
    const two = definition({ params: NOTE, args: ['${note}${n}'] })
    expect(buildInvocation(two, { note: '', n: -1 }, ctx)).toMatchObject({ ok: false, failing: ['n', 'note'] })
    expect(buildInvocation(definition({ params: NOTE, args: ['x${note}'] }), { note: '-y', n: 1 }, ctx).ok).toBe(true)
  })

  it('gives a minimal environment plus action env, pass-through, and KHIPU_* variables, never secrets', () => {
    const def = definition({ params: NOTE, args: [], env: { MODE: 'fast' }, env_passthrough: ['ADV_TOOL_TOKEN', 'MISSING_ONE'] })
    const r = buildInvocation(def, { note: 'hi there', n: 7 }, ctx)
    if (!r.ok) throw new Error('expected ok')
    expect(r.invocation.env).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/u', LANG: 'en_US.UTF-8', MODE: 'fast', ADV_TOOL_TOKEN: 'tool',
      KHIPU_RUN_ID: '42', KHIPU_ACTION_ID: 'example-report', KHIPU_PARAM_NOTE: 'hi there', KHIPU_PARAM_N: '7',
    })
    expect(paramEnvName('transaction_id')).toBe('KHIPU_PARAM_TRANSACTION_ID')
    const mac = buildInvocation(def, { note: 'x', n: 1 }, { ...ctx, platform: 'darwin' })
    expect(mac.ok && mac.invocation.env['PATH'].startsWith('/opt/homebrew/bin:')).toBe(true)
  })

  it('uses the configured working directory when set', () => {
    const r = buildInvocation(definition({ cwd: '/srv/work' }), { transaction_id: 'T-1' }, ctx)
    expect(r.ok && r.invocation.cwd).toBe('/srv/work')
  })
})

describe('output tails and result lines (Req 7.6, 7.7)', () => {
  it('keeps the last 2000 characters after 1 MB, including split multibyte characters', () => {
    const t = new TailBuffer(2000)
    for (let i = 0; i < 1024; i++) t.push(Buffer.from(`${String(i).padStart(1023, '.')}\n`))
    const euro = Buffer.from('€')
    t.push(euro.subarray(0, 1)); t.push(euro.subarray(1))
    expect(t.text()).toHaveLength(2000)
    expect(t.text().endsWith('1023\n€')).toBe(true)
    expect(t.totalBytes).toBe(1024 * 1024 + 3)
  })

  it('takes the last https link, ignores http and credentials, cuts and cleans summaries', () => {
    const out = ['KHIPU_RESULT_URL=https://a.test/1', 'KHIPU_RESULT_SUMMARY=first', 'KHIPU_RESULT_URL=http://b.test/2',
      'KHIPU_RESULT_URL=https://u:p@c.test/', `KHIPU_RESULT_SUMMARY=${'s'.repeat(250)}\u0007\r`, ''].join('\n')
    expect(parseResultLines(out)).toEqual({ url: 'https://a.test/1', summary: 's'.repeat(200) })
    expect(parseResultLines('KHIPU_RESULT_SUMMARY=x\nnone')).toEqual({ url: null, summary: 'x' })
  })

  it('ignores a partial first line when the tail was cut', () => {
    expect(parseResultLines('KHIPU_RESULT_URL=https://x.test/\nok', true).url).toBeNull()
  })
})

const admission = (over: Partial<AdmissionInput> = {}): AdmissionInput => ({
  definition: definition(), rawParams: { transaction_id: 'T-1' }, nowS: NOW_S, approvedAt: NOW_S, suggestedAt: NOW_S,
  checkApprovalAge: true, recentQueuedCount: () => 0, recentSame: () => false, ...over,
})

describe('admission (Req 2.4, 2.5, 4.7, 4.9, 5.5, 6.1, 6.2, 6.4)', () => {
  it('queues valid runs with validated params and their hash', () => {
    expect(admit(admission())).toMatchObject({ status: 'queued', params: { transaction_id: 'T-1' }, paramsHash: expect.stringMatching(/^[0-9a-f]{16}$/) })
  })

  it('applies every guard in order', () => {
    expect(admit(admission({ definition: null }))).toMatchObject({ status: 'rejected', reason: 'unknown_action' })
    expect(admit(admission({ definition: definition({ enabled: false }), approvedAt: 0 }))).toMatchObject({ reason: 'disabled' })
    expect(admit(admission({ approvedAt: NOW_S - 3601, rawParams: {} }))).toMatchObject({ status: 'expired', reason: 'approval_expired', detail: 'approved 60 min ago, limit 60 min' })
    expect(admit(admission({ approvedAt: NOW_S - 3600 })).status).toBe('queued')
    expect(admit(admission({ checkApprovalAge: true, approvedAt: null })).status).toBe('expired')
    expect(admit(admission({ checkApprovalAge: false, checkSuggestionAge: true, suggestedAt: NOW_S - 3601 }))).toMatchObject({ status: 'expired', reason: 'stale_suggestion' })
    expect(admit(admission({ checkApprovalAge: false, checkSuggestionAge: true, suggestedAt: NOW_S - 3600 })).status).toBe('queued')
    expect(admit(admission({ rawParams: { transaction_id: 'bad id!' } }))).toMatchObject({ reason: 'invalid_params', detail: 'transaction_id' })
    expect(admit(admission({ rawParams: { transaction_id: '-rf' } }))).toMatchObject({ reason: 'option_like_value', detail: 'transaction_id' })
    expect(admit(admission({ recentSame: () => true }))).toMatchObject({ status: 'skipped', reason: 'duplicate' })
    expect(admit(admission({ recentQueuedCount: () => 6 }))).toMatchObject({ status: 'rejected', reason: 'rate_limited' })
    expect(admit(admission({ recentQueuedCount: () => 5 })).status).toBe('queued')
  })

  it('skips the duplicate check when the window is 0', () => {
    expect(admit(admission({ definition: definition({ dedupe_window_s: 0 }), recentSame: () => true })).status).toBe('queued')
  })
})

const run = (over: Partial<ActionRun> = {}): ActionRun => ({
  id: 12, action_id: 'example-report', params: { transaction_id: 'T-SECRET-VALUE' }, params_hash: 'h', source: 'approval', decision_id: 3,
  decision_outcome: 'llm', approval_id: 4, notification_id: 5, policy: 'ask-first', approved_by: 'telegram', approved_at: NOW_S, suggested_at: NOW_S,
  target_host: 'server', executor: 'daemon:1', status: 'succeeded', status_reason: null, status_detail: null, exit_code: 0, timeout_s: 300,
  queued_at: NOW_S, started_at: NOW_S, finished_at: NOW_S, duration_ms: 12_300, stdout_tail: 'T-SECRET-VALUE stdout', stderr_tail: 'stderr text',
  result_url: 'https://example.test/r', result_summary: 'Report ready', config_version: 'abc', report_state: 'pending', report_notification_id: null, proc_pgid: null, proc_start: null,
  created_at: NOW_S, updated_at: NOW_S, ...over,
})

describe('result notification content (Req 9.1 to 9.6, 9.8, 13.4)', () => {
  it('decides reportability from status, approver, and report level', () => {
    expect(isReportable(run(), null)).toBe(true)
    expect(isReportable(run({ status: 'awaiting_approval' }), null)).toBe(false)
    expect(isReportable(run({ status: 'cancelled' }), null)).toBe(false)
    expect(isReportable(run({ status: 'expired', approved_by: null }), null)).toBe(false)
    expect(isReportable(run({ status: 'rejected', approved_by: null }), null)).toBe(false)
    expect(isReportable(run(), { report: 'failures' })).toBe(false)
    expect(isReportable(run({ status: 'failed' }), { report: 'failures' })).toBe(true)
    expect(isReportable(run({ status: 'failed' }), { report: 'none' })).toBe(false)
  })

  it('titles with action, run id, and outcome; links the result; normal urgency on success', () => {
    const r = buildResultRequest(run())
    expect(r).toEqual({ origin: 'action-runner', key: 'run:12', collapse_key: 'run:12', urgency: 'normal', title: 'example-report run 12: succeeded', body: 'Ran 12.3 s on server\nReport ready', open_url: 'https://example.test/r' })
  })

  it('uses high urgency and fixed reason phrases for failures and rejections, never output or values', () => {
    const failed = buildResultRequest(run({ status: 'failed', status_reason: 'exit_nonzero', exit_code: 3, result_summary: null, result_url: null }))
    expect(failed).toMatchObject({ urgency: 'high', title: 'example-report run 12: failed', body: 'Ran 12.3 s on server\nExit code 3\nThe command failed.', open_url: null })
    const rejected = buildResultRequest(run({ status: 'expired', status_reason: 'approval_expired', status_detail: 'approved 2 h ago, limit 60 min', duration_ms: null, result_summary: null }))
    expect(rejected).toMatchObject({ urgency: 'high', title: 'example-report run 12: not run', body: 'Approval expired: approved 2 h ago, limit 60 min' })
    const invalid = buildResultRequest(run({ status: 'rejected', status_reason: 'invalid_params', status_detail: 'transaction_id', duration_ms: null, result_summary: null }))
    expect(invalid.body).toBe('Invalid parameters: transaction_id')
    for (const r of [failed, rejected, invalid, buildResultRequest(run())]) {
      expect(JSON.stringify(r)).not.toMatch(/T-SECRET-VALUE|stdout|stderr text/)
    }
  })

  it('drops a detail that is not made of names', () => {
    const r = buildResultRequest(run({ status: 'rejected', status_reason: 'invalid_params', status_detail: 'x=$(boom)', duration_ms: null, result_summary: null }))
    expect(r.body).toBe('Invalid parameters')
  })
})

describe('review hardening (findings 7 to 9 and control characters)', () => {
  it('reads result lines from multi-byte output that was not cut (finding 7)', () => {
    const buf = new TailBuffer(2000)
    buf.push(Buffer.from('KHIPU_RESULT_SUMMARY=Rapport créé\nKHIPU_RESULT_URL=https://example.test/é\n'))
    const text = buf.text()
    expect(buf.cut).toBe(false)
    expect(parseResultLines(text, buf.cut)).toEqual({ url: 'https://example.test/é', summary: 'Rapport créé' })
    const big = new TailBuffer(10)
    big.push(Buffer.from('0123456789abcdef'))
    big.text()
    expect(big.cut).toBe(true)
  })

  it('stores the largest valid params whole (finding 8)', async () => {
    const { openArchive } = await import('./fixtures/actions-fixtures')
    const { getRun, insertRun } = await import('../src/actions/run-store')
    const db = openArchive()
    const params = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`p_${'x'.repeat(28)}${i}`, '"\\'.repeat(128)]))
    const id = insertRun(db, { action_id: 'a', params, params_hash: 'h', source: 'cli', decision_id: null, decision_outcome: null, approval_id: null, notification_id: null, suggested_at: null, target_host: 'server', timeout_s: 60, config_version: 'x' }, { status: 'queued' }, NOW_S) as number
    expect(getRun(db, id)?.params).toEqual(params)
  })

  it('never quotes config text in a JSON error (finding 9)', async () => {
    const { parseActionsFile } = await import('../src/actions/config-parse')
    const parsed = parseActionsFile('{"version":1,"actions":[{"env":{"TOKEN":sk-SECRETVALUE}}]}', { profile: 'local', laptopEnabled: false })
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.problems[0].message).toMatch(/^not valid JSON( \(line \d+, column \d+\))?$/)
      expect(JSON.stringify(parsed.problems)).not.toContain('SECRET')
    }
  })

  it('refuses C1, bidi and zero-width characters in parameter values', () => {
    const def = definition()
    for (const bad of ['T\u009b1', 'T‮1', 'T​1', 'T 1']) {
      const a = admit({ definition: def, rawParams: { transaction_id: bad }, nowS: NOW_S, approvedAt: null, suggestedAt: null, checkApprovalAge: false, recentQueuedCount: () => 0, recentSame: () => false })
      expect(a.status, JSON.stringify(bad)).toBe('rejected')
    }
  })
})
