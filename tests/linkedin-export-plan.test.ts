import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { buildPlan, type ImportPlan, type PlannedConversation } from '../src/platforms/linkedin/export/plan'
import { messageId, planMessages, type PlannedMessage, type UnmarkedMessage } from '../src/platforms/linkedin/export/plan-messages'
import { readMessages, type ExportRow } from '../src/platforms/linkedin/export/rows'
import { messagesCsv, type CsvRows, type MessageKey } from './helpers/linkedin-export'

const SAM = 'linkedin.com/in/sam-sample'
const JANE = 'linkedin.com/in/jane-example'

/** A plain message of conversation c1 from Jane Example. */
function row(values: Partial<ExportRow> = {}): ExportRow {
  return {
    conversationId: 'c1', title: null, senderName: 'Jane Example', senderProfile: JANE, recipientText: null,
    recipientProfiles: [], timestamp: 100, subject: '', content: 'Hello', hasAttachment: false, draft: false,
    ...values,
  }
}

const NO_COUNTS = { drafts: 0, badDates: 0, empty: 0, noConversation: 0 }
const planned = (...files: ExportRow[][]): readonly UnmarkedMessage[] => planMessages(files).messages
const ids = (...files: ExportRow[][]): string[] => planned(...files).map(({ message }) => message.externalId)
const texts = (...files: ExportRow[][]): Array<string | null> => planned(...files).map(({ message }) => message.text)

/** Text and type of the only message of a row, or null when the row is skipped as empty. */
function stored(values: Partial<ExportRow>): { text: string | null; type: string } | null {
  const { messages, counts } = planMessages([[row(values)]])
  expect(counts).toEqual({ ...NO_COUNTS, empty: messages.length === 0 ? 1 : 0 })
  return messages.length === 0 ? null : { text: messages[0].message.text, type: messages[0].message.type }
}

describe('messageId', () => {
  // The ids are permanent. A failure here means that every message already imported would be imported again:
  // change the code back, never the expected value.
  const JSON_TEXT = '["2-c3ludGhldGlj",1767225600,"Café à 9 h","Bonjour Zoë,\\nça va ? \\"oui\\" 你好 👋",0]'
  const PINNED = 'export:2e66b64c2f3f211397d897c477092516'

  it('has a fixed value for a fixed message', () => {
    const content = 'Bonjour Zoë,\nça va ? "oui" 你好 👋'
    expect(messageId('2-c3ludGhldGlj', 1767225600, 'Café à 9 h', content, 0)).toBe(PINNED)
    expect(messageId('2-c3ludGhldGlj', 1767225600, 'Café à 9 h', content, 1))
      .toBe('export:40c12223dbf1bb7ccd2989923802fe96')
  })

  it('is the start of the SHA-256 of the JSON text in UTF-8', () => {
    const digest = createHash('sha256').update(Buffer.from(JSON_TEXT, 'utf8')).digest('hex')
    expect(PINNED).toBe(`export:${digest.slice(0, 32)}`)
  })

  it('has the same value for that message in a file', () => {
    const file = readMessages(Buffer.from(messagesCsv([{
      conversationId: ' 2-c3ludGhldGlj ', date: '2026-01-01 00:00:00 UTC', subject: 'Café à 9 h',
      content: 'Bonjour Zoë,\r\nça va ? "oui" 你好 👋',
    }])))
    if (file.kind !== 'ok') throw new Error(file.kind)
    expect(ids([...file.rows])).toEqual([PINNED])
  })

  it('reads CRLF as LF in the subject and the content, and leaves a lone CR', () => {
    const id = messageId('c1', 100, 'a\nb', 'c\nd\n', 0)
    expect(messageId('c1', 100, 'a\r\nb', 'c\r\nd\r\n', 0)).toBe(id)
    expect(messageId('c1', 100, 'a\rb', 'c\nd\n', 0)).not.toBe(id)
    expect(messageId('c1', 100, 'a\nb', 'c\rd\n', 0)).not.toBe(id)
  })

  it('differs when any part differs, also when the parts joined are the same', () => {
    const all = [
      messageId('c1', 100, 'ab', 'c', 0), messageId('c2', 100, 'ab', 'c', 0), messageId('c1', 101, 'ab', 'c', 0),
      messageId('c1', 100, 'a', 'bc', 0), messageId('c1', 100, 'ab', 'c ', 0), messageId('c1', 100, 'ab', 'c', 1),
      messageId('c1', 100, 'ab","c', '', 0), messageId('c1', 100, '', 'ab","c', 0),
    ]
    expect(new Set(all).size).toBe(all.length)
  })
})

