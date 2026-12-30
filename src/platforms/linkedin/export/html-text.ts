import { decodeHTML, decodeHTMLAttribute } from 'entities'

interface Tag {
  readonly name: string
  readonly closing: boolean
  /** Position of the `<`, and the position after the `>`. */
  readonly start: number
  readonly end: number
  readonly attributes: string
}

/** The start of a known tag: `<b>` and `<b class="x">`, but not `<b@example.com>`. */
const TAG_START = /<(\/?)(br|p|a|ul|ol|li|strong|em|b|i|span|div)(?=[\s/>])/gi
const ATTRIBUTE = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S*)))?/g
const BLOCKS: ReadonlySet<string> = new Set(['p', 'li', 'ul', 'ol', 'div'])

/** Plain text of a message's content. Content that is not HTML is returned unchanged. */
export function contentToText(content: string): string {
  return isHtml(content) ? convert(content) : content
}

/** A br tag, or a known tag followed later by its closing tag. */
function isHtml(content: string): boolean {
  const opened = new Set<string>()
  for (const tag of knownTags(content)) {
    if (tag.name === 'br' || (tag.closing && opened.has(tag.name))) return true
    if (!tag.closing) opened.add(tag.name)
  }
  return false
}

function* knownTags(content: string): Generator<Tag> {
  const pattern = new RegExp(TAG_START)
  for (let match = pattern.exec(content); match; match = pattern.exec(content)) {
    const attributesStart = pattern.lastIndex
    const close = tagClose(content, attributesStart)
    if (close === -1) continue
    pattern.lastIndex = close + 1
    yield {
      name: match[2].toLowerCase(),
      closing: match[1] === '/',
      start: match.index,
      end: close + 1,
      attributes: content.slice(attributesStart, close),
    }
  }
}

/**
 * Position of the `>` that ends a tag, or -1. A `>` inside a quoted value does not count. Any `<` ends the
 * search, so no part of the content is read again for each unclosed tag: the time stays linear.
 */
function tagClose(content: string, from: number): number {
  let quote = ''
  let afterEquals = false
  for (let i = from; i < content.length; i++) {
    const char = content[i]
    if (char === '<') return -1
    if (quote) {
      if (char === quote) quote = ''
    } else if (char === '>') {
      return i
    } else if (afterEquals && (char === '"' || char === "'")) {
      quote = char
      afterEquals = false
    } else if (char === '=') {
      afterEquals = true
    } else if (char.trim()) {
      afterEquals = false
    }
  }
  return -1
}

function convert(content: string): string {
  let out = ''
  let atLineStart = true
  let link: { readonly address: string; text: string } | null = null
  let position = 0

  // Link text is kept apart until the link ends, so that it can be compared with the address.
  const add = (text: string): void => {
    if (!text) return
    if (link) link.text += text
    else out += text
    atLineStart = text.endsWith('\n')
  }
  const endLink = (): void => {
    if (!link) return
    const text = linkText(link.text, link.address)
    link = null
    add(text)
  }

  for (const tag of knownTags(content)) {
    add(lf(decodeHTML(content.slice(position, tag.start))))
    position = tag.end
    if (tag.name === 'br') add('\n')
    else if (tag.name === 'a') {
      endLink()
      if (!tag.closing) link = { address: hrefOf(tag.attributes), text: '' }
    } else if (BLOCKS.has(tag.name) && !atLineStart) add('\n')
  }
  add(lf(decodeHTML(content.slice(position))))
  endLink()
  return trimLineBreaks(out)
}

/** The text, then the address in parentheses; the address alone when the text says nothing more. */
function linkText(text: string, address: string): string {
  if (!address) return text
  const shown = text.trimEnd()
  if (!shown) return text + address
  const after = text.slice(shown.length)
  return shown.trimStart() === address ? text : `${shown} (${address})${after}`
}

function hrefOf(attributes: string): string {
  for (const [, name, double, single, bare] of attributes.matchAll(ATTRIBUTE)) {
    // The attribute rules keep `&region=` in an address, which decodeHTML would read as `&reg`.
    if (name.toLowerCase() === 'href') return lf(decodeHTMLAttribute(double ?? single ?? bare ?? '')).trim()
  }
  return ''
}

function lf(text: string): string {
  return text.replace(/\r\n/g, '\n')
}

function trimLineBreaks(text: string): string {
  let start = 0
  let end = text.length
  while (start < end && text[start] === '\n') start++
  while (end > start && text[end - 1] === '\n') end--
  return text.slice(start, end)
}
