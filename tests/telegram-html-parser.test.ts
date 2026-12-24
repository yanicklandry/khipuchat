import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'

// package.json overrides htmlparser2 (CommonJS, pulled in by telegram) to use
// an ESM-only domutils. These tests load the real packages, with no mocks, so
// an override that breaks require() or the parser fails here and not in the
// Telegram sync.
const nodeRequire = createRequire(__filename)

type ParsedEntity = {
  readonly className: string
  readonly offset: number
  readonly length: number
  readonly url?: string
}

type HtmlParser = {
  parse(html: string): [string, ParsedEntity[]]
  unparse(text: string, entities: ParsedEntity[]): string
}

const loadParser = (): HtmlParser => {
  const { HTMLParser } = nodeRequire('telegram/extensions/html') as { HTMLParser: HtmlParser }
  return HTMLParser
}

describe('telegram HTML parser with the domutils override', () => {
  it('loads telegram through require()', () => {
    const telegram = nodeRequire('telegram') as { TelegramClient: unknown }
    expect(typeof telegram.TelegramClient).toBe('function')
  })

  it('parses tags, entities and links', () => {
    const [text, entities] = loadParser().parse(
      '<b>bold</b> &amp; <i>it</i> <a href="https://example.com/?a=1&amp;b=2">link</a>',
    )
    expect(text).toBe('bold & it link')
    expect(entities.map(({ className, offset, length }) => ({ className, offset, length }))).toEqual([
      { className: 'MessageEntityBold', offset: 0, length: 4 },
      { className: 'MessageEntityItalic', offset: 7, length: 2 },
      { className: 'MessageEntityTextUrl', offset: 10, length: 4 },
    ])
    expect(entities[2]?.url).toBe('https://example.com/?a=1&b=2')
  })

  it('writes the parsed message back to HTML', () => {
    const parser = loadParser()
    const [text, entities] = parser.parse('<b>bold</b> and <i>it</i>')
    expect(parser.unparse(text, entities)).toBe('<strong>bold</strong> and <em>it</em>')
  })

  it('gives htmlparser2 a working domutils', () => {
    const fromTelegram = createRequire(nodeRequire.resolve('telegram'))
    const { DomUtils, parseDocument } = fromTelegram('htmlparser2') as {
      DomUtils: { getElementsByTagName(name: string, nodes: unknown, recurse: boolean): unknown[]; textContent(node: unknown): string }
      parseDocument(html: string): unknown
    }
    const links = DomUtils.getElementsByTagName('a', parseDocument('<p><a>one</a><a>two</a></p>'), true)
    expect(links.map((link) => DomUtils.textContent(link))).toEqual(['one', 'two'])
  })
})
