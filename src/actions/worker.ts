// Serial execution of queued runs on this host (Req 4.11, 6.3, 7.x, 12.1, 12.2). At most one run
// in flight; the claimed run is re-checked against the current definition before it executes.
import type Database from 'better-sqlite3-multiple-ciphers'
import type { Execute } from './executor'
import { systemProcessTable, type ProcessTable } from './proc'
import { buildInvocation } from './invocation'
import { validateParams } from './params-schema'
import type { RegistrySource } from './registry'
import { claimNextQueued } from './run-queries'
import { recordProcess } from './run-store'
import type { RunService } from './run-service'
import { executesHere } from './settings'
import type { ActionRun, RunsOn } from './types'

export interface WorkerDeps {
  readonly db: Database.Database
  readonly registry: RegistrySource
  readonly service: RunService
  readonly execute: Execute
  readonly processEnv: Readonly<Record<string, string | undefined>>
  /** 'daemon:<host>:<pid>:<nonce>' */
  readonly executor: string
  readonly nowS: () => number
  readonly log: (line: string) => void
  readonly killGraceMs?: number
  /** identifies the started command so a later daemon can stop it safely; default the system table */
  readonly table?: ProcessTable
  /** false: no parent-death watchdog (tests of the startup reaper) */
  readonly watchdog?: boolean
}
export interface Worker {
  /** claims and starts the next run when idle; true when a run started */
  tick(): boolean
  idle(): boolean
  /** resolves when the in-flight run (if any) is recorded */
  settle(): Promise<void>
  /** stops the in-flight run (recorded as interrupted) and waits for it */
  abort(): Promise<void>
}

const errName = (err: unknown): string => (err instanceof Error ? err.name : 'error')

export function createWorker(deps: WorkerDeps): Worker {
  let current: Promise<void> | null = null
  let controller: AbortController | null = null
  const table = deps.table ?? systemProcessTable()

  /** Records the command's group and start identity once it is known to be our own child, the leader of its own group. */
  async function recordStarted(runId: number, pid: number): Promise<void> {
    try {
      const id = await table.identify(pid)
      if (id === null || id.ppid !== process.pid || id.pgid !== pid) return
      recordProcess(deps.db, runId, deps.executor, pid, id.start, deps.nowS())
    } catch (err) { deps.log(`[actions] run ${runId} could not record its process: ${errName(err)}`) }
  }

  async function run(claimed: ActionRun, signal: AbortSignal): Promise<void> {
    const { executor } = deps
    try {
      const def = deps.registry.current().get(claimed.action_id)
      if (def === null || !def.enabled) { deps.service.failClaimed(claimed.id, executor, def === null ? 'unknown_action' : 'disabled', null); return }
      if (def.runsOn !== claimed.target_host) { deps.service.failClaimed(claimed.id, executor, 'disabled', 'host changed'); return }
      const check = validateParams(def.params, claimed.params)
      if (!check.ok) { deps.service.failClaimed(claimed.id, executor, 'invalid_params', check.failing.join(', ')); return }
      const built = buildInvocation(def, check.params, { runId: claimed.id, processEnv: deps.processEnv, platform: process.platform })
      if (!built.ok) { deps.service.failClaimed(claimed.id, executor, 'option_like_value', built.failing.join(', ')); return }
      const outcome = await deps.execute(built.invocation, {
        runId: claimed.id, timeoutS: claimed.timeout_s > 0 ? Math.min(claimed.timeout_s, def.timeoutS) : def.timeoutS, signal, killGraceMs: deps.killGraceMs,
        onSpawn: (pid) => { void recordStarted(claimed.id, pid) }, ...(deps.watchdog === false ? { watchdog: null } : {}),
      })
      deps.service.finalize(claimed.id, executor, outcome)
    } catch (err) {
      deps.log(`[actions] run ${claimed.id} worker error: ${errName(err)}`)
      try { deps.service.failClaimed(claimed.id, executor, 'internal_error', null) } catch { /* left for the sweeper */ }
    }
  }

  const hosts = (): RunsOn[] => (['server', 'laptop'] as const).filter((h) => executesHere(h, deps.registry.settings))

  return {
    tick(): boolean {
      if (current !== null) return false
      for (const host of hosts()) {
        const claimed = claimNextQueued(deps.db, host, deps.executor, null, deps.nowS())
        if (claimed === null) continue
        const ac = new AbortController()
        controller = ac
        const p = run(claimed, ac.signal).finally(() => {
          if (current === p) { current = null; controller = null }
        })
        current = p
        return true
      }
      return false
    },
    idle: () => current === null,
    settle: async () => { if (current !== null) await current },
    abort: async () => {
      controller?.abort()
      if (current !== null) await current
    },
  }
}
