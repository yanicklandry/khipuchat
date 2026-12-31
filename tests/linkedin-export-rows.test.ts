import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openExport, type ExportSource } from '../src/export-source'
import { CLOSED_ACCOUNT, nameKey, profileKey, usableName } from '../src/platforms/linkedin/export/names'
import { readExport, type ReadFailure } from '../src/platforms/linkedin/export/read-export'
import { readMemberName, readMessages, type ExportRow } from '../src/platforms/linkedin/export/rows'
import {
  cutAfter, MESSAGE_COLUMNS, messagesCsv, profileCsv, replaceText, writeFolder, writeZip,
  type CsvOptions, type CsvRows, type ExportFiles, type MessageKey, type ProfileKey, type ZipOptions,
} from './helpers/linkedin-export'

describe('names', () => {
  describe('profileKey', () => {
    // This form is stored as the sender identity: changing it would orphan archived messages.
    it.each([
      ['the usual form', 'https://www.linkedin.com/in/jane-doe'],
      ['http', 'http://www.linkedin.com/in/jane-doe'],
      ['no scheme', 'www.linkedin.com/in/jane-doe'],
      ['no www.', 'https://linkedin.com/in/jane-doe'],
      ['neither scheme nor www.', 'linkedin.com/in/jane-doe'],
      ['a query', 'https://www.linkedin.com/in/jane-doe?trk=people&x=1'],
      ['a fragment', 'https://www.linkedin.com/in/jane-doe#about'],
      ['a fragment that holds a question mark', 'https://www.linkedin.com/in/jane-doe#about?x=1'],
      ['a trailing slash', 'https://www.linkedin.com/in/jane-doe/'],
      ['several trailing slashes', 'https://www.linkedin.com/in/jane-doe///'],
      ['a slash before the query', 'https://www.linkedin.com/in/jane-doe/?trk=people'],
      ['upper case in the path', 'https://www.linkedin.com/in/Jane-DOE'],
      ['upper case everywhere', 'HTTPS://WWW.LINKEDIN.COM/IN/JANE-DOE'],
      ['percent-encoded letters', 'https://www.linkedin.com/in/%6Aane%2Ddoe'],
      ['a percent-encoded trailing slash', 'https://www.linkedin.com/in/jane-doe%2F'],
      ['white space around it', ' \thttps://www.linkedin.com/in/jane-doe\r\n'],
      ['a line break inside the query', 'https://www.linkedin.com/in/jane-doe?trk=people\n&x=1'],
    ])('gives the same stored form with %s', (_difference, address) => {
      expect(profileKey(address)).toBe('linkedin.com/in/jane-doe')
    })

    it.each([
      ['encoded, upper case hex', 'https://www.linkedin.com/in/ren%C3%A9e-roy'],
      ['encoded, lower case hex', 'https://www.linkedin.com/in/ren%c3%a9e-roy'],
      ['encoded capital letter', 'https://www.linkedin.com/in/REN%C3%89E-ROY'],
      ['encoded, decomposed', 'https://www.linkedin.com/in/rene%CC%81e-roy'],
      ['plain', 'https://www.linkedin.com/in/ren\u00e9e-roy'],
      ['plain, decomposed', 'https://www.linkedin.com/in/rene\u0301e-roy'],
    ])('stores an accented address decoded and composed: %s', (_difference, address) => {
      expect(profileKey(address)).toBe('linkedin.com/in/ren\u00e9e-roy')
    })

    it('leaves the whole address undecoded when one encoding in it is invalid', () => {
      expect(profileKey('https://www.linkedin.com/in/Ren%C3%A9e-100%/?x=1')).toBe('linkedin.com/in/ren%c3%a9e-100%')
      expect(profileKey('https://www.linkedin.com/in/ren%E9e')).toBe('linkedin.com/in/ren%e9e')
    })

    it('ignores an invalid encoding in the query, which is cut before decoding', () => {
      expect(profileKey('https://www.linkedin.com/in/ren%C3%A9e?x=%ZZ')).toBe('linkedin.com/in/ren\u00e9e')
    })

    it('keeps an encoded question mark or number sign as part of the address', () => {
      expect(profileKey('https://www.linkedin.com/in/jane%3Fdoe')).toBe('linkedin.com/in/jane?doe')
      expect(profileKey('https://www.linkedin.com/in/jane%23doe')).toBe('linkedin.com/in/jane#doe')
    })

    it('decodes once only', () => {
      expect(profileKey('https://www.linkedin.com/in/jane%252Ddoe')).toBe('linkedin.com/in/jane%2ddoe')
    })

    it.each(['J\u030Coe', 'j\u030Coe', '\u01F0oe', '%C7%B0oe', 'J%CC%8Coe'])(
      'gives one form for a letter whose capital has no composed form: %j', (id) => {
        expect(profileKey(`https://www.linkedin.com/in/${id}`)).toBe('linkedin.com/in/\u01F0oe')
      })

    it('removes a scheme and www. only at the start', () => {
      expect(profileKey('https://www.linkedin.com/in/www.jane-http://doe')).toBe('linkedin.com/in/www.jane-http://doe')
    })

    it('removes www. only as a whole', () => {
      expect(profileKey('https://wwwx.example.com/in/a')).toBe('wwwx.example.com/in/a')
    })

    it('keeps different profiles apart', () => {
      expect(profileKey('https://www.linkedin.com/in/jane-doe-2')).not.toBe(profileKey('https://www.linkedin.com/in/jane-doe'))
      expect(profileKey('https://www.linkedin.com/company/jane-doe')).toBe('linkedin.com/company/jane-doe')
    })

    it.each(['', ' \t\r\n', 'https://', 'HTTP://', 'https://www.', '/', 'https:///', '?x=1', '#about', '%20'])(
      'gives null when nothing is left: %j', (address) => {
        expect(profileKey(address)).toBeNull()
      })
  })

  describe('nameKey', () => {
    it.each([
      ['as written', 'Ren\u00e9e van Roy'],
      ['case', 'REN\u00c9E Van ROY'],
      ['spaces around it', '  Ren\u00e9e van Roy\t'],
      ['inner spacing', 'Ren\u00e9e  van \t\n Roy'],
      ['no-break space', 'Ren\u00e9e\u00a0van Roy'],
      ['decomposed', 'Rene\u0301e van Roy'],
      ['decomposed upper case', 'RENE\u0301E VAN ROY'],
    ])('gives the same key whatever the %s', (_difference, name) => {
      expect(nameKey(name)).toBe('ren\u00e9e van roy')
    })

    it.each(['J\u030Coe', 'j\u030Coe', '\u01F0oe'])(
      'gives one key for a letter whose capital has no composed form: %j', (name) => {
        expect(nameKey(name)).toBe('\u01F0oe')
      })

    it('keeps accents and punctuation, so different names stay apart', () => {
      expect(nameKey('Renee van Roy')).toBe('renee van roy')
      expect(nameKey("Jane O'Doe, PhD")).toBe("jane o'doe, phd")
    })

    it('is empty for a blank name', () => {
      expect(nameKey(' \u00a0\t')).toBe('')
    })
  })

  describe('usableName', () => {
    it('trims the name and otherwise keeps it as written', () => {
      expect(usableName('  Jane  DOE \n')).toBe('Jane  DOE')
      expect(usableName('Rene\u0301e')).toBe('Rene\u0301e')
    })

    it.each([null, '', ' \t\u00a0'])('gives null for a blank name: %j', (name) => {
      expect(usableName(name)).toBeNull()
    })

    it.each(['LinkedIn Member', ' LinkedIn Member ', 'Linkedin member', 'LinkedIn\u00a0 Member'])(
      'gives null for a closed account: %j', (name) => {
        expect(usableName(name)).toBeNull()
      })

    it('keeps a name that only contains the closed account text', () => {
      expect(usableName('LinkedIn Member Services')).toBe('LinkedIn Member Services')
      expect(usableName('LinkedIn Member, Jane Doe')).toBe('LinkedIn Member, Jane Doe')
    })

    it('names a closed account as LinkedIn does', () => {
      expect(CLOSED_ACCOUNT).toBe('LinkedIn Member')
    })
  })
})

