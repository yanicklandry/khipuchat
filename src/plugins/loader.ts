// Turns the entries of khipu.plugins.json into loaded plugins or skip records.
// Never throws and never fetches anything: a folder is only ever require()d from
// the local disk. Under the server deployment profile nothing is required at all.
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import type { HostCapabilities } from '../deployment'
import { isBuiltinPlatform, type PluginPlatform } from '../platforms/types'
import { SUPPORTED_PLUGIN_API_VERSIONS, type HostRequirement, type KhipuPlugin } from './contract'
import { readPluginList } from './plugin-list-file'

export const PLUGIN_NAME_PATTERN = /^[a-z][a-z0-9-]*$/

/** Names a plugin cannot take besides the built-in platforms: `khipu sync all` is a command. */
// `all` is the `khipu sync all` keyword; `constructor` would hit Object.prototype in
// platform-keyed lookups (labels, icons).
const RESERVED_NAMES: ReadonlySet<string> = new Set(['all', 'constructor'])

const HOST_REQUIREMENTS: readonly HostRequirement[] = ['macos', 'local-session', 'network']

export type SkipReason =
  | { readonly kind: 'list-entry'; readonly detail: string }
  | { readonly kind: 'missing-folder' }
  | { readonly kind: 'load-error'; readonly detail: string }
  | { readonly kind: 'invalid-export'; readonly missing: readonly string[] }
  | { readonly kind: 'unsupported-version'; readonly declared: number; readonly supported: readonly number[] }
  | { readonly kind: 'invalid-name'; readonly name: string }
  | { readonly kind: 'builtin-conflict'; readonly name: string }
  | { readonly kind: 'duplicate-name'; readonly name: string; readonly firstFolder: string }

export interface LoadedPlugin {
  readonly folder: string
  readonly plugin: KhipuPlugin
  readonly platform: PluginPlatform
}

export interface SkippedPlugin {
  /** Null for a list entry that is not a folder path, or a list file problem. */
  readonly folder: string | null
  readonly reason: SkipReason
}

export interface LoadReport {
  readonly listPath: string
  readonly listPresent: boolean
  readonly ignoredByProfile: boolean
  readonly loaded: readonly LoadedPlugin[]
  readonly skipped: readonly SkippedPlugin[]
}

export interface LoaderDeps {
  readonly env: NodeJS.ProcessEnv
  readonly cwd: string
  readonly host: HostCapabilities
  /** Injected for tests; defaults to Node's require. */
  readonly requireModule?: (absolutePath: string) => unknown
  readonly folderExists?: (absolutePath: string) => boolean
}

const nodeRequire = createRequire(__filename)

function isDirectory(absolutePath: string): boolean {
  try {
    return fs.statSync(absolutePath).isDirectory()
  } catch {
    return false
  }
}

const MAX_DETAIL = 300

