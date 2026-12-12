// Shared, feature-neutral launchd user-agent plumbing (decision D9): build a plist from a
// typed job, install or replace it in gui/<uid>, uninstall it, report status. Node built-ins
// only, so any feature (presence, action-runner, the sync agent) can import it unchanged.
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export interface CalendarEntry {
  /** 0..59 */
  readonly Minute?: number
  /** 0..23 */
  readonly Hour?: number
  /** 1..31 */
  readonly Day?: number
  /** 0..7 (0 and 7 = Sunday) */
  readonly Weekday?: number
  /** 1..12 */
  readonly Month?: number
}

export interface LaunchdJob {
  /** /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, e.g. com.khipuchat.presence-reporter */
  readonly label: string
  /** non-empty; [0] absolute path */
  readonly programArguments: readonly string[]
  readonly workingDirectory?: string
  readonly startCalendarInterval?: readonly CalendarEntry[]
  /** seconds, positive integer */
  readonly startInterval?: number
  readonly runAtLoad?: boolean
  readonly keepAlive?: boolean
  /** seconds */
  readonly throttleInterval?: number
  /** LimitLoadToSessionType */
  readonly sessionType?: 'Aqua' | 'Background' | 'LoginWindow'
  readonly processType?: 'Background' | 'Standard' | 'Adaptive' | 'Interactive'
  readonly stdoutPath?: string
  readonly stderrPath?: string
  /** EnvironmentVariables; callers must never put secrets here */
  readonly environment?: Readonly<Record<string, string>>
}

export class LaunchdJobError extends Error {
  readonly problems: readonly string[]

  constructor(problems: readonly string[]) {
    super(`Invalid launchd job: ${problems.join('; ')}`)
    this.name = 'LaunchdJobError'
    this.problems = problems
  }
}

export type LaunchctlFn = (args: readonly string[]) => { readonly code: number; readonly stderr: string }

export interface LaunchdDeps {
  /** default process.platform */
  readonly platform?: NodeJS.Platform
  /** default process.getuid() */
  readonly uid?: number
  /** default os.homedir() */
  readonly home?: string
  readonly fs?: {
    /** creates the parent dir; mode 0644 */
    writeFile(p: string, s: string): void
    exists(p: string): boolean
    remove(p: string): void
  }
  /** default execFileSync('/bin/launchctl', args), no shell */
  readonly launchctl?: LaunchctlFn
  /** blocking pause between "still loaded" checks; default a synchronous wait */
  readonly sleep?: (ms: number) => void
}

export type LaunchdInstallResult =
  | { readonly ok: true; readonly action: 'installed' | 'replaced'; readonly plistPath: string }
  | { readonly ok: false; readonly reason: 'not-macos' | 'invalid-job' | 'launchctl-failed'; readonly message: string }

export type LaunchdUninstallResult =
  | { readonly ok: true; readonly action: 'removed' | 'absent'; readonly plistPath: string }
  | { readonly ok: false; readonly reason: 'not-macos' | 'launchctl-failed'; readonly message: string }

const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const CALENDAR_RANGES: Readonly<Record<keyof CalendarEntry, readonly [number, number]>> = {
  Minute: [0, 59],
  Hour: [0, 23],
  Day: [1, 31],
  Weekday: [0, 7],
  Month: [1, 12],
}
const CALENDAR_KEYS = Object.keys(CALENDAR_RANGES) as (keyof CalendarEntry)[]
const MESSAGE_MAX = 200
/** launchctl's "No such process" (3) and "Could not find specified service" (113) mean not loaded. */
const NOT_LOADED_CODES = new Set([3, 113])
/** launchd tears a job down asynchronously after bootout: wait this long for it to go. */
const GONE_TIMEOUT_MS = 10_000
const GONE_POLL_MS = 250

/** XML 1.0 escaping of the five special characters. */
export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

