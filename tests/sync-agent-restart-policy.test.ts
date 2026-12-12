import { describe, it, expect } from 'vitest'
import { decide, type RestartState, type SupervisorEvent } from '../src/sync-agent/restart-policy'
import { SYNC_AGENT_LIMITS } from '../src/sync-agent/settings'

const exited = (runtimeMs: number, stopRequested = false): SupervisorEvent => ({
  kind: 'daemon-exited',
  runtimeMs,
  stopRequested,
})
const shortRun = exited(1_000)
const spawnFailed: SupervisorEvent = { kind: 'spawn-failed', stopRequested: false }
const restart = { kind: 'restart', delayMs: 10_000 }

const failures = (count: number): RestartState => ({ consecutiveStartupFailures: count })

/** Feeds the events through the policy in order, starting from no failures. */
function run(events: readonly SupervisorEvent[]) {
  let state = failures(0)
  const decisions = events.map((event) => {
    const result = decide(state, event, SYNC_AGENT_LIMITS)
    state = result.state
    return result.decision
  })
  return { state, decisions }
}

describe('sync agent restart policy', () => {
  it('counts a run shorter than 60 s as a startup failure and restarts after 10 s', () => {
    expect(decide(failures(0), exited(59_999), SYNC_AGENT_LIMITS)).toEqual({
      state: failures(1),
      decision: restart,
    })
  })

  it('counts a failed launch as a startup failure', () => {
    expect(decide(failures(2), spawnFailed, SYNC_AGENT_LIMITS)).toEqual({
      state: failures(3),
      decision: restart,
    })
  })

  it('gives up on the fifth consecutive startup failure', () => {
    const { state, decisions } = run([shortRun, spawnFailed, shortRun, shortRun, shortRun])

    expect(decisions).toEqual([restart, restart, restart, restart, { kind: 'give-up', failures: 5 }])
    expect(state).toEqual(failures(5))
  })

  it('gives up when the fifth startup failure is a failed launch', () => {
    expect(decide(failures(4), spawnFailed, SYNC_AGENT_LIMITS)).toEqual({
      state: failures(5),
      decision: { kind: 'give-up', failures: 5 },
    })
  })

  it('restarts and resets the count after a run of 60 s or more', () => {
    for (const runtimeMs of [60_000, 3_600_000]) {
      expect(decide(failures(4), exited(runtimeMs), SYNC_AGENT_LIMITS)).toEqual({
        state: failures(0),
        decision: restart,
      })
    }
  })

  it('resets the count as soon as the daemon has run for 60 s, without restarting', () => {
    expect(decide(failures(4), { kind: 'uptime-reached' }, SYNC_AGENT_LIMITS)).toEqual({
      state: failures(0),
      decision: { kind: 'continue' },
    })
  })

  it('needs five new failures to give up after a long run', () => {
    const { decisions } = run([shortRun, shortRun, shortRun, shortRun, exited(60_000), shortRun, shortRun, shortRun, shortRun])

    expect(decisions).toEqual(Array(9).fill(restart))
  })

  it.each<[string, SupervisorEvent]>([
    ['a short run', exited(1_000, true)],
    ['a long run', exited(120_000, true)],
    ['a failed launch', { kind: 'spawn-failed', stopRequested: true }],
  ])('stops without counting when a stop was requested during %s', (_name, event) => {
    expect(decide(failures(4), event, SYNC_AGENT_LIMITS)).toEqual({
      state: failures(4),
      decision: { kind: 'stop' },
    })
  })

  it('takes the window, delay and failure limit from the given limits', () => {
    const limits = { startupWindowMs: 50, restartDelayMs: 7, maxConsecutiveStartupFailures: 2 }

    expect(decide(failures(0), exited(49), limits)).toEqual({
      state: failures(1),
      decision: { kind: 'restart', delayMs: 7 },
    })
    expect(decide(failures(1), exited(49), limits).decision).toEqual({ kind: 'give-up', failures: 2 })
    expect(decide(failures(1), exited(50), limits).state).toEqual(failures(0))
  })

  it('does not modify the state it is given', () => {
    const state = Object.freeze(failures(1))

    decide(state, shortRun, SYNC_AGENT_LIMITS)

    expect(state).toEqual(failures(1))
  })
})
