/**
 * Splits the signal-cli daemon log into the entries its ReceiveMessageHandler
 * printed, one per received envelope. The program's own log lines (and their
 * stack traces) go to the same file and are taken out first, wherever they are.
 *
 * An entry starts with three lines no message is expected to hold in a row. It
 * is plain text, so a message that quotes a whole entry cannot be told apart
 * from a real one.
 */

/** `INFO  SocketHandler - ...`: level, padding, class, dash. */
const LOGGER_LINE = /^(?:TRACE|DEBUG|INFO|WARN|ERROR) +[A-Za-z][\w.$]* - /
const EXCEPTION_LINE = /^[a-z][\w]*(?:\.[\w$]+)+(?:Exception|Error|Throwable)(?:: .*)?$/
const TRACE_LINE = /^(?:\t+(?:at |\.\.\. \d+ |Suppressed: |Caused by: )|Caused by: )/

const HEADER = /^Envelope from: (.+) \(device: \d+\) to (\S+)$/
const TIMESTAMP = /^Timestamp: (\d+) \(\d{4,}-\d\d-\d\dT[\d:.]+Z\)$/
const SERVER_TIMES = /^Server timestamps: received: \d+ \(.+\) delivered: \d+ \(.+\)$/

export interface LogEntry {
  /** As printed: `“Name” identifier`, an identifier, or `unknown source`. */
  from: string
  /** The identifier of the account that received it. */
  self: string
  timestamp: number
  /** The lines after the header, up to and including the empty line that ends the entry. */
  lines: string[]
}

export function withoutLoggerLines(lines: readonly string[]): string[] {
  const out: string[] = []
  let inTrace = false
  for (const line of lines) {
    if (LOGGER_LINE.test(line)) { inTrace = true; continue }
    if (inTrace && (EXCEPTION_LINE.test(line) || TRACE_LINE.test(line))) continue
    inTrace = false
    out.push(line)
  }
  return out
}

export function splitEntries(text: string): LogEntry[] {
  const lines = withoutLoggerLines(text.split('\n'))
  // What follows the last line break is not a line.
  lines.pop()
  const entries: LogEntry[] = []
  for (let i = 0; i < lines.length; i++) {
    const header = HEADER.exec(lines[i]!)
    const time = header && TIMESTAMP.exec(lines[i + 1] ?? '')
    if (header && time && SERVER_TIMES.test(lines[i + 2] ?? '')) {
      entries.push({ from: header[1]!, self: header[2]!, timestamp: Number(time[1]), lines: [] })
      i += 2
    } else {
      entries.at(-1)?.lines.push(lines[i]!)
    }
  }
  return entries
}
