import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  GUARD_SCRIPT,
  buildPathEnv,
  buildSyncAgentPlist,
  findMissingTargets,
  readExitTimeout,
  readProgramArguments,
} from '../src/sync-agent/plist'
import { SYNC_AGENT_LABEL, SYNC_AGENT_LIMITS, resolveSyncAgentPaths } from '../src/sync-agent/settings'

const SYSTEM_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin'
const hasPlutil = process.platform === 'darwin' && fs.existsSync('/usr/bin/plutil')

// Every character XML treats specially, plus shell metacharacters.
const awkwardPaths = resolveSyncAgentPaths({
  projectRoot: `/tmp/R&D <chat> "q" it's $(x) &amp;`,
  homeDir: '/tmp/home & co',
  nodePath: '/tmp/node <24>/bin/node',
})

function build(paths = awkwardPaths): string {
  return buildSyncAgentPlist({
    label: SYNC_AGENT_LABEL,
    paths,
    pathEnv: buildPathEnv(paths.nodePath),
    exitTimeoutSeconds: SYNC_AGENT_LIMITS.exitTimeoutSeconds,
  })
}

function expectedArguments(paths = awkwardPaths): string[] {
  return [
    paths.shellPath,
    '-c',
    GUARD_SCRIPT,
    'khipuchat-sync',
    paths.nodePath,
    paths.tsxPackageDir,
    paths.supervisorScript,
    paths.logPath,
    paths.daemonScript,
  ]
}

// The definition written by the previous `khipu setup-sync`, which runs the removed src/sync.ts.
const OLD_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.khipuchat.sync</string>

  <key>ProgramArguments</key>
  <array>
    <string>/Users/example/.nvm/versions/node/v24.15.0/bin/node</string>
    <string>/Users/example/khipuchat/node_modules/.bin/tsx</string>
    <string>/Users/example/khipuchat/src/sync.ts</string>
  </array>

  <key>WorkingDirectory</key>
  <string>/Users/example/khipuchat</string>

  <key>KeepAlive</key>
  <true/>

  <key>ThrottleInterval</key>
  <integer>10</integer>

  <key>RunAtLoad</key>
  <true/>

  <key>StandardOutPath</key>
  <string>/Users/example/Library/Logs/khipuchat-sync.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/example/Library/Logs/khipuchat-sync.log</string>