describe('row outcomes', () => {
  it('counts each skipped row once, over all files', () => {
    const draft = row({ draft: true })
    const noConversation = row({ conversationId: '' })
    const badDate = row({ timestamp: null })
    const empty = row({ content: '' })
    const { messages, counts } = planMessages([
      [draft, noConversation, badDate, empty, row()],
      [draft, draft, draft, noConversation, noConversation, badDate],
    ])
    expect(counts).toEqual({ drafts: 4, noConversation: 3, badDates: 2, empty: 1 })
    expect(messages).toHaveLength(1)
  })

  it.each([
    ['a draft', { draft: true, conversationId: '', timestamp: null, content: '' }, { drafts: 1 }],
    ['no conversation id', { conversationId: '', timestamp: null, content: '' }, { noConversation: 1 }],
    ['an unreadable date', { timestamp: null, content: '' }, { badDates: 1 }],
    ['nothing to store', { content: '' }, { empty: 1 }],
  ])('counts a row only for its first reason: %s', (_, values, expected) => {
    expect(planMessages([[row(values)]])).toEqual({ messages: [], counts: { ...NO_COUNTS, ...expected } })
  })

  it('gives an empty plan for no files and for files without rows', () => {
    expect(planMessages([])).toEqual({ messages: [], counts: NO_COUNTS })
    expect(planMessages([[], []])).toEqual({ messages: [], counts: NO_COUNTS })
  })

  it('keeps a message at time 0', () => {
    expect(planned([row({ timestamp: 0 })])[0].message.timestamp).toBe(0)
  })
})

describe('message fields', () => {
  it('takes the sender and the time from the row', () => {
    expect(planned([row()])).toEqual([{
      conversationId: 'c1',
      message: {
        externalId: messageId('c1', 100, '', 'Hello', 0),
        senderId: JANE, senderName: 'Jane Example', text: 'Hello', type: 'text', timestamp: 100,
      },
      senders: new Set([JANE]),
    }])
  })

  it('has no sender identity without an address, and no name without one', () => {
    const [{ message, senders }] = planned([row({ senderName: null, senderProfile: null })])
    expect(message).toMatchObject({ senderId: null, senderName: null })
    expect(senders).toEqual(new Set([null]))
  })
})

