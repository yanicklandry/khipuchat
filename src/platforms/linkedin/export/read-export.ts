/**
 * All message and profile files of a LinkedIn export, or the one reason why it cannot be imported.
 *
 * A failure gives the position of the file among the message files, never its path, and no error text:
 * both can hold personal data.
 */
import type { ExportSource } from '../../../export-source'
import { nameKey } from './names'
import { readMemberName, readMessages, type ExportRow } from './rows'

export type ReadFailure =
  /** `zips`: the input is a folder that holds zip files, which are not opened. */
  | { readonly kind: 'no-messages-file'; readonly zips: boolean }
  | { readonly kind: 'missing-columns'; readonly file: number; readonly files: number; readonly columns: readonly string[] }
  | { readonly kind: 'damaged'; readonly file: number; readonly files: number }

export type ReadResult =
  /** `files` holds the rows of each message file, in path order; a file without rows gives an empty list. */
  | { readonly ok: true; readonly files: readonly (readonly ExportRow[])[]; readonly memberName: string | null }
  | { readonly ok: false; readonly failure: ReadFailure }

/** Reads every message file before it returns any row. The first bad one in path order is the failure. */
export async function readExport(source: ExportSource): Promise<ReadResult> {
  const paths = filesNamed(source, 'messages.csv')
  if (paths.length === 0) return { ok: false, failure: { kind: 'no-messages-file', zips: source.files().some((path) => /\.zip$/i.test(path)) } }

  const files: (readonly ExportRow[])[] = []
  for (const [index, path] of paths.entries()) {
    const data = await readOrNull(source, path)
    const result = data === null ? { kind: 'damaged' as const } : readMessages(data)
    if (result.kind !== 'ok') return { ok: false, failure: { ...result, file: index + 1, files: paths.length } }
    files.push(result.rows)
  }
  return { ok: true, files, memberName: await readName(source) }
}

/** The files with this base name in any letter case, sorted by character code: the same on every machine. */
function filesNamed(source: ExportSource, name: string): string[] {
  return source.files().filter((path) => path.slice(path.lastIndexOf('/') + 1).toLowerCase() === name).sort()
}

/** Null when the file cannot be read, whatever the error: a damaged zip entry fails in several ways. */
async function readOrNull(source: ExportSource, path: string): Promise<Buffer | null> {
  try {
    return await source.read(path)
  } catch {
    return null
  }
}

/** The name as the first profile file has it; null unless every profile file gives the same name. */
async function readName(source: ExportSource): Promise<string | null> {
  let first: string | null = null
  for (const path of filesNamed(source, 'profile.csv')) {
    const data = await readOrNull(source, path)
    const name = data === null ? null : readMemberName(data)
    if (name === null || (first !== null && nameKey(name) !== nameKey(first))) return null
    first ??= name
  }
  return first
}
