import { describe, it, expect } from 'vitest'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import ts from 'typescript'
import {
  LaunchdJobError,
  buildLaunchdPlist,
  installLaunchAgent,
  launchAgentPlistPath,
  launchAgentStatus,
  uninstallLaunchAgent,
  type LaunchdDeps,
  type LaunchdJob,
} from '../src/launchd-plist'

const HEADER = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">',
  '<dict>',
]
const FOOTER = ['</dict>', '</plist>', '']
const hasPlutil = process.platform === 'darwin' && fs.existsSync('/usr/bin/plutil')

function lint(xml: string): void {
  if (!hasPlutil) return
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-plist-')), 'job.plist')
  fs.writeFileSync(file, xml)
  const result = spawnSync('/usr/bin/plutil', ['-lint', file], { encoding: 'utf8' })
  fs.rmSync(path.dirname(file), { recursive: true, force: true })
  expect(result.status, result.stdout + result.stderr).toBe(0)
}

describe('buildLaunchdPlist', () => {
  it('builds a calendar job with a fixed key order and omits unset fields', () => {
    const xml = buildLaunchdPlist({
      label: 'com.example.cal',
      programArguments: ['/usr/bin/true', 'a b'],
      workingDirectory: '/tmp/work',
      startCalendarInterval: [{ Minute: 0 }, { Hour: 3, Minute: 30, Weekday: 7 }],
      runAtLoad: true,
      sessionType: 'Aqua',
      processType: 'Background',
      stdoutPath: '/tmp/out.log',
      stderrPath: '/tmp/err.log',
    })
    expect(xml).toBe(
      [
        ...HEADER,
        '  <key>Label</key>',
        '  <string>com.example.cal</string>',
        '  <key>ProgramArguments</key>',
        '  <array>',
        '    <string>/usr/bin/true</string>',
        '    <string>a b</string>',
        '  </array>',
        '  <key>WorkingDirectory</key>',
        '  <string>/tmp/work</string>',
        '  <key>StartCalendarInterval</key>',
        '  <array>',
        '    <dict>',
        '      <key>Minute</key>',
        '      <integer>0</integer>',
        '    </dict>',
        '    <dict>',
        '      <key>Minute</key>',
        '      <integer>30</integer>',
        '      <key>Hour</key>',
        '      <integer>3</integer>',
        '      <key>Weekday</key>',
        '      <integer>7</integer>',
        '    </dict>',
        '  </array>',
        '  <key>RunAtLoad</key>',
        '  <true/>',
        '  <key>LimitLoadToSessionType</key>',
        '  <string>Aqua</string>',
        '  <key>ProcessType</key>',
        '  <string>Background</string>',
        '  <key>StandardOutPath</key>',
        '  <string>/tmp/out.log</string>',
        '  <key>StandardErrorPath</key>',
        '  <string>/tmp/err.log</string>',
        ...FOOTER,
      ].join('\n'),
    )
    expect(xml).not.toContain('EnvironmentVariables')
    expect(xml).not.toContain('KeepAlive')
    lint(xml)
  })

  it('builds an interval job', () => {
    const xml = buildLaunchdPlist({ label: 'com.example.int', programArguments: ['/bin/sh'], startInterval: 300 })
    expect(xml).toContain('  <key>StartInterval</key>\n  <integer>300</integer>')
    lint(xml)
  })

  it('builds a keep-alive job with a throttle and a sorted environment', () => {
    const xml = buildLaunchdPlist({
      label: 'com.example.ka',
      programArguments: ['/bin/sh'],
      keepAlive: true,
      throttleInterval: 30,
      environment: { PATH: '/usr/bin', A_FIRST: 'x' },
    })
    expect(xml).toContain('  <key>KeepAlive</key>\n  <true/>\n  <key>ThrottleInterval</key>\n  <integer>30</integer>')
    expect(xml).toContain(
      '  <key>EnvironmentVariables</key>\n  <dict>\n    <key>A_FIRST</key>\n    <string>x</string>\n    <key>PATH</key>\n    <string>/usr/bin</string>\n  </dict>',
    )
    lint(xml)
  })

  it('escapes special characters in paths and arguments (4.6)', () => {
    const awkward = `/tmp/R&D <chat> "q" it's $(x) &amp;`
    const xml = buildLaunchdPlist({
      label: 'com.example.esc',
      programArguments: [`${awkward}/bin`, '--name=<a&b>'],
      workingDirectory: awkward,
      stdoutPath: `${awkward}/log`,
    })
    expect(xml).toContain('<string>/tmp/R&amp;D &lt;chat&gt; &quot;q&quot; it&apos;s $(x) &amp;amp;</string>')
    expect(xml).toContain('<string>--name=&lt;a&amp;b&gt;</string>')
    expect(xml).not.toMatch(/<string>[^<]*[<>"'][^<]*<\/string>/)
    lint(xml)
  })

  it('is deterministic', () => {
    const job: LaunchdJob = { label: 'com.example.d', programArguments: ['/bin/sh'], runAtLoad: false }
    expect(buildLaunchdPlist(job)).toBe(buildLaunchdPlist({ ...job }))
  })

  it.each<[string, LaunchdJob, string]>([
    ['an invalid label', { label: 'bad label', programArguments: ['/bin/sh'] }, 'label'],
    ['empty program arguments', { label: 'com.x', programArguments: [] }, 'programArguments'],
    ['a relative program', { label: 'com.x', programArguments: ['sh'] }, 'programArguments[0]'],
    ['a minute out of range', { label: 'com.x', programArguments: ['/bin/sh'], startCalendarInterval: [{ Minute: 60 }] }, 'startCalendarInterval[0].Minute'],
    ['an empty calendar entry', { label: 'com.x', programArguments: ['/bin/sh'], startCalendarInterval: [{}] }, 'startCalendarInterval[0]'],
    ['a zero interval', { label: 'com.x', programArguments: ['/bin/sh'], startInterval: 0 }, 'startInterval'],
    ['a relative log path', { label: 'com.x', programArguments: ['/bin/sh'], stdoutPath: 'log.txt' }, 'stdoutPath'],
    ['a control character', { label: 'com.x', programArguments: ['/bin/sh', 'a\u0001'] }, 'programArguments[1]'],
    ['an invalid env name', { label: 'com.x', programArguments: ['/bin/sh'], environment: { 'A-B': 'x' } }, 'environment name'],
  ])('rejects %s naming the field', (_name, job, field) => {
    let error: unknown
    try {
      buildLaunchdPlist(job)
    } catch (err) {
      error = err
    }
    expect(error).toBeInstanceOf(LaunchdJobError)
    expect((error as LaunchdJobError).problems.join('\n')).toContain(field)
  })
})

/** In-memory file system and recorded launchctl calls. */
function fakeDeps(over: Partial<LaunchdDeps> & { bootoutCode?: number; bootstrapCode?: number; loaded?: boolean; stuck?: boolean } = {}) {
  const files = new Map<string, string>()
  const calls: string[][] = []
  const slept: number[] = []
  // A tiny launchd: bootout unloads a loaded job (unless stuck), print reports it, bootstrap loads it.
  let loaded = over.loaded ?? false
  const deps: LaunchdDeps = {
    platform: 'darwin',
    uid: 501,
    home: '/Users/test',
    fs: {
      writeFile: (p, s) => void files.set(p, s),
      exists: (p) => files.has(p),
      remove: (p) => void files.delete(p),
    },
    launchctl: (args) => {
      calls.push([...args])
      if (args[0] === 'bootout') {
        if (over.bootoutCode !== undefined) return { code: over.bootoutCode, stderr: 'Boot-out failed: 3: No such process' }
        if (!loaded) return { code: 3, stderr: 'Boot-out failed: 3: No such process' }
        if (!over.stuck) loaded = false
        return { code: 0, stderr: '' }
      }
      if (args[0] === 'print') return loaded ? { code: 0, stderr: '' } : { code: 113, stderr: 'Could not find service' }
      if (args[0] === 'bootstrap') {
        if (over.bootstrapCode) return { code: over.bootstrapCode, stderr: 'Bootstrap failed: 5: Input/output error' }
        loaded = true
      }
      return { code: 0, stderr: '' }
    },
    sleep: (ms) => void slept.push(ms),
    ...over,
  }
  return { deps, files, calls, slept }
}

const JOB: LaunchdJob = { label: 'com.example.job', programArguments: ['/bin/sh'], runAtLoad: true }
const PLIST = '/Users/test/Library/LaunchAgents/com.example.job.plist'

describe('installLaunchAgent', () => {
  it('installs: writes the plist then bootstraps gui/<uid>, with an argument array', () => {
    const { deps, files, calls } = fakeDeps()
    expect(installLaunchAgent(JOB, deps)).toEqual({ ok: true, action: 'installed', plistPath: PLIST })
    expect(files.get(PLIST)).toBe(buildLaunchdPlist(JOB))
    expect(calls).toEqual([
      ['bootout', 'gui/501/com.example.job'],
      ['enable', 'gui/501/com.example.job'],
      ['bootstrap', 'gui/501', PLIST],
    ])
  })

  it('replaces: boots out the loaded job and waits until launchd let it go before bootstrapping', () => {
    const { deps, files, calls } = fakeDeps({ loaded: true })
    files.set(PLIST, 'old')
    expect(installLaunchAgent(JOB, deps)).toEqual({ ok: true, action: 'replaced', plistPath: PLIST })
    expect(calls).toEqual([
      ['bootout', 'gui/501/com.example.job'],
      ['print', 'gui/501/com.example.job'],
      ['enable', 'gui/501/com.example.job'],
      ['bootstrap', 'gui/501', PLIST],
    ])
    expect(files.get(PLIST)).toBe(buildLaunchdPlist(JOB))
  })

  it('replaces a job that is loaded with no plist on disk', () => {
    const { deps } = fakeDeps({ loaded: true })
    expect(installLaunchAgent(JOB, deps)).toMatchObject({ ok: true, action: 'replaced' })
  })

  it('gives up, writing nothing, when the job stays loaded after bootout', () => {
    const { deps, files, calls, slept } = fakeDeps({ loaded: true, stuck: true })
    const result = installLaunchAgent(JOB, deps)
    expect(result).toMatchObject({ ok: false, reason: 'launchctl-failed' })
    expect(!result.ok && result.message).toContain('still loaded')
    expect(files.size).toBe(0)
    expect(slept.length).toBeGreaterThan(0)
    expect(calls.some((c) => c[0] === 'bootstrap')).toBe(false)
  })

  it('ignores "not loaded" on boot out', () => {
    const { deps, files } = fakeDeps({ bootoutCode: 3 })
    files.set(PLIST, 'old')
    expect(installLaunchAgent(JOB, deps)).toMatchObject({ ok: true, action: 'replaced' })
  })

  it('reports a bootstrap failure with its exit code', () => {
    const { deps } = fakeDeps({ bootstrapCode: 5 })
    const result = installLaunchAgent(JOB, deps)
    expect(result).toMatchObject({ ok: false, reason: 'launchctl-failed' })
    expect(!result.ok && result.message).toContain('exit 5')
  })

  it('writes nothing and calls nothing off macOS', () => {
    const { deps, files, calls } = fakeDeps({ platform: 'linux' })
    expect(installLaunchAgent(JOB, deps)).toMatchObject({ ok: false, reason: 'not-macos' })
    expect(files.size).toBe(0)
    expect(calls).toEqual([])
  })

  it('refuses an invalid job without touching anything', () => {
    const { deps, files, calls } = fakeDeps()
    expect(installLaunchAgent({ ...JOB, programArguments: [] }, deps)).toMatchObject({ ok: false, reason: 'invalid-job' })
    expect(files.size + calls.length).toBe(0)
  })
})

describe('uninstallLaunchAgent and launchAgentStatus', () => {
  it('boots out and deletes an installed job', () => {
    const { deps, files, calls } = fakeDeps()
    files.set(PLIST, 'x')
    expect(launchAgentStatus('com.example.job', deps)).toEqual({ installed: true, plistPath: PLIST })
    expect(uninstallLaunchAgent('com.example.job', deps)).toEqual({ ok: true, action: 'removed', plistPath: PLIST })
    expect(calls).toEqual([['bootout', 'gui/501/com.example.job']])
    expect(launchAgentStatus('com.example.job', deps).installed).toBe(false)
  })

  it('reports absent when nothing is installed', () => {
    const { deps } = fakeDeps({ bootoutCode: 113 })
    expect(uninstallLaunchAgent('com.example.job', deps)).toEqual({ ok: true, action: 'absent', plistPath: PLIST })
  })

  it('refuses off macOS', () => {
    const { deps, calls } = fakeDeps({ platform: 'linux' })
    expect(uninstallLaunchAgent('com.example.job', deps)).toMatchObject({ ok: false, reason: 'not-macos' })
    expect(calls).toEqual([])
  })

  it('builds the path under ~/Library/LaunchAgents', () => {
    expect(launchAgentPlistPath('com.a', '/h')).toBe('/h/Library/LaunchAgents/com.a.plist')
  })
})

describe('module boundary (D9)', () => {
  it('imports only Node built-ins', () => {
    const file = path.join(__dirname, '..', 'src', 'launchd-plist.ts')
    const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
    const specifiers = source.statements
      .filter(ts.isImportDeclaration)
      .map((s) => (s.moduleSpecifier as ts.StringLiteral).text)
    expect(specifiers.length).toBeGreaterThan(0)
    expect(specifiers.every((s) => s.startsWith('node:'))).toBe(true)
  })

  it('is the one XML escaping used by the sync agent', async () => {
    const shared = await import('../src/launchd-plist')
    const sync = await import('../src/sync-agent/plist')
    expect(sync.escapeXml).toBe(shared.escapeXml)
  })
})
