import { describe, expect, it } from 'vitest'
import { nameKey } from '../src/platforms/linkedin/export/names'
import { findOwner, type OwnerResult } from '../src/platforms/linkedin/export/owner'
import {
  indexProfiles, participantsOf, type Owner, type Participant, type ProfileIndex,
} from '../src/platforms/linkedin/export/people'
import { readMessages, type ExportRow } from '../src/platforms/linkedin/export/rows'
import { MESSAGE_COLUMNS, messagesCsv } from './helpers/linkedin-export'

const SAM = 'linkedin.com/in/sam-sample'
const JANE = 'linkedin.com/in/jane-example'
const ALEX = 'linkedin.com/in/alex-invented'

/** Sam Sample, the member in these tests. */
const OWNER: Owner = { profile: SAM, names: new Set([nameKey('Sam Sample')]) }

/** A row of conversation c1 in which nobody has a name or an address yet. */
function row(values: Partial<ExportRow>): ExportRow {
  return {
    conversationId: 'c1', title: null, senderName: null, senderProfile: null, recipientText: null,
    recipientProfiles: [], timestamp: 100, subject: '', content: 'Hello', hasAttachment: false, draft: false,
    ...values,
  }
}

const fromSam = (values: Partial<ExportRow> = {}): ExportRow =>
  row({ senderName: 'Sam Sample', senderProfile: SAM, ...values })
const toSam = (values: Partial<ExportRow> = {}): ExportRow =>
  row({ recipientText: 'Sam Sample', recipientProfiles: [SAM], ...values })
const toJane = (values: Partial<ExportRow> = {}): ExportRow =>
  fromSam({ recipientText: 'Jane Example', recipientProfiles: [JANE], ...values })

const people = (rows: readonly ExportRow[], owner: Owner | null = OWNER, input = rows): readonly Participant[] =>
  participantsOf(rows, indexProfiles(input), owner)
const names = (rows: readonly ExportRow[], owner: Owner | null = OWNER): Array<string | null> =>
  people(rows, owner).map((person) => person.name)

const SAM_WROTE: Participant = { profile: SAM, name: 'Sam Sample', wrote: true }
const CLOSED_WROTE: Participant = { profile: null, name: null, wrote: true }
const CLOSED_SILENT: Participant = { profile: null, name: null, wrote: false }

