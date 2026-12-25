/**
 * Splits the signal-cli daemon log into the entries its ReceiveMessageHandler
 * printed, one per received envelope. The program's own log lines (and their
 * stack traces) go to the same file and are told apart by their form.
 *
 * An entry starts with three lines no message is expected to hold in a row. It
 * is plain text, so a message that quotes a whole entry cannot be told apart
 * from a real one.
 */

/** `INFO  SocketHandler - ...`, or with a time and a thread in front when the daemon runs with `-v`. */
const LOGGER_LINE =
  /^(?:\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:?\d\d) \[.*\] )?(?:TRACE|DEBUG|INFO|WARN|ERROR) +[A-Za-z][\w.$]* - /
const EXCEPTION_LINE = /^[a-z]\w*(?:\.[\w$]+)*\.[\w$]*(?:Exception|Error|Throwable)(?:: .*)?$/
const TRACE_LINE = /^(?:\t+(?:at |\.\.\. \d+ |Suppressed: |Caused by: )|Caused by: )/
/** What the Java runtime itself warns about, followed by an empty line. */
const RUNTIME_LINE =
  /^WARNING: (?:A (?:restricted|terminally deprecated) method |Restricted methods |Use --|Please consider |[\w.$/]+::[\w$<>]+ )/

const HEADER_START = 'Envelope from: '
const HEADER = /^Envelope from: (.+) \(device: \d+\) to (\S+)$/s
const TIMESTAMP = /^Timestamp: (\d+) \(\d{4,}-\d\d-\d\dT[\d:.]+Z\)$/
const SERVER_TIMES = /^Server timestamps: received: \d+ \(.+\) delivered: \d+ \(.+\)$/
/** A profile name may hold line breaks. */
const MAX_NAME_LINES = 4

export interface LogEntry {
  /** As printed: `“Name” identifier`, an identifier, or `unknown source`. */
  from: string
  /** The identifier of the account that received it. */
  self: string
  timestamp: number
  /** The lines after the header, up to and including the empty line that ends the entry. */
  lines: string[]
  /** The same with the lines that look like the program's own, when some stand before that empty line. */
  withLoggerLines: string[] | null
}

interface Line { text: string; logger: boolean }

function markLoggerLines(lines: readonly string[]): Line[] {
  let last: 'logger' | 'runtime' | null = null
  return lines.map((text) => {
    if (LOGGER_LINE.test(text)) last = 'logger'
    else if (RUNTIME_LINE.test(text)) last = 'runtime'
    else if (last === 'runtime' && text === '') {
      last = null
      return { text, logger: true }
    } else if (last !== 'logger' || !(EXCEPTION_LINE.test(text) || TRACE_LINE.test(text))) last = null
    return { text, logger: last !== null }
  })
}

function readHeader(lines: readonly string[], at: number): { from: string; self: string; timestamp: number; next: number } | null {
  if (!lines[at]!.startsWith(HEADER_START)) return null
  for (let next = at + 1; next <= at + MAX_NAME_LINES; next++) {
    const header = HEADER.exec(lines.slice(at, next).join('\n'))
    const time = header && TIMESTAMP.exec(lines[next] ?? '')
    if (header && time && SERVER_TIMES.test(lines[next + 1] ?? '')) {
      return { from: header[1]!, self: header[2]!, timestamp: Number(time[1]), next: next + 2 }
    }
    if (lines[next]?.startsWith(HEADER_START)) return null
  }
  return null
}

/**
 * Every complete entry ends with an empty line. After the last one, a logger
 * line and whatever follows (an exception message may span lines) belong to the
 * program. Before it, a line of the program (a runtime warning has an empty line
 * of its own) may as well be part of a message: parse.ts decides.
 */
function entryLines(all: readonly Line[]): Pick<LogEntry, 'lines' | 'withLoggerLines'> {
  const end = all.reduce((last, l, i) => (l.text === '' ? i + 1 : last), 0)
  const after = all.slice(end)
  const drop = end > 0 && after[0]?.logger === true && !after.some((l) => l.text.startsWith(HEADER_START))
  const kept = drop ? all.slice(0, end) : all
  return {
    lines: kept.filter((l) => !l.logger).map((l) => l.text),
    withLoggerLines: kept.some((l) => l.logger) ? kept.map((l) => l.text) : null,
  }
}

export function splitEntries(text: string): LogEntry[] {
  // What follows the last line break is not a line.
  const all = markLoggerLines(text.split('\n').slice(0, -1))
  const own = all.flatMap((l, i) => (l.logger ? [] : [i]))
  const texts = own.map((i) => all[i]!.text)
  const found: Array<{ header: NonNullable<ReturnType<typeof readHeader>>; first: number; start: number }> = []
  for (let k = 0; k < texts.length; k++) {
    const header = readHeader(texts, k)
    if (!header) continue
    found.push({ header, start: own[k]!, first: own[header.next - 1]! + 1 })
    k = header.next - 1
  }
  return found.map(({ header, first }, n) => ({
    from: header.from,
    self: header.self,
    timestamp: header.timestamp,
    ...entryLines(all.slice(first, found[n + 1]?.start ?? all.length)),
  }))
}
