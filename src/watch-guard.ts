/**
 * Importing src/watch.ts starts the sync daemon. A test that imports it without
 * mocking the account registry and the database syncs real accounts: it copies
 * real messages into the test checkout and can open WhatsApp or Zalo QR logins
 * (this happened on 2026-12-16). Under vitest the daemon therefore refuses to
 * start unless the test opts in after mocking those modules, as
 * tests/watch.test.ts does.
 */
export const ALLOW_IN_TESTS_ENV = 'KHIPU_ALLOW_DAEMON_IN_TESTS'

export function assertDaemonMayStart(env: NodeJS.ProcessEnv = process.env): void {
  if (env.VITEST && env[ALLOW_IN_TESTS_ENV] !== '1') {
    throw new Error(
      `src/watch.ts starts the sync daemon when imported. In a test, mock its account registry and database, then set ${ALLOW_IN_TESTS_ENV}=1 (see tests/watch.test.ts), or import the helper module you need instead.`,
    )
  }
}
