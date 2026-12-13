import { describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { executeInvocation, toCompletion } from '../src/actions/executor'
import type { Invocation } from '../src/actions/invocation'
import { FAIL_SCRIPT, NOISY_SCRIPT, OK_SCRIPT, SLOW_SCRIPT, tempDir } from './fixtures/actions-fixtures'

// Real spawns of the harmless fixture scripts under tests/fixtures/actions (POSIX shells only).
const posix = process.platform !== 'win32'
const inv = (file: string, args: string[] = [], over: Partial<Invocation> = {}): Invocation => ({
  file, args, env: { PATH: '/usr/bin:/bin', KHIPU_RUN_ID: '7', KHIPU_PARAM_TRANSACTION_ID: 'T-1' }, cwd: null, ...over,
})
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch { return false } }
const leftoverTmp = (runId: number): string[] => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith(`khipu-action-${runId}-`))

describe.runIf(posix)('executor (Req 7.5 to 7.9, 11.2)', () => {
  it('runs without a shell, with the given env, in a private temp dir it removes afterwards', async () => {
    const o = await executeInvocation(inv(OK_SCRIPT, ['a b; echo pwned', '$(id)']), { runId: 9101, timeoutS: 10 })
    if (o.kind !== 'exited') throw new Error(o.kind)
    expect(o.exitCode).toBe(0)
    expect(o.stdoutTail).toContain('ARG=a b; echo pwned\nARG=$(id)\n')
    expect(o.stdoutTail).not.toContain('pwned\nARG=$(id)\npwned')
    expect(o.stdoutTail).toContain('KHIPU_PARAM_TRANSACTION_ID=T-1')
    expect(o.stdoutTail).toContain('HAS_SECRET=none')
    const cwd = /CWD=(.*)/.exec(o.stdoutTail)?.[1] ?? ''
    expect(path.basename(cwd)).toMatch(/^khipu-action-9101-/)
    expect(path.basename(/TMPDIR=(.*)/.exec(o.stdoutTail)?.[1] ?? '')).toBe(path.basename(cwd))
    expect(o.result).toEqual({ url: 'https://example.test/report/1', summary: 'Report ready' })
    expect(leftoverTmp(9101)).toEqual([])
    expect(toCompletion(o)).toMatchObject({ status: 'succeeded', reason: null, exit_code: 0, result_url: 'https://example.test/report/1', result_summary: 'Report ready' })
  })

  it('reports a failing exit code with its stderr tail', async () => {
    const o = await executeInvocation(inv(FAIL_SCRIPT), { runId: 9102, timeoutS: 10 })
    expect(o).toMatchObject({ kind: 'exited', exitCode: 3, stderrTail: 'something went wrong\n' })
    expect(toCompletion(o)).toMatchObject({ status: 'failed', reason: 'exit_nonzero', exit_code: 3 })
  })

  it('distinguishes a missing command, a non-executable file, and a missing working directory', async () => {
    expect(await executeInvocation(inv('/nonexistent/khipu-cmd'), { runId: 1, timeoutS: 5 })).toMatchObject({ kind: 'spawn_failed', reason: 'command_not_found' })
    const dir = tempDir()
    const plain = path.join(dir, 'plain.sh')
    fs.writeFileSync(plain, '#!/bin/sh\necho hi\n', { mode: 0o644 })
    expect(await executeInvocation(inv(plain), { runId: 1, timeoutS: 5 })).toMatchObject({ kind: 'spawn_failed', reason: 'not_executable' })
    expect(await executeInvocation(inv(dir), { runId: 1, timeoutS: 5 })).toMatchObject({ kind: 'spawn_failed', reason: 'not_executable' })
    const o = await executeInvocation(inv(OK_SCRIPT, [], { cwd: path.join(dir, 'gone') }), { runId: 1, timeoutS: 5 })
    expect(o).toMatchObject({ kind: 'spawn_failed', reason: 'spawn_failed', detail: 'working directory missing' })
    expect(toCompletion(o)).toMatchObject({ status: 'failed', reason: 'spawn_failed' })
  })

  it('stops the command and the child it started on timeout', async () => {
    const pidFile = path.join(tempDir(), 'child.pid')
    const o = await executeInvocation(inv(SLOW_SCRIPT, [pidFile]), { runId: 9103, timeoutS: 1, killGraceMs: 200 })
    expect(o.kind).toBe('timed_out')
    expect(toCompletion(o)).toMatchObject({ status: 'timed_out', reason: 'timeout' })
    const childPid = Number(fs.readFileSync(pidFile, 'utf8'))
    await new Promise((r) => setTimeout(r, 300))
    expect(alive(childPid)).toBe(false)
    expect(leftoverTmp(9103)).toEqual([])
  })

  it('keeps a 2000-character tail of 1 MB of output and finishes', async () => {
    const o = await executeInvocation(inv(NOISY_SCRIPT), { runId: 9104, timeoutS: 20 })
    if (o.kind !== 'exited') throw new Error(o.kind)
    expect(o.stdoutTail).toHaveLength(2000)
    expect(o.result.summary).toBe('done')
  })

  it('records an aborted run as interrupted (shutdown)', async () => {
    const ac = new AbortController()
    const p = executeInvocation(inv(SLOW_SCRIPT), { runId: 9105, timeoutS: 30, signal: ac.signal, killGraceMs: 200 })
    setTimeout(() => { ac.abort() }, 100)
    const o = await p
    expect(o.kind).toBe('aborted')
    expect(toCompletion(o)).toMatchObject({ status: 'interrupted', reason: 'shutdown' })
  })
})
