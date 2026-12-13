import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import {
  DAEMON_SERVICES, runSinglePass, SERVICE_SHUTDOWN_DEADLINE_MS, SINGLE_PASS_SERVICE_BOUND_MS,
  startDaemonServices, stopDaemonServices,
  type DaemonService, type DaemonServiceContext, type ServiceHandle, type StartedService,
} from '../src/daemon-services'
import { composeSharedWiring } from '../src/daemon-wiring'
import { staticImports } from './helpers/imports'

const never = (): Promise<void> => new Promise<void>(() => undefined)

let log: string[]
let errors: string[]

function handle(name: string, drain: (timeoutMs: number) => Promise<void> = async () => undefined): ServiceHandle {
  return {
    drain: vi.fn(async (timeoutMs: number) => { log.push(`drain:${name}`); await drain(timeoutMs); log.push(`drained:${name}`) }),
    stop: vi.fn(() => { log.push(`stop:${name}`) }),
  }
}

const started = (...names: string[]): StartedService[] => names.map(name => ({ name, handle: handle(name) }))

beforeEach(() => {
  log = []
  errors = []
  vi.spyOn(console, 'log').mockImplementation((line: string) => { log.push(line) })
  vi.spyOn(console, 'error').mockImplementation((line: string) => { errors.push(line) })
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('registry', () => {
  it('lists event retention first', () => {
    expect(DAEMON_SERVICES[0].name).toBe('event-retention')
  })

  it('fixes the shutdown arithmetic constants', () => {
    expect(SERVICE_SHUTDOWN_DEADLINE_MS).toBe(25_000)
    expect(SINGLE_PASS_SERVICE_BOUND_MS).toBe(120_000)
  })
})

describe('startDaemonServices', () => {
  const db = new Database(':memory:')
  const env = { SOME: 'value' }

  it('starts every service once, in order, with one context holding exactly db, env, mode, shared', () => {
    const contexts: DaemonServiceContext[] = []
    const services: DaemonService[] = ['a', 'b', 'c'].map(name => ({
      name, start: vi.fn((ctx: DaemonServiceContext) => { contexts.push(ctx); log.push(`start:${name}`); return handle(name) }),
    }))
    const result = startDaemonServices({ db, env, mode: 'watch' }, services)
    expect(log).toEqual(['start:a', 'start:b', 'start:c'])
    expect(result.map(s => s.name)).toEqual(['a', 'b', 'c'])
    for (const service of services) expect(service.start).toHaveBeenCalledTimes(1)
    expect(new Set(contexts).size).toBe(1)
    expect(Object.keys(contexts[0]).sort()).toEqual(['db', 'env', 'mode', 'shared'])
    expect(contexts[0]).toMatchObject({ db, env, mode: 'watch' })
    expect(Object.keys(contexts[0].shared).sort()).toEqual(['actionCatalog', 'approvalOffer'])
  })

  it('makes each started service stop only once, even when shutdown and a single pass overlap', async () => {
    const inner = handle('svc')
    const [svc] = startDaemonServices({ db, env: {}, mode: 'once' }, [{ name: 'svc', start: () => inner }])
    await runSinglePass([svc])
    await stopDaemonServices([svc], { drain: false })
    expect(inner.stop).toHaveBeenCalledTimes(1)
    expect(inner.drain).toHaveBeenCalledTimes(1)
  })

  it('skips and logs a declining service and a throwing one, and still starts the rest', () => {
    const services: DaemonService[] = [
      { name: 'quiet', start: () => null },
      { name: 'broken', start: () => { throw new Error('bad config') } },
      { name: 'fine', start: () => handle('fine') },
    ]
    const result = startDaemonServices({ db, env: {}, mode: 'once' }, services)
    expect(result.map(s => s.name)).toEqual(['fine'])
    expect(log).toContain('[services] quiet not started (not configured)')
    expect(errors).toContain('[services] broken failed to start: bad config')
  })
})

describe('stopDaemonServices', () => {
  it('drains then stops every service in reverse order', async () => {
    await stopDaemonServices(started('a', 'b', 'c'))
    expect(log).toEqual([
      'drain:c', 'drained:c', 'stop:c',
      'drain:b', 'drained:b', 'stop:b',
      'drain:a', 'drained:a', 'stop:a',
    ])
  })

  it('bounds two never-resolving drains by ONE deadline, skipping the drain once the budget is spent', async () => {
    vi.useFakeTimers()
    const services: StartedService[] = [
      { name: 'first', handle: handle('first', never) },
      { name: 'second', handle: handle('second', never) },
    ]
    let done = false
    void stopDaemonServices(services).then(() => { done = true })
    await vi.advanceTimersByTimeAsync(SERVICE_SHUTDOWN_DEADLINE_MS - 1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
    expect(services[1].handle.drain).toHaveBeenCalledWith(SERVICE_SHUTDOWN_DEADLINE_MS)
    expect(services[0].handle.drain).not.toHaveBeenCalled()
    expect(services[0].handle.stop).toHaveBeenCalledTimes(1)
    expect(services[1].handle.stop).toHaveBeenCalledTimes(1)
    expect(errors).toContain('[services] second drain error: shutdown deadline reached')
    expect(errors).toContain('[services] first drain skipped: shutdown deadline reached')
  })

  it('gives the next service only the remaining budget', async () => {
    vi.useFakeTimers()
    const tenSeconds = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 10_000))
    const services: StartedService[] = [
      { name: 'consumer', handle: handle('consumer', never) },
      { name: 'producer', handle: handle('producer', tenSeconds) },
    ]
    let done = false
    void stopDaemonServices(services).then(() => { done = true })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(services[0].handle.drain).toHaveBeenCalledWith(15_000)
    await vi.advanceTimersByTimeAsync(14_999)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(done).toBe(true)
    expect(services[0].handle.stop).toHaveBeenCalledTimes(1)
  })

  it('stops without draining when asked (a signal during a --once run)', async () => {
    const services = started('a', 'b')
    await stopDaemonServices(services, { drain: false })
    expect(log).toEqual(['stop:b', 'stop:a'])
    for (const service of services) expect(service.handle.drain).not.toHaveBeenCalled()
  })

  it('logs a throwing or rejecting drain and a throwing stop, never rejects, stops everything', async () => {
    const services: StartedService[] = [
      { name: 'a', handle: { drain: () => { throw new Error('sync drain') }, stop: vi.fn() } },
      { name: 'b', handle: { drain: () => Promise.reject(new Error('async drain')), stop: () => { throw new Error('stop fail') } } },
      { name: 'c', handle: handle('c') },
    ]
    await expect(stopDaemonServices(services)).resolves.toBeUndefined()
    expect(errors).toEqual([
      '[services] b drain error: async drain',
      '[services] b stop error: stop fail',
      '[services] a drain error: sync drain',
    ])
    expect(services[0].handle.stop).toHaveBeenCalledTimes(1)
    expect(log).toContain('stop:c')
  })
})

describe('runSinglePass', () => {
  it('drains forward one at a time with the 120 s bound, then stops in reverse', async () => {
    vi.useFakeTimers()
    const slow = (): Promise<void> => new Promise<void>((resolve) => setTimeout(resolve, 1_000))
    const services: StartedService[] = ['producer', 'consumer', 'actor'].map(name => ({ name, handle: handle(name, slow) }))
    const pass = runSinglePass(services)
    await vi.advanceTimersByTimeAsync(0)
    expect(log).toEqual(['drain:producer'])
    await vi.advanceTimersByTimeAsync(3_000)
    await pass
    expect(log).toEqual([
      'drain:producer', 'drained:producer',
      'drain:consumer', 'drained:consumer',
      'drain:actor', 'drained:actor',
      'stop:actor', 'stop:consumer', 'stop:producer',
    ])
    for (const service of services) expect(service.handle.drain).toHaveBeenCalledWith(SINGLE_PASS_SERVICE_BOUND_MS)
  })

  it('logs and continues past a failing drain and a failing stop, never rejects', async () => {
    const services: StartedService[] = [
      { name: 'bad', handle: { drain: () => Promise.reject(new Error('no')), stop: () => { throw new Error('stuck') } } },
      { name: 'good', handle: handle('good') },
    ]
    await expect(runSinglePass(services)).resolves.toBeUndefined()
    expect(errors).toEqual(['[services] bad drain error: no', '[services] bad stop error: stuck'])
    expect(log).toEqual(['drain:good', 'drained:good', 'stop:good'])
  })
})

describe('daemon-wiring', () => {
  it('composes the action-runner catalog and offer seams, empty when no actions file exists', () => {
    const shared = composeSharedWiring({ KHIPU_ACTIONS_CONFIG: '/nonexistent/khipu.actions.json' })
    expect(Object.keys(shared).sort()).toEqual(['actionCatalog', 'approvalOffer'])
    expect(shared.actionCatalog?.listActions()).toEqual([])
    expect(shared.approvalOffer?.offer({ id: 'x', params: {} }, 1)).toBe(false)
  })

  it('imports only types and composition functions, never a service runtime or the archive', () => {
    const forbidden = /(daemon-services|watch-events|event-bus|event-signal|ingest-context|^\.\/db$|service|watch)/
    for (const imp of staticImports('src/daemon-wiring.ts')) {
      if (imp.typeOnly) continue
      expect(forbidden.test(imp.from), `runtime import ${imp.from}`).toBe(false)
      expect(/compose|seams/.test(imp.from), `runtime import ${imp.from} is not a composition module`).toBe(true)
    }
  })
})