const isPositiveInt = (n: unknown): boolean => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
// XML 1.0 forbids most control characters even when escaped.
const hasForbiddenChar = (s: string): boolean => /[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/.test(s)

function problemsOf(job: LaunchdJob): string[] {
  const problems: string[] = []
  const text = (name: string, value: string | undefined, absolute = false): void => {
    if (value === undefined) return
    if (typeof value !== 'string' || value === '') problems.push(`${name} must be a non-empty string`)
    else if (hasForbiddenChar(value)) problems.push(`${name} contains a control character`)
    else if (absolute && !path.isAbsolute(value)) problems.push(`${name} must be an absolute path`)
  }

  if (typeof job.label !== 'string' || !LABEL.test(job.label)) problems.push('label must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}')
  if (!Array.isArray(job.programArguments) || job.programArguments.length === 0) {
    problems.push('programArguments must not be empty')
  } else {
    job.programArguments.forEach((arg, i) => {
      if (typeof arg !== 'string') problems.push(`programArguments[${i}] must be a string`)
      else if (hasForbiddenChar(arg)) problems.push(`programArguments[${i}] contains a control character`)
    })
    if (typeof job.programArguments[0] === 'string' && !path.isAbsolute(job.programArguments[0])) {
      problems.push('programArguments[0] must be an absolute path')
    }
  }
  text('workingDirectory', job.workingDirectory, true)
  text('stdoutPath', job.stdoutPath, true)
  text('stderrPath', job.stderrPath, true)
  if (job.startInterval !== undefined && !isPositiveInt(job.startInterval)) problems.push('startInterval must be a positive integer')
  if (job.throttleInterval !== undefined && !isPositiveInt(job.throttleInterval)) problems.push('throttleInterval must be a positive integer')
  if (job.startCalendarInterval !== undefined) {
    if (job.startCalendarInterval.length === 0) problems.push('startCalendarInterval must not be empty')
    job.startCalendarInterval.forEach((entry, i) => {
      const keys = Object.keys(entry)
      if (keys.length === 0) problems.push(`startCalendarInterval[${i}] must set at least one field`)
      for (const key of keys) {
        const range = CALENDAR_RANGES[key as keyof CalendarEntry]
        const value = entry[key as keyof CalendarEntry]
        if (!range) problems.push(`startCalendarInterval[${i}].${key} is not a calendar field`)
        else if (typeof value !== 'number' || !Number.isInteger(value) || value < range[0] || value > range[1]) {
          problems.push(`startCalendarInterval[${i}].${key} must be an integer from ${range[0]} to ${range[1]}`)
        }
      }
    })
  }
  for (const [name, value] of Object.entries(job.environment ?? {})) {
    if (!ENV_NAME.test(name)) problems.push(`environment name "${name.slice(0, 40)}" is invalid`)
    else if (typeof value !== 'string' || hasForbiddenChar(value)) problems.push(`environment.${name} must be a string without control characters`)
  }
  return problems
}

const str = (v: string): string => `<string>${escapeXml(v)}</string>`
const bool = (v: boolean): string => (v ? '<true/>' : '<false/>')
const int = (v: number): string => `<integer>${v}</integer>`

/** Pure and deterministic: fixed key order, every string escaped, omitted fields absent. */
export function buildLaunchdPlist(job: LaunchdJob): string {
  const problems = problemsOf(job)
  if (problems.length > 0) throw new LaunchdJobError(problems)

  const lines: string[] = []
  const key = (name: string, value: string): void => {
    lines.push(`  <key>${name}</key>`, `  ${value}`)
  }
  key('Label', str(job.label))
  lines.push('  <key>ProgramArguments</key>', '  <array>', ...job.programArguments.map((a) => `    ${str(a)}`), '  </array>')
  if (job.workingDirectory !== undefined) key('WorkingDirectory', str(job.workingDirectory))
  if (job.environment !== undefined) {
    lines.push('  <key>EnvironmentVariables</key>', '  <dict>')
    for (const name of Object.keys(job.environment).sort()) {
      lines.push(`    <key>${escapeXml(name)}</key>`, `    ${str(job.environment[name])}`)
    }
    lines.push('  </dict>')
  }
  if (job.startCalendarInterval !== undefined) {
    lines.push('  <key>StartCalendarInterval</key>', '  <array>')
    for (const entry of job.startCalendarInterval) {
      lines.push('    <dict>')
      for (const k of CALENDAR_KEYS) {
        const v = entry[k]
        if (v !== undefined) lines.push(`      <key>${k}</key>`, `      ${int(v)}`)
      }
      lines.push('    </dict>')
    }
    lines.push('  </array>')
  }
  if (job.startInterval !== undefined) key('StartInterval', int(job.startInterval))
  if (job.runAtLoad !== undefined) key('RunAtLoad', bool(job.runAtLoad))
  if (job.keepAlive !== undefined) key('KeepAlive', bool(job.keepAlive))
  if (job.throttleInterval !== undefined) key('ThrottleInterval', int(job.throttleInterval))
  if (job.sessionType !== undefined) key('LimitLoadToSessionType', str(job.sessionType))
  if (job.processType !== undefined) key('ProcessType', str(job.processType))
  if (job.stdoutPath !== undefined) key('StandardOutPath', str(job.stdoutPath))
  if (job.stderrPath !== undefined) key('StandardErrorPath', str(job.stderrPath))

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    ...lines,
    '</dict>',
    '</plist>',
    '',
  ].join('\n')
}

/** `<home>/Library/LaunchAgents/<label>.plist`. */
export function launchAgentPlistPath(label: string, home: string = os.homedir()): string {
  return path.join(home, 'Library', 'LaunchAgents', `${label}.plist`)
}

const defaultFs: NonNullable<LaunchdDeps['fs']> = {
  writeFile(p, s) {
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, s, { mode: 0o644 })
    fs.chmodSync(p, 0o644)
  },
  exists: (p) => fs.existsSync(p),
  remove: (p) => fs.rmSync(p, { force: true }),
}