/** One line, no control characters, bounded: plugin text must not forge or flood log lines. */
export function sanitizeForLog(text: string, max = MAX_DETAIL): string {
  // eslint-disable-next-line no-control-regex
  const flat = text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}...` : flat
}

/**
 * A thrown value's message as one safe log line. Never throws, whatever the value
 * (a non-string message, a throwing getter or toString).
 */
export function errorMessage(err: unknown): string {
  try {
    const text = err instanceof Error ? String(err.message) : String(err)
    return sanitizeForLog(text)
  } catch {
    return 'unprintable error'
  }
}

function errorDetail(err: unknown): string {
  try {
    if (err instanceof Error) return sanitizeForLog(`${String(err.name)}: ${String(err.message)}`)
  } catch {
    // fall through to the plain form
  }
  return errorMessage(err)
}

/** The exported plugin object: `module.exports = plugin` or a `default` export. */
function exportedPlugin(mod: unknown): unknown {
  if (typeof mod === 'object' && mod !== null && 'default' in mod) {
    const inner = (mod as { default: unknown }).default
    if (typeof inner === 'object' && inner !== null) return inner
  }
  return mod
}

type Validation =
  | { readonly ok: true; readonly plugin: KhipuPlugin }
  | { readonly ok: false; readonly reason: SkipReason }

function validateShape(candidate: unknown): Validation {
  if (typeof candidate !== 'object' || candidate === null) {
    return { ok: false, reason: { kind: 'invalid-export', missing: ['plugin object'] } }
  }
  const value = candidate as Record<string, unknown>
  // Each property is read once: a getter cannot pass the check and then change.
  const apiVersion = value['apiVersion']
  const name = value['platform']
  const requirement = value['requirement']
  const isConfigured = value['isConfigured']
  const createAdapter = value['createAdapter']
  const missing: string[] = []
  if (typeof apiVersion !== 'number' || !Number.isInteger(apiVersion)) missing.push('apiVersion')
  if (typeof name !== 'string') missing.push('platform')
  if (!HOST_REQUIREMENTS.includes(requirement as HostRequirement)) missing.push('requirement')
  if (typeof isConfigured !== 'function') missing.push('isConfigured')
  if (typeof createAdapter !== 'function') missing.push('createAdapter')
  if (missing.length > 0 || typeof apiVersion !== 'number' || typeof name !== 'string') {
    return { ok: false, reason: { kind: 'invalid-export', missing } }
  }

  if (!SUPPORTED_PLUGIN_API_VERSIONS.includes(apiVersion)) {
    return { ok: false, reason: { kind: 'unsupported-version', declared: apiVersion, supported: SUPPORTED_PLUGIN_API_VERSIONS } }
  }
  if (!PLUGIN_NAME_PATTERN.test(name)) return { ok: false, reason: { kind: 'invalid-name', name } }
  if (isBuiltinPlatform(name) || RESERVED_NAMES.has(name)) return { ok: false, reason: { kind: 'builtin-conflict', name } }
  // A frozen snapshot: later changes to the plugin's own object cannot rename it.
  const plugin: KhipuPlugin = Object.freeze({
    apiVersion,
    platform: name,
    requirement: requirement as HostRequirement,
    isConfigured: (isConfigured as KhipuPlugin['isConfigured']).bind(candidate),
    createAdapter: (createAdapter as KhipuPlugin['createAdapter']).bind(candidate),
  })
  return { ok: true, plugin }
}

export function loadPlugins(deps: LoaderDeps): LoadReport {
  const list = readPluginList({ env: deps.env, cwd: deps.cwd })
  const listPresent = list.kind !== 'absent'
  if (deps.host.profile === 'server') {
    return { listPath: list.path, listPresent, ignoredByProfile: true, loaded: [], skipped: [] }
  }
  if (list.kind === 'absent') {
    return { listPath: list.path, listPresent, ignoredByProfile: false, loaded: [], skipped: [] }
  }

  const requireModule = deps.requireModule ?? ((absolutePath: string) => nodeRequire(absolutePath))
  const folderExists = deps.folderExists ?? isDirectory
  const loaded: LoadedPlugin[] = []
  const skipped: SkippedPlugin[] = []
  const firstFolderByName = new Map<string, string>()

  // Entries and entry errors in list order; a whole-file error has no entries.
  const items = [
    ...list.errors.map((error) => ({ index: error.index ?? -1, error: error.reason, folder: null })),
    ...list.entries.map((entry) => ({ index: entry.index, error: null, folder: entry.folder })),
  ].sort((a, b) => a.index - b.index)

  for (const item of items) {
    if (item.folder === null) {
      skipped.push({ folder: null, reason: { kind: 'list-entry', detail: item.error ?? 'invalid entry' } })
      continue
    }
    const folder = item.folder
    if (!folderExists(folder)) {
      skipped.push({ folder, reason: { kind: 'missing-folder' } })
      continue
    }
    let validation: Validation
    try {
      validation = validateShape(exportedPlugin(requireModule(folder)))
    } catch (err) {
      skipped.push({ folder, reason: { kind: 'load-error', detail: errorDetail(err) } })
      continue
    }
    if (!validation.ok) {
      skipped.push({ folder, reason: validation.reason })
      continue
    }
    const { plugin } = validation
    const firstFolder = firstFolderByName.get(plugin.platform)
    if (firstFolder !== undefined) {
      skipped.push({ folder, reason: { kind: 'duplicate-name', name: plugin.platform, firstFolder } })
      continue
    }
    firstFolderByName.set(plugin.platform, folder)
    loaded.push({ folder, plugin, platform: plugin.platform as PluginPlatform })
  }

  return { listPath: list.path, listPresent, ignoredByProfile: false, loaded, skipped }
}

function quoted(name: string): string {
  return JSON.stringify(sanitizeForLog(name, 80))
}

/** Why one entry was skipped, in one line. */
export function describeSkip(skipped: SkippedPlugin): string {
  const where = skipped.folder === null ? '' : `${sanitizeForLog(skipped.folder)}: `
  const reason = skipped.reason
  switch (reason.kind) {
    case 'list-entry':
      return sanitizeForLog(reason.detail)
    case 'missing-folder':
      return `${where}folder not found`
    case 'load-error':
      return `${where}failed to load (${reason.detail})`
    case 'invalid-export':
      return `${where}does not export a valid plugin (missing or invalid: ${reason.missing.join(', ')})`
    case 'unsupported-version':
      return `${where}plugin contract version ${reason.declared} is not supported (supported: ${reason.supported.join(', ')})`
    case 'invalid-name':
      return `${where}platform name ${quoted(reason.name)} is invalid (use lowercase letters, digits and hyphens, starting with a letter)`
    case 'builtin-conflict':
      return `${where}platform name ${quoted(reason.name)} is a built-in platform or a reserved name`
    case 'duplicate-name':
      return `${where}platform name ${quoted(reason.name)} is already used by ${sanitizeForLog(reason.firstFolder)}`
  }
}

/** The one startup log of the report; nothing at all when no plugin list exists. */
export function logLoadReport(report: LoadReport, log: (line: string) => void): void {
  if (report.ignoredByProfile) {
    if (report.listPresent) log(`[plugins] plugins are ignored in the server deployment (${report.listPath})`)
    return
  }
  for (const entry of report.loaded) {
    log(`[plugins] loaded ${entry.platform} from ${sanitizeForLog(entry.folder)}`)
  }
  for (const entry of report.skipped) log(`[plugins] skipped: ${describeSkip(entry)}`)
}
