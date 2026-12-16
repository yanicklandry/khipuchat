import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
// Never import src/watch.ts here: that would start the daemon.
import { assertDaemonMayStart, ALLOW_IN_TESTS_ENV } from '../src/watch-guard'

describe('watch.ts import guard', () => {
  it('refuses to start the daemon under vitest without the opt-in', () => {
    expect(() => assertDaemonMayStart({ VITEST: 'true' })).toThrow(/KHIPU_ALLOW_DAEMON_IN_TESTS=1/)
    expect(() => assertDaemonMayStart({ VITEST: 'true', [ALLOW_IN_TESTS_ENV]: 'yes' })).toThrow()
  })

  it('allows a test that opts in', () => {
    expect(() => assertDaemonMayStart({ VITEST: 'true', [ALLOW_IN_TESTS_ENV]: '1' })).not.toThrow()
  })

  it('never blocks the real daemon (no VITEST)', () => {
    expect(() => assertDaemonMayStart({})).not.toThrow()
  })

  it('runs in watch.ts before main()', () => {
    const src = readFileSync(path.join(__dirname, '..', 'src', 'watch.ts'), 'utf8')
    expect(src).toMatch(/\nassertDaemonMayStart\(\)\nvoid main\(\)\n$/)
  })

  it('the only test that imports src/watch.ts opts in', () => {
    const src = readFileSync(path.join(__dirname, 'watch.test.ts'), 'utf8')
    expect(src).toContain(`process.env.${ALLOW_IN_TESTS_ENV} = '1'`)
  })
})