describe('rows', () => {
  type Cells = CsvRows<MessageKey>[number]

  function messages(rows: CsvRows<MessageKey>, options?: CsvOptions<MessageKey>): readonly ExportRow[] {
    const result = readMessages(Buffer.from(messagesCsv(rows, options)))
    if (result.kind !== 'ok') throw new Error(`expected rows, got ${result.kind}`)
    return result.rows
  }
  const message = (cells: Cells, options?: CsvOptions<MessageKey>): ExportRow => messages([cells], options)[0]
  const without = (...left: readonly MessageKey[]): CsvOptions<MessageKey> => ({
    columns: MESSAGE_COLUMNS.filter((column) => !left.includes(column)),
  })

  describe('readMessages', () => {
    it('maps every column of a current export', () => {
      expect(messages([{
        conversationId: 'c1',
        title: 'Project, phase 2',
        from: 'Jane Example',
        senderProfile: 'https://www.linkedin.com/in/Jane-Example/',
        to: 'Sam Sample, Ren\u00e9e Roy',
        recipientProfiles: 'https://www.linkedin.com/in/sam-sample,https://www.linkedin.com/in/ren%C3%A9e-roy',
        date: '2024-01-02 03:04:05 UTC',
        subject: 'Plan',
        content: '<p>Hello</p>',
        attachments: 'https://files.example.com/a.pdf',
        draft: 'No',
      }])).toEqual([{
        conversationId: 'c1',
        title: 'Project, phase 2',
        senderName: 'Jane Example',
        senderProfile: 'linkedin.com/in/jane-example',
        recipientText: 'Sam Sample, Ren\u00e9e Roy',
        recipientProfiles: ['linkedin.com/in/sam-sample', 'linkedin.com/in/ren\u00e9e-roy'],
        timestamp: 1704164645,
        subject: 'Plan',
        content: '<p>Hello</p>',
        hasAttachment: true,
        draft: false,
      }])
    })

    it('reads an export without the attachment and draft columns', () => {
      expect(message({ content: 'Old' }, without('attachments', 'draft'))).toMatchObject({
        content: 'Old', hasAttachment: false, draft: false,
      })
    })

    it('reads an export that holds only the required columns', () => {
      expect(message({}, { columns: ['content', 'date', 'from', 'conversationId'] })).toEqual({
        conversationId: 'conversation-1',
        title: null,
        senderName: 'Jane Example',
        senderProfile: null,
        recipientText: null,
        recipientProfiles: [],
        timestamp: 1704164645,
        subject: '',
        content: 'Hello',
        hasAttachment: false,
        draft: false,
      })
    })

    it.each(['RECIPIENT PROFILE URL', 'RECIPIENT PROFILE URLS', 'Recipient Profile Url'])(
      'reads the recipient addresses from the column %s', (header) => {
        expect(message({}, { headers: { recipientProfiles: header } }).recipientProfiles)
          .toEqual(['linkedin.com/in/sam-sample'])
      })

    it('names the missing required columns as LinkedIn does', () => {
      const missing = (columns: readonly MessageKey[]) => readMessages(Buffer.from(messagesCsv([{}], { columns })))
      expect(missing(['title', 'to', 'subject'])).toEqual({
        kind: 'missing-columns', columns: ['CONVERSATION ID', 'FROM', 'DATE', 'CONTENT'],
      })
      expect(missing(['conversationId', 'from', 'content'])).toEqual({ kind: 'missing-columns', columns: ['DATE'] })
    })

    it('reports a damaged file without any rows', () => {
      const file = cutAfter('"Second')(messagesCsv([{ content: 'First' }, { content: 'Second, cut' }]))
      expect(readMessages(file)).toEqual({ kind: 'damaged' })
    })

    it('gives no rows for a file with only a header', () => {
      expect(messages([])).toEqual([])
    })

    it('reads every folder alike', () => {
      const folders = ['INBOX', 'ARCHIVE', 'SPAM', 'INMAIL', 'SPONSORED', '']
      const rows = messages(folders.map((folder) => ({ folder })))
      expect(rows).toEqual(folders.map(() => message({}, without('folder'))))
    })

    it('trims the conversation id, and gives an empty one when it is blank', () => {
      expect(message({ conversationId: ' \tc1 ' }).conversationId).toBe('c1')
      expect(message({ conversationId: ' \t ' }).conversationId).toBe('')
      expect(message({ conversationId: '' }).conversationId).toBe('')
    })

    it('keeps the other texts exactly as they are in the file', () => {
      const cells = {
        title: ' A  title ', from: ' Jane  Example ', to: ' Sam, Ren\u00e9e ', subject: ' Hi ', content: '\r\n a <b@example.com>\n ',
      }
      expect(message(cells)).toMatchObject({
        title: cells.title, senderName: cells.from, recipientText: cells.to, subject: cells.subject, content: cells.content,
      })
    })

    it.each(['', ' \t\u00a0'])('gives null for a blank title, sender or recipient text, but keeps blank text: %j', (blank) => {
      expect(message({ title: blank, from: blank, to: blank, subject: blank, content: blank })).toMatchObject({
        title: null, senderName: null, recipientText: null, subject: blank, content: blank,
      })
    })

    it.each(['', ' '])('keeps the name of a sender without an address: %j', (senderProfile) => {
      expect(message({ from: 'LinkedIn Member', senderProfile })).toMatchObject({
        senderName: 'LinkedIn Member', senderProfile: null,
      })
    })

    it.each([
      ['no address', '', []],
      ['only blanks', ' , ,', []],
      ['blanks around and between', ' https://www.linkedin.com/in/a , ,,linkedin.com/in/B/ ,', ['linkedin.com/in/a', 'linkedin.com/in/b']],
      // One entry per recipient: a row with two recipients must not look like a row with one.
      ['the same address twice', 'https://www.linkedin.com/in/a,linkedin.com/in/A', ['linkedin.com/in/a', 'linkedin.com/in/a']],
      ['an encoded comma', 'https://www.linkedin.com/in/a%2Cb', ['linkedin.com/in/a,b']],
    ])('splits recipient addresses: %s', (_case, recipientProfiles, expected) => {
      expect(message({ recipientProfiles }).recipientProfiles).toEqual(expected)
    })

    it.each([['Yes', true], ['yes', true], ['YES', true], ['No', false], ['', false], ['Yes, later', false], ['true', false]])(
      'reads the draft mark %j as %s', (draft, expected) => {
        expect(message({ draft }).draft).toBe(expected)
      })

    it.each([['', false], [' \t\n', false], ['https://files.example.com/a.pdf', true]])(
      'reads the attachments cell %j as %s', (attachments, expected) => {
        expect(message({ attachments }).hasAttachment).toBe(expected)
      })

    it('keeps no attachment address in any row', () => {
      const address = 'https://files.example.com/secret-token/a.pdf'
      const rows = messages([{ attachments: address }, { attachments: `${address} ${address}`, content: '', draft: 'Yes' }])
      expect(rows.map((row) => row.hasAttachment)).toEqual([true, true])
      expect(JSON.stringify(rows)).not.toContain('files.example.com')
    })
  })

  describe('message times', () => {
    const time = (date: string) => message({ date }).timestamp
    const utc = (text: string) => Date.parse(text) / 1000

    afterEach(() => { vi.unstubAllEnvs() })

    it.each(['America/Toronto', 'Asia/Shanghai', 'UTC'])('are read as UTC on a machine set to %s', (zone) => {
      vi.stubEnv('TZ', zone)
      // Proves that the zone took effect in this process.
      expect(new Date(2024, 0, 2).getTimezoneOffset()).toBe({ 'America/Toronto': 300, 'Asia/Shanghai': -480, UTC: 0 }[zone])
      expect(time('2024-01-02 03:04:05 UTC')).toBe(1704164645)
      // An hour that Toronto skips.
      expect(time('2024-03-10 02:30:00 UTC')).toBe(utc('2024-03-10T02:30:00Z'))
    })

    it.each([
      ['2024-02-29 00:00:00 UTC', '2024-02-29T00:00:00Z'],
      ['2000-02-29 12:00:00 UTC', '2000-02-29T12:00:00Z'],
      ['2023-12-31 23:59:59 UTC', '2023-12-31T23:59:59Z'],
      ['1970-01-01 00:00:00 UTC', '1970-01-01T00:00:00Z'],
    ])('reads %s', (date, expected) => {
      expect(time(date)).toBe(utc(expected))
    })

    it.each([
      ['30 February', '2024-02-30 10:00:00 UTC'],
      ['29 February outside a leap year', '2023-02-29 10:00:00 UTC'],
      ['29 February 1900', '1900-02-29 10:00:00 UTC'],
      ['31 April', '2024-04-31 10:00:00 UTC'],
      ['month 0', '2024-00-10 10:00:00 UTC'],
      ['month 13', '2024-13-10 10:00:00 UTC'],
      ['day 0', '2024-01-00 10:00:00 UTC'],
      ['hour 24', '2024-01-02 24:00:00 UTC'],
      ['minute 60', '2024-01-02 10:60:00 UTC'],
      ['second 60', '2016-12-31 23:59:60 UTC'],
      // Date.UTC reads the years 0 to 99 as 1900 to 1999.
      ['a year below 100', '0024-01-02 03:04:05 UTC'],
      ['a space before', ' 2024-01-02 03:04:05 UTC'],
      ['a space after', '2024-01-02 03:04:05 UTC '],
      ['a line break after', '2024-01-02 03:04:05 UTC\n'],
      ['no zone', '2024-01-02 03:04:05'],
      ['another zone', '2024-01-02 03:04:05 EST'],
      ['a lower-case zone', '2024-01-02 03:04:05 utc'],
      ['the ISO form', '2024-01-02T03:04:05Z'],
      ['one digit', '2024-1-2 03:04:05 UTC'],
      ['another order', '01/02/2024 03:04:05 UTC'],
      ['words', 'yesterday'],
      ['nothing', ''],
    ])('are unreadable with %s, and the row stays', (_case, date) => {
      expect(message({ date, content: 'Still here' })).toMatchObject({ timestamp: null, content: 'Still here' })
    })
  })

  describe('readMemberName', () => {
    const member = (rows: CsvRows<ProfileKey>, options?: CsvOptions<ProfileKey>) =>
      readMemberName(Buffer.from(profileCsv(rows, options)))

    it('joins the first and last name', () => {
      expect(member([{ firstName: 'Ren\u00e9e', lastName: 'van Roy' }])).toBe('Ren\u00e9e van Roy')
      expect(member([{ firstName: ' Sam ', lastName: ' Sample ' }])).toBe('Sam Sample')
    })

    it('finds the header in any order, below other lines', () => {
      expect(member([{}], { columns: ['headline', 'lastName', 'firstName'], preamble: ['Notes:', 'A "stray quote'] }))
        .toBe('Sam Sample')
    })

    it('gives the only part there is', () => {
      expect(member([{ firstName: 'Sam', lastName: ' ' }])).toBe('Sam')
      expect(member([{ firstName: '', lastName: 'Sample' }])).toBe('Sample')
    })

    it('uses the first row only', () => {
      expect(member([{}, { firstName: 'Jane', lastName: 'Example' }])).toBe('Sam Sample')
      expect(member([{ firstName: '', lastName: '' }, { firstName: 'Jane', lastName: 'Example' }])).toBeNull()
    })

    it('gives null when there is no name', () => {
      expect(member([{ firstName: ' ', lastName: '\t' }])).toBeNull()
      expect(member([])).toBeNull()
    })

    it('gives null for a closed account, whose name is split over the two columns', () => {
      expect(member([{ firstName: 'LinkedIn', lastName: 'Member' }])).toBeNull()
    })

    it('gives null when the file is unreadable or has no name columns', () => {
      expect(readMemberName(Buffer.from(''))).toBeNull()
      expect(readMemberName(Buffer.from([0xff, 0xfe, 0x00]))).toBeNull()
      expect(readMemberName(cutAfter('"Tester')(profileCsv([{ headline: 'Tester, cut' }])))).toBeNull()
      expect(member([{}], { columns: ['firstName', 'headline'] })).toBeNull()
    })
  })
})

