import { describe, expect, it } from 'vitest'
import { parseArgs, summaryLines, USAGE, type CliArgs } from '../src/platforms/linkedin/export/cli'
import type { PlanCounts } from '../src/platforms/linkedin/export/plan-messages'

const ME = 'https://www.linkedin.com/in/sam-sample'

const args = (over: Partial<CliArgs> = {}): CliArgs => ({ input: 'export.zip', account: 'default', me: null, help: false, ...over })

const NO_INPUT = { error: 'Give the export folder or zip file.' }
const SEVERAL_INPUTS = { error: 'Give only one export folder or zip file. Put a path with spaces in quotes.' }
const BAD_ACCOUNT = { error: '--account takes 1 to 64 letters, digits, ".", "_" or "-"' }

describe('parseArgs', () => {
  it('reads one input, with the default account and no owner address', () => {
    expect(parseArgs(['export.zip'])).toEqual(args())
  })

  it.each([
    ['separate values', ['--account', 'work', '--me', ME, 'export.zip']],
    ['values after =', ['--account=work', `--me=${ME}`, 'export.zip']],
    ['the input first', ['export.zip', '--account', 'work', `--me=${ME}`]],
    ['the input between', ['--me', ME, 'export.zip', '--account=work']],
  ])('reads both options: %s', (_name, argv) => {
    expect(parseArgs(argv)).toEqual(args({ account: 'work', me: ME }))
  })

  it('cuts at the first = only, and keeps the address as typed', () => {
    expect(parseArgs(['export.zip', `--me=${ME}/?a=b`])).toEqual(args({ me: `${ME}/?a=b` }))
  })

  it('takes the last value of a repeated option', () => {
    expect(parseArgs(['export.zip', '--account', 'one', '--account=two'])).toEqual(args({ account: 'two' }))
  })

  it.each([[[]], [['--account', 'work']], [['']]])('refuses a command without an input: %j', (argv) => {
    expect(parseArgs(argv)).toEqual(NO_INPUT)
  })

  it('refuses several inputs without repeating them', () => {
    expect(parseArgs(['jane-one.zip', 'jane-two.zip'])).toEqual(SEVERAL_INPUTS)
    expect(parseArgs(['jane-one.zip', '--account', 'work', 'jane-two.zip'])).toEqual(SEVERAL_INPUTS)
  })

  it.each([
    ['--foo', '--foo'],
    ['--foo=secret', '--foo'],
    ['--foo:secret', '--foo'],
    ['--foo secret', '--foo'],
    ['--me-too=secret', '--me-too'],
    ['--ME=secret', '--ME'],
    ['-x', '-x'],
    ['-xsecret', '-x'],
    ['-x=secret', '-x'],
    // No standard input and no end-of-options mark: a path that starts with "-" is given as ./-x.
    ['-', '-'],
    ['--', '--'],
  ])('names the unknown option %s as %s', (given, named) => {
    expect(parseArgs([given, 'export.zip'])).toEqual({ error: `Unknown option: ${named}` })
  })

  it('does not show the value that follows an unknown option', () => {
    expect(parseArgs(['export.zip', '--foo', 'secret'])).toEqual({ error: 'Unknown option: --foo' })
    expect(parseArgs(['export.zip', '-x', 'secret'])).toEqual({ error: 'Unknown option: -x' })
  })

  it('takes an input that starts with "-" when it is given with its folder', () => {
    expect(parseArgs(['./-x'])).toEqual(args({ input: './-x' }))
  })

  describe.each(['--account', '--me'])('%s without a value', (option) => {
    it.each([
      ['at the end', ['export.zip', option]],
      ['empty after =', [`${option}=`, 'export.zip']],
      ['empty', [option, '', 'export.zip']],
      ['blank', [option, '   ', 'export.zip']],
      ['blank after =', [`${option}=  `, 'export.zip']],
      ['before another option', ['export.zip', option, '--account=work']],
      ['joined by another character', [`${option}:secret`, 'export.zip']],
    ])('is refused: %s', (_name, argv) => {
      expect(parseArgs(argv)).toEqual({ error: `${option} needs a value` })
    })
  })

  it.each(['a', 'A.b_c-9', '-work', 'x'.repeat(64)])('takes the account name %s', (name) => {
    expect(parseArgs(['export.zip', '--account', name])).toEqual(args({ account: name }))
    expect(parseArgs(['export.zip', `--account=${name}`])).toEqual(args({ account: name }))
  })

  it.each(['jane doe', 'jane/doe', 'jane@example.com', 'zoé', 'work\n', ' work', 'x'.repeat(65)])(
    'refuses the account name %j without repeating it', (name) => {
      expect(parseArgs(['export.zip', '--account', name])).toEqual(BAD_ACCOUNT)
      expect(parseArgs(['export.zip', `--account=${name}`])).toEqual(BAD_ACCOUNT)
    })

  it.each([
    [['--help']],
    [['-h']],
    [['export.zip', '--account', 'work', '--help']],
    [['--help', '--foo']],
    [['--foo', '--help']],
    [['one.zip', 'two.zip', '-h']],
    [['--account', 'not valid', '-h']],
    [['--account', '-h']],
    [['--me', '--help']],
  ])('gives help wherever it is asked, before any error: %j', (argv) => {
    expect(parseArgs(argv)).toEqual(args({ input: null, help: true }))
  })

  it('does not take a value after = as a request for help', () => {
    expect(parseArgs(['export.zip', '--me=--help'])).toEqual(args({ me: '--help' }))
  })
})