describe('text', () => {
  it.each<[string, Partial<ExportRow>, string]>([
    ['content alone', { content: 'Hello' }, 'Hello'],
    ['a subject above the content', { subject: 'Offer', content: 'Hello' }, 'Offer\nHello'],
    ['a subject alone', { subject: 'Offer', content: '' }, 'Offer'],
    ['a subject above converted HTML', { subject: 'Offer', content: '<p>One</p><p>Two</p>' }, 'Offer\nOne\nTwo'],
    ['a subject above HTML without any text', { subject: 'Offer', content: '<br>' }, 'Offer'],
    ['a subject without the white space around it', { subject: ' Offer \r\n', content: 'Hello' }, 'Offer\nHello'],
    ['a subject above blank content', { subject: 'Offer', content: ' \n ' }, 'Offer'],
    ['content below a blank subject', { subject: ' \t', content: 'Hello' }, 'Hello'],
    ['plain content exactly as in the file', { content: '  a\r\nb <name@example.com>\r\n' },
      '  a\r\nb <name@example.com>\r\n'],
    ['a subject that looks like HTML as it is', { subject: '<b>x</b>', content: 'Hello' }, '<b>x</b>\nHello'],
    ['content with an attachment', { content: 'Hello', hasAttachment: true }, 'Hello'],
  ])('stores %s', (_, values, text) => {
    expect(stored(values)).toEqual({ text, type: 'text' })
  })

  it.each<[string, Partial<ExportRow>]>([
    ['nothing', { content: '' }],
    ['only white space', { subject: ' ', content: ' \r\n\t' }],
    ['HTML without any text', { content: '<p><br></p>' }],
    ['HTML with only a non-breaking space', { content: '<p>&nbsp;</p>' }],
  ])('has type other for an attachment with %s, and skips the row without an attachment', (_, values) => {
    expect(stored({ ...values, hasAttachment: true })).toEqual({ text: null, type: 'other' })
    expect(stored({ ...values, hasAttachment: false })).toBeNull()
  })

  it('builds the id from the values of the file, not from the stored text', () => {
    expect(ids([row({ subject: ' Offer', content: '<p>Hi</p>' })]))
      .toEqual([messageId('c1', 100, ' Offer', '<p>Hi</p>', 0)])
    expect(ids([row({ subject: ' ', content: '<br>', hasAttachment: true })]))
      .toEqual([messageId('c1', 100, ' ', '<br>', 0)])
  })
})

describe('repeats', () => {
  const id = (repeat: number): string => messageId('c1', 100, '', 'Hello', repeat)

  it('keeps identical messages of one file', () => {
    expect(ids([row(), row({ content: 'Other' }), row()]).sort())
      .toEqual([id(0), id(1), messageId('c1', 100, '', 'Other', 0)].sort())
  })

  it('merges a message that is in several files', () => {
    expect(ids([row()], [row()], [row()])).toEqual([id(0)])
  })

  it('keeps as many copies as the file with the most, in any order of the files', () => {
    const two = [row(), row()]
    const three = [row(), row(), row()]
    expect(ids(two, three).sort()).toEqual([id(0), id(1), id(2)].sort())
    expect(ids(three, two).sort()).toEqual([id(0), id(1), id(2)].sort())
  })

  it('treats rows that differ only in CRLF as the same message', () => {
    const lf = row({ content: 'a\nb' })
    const crlf = row({ content: 'a\r\nb' })
    const same = (repeat: number): string => messageId('c1', 100, '', 'a\nb', repeat)
    expect(ids([lf], [crlf])).toEqual([same(0)])
    expect(ids([lf, crlf]).sort()).toEqual([same(0), same(1)].sort())
  })

  it('does not count skipped rows as repeats', () => {
    const attachment = row({ content: '', hasAttachment: true })
    expect(ids([row({ draft: true }), row()])).toEqual([id(0)])
    expect(ids([row({ content: '' }), attachment])).toEqual([messageId('c1', 100, '', '', 0)])
  })

  it('keeps the id when the name and the address of the sender change', () => {
    const renamed = row({ senderName: 'Jane Example-Smith', senderProfile: 'linkedin.com/in/jane-smith' })
    expect(ids([renamed])).toEqual(ids([row()]))
  })

  it('takes the sender of a merged message from the first file that holds it', () => {
    const renamed = row({ senderName: 'Jane Example-Smith', senderProfile: 'linkedin.com/in/jane-smith' })
    expect(planned([row()], [renamed]).map(({ message }) => message.senderName)).toEqual(['Jane Example'])
    expect(planned([renamed], [row()]).map(({ message }) => message.senderName)).toEqual(['Jane Example-Smith'])
  })

  it('gives edited content and an edited subject a new id', () => {
    const before = ids([row()])
    expect(ids([row({ content: 'Hello!' })])).not.toEqual(before)
    expect(ids([row({ subject: 'Offer' })])).not.toEqual(before)
    expect(texts([row()], [row({ content: 'Hello!' })]).sort()).toEqual(['Hello', 'Hello!'])
  })
})

