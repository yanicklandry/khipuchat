import { describe, it, expect } from 'vitest'
import { checkPreflight, describeProblem, type PreflightFacts } from '../src/sync-agent/preflight'
import { SYNC_AGENT_LIMITS, resolveSyncAgentPaths } from '../src/sync-agent/settings'

const paths = resolveSyncAgentPaths({
  projectRoot: '/work/khipu chat',
  homeDir: '/Users/someone',
  nodePath: '/opt/node-24/bin/node',
})

const limit = SYNC_AGENT_LIMITS.logTotalLimitBytes

const launchFiles = [
  { role: 'node', label: 'Node binary', path: paths.nodePath },
  { role: 'tsx', label: 'tsx package', path: paths.tsxPackageDir },
  { role: 'supervisor', label: 'supervisor script', path: paths.supervisorScript },
  { role: 'shell', label: 'shell', path: paths.shellPath },
  { role: 'daemon-script', label: 'daemon script', path: paths.daemonScript },
] as const

const healthy: PreflightFacts = {
  platform: 'darwin',
  nodeVersion: '24.11.1',
  exists: () => true,
  logSizeBytes: null,
  freeBytesInLogDir: 50_000_000_000,
}

const check = (facts: Partial<PreflightFacts> = {}) =>
  checkPreflight(paths, { ...healthy, ...facts }, SYNC_AGENT_LIMITS)

const allBut = (...missing: readonly string[]) => (candidate: string) => !missing.includes(candidate)

describe('sync agent preflight', () => {
  it('finds nothing wrong on a healthy machine', () => {
    expect(check()).toEqual([])
  })

  it('reports a system other than macOS alone, whatever else is wrong', () => {
    const problems = check({
      platform: 'linux',
      nodeVersion: '22.1.0',
      exists: () => false,
      logSizeBytes: limit + 1,
      freeBytesInLogDir: 0,
    })

    expect(problems).toEqual([{ kind: 'unsupported-os', platform: 'linux' }])
    expect(describeProblem(problems[0])).toBe('Background sync setup is macOS only (found: linux)')
  })

  it.each(['22.12.0', '25.0.0', '2.4.0', '240.1.0'])('refuses Node %s, naming both versions', (found) => {
    const problems = check({ nodeVersion: found })

    expect(problems).toEqual([{ kind: 'wrong-node', found, required: '24' }])
    expect(describeProblem(problems[0])).toBe(`Node 24 is required (found: ${found})`)
  })

  it.each(['24.0.0', '24.99.9'])('accepts Node %s', (nodeVersion) => {
    expect(check({ nodeVersion })).toEqual([])
  })

  it.each(launchFiles)('names the missing $role by role and path', ({ role, label, path }) => {
    const problems = check({ exists: allBut(path) })

    expect(problems).toEqual([{ kind: 'missing-file', role, path }])
    expect(describeProblem(problems[0])).toBe(`Missing ${label}: ${path}`)
  })

  it('looks for the tsx package directory itself', () => {
    const asked: string[] = []
    check({
      exists: (candidate) => {
        asked.push(candidate)
        return true
      },
    })

    expect(asked).toContain('/work/khipu chat/node_modules/tsx')
    expect([...asked].sort()).toEqual(launchFiles.map((file) => file.path).sort())
  })

  it('lists every problem at once', () => {
    const problems = check({
      nodeVersion: '22.12.0',
      exists: () => false,
      logSizeBytes: limit + 1,
      freeBytesInLogDir: 1_000,
    })

    expect(problems.map((problem) => (problem.kind === 'missing-file' ? problem.role : problem.kind))).toEqual([
      'wrong-node',
      'node',
      'tsx',
      'supervisor',
      'shell',
      'daemon-script',
      'insufficient-space',
    ])
  })

  it('refuses when an oversized log is larger than the free space', () => {
    const problems = check({ logSizeBytes: 275_000_000, freeBytesInLogDir: 274_999_999 })

    expect(problems).toEqual([{ kind: 'insufficient-space', neededBytes: 275_000_000, freeBytes: 274_999_999 }])
    expect(describeProblem(problems[0])).toBe(
      'Not enough free space to archive the Sync log: 275000000 bytes needed, 274999999 bytes free',
    )
  })

  it.each([
    ['the free space equals the log size', limit + 1, limit + 1],
    ['the log is at the limit, so it is not archived', limit, 0],
    ['the log is small', 1_000, 0],
    ['there is no log', null, 0],
    ['the free space is unknown', limit + 1, null],
  ])('does not report space when %s', (_when, logSizeBytes, freeBytesInLogDir) => {
    expect(check({ logSizeBytes, freeBytesInLogDir })).toEqual([])
  })

  it('takes the archive threshold from the limits', () => {
    const facts = { ...healthy, logSizeBytes: 101, freeBytesInLogDir: 0 }

    expect(checkPreflight(paths, facts, { logTotalLimitBytes: 100 })).toHaveLength(1)
    expect(checkPreflight(paths, facts, { logTotalLimitBytes: 101 })).toEqual([])
  })
})
