import { describe, it, expect } from 'vitest'
import {
  EMPTY_ACTION_CATALOG, defaultActionCatalog, snapshotCatalog, type ActionCatalog, type ActionDescriptor,
} from '../src/triage/action-catalog'
import { resolveRuleAction } from '../src/triage/action-mapping'
import { ADV_REPORT, OPEN_CHAT, fakeCatalog } from './fixtures/triage-fixtures'

const catalogOf = (list: readonly unknown[]): ActionCatalog => ({ listActions: () => list as readonly ActionDescriptor[] })

describe('action catalog (Req 6.7, 8.6)', () => {
  it('has a permanently empty default', () => {
    expect(defaultActionCatalog()).toBe(EMPTY_ACTION_CATALOG)
    expect(defaultActionCatalog().listActions()).toEqual([])
    expect(snapshotCatalog(defaultActionCatalog())).toEqual({ actions: [], problems: [] })
  })

  it('keeps valid descriptors in order', () => {
    expect(snapshotCatalog(fakeCatalog([ADV_REPORT, OPEN_CHAT]))).toEqual({ actions: [ADV_REPORT, OPEN_CHAT], problems: [] })
  })

  it('drops each invalid descriptor kind with a problem', () => {
    const snap = snapshotCatalog(catalogOf([
      ADV_REPORT,
      { ...OPEN_CHAT, id: 'Bad Id' },
      { ...ADV_REPORT },
      { ...OPEN_CHAT, id: 'empty-desc', description: '  ' },
      { ...OPEN_CHAT, id: 'array-root', params_schema: { type: 'array' } },
      null,
    ]))
    expect(snap.actions).toEqual([ADV_REPORT])
    expect(snap.problems).toHaveLength(5)
    expect(snap.problems.join('\n')).toMatch(/invalid/)
    expect(snap.problems.join('\n')).toMatch(/listed twice/)
    expect(snap.problems.join('\n')).toMatch(/description/)
    expect(snap.problems.join('\n')).toMatch(/not an object schema/)
  })

  it('survives a throwing catalog', () => {
    const snap = snapshotCatalog({ listActions: () => { throw new Error('registry offline') } })
    expect(snap).toEqual({ actions: [], problems: ['action catalog could not be read: registry offline'] })
  })
})

describe('resolveRuleAction (Req 4.4 to 4.6)', () => {
  const snap = snapshotCatalog(fakeCatalog([ADV_REPORT, OPEN_CHAT]))
  const vars = { captures: { tx: 'T-123' }, message_id: 41, chat_id: 7 }

  it('substitutes captures and built-ins recursively in arrays and objects', () => {
    const r = resolveRuleAction({
      id: 'adv-report',
      params: { transaction: '${tx}', refs: ['m${message_id}', { chat: '${chat_id}', n: 3, keep: null }], flag: true },
    }, vars, snap)
    expect(r).toEqual({ ok: true, action: { id: 'adv-report', params: { transaction: 'T-123', refs: ['m41', { chat: '7', n: 3, keep: null }], flag: true } } })
  })

  it('notes a missing capture instead of suggesting an action', () => {
    const r = resolveRuleAction({ id: 'adv-report', params: { transaction: '${tx}', other: '${amount}' } }, vars, snap)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.note).toMatch(/\$\{amount\}/)
  })

  it('notes an action id that is not in the catalog', () => {
    const r = resolveRuleAction({ id: 'wire-money', params: {} }, vars, snap)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.note).toMatch(/"wire-money" is not in the available action list/)
  })
})
