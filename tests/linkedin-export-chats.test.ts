import { describe, expect, it } from 'vitest'
import { decideChat, type ChatDecision, type StoredChat } from '../src/platforms/linkedin/export/chat-rules'
import { nameKey } from '../src/platforms/linkedin/export/names'
import type { Owner, Participant } from '../src/platforms/linkedin/export/people'
import type { PlannedConversation } from '../src/platforms/linkedin/export/plan'

const SAM = 'linkedin.com/in/sam-sample'

const ownerNamed = (...names: string[]): Owner => ({ profile: SAM, names: new Set(names.map(nameKey)) })
const OWNER = ownerNamed('Sam Sample')

/** A participant with an address made from the name. */
const person = (name: string, wrote = true): Participant =>
  ({ profile: `linkedin.com/in/${nameKey(name).replace(/\W+/g, '-')}`, name, wrote })
const SELF: Participant = { profile: SAM, name: 'Sam Sample', wrote: true }
const JANE = person('Jane Example')
const ALEX = person('Alex Test')
const CLOSED: Participant = { profile: null, name: null, wrote: true }

interface Case {
  participants?: readonly Participant[]
  owner?: Owner | null
  stored?: string | StoredChat | null
  title?: string | null
  ownerRecipientText?: string | null
}

/** Sam and Jane, who both wrote, in a new chat without a title. A stored name alone is of a private chat. */
function decide({ participants = [SELF, JANE], owner = OWNER, stored = null, title = null, ownerRecipientText = null }: Case): ChatDecision {
  const conv: PlannedConversation = { externalId: '2-c3ludGhldGlj', title, participants, ownerRecipientText, messages: [] }
  return decideChat(conv, owner, typeof stored === 'string' ? { id: 7, name: stored, type: 'private' } : stored)
}
const nameOf = (values: Case): string => decide(values).name
const typeOf = (values: Case): string => decide(values).type

describe('type of a chat', () => {
  it.each<[string, Participant[], string]>([
    ['one other', [SELF, JANE], 'private'],
    ['two others', [SELF, JANE, ALEX], 'group'],
    ['a person and closed accounts', [SELF, JANE, CLOSED], 'group'],
    ['nobody else', [SELF], 'private'],
    ['nobody at all', [], 'private'],
    ['one other, the owner absent', [JANE], 'private'],
    ['two others, the owner absent', [JANE, ALEX], 'group'],
  ])('counts the others when the owner is known: %s', (_case, participants, type) => {
    expect(typeOf({ participants })).toBe(type)
  })

  it.each<[number, Participant[], string]>([
    [0, [], 'private'],
    [1, [JANE], 'private'],
    [2, [SELF, JANE], 'private'],
    [3, [SELF, JANE, ALEX], 'group'],
  ])('counts one participant fewer when the owner is unknown: %i', (_count, participants, type) => {
    expect(typeOf({ participants, owner: null })).toBe(type)
  })

  it('keeps a stored group a group', () => {
    expect(typeOf({ stored: { id: 7, name: 'Jane Example', type: 'group' } })).toBe('group')
  })

  it.each(['private', 'user', 'channel'] as const)('decides again for a stored %s chat', (type) => {
    const stored: StoredChat = { id: 7, name: 'Jane Example', type }
    expect(typeOf({ stored })).toBe('private')
    expect(typeOf({ stored, participants: [SELF, JANE, ALEX] })).toBe('group')
  })
})

