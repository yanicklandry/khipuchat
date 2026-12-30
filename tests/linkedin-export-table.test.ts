import { describe, expect, it } from 'vitest'
import { readTable, type ColumnSpec } from '../src/platforms/linkedin/export/table'
import { cutAfter, messagesCsv, replaceText, type MessageKey } from './helpers/linkedin-export'

type Column = 'id' | 'from' | 'date' | 'content' | 'recipients' | 'draft'
const SPEC: ColumnSpec<Column> = {
  names: {
    id: ['conversation id'],
    from: ['from'],
    date: ['date'],
    content: ['content'],
    recipients: ['recipient profile urls', 'recipient profile url'],
    draft: ['is message draft'],
  },
  required: ['id', 'from', 'date', 'content'],
}
const REQUIRED = SPEC.required
const DAMAGED = { kind: 'damaged' }
const ALL_MISSING = { kind: 'missing-columns', columns: REQUIRED }

const read = (data: Buffer | string) => readTable(Buffer.from(data), SPEC)
function rowsOf(data: Buffer | string) {
  const result = read(data)
  if (result.kind !== 'ok') throw new Error(`expected rows, got ${result.kind}`)
  return result.rows
}
const contents = (data: Buffer | string) => rowsOf(data).map((row) => row.content)

const HEADER = 'CONVERSATION ID,FROM,DATE,CONTENT'
const ROW = 'c1,Jane Example,2024-01-02 03:04:05 UTC,Hello'

describe('readTable: rows', () => {
  it('reads every known column by name', () => {
    expect(read(messagesCsv([{ conversationId: 'c1', content: 'One' }, { content: '' }]))).toEqual({
      kind: 'ok',
      rows: [
        {
          id: 'c1', from: 'Jane Example', date: '2024-01-02 03:04:05 UTC', content: 'One',
          recipients: 'https://www.linkedin.com/in/sam-sample', draft: 'No',
        },
        {
          id: 'conversation-1', from: 'Jane Example', date: '2024-01-02 03:04:05 UTC', content: '',
          recipients: 'https://www.linkedin.com/in/sam-sample', draft: 'No',
        },
      ],
    })
  })

  it('ignores the case, the order and the spaces of the header, and unknown columns', () => {
    expect(rowsOf(' content ,Other,date,From,conversation id\nHello,x,today,Jane Example,c1\n')).toEqual([
      { id: 'c1', from: 'Jane Example', date: 'today', content: 'Hello', recipients: null, draft: null },
    ])
  })

  it('gives null for an absent column and an empty text for an empty cell', () => {
    expect(rowsOf(`${HEADER}\nc1,,,\n`)).toEqual([
      { id: 'c1', from: '', date: '', content: '', recipients: null, draft: null },
    ])
  })

  it.each(['RECIPIENT PROFILE URLS', 'RECIPIENT PROFILE URL'])('accepts the header %s', (name) => {
    const text = messagesCsv([{ recipientProfiles: 'someone' }], { headers: { recipientProfiles: name } })
    expect(rowsOf(text)[0]?.recipients).toBe('someone')
  })

  it.each(['\n', '\r\n'] as const)('reads quoted commas, quotes and line breaks as one value, rows ending in %j', (eol) => {
    const values = ['a, b', 'say "hi"', '"', 'one\ntwo', 'one\r\ntwo', '\n\n', 'one\rtwo', ' kept ']
    expect(contents(messagesCsv(values.map((content) => ({ content })), { eol }))).toEqual(values)
  })

  it('keeps a lone carriage return inside an unquoted cell', () => {
    expect(contents(`${HEADER}\nc1,a,b,one\rtwo\nc2,a,b,three\n`)).toEqual(['one\rtwo', 'three'])
  })

  it('removes a byte order mark', () => {
    expect(contents(`\ufeff${HEADER}\n${ROW}\n`)).toEqual(['Hello'])
    expect(contents(`\ufeff"CONVERSATION ID","FROM","DATE","CONTENT"\n${ROW}\n`)).toEqual(['Hello'])
  })

  it('reads a quoted header, blank lines and a last row without a line end', () => {
    expect(contents(`"CONVERSATION ID","FROM","DATE","CONTENT"\r\n\r\n${ROW}\n\n${ROW}`)).toEqual(['Hello', 'Hello'])
  })

  it('gives no rows for a header alone', () => {
    expect(read(messagesCsv([]))).toEqual({ kind: 'ok', rows: [] })
    expect(read(HEADER)).toEqual({ kind: 'ok', rows: [] })
  })
})

