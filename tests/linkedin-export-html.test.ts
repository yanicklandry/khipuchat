import { describe, it, expect } from 'vitest'
import { contentToText } from '../src/platforms/linkedin/export/html-text'

// Every text, name and address here is invented.
const NBSP = '\u00a0'

/** [what, content, expected text] */
type Case = [string, string, string]

describe('contentToText: line breaks, blocks and lists', () => {
  it.each<Case>([
    ['<br>', 'one<br>two', 'one\ntwo'],
    ['<br/>', 'one<br/>two', 'one\ntwo'],
    ['<br /> with white space', 'one<br  />two<br\n>three', 'one\ntwo\nthree'],
    ['<BR>', 'one<BR>two', 'one\ntwo'],
    ['<br class="x">', 'one<br class="x">two', 'one\ntwo'],
    ['two breaks', 'one<br><br>two', 'one\n\ntwo'],
    ['paragraphs', '<p>one</p><p>two</p>', 'one\ntwo'],
    ['an empty paragraph between two', '<p>one</p><p><br></p><p>two</p>', 'one\n\ntwo'],
    ['text around a paragraph', 'one<p>two</p>three', 'one\ntwo\nthree'],
    ['div', '<div>one</div><div>two</div>', 'one\ntwo'],
    ['a bullet list', 'List:<ul><li>one</li><li>two</li></ul>end', 'List:\none\ntwo\nend'],
    ['a numbered list', '<ol><li>one</li><li>two</li></ol>', 'one\ntwo'],
    ['a list inside a list', '<ul><li>one<ul><li>two</li></ul></li><li>three</li></ul>', 'one\ntwo\nthree'],
    ['list items without closing tags', '<ul><li>one<li>two</ul>', 'one\ntwo'],
    ['inline tags', '<strong>a</strong><em>b</em><b>c</b><i>d</i><span style="x">e</span>', 'abcde'],
    ['upper-case names', '<P>one</p><Strong>two</STRONG>', 'one\ntwo'],
    ['line breaks at both ends', '<br>\n<p>one</p>\n<br>', 'one'],
    ['spaces at both ends', '<p> one </p>', ' one '],
    ['nothing but breaks', '<br><br>', ''],
    ['CRLF', '<p>one\r\ntwo</p>', 'one\ntwo'],
    ['CRLF written as entities', 'one&#13;&#10;two<br>', 'one\ntwo'],
  ])('%s', (_what, content, expected) => {
    expect(contentToText(content)).toBe(expected)
  })
})

describe('contentToText: links', () => {
  it.each<Case>([
    ['text then address', 'See <a href="https://example.com/a">the page</a>.', 'See the page (https://example.com/a).'],
    ['single quotes', "<a href='https://example.com/a'>page</a>", 'page (https://example.com/a)'],
    ['no quotes', '<a href=https://example.com/a target=_blank>page</a>', 'page (https://example.com/a)'],
    ['spaces around the equals sign', '<a HREF = "https://example.com/a">page</a>', 'page (https://example.com/a)'],
    ['> inside quotes', '<a title="a > b" href="https://example.com/?q=>">page</a>', 'page (https://example.com/?q=>)'],
    ['href inside another attribute', '<a title="x href=wrong" data-href="wrong" href="right">page</a>', 'page (right)'],
    ['an apostrophe outside a value', "<a it's href=\"https://example.com\">page</a>", 'page (https://example.com)'],
    ['text equal to the address', '<a href="https://example.com">https://example.com</a>', 'https://example.com'],
    ['equal once entities are decoded', '<a href="https://e.com/?a=1&amp;b=2">https://e.com/?a=1&amp;b=2</a>', 'https://e.com/?a=1&b=2'],
    ['no text', 'x <a href="https://example.com"></a> y', 'x https://example.com y'],
    ['no href', '<a name="top">page</a>', 'page'],
    ['an empty href', '<a href="">page</a>', 'page'],
    ['known tags inside', '<a href="u"><strong>big</strong> <em>page</em></a>', 'big page (u)'],
    ['equal text inside a tag', '<a href="u"><span>u</span></a>', 'u'],
    ['a block inside: the address stays with the text', 'Hi<a href="u"><p>page</p></a>bye', 'Hi\npage (u)\nbye'],
    ['never closed', '<p>see <a href="u">page</p>', 'see page (u)'],
    ['a second link before the first is closed', '<a href="u">one<a href="v">two</a>', 'one (u)two (v)'],
    ['a closing tag alone', 'one</a><br>two', 'one\ntwo'],
    ['parameters that look like entities', '<a href="https://e.com/?a=1&region=x&copy=2">page</a>', 'page (https://e.com/?a=1&region=x&copy=2)'],
  ])('%s', (_what, content, expected) => {
    expect(contentToText(content)).toBe(expected)
  })
})

