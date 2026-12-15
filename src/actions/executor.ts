// Runs one invocation without a shell, in its own process group, under a timeout, with bounded
// output (Req 7.2, 7.5, 7.6, 7.8, 7.9, 11.2). Never throws; every outcome maps to a completion.
// A watchdog next to the command stops its group if this process dies first (proc.ts).
import { spawn as nodeSpawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { Invocation } from './invocation'
import { parseResultLines, TailBuffer, type ResultLines } from './output'
import { startWatchdog, type StartWatchdog, type Watchdog } from './proc'
import { TAIL_MAX, type Completion } from './run-store'

export type ExecOutcome =
  | { readonly kind: 'exited'; readonly exitCode: number; readonly signal: string | null; readonly durationMs: number; readonly stdoutTail: string; readonly stderrTail: string; readonly result: ResultLines }
  | { readonly kind: 'timed_out'; readonly durationMs: number; readonly stdoutTail: string; readonly stderrTail: string }
  | { readonly kind: 'aborted'; readonly durationMs: number; readonly stdoutTail: string; readonly stderrTail: string }
  | { readonly kind: 'spawn_failed'; readonly reason: 'command_not_found' | 'not_executable' | 'spawn_failed'; readonly detail: string }
export interface ExecOptions {
  readonly runId: number
  readonly timeoutS: number
  /** shutdown */
  readonly signal?: AbortSignal
  /** default 5000 */
  readonly killGraceMs?: number
  /** how long to wait for the pipes after the command exited; default 2000 */
  readonly closeGraceMs?: number
  readonly spawnImpl?: typeof nodeSpawn
  readonly nowMs?: () => number
  /** called once with the command's pid (also its process group id) right after it started */
  readonly onSpawn?: (pid: number) => void
  /** parent-death watchdog: default startWatchdog for real spawns, none with a spawnImpl; null disables it */
  readonly watchdog?: StartWatchdog | null
}
export type Execute = (invocation: Invocation, options: ExecOptions) => Promise<ExecOutcome>

/** Why the command cannot start (missing, not executable, cwd missing), or null; also used by `khipu action check`. */
export function preflight(file: string, cwd: string | null): Extract<ExecOutcome, { kind: 'spawn_failed' }> | null {
  const isDir = (d: string): boolean => { try { return fs.statSync(d).isDirectory() } catch { return false } }
  if (cwd !== null && !isDir(cwd)) {
    return { kind: 'spawn_failed', reason: 'spawn_failed', detail: 'working directory missing' }
  }
  try {
    fs.accessSync(file, fs.constants.X_OK)
    if (!fs.statSync(file).isFile()) return { kind: 'spawn_failed', reason: 'not_executable', detail: 'not a file' }
    return null
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'error'
    if (code === 'ENOENT' || code === 'ENOTDIR') return { kind: 'spawn_failed', reason: 'command_not_found', detail: code }
    if (code === 'EACCES') return { kind: 'spawn_failed', reason: 'not_executable', detail: code }
    return { kind: 'spawn_failed', reason: 'spawn_failed', detail: code }
  }
}

const killGroup = (pid: number | undefined, signal: NodeJS.Signals): void => {
  if (pid === undefined) return
  try { process.kill(-pid, signal) } catch { /* the group is gone */ }
}

export const executeInvocation: Execute = (invocation, options) => {
  const failed = preflight(invocation.file, invocation.cwd)
  if (failed !== null) return Promise.resolve(failed)
  const nowMs = options.nowMs ?? Date.now
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `khipu-action-${options.runId}-`))
  fs.chmodSync(tmp, 0o700)
  const cleanup = (): void => { try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* best effort */ } }
  const started = nowMs()
  const out = new TailBuffer(TAIL_MAX)
  const err = new TailBuffer(TAIL_MAX)
  return new Promise<ExecOutcome>((resolve) => {
    let ending: 'timed_out' | 'aborted' | null = null
    let settled = false
    let dog: Watchdog | null = null
    const timers: NodeJS.Timeout[] = []
    const finish = (outcome: ExecOutcome): void => {
      if (settled) return
      settled = true
      dog?.release()
      for (const t of timers) clearTimeout(t)
      options.signal?.removeEventListener('abort', onAbort)
      cleanup()
      resolve(outcome)
    }
    let child: ReturnType<typeof nodeSpawn>
    try {
      child = (options.spawnImpl ?? nodeSpawn)(invocation.file, [...invocation.args], {
        shell: false, detached: true, cwd: invocation.cwd ?? tmp, env: { ...invocation.env, TMPDIR: tmp },
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      })
    } catch (e) {
      finish({ kind: 'spawn_failed', reason: 'spawn_failed', detail: (e as NodeJS.ErrnoException).code ?? 'error' })
      return
    }
    if (child.pid !== undefined) {
      const start = options.watchdog === undefined ? (options.spawnImpl === undefined ? startWatchdog : null) : options.watchdog
      try { dog = start?.(child.pid, { graceMs: options.killGraceMs ?? 5000 }) ?? null } catch { dog = null }
      try { options.onSpawn?.(child.pid) } catch { /* recording is best effort */ }
    }
    const stop = (why: 'timed_out' | 'aborted'): void => {
      if (ending !== null || settled) return
      ending = why
      killGroup(child.pid, 'SIGTERM')
      // Kept referenced: the escalation must happen even while the daemon shuts down.
      timers.push(setTimeout(() => { killGroup(child.pid, 'SIGKILL') }, options.killGraceMs ?? 5000))
    }
    function onAbort(): void { stop('aborted') }
    child.stdout?.on('data', (c: Buffer) => { out.push(c) })
    child.stderr?.on('data', (c: Buffer) => { err.push(c) })
    child.once('error', (e: NodeJS.ErrnoException) => {
      if (child.pid === undefined) finish({ kind: 'spawn_failed', reason: e.code === 'ENOENT' ? 'command_not_found' : e.code === 'EACCES' ? 'not_executable' : 'spawn_failed', detail: e.code ?? 'error' })
    })
    // The command exited, but a child it started may still hold the pipes: wait briefly, then end it.
    child.once('exit', () => {
      timers.push(setTimeout(() => { killGroup(child.pid, 'SIGKILL'); child.stdout?.destroy(); child.stderr?.destroy(); onClose(child.exitCode, child.signalCode) }, options.closeGraceMs ?? 2000))
    })
    child.once('close', (code: number | null, signal: NodeJS.Signals | null) => { onClose(code, signal) })
    function onClose(code: number | null, signal: NodeJS.Signals | null): void {
      killGroup(child.pid, 'SIGKILL')
      const base = { durationMs: nowMs() - started, stdoutTail: out.text(), stderrTail: err.text() }
      if (ending !== null) { finish({ kind: ending, ...base }); return }
      finish({ kind: 'exited', exitCode: code ?? -1, signal, ...base, result: parseResultLines(base.stdoutTail, out.cut) })
    }
    timers.push(setTimeout(() => { stop('timed_out') }, options.timeoutS * 1000))
    if (options.signal?.aborted === true) stop('aborted')
    else options.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function toCompletion(outcome: ExecOutcome): Omit<Completion, 'report_state'> {
  const none = { exit_code: null, stdout_tail: null, stderr_tail: null, result_url: null, result_summary: null }
  switch (outcome.kind) {
    case 'spawn_failed': return { ...none, status: 'failed', reason: outcome.reason, detail: outcome.detail, duration_ms: null }
    case 'timed_out': return { ...none, status: 'timed_out', reason: 'timeout', detail: null, duration_ms: outcome.durationMs, stdout_tail: outcome.stdoutTail, stderr_tail: outcome.stderrTail }
    case 'aborted': return { ...none, status: 'interrupted', reason: 'shutdown', detail: null, duration_ms: outcome.durationMs, stdout_tail: outcome.stdoutTail, stderr_tail: outcome.stderrTail }
    case 'exited': {
      const ok = outcome.exitCode === 0 && outcome.signal === null
      return {
        status: ok ? 'succeeded' : 'failed', reason: ok ? null : 'exit_nonzero', detail: outcome.signal === null ? null : `signal ${outcome.signal}`,
        exit_code: outcome.exitCode, duration_ms: outcome.durationMs, stdout_tail: outcome.stdoutTail, stderr_tail: outcome.stderrTail,
        result_url: ok ? outcome.result.url : null, result_summary: outcome.result.summary,
      }
    }
  }
}
