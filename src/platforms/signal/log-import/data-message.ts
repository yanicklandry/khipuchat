/**
 * The fields of a data message as signal-cli 0.14.11 prints them
 * (ReceiveMessageHandler.printDataMessage), in that order. Only what the archive
 * keeps is read; the rest is matched so that the end of the body is certain.
 */

import type { SignalAttachment } from '../cli-types'
import { block, line, many, optional, seq, text as textUpTo, type Step } from './matcher'

export interface DataDraft {
  timestamp: number
  body: string | null
  groupId: string | null
  groupName: string | null
  quoteId: number | null
  quoteAuthor: string | null
  attachments: SignalAttachment[]
}

export const EMPTY_DATA: DataDraft = {
  timestamp: 0, body: null, groupId: null, groupName: null, quoteId: null, quoteAuthor: null, attachments: [],
}

type S = Step<DataDraft>
const TIME = String.raw`\d+ \(\d{4,}-\d\d-\d\dT[\d:.]+Z\)`

/** `- “Name” id: 0 (length: 5)`, `- BOLD: 0 (length: 5)` */
const RANGE = String.raw`- .+: \d+ \(length: \d+\)`

const FIELD_ALONE =
  /^(?:Envelope from: .*|Message timestamp: \d+ \(.+\)|With profile key|Profile key update|Is end session|Is Expiration update: true|Expires in: \d+ seconds)$/s
/** A heading alone may be part of a text; followed by its first line it is a field. */
const FIELD_HEADS: ReadonlyArray<[RegExp, RegExp]> = [
  [/^(?:Group info|Story reply|Group call update|Sticker|Reaction|Quote|Pin Message|Unpin Message|Admin Delete):$/, /^ {2,}[A-Z][\w ]*: /],
  [/^Previews:$/, /^ *- Preview$/],
  [/^Contacts:$/, /^ *- Contact:$/],
  [/^Attachments:$/, /^ *- Attachment:$/],
  [/^- Attachment:$/, /^ *Content-Type: /],
  [/^- Preview$/, /^ *Title: /],
  // A name may hold a line break, so that only its opening quote is on the line.
  [/^(?:Mentions|Text styles):$/, new RegExp(`^ *(?:- “.*|${RANGE})$`, 's')],
]

/**
 * A text that would go on over one of these holds something this grammar does
 * not know: better an unreadable entry than fields stored as words.
 */
function isField(lines: readonly string[], at: number): boolean {
  const here = lines[at]!.trimStart()
  return FIELD_ALONE.test(here) || FIELD_HEADS.some(([head, first]) => head.test(here) && first.test(lines[at + 1] ?? ''))
}

export const text = <T>(prefix: string, read?: (draft: T, value: string) => T): Step<T> => textUpTo(prefix, isField, read)

/** `“Name” identifier` or a bare identifier. */
export function parseContact(printed: string): { id: string; name: string | null } | null {
  const named = /^“([^]*)” (\S+)$/.exec(printed)
  if (named) return { id: named[2]!, name: named[1]! }
  return /^\S+$/.test(printed) ? { id: printed, name: null } : null
}

/** Changes the attachment being read, the last one. */
const patch = (d: DataDraft, fields: Partial<SignalAttachment>): DataDraft => ({
  ...d,
  attachments: [...d.attachments.slice(0, -1), { ...d.attachments.at(-1)!, ...fields }],
})

/** `Dimensions: 0x480` is how an unknown side is printed. */
const side = (printed: string | undefined): number | undefined => Number(printed) || undefined

/** One attachment; `keep` is false for previews and quotes, whose files are not part of the message. */
function attachment(indent: string, keep: boolean): S {
  const p = (rest: string): RegExp => new RegExp(`^${indent}${rest}$`, 's')
  const read = (fields: (g: readonly string[]) => Partial<SignalAttachment>) =>
    keep ? (d: DataDraft, g: readonly string[]) => patch(d, fields(g)) : undefined
  return seq<DataDraft>(
    line(p('Content-Type: (.*)'), keep
      ? (d, g) => ({ ...d, attachments: [...d.attachments, { id: '', contentType: g[1]! }] })
      : undefined),
    line(p('Type: (?:Pointer|Stream)')),
    optional(line(p('Id: (.+)'), read((g) => ({ id: g[1]! })))),
    optional(line(p(`Upload timestamp: ${TIME}`))),
    optional(text(`${indent}Caption: `)),
    optional(text(`${indent}Filename: `)),
    optional(line(p(String.raw`Size: (?:\d+ bytes|<unavailable>)(?: \(Preview is available: \d+ bytes\))?`))),
    optional(block(p('Thumbnail:'), `${indent}  `)),
    optional(line(p('Flags: .+'))),
    optional(line(p(String.raw`Dimensions: (\d+)x(\d+)`), read((g) => ({ width: side(g[1]), height: side(g[2]) })))),
    optional(line(p('Stored plaintext in: .+'))),
  )
}