describe('senders of identical messages', () => {
  const fromSam = row({ senderName: 'Sam Sample', senderProfile: SAM })
  const senders = (...files: ExportRow[][]): Array<ReadonlySet<string | null>> =>
    planned(...files).map((message) => message.senders)

  it('gives every repeat the senders of all of them', () => {
    expect(senders([fromSam, row()])).toEqual([new Set([SAM, JANE]), new Set([SAM, JANE])])
  })

  it('collects them over all files, also from a row that adds no message', () => {
    expect(senders([fromSam], [row()])).toEqual([new Set([SAM, JANE])])
    expect(senders([fromSam, fromSam], [row({ senderProfile: null })]))
      .toEqual([new Set([SAM, null]), new Set([SAM, null])])
  })

  it('keeps messages with another conversation, time, subject or content apart', () => {
    const others = [{ conversationId: 'c2' }, { timestamp: 101 }, { subject: 'Offer' }, { content: 'Hi' }].map(row)
    for (const { message, senders: found } of planned([fromSam, ...others])) {
      expect(found).toEqual(new Set([message.senderId]))
    }
  })

  it('leaves out rows that are not messages', () => {
    expect(senders([fromSam, row({ draft: true })])).toEqual([new Set([SAM])])
  })
})

describe('order', () => {
  it('puts the oldest first', () => {
    const at = (timestamp: number): ExportRow => row({ timestamp, content: `at ${timestamp}` })
    expect(texts([at(300), at(100)], [at(200), at(50)])).toEqual(['at 50', 'at 100', 'at 200', 'at 300'])
  })

  it('takes the first of the input as the newest when times are equal', () => {
    const say = (content: string): ExportRow => row({ content })
    expect(texts([say('d'), say('c')], [say('b'), say('a')])).toEqual(['a', 'b', 'c', 'd'])
    expect(texts([say('b')], [say('b'), say('a')])).toEqual(['a', 'b'])
  })

  it('plans 100,000 rows in linear time', () => {
    const rows = Array.from({ length: 100_000 }, (_, i) =>
      row({ conversationId: `c${i % 500}`, timestamp: 1_000_000 - (i >> 2), content: i % 3 ? `Message ${i}` : 'Hello' }))
    const start = performance.now()
    expect(planned(rows, rows)).toHaveLength(100_000)
    // About a second on a slow machine; comparing every pair of rows would take minutes.
    expect(performance.now() - start).toBeLessThan(10_000)
  }, 30_000)
})

