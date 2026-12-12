// The sync agent's long-running process: runs the daemon as its only child under
// the restart policy, forwards a stop to it and keeps the Sync log bounded.
// Entry: node --import tsx supervisor.ts <logPath> <daemonScript>
import { spawn, type ChildProcess } from 'node:child_process'
import { rotateIfNeeded } from './log-files'
import { decide, type RestartState, type SupervisorEvent } from './restart-policy'
import { SYNC_AGENT_LIMITS, type SyncAgentLimits, type SyncAgentPaths } from './settings'

export interface DaemonCommand {
  readonly file: string
  readonly args: readonly string[]
}

export interface SupervisorOptions {
  readonly command: DaemonCommand
  readonly logPaths: Pick<SyncAgentPaths, 'logPath' | 'rotatedLogPath'>
  readonly limits: SyncAgentLimits
  /** Receives one message; production stamps it and writes it to stderr. */
  readonly log: (line: string) => void
  readonly signals: NodeJS.EventEmitter
}

export type SupervisorExit =
  | { readonly kind: 'stopped' }
  | { readonly kind: 'gave-up'; readonly failures: number }

const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const

export const GIVE_UP_MESSAGE =
  `gave up after ${SYNC_AGENT_LIMITS.maxConsecutiveStartupFailures} consecutive startup failures ` +
  `(each run ended within ${SYNC_AGENT_LIMITS.startupWindowMs / 1000} s). ` +
  'Fix the error shown above, then run: khipu setup-sync'

export function daemonCommand(nodePath: string, daemonScript: string): DaemonCommand {
  return { file: nodePath, args: ['--import', 'tsx', daemonScript] }
}

/**
 * Resolves once no daemon is running and none will be started: after a requested
 * stop, or after too many consecutive startup failures. Never leaves a child behind.
 */
export function runSupervisor(options: SupervisorOptions): Promise<SupervisorExit> {
  const { command, logPaths, limits, log, signals } = options

  return new Promise((resolve) => {
    let state: RestartState = { consecutiveStartupFailures: 0 }
    let child: ChildProcess | null = null
    let stopRequested = false
    let uptimeTimer: NodeJS.Timeout | undefined
    let restartTimer: NodeJS.Timeout | undefined

    const checkLog = (): void => {
      const result = rotateIfNeeded(logPaths, limits.logActiveLimitBytes)
      if (result.kind === 'failed') log(`log rotation failed: ${result.error}`)
    }

    const finish = (exit: SupervisorExit): void => {
      clearTimeout(restartTimer)
      clearInterval(logTimer)
      for (const name of STOP_SIGNALS) signals.off(name, requestStop)
      // Before the last line, so that line stays in the active log. A run of quick
      // failures can end before the first interval check.
      checkLog()
      log(exit.kind === 'stopped' ? 'stopped' : GIVE_UP_MESSAGE)
      resolve(exit)
    }

    /** Applies the policy once the current attempt is over. */
    const conclude = (event: SupervisorEvent): void => {
      child = null
      clearTimeout(uptimeTimer)
      const next = decide(state, event, limits)
      state = next.state
      const { decision } = next
      if (decision.kind === 'stop') finish({ kind: 'stopped' })
      else if (decision.kind === 'give-up') finish({ kind: 'gave-up', failures: decision.failures })
      else if (decision.kind === 'restart') {
        log(`restarting in ${decision.delayMs / 1000} s`)
        restartTimer = setTimeout(startDaemon, decision.delayMs)
      }
    }

    const launchFailed = (err: unknown): void => {
      log(`cannot start daemon: ${err instanceof Error ? err.message : String(err)}`)
      conclude({ kind: 'spawn-failed', stopRequested })
    }

    const startDaemon = (): void => {
      const startedAt = performance.now()
      let daemon: ChildProcess
      try {
        // Inherited streams: daemon output and errors go where ours go, the Sync log.
        daemon = spawn(command.file, [...command.args], { stdio: 'inherit' })
      } catch (err) {
        launchFailed(err)
        return
      }
      child = daemon

      // A failed launch may emit 'exit' as well as 'error': conclude only once.
      let concluded = false
      daemon.on('error', (err) => {
        // With a pid the daemon is running (a signal could not be sent): wait for its exit.
        if (daemon.pid !== undefined) log(`daemon process error: ${err.message}`)
        else if (!concluded) {
          concluded = true
          launchFailed(err)
        }
      })
      daemon.on('exit', (code, signal) => {
        if (concluded) return
        concluded = true
        const runtimeMs = performance.now() - startedAt
        log(`daemon exited code ${code} signal ${signal} after ${Math.round(runtimeMs / 1000)} s`)
        conclude({ kind: 'daemon-exited', runtimeMs, stopRequested })
      })
      if (daemon.pid === undefined) return

      log(`started daemon pid ${daemon.pid}`)
      uptimeTimer = setTimeout(() => {
        state = decide(state, { kind: 'uptime-reached' }, limits).state
      }, limits.startupWindowMs)
    }

    // The daemon is signalled once; later signals change nothing, so its drain runs on.
    const requestStop = (): void => {
      if (stopRequested) return
      stopRequested = true
      log('stop requested')
      if (child === null) finish({ kind: 'stopped' })
      else child.kill('SIGTERM')
    }

    for (const name of STOP_SIGNALS) signals.on(name, requestStop)
    checkLog()
    const logTimer = setInterval(checkLog, limits.logCheckIntervalMs)
    startDaemon()
  })
}

async function main(argv: readonly string[]): Promise<void> {
  const [logPath, daemonScript] = argv
  if (!logPath || !daemonScript) {
    process.stderr.write('usage: supervisor.ts <logPath> <daemonScript>\n')
    process.exitCode = 2
    return
  }
  // Both outcomes end with status 0. Nothing is left pending, so the process ends by itself.
  await runSupervisor({
    command: daemonCommand(process.execPath, daemonScript),
    logPaths: { logPath, rotatedLogPath: `${logPath}.1` },
    limits: SYNC_AGENT_LIMITS,
    log: (line) => {
      process.stderr.write(`${new Date().toISOString()} [sync-agent] ${line}\n`)
    },
    signals: process,
  })
}

if (require.main === module) {
  void main(process.argv.slice(2))
}