describe('indexProfiles', () => {
  it('collects the names, display name and conversations of senders and recipients', () => {
    const index = indexProfiles([
      toJane({ conversationId: 'c1' }),
      fromSam({ conversationId: 'c2', recipientText: 'Jane Example, Alex Invented', recipientProfiles: [JANE, ALEX] }),
      toSam({ conversationId: 'c3', senderName: 'Jane Example-Smith', senderProfile: JANE }),
    ])
    expect([...index.keys()].sort()).toEqual([ALEX, JANE, SAM])
    expect(index.get(SAM)).toEqual({
      names: new Set(['sam sample']), displayName: 'Sam Sample', conversations: new Set(['c1', 'c2', 'c3']), received: true,
    })
    expect(index.get(JANE)).toEqual({
      names: new Set(['jane example', 'jane example-smith']),
      displayName: 'Jane Example-Smith',
      conversations: new Set(['c1', 'c2', 'c3']),
      received: true,
    })
    expect(index.get(ALEX)).toEqual({ names: new Set(), displayName: null, conversations: new Set(['c2']), received: true })
  })

  it('is empty without rows', () => {
    expect(indexProfiles([]).size).toBe(0)
  })

  it('uses skipped rows as evidence: without a readable date, and without any text', () => {
    const index = indexProfiles([
      row({ senderName: 'Jane Example', senderProfile: JANE, timestamp: null, conversationId: 'c1' }),
      row({ senderName: 'Alex Invented', senderProfile: ALEX, content: '', conversationId: 'c2' }),
    ])
    expect(index.get(JANE)).toMatchObject({ displayName: 'Jane Example', conversations: new Set(['c1']) })
    expect(index.get(ALEX)).toMatchObject({ displayName: 'Alex Invented', conversations: new Set(['c2']) })
  })

  it.each([
    ['a draft', { draft: true }],
    ['a row without a conversation id', { conversationId: '' }],
  ])('ignores %s', (_kind, values) => {
    expect(indexProfiles([toJane(values)]).size).toBe(0)
    const index = indexProfiles([
      toJane(),
      toSam({ senderName: 'Other Name', senderProfile: JANE, timestamp: 900, ...values }),
    ])
    expect(index.get(JANE)).toMatchObject({ names: new Set(['jane example']), displayName: 'Jane Example' })
  })

  describe('display name', () => {
    const own = (senderName: string | null, timestamp: number | null): ExportRow =>
      toSam({ senderName, senderProfile: JANE, timestamp })
    const shown = (rows: ExportRow[]): string | null | undefined => indexProfiles(rows).get(JANE)?.displayName

    it('comes from the newest own row, wherever that row is in the input', () => {
      expect(shown([own('Old', 1), own('New', 3), own('Middle', 2)])).toBe('New')
    })

    it('takes the first row of the input when times are equal', () => {
      expect(shown([own('First', 5), own('Second', 5)])).toBe('First')
      expect(shown([own('First', null), own('Second', null)])).toBe('First')
    })

    it('takes an unreadable date as older than any readable one', () => {
      expect(shown([own('Undated', null), own('Before 1970', -5)])).toBe('Before 1970')
      expect(shown([own('Dated', 0), own('Undated', null)])).toBe('Dated')
    })

    it('prefers an own row to a newer recipient text', () => {
      expect(shown([own('Own', 1), toJane({ recipientText: 'As recipient', timestamp: 9 })])).toBe('Own')
    })

    it.each([[null], ['LinkedIn Member'], [' linkedin  MEMBER ']])(
      'uses the newest recipient text when the newest own row says %j', (senderName) => {
        expect(shown([
          own(senderName, 9),
          toJane({ recipientText: 'Older', timestamp: 1 }),
          toJane({ recipientText: 'Newer', timestamp: 2 }),
        ])).toBe('Newer')
      })

    it.each([[null], ['LinkedIn Member']])(
      'never comes from an older own row when the newest own row says %j', (senderName) => {
        const rows = [own('Older own', 1), own(senderName, 9)]
        expect(shown([...rows, toJane({ recipientText: 'As recipient', timestamp: 5 })])).toBe('As recipient')
        expect(shown(rows)).toBeNull()
      })

    it('is trimmed but otherwise as in the file, and compared by name key', () => {
      const index = indexProfiles([own('  Jane  EXAMPLE ', 1)])
      expect(index.get(JANE)).toMatchObject({ names: new Set(['jane example']), displayName: 'Jane  EXAMPLE' })
    })
  })

  describe('recipient text as a name', () => {
    const info = (recipientText: string | null, recipientProfiles = [JANE]) =>
      indexProfiles([fromSam({ recipientText, recipientProfiles })]).get(JANE)

    it('uses the whole text, commas included', () => {
      expect(info('Jane Example, PhD')).toMatchObject({
        names: new Set(['jane example, phd']), displayName: 'Jane Example, PhD',
      })
    })

    it.each([
      ['two addresses', 'Jane Example, Alex Invented', [JANE, ALEX]],
      ['one address given twice', 'Jane Example, Jane Example-Smith', [JANE, JANE]],
      ['no text', null, [JANE]],
      ['only a closed account', 'LinkedIn Member', [JANE]],
    ])('uses nothing with %s', (_case, text, profiles) => {
      expect(info(text, profiles)).toEqual({ names: new Set(), displayName: null, conversations: new Set(['c1']), received: true })
    })

    it.each([
      ['LinkedIn Member, Jane Example'],
      ['Jane Example, LinkedIn Member'],
      ['Jane Example,LinkedIn Member'],
      ['LinkedIn Member,Jane Example'],
      ['Jane Example, LinkedIn Member, PhD'],
      ['Jane Example,linkedin  MEMBER ,PhD'],
    ])('refuses a text that lists a closed account: %s', (text) => {
      expect(info(text)).toMatchObject({ names: new Set(), displayName: null })
      const index = indexProfiles([
        toJane({ recipientText: text, timestamp: 9 }), toJane({ recipientText: 'Jane Example', timestamp: 1 }),
      ])
      expect(index.get(JANE)).toMatchObject({ names: new Set(['jane example']), displayName: 'Jane Example' })
    })

    it.each([
      ['LinkedIn Members Club'], ['Jane, LinkedIn Membership Lead'], ['Jane, a LinkedIn Member'], ['MyLinkedIn Member, Jane'],
    ])('keeps a name that only contains those letters: %s', (text) => {
      expect(info(text)).toMatchObject({ names: new Set([nameKey(text)]), displayName: text })
    })
  })

  it('reads each of 100,000 rows only a few times', () => {
    const counts = { reads: 0 }
    const rows = Array.from({ length: 100_000 }, (_, i) => {
      const values = toJane({ conversationId: `c${i % 5000}`, timestamp: i })
      return Object.defineProperty(values, 'conversationId', {
        get: () => { counts.reads++; return `c${i % 5000}` },
      })
    })
    expect(indexProfiles(rows).get(JANE)?.conversations.size).toBe(5000)
    expect(counts.reads).toBeLessThanOrEqual(5 * rows.length)
  })
})