describe('readExport', () => {
  let dir: string
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkedin-export-')) })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  function openFolder(files: ExportFiles): Promise<ExportSource> {
    const root = path.join(dir, 'export')
    fs.mkdirSync(root)
    writeFolder(root, files)
    return openExport([root], { verify: true })
  }
  function openZip(files: ExportFiles, options?: ZipOptions): Promise<ExportSource> {
    const file = path.join(dir, 'export.zip')
    writeZip(file, files, options)
    return openExport([file], { verify: true })
  }
  const INPUTS = [{ input: 'folder', open: openFolder }, { input: 'zip', open: openZip }]

  /** A messages.csv with one message per text. */
  const holding = (...contents: readonly string[]): string => messagesCsv(contents.map((content) => ({ content })))
  const named = (firstName: string, lastName: string): string => profileCsv([{ firstName, lastName }])
  const withoutDate = messagesCsv([{}], { columns: ['conversationId', 'from', 'content'] })
  const cut = cutAfter('"Cut')(holding('Before', 'Cut, here'))

  /** The message texts per file. */
  async function contents(source: ExportSource): Promise<string[][]> {
    const result = await readExport(source)
    if (!result.ok) throw new Error(`expected rows, got ${result.failure.kind}`)
    return result.files.map((rows) => rows.map((row) => row.content))
  }
  /** Compares the whole result, so that a failure holds no rows, no path and no error. */
  async function expectFailure(source: ExportSource, failure: ReadFailure): Promise<void> {
    expect(await readExport(source)).toStrictEqual({ ok: false, failure })
  }

  describe.each(INPUTS)('from a $input', ({ open }) => {
    it('returns the rows of each message file, and the member name', async () => {
      const first = messagesCsv([{ content: 'One' }, { content: 'Two', attachments: 'https://files.example.com/a' }])
      const second = holding('Three')
      const source = await open({ 'b/messages.csv': second, 'a/messages.csv': first, 'Profile.csv': profileCsv([{}]) })
      const rows = [first, second].map((file) => {
        const read = readMessages(Buffer.from(file))
        return read.kind === 'ok' ? read.rows : null
      })
      expect(await readExport(source)).toStrictEqual({ ok: true, files: rows, memberName: 'Sam Sample' })
      expect(rows.map((file) => file?.length)).toEqual([2, 1])
    })

    it('finds the files in any letter case and at any depth, and opens no other file', async () => {
      const wanted = {
        'Export/Part 1/Deep/MESSAGES.CSV': holding('Deep'),
        'Export/messages.csv': holding('Middle'),
        'Messages.csv': holding('Top'),
        'Export/PROFILE.csv': profileCsv([{}]),
      }
      const source = await open({
        ...wanted,
        // Taking any of these would change the texts or the name, or give a failure.
        'learning_coach_messages.csv': holding('Coach'),
        'my messages.csv': holding('Mine'),
        'messages.csv.bak': holding('Backup'),
        'Other/messages.csv/other.csv': holding('In a folder with the name'),
        'guide_messages.csv': holding('Guide'),
        'Profile Summary.csv': named('Jane', 'Example'),
        'Connections.csv': cut,
        '__MACOSX/._messages.csv': Buffer.from([0, 5, 22, 7, 255]),
      })
      const opened: string[] = []
      const watched = { ...source, read: (rel: string) => { opened.push(rel); return source.read(rel) } }
      const result = await readExport(watched)
      expect(result).toMatchObject({ ok: true, memberName: 'Sam Sample' })
      expect(opened.sort()).toEqual(Object.keys(wanted).sort())
      expect(await contents(source)).toEqual([['Deep'], ['Middle'], ['Top']])
    })

    it('gives a failure without any rows for one bad message file among good ones', async () => {
      const files = { 'a/messages.csv': holding('One'), 'b/messages.csv': cut, 'c/messages.csv': holding('Three') }
      await expectFailure(await open(files), { kind: 'damaged', file: 2, files: 3 })
    })

    it('says that there is no message file', async () => {
      const source = await open({ 'Profile.csv': profileCsv([{}]), 'learning_coach_messages.csv': holding('Coach') })
      await expectFailure(source, { kind: 'no-messages-file', zips: false })
    })

    it('tells a folder that only holds the downloaded zip files', async () => {
      await expectFailure(await open({ 'Export part 1.ZIP': 'not opened' }), { kind: 'no-messages-file', zips: true })
    })
  })

  describe('message files', () => {
    it('come in path order by character code, whatever the order of the source', async () => {
      // A locale would sort these another way: a, B, \u00e9, z.
      const files: Record<string, string> = {
        'z/messages.csv': holding('z'), '\u00e9/messages.csv': holding('\u00e9'),
        'a/messages.csv': holding('a'), 'B/messages.csv': holding('B'),
      }
      const source: ExportSource = {
        files: () => Object.freeze(Object.keys(files)),
        groups: () => [],
        read: async (rel) => Buffer.from(files[rel]),
        resolve: () => null,
      }
      expect(await contents(source)).toEqual([['B'], ['a'], ['z'], ['\u00e9']])
    })

    it('without rows keep their place', async () => {
      const source = await openFolder({ 'a/messages.csv': holding(), 'b/messages.csv': holding('One') })
      expect(await contents(source)).toEqual([[], ['One']])
    })

    it('may all be without rows', async () => {
      const source = await openFolder({ 'messages.csv': holding() })
      expect(await readExport(source)).toStrictEqual({ ok: true, files: [[]], memberName: null })
    })
  })

  describe('failures', () => {
    it('name the missing columns, and count message files only', async () => {
      const source = await openFolder({
        'Connections.csv': 'x', 'Profile.csv': profileCsv([{}]), 'a/messages.csv': holding('One'),
        'b/Profile.csv': profileCsv([{}]), 'c/messages.csv': withoutDate,
      })
      await expectFailure(source, { kind: 'missing-columns', file: 2, files: 2, columns: ['DATE'] })
    })

    it('report the first bad file in path order', async () => {
      await expectFailure(
        await openZip({ 'c/messages.csv': cut, 'b/messages.csv': withoutDate, 'a/messages.csv': holding('One') }),
        { kind: 'missing-columns', file: 2, files: 3, columns: ['DATE'] },
      )
      await expectFailure(
        await openFolder({ 'a/messages.csv': cut, 'b/messages.csv': withoutDate }),
        { kind: 'damaged', file: 1, files: 2 },
      )
    })

    const files = { 'a/messages.csv': holding('One'), 'b/messages.csv': holding('Two') }
    it.each<[string, ZipOptions]>([
      ['one changed letter', { alter: { 'b/messages.csv': replaceText('Two', 'Twa') } }],
      ['packed data that is cut', { alterPacked: { 'b/messages.csv': (packed) => packed.subarray(0, 20) } }],
      ['another length than stated', { statedLength: { 'b/messages.csv': 7 } }],
    ])('call a zip entry damaged with %s', async (_case, options) => {
      await expectFailure(await openZip(files, options), { kind: 'damaged', file: 2, files: 2 })
    })

    it('call a file damaged that can no longer be read', async () => {
      const source = await openFolder(files)
      fs.rmSync(path.join(dir, 'export', 'a'), { recursive: true })
      await expectFailure(source, { kind: 'damaged', file: 1, files: 2 })
    })
  })

  describe('member name', () => {
    async function memberName(profiles: ExportFiles, options?: ZipOptions): Promise<string | null> {
      const result = await readExport(await openZip({ 'messages.csv': holding('One'), ...profiles }, options))
      // Whatever the profile files hold, the messages are read.
      expect(result).toMatchObject({ ok: true, files: [[{ content: 'One' }]] })
      return result.ok ? result.memberName : null
    }

    it('is not available without a profile file', async () => {
      expect(await memberName({})).toBeNull()
    })

    it('is the same in files that differ only in letter case, spacing or Unicode form: the first one is returned', async () => {
      expect(await memberName({
        'c/Profile.csv': named('Ren\u00e9e', 'Roy'),
        'b/PROFILE.CSV': named('RENE\u0301E', 'ROY'),
        'a/profile.csv': named('Rene\u0301e ', ' roy'),
      })).toBe('Rene\u0301e roy')
    })

    it.each<[string, string | Buffer]>([
      ['another name', named('Jane', 'Example')],
      ['no name', named('', ' ')],
      ['no row', profileCsv([])],
      ['the name of a closed account', named('LinkedIn', 'Member')],
      ['no name columns', profileCsv([{}], { columns: ['headline'] })],
      ['a table that is cut', cutAfter('"Tester')(profileCsv([{ headline: 'Tester, cut' }]))],
    ])('is not available when one of two files holds %s', async (_case, other) => {
      expect(await memberName({ 'a/Profile.csv': profileCsv([{}]), 'b/Profile.csv': other })).toBeNull()
    })

    it.each(['a/Profile.csv', 'b/Profile.csv'])('is not available when %s is a damaged zip entry', async (damaged) => {
      const profiles = { 'a/Profile.csv': profileCsv([{}]), 'b/Profile.csv': profileCsv([{}]) }
      expect(await memberName(profiles, { alter: { [damaged]: replaceText('Tester', 'Taster') } })).toBeNull()
    })
  })
})
