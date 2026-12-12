import { describe, expect, it } from 'vitest'
import { formatReport } from '../src/doctor/report'
import type { Finding } from '../src/doctor/types'

const ok: Finding = { status: 'ok', check: 'node', message: 'Node 24.15.0' }
const warn: Finding = { status: 'warn', check: 'freshness', subject: 'signal/default', message: 'never synced' }
const error: Finding = {
  status: 'error',
  check: 'sync log',
  subject: 'zalo/default',
  message: 'Saved Zalo session was rejected',
  fix: 'khipu sync zalo',
}

describe('formatReport', () => {
  it('prints one line per finding, its fix below it, and a summary', () => {
    const { lines } = formatReport([ok, warn, error])
    expect(lines).toEqual([
      'khipu doctor',
      '  ok    node: Node 24.15.0',
      '  warn  freshness signal/default: never synced',
      '  error sync log zalo/default: Saved Zalo session was rejected',
      '        fix: khipu sync zalo',
      '',
      'Not healthy: 1 error, 1 warning',
    ])
  })

  it('exits 0 with warnings only', () => {
    const report = formatReport([ok, warn, warn])
    expect(report.exitCode).toBe(0)
    expect(report.lines.at(-1)).toBe('Healthy: 0 errors, 2 warnings')
  })

  it('exits 1 when any finding is an error', () => {
    expect(formatReport([ok, error]).exitCode).toBe(1)
  })
})
