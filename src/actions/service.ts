// The action-runner DAEMON_SERVICES entry (D7, D12, D13, D16, D17). Type-only import of the
// daemon types: erased at compile time, so no runtime edge to the daemon registry. Uses the
// same shared registry composeActionSeams used for ctx.shared, so seams and runtime agree.
import type { DaemonService, DaemonServiceContext, ServiceHandle } from '../daemon-services'
import { getSharedRegistry } from './registry'
import { ACTIONS_STOP_GRACE_MS, startActionRunner, type ActionRunnerHandle, type StartActionRunnerOptions } from './runtime'

/**
 * 'watch' (signal shutdown, action-runner drains first): drain starts no new work, interrupts the
 * running command through stop(), and resolves within min(timeoutMs, 15 s). 'once' (single pass,
 * action-runner drains last): drain processes pending work until none remains or the bound, then
 * stops the runtime (a command still running is interrupted and recorded).
 */
export function serviceHandle(runtime: ActionRunnerHandle, mode: 'watch' | 'once', nowMs: () => number = Date.now): ServiceHandle {
  return {
    async drain(timeoutMs: number): Promise<void> {
      if (mode === 'once') {
        await runtime.runPending(nowMs() + timeoutMs)
        // A command still running at the bound is stopped (whole process group) and recorded
        // before the process exits, so no row is left running and no command outlives the daemon.
        await runtime.stop()
        return
      }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.max(0, Math.min(timeoutMs, ACTIONS_STOP_GRACE_MS)))
        void runtime.stop().finally(() => { clearTimeout(t); resolve() })
      })
    },
    stop(): void { void runtime.stop() },
  }
}

export function startActionRunnerService(ctx: DaemonServiceContext, overrides: Omit<StartActionRunnerOptions, 'env' | 'mode' | 'db' | 'registry'> = {}): ServiceHandle | null {
  const runtime = startActionRunner({ ...overrides, env: ctx.env, mode: ctx.mode, db: ctx.db, registry: getSharedRegistry(ctx.env) })
  return runtime === null ? null : serviceHandle(runtime, ctx.mode, overrides.nowMs)
}

export const actionRunnerService: DaemonService = {
  name: 'action-runner',
  start: (ctx) => startActionRunnerService(ctx),
}