describe('contentToText: entities', () => {
  it.each<Case>([
    ['named and numeric', '<p>a &amp; b &eacute; &#39;c&#39; &#x1F44B;</p>', "a & b é 'c' 👋"],
    ['a no-break space stays one', '<p>a&nbsp;b</p>', `a${NBSP}b`],
    ['never become tags', '<p>&lt;p&gt;x&lt;/p&gt; &lt;br&gt;</p>', '<p>x</p> <br>'],
    ['are decoded once', '<p>&amp;lt;</p>', '&lt;'],
    ['unknown ones and a plain & stay', '<p>AT&T &unknown;</p>', 'AT&T &unknown;'],
  ])('%s', (_what, content, expected) => {
    expect(contentToText(content)).toBe(expected)
  })
})

describe('contentToText: unknown tags in HTML stay as text', () => {
  it.each<Case>([
    ['an unknown tag', '<p>a <video src="x"> b</p>', 'a <video src="x"> b'],
    ['addresses', 'Ann <name@example.com><br><b@example.com> <https://example.com>', 'Ann <name@example.com>\n<b@example.com> <https://example.com>'],
    ['a longer name', '<p>a <pre>b</pre></p>', 'a <pre>b</pre>'],
    ['a tag that never ends', 'one<br>two <a href="u', 'one\ntwo <a href="u'],
    ['a < before the end of the tag', '<p>if a <b and c</p>', 'if a <b and c'],
  ])('%s', (_what, content, expected) => {
    expect(contentToText(content)).toBe(expected)
  })
})

describe('contentToText: content that is not HTML is unchanged', () => {
  it.each([
    ['empty', ''],
    ['plain text with CRLF and entities', '\r\nAT&amp;T &lt;p&gt;\r\n\r\nbye &nbsp;\r\n'],
    ['an address', 'Ann <name@example.com>'],
    ['an address that starts like a tag', 'Ben <b@example.com>, Pat <p@example.com> &amp; </b>'],
    ['an address in brackets', '<https://example.com/a?b=1&amp;c=2>'],
    ['a lone opening tag', 'use <p> here &amp; there'],
    ['a lone link', '<a href="https://example.com">page'],
    ['a lone closing tag', 'one</p>\r\ntwo'],
    ['the closing tag of another name', '<p>one</div>\r\ntwo'],
    ['closing before opening', '</p>one<p>'],
    ['a pair of an unknown tag', '<video>&amp;</video>'],
    ['a br that never ends', 'one <br'],
    ['a longer name than br', 'one <break> two'],
    ['a space before the name', 'a < br > b, 1 < 2'],
    ['written as entities', '&lt;br&gt;'],
  ])('%s', (_what, content) => {
    expect(contentToText(content)).toBe(content)
  })
})

describe('contentToText: time grows in line with length', () => {
  const MB = 1024 * 1024
  const fill = (unit: string, length: number): string => unit.repeat(Math.ceil(length / unit.length))
  /** Processor time, which other programs do not add to as they do to clock time. Best of a few runs. */
  const bestMs = (content: string): number => {
    let best = Infinity
    for (let run = 0; run < 4; run++) {
      const start = process.cpuUsage()
      contentToText(content)
      const { user, system } = process.cpuUsage(start)
      best = Math.min(best, (user + system) / 1000)
    }
    return best
  }

  // '<br>' in front makes the content HTML, so that it is also converted.
  it.each<[string, string, string, string?]>([
    ['opening tags without closing ones', '', '<p>'],
    ['the same, converted', '<br>', '<p>'],
    ['links never closed', '<br>', '<a href="u">x'],
    ['tags that never end', '<br>', '<a href="'],
    ['tags that never end, quotes that pair up', '<br>', '<a " ="'],
    ['one tag that never ends', '<br><a ', 'x= '],
    ['white space in a tag', '<br><a x', ' '],
    ['one long tag that ends', '<br><p>x</p><a ', 'x= y ', '>'],
    ['white space in a tag that ends', '<br><a x', ' ', '>'],
    ['names only', '<br>', '<a '],
    ['angle brackets', '<br>', '<'],
    ['ampersands', '<br>', '&'],
    ['line breaks before text', '<br>x', '\n'],
  ])('1 MB: %s', (_what, start, unit, end = 'y') => {
    const content = (length: number): string => start + fill(unit, length) + end
    const small = bestMs(content(MB / 8))
    const large = bestMs(content(MB))
    // 8 times the length: linear is about 8 times, quadratic about 64. The added time covers tiny values.
    expect(large).toBeLessThan(small * 24 + 50)
  }, 30_000)

  it('converts 1 MB of unclosed tags to the right text', () => {
    const count = Math.ceil(MB / 4)
    expect(contentToText('<br>' + '<p>x'.repeat(count))).toBe(Array(count).fill('x').join('\n'))
  })
})