describe('participantsOf', () => {
  it('has nobody without rows', () => {
    expect(people([])).toEqual([])
  })

  describe('step 1: profile addresses', () => {
    it('lists each address once, the owner included, as sender or as recipient', () => {
      expect(people([
        toSam({ senderName: 'Jane Example', senderProfile: JANE, timestamp: 2 }),
        fromSam({ recipientText: 'Jane Example, Alex', recipientProfiles: [JANE, ALEX, JANE], timestamp: 1 }),
      ])).toEqual([
        SAM_WROTE,
        { profile: JANE, name: 'Jane Example', wrote: true },
        { profile: ALEX, name: null, wrote: false },
      ])
    })

    it('shows a participant who changed name once, with the newest name of this conversation', () => {
      const here = [
        toSam({ senderName: 'Jane Example', senderProfile: JANE, timestamp: 1 }),
        toSam({ senderName: 'Jane Example-Smith', senderProfile: JANE, timestamp: 2 }),
      ]
      const elsewhere = toSam({ conversationId: 'c2', senderName: 'Jane Smith', senderProfile: JANE, timestamp: 3 })
      expect(people(here, OWNER, [...here, elsewhere])).toEqual([
        { profile: JANE, name: 'Jane Example-Smith', wrote: true },
        { profile: SAM, name: 'Sam Sample', wrote: false },
      ])
    })

    it('uses the display name for a person who did not write here, or wrote without a usable name', () => {
      const elsewhere = toSam({ conversationId: 'c2', senderName: 'Jane Smith', senderProfile: JANE, timestamp: 300 })
      const silent = [toJane()]
      expect(people(silent, OWNER, [...silent, elsewhere])[1])
        .toEqual({ profile: JANE, name: 'Jane Smith', wrote: false })
      const nameless = [toSam({ senderProfile: JANE })]
      expect(people(nameless, OWNER, [...nameless, elsewhere])[0])
        .toEqual({ profile: JANE, name: 'Jane Smith', wrote: true })
    })

    it.each([[null], ['LinkedIn Member']])(
      'uses the display name, not an older name of this conversation, when the newest row here says %j', (senderName) => {
        const here = [
          toSam({ senderName: 'Jane Example', senderProfile: JANE, timestamp: 1 }),
          toSam({ senderName, senderProfile: JANE, timestamp: 2 }),
        ]
        const elsewhere = toSam({ conversationId: 'c2', senderName: 'Jane Smith', senderProfile: JANE, timestamp: 3 })
        expect(people(here, OWNER, [...here, elsewhere])[0]).toEqual({ profile: JANE, name: 'Jane Smith', wrote: true })
      })

    it('counts a person whose only own rows are skipped rows as someone who wrote', () => {
      const skipped = { senderName: 'Jane Example', senderProfile: JANE }
      expect(people([toSam({ ...skipped, timestamp: null })])[0].wrote).toBe(true)
      expect(people([toSam({ ...skipped, content: '' })])[0].wrote).toBe(true)
    })
  })

  describe('step 2: closed accounts', () => {
    it('counts all of them together as one, whether blank or LinkedIn Member', () => {
      expect(people([
        toSam({ senderName: 'LinkedIn Member', timestamp: 1 }),
        toSam({ senderName: null, timestamp: 2 }),
        toSam({ senderName: ' linkedin member ', timestamp: 3 }),
      ])).toEqual([CLOSED_WROTE, { ...SAM_WROTE, wrote: false }])
    })

    it('keeps an address apart from them, even when its name is LinkedIn Member', () => {
      expect(people([
        toSam({ senderName: 'LinkedIn Member', timestamp: 1 }),
        toSam({ senderName: 'LinkedIn Member', senderProfile: JANE, timestamp: 2 }),
      ])).toEqual([CLOSED_WROTE, { ...SAM_WROTE, wrote: false }, { profile: JANE, name: null, wrote: true }])
    })
  })

  describe('step 3: names without an address', () => {
    it('lists each name once by its key, spelled as in its newest row', () => {
      expect(people([
        toSam({ senderName: 'pat  noaddress', timestamp: 1 }),
        toSam({ senderName: ' Pat Noaddress ', timestamp: 2 }),
        toSam({ senderName: 'Robin Noaddress', timestamp: 3 }),
      ])).toEqual([
        { profile: null, name: 'Pat Noaddress', wrote: true },
        { ...SAM_WROTE, wrote: false },
        { profile: null, name: 'Robin Noaddress', wrote: true },
      ])
    })

    it('leaves out the names of the owner, also when the owner has no address here', () => {
      const owner = { profile: SAM, names: new Set(['sam sample', 'samuel sample']) }
      const rows = [
        row({ senderName: 'SAMUEL Sample', recipientText: 'Jane Example', recipientProfiles: [JANE] }),
        toSam({ senderName: 'Jane Example', senderProfile: JANE }),
      ]
      expect(people(rows, owner).map((person) => person.profile)).toEqual([JANE, SAM])
      expect(names([rows[0]], owner)).toEqual(['Jane Example'])
    })

    it('leaves out every known name of a profile in this conversation, also one from another conversation', () => {
      const here = [toSam({ senderName: 'jane  SMITH', timestamp: 1 }), toJane({ timestamp: 2 })]
      const elsewhere = toSam({ conversationId: 'c2', senderName: 'Jane Smith', senderProfile: JANE })
      expect(people(here, OWNER, [...here, elsewhere]).map((person) => person.profile)).toEqual([SAM, JANE])
    })

    it('keeps the name of a profile that is only in other conversations', () => {
      const here = [toSam({ senderName: 'Jane Smith' })]
      const elsewhere = toSam({ conversationId: 'c2', senderName: 'Jane Smith', senderProfile: JANE })
      expect(people(here, OWNER, [...here, elsewhere])[0]).toEqual({ profile: null, name: 'Jane Smith', wrote: true })
    })
  })

  describe('step 4: the recipient text as a last resort', () => {
    it('finds the closed account that never wrote in a one-to-one conversation', () => {
      expect(people([
        fromSam({ recipientText: 'LinkedIn Member', timestamp: 2 }),
        fromSam({ recipientText: 'LinkedIn Member', timestamp: 1 }),
      ])).toEqual([SAM_WROTE, CLOSED_SILENT])
    })

    it('adds nobody for a blank text, whoever wrote', () => {
      const jane = { profile: JANE, name: 'Jane Example', wrote: true }
      expect(people([row({ senderName: 'Jane Example', senderProfile: JANE })])).toEqual([jane])
      expect(people([fromSam()])).toEqual([SAM_WROTE])
      expect(people([fromSam({ recipientText: ' ' })])).toEqual([SAM_WROTE])
      expect(people([row({ senderName: null })])).toEqual([CLOSED_WROTE])
    })

    it('adds nobody when the file has neither recipient texts nor recipient addresses', () => {
      const columns = MESSAGE_COLUMNS.filter((column) => column !== 'to' && column !== 'recipientProfiles')
      const result = readMessages(Buffer.from(messagesCsv([{}, { content: 'Are you there?' }], { columns })))
      if (result.kind !== 'ok') throw new Error(result.kind)
      expect(people(result.rows)).toEqual([{ profile: JANE, name: 'Jane Example', wrote: true }])
    })

    it('does not go on to an older row when the text of the newest one is blank', () => {
      expect(people([
        fromSam({ timestamp: 2 }), fromSam({ recipientText: 'Pat Noaddress', timestamp: 1 }),
      ])).toEqual([SAM_WROTE])
    })

    it.each([
      ['Pat Noaddress'], ['Pat Noaddress, Robin Noaddress'], ['Pat Noaddress, LinkedIn Member'],
    ])('takes the whole text as one participant: %s', (text) => {
      expect(people([fromSam({ recipientText: ` ${text}` })]))
        .toEqual([SAM_WROTE, { profile: null, name: text, wrote: false }])
    })

    it('uses the newest row without any recipient address, not a newer one with an address', () => {
      expect(names([
        toSam({ senderName: 'Sam Sample', senderProfile: SAM, timestamp: 9 }),
        fromSam({ recipientText: 'Undated', timestamp: null }),
        fromSam({ recipientText: 'Older', timestamp: 1 }),
        fromSam({ recipientText: 'Newer', timestamp: 2 }),
        fromSam({ recipientText: 'Newer, but later in the input', timestamp: 2 }),
      ])).toEqual(['Sam Sample', 'Newer'])
    })

    it('adds nobody when that text is a name of the owner or of a profile here', () => {
      const jane = row({ senderName: 'Jane Example', senderProfile: JANE, recipientText: 'sam  sample' })
      expect(names([jane])).toEqual(['Jane Example'])
      expect(names([jane], null)).toEqual(['Jane Example', 'sam  sample'])
      expect(names([fromSam({ recipientText: 'SAM Sample' })], null)).toEqual(['Sam Sample'])
    })

    it('adds nobody twice', () => {
      expect(people([row({ senderName: 'LinkedIn Member', recipientText: 'LinkedIn Member' })])).toEqual([CLOSED_WROTE])
      expect(people([row({ senderName: 'Pat Noaddress', recipientText: 'pat noaddress' })]))
        .toEqual([{ profile: null, name: 'Pat Noaddress', wrote: true }])
    })

    it('does not apply when there are two participants already', () => {
      expect(names([toJane({ timestamp: 1 }), fromSam({ recipientText: 'Pat Noaddress', timestamp: 2 })]))
        .toEqual(['Sam Sample', 'Jane Example'])
    })

    it('does not apply when every row has a recipient address', () => {
      expect(names([toSam({ senderName: 'Sam Sample', senderProfile: SAM })])).toEqual(['Sam Sample'])
    })

    it('puts that participant where the text first appears', () => {
      expect(names([
        row({ senderName: 'Jane Example', senderProfile: JANE, recipientText: 'Pat Noaddress', timestamp: 2 }),
        row({ senderName: 'Sam Sample', recipientText: 'pat noaddress', timestamp: 1 }),
      ])).toEqual(['Pat Noaddress', 'Jane Example'])
    })

    it('does not take an older blank text as the first appearance of a closed account', () => {
      expect(people([
        row({ senderName: 'Jane Example', senderProfile: JANE, recipientText: 'LinkedIn Member', timestamp: 2 }),
        row({ senderName: 'Sam Sample', timestamp: 1 }),
      ])).toEqual([{ profile: JANE, name: 'Jane Example', wrote: true }, CLOSED_SILENT])
    })
  })

  describe('order', () => {
    const wrote = (name: string, timestamp: number | null): ExportRow => toSam({ senderName: name, timestamp })

    it('goes from the oldest row to the newest, undated rows first', () => {
      expect(names([wrote('Newest', 3), wrote('Oldest', 1), wrote('Undated', null), wrote('Middle', 2)]))
        .toEqual(['Undated', 'Sam Sample', 'Oldest', 'Middle', 'Newest'])
    })

    it('takes the last row of the input as the oldest when times are equal', () => {
      expect(names([wrote('First', 5), wrote('Second', 5)])).toEqual(['Second', 'Sam Sample', 'First'])
      expect(names([wrote('First', null), wrote('Second', null)])).toEqual(['Second', 'Sam Sample', 'First'])
      expect(names([
        toSam({ senderName: 'Jane Newer', senderProfile: JANE }), toSam({ senderName: 'Jane Older', senderProfile: JANE }),
      ])).toEqual(['Jane Newer', 'Sam Sample'])
    })

    it('puts the sender before the recipients, and these in the order of the file', () => {
      expect(people([row({ senderName: 'Pat', recipientProfiles: [JANE, SAM, ALEX] })]).map((person) => person.profile))
        .toEqual([null, JANE, SAM, ALEX])
    })

    it('leaves the rows it was given in their order', () => {
      const rows = Object.freeze([wrote('Newest', 3), wrote('Oldest', 1)])
      expect(() => people(rows)).not.toThrow()
    })
  })

  it.each([
    ['a draft', { draft: true }],
    ['a row without a conversation id', { conversationId: '' }],
  ])('ignores %s in every step', (_kind, values) => {
    const ignored = [
      toSam({ senderName: 'Pat Noaddress', timestamp: 9, ...values }),
      toSam({ senderName: 'LinkedIn Member', ...values }),
      toSam({ senderName: 'Alex Invented', senderProfile: ALEX, ...values }),
      fromSam({ senderName: 'Other Sam', recipientText: 'Robin Noaddress', timestamp: 9, ...values }),
    ]
    expect(people(ignored)).toEqual([])
    expect(people([...ignored, fromSam({ recipientText: 'LinkedIn Member' })])).toEqual([SAM_WROTE, CLOSED_SILENT])
  })
})

