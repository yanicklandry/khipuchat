import { describe, it, expect } from 'vitest'
import { isDirectToMe, matchMessage, mentionsMe } from '../src/triage/rules-match'
import type { ChatInfo, MatchInput } from '../src/triage/types'
import { EXPEDITION_RULES, ruleSet } from './fixtures/triage-fixtures'

const CHAT: ChatInfo = { id: 7, external_id: 'C08EXP', name: '08-expedition', type: 'channel', platform: 'slack', account: 'work' }

function input(text: string | null, over: { chat?: Partial<ChatInfo>; msg?: Partial<MatchInput['message']> } = {}): MatchInput {
  return {
    message: { text, ocr_text: null, sender_id: 'U0SENDER', sender_name: 'Sam Sender', is_sender: 0, type: 'text', ...over.msg },
    chat: { ...CHAT, ...over.chat },
  }
}

const one = (match: Record<string, unknown>) => ruleSet({ rules: [{ id: 'r', match, policy: 'always-notify' }] })
const hits = (match: Record<string, unknown>, i: MatchInput): boolean => matchMessage(one(match), i).rule?.id === 'r'

describe('matchMessage conditions (Req 3.1 to 3.5)', () => {
  it.each([
    [{ platform: 'slack' }, true], [{ platform: ['telegram', 'slack'] }, true], [{ platform: 'telegram' }, false],
    [{ account: 'WORK' }, true], [{ account: 'home' }, false],
    [{ chat: '#08-Expedition' }, true], [{ chat: '08-expedition' }, true], [{ chat: 'C08EXP' }, true],
    [{ chat: 'id:7' }, true], [{ chat: 'id:8' }, false], [{ chat: ['other', 'id:7'] }, true], [{ chat: 'c08exp' }, false],
    [{ chat_type: 'channel' }, true], [{ chat_type: 'group' }, false],
    [{ sender: 'sam sender' }, true], [{ sender: 'U0SENDER' }, true], [{ sender: 'u0sender' }, false], [{ sender: 'Other' }, false],
    [{ keywords: 'TRANSACTION' }, true], [{ keywords: ['nope', 'posted'] }, true], [{ keywords: 'invoice' }, false],
    [{ regex: 'T-\\d+' }, true], [{ regex: '^posted' }, false],
  ])('%j alone => %s', (match, expected) => {
    expect(hits(match, input('New transaction T-123 posted'))).toBe(expected)
  })

  it('requires every condition (AND) and any value within one (OR)', () => {
    expect(hits({ platform: 'slack', keywords: ['nope', 'transaction'] }, input('transaction'))).toBe(true)
    expect(hits({ platform: 'slack', keywords: 'invoice' }, input('transaction'))).toBe(false)
    expect(hits({ platform: 'telegram', keywords: 'transaction' }, input('transaction'))).toBe(false)
  })

  it('treats an empty match as matching every message', () => {
    expect(hits({}, input(null))).toBe(true)
  })

  it('matches keywords and regex against OCR text too', () => {
    const i = input('see image', { msg: { ocr_text: 'Receipt T-555' } })
    expect(hits({ keywords: 'receipt' }, i)).toBe(true)
    expect(hits({ regex: 'T-555' }, i)).toBe(true)
  })

  it('caps searchable text at 10 000 characters', () => {
    expect(hits({ keywords: 'needle' }, input(`${'x'.repeat(10_000)}needle`))).toBe(false)
  })
})

describe('matchMessage order and results (Req 3.6, 3.10)', () => {
  const set = ruleSet({ ...EXPEDITION_RULES, default_policy: 'llm', default_urgency: 'low' })

  it('returns the first matching rule with captures and resolved fields', () => {
    const r = matchMessage(set, input('New transaction T-123 at lunch'))
    expect(r.rule?.id).toBe('expedition-transactions')
    expect(r).toMatchObject({ policy: 'llm', routing: 'any', on_failure: 'notify', urgency: 'high', captures: { tx: 'T-123' } })
  })

  it('falls through to a later rule', () => {
    const r = matchMessage(set, input('lunch?', { chat: { name: 'random', external_id: 'C9' } }))
    expect(r.rule?.id).toBe('noise')
    expect(r.urgency).toBe('normal')
  })

  it('applies the default policy when nothing matches', () => {
    const r = matchMessage(set, input('hello', { chat: { name: 'random', external_id: 'C9' } }))
    expect(r).toEqual({ rule: null, policy: 'llm', routing: 'any', on_failure: 'skip', urgency: 'low', captures: {} })
  })
})

describe('direct messages and mentions (Req 3.7, 3.8)', () => {
  const identity = { names: ['me-user'], ids: ['U0ME'] }

  it('detects a direct message to the user', () => {
    expect(isDirectToMe(input('hi', { chat: { type: 'user' } }))).toBe(true)
    expect(isDirectToMe(input('hi', { chat: { type: 'user' }, msg: { is_sender: 1 } }))).toBe(false)
    expect(isDirectToMe(input('hi', { chat: { type: 'group' } }))).toBe(false)
    expect(hits({ dm_to_me: true }, input('hi', { chat: { type: 'user' } }))).toBe(true)
    expect(hits({ dm_to_me: false }, input('hi', { chat: { type: 'user' } }))).toBe(false)
    // Slack, iMessage, WhatsApp, Signal, Discord, Facebook and Zalo store one-to-one chats as 'private'
    expect(isDirectToMe(input('hi', { chat: { type: 'private' } }))).toBe(true)
    expect(hits({ dm_to_me: true }, input('hi', { chat: { type: 'private' } }))).toBe(true)
    expect(isDirectToMe(input('hi', { chat: { type: 'channel' } }))).toBe(false)
  })

  it('detects mentions by @name and by platform id', () => {
    expect(mentionsMe('hey @Me-User can you look', identity)).toBe(true)
    expect(mentionsMe('ping <@U0ME>', identity)).toBe(true)
    expect(mentionsMe('ping @U0ME', identity)).toBe(true)
    expect(mentionsMe('email me-user@example.com', identity)).toBe(false)
    expect(mentionsMe('@me-user2 hi', identity)).toBe(false)
    expect(mentionsMe('no mention here', identity)).toBe(false)
    const set = ruleSet({ identity: { names: 'me-user' }, rules: [{ id: 'r', match: { mention: true }, policy: 'llm' }] })
    expect(matchMessage(set, input('cc @me-user')).rule?.id).toBe('r')
  })
})
