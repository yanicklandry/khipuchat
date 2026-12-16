// A throwaway run directory for plugin tests: a temporary archive path, an optional
// khipu.plugins.json and khipu.config.json, and a minimal env that points at them.
// Usable in-process and for spawned child processes (pass `env` and `cwd: dir`).
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

export const PLUGIN_FIXTURES = path.join(__dirname, '..', 'fixtures', 'plugins')

export const FIXTURE_NAMES = [
  'echo',
  'bad-version',
  'missing-factory',
  'throws-on-load',
  'builtin-name',
  'echo-duplicate',
  'fails-on-sync',
  'macos-only',
  'invalid-name',
] as const

export type FixtureName = (typeof FIXTURE_NAMES)[number]

export function fixturePath(name: FixtureName): string {
  return path.join(PLUGIN_FIXTURES, name)
}

export interface PluginRunDirOptions {
  /** Fixture names (listed by absolute path) or literal list entries; null writes no list file. */
  readonly plugins?: readonly (FixtureName | { readonly entry: unknown })[] | null
  /** Written verbatim as khipu.plugins.json instead of `plugins`. */
  readonly rawPluginList?: string
  /** khipu.config.json contents; none when absent. */
  readonly config?: Record<string, unknown>
  /** Extra env entries for the run. */
  readonly env?: NodeJS.ProcessEnv
}

export interface PluginRunDir {
  readonly dir: string
  readonly dbPath: string
  readonly pluginListPath: string
  readonly configPath: string
  /** Minimal env: PATH, HOME, KHIPU_DB_PATH, local deployment, mocked embeddings, plus `options.env`. */
  readonly env: NodeJS.ProcessEnv
  writePluginList(entries: readonly unknown[]): void
  cleanup(): void
}

function listEntry(item: FixtureName | { readonly entry: unknown }): unknown {
  return typeof item === 'string' ? fixturePath(item) : item.entry
}

export function createPluginRunDir(options: PluginRunDirOptions = {}): PluginRunDir {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-plugins-')))
  const dbPath = path.join(dir, 'khipuchat.db')
  const pluginListPath = path.join(dir, 'khipu.plugins.json')
  const configPath = path.join(dir, 'khipu.config.json')

  const writePluginList = (entries: readonly unknown[]): void => {
    fs.writeFileSync(pluginListPath, JSON.stringify({ plugins: entries }, null, 2))
  }

  if (options.rawPluginList !== undefined) fs.writeFileSync(pluginListPath, options.rawPluginList)
  else if (options.plugins != null) writePluginList(options.plugins.map(listEntry))
  if (options.config !== undefined) fs.writeFileSync(configPath, JSON.stringify(options.config, null, 2))

  const env: NodeJS.ProcessEnv = {
    PATH: process.env['PATH'],
    HOME: dir,
    KHIPU_DB_PATH: dbPath,
    KHIPU_DEPLOYMENT: 'local',
    // Child processes that index must never download the embedding model.
    KHIPUCHAT_EMBED_MOCK: '1',
    ...options.env,
  }

  return {
    dir,
    dbPath,
    pluginListPath,
    configPath,
    env,
    writePluginList,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  }
}