describe('buildPlan', () => {
  const ME = 'https://www.linkedin.com/in/Sam-Sample/'
  const fromSam = (values: Partial<ExportRow> = {}): ExportRow =>
    row({ senderName: 'Sam Sample', senderProfile: SAM, recipientText: 'Jane Example', recipientProfiles: [JANE], ...values })
  const fromJane = (values: Partial<ExportRow> = {}): ExportRow =>
    row({ recipientText: 'Sam Sample', recipientProfiles: [SAM], ...values })

  /** The rows of one message file, read as the importer reads them. */
  function fileRows(rows: CsvRows<MessageKey>): readonly ExportRow[] {
    const file = readMessages(Buffer.from(messagesCsv(rows)))
    if (file.kind !== 'ok') throw new Error(file.kind)
    return file.rows
  }

  function planOf(files: readonly (readonly ExportRow[])[], me: string | null = ME, name: string | null = null): ImportPlan {
    const result = buildPlan(files, name, me)
    if (!result.ok) throw new Error(result.reason)
    return result.plan
  }

  /** The only conversation of the plan. */
  function only(files: readonly (readonly ExportRow[])[], me: string | null = ME): PlannedConversation {
    const { conversations } = planOf(files, me)
    expect(conversations).toHaveLength(1)
    return conversations[0]
  }

  const sentMarks = ({ conversations }: ImportPlan): Array<[string | null, boolean]> =>
    conversations.flatMap(({ messages }) => messages.map(({ text, sent }): [string | null, boolean] => [text, sent]))

  describe('from file rows to the complete plan', () => {
    const SAM_SENDS = {
      from: 'Sam Sample', senderProfile: 'https://www.linkedin.com/in/sam-sample',
      to: 'Jane Example', recipientProfiles: 'https://www.linkedin.com/in/jane-example',
    }
    const files = [
      fileRows([
        { title: 'New title', date: '2024-01-03 00:00:00 UTC', content: 'Third' },
        { ...SAM_SENDS, date: '2024-01-01 00:00:00 UTC', content: 'First' },
        { conversationId: 'conversation-2', content: 'Not finished', draft: 'Yes' },
      ]),
      fileRows([
        { ...SAM_SENDS, title: 'Old title', date: '2024-01-02 00:00:00 UTC', content: 'Second' },
        { ...SAM_SENDS, date: '2024-01-01 00:00:00 UTC', content: 'First' },
      ]),
    ]
    const at = (day: number): number => Date.UTC(2024, 0, day) / 1000
    const message = (day: number, text: string, sent: boolean): PlannedMessage => ({
      externalId: messageId('conversation-1', at(day), '', text, 0), text, type: 'text', timestamp: at(day), sent,
      ...(sent ? { senderId: SAM, senderName: 'Sam Sample' } : { senderId: JANE, senderName: 'Jane Example' }),
    })
    const expected: ImportPlan = {
      owner: { profile: SAM, names: new Set(['sam sample']) },
      conversations: [{
        externalId: 'conversation-1',
        title: 'New title',
        participants: [
          { profile: SAM, name: 'Sam Sample', wrote: true }, { profile: JANE, name: 'Jane Example', wrote: true },
        ],
        ownerRecipientText: 'Jane Example',
        messages: [message(1, 'First', true), message(2, 'Second', true), message(3, 'Third', false)],
      }],
      counts: { ...NO_COUNTS, conversations: 2, drafts: 1 },
    }

    it('makes one conversation of two files with the given address', () => {
      expect(buildPlan(files, null, ME)).toEqual({ ok: true, plan: expected })
    })

    it('makes the same plan with the member name', () => {
      expect(buildPlan(files, 'Sam Sample', null)).toEqual({ ok: true, plan: expected })
    })

    it('marks nothing as sent when the owner is unknown', () => {
      const plan = planOf(files, null)
      expect(plan.owner).toBeNull()
      expect(sentMarks(plan)).toEqual([['First', false], ['Second', false], ['Third', false]])
      expect(plan.conversations[0]).toMatchObject({
        title: 'New title', ownerRecipientText: null, participants: expected.conversations[0].participants,
      })
    })
  })

  describe('sent marks', () => {
    it('marks no copy of identical messages from the owner and a contact', () => {
      expect(sentMarks(planOf([[fromSam(), fromJane(), fromSam({ content: 'Mine' })]])))
        .toEqual([['Mine', true], ['Hello', false], ['Hello', false]])
      expect(sentMarks(planOf([[fromSam()], [fromJane()]]))).toEqual([['Hello', false]])
    })

    it('marks no copy when one has no sender address', () => {
      expect(sentMarks(planOf([[fromSam(), fromSam({ senderProfile: null })]])))
        .toEqual([['Hello', false], ['Hello', false]])
    })

    it('marks every repeat that the owner sent', () => {
      expect(sentMarks(planOf([[fromSam(), fromSam()]]))).toEqual([['Hello', true], ['Hello', true]])
    })

    it('goes by the address, never by the name', () => {
      const namesake = fromSam({ senderProfile: 'linkedin.com/in/other-sam', content: 'Other' })
      expect(sentMarks(planOf([[namesake, fromSam({ senderName: 'S. Sample' })]])))
        .toEqual([['Hello', true], ['Other', false]])
    })
  })

  describe('an address that matches nobody', () => {
    const NOBODY = 'https://www.linkedin.com/in/nobody'

    it('fails when there is a message to import', () => {
      expect(buildPlan([[fromSam()]], null, NOBODY)).toEqual({ ok: false, reason: 'me-not-found' })
      expect(buildPlan([[fromSam()]], 'Sam Sample', ' ')).toEqual({ ok: false, reason: 'me-not-found' })
    })

    it.each<[string, ExportRow[][], object]>([
      ['only drafts', [[fromSam({ draft: true })], [fromJane({ draft: true })]], { conversations: 1, drafts: 2 }],
      ['only skipped rows', [[fromSam({ timestamp: null }), fromJane({ content: '' })]],
        { conversations: 1, badDates: 1, empty: 1 }],
      ['no rows', [[]], { conversations: 0 }],
      ['no files', [], { conversations: 0 }],
    ])('gives the counts for %s', (_, files, counts) => {
      expect(buildPlan(files, null, NOBODY)).toEqual({
        ok: true, plan: { owner: null, conversations: [], counts: { ...NO_COUNTS, ...counts } },
      })
    })
  })

  it('keeps the owner that is known when there is nothing to import', () => {
    expect(planOf([[fromSam({ content: '' })]]))
      .toMatchObject({ owner: { profile: SAM }, conversations: [], counts: { conversations: 1, empty: 1 } })
  })

  describe('conversations', () => {
    it('counts every id once over all files, and none for a blank id', () => {
      const plan = planOf([
        [fromSam(), fromSam({ conversationId: 'draft', draft: true }), fromSam({ conversationId: '' })],
        [fromJane(), fromSam({ conversationId: 'undated', timestamp: null }), fromSam({ conversationId: 'draft', draft: true })],
      ])
      expect(plan.counts).toEqual({ conversations: 3, drafts: 2, badDates: 1, empty: 0, noConversation: 1 })
      expect(plan.conversations.map(({ externalId }) => externalId)).toEqual(['c1'])
    })

    it('keeps ids apart that differ only in letter case', () => {
      const plan = planOf([[fromSam({ conversationId: 'AbC' }), fromSam({ conversationId: 'abc' })]])
      expect(plan.counts.conversations).toBe(2)
      expect(plan.conversations.map(({ messages }) => messages.length)).toEqual([1, 1])
    })

    it('puts the conversation with the oldest message first, each with its own messages, oldest first', () => {
      const plan = planOf([
        [fromSam({ timestamp: 400, content: 'd' }), fromSam({ conversationId: 'c2', timestamp: 300, content: 'c' })],
        [fromSam({ timestamp: 200, content: 'b' }), fromSam({ conversationId: 'c2', timestamp: 100, content: 'a' })],
      ])
      expect(plan.conversations.map(({ externalId, messages }) => [externalId, messages.map(({ text }) => text)]))
        .toEqual([['c2', ['a', 'c']], ['c1', ['b', 'd']]])
    })

    it('takes the participants from the skipped rows of every file too, but not from drafts', () => {
      const other = (name: string, values: Partial<ExportRow>): ExportRow =>
        row({ senderName: name, senderProfile: `linkedin.com/in/${name.toLowerCase()}`, ...values })
      const files = [[fromSam()], [other('Ada', { timestamp: null }), other('Bo', { content: '' }), other('Cy', { draft: true })]]
      expect(only(files).participants.map(({ name }) => name).sort()).toEqual(['Ada', 'Bo', 'Jane Example', 'Sam Sample'])
    })

    it('takes a name from another conversation', () => {
      const files = [[fromSam({ recipientText: null })], [fromJane({ conversationId: 'c2', senderName: 'Jane E.' })]]
      const c1 = planOf(files).conversations.find(({ externalId }) => externalId === 'c1')
      expect(c1?.participants).toContainEqual({ profile: JANE, name: 'Jane E.', wrote: false })
    })

    it('does not take the name of the owner without an address for another participant', () => {
      const plan = planOf([[fromSam({ senderProfile: null }), fromSam({ conversationId: 'c2' })]])
      const c1 = plan.conversations.find(({ externalId }) => externalId === 'c1')
      expect(c1?.participants.map(({ profile }) => profile)).toEqual([JANE])
    })
  })

  describe('title', () => {
    const title = (...files: ExportRow[][]): string | null => only(files).title

    it('is the newest one that is not blank, without the white space around it', () => {
      expect(title([fromSam({ title: 'Old', timestamp: 100 })], [fromSam({ title: ' New \n', timestamp: 200 })])).toBe('New')
      expect(title([fromSam({ title: 'Old', timestamp: 100 }), fromSam({ timestamp: 200 })])).toBe('Old')
      expect(title([fromSam({ title: 'Old', timestamp: 100 }), fromSam({ title: ' ', timestamp: 200 })])).toBe('Old')
    })

    it('is the first of the input when times are equal', () => {
      expect(title([fromSam({ title: 'One' }), fromSam({ title: 'Two' })], [fromSam({ title: 'Three' })])).toBe('One')
    })

    it('is null without any, and never that of a draft', () => {
      expect(title([fromSam()])).toBeNull()
      expect(title([fromSam(), fromSam({ title: 'Draft', timestamp: 200, draft: true })])).toBeNull()
    })

    it('can be that of a skipped row, where an unreadable date is the oldest', () => {
      expect(title([fromSam(), fromSam({ title: 'Undated', timestamp: null })])).toBe('Undated')
      expect(title([fromSam({ title: 'Undated', timestamp: null }), fromSam({ title: 'Dated' })])).toBe('Dated')
      expect(title([fromSam({ title: 'Dated' }), fromSam({ title: 'Empty', timestamp: 200, content: '' })])).toBe('Empty')
    })
  })

  describe('recipient text of the owner', () => {
    const recipientText = (...files: ExportRow[][]): string | null => only(files).ownerRecipientText

    it('is that of the newest row from the address of the owner, without the white space around it', () => {
      expect(recipientText(
        [fromSam({ recipientText: ' Jane New ', timestamp: 200 }), fromJane({ timestamp: 300 })],
        [fromSam({ recipientText: 'Jane Old', timestamp: 100 })],
      )).toBe('Jane New')
    })

    it('is the first of the input when times are equal', () => {
      expect(recipientText([fromSam({ recipientText: 'One' })], [fromSam({ recipientText: 'Two' })])).toBe('One')
    })

    it('is null when the newest row has none, whatever older rows have', () => {
      expect(recipientText([fromSam(), fromSam({ recipientText: null, timestamp: 200 })])).toBeNull()
      expect(recipientText([fromSam(), fromSam({ recipientText: ' ', timestamp: 200 })])).toBeNull()
    })

    it('can be that of a skipped row, but not of a draft', () => {
      expect(recipientText([fromSam(), fromSam({ recipientText: 'Empty', content: '', timestamp: 200 })])).toBe('Empty')
      expect(recipientText([fromSam(), fromSam({ recipientText: 'Undated', timestamp: null })])).toBe('Jane Example')
      expect(recipientText([fromSam(), fromSam({ recipientText: 'Draft', timestamp: 200, draft: true })])).toBe('Jane Example')
    })

    it('is null in a conversation where the owner sent nothing', () => {
      expect(recipientText([fromJane()])).toBeNull()
    })
  })

  it('plans 100,000 rows in 10,000 conversations in linear time', () => {
    const rows = Array.from({ length: 100_000 }, (_, i) =>
      (i % 2 ? fromSam : fromJane)({ conversationId: `c${i % 10_000}`, timestamp: i, content: `Message ${i}` }))
    const start = performance.now()
    expect(planOf([rows]).conversations).toHaveLength(10_000)
    // About a second on a slow machine; filtering all rows for each conversation would take far longer.
    expect(performance.now() - start).toBeLessThan(10_000)
  }, 30_000)
})