describe('name of a chat, by line of the name table', () => {
  it.each(['private', 'group', 'user', 'channel'] as const)(
    'line 1: owner unknown, a stored %s chat stays as it is, also with a title', (type) => {
      const stored: StoredChat = { id: 7, name: 'Example, Jane, MBA', type }
      const participants = [SELF, JANE, ALEX]
      expect(decide({ owner: null, stored, participants, title: 'Project' })).toEqual({ name: stored.name, type })
    })

  it('line 2: the title, for a known and an unknown owner', () => {
    const title = 'Lunch, Friday'
    expect(nameOf({ title, owner: null })).toBe(title)
    expect(nameOf({ title })).toBe(title)
    expect(nameOf({ title, stored: 'Jane Example' })).toBe(title)
    expect(nameOf({ title, participants: [SELF, person('Jane Example', false)], ownerRecipientText: 'Jane' })).toBe(title)
  })

  it('line 3: owner unknown, the known names of all participants in their order', () => {
    const participants = [person('Example, Jane, MBA'), CLOSED, SELF]
    expect(nameOf({ owner: null, participants })).toBe('Example, Jane, MBA, Sam Sample')
  })

  it.each<[string, Participant[]]>([['a closed account', [CLOSED]], ['nobody', []]])(
    'line 3: owner unknown and no known name: %s', (_case, participants) => {
      expect(nameOf({ owner: null, participants })).toBe('LinkedIn Member')
    })

  describe('line 4: the recipient text when no other participant wrote', () => {
    const silent = [SELF, person('Jane Example', false), person('Alex Test', false)]

    it('is used whole, before the names of the others and a stored name', () => {
      const ownerRecipientText = 'Example, Jane, MBA, Alex Test'
      expect(nameOf({ participants: silent, ownerRecipientText })).toBe(ownerRecipientText)
      expect(nameOf({ participants: silent, ownerRecipientText, stored: 'Old name' })).toBe(ownerRecipientText)
    })

    it('does not replace a stored name once it lists a closed account', () => {
      const ownerRecipientText = 'LinkedIn Member,Alex Test'
      const participants = [SELF, person('Alex Test', false), { ...CLOSED, wrote: false }]
      expect(nameOf({ participants, ownerRecipientText, stored: 'Jane Example,Alex Test' })).toBe('Jane Example,Alex Test')
      expect(nameOf({ participants, ownerRecipientText })).toBe(ownerRecipientText)
      for (const stored of ['LinkedIn Member', 'LinkedIn Member,LinkedIn Member', 'Alex Test,LinkedIn Member']) {
        expect(nameOf({ participants, ownerRecipientText, stored })).toBe(ownerRecipientText)
      }
      expect(nameOf({ participants, ownerRecipientText, stored: 'Alex Test, Sam Sample' })).toBe(ownerRecipientText)
    })

    it('keeps a stored name when it lists a closed account and somebody else wrote', () => {
      const values: Case = { participants: [SELF, ALEX], ownerRecipientText: 'Alex Test,LinkedIn Member' }
      expect(nameOf({ ...values, stored: 'Alex Test, Jane Example' })).toBe('Alex Test, Jane Example')
      expect(nameOf(values)).toBe('Alex Test')
    })

    it('is used when there is no other participant', () => {
      expect(nameOf({ participants: [SELF], ownerRecipientText: 'Jane Example' })).toBe('Jane Example')
    })

    it.each([null, '', '  ', 'LinkedIn Member', ' linkedin  MEMBER '])('is not used when it is %j', (ownerRecipientText) => {
      expect(nameOf({ participants: silent, ownerRecipientText })).toBe('Jane Example, Alex Test')
    })

    it('is not used when one other participant wrote', () => {
      const participants = [SELF, person('Jane Example', false), ALEX]
      expect(nameOf({ participants, ownerRecipientText: 'Jane Example' })).toBe('Jane Example, Alex Test')
    })
  })

  it('line 5: the names of the others when all have one, before a stored name', () => {
    const participants = [person('Example, Jane, MBA'), SELF, ALEX]
    expect(nameOf({ participants })).toBe('Example, Jane, MBA, Alex Test')
    expect(nameOf({ participants, stored: 'Old name' })).toBe('Example, Jane, MBA, Alex Test')
  })

  it('line 5: everybody is an other when the owner takes no part', () => {
    expect(nameOf({ participants: [ALEX, JANE] })).toBe('Alex Test, Jane Example')
  })

  it.each<[string, Participant[]]>([
    ['an other has no name', [SELF, JANE, CLOSED]],
    ['the only other has no name', [SELF, CLOSED]],
    ['there is no other', [SELF]],
  ])('line 6: the stored name when %s', (_case, participants) => {
    expect(nameOf({ participants, stored: 'Example, Alex, MBA' })).toBe('Example, Alex, MBA')
  })

  it('line 6: a stored name with a closed account among its names is kept', () => {
    const stored = 'Jane Example, LinkedIn Member'
    expect(nameOf({ participants: [SELF, CLOSED], stored })).toBe(stored)
  })

  it.each([null, 'LinkedIn Member', 'linkedin member', '', '  ', 'Sam Sample, Old Name'])(
    'line 7: the known names of the others when the stored name is %j', (stored) => {
      const participants = [person('Example, Jane, MBA'), CLOSED, SELF, ALEX]
      expect(nameOf({ participants, stored })).toBe('Example, Jane, MBA, Alex Test')
    })

  it.each<[string, Participant[]]>([['a closed account', [SELF, CLOSED]], ['nobody', [SELF]]])(
    'line 7: no known name: %s', (_case, participants) => {
      expect(nameOf({ participants })).toBe('LinkedIn Member')
    })

  it('never shows an identifier', () => {
    const participants: Participant[] = [SELF, { profile: 'linkedin.com/in/no-name', name: null, wrote: true }]
    expect(nameOf({ participants })).toBe('LinkedIn Member')
    expect(nameOf({ participants: participants.slice(1), owner: null })).toBe('LinkedIn Member')
  })
})

