// Builds the sync agent's launchd definition and reads back an existing one.
// Pure: no I/O, so the installer decides what to write and what exists.
import path from 'node:path'
import { escapeXml } from '../launchd-plist'
import type { SyncAgentPaths } from './settings'

// $1 node, $2 tsx package, $3 supervisor, $4 Sync log, $5 daemon script. The paths are
// only ever positional arguments, so their characters are never read as shell code.
// The log ($4) is not required to exist. Exit 0 on a missing file: nothing can run.
export const GUARD_SCRIPT = `for target in "$1" "$2" "$3" "$5"; do
  if [ ! -e "$target" ]; then
    printf '%s [sync-agent] cannot start: %s is missing. Fix it, then run: khipu setup-sync\\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$target" >&2
    exit 0
  fi
done
exec "$1" --import tsx "$3" "$4" "$5"`

/** $0 of the guard shell, shown in its own error messages and in process listings. */
export const GUARD_NAME = 'khipuchat-sync'

const SYSTEM_PATH_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

export interface SyncAgentPlistInput {
  readonly label: string
  readonly paths: SyncAgentPaths
  readonly pathEnv: string
  readonly exitTimeoutSeconds: number
}

// One XML escaping for every launchd definition (D9): the shared helper owns it.
export { escapeXml }

// One pass, so an escaped "&amp;lt;" decodes to "&lt;" and no further.
function unescapeXml(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_match, entity: string) => {
    if (!entity.startsWith('#')) return XML_ENTITIES[entity]
    const hex = entity[1] === 'x'
    return String.fromCodePoint(parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10))
  })
}

function xmlString(value: string): string {
  return `<string>${escapeXml(value)}</string>`
}

export function buildSyncAgentPlist(input: SyncAgentPlistInput): string {
  const { label, paths, pathEnv, exitTimeoutSeconds } = input
  const programArguments = [
    paths.shellPath,
    '-c',
    GUARD_SCRIPT,
    GUARD_NAME,
    paths.nodePath,
    paths.tsxPackageDir,
    paths.supervisorScript,
    paths.logPath,
    paths.daemonScript,
  ]

  // KeepAlive is false: launchd starts the job at load and login, the supervisor owns restarts.
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${xmlString(label)}

  <key>ProgramArguments</key>
  <array>
${programArguments.map((argument) => `    ${xmlString(argument)}`).join('\n')}
  </array>

  <key>WorkingDirectory</key>
  ${xmlString(paths.projectRoot)}

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    ${xmlString(pathEnv)}
  </dict>

  <key>RunAtLoad</key>
  <true/>

  <key>KeepAlive</key>
  <false/>

  <key>ExitTimeOut</key>
  <integer>${exitTimeoutSeconds}</integer>

  <key>StandardOutPath</key>
  ${xmlString(paths.logPath)}
  <key>StandardErrorPath</key>
  ${xmlString(paths.logPath)}
</dict>
</plist>
`
}

export function buildPathEnv(nodePath: string): string {
  return [path.dirname(nodePath), ...SYSTEM_PATH_DIRS].join(':')
}

/** The ProgramArguments of an XML definition, old or new; empty when it cannot be read. */
export function readProgramArguments(plistXml: string): readonly string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plistXml)
  if (!array) return []
  try {
    return Array.from(array[1].matchAll(/<string\s*\/>|<string>([\s\S]*?)<\/string>/g), (match) =>
      unescapeXml(match[1] ?? ''),
    )
  } catch {
    // An out-of-range character reference: a corrupted definition counts as unreadable.
    return []
  }
}

/** The definition's ExitTimeOut in seconds, or null when it has none. */
export function readExitTimeout(plistXml: string): number | null {
  const match = /<key>ExitTimeOut<\/key>\s*<integer>\s*(\d+)\s*<\/integer>/.exec(plistXml)
  return match ? Number(match[1]) : null
}

/** Absolute-path arguments that no longer exist, except those in `ignore`. */
export function findMissingTargets(
  programArguments: readonly string[],
  exists: (absolutePath: string) => boolean,
  ignore: readonly string[],
): readonly string[] {
  return programArguments.filter(
    (argument) => path.isAbsolute(argument) && !ignore.includes(argument) && !exists(argument),
  )
}
