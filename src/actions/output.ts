// Bounded output capture and the result line protocol (Req 7.6, 7.7). Pure.
import { StringDecoder } from 'node:string_decoder'
import { CONTROL_CHARS } from './params-schema'

/** Keeps the last `maxChars` characters of a stream, whatever its size. */
export class TailBuffer {
  private text_ = ''
  private bytes = 0
  private cut_ = false
  private readonly decoder = new StringDecoder('utf8')
  constructor(private readonly maxChars: number) {}
  push(chunk: Buffer): void {
    this.bytes += chunk.length
    this.text_ += this.decoder.write(chunk)
    if (this.text_.length > this.maxChars * 2) { this.text_ = this.text_.slice(-this.maxChars); this.cut_ = true }
  }
  /** Call once, at the end. */
  text(): string {
    const all = this.text_ + this.decoder.end()
    if (all.length > this.maxChars) this.cut_ = true
    return all.slice(-this.maxChars)
  }
  /** True when earlier output was discarded (so the first kept line may be partial). */
  get cut(): boolean { return this.cut_ }
  get totalBytes(): number { return this.bytes }
}

export interface ResultLines { readonly url: string | null; readonly summary: string | null }

const URL_LINE = /^KHIPU_RESULT_URL=(\S{1,500})$/
const SUMMARY_LINE = /^KHIPU_RESULT_SUMMARY=(.+)$/
const CONTROL_GLOBAL = new RegExp(CONTROL_CHARS.source, 'g')

function httpsUrl(raw: string): string | null {
  try {
    const u = new URL(raw)
    return u.protocol === 'https:' && u.username === '' && u.password === '' ? raw : null
  } catch { return null }
}

/**
 * The last https result link and the last summary line (at most 200 characters) in the stdout
 * tail. When the tail was cut, its first line is partial and is ignored.
 */
export function parseResultLines(stdoutTail: string, cut = false): ResultLines {
  let url: string | null = null
  let summary: string | null = null
  const lines = stdoutTail.split('\n')
  for (const raw of cut ? lines.slice(1) : lines) {
    const line = raw.replace(/\r$/, '')
    const u = URL_LINE.exec(line)
    if (u !== null) { const ok = httpsUrl(u[1]); if (ok !== null) url = ok }
    const s = SUMMARY_LINE.exec(line)
    if (s !== null) {
      const clean = s[1].replace(CONTROL_GLOBAL, '').trim().slice(0, 200)
      if (clean !== '') summary = clean
    }
  }
  return { url, summary }
}
