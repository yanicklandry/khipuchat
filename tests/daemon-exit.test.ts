import { describe, it, expect, vi, afterEach } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { describeActiveResources, endWhenIdle, releaseNativeResources } from '../src/daemon-exit'

afterEach(() => {
  vi.restoreAllMocks()
  process.exitCode = undefined
})

describe('releaseNativeResources', () => {
  it('closes embeddings, stops the OCR worker, then closes the archive', async () => {
    const db = new Database(':memory:')
    const order: string[] = []
    await releaseNativeResources(db, {
      closeEmbeddings: () => { order.push(`embeddings (db ${db.open ? 'open' : 'closed'})`) },
      stopOcr: async () => { order.push(`ocr (db ${db.open ? 'open' : 'closed'})`) },
    })
    expect(order).toEqual(['embeddings (db open)', 'ocr (db open)'])
    expect(db.open).toBe(false)
  })

  it('closes the archive even when a step fails or the OCR stop hangs', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const failing = new Database(':memory:')
    await releaseNativeResources(failing, {
      closeEmbeddings: () => { throw new Error('embed boom') },
      stopOcr: async () => { throw new Error('ocr boom') },
    })
    expect(failing.open).toBe(false)
    expect(errors).toHaveBeenCalledWith('[sync] embeddings close error: embed boom')
    expect(errors).toHaveBeenCalledWith('[sync] OCR worker stop error: ocr boom')

    const hanging = new Database(':memory:')
    await releaseNativeResources(hanging, { closeEmbeddings: () => undefined, stopOcr: () => new Promise<void>(() => undefined), ocrTimeoutMs: 20 })
    expect(hanging.open).toBe(false)
  })

  it('accepts no archive at all (a one-shot command that never opened one), with its own log label', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await releaseNativeResources(null, { label: '[khipu]', closeEmbeddings: () => { throw new Error('embed boom') }, stopOcr: async () => undefined })
    expect(errors).toHaveBeenCalledWith('[khipu] embeddings close error: embed boom')
  })

  it('accepts an archive that is already closed', async () => {
    const db = new Database(':memory:')
    db.close()
    await expect(releaseNativeResources(db, { closeEmbeddings: () => undefined, stopOcr: async () => undefined })).resolves.toBeUndefined()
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
    expect(describeActiveResources([])).toBe('nothing reported, maybe a worker thread')
  })
})
