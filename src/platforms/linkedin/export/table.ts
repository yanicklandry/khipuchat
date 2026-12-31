// One CSV file of a LinkedIn export: bytes to rows, or the reason why it is not a valid table.
import { parse } from 'csv-parse/sync'

export interface ColumnSpec<K extends string> {
  /** Accepted header names per column, lower case. */
  readonly names: Readonly<Record<K, readonly string[]>>
  readonly required: readonly K[]
}
/** A column absent from the header gives null in every row; an empty cell gives ''. */
export type TableResult<K extends string> =
  | { readonly kind: 'ok'; readonly rows: ReadonlyArray<Readonly<Record<K, string | null>>> }
  | { readonly kind: 'missing-columns'; readonly columns: readonly K[] }
  | { readonly kind: 'damaged' }

const DAMAGED = { kind: 'damaged' } as const

/** The text of the file without its byte order mark; null when it is not valid UTF-8. */
function decode(data: Buffer): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return null
  }
}

/** Compared form of a header cell. */
const headerName = (cell: string): string => cell.trim().toLowerCase()

/** Cells of one line as header names. Commas inside quotes do not separate; a quote without its pair is plain text. */
function headerNames(line: string): string[] {
  const cells = line.replace(/"[^"]*"/g, (quoted) => quoted.replaceAll(',', ' ')).split(',')
  return cells.map((cell) => headerName(cell.trim().replace(/^"(.*)"$/, '$1')))
}

/** The text from the first line that names at least two known columns; null without such a line. */
function fromHeader(text: string, columnOf: ReadonlyMap<string, string>): string | null {
  for (let start = 0; start < text.length;) {
    const lineEnd = text.indexOf('\n', start)
    const end = lineEnd < 0 ? text.length : lineEnd
    const found = new Set<string>()
    for (const name of headerNames(text.slice(start, end))) {
      const column = columnOf.get(name)
      if (column !== undefined) found.add(column)
    }
    if (found.size >= 2) return text.slice(start)
    start = end + 1
  }
  return null
}

/** Strict parsing; null for any irregularity. The error is dropped on purpose: it holds the text of the row. */
function parseStrict(text: string): string[][] | null {
  try {
    return parse(text, { record_delimiter: ['\r\n', '\n'], skip_empty_lines: true })
  } catch {
    return null
  }
}

export function readTable<K extends string>(data: Buffer, spec: ColumnSpec<K>): TableResult<K> {
  const text = decode(data)
  if (text === null) return DAMAGED

  const columns = Object.keys(spec.names) as K[]
  const columnOf = new Map(columns.flatMap((column) => spec.names[column].map((name) => [name, column] as const)))
  const table = fromHeader(text, columnOf)
  if (table === null) return { kind: 'missing-columns', columns: spec.required }

  const records = parseStrict(table)
  if (records === null) return DAMAGED
  const [header = [], ...body] = records
  // Rows that end in a lone carriage return would all be taken for one long header.
  if (header.some((cell) => /\r(?!\n)/.test(cell))) return DAMAGED

  const position = new Map<K, number>()
  for (const [index, cell] of header.entries()) {
    const column = columnOf.get(headerName(cell))
    if (column === undefined) continue
    // Two cells for one column: choosing one could store wrong values.
    if (position.has(column)) return DAMAGED
    position.set(column, index)
  }
  const missing = spec.required.filter((column) => !position.has(column))
  if (missing.length > 0) return { kind: 'missing-columns', columns: missing }

  const cellOf = (record: readonly string[], column: K): string | null => {
    const index = position.get(column)
    return index === undefined ? null : (record[index] ?? null)
  }
  const rows = body.map(
    (record) => Object.fromEntries(columns.map((column) => [column, cellOf(record, column)])) as Record<K, string | null>,
  )
  return { kind: 'ok', rows }
}
