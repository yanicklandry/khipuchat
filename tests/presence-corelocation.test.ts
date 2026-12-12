import { describe, it, expect } from 'vitest'
import {
  CORELOCATION_ARGS,
  coreLocationSearchPaths,
  describeCoreLocationError,
  findCoreLocationCli,
  runCoreLocation,
  type ExecFileFn,
} from '../src/presence/corelocation'

type Out = Awaited<ReturnType<ExecFileFn>>
function fakeExec(out: Partial<Out>) {
  const calls: { file: string; args: readonly string[]; timeout: number }[] = []
  const execFile: ExecFileFn = async (file, args, opts) => {
    calls.push({ file, args, timeout: opts.timeout })
    return { stdout: '', stderr: '', code: 0, timedOut: false, ...out }
  }
  return { execFile, calls }
}

describe('runCoreLocation', () => {
  it('runs once with only coordinate and accuracy specifiers and a 30 s timeout (3.4)', async () => {
    const { execFile, calls } = fakeExec({ stdout: '10.123456 20.654321 35.0\n' })
    expect(await runCoreLocation('/opt/homebrew/bin/CoreLocationCLI', { execFile })).toEqual({
      ok: true,
      fix: { lat: 10.123456, lon: 20.654321, accuracy_m: 35 },
    })
    expect(calls).toEqual([{ file: '/opt/homebrew/bin/CoreLocationCLI', args: ['--format', '%latitude %longitude %h_accuracy'], timeout: 30_000 }])
    expect(CORELOCATION_ARGS.join(' ')).not.toMatch(/address|locality|country|name|json/i)
  })

  it('treats a negative accuracy as no fix (invalid coordinates)', async () => {
    const { execFile } = fakeExec({ stdout: '-10.5 -20.25 -1' })
    expect(await runCoreLocation('/x', { execFile })).toEqual({ ok: false, error: { kind: 'no-fix' } })
  })

  it('recognises the error code in another macOS language', async () => {
    const { execFile } = fakeExec({ stderr: '(erreur kCLErrorDomain 1.)', code: 1 })
    expect(await runCoreLocation('/x', { execFile })).toEqual({ ok: false, error: { kind: 'denied' } })
  })

  it.each<[string, Partial<Out>, string]>([
    ['permission denied', { stderr: 'CoreLocationCLI: The operation couldn’t be completed. (kCLErrorDomain error 1.)', code: 1 }, 'denied'],
    ['no fix', { stderr: '(kCLErrorDomain error 0.)', code: 1 }, 'no-fix'],
    ['a timeout', { timedOut: true, code: null }, 'timeout'],
    ['other failure', { code: 2, stderr: 'boom' }, 'failed'],
    ['unparsable output', { stdout: 'Lat: 10 Lon: 20' }, 'unparsable'],
    ['zero-zero output', { stdout: '0 0 10' }, 'unparsable'],
  ])('maps %s (3.2)', async (_name, out, kind) => {
    const { execFile } = fakeExec(out)
    const result = await runCoreLocation('/x', { execFile })
    expect(result).toMatchObject({ ok: false, error: { kind } })
  })

  it('never quotes unparsable output, which may hold coordinates (5.6)', async () => {
    for (const stdout of ['45,501689 -73,567256 65', '12.345678 23.456789', '4.5e-05 23.456789 65']) {
      const result = await runCoreLocation('/x', { execFile: fakeExec({ stdout }).execFile })
      expect(result).toMatchObject({ ok: false, error: { kind: 'unparsable' } })
      expect(!result.ok && describeCoreLocationError(result.error)).not.toMatch(/501689|567256|345678|456789|4\.5e/)
    }
  })
})

describe('findCoreLocationCli', () => {
  it('prefers an explicit path, then PATH, then the Homebrew locations', () => {
    const present = new Set(['/custom/CoreLocationCLI', '/usr/local/bin/CoreLocationCLI', '/opt/homebrew/bin/CoreLocationCLI'])
    const exists = (p: string) => present.has(p)
    expect(findCoreLocationCli('/custom/CoreLocationCLI', exists, '/usr/bin')).toBe('/custom/CoreLocationCLI')
    expect(findCoreLocationCli(null, exists, '/usr/bin:/usr/local/bin')).toBe('/usr/local/bin/CoreLocationCLI')
    expect(findCoreLocationCli(null, exists, '/usr/bin')).toBe('/opt/homebrew/bin/CoreLocationCLI')
    expect(findCoreLocationCli('/missing', exists, '')).toBeNull()
  })

  it('lists every searched path for the not-found message', () => {
    const searched = coreLocationSearchPaths(null, '/a:relative:/b')
    expect(searched).toEqual(['/a/CoreLocationCLI', '/b/CoreLocationCLI', '/opt/homebrew/bin/CoreLocationCLI', '/usr/local/bin/CoreLocationCLI'])
    expect(describeCoreLocationError({ kind: 'not-found', searched })).toContain('/b/CoreLocationCLI')
  })
})

describe('describeCoreLocationError', () => {
  it('gives one actionable line per kind', () => {
    expect(describeCoreLocationError({ kind: 'denied' })).toContain('Privacy and Security, Location Services')
    expect(describeCoreLocationError({ kind: 'no-fix' })).toContain('Wi-Fi')
    expect(describeCoreLocationError({ kind: 'timeout', afterMs: 30_000 })).toContain('30 seconds')
    expect(describeCoreLocationError({ kind: 'failed', code: 2 })).toContain('exit 2')
  })
})