/** `Poll Create: "question" (multi)`, then the options; both may hold line breaks. */
function pollCreate(indent: string): S {
  return function* (lines, at, draft) {
    if (!lines[at]?.startsWith(`${indent}Poll Create: "`)) return
    const end = lines.findIndex((l, i) => i >= at && /" \((?:multi|single)\)$/.test(l))
    if (end >= 0) yield* text<DataDraft>('')(lines, end, draft)
  }
}

/** Matches every field from `Message timestamp` on, each line starting with `indent`. */
export function dataMessage(indent: string): S {
  const deep = `${indent}  `
  const p = (rest: string): RegExp => new RegExp(`^${indent}${rest}$`, 's')
  const q = (rest: string): RegExp => new RegExp(`^${deep}${rest}$`, 's')
  const list = (heading: string, item: string): S => optional(seq<DataDraft>(line(p(heading)), many(line(p(item)))))
  const flag = (words: string): S => optional(line(p(words)))
  const section = (heading: string): S => optional(block(p(heading), deep))

  const quote = seq<DataDraft>(
    line(p('Quote:')),
    line(q(String.raw`Id: (\d+)`), (d, g) => ({ ...d, quoteId: Number(g[1]) })),
    text(`${deep}Author: `, (d, author) => ({ ...d, quoteAuthor: parseContact(author)?.id ?? null })),
    optional(line(q('Group Id: .+'))),
    optional(text(`${deep}Text: `)),
    optional(seq<DataDraft>(line(q('Mentions:')), many(line(q(RANGE))))),
    optional(seq<DataDraft>(line(q('Attachments:')), many(seq<DataDraft>(line(q('- Attachment:')), attachment(`${deep}  `, false))))),
  )
  const preview = seq<DataDraft>(
    line(p('- Preview')),
    text(`${deep}Title: `),
    text(`${deep}Description: `),
    line(q(`Date: ${TIME}`)),
    text(`${deep}Url: `),
    optional(seq<DataDraft>(line(q('Image:')), attachment(`${deep}  `, false))),
  )
  return seq<DataDraft>(
    line(p(String.raw`Message timestamp: (\d+) \(.+\)`), (d, g) => ({ ...d, timestamp: Number(g[1]) })),
    flag('=VIEW ONCE='),
    optional(text(`${indent}Body: `, (d, body) => ({ ...d, body }))),
    optional(seq<DataDraft>(
      line(p('Group info:')),
      line(q('Id: (.+)'), (d, g) => ({ ...d, groupId: g[1]! })),
      text(`${deep}Name: `, (d, name) => ({ ...d, groupName: name === '<Unknown group>' ? null : name || null })),
      line(q(String.raw`Revision: \d+`)),
      line(q('Type: (?:UPDATE|DELIVER)')),
    )),
    section('Story reply:'),
    section('Group call update:'),
    optional(seq<DataDraft>(line(p('Previews:')), many(preview))),
    optional(seq<DataDraft>(line(p('Contacts:')), many(block(p('- Contact:'), deep)))),
    section('Sticker:'),
    flag('Is end session'),
    flag('Is Expiration update: true'),
    flag(String.raw`Expires in: \d+ seconds`),
    flag('Profile key update'),
    flag('With profile key'),
    section('Reaction:'),
    optional(quote),
    flag(String.raw`Remote delete message: timestamp = \d+`),
    list('Mentions:', RANGE),
    list('Text styles:', RANGE),
    optional(seq<DataDraft>(line(p('Attachments:')), many(seq<DataDraft>(line(p('- Attachment:')), attachment(deep, true))))),
    optional(pollCreate(indent)),
    flag(String.raw`Poll Vote: ".+" \(${TIME}\) selected [\d,]* \(vote #\d+\)`),
    flag(`Poll Terminate: ${TIME}`),
    section('Pin Message:'),
    section('Unpin Message:'),
    section('Admin Delete:'),
  )
}
