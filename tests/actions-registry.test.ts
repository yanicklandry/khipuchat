import { afterEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import { createRegistrySource, enabledActions, getSharedRegistry, resetSharedRegistryForTests } from '../src/actions/registry'
import { configText, rawAction, registryFor, testSettings, writeConfig } from './fixtures/actions-fixtures'

afterEach(() => { resetSharedRegistryForTests() })

/** Rewrites the file and moves its mtime so the change is visible even within one millisecond. */
function rewrite(file: string, text: string, bump: number): void {
  fs.writeFileSync(file, text)
  const t = new Date(Date.now() + bump * 1000)
  fs.utimesSync(file, t, t)
}

describe('registry source (Req 1.8 to 1.11)', () => {
  it('loads lazily and picks up a change on the next read without restart', () => {
    const log: string[] = []
    const reg = registryFor([rawAction()], {}, log)
    const first = reg.current()
    expect(first.actions.map((a) => a.id)).toEqual(['example-report'])
    rewrite(reg.file, configText([rawAction(), rawAction({ id: 'second' })]), 5)
    const second = reg.current()
    expect(second.actions.map((a) => a.id)).toEqual(['example-report', 'second'])
    expect(second.fingerprint).not.toBe(first.fingerprint)
    expect(reg.current()).toBe(second)
  })

  it('keeps the last valid version with one log line per failed change', () => {
    const log: string[] = []
    const reg = registryFor([rawAction()], {}, log)
    const good = reg.current()
    rewrite(reg.file, '{ broken', 5)
    expect(reg.current()).toBe(good)
    expect(reg.current()).toBe(good)
    expect(log.filter((l) => l.includes('reload failed'))).toHaveLength(1)
    expect(log.join('\n')).toContain(`keeping version ${good.fingerprint ?? ''}`)
    fs.unlinkSync(reg.file)
    expect(reg.current()).toBe(good)
    expect(log.filter((l) => l.includes('reload failed'))).toHaveLength(2)
    expect(log.at(-1)).toMatch(/file missing/)
  })

  it('logs each problem once and stays empty when the first load is invalid', () => {
    const log: string[] = []
    const reg = registryFor([rawAction({ command: 'relative' })], {}, log)
    expect(reg.current().fingerprint).toBeNull()
    expect(reg.current().actions).toEqual([])
    expect(log).toEqual(['[actions] config problem: action example-report: command: command must be an absolute path'])
  })

  it('lists disabled actions in the snapshot but not among the enabled ones', () => {
    const reg = registryFor([rawAction(), rawAction({ id: 'off', enabled: false })])
    const snap = reg.current()
    expect(snap.get('off')?.enabled).toBe(false)
    expect(enabledActions(snap).map((a) => a.id)).toEqual(['example-report'])
  })

  it('is empty when the feature is switched off or the file is missing', () => {
    const file = writeConfig()
    expect(createRegistrySource(testSettings({ configPath: file, disabled: true })).current().actions).toEqual([])
    expect(createRegistrySource(testSettings({ configPath: `${file}.missing` })).current().fingerprint).toBeNull()
  })

  it('shares one source per settings, built only from the env given', () => {
    const file = writeConfig()
    const env = { KHIPU_ACTIONS_CONFIG: file }
    expect(getSharedRegistry(env)).toBe(getSharedRegistry({ ...env }))
    expect(getSharedRegistry(env).current().actions).toHaveLength(1)
    expect(getSharedRegistry({ KHIPU_ACTIONS_CONFIG: `${file}.other` })).not.toBe(getSharedRegistry(env))
  })
})
