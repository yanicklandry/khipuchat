/** Finds xoxc session tokens in the Slack desktop app's Local Storage (macOS). */
import * as path from 'node:path'
import type { DesktopDeps, DesktopResult } from './desktop-types'

export type { DesktopDeps, DesktopFailure, DesktopResult } from './desktop-types'
export { defaultDesktopDeps, describeDesktopFailure } from './desktop-types'

const TOKEN_PATTERN = /xoxc-[A-Za-z0-9-]+/g

/** Direct-download and App Store data directories of the Slack desktop app. */
export function slackDataDirs(homeDir: string): readonly string[] {
  return [
    path.join(homeDir, 'Library', 'Application Support', 'Slack'),
    path.join(homeDir, 'Library', 'Containers', 'com.tinyspeck.slackmacgap', 'Data', 'Library', 'Application Support', 'Slack'),
  ]
}

function leveldbFiles(deps: DesktopDeps, dir: string): string[] {
  const leveldb = path.join(dir, 'Local Storage', 'leveldb')
  if (!deps.fs.existsSync(leveldb)) return []
  try {
    return deps.fs
      .readdirSync(leveldb)
      .map((entry) => String(entry))
      .filter((name) => name.endsWith('.log') || name.endsWith('.ldb'))
      .sort()
      .map((name) => path.join(leveldb, name))
  } catch {
    return []
  }
}

/** Scans the leveldb .log and .ldb files as latin1 text; tokens are deduplicated, first-seen order kept. */
export function readDesktopTokens(deps: DesktopDeps): DesktopResult<readonly string[]> {
  if (deps.platform !== 'darwin') return { ok: false, failure: 'unsupported_host' }
  const dirs = slackDataDirs(deps.homeDir).filter((dir) => deps.fs.existsSync(dir))
  if (dirs.length === 0) return { ok: false, failure: 'not_installed' }
  const tokens: string[] = []
  const seen = new Set<string>()
  for (const dir of dirs) {
    for (const file of leveldbFiles(deps, dir)) {
      let text: string
      try {
        text = deps.fs.readFileSync(file, 'latin1')
      } catch {
        continue
      }
      for (const match of text.matchAll(TOKEN_PATTERN)) {
        if (seen.has(match[0])) continue
        seen.add(match[0])
        tokens.push(match[0])
      }
    }
  }
  return tokens.length > 0 ? { ok: true, value: tokens } : { ok: false, failure: 'no_tokens' }
}