describe('findOwner', () => {
  const UNKNOWN: OwnerResult = { kind: 'unknown' }
  const NOT_FOUND: OwnerResult = { kind: 'me-not-found' }
  const known = (profile: string, ...ownerNames: string[]): OwnerResult =>
    ({ kind: 'known', owner: { profile, names: new Set(ownerNames) } })

  /** Each profile writes under its name in that many conversations of its own, to itself: nobody else is seen. */
  const active = (...profiles: Array<[profile: string, name: string, conversations: number]>): ProfileIndex =>
    indexProfiles(profiles.flatMap(([senderProfile, senderName, conversations]) =>
      Array.from({ length: conversations }, (_, i) =>
        row({ senderProfile, senderName, recipientProfiles: [senderProfile], conversationId: `${senderProfile} ${i}` }))))

  /** Sam with Jane in one conversation and with Alex in another, as read from a file. Alex never wrote. */
  const exported = (): ProfileIndex => {
    const result = readMessages(Buffer.from(messagesCsv([
      { conversationId: 'c1' },
      {
        conversationId: 'c2', from: 'Sam Sample', senderProfile: 'https://www.linkedin.com/in/sam-sample',
        to: 'Alex Invented', recipientProfiles: 'https://www.linkedin.com/in/alex-invented',
      },
    ])))
    if (result.kind !== 'ok') throw new Error(result.kind)
    return indexProfiles(result.rows)
  }

  it.each([
    ['no name and no address', null, null],
    ['the member name', 'Sam Sample', null],
    ['the address', null, 'https://www.linkedin.com/in/sam-sample'],
  ])('recognises the member of a file with %s', (_given, memberName, me) => {
    expect(findOwner(exported(), memberName, me)).toEqual(known(SAM, 'sam sample'))
  })

  describe('rule 1: the given address', () => {
    it.each([
      ['https://www.linkedin.com/in/jane-example'],
      ['http://linkedin.com/in/jane-example/'],
      ['linkedin.com/in/jane-example'],
      ['  HTTPS://WWW.LinkedIn.com/in/Jane-Example/?trk=nav#about  '],
      ['https://www.linkedin.com/in/jane%2Dexample'],
    ])('finds the profile whatever the form: %s', (me) => {
      expect(findOwner(exported(), null, me)).toEqual(known(JANE, 'jane example'))
    })

    it('finds an address with an accent, encoded or not', () => {
      const profiles = active(['linkedin.com/in/ren\u00e9e-invented', 'Ren\u00e9e Invented', 1])
      const owner = known('linkedin.com/in/ren\u00e9e-invented', 'ren\u00e9e invented')
      for (const slug of ['ren%C3%A9e-invented', 'ren\u00e9e-invented', 'rene\u0301e-invented']) {
        expect(findOwner(profiles, null, `https://www.linkedin.com/in/${slug}`)).toEqual(owner)
      }
    })

    it('finds a profile that is only a recipient', () => {
      expect(findOwner(exported(), null, ALEX)).toEqual(known(ALEX, 'alex invented'))
    })

    it('finds the only profile of the input', () => {
      expect(findOwner(active([SAM, 'Sam Sample', 1]), null, SAM)).toEqual(known(SAM, 'sam sample'))
    })

    it('wins over the member name and the counts, and leaves the member name out of the names', () => {
      const profiles = active([SAM, 'Sam Sample', 9], [JANE, 'Jane Example', 1])
      expect(findOwner(profiles, 'Sam Sample', JANE)).toEqual(known(JANE, 'jane example'))
    })

    it.each([
      ['an address of nobody', 'https://www.linkedin.com/in/pat-nobody'],
      ['only the start of an address', 'https://www.linkedin.com/in/sam'],
      ['a name', 'Sam Sample'],
      ['nothing', ''],
      ['white space', '  '],
      ['no path', 'https://'],
    ])('gives a separate result for %s, whatever the other rules would find', (_case, me) => {
      expect(findOwner(exported(), 'Sam Sample', me)).toEqual(NOT_FOUND)
      expect(findOwner(exported(), null, me)).toEqual(NOT_FOUND)
    })
  })

  describe('rule 2: the member name', () => {
    it('takes the profile with that name, also when another one is in as many conversations', () => {
      const profiles = active([JANE, 'Jane Example', 2], [SAM, 'Sam Sample', 2])
      expect(findOwner(profiles, 'Sam Sample', null)).toEqual(known(SAM, 'sam sample'))
    })

    it.each([[1], [2]])('is unknown for a namesake in an export without recipient addresses: in %i conversations', (count) => {
      const rows = [
        row({ senderProfile: SAM, senderName: 'Sam Sample', conversationId: 'c1' }),
        ...Array.from({ length: count + 1 }, (_, i) =>
          row({ senderProfile: ALEX, senderName: 'Sam Sample', conversationId: `other ${i}` })),
      ]
      expect(findOwner(indexProfiles(rows), 'Sam Sample', null)).toEqual(UNKNOWN)
    })

    it('is unknown when anybody is in more conversations: the one with that name is then a namesake', () => {
      const profiles = active([JANE, 'Sam Sample-Doe', 3], [SAM, 'Sam Sample', 2])
      expect(findOwner(profiles, 'Sam Sample', null)).toEqual(UNKNOWN)
    })

    it('ignores letter case and surrounding spaces', () => {
      expect(findOwner(exported(), '  SAM  sample ', null)).toEqual(known(SAM, 'sam sample'))
    })

    it('needs only one of the names of a profile, and keeps them all', () => {
      const profiles = active([SAM, 'Sam Sample', 2], [SAM, 'Sam Sample-Earlier', 1], [JANE, 'Jane Example', 2])
      expect(findOwner(profiles, 'Sam Sample-Earlier', null)).toEqual(known(SAM, 'sam sample', 'sam sample-earlier'))
    })

    it.each([[3, 2], [2, 3]])('takes the most active of two profiles with that name: %i and %i', (sam, alex) => {
      const profiles = active([SAM, 'Sam Sample', sam], [ALEX, 'Sam Sample', alex])
      expect(findOwner(profiles, 'Sam Sample', null)).toEqual(known(sam > alex ? SAM : ALEX, 'sam sample'))
    })

    it('counts conversations, not messages', () => {
      const profiles = indexProfiles([
        ...Array.from({ length: 5 }, () => row({ senderProfile: ALEX, senderName: 'Sam Sample' })),
        fromSam({ conversationId: 'c2' }), toSam({ conversationId: 'c3' }),
      ])
      expect(findOwner(profiles, 'Sam Sample', null)).toEqual(known(SAM, 'sam sample'))
    })

    it('is unknown when the two most active with that name are equal, and does not fall back to the counts', () => {
      const profiles = active(
        [JANE, 'Jane Example', 9],
        [SAM, 'Sam Sample', 2], ['linkedin.com/in/sam-sample-2', 'Sam Sample', 1], [ALEX, 'Sam Sample', 2],
      )
      expect(findOwner(profiles, null, null)).toEqual(known(JANE, 'jane example'))
      expect(findOwner(profiles, 'Sam Sample', null)).toEqual(UNKNOWN)
    })

    it.each([['Pat Nobody'], ['Sam'], ['Sam Sample, PhD']])(
      'is unknown without a match, and does not fall back to the counts: %s', (memberName) => {
        const profiles = active([SAM, 'Sam Sample', 9], [JANE, 'Jane Example', 1])
        expect(findOwner(profiles, null, null)).toEqual(known(SAM, 'sam sample'))
        expect(findOwner(profiles, memberName, null)).toEqual(UNKNOWN)
      })

    it('recognises the only profile of the input by its name, and by nothing else', () => {
      const profiles = active([SAM, 'Sam Sample', 1])
      expect(findOwner(profiles, 'Sam Sample', null)).toEqual(known(SAM, 'sam sample'))
      expect(findOwner(profiles, 'Pat Nobody', null)).toEqual(UNKNOWN)
    })
  })

  describe('rule 3: the conversation counts', () => {
    it.each([
      ['exactly twice as many', 4, 2, true],
      ['one fewer than twice as many', 3, 2, false],
      ['as many', 2, 2, false],
      ['one each', 1, 1, false],
    ])('compares with the next most active: %s', (_case, sam, jane, recognised) => {
      const profiles = active([ALEX, 'Alex Invented', 1], [JANE, 'Jane Example', jane], [SAM, 'Sam Sample', sam])
      expect(findOwner(profiles, null, null)).toEqual(recognised ? known(SAM, 'sam sample') : UNKNOWN)
    })

    it('is unknown for a profile that never was a recipient, although somebody else was', () => {
      const rows = [
        row({ senderProfile: JANE, conversationId: 'c1' }), row({ senderProfile: JANE, conversationId: 'c2' }),
        row({ senderProfile: JANE, conversationId: 'c3' }),
        row({ senderProfile: ALEX, recipientProfiles: [SAM], conversationId: 'c4' }),
      ]
      expect(findOwner(indexProfiles(rows), null, null)).toEqual(UNKNOWN)
    })

    it('is unknown when no row has a recipient address: the member is then only seen where they wrote', () => {
      const wrote = (senderProfile: string, conversationId: string): ExportRow => row({ senderProfile, conversationId })
      // Sam is in all three conversations, but the file shows it only for c1.
      const rows = [wrote(JANE, 'c1'), wrote(SAM, 'c1'), wrote(JANE, 'c2'), wrote(JANE, 'c3')]
      expect(findOwner(indexProfiles(rows), null, null)).toEqual(UNKNOWN)
    })

    it.each([[5, true], [4, false]])('needs more than half of all conversations: %i of 8 or 9', (sam, recognised) => {
      const others = Array.from({ length: 4 }, (_, i): [string, string, number] => [`linkedin.com/in/p${i}`, `P ${i}`, 1])
      expect(findOwner(active([SAM, 'Sam Sample', sam], ...others), null, null))
        .toEqual(recognised ? known(SAM, 'sam sample') : UNKNOWN)
    })

    it('is unknown when the input holds a single profile, however active', () => {
      expect(findOwner(active([SAM, 'Sam Sample', 9]), null, null)).toEqual(UNKNOWN)
    })

    it('gives an owner without names when none was seen', () => {
      const profiles = indexProfiles([
        row({ senderProfile: SAM, recipientProfiles: [JANE], conversationId: 'c1' }),
        row({ senderProfile: ALEX, recipientProfiles: [SAM], conversationId: 'c2' }),
      ])
      expect(findOwner(profiles, null, null)).toEqual(known(SAM))
    })
  })

  it('finds nobody in an input without profiles', () => {
    expect(findOwner(new Map(), null, null)).toEqual(UNKNOWN)
    expect(findOwner(new Map(), 'Sam Sample', null)).toEqual(UNKNOWN)
    expect(findOwner(new Map(), 'Sam Sample', SAM)).toEqual(NOT_FOUND)
  })

  it('leaves the index as it was', () => {
    const profiles = exported()
    findOwner(profiles, null, null)
    findOwner(profiles, ' SAM Sample', null)
    findOwner(profiles, 'Other Name', JANE)
    expect(profiles).toEqual(exported())
  })
})
