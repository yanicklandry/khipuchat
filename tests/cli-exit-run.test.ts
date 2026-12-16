import { describe, it, expect, vi, afterEach } from 'vitest'
import { initDb } from '../src/db'
import { EmbeddingsClosedError, embed } from '../src/embeddings'
import { defaultFormatError, flushOutput, runCli } from '../src/cli-exit'
import { AccountsSyncFailedError } from '../src/sync-runner-errors'
import { MissingCredentialsError } from '../src/platforms/missing-credentials'

// The in-process half of src/cli-exit.ts; tests/cli-exit.test.ts runs the real entry points.

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
})

/** runCli with the release and the end recorded instead of run. */
async function record(main: () => Promise<number | void>, formatError?: (err: unknown) => unknown) {
  const steps: string[] = []
  const code = await runCli(main, {
    ...(formatError !== undefined ? { formatError } : {}),
    release: async () => { steps.push('release') },
    flush: async () => { steps.push('flush') },
    end: (c) => { steps.push(`end ${c}`) },
  })
  return { code, steps }
}

describe('runCli', () => {
  it('ends with the code main returns, after the release, never through process.exit', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit') }) as never)
    expect(await record(async () => 3)).toEqual({ code: 3, steps: ['release', 'flush', 'end 3'] })
    expect(await record(async () => 0)).toEqual({ code: 0, steps: ['release', 'flush', 'end 0'] })
    expect(exit).not.toHaveBeenCalled()
  })

  it('uses the process.exitCode main left when it returns nothing, else 0', async () => {
    expect((await record(async () => undefined)).code).toBe(0)
    expect((await record(async () => { process.exitCode = 2 })).code).toBe(2)
    expect((await record(async () => { process.exitCode = '4' })).code).toBe(4)
  })

  it('ends with 1 and prints the error when main throws, and still releases', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const boom = new Error('boom')
    expect(await record(async () => { throw boom })).toEqual({ code: 1, steps: ['release', 'flush', 'end 1'] })
    expect(errors).toHaveBeenCalledWith(boom)
  })

  it('prints a thrown error with the caller formatter', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await record(async () => { throw new Error('plugin failed') }, (err) => `formatted: ${(err as Error).message}`)
    expect(errors).toHaveBeenCalledWith('formatted: plugin failed')
  })

  it('releases for real by default: the archive initDb opened is closed, later embeds are refused', async () => {
    const db = initDb(':memory:')
    const ends: number[] = []
    expect(await runCli(async () => 0, { end: (c) => { ends.push(c) } })).toBe(0)
    expect(ends).toEqual([0])
    expect(db.open).toBe(false)
    await expect(embed(['late'])).rejects.toBeInstanceOf(EmbeddingsClosedError)
  })
})

describe('defaultFormatError', () => {
  it('prints a missing credential as one line with its platform prefix', () => {
    const err = new MissingCredentialsError('discord', ['DISCORD_TOKEN'], 'DISCORD_TOKEN is not set. Export it and re-run.')
    expect(defaultFormatError(err)).toBe('[discord] DISCORD_TOKEN is not set. Export it and re-run.')
  })

  it('prints failed accounts as their one-line summary, without the stack', () => {
    const err = new AccountsSyncFailedError('2 of 2 account(s) failed to sync: work: DISCORD_TOKEN is not set. Export it and re-run.')
    expect(defaultFormatError(err)).toBe('2 of 2 account(s) failed to sync: work: DISCORD_TOKEN is not set. Export it and re-run.')
  })

  it('keeps any other error whole, so its stack is printed', () => {
    const err = new Error('unexpected')
    expect(defaultFormatError(err)).toBe(err)
  })
})

describe('flushOutput', () => {
  it('resolves at once when nothing is pending', async () => {
    await flushOutput([{ writableLength: 0 }, { writableLength: 0 }])
  })

  it('waits until every stream has written its pending output', async () => {
    const stream = { writableLength: 10 }
    let done = false
    const flushed = flushOutput([stream, { writableLength: 0 }]).then(() => { done = true })
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(done).toBe(false)
    stream.writableLength = 0
    await flushed
    expect(done).toBe(true)
  })
})