describe('readTable: header search', () => {
  it.each([
    ['plain lines', ['Notes:', '', 'Your messages']],
    ['a stray quote', ['Notes: 5" wide, "unfinished']],
    ['one known column name', ['Sorted by, date']],
    ['the same name twice', ['date, date']],
    ['column names inside a quoted text', ['"Holds who it is from, to, date, content, and more"']],
    ['column names inside a text with doubled quotes', ['"The ""main, from, date, content, columns"" follow"']],
    ['a quoted text over several lines', ['"Notes, first line', 'second ""line"", more', 'end"']],
  ])('ignores lines above the header: %s', (_name, preamble) => {
    expect(contents(messagesCsv([{ content: 'Hello' }], { preamble }))).toEqual(['Hello'])
  })

  it('keeps message text that looks like a header line', () => {
    const content = `Before\n${HEADER}\nafter`
    expect(contents(messagesCsv([{ content }, { content: 'Next' }]))).toEqual([content, 'Next'])
  })

  it('reads a row that repeats the header as a row', () => {
    expect(contents(`${HEADER}\n${HEADER}\n${ROW}\n`)).toEqual(['CONTENT', 'Hello'])
  })

  it.each([
    ['conversationId', 'id'], ['from', 'from'], ['date', 'date'], ['content', 'content'],
  ] as const)('names the missing column: %s', (left, column) => {
    const columns = (['conversationId', 'from', 'to', 'date', 'content'] as MessageKey[]).filter((key) => key !== left)
    expect(read(messagesCsv([{}], { columns }))).toEqual({ kind: 'missing-columns', columns: [column] })
  })

  it('names every missing column, in the order of the specification', () => {
    expect(read(messagesCsv([{}], { columns: ['draft', 'from'] }))).toEqual({
      kind: 'missing-columns', columns: ['id', 'date', 'content'],
    })
  })

  it.each([
    ['an empty file', ''],
    ['only a byte order mark', '\ufeff'],
    ['no header', `${ROW}\n${ROW}\n`],
    ['one known name only', 'CONTENT,Other\nHello,x\n'],
  ])('names all required columns: %s', (_name, text) => {
    expect(read(text)).toEqual(ALL_MISSING)
  })
})

describe('readTable: damaged files', () => {
  const SECRET = 'secret words'
  const intact = messagesCsv([{ content: 'first' }, { content: `${SECRET}, "quoted"\nand more` }])
  const line = (cells: string): string => `${HEADER}\n${ROW}\n${cells}\n`

  it.each<[string, Buffer | string]>([
    ['cut inside a quote', cutAfter(SECRET)(intact)],
    ['cut between two doubled quotes', cutAfter(`${SECRET}, "`)(intact)],
    ['cut inside a row', cutAfter('and more"')(intact)],
    ['cut inside the first cell of a row', `${HEADER}\n${ROW}\n${SECRET}`],
    ['a short row', line(`c2,${SECRET},today`)],
    ['a long row', line(`c2,a,today,${SECRET},more`)],
    ['text after a closing quote', line(`c2,a,today,"${SECRET}" more`)],
    ['a quote inside an unquoted cell', line(`c2,a,today,${SECRET} "x"`)],
    ['a header cut inside a quote', 'CONVERSATION ID,FROM,DATE,"CONT'],
    ['a column named twice', `${HEADER},Content\nc1,a,today,${SECRET},x\n`],
    ['two accepted names of one column', `${HEADER},RECIPIENT PROFILE URL,RECIPIENT PROFILE URLS\nc1,a,b,${SECRET},x,y\n`],
    ['rows that end in a lone carriage return', `${HEADER},Other\rc1,a,today,${SECRET},x\r`],
    ['invalid UTF-8 in a row', Buffer.concat([Buffer.from(`${HEADER}\nc1,a,today,${SECRET}`), Buffer.from([0xff, 0x0a])])],
    ['invalid UTF-8 above the header', Buffer.concat([Buffer.from([0xc3, 0x0a]), Buffer.from(`${HEADER}\n${ROW}\n`)])],
    ['cut inside a character', Buffer.from(`${HEADER}\nc1,a,today,caf\u00e9`).subarray(0, -1)],
    ['UTF-16', Buffer.from(`\ufeff${intact}`, 'utf16le')],
  ])('says only that the file is damaged: %s', (_name, data) => {
    expect(read(data)).toStrictEqual(DAMAGED)
  })

  it('reads the same file when it is not damaged', () => {
    expect(contents(intact)).toEqual(['first', `${SECRET}, "quoted"\nand more`])
    expect(contents(replaceText('first', 'other')(intact))[0]).toBe('other')
  })
})

// Seconds at most when linear; far beyond the time limit when quadratic.
describe('readTable: size', () => {
  it('reads many lines above the header and many rows', () => {
    const preamble = Array.from({ length: 200_000 }, () => 'Some "text", from someone')
    const rows = Array.from({ length: 50_000 }, (_, n) => ({ content: `text ${n}` }))
    expect(contents(messagesCsv(rows, { preamble }))).toHaveLength(50_000)
  }, 20_000)

  it.each([',"', '"', ',', '"",', '"a,'])('searches a long line of %j', (part) => {
    expect(contents(`${part.repeat(500_000)}\n${HEADER}\n${ROW}\n`)).toEqual(['Hello'])
  }, 20_000)

  it('reads one very long cell', () => {
    const content = 'say "hi", then\n'.repeat(300_000)
    expect(contents(messagesCsv([{ content }]))).toEqual([content])
  }, 20_000)
})