describe('a stored name that lists the owner', () => {
  /** Whether the stored name is given up; the only other is a closed account, so nothing else gives a name. */
  function replaced(stored: string, owner: Owner = OWNER): boolean {
    const name = nameOf({ participants: [SELF, CLOSED], stored, owner })
    expect([stored, 'LinkedIn Member']).toContain(name)
    return name !== stored
  }

  it.each([
    'Sam Sample', 'Sam Sample, Jane Example', 'Jane Example, Sam Sample, Alex Test', 'Example, Jane, Sam Sample',
    ' SAM  sample, Jane Example',
  ])('is replaced: %j', (stored) => {
    expect(replaced(stored)).toBe(true)
  })

  it.each([
    'Sam Samples', 'Sam Samples, Jane Example', 'Adam Sam Sample', 'Jane Example, Sam Sample Jr', 'Sam', 'Sample, Sam',
  ])('is kept when the owner is only a part of another name: %j', (stored) => {
    expect(replaced(stored)).toBe(false)
  })

  it('does not find a short name inside a longer one', () => {
    expect(replaced('Joann, Anna', ownerNamed('Ann'))).toBe(false)
    expect(replaced('Joann, Ann', ownerNamed('Ann'))).toBe(true)
  })

  it('finds an owner name that holds a comma', () => {
    const owner = ownerNamed('Sample, Sam, MBA')
    expect(replaced('Jane Example, Sample, Sam, MBA', owner)).toBe(true)
    expect(replaced('Sample, Sam', owner)).toBe(false)
  })

  it('finds any of the names of the owner', () => {
    const owner = ownerNamed('Sam Sample', 'Samuel Sample')
    expect(replaced('Jane Example, Samuel Sample', owner)).toBe(true)
  })

  it('takes characters of regular expressions as they are', () => {
    expect(replaced('Jane Example, Sam (S.) Sample+', ownerNamed('Sam (S.) Sample+'))).toBe(true)
    expect(replaced('Sam Sample', ownerNamed('S.m .*'))).toBe(false)
  })

  it('ignores letter case and the Unicode form', () => {
    expect(replaced('Jane Example, ZOE\u0308 SAMPLE', ownerNamed('Zo\u00eb Sample'))).toBe(true)
  })

  it('is never found for an owner without names', () => {
    expect(replaced('Jane Example, Sam Sample', ownerNamed())).toBe(false)
  })
})

describe('a chat stored while the owner was unknown', () => {
  it('gets the name of the other once the owner is known', () => {
    const { name } = decide({ owner: null })
    expect(name).toBe('Sam Sample, Jane Example')
    expect(decide({ stored: name })).toEqual({ name: 'Jane Example', type: 'private' })
  })

  it('loses the name of the owner when the only other is a closed account', () => {
    const participants = [SELF, CLOSED]
    const { name } = decide({ owner: null, participants })
    expect(name).toBe('Sam Sample')
    expect(nameOf({ participants, stored: name })).toBe('LinkedIn Member')
  })

  it('gets the known names of the others when one of them has no name', () => {
    const participants = [SELF, JANE, CLOSED]
    const { name } = decide({ owner: null, participants })
    expect(nameOf({ participants, stored: name })).toBe('Jane Example')
  })
})