const defaultLaunchctl: LaunchctlFn = (args) => {
  try {
    execFileSync('/bin/launchctl', [...args], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 30_000 })
    return { code: 0, stderr: '' }
  } catch (err) {
    const e = err as { status?: number | null; stderr?: Buffer | string; message?: string }
    const stderr = e.stderr === undefined ? (e.message ?? '') : String(e.stderr)
    return { code: typeof e.status === 'number' ? e.status : -1, stderr }
  }
}

interface Resolved {
  readonly uid: number
  readonly plistPath: string
  readonly fs: NonNullable<LaunchdDeps['fs']>
  readonly launchctl: LaunchctlFn
  readonly sleep: (ms: number) => void
}

const blockingSleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function resolve(label: string, deps: LaunchdDeps): Resolved {
  return {
    uid: deps.uid ?? process.getuid?.() ?? 0,
    plistPath: launchAgentPlistPath(label, deps.home),
    fs: deps.fs ?? defaultFs,
    launchctl: deps.launchctl ?? defaultLaunchctl,
    sleep: deps.sleep ?? blockingSleep,
  }
}

const notMacos = (): { ok: false; reason: 'not-macos'; message: string } => ({
  ok: false,
  reason: 'not-macos',
  message: 'launchd agents exist only on macOS; nothing was changed',
})

function failure(step: string, result: { code: number; stderr: string }): { ok: false; reason: 'launchctl-failed'; message: string } {
  const detail = result.stderr.trim().replace(/\s+/g, ' ')
  return {
    ok: false,
    reason: 'launchctl-failed',
    message: `launchctl ${step} failed (exit ${result.code}): ${detail}`.slice(0, MESSAGE_MAX),
  }
}

/** Boot out the job; a job that is not loaded is fine. */
function bootout(r: Resolved, label: string): { failed: { code: number; stderr: string } | null; wasLoaded: boolean } {
  const result = r.launchctl(['bootout', `gui/${r.uid}/${label}`])
  if (result.code === 0) return { failed: null, wasLoaded: true }
  return { failed: NOT_LOADED_CODES.has(result.code) ? null : result, wasLoaded: false }
}

/** Polls `launchctl print` until the job is no longer loaded; false at the timeout. */
function waitUntilGone(r: Resolved, label: string): boolean {
  for (let waited = 0; ; waited += GONE_POLL_MS) {
    if (NOT_LOADED_CODES.has(r.launchctl(['print', `gui/${r.uid}/${label}`]).code)) return true
    if (waited >= GONE_TIMEOUT_MS) return false
    r.sleep(GONE_POLL_MS)
  }
}

/**
 * darwin only. Boot out the label (not-loaded ignored, plist or not) and wait until launchd
 * let it go, write the plist, enable the label (it may have been disabled), bootstrap gui/<uid>.
 */
export function installLaunchAgent(job: LaunchdJob, deps: LaunchdDeps = {}): LaunchdInstallResult {
  if ((deps.platform ?? process.platform) !== 'darwin') return notMacos()
  let xml: string
  try {
    xml = buildLaunchdPlist(job)
  } catch (err) {
    if (err instanceof LaunchdJobError) return { ok: false, reason: 'invalid-job', message: err.problems.join('; ') }
    throw err
  }
  const r = resolve(job.label, deps)
  const existed = r.fs.exists(r.plistPath)
  const { failed, wasLoaded } = bootout(r, job.label)
  if (failed) return failure('bootout', failed)
  if (wasLoaded && !waitUntilGone(r, job.label)) {
    return { ok: false, reason: 'launchctl-failed', message: `launchctl: ${job.label} was still loaded ${GONE_TIMEOUT_MS / 1000} s after bootout` }
  }
  r.fs.writeFile(r.plistPath, xml)
  const enable = r.launchctl(['enable', `gui/${r.uid}/${job.label}`])
  if (enable.code !== 0) return failure('enable', enable)
  const boot = r.launchctl(['bootstrap', `gui/${r.uid}`, r.plistPath])
  if (boot.code !== 0) return failure('bootstrap', boot)
  return { ok: true, action: existed || wasLoaded ? 'replaced' : 'installed', plistPath: r.plistPath }
}

/** darwin only. bootout (not-loaded ignored), delete the plist; nothing installed yields 'absent'. */
export function uninstallLaunchAgent(label: string, deps: LaunchdDeps = {}): LaunchdUninstallResult {
  if ((deps.platform ?? process.platform) !== 'darwin') return notMacos()
  const r = resolve(label, deps)
  const { failed, wasLoaded } = bootout(r, label)
  if (failed) return failure('bootout', failed)
  const exists = r.fs.exists(r.plistPath)
  if (!exists && !wasLoaded) return { ok: true, action: 'absent', plistPath: r.plistPath }
  if (exists) r.fs.remove(r.plistPath)
  return { ok: true, action: 'removed', plistPath: r.plistPath }
}

export function launchAgentStatus(label: string, deps: LaunchdDeps = {}): { readonly installed: boolean; readonly plistPath: string } {
  const r = resolve(label, deps)
  return { installed: r.fs.exists(r.plistPath), plistPath: r.plistPath }
}