describe('USAGE', () => {
  const text = USAGE.replace(/\s+/g, ' ')

  it.each([
    'khipu import linkedin-export <folder-or-zip>',
    'https://www.linkedin.com/mypreferences/d/download-my-data',
    '"Download larger data archive"',
    '--account <name>',
    '(default: "default")',
    '--me <address>',
    'https://www.linkedin.com/in/...',
    '-h, --help',
    'a wrong address marks messages of someone else as sent by you, and importing again cannot correct that',
  ])('says: %s', (part) => {
    expect(text).toContain(part)
  })

  it('fits a terminal of 80 columns after its first line', () => {
    expect(USAGE.split('\n').slice(1).filter((line) => line.length > 80)).toEqual([])
  })
})

describe('summaryLines', () => {
  const counts: PlanCounts = { conversations: 12, drafts: 3, badDates: 4, empty: 5, noConversation: 0 }
  const DONE = 'Done: 12 conversations read, 340 messages added, 56 already present.'
  const LEFT_OUT = 'Left out: 3 drafts, 4 rows with an unreadable date, 5 empty rows.'
  const NOTE = 'Your profile was not recognised, so this import marked no message as sent by you. ' +
    'Run it again with your profile address: --me https://www.linkedin.com/in/... (nothing is duplicated).'

  it('gives the counts in two lines', () => {
    expect(summaryLines(counts, { added: 340, present: 56 }, true)).toEqual([DONE, LEFT_OUT])
  })

  it('adds the rows without a conversation id only when there are any', () => {
    expect(summaryLines({ ...counts, noConversation: 1 }, { added: 340, present: 56 }, true))
      .toEqual([DONE, LEFT_OUT, 'Skipped: 1 rows without a conversation id.'])
  })

  it('ends with the note when the owner is unknown', () => {
    expect(summaryLines({ ...counts, noConversation: 7 }, { added: 340, present: 56 }, false))
      .toEqual([DONE, LEFT_OUT, 'Skipped: 7 rows without a conversation id.', NOTE])
  })

  it.each([{ added: 1, present: 0 }, { added: 0, present: 1 }])('gives the note for any message: %j', (result) => {
    expect(summaryLines(counts, result, false)).toContain(NOTE)
  })

  it('gives only zeros and no note when there was no message', () => {
    const none: PlanCounts = { conversations: 0, drafts: 0, badDates: 0, empty: 0, noConversation: 0 }
    expect(summaryLines(none, { added: 0, present: 0 }, false)).toEqual([
      'Done: 0 conversations read, 0 messages added, 0 already present.',
      'Left out: 0 drafts, 0 rows with an unreadable date, 0 empty rows.',
    ])
  })
})