</dict>
</plist>
`

let dir: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-plist-'))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('buildPathEnv', () => {
  it('leads with the Node directory, then the system directories', () => {
    expect(buildPathEnv('/opt/node24/bin/node')).toBe(`/opt/node24/bin:${SYSTEM_PATH}`)
  })
})

describe('buildSyncAgentPlist', () => {
  it('escapes every XML special character', () => {
    const xml = build()
    expect(xml).toContain('R&amp;D &lt;chat&gt; &quot;q&quot; it&apos;s $(x) &amp;amp;')
    expect(xml).not.toContain('R&D')
    expect(xml).not.toContain('<chat>')
  })

  it('escapes the label', () => {
    const xml = buildSyncAgentPlist({ label: 'a<&>b', paths: awkwardPaths, pathEnv: 'p&q', exitTimeoutSeconds: 40 })
    expect(xml).toContain('<string>a&lt;&amp;&gt;b</string>')
    expect(xml).toContain('<string>p&amp;q</string>')
  })

  it.skipIf(!hasPlutil)('passes plutil lint and decodes to exactly the intended definition', () => {
    const file = path.join(dir, 'agent.plist')
    fs.writeFileSync(file, build())

    const lint = spawnSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' })
    expect(lint.status, lint.stdout + lint.stderr).toBe(0)

    const json = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' })
    expect(JSON.parse(json.stdout)).toEqual({
      Label: SYNC_AGENT_LABEL,
      ProgramArguments: expectedArguments(),
      WorkingDirectory: awkwardPaths.projectRoot,
      RunAtLoad: true,
      KeepAlive: false,
      ExitTimeOut: 60,
      StandardOutPath: awkwardPaths.logPath,
      StandardErrorPath: awkwardPaths.logPath,
      EnvironmentVariables: { PATH: `/tmp/node <24>/bin:${SYSTEM_PATH}` },
    })
  })

  it('reads ExitTimeOut back, and null for a definition without one', () => {
    expect(readExitTimeout(build())).toBe(60)
    expect(readExitTimeout('<plist><dict><key>Label</key><string>x</string></dict></plist>')).toBeNull()
  })

  it('starts at load, is never restarted by launchd and gets 60 s to stop', () => {
    const xml = build()
    expect(xml).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/)
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<false\/>/)
    expect(xml).toMatch(/<key>ExitTimeOut<\/key>\s*<integer>60<\/integer>/)
  })
})

describe('GUARD_SCRIPT', () => {
  /** A project whose runtime files exist; the stub "node" prints its pid and arguments. */
  function fakeRuntime() {
    const root = path.join(dir, `it's a $(touch pwned) "dir"; &`)
    const paths = resolveSyncAgentPaths({ projectRoot: root, homeDir: dir, nodePath: path.join(root, 'node') })
    fs.mkdirSync(paths.tsxPackageDir, { recursive: true })
    fs.mkdirSync(path.dirname(paths.supervisorScript), { recursive: true })
    fs.writeFileSync(paths.supervisorScript, '')
    fs.writeFileSync(paths.daemonScript, '')
    fs.writeFileSync(paths.nodePath, `#!/bin/sh\nprintf '%s\\n' "$$" "$@"\n`, { mode: 0o755 })
    return paths
  }

  function runGuard(paths: ReturnType<typeof fakeRuntime>) {
    const [shell, ...args] = readProgramArguments(build(paths))
    return spawnSync(shell, args, { cwd: dir, encoding: 'utf8' })
  }

  it('replaces itself with the supervisor, passing paths through untouched', () => {
    const paths = fakeRuntime()

    const result = runGuard(paths)

    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    // The first line is the stub's pid: equal to the shell's pid only if the guard used exec.
    expect(result.stdout.trimEnd().split('\n')).toEqual([
      String(result.pid),
      '--import',
      'tsx',
      paths.supervisorScript,
      paths.logPath,
      paths.daemonScript,
    ])
    expect(fs.existsSync(path.join(dir, 'pwned'))).toBe(false)
  })

  it.each(['nodePath', 'tsxPackageDir', 'supervisorScript', 'daemonScript'] as const)(
    'logs a "cannot start" line and exits 0 when %s is missing',
    (key) => {
      const paths = fakeRuntime()
      fs.rmSync(paths[key], { recursive: true })

      const result = runGuard(paths)

      expect(result.status).toBe(0)
      expect(result.stdout).toBe('')
      const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z) (.*)\n$/.exec(result.stderr)
      expect(match, result.stderr).not.toBeNull()
      expect(Math.abs(Date.parse(match![1]) - Date.now())).toBeLessThan(60_000)
      expect(match![2]).toBe(
        `[sync-agent] cannot start: ${paths[key]} is missing. Fix it, then run: khipu setup-sync`,
      )
    },
  )
})

describe('readProgramArguments', () => {
  it('reads the old definition', () => {
    expect(readProgramArguments(OLD_PLIST)).toEqual([
      '/Users/example/.nvm/versions/node/v24.15.0/bin/node',
      '/Users/example/khipuchat/node_modules/.bin/tsx',
      '/Users/example/khipuchat/src/sync.ts',
    ])
  })

  it('round trips the new definition, unescaped', () => {
    expect(readProgramArguments(build())).toEqual(expectedArguments())
  })

  it('decodes numeric references and empty strings', () => {
    const xml = '<key>ProgramArguments</key><array><string>/a&#38;b&#x20;c</string><string/></array>'
    expect(readProgramArguments(xml)).toEqual(['/a&b c', ''])
  })

  it.each(['', 'not a plist', 'bplist00\u0000\u0001', '<plist><dict><key>Label</key><string>x</string></dict></plist>', '<key>ProgramArguments</key><array><string>&#x110000;</string></array>'])(
    'returns an empty list for unreadable input %j',
    (xml) => {
      expect(readProgramArguments(xml)).toEqual([])
    },
  )
})

describe('findMissingTargets', () => {
  it('reports the removed script of the old definition', () => {
    const missing = findMissingTargets(
      readProgramArguments(OLD_PLIST),
      (target) => !target.endsWith('/src/sync.ts'),
      [],
    )
    expect(missing).toEqual(['/Users/example/khipuchat/src/sync.ts'])
  })

  it('ignores the absent log path and non-path arguments of a new definition', () => {
    const args = readProgramArguments(build())
    const present = new Set([
      awkwardPaths.shellPath,
      awkwardPaths.nodePath,
      awkwardPaths.tsxPackageDir,
      awkwardPaths.supervisorScript,
      awkwardPaths.daemonScript,
    ])
    expect(findMissingTargets(args, (target) => present.has(target), [awkwardPaths.logPath])).toEqual([])

    present.delete(awkwardPaths.nodePath)
    expect(findMissingTargets(args, (target) => present.has(target), [awkwardPaths.logPath])).toEqual([
      awkwardPaths.nodePath,
    ])
  })
})
