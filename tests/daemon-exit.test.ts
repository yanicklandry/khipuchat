import { describe, it, expect, vi, afterEach } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { describeActiveResources, endWhenIdle, releaseNativeResources } from '../src/daemon-exit'

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
})

describe('releaseNativeResources', () => {
  it('releases the embedding session, then closes the archive', async () => {
    const db = new Database(':memory:')
    const order: string[] = []
    await releaseNativeResources(db, { release: async () => { order.push(db.open ? 'release (db open)' : 'release (db closed)') } })
    expect(order).toEqual(['release (db open)'])
    expect(db.open).toBe(false)
  })

  it('closes the archive even when the release fails or hangs', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failing = new Database(':memory:')
    await releaseNativeResources(failing, { release: async () => { throw new Error('boom') } })
    expect(failing.open).toBe(false)
    expect(errors).toHaveBeenCalledWith('[sync] embedding release error: boom')

    const hanging = new Database(':memory:')
    await releaseNativeResources(hanging, { release: () => new Promise<void>(() => undefined), timeoutMs: 20 })
    expect(hanging.open).toBe(false)
  })

  it('accepts an archive that is already closed', async () => {
    const db = new Database(':memory:')
    db.close()
    await expect(releaseNativeResources(db, { release: async () => undefined })).resolves.toBeUndefined()
  })
})

describe('endWhenIdle', () => {
  it('sets the exit code and forces the exit only after the grace period, with an unref\'d timer', () => {
    vi.useFakeTimers()
    try {
      vi.spyOn(console, 'error').mockImplementation(() => undefined)
      const exit = vi.fn()
      const timer = endWhenIdle(0, { graceMs: 2_000, exit })
      expect(process.exitCode).toBe(0)
      expect(timer.hasRef()).toBe(false)
      vi.advanceTimersByTime(1_999)
      expect(exit).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(exit).toHaveBeenCalledWith(0)
      expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/^\[sync\] still busy 2 s after shutdown \(.*\): forcing exit$/))
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('describeActiveResources', () => {
  it('counts each kind of resource', () => {
    expect(describeActiveResources(['TCPWrap', 'Timeout', 'TCPWrap'])).toBe('TCPWrap x2, Timeout')
    expect(describeActiveResources([])).toBe('nothing reported')
  })
})
