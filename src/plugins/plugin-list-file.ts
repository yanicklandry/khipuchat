// Reads khipu.plugins.json: { "plugins": ["<folder>", ...] }. Folders are local paths,
// absolute or relative to the file's own directory. Never throws: a missing file is
// 'absent' (no plugins, no warning) and every problem becomes one error record.
import * as fs from 'node:fs'
import * as path from 'node:path'
import { resolveDataFile } from '../db-path'

export const PLUGIN_LIST_FILE = 'khipu.plugins.json'
export const PLUGIN_LIST_ENV_VAR = 'KHIPU_PLUGINS_CONFIG'

export interface PluginListEntry {
  /** Position in the "plugins" array. */
  readonly index: number
  /** Absolute folder path. */
  readonly folder: string
}

export interface PluginListEntryError {
  /** Position in the "plugins" array; null for a problem with the whole file. */
  readonly index: number | null
  readonly reason: string
}

export type PluginListResult =
  | { readonly kind: 'absent'; readonly path: string }
  | {
      readonly kind: 'read'
      readonly path: string
      readonly entries: readonly PluginListEntry[]
      readonly errors: readonly PluginListEntryError[]
    }

export interface ReadPluginListOptions {
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
}

const FORMAT = '{ "plugins": ["<folder>", ...] }'

/** Where khipu.plugins.json lives: KHIPU_PLUGINS_CONFIG, else beside the archive. */
export function pluginListPath(opts: ReadPluginListOptions): string {
  return resolveDataFile(PLUGIN_LIST_FILE, PLUGIN_LIST_ENV_VAR, { env: opts.env, cwd: opts.cwd })
}

function fileError(file: string, reason: string): PluginListResult {
  return { kind: 'read', path: file, entries: [], errors: [{ index: null, reason: `${file}: ${reason}` }] }
}

export function readPluginList(opts: ReadPluginListOptions): PluginListResult {
  let file: string
  try {
    file = pluginListPath(opts)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return fileError(PLUGIN_LIST_FILE, `cannot locate the plugin list (${message})`)
  }

  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { kind: 'absent', path: file }
    return fileError(file, `cannot read the file (${code ?? 'unknown error'})`)
  }

  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return fileError(file, `is not valid JSON; expected ${FORMAT}`)
  }
  const list = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>)['plugins'] : undefined
  if (!Array.isArray(list)) return fileError(file, `must hold ${FORMAT}`)

  const base = path.dirname(file)
  const entries: PluginListEntry[] = []
  const errors: PluginListEntryError[] = []
  list.forEach((value: unknown, index) => {
    if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
      errors.push({ index, reason: `${file}: entry ${index} is not a folder path (expected a non-empty string)` })
      return
    }
    entries.push({ index, folder: path.resolve(base, value) })
  })
  return { kind: 'read', path: file, entries, errors }
}
