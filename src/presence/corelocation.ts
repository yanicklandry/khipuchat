// Runs CoreLocationCLI once for a coordinate-only fix. Only coordinate and accuracy format
// specifiers are passed, so no address lookup is ever requested (3.4). No shell.
import { execFile as nodeExecFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'

export interface CoreLocationFix {
  readonly lat: number
  readonly lon: number
  readonly accuracy_m: number | null
}

export type CoreLocationError =
  | { readonly kind: 'not-found'; readonly searched: readonly string[] }
  /** 'kCLErrorDomain error 1' */
  | { readonly kind: 'denied' }
  /** 'kCLErrorDomain error 0' (Wi-Fi off or no signal) */
  | { readonly kind: 'no-fix' }
  | { readonly kind: 'timeout'; readonly afterMs: number }
  /** the shape of the output only, never its text: it may hold coordinates (5.6) */
  | { readonly kind: 'unparsable'; readonly output: string }
  | { readonly kind: 'failed'; readonly code: number | null }

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  opts: { timeout: number },
) => Promise<{ readonly stdout: string; readonly stderr: string; readonly code: number | null; readonly timedOut: boolean }>

export type CoreLocationResult =
  | { readonly ok: true; readonly fix: CoreLocationFix }
  | { readonly ok: false; readonly error: CoreLocationError }

export const CORELOCATION_ARGS: readonly string[] = ['--format', '%latitude %longitude %h_accuracy']
export const CORELOCATION_TIMEOUT_MS = 30_000
const BINARY = 'CoreLocationCLI'
const HOMEBREW_DIRS = ['/opt/homebrew/bin', '/usr/local/bin']

const isFile = (p: string): boolean => {
  try {
    return fs.statSync(p).isFile()
  } catch {
    return false
  }
}

/** Every path findCoreLocationCli looks at, in order. */
export function coreLocationSearchPaths(explicit: string | null, pathEnv: string = process.env['PATH'] ?? ''): string[] {
  if (explicit) return [explicit]
  const dirs = [...pathEnv.split(':').filter((d) => path.isAbsolute(d)), ...HOMEBREW_DIRS]
  return [...new Set(dirs.map((d) => path.join(d, BINARY)))]
}

/** An explicit path, else PATH, else the two Homebrew locations. Null when absent. */
export function findCoreLocationCli(
  explicit: string | null,
  exists: (p: string) => boolean = isFile,
  pathEnv?: string,
): string | null {
  return coreLocationSearchPaths(explicit, pathEnv).find((p) => exists(p)) ?? null
}

const defaultExecFile: ExecFileFn = (file, args, opts) =>
  new Promise((resolve) => {
    nodeExecFile(file, [...args], { timeout: opts.timeout, killSignal: 'SIGKILL', encoding: 'utf8' }, (err, stdout, stderr) => {
      const e = err as (NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: number | string }) | null
      resolve({
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? '') || (e && typeof e.code === 'string' ? e.message : ''),
        code: e ? (typeof e.code === 'number' ? e.code : null) : 0,
        timedOut: !!e && e.killed === true && e.signal === 'SIGKILL',
      })
    })
  })

const NUMBER = /^-?\d+(\.\d+)?$/

export async function runCoreLocation(
  bin: string,
  deps: { execFile?: ExecFileFn; timeoutMs?: number } = {},
): Promise<CoreLocationResult> {
  const timeoutMs = deps.timeoutMs ?? CORELOCATION_TIMEOUT_MS
  const out = await (deps.execFile ?? defaultExecFile)(bin, CORELOCATION_ARGS, { timeout: timeoutMs })
  const text = `${out.stdout}\n${out.stderr}`
  if (out.timedOut) return { ok: false, error: { kind: 'timeout', afterMs: timeoutMs } }
  // The error code follows the domain in every macOS language ("error 1", "erreur ... 1", "-Fehler 1").
  const code = /kCLErrorDomain\D{0,20}?(\d+)/.exec(text)?.[1]
  if (code === '1') return { ok: false, error: { kind: 'denied' } }
  if (code === '0') return { ok: false, error: { kind: 'no-fix' } }
  if (out.code !== 0) return { ok: false, error: { kind: 'failed', code: out.code } }

  // Never quote the output: a near miss (another locale, notation or field count) still holds coordinates.
  const fields = out.stdout.trim().split(/\s+/).filter((f) => f !== '')
  if (fields.length !== 3 || !fields.every((f) => NUMBER.test(f))) {
    const numeric = fields.filter((f) => NUMBER.test(f)).length
    return { ok: false, error: { kind: 'unparsable', output: `${fields.length} fields, ${numeric} plain numbers (expected 3)` } }
  }
  const [lat, lon, acc] = fields.map(Number)
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180 || (lat === 0 && lon === 0)) {
    return { ok: false, error: { kind: 'unparsable', output: 'coordinates out of range' } }
  }
  // Core Location marks invalid coordinates with a negative horizontal accuracy.
  if (acc < 0) return { ok: false, error: { kind: 'no-fix' } }
  return { ok: true, fix: { lat, lon, accuracy_m: acc } }
}

/** One actionable line per failure kind. */
export function describeCoreLocationError(e: CoreLocationError): string {
  switch (e.kind) {
    case 'not-found':
      return `CoreLocationCLI not found (looked in: ${e.searched.join(', ')}). Install it with "brew install --cask corelocationcli" or set KHIPU_CORELOCATIONCLI.`
    case 'denied':
      return 'Location permission denied. Open System Settings, Privacy and Security, Location Services, and enable it for CoreLocationCLI.'
    case 'no-fix':
      return 'No location fix available. Turn Wi-Fi on (macOS locates the Mac through nearby Wi-Fi networks) and try again.'
    case 'timeout':
      return `No location fix within ${Math.round(e.afterMs / 1000)} seconds. Check Wi-Fi and Location Services, then try again.`
    case 'unparsable':
      return `CoreLocationCLI printed something unexpected (${e.output}). Update it with "brew upgrade --cask corelocationcli".`
    case 'failed':
      return `CoreLocationCLI failed (exit ${e.code ?? 'unknown'}). Run it once in Terminal to see the error.`
  }
}
