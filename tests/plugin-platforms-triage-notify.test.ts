import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { getDb, initDb } from '../src/db'
import { parseNotifyFile } from '../src/notify/config-parse'
import { openLinkWarnings, resolveOpenUrl } from '../src/notify/open-links'
import { checkPlatformName, pluginPlatformsOf, type PluginPlatform } from '../src/platforms/types'
import { runTriageCli } from '../src/triage/cli'
import type { VerdictSource } from '../src/triage/outbox'
import { matchMessage } from '../src/triage/rules-match'
import { parseRules } from '../src/triage/rules-parse'
import { archivePluginPlatforms, platformLintWarnings, unknownPlatformWarnings } from '../src/triage/rules-platforms'
import { platformWarningLogger } from '../src/triage/runtime'
import type { ChatInfo, MatchInput } from '../src/triage/types'
import { BASE_FILE } from './fixtures/notify-fixtures'
import { NOW_S, ruleSet, seedChat, storePlain } from './fixtures/triage-fixtures'
import { staticImports } from './helpers/imports'

// Plugin platforms in triage `platform:` rules and notify `open_links` (follow-up of
// plugin-system). 'echo-lane' is a made-up plugin platform id; no plugin code is loaded.
const PLUGIN = 'echo-lane' as PluginPlatform

beforeEach(() => { initDb(':memory:') })

function input(platform: string): MatchInput {
  const chat: ChatInfo = { id: 1, external_id: 'room-1', name: 'room', type: 'group', platform: platform as ChatInfo['platform'], account: 'default' }
  return { message: { text: 'hello', ocr_text: null, sender_id: 's', sender_name: 'S', is_sender: 0, type: 'text' }, chat }
}

describe('platform names shared by triage and notify', () => {
  it('classifies built-in, plugin, reserved and malformed names', () => {
    expect(checkPlatformName('telegram')).toEqual({ kind: 'builtin', name: 'telegram' })
    expect(checkPlatformName(PLUGIN)).toEqual({ kind: 'plugin', name: PLUGIN })
    expect(checkPlatformName('all')).toEqual({ kind: 'reserved' })
    expect(checkPlatformName('constructor')).toEqual({ kind: 'reserved' })
    expect(checkPlatformName('my_space')).toEqual({ kind: 'invalid' })
    expect(checkPlatformName('Echo-Lane')).toEqual({ kind: 'invalid' })
  })

  it('never counts a built-in name as a plugin platform, so a plugin id cannot shadow it', () => {
    expect([...pluginPlatformsOf(['telegram', 'slack', PLUGIN, 'all', 'Bad Name'])]).toEqual([PLUGIN])
  })
})

describe('triage platform: rules on a plugin platform', () => {
  it('parses a plugin id (case folded) next to a built-in name', () => {
    const set = ruleSet({ rules: [{ id: 'r', policy: 'always-notify', match: { platform: ['Echo-Lane', 'telegram'] } }] })
    expect(set.rules[0].match.platform).toEqual([PLUGIN, 'telegram'])
  })

  it("matches that plugin platform's messages and no other platform's", () => {
    const set = ruleSet({ rules: [{ id: 'r', policy: 'always-notify', match: { platform: PLUGIN } }] })
    expect(matchMessage(set, input(PLUGIN)).rule?.id).toBe('r')
    expect(matchMessage(set, input('telegram')).rule).toBeNull()
    expect(matchMessage(set, input('echo-lane-2')).rule).toBeNull()
  })

  it('refuses reserved and malformed names with a parse problem', () => {
    for (const bad of ['all', 'constructor', 'my_space', 'echo lane']) {
      const r = parseRules(JSON.stringify({ version: 1, rules: [{ id: 'r', policy: 'skip', match: { platform: bad } }] }), 'fp0123456789')
      expect(r.ok, bad).toBe(false)
      if (!r.ok) expect(r.problems.map((p) => p.path)).toEqual(['rules[0](r).match.platform'])
    }
  })

  it('a built-in name in a rule is always the built-in: no archive read, no warning, built-in matching', () => {
    const set = ruleSet({ rules: [{ id: 'r', policy: 'skip', match: { platform: 'telegram' } }] })
    expect(unknownPlatformWarnings(set, new Set())).toEqual([])
    expect(platformLintWarnings(set, () => { throw new Error('must not open the archive') })).toEqual([])
    expect(matchMessage(set, input('telegram')).rule?.id).toBe('r')
  })

  it('hints at the built-in name for a near miss, once per rule even when listed twice', () => {
    const set = ruleSet({ rules: [{ id: 'r', policy: 'skip', match: { platform: ['telegam', 'Telegam', 'whatsap'] } }] })
    expect(unknownPlatformWarnings(set, new Set())).toEqual([
      expect.stringMatching(/^rule 'r': platform 'telegam' \(did you mean 'telegram'\?\) is not a built-in platform/),
      expect.stringMatching(/^rule 'r': platform 'whatsap' \(did you mean 'whatsapp'\?\)/),
    ])
    for (const id of [PLUGIN, 'lark', 'line']) {
      expect(unknownPlatformWarnings(ruleSet({ rules: [{ id: 'r', policy: 'skip', match: { platform: id } }] }), new Set())[0], id).not.toMatch(/did you mean/)
    }
  })

  it('warns about a plugin id with no chats in the archive, and stops once the plugin has synced', () => {
    const set = ruleSet({ rules: [{ id: 'r', policy: 'skip', match: { platform: [PLUGIN, 'slack'] } }] })
    const db = getDb()
    expect(archivePluginPlatforms(db)).toEqual(new Set())
    expect(unknownPlatformWarnings(set, archivePluginPlatforms(db))).toEqual([
      expect.stringMatching(/^rule 'r': platform 'echo-lane' is not a built-in platform and no plugin platform by that name has chats in the archive/),
    ])
    seedChat({ platform: PLUGIN, externalId: 'room-1' })
    seedChat({ platform: 'telegram', externalId: 'tg-1' })
    expect(archivePluginPlatforms(db)).toEqual(new Set([PLUGIN]))
    expect(unknownPlatformWarnings(set, archivePluginPlatforms(db))).toEqual([])
  })

  it('the daemon logs the warning once per rules version and survives a lookup error', () => {
    const lines: string[] = []
    let calls = 0
    const check = platformWarningLogger(() => { calls += 1; return new Set<string>() }, (l) => { lines.push(l) })
    const set = ruleSet({ rules: [{ id: 'r', policy: 'skip', match: { platform: PLUGIN } }] }, 'aaaaaaaaaaaa')
    check(set)
    check(set)
    expect(calls).toBe(1)
    expect(lines).toEqual([expect.stringMatching(/^\[triage\] warning: rule 'r': platform 'echo-lane'/)])
    check(ruleSet({ rules: [{ id: 'r', policy: 'skip' }] }, 'bbbbbbbbbbbb'))
    expect(calls).toBe(1) // no platform filter: no lookup
    const failing = platformWarningLogger(() => { throw new Error('db closed') }, (l) => { lines.push(l) })
    expect(() => { failing(set) }).not.toThrow()
    expect(lines.at(-1)).toBe('[triage] could not check rule platforms: db closed')
    const before = lines.length
    failing(set)
    failing(set)
    expect(lines.length).toBe(before) // a lasting failure is logged once per rules version
    let fail = true
    const retried = platformWarningLogger(() => { if (fail) throw new Error('busy'); return new Set<string>() }, (l) => { lines.push(l) })
    retried(set)
    fail = false
    retried(set)
    expect(lines.at(-1)).toMatch(/^\[triage\] warning: rule 'r': platform 'echo-lane'/)
  })

  describe('khipu triage test --rules', () => {
    let dir: string
    let rulesPath: string
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-platforms-'))
      rulesPath = path.join(dir, 'khipu.triage.json')
      fs.writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [{ id: 'echo', policy: 'always-notify', match: { platform: PLUGIN } }] }))
    })
    afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }) })

    const run = async (openDb: () => ReturnType<typeof getDb> = () => getDb()): Promise<string[]> => {
      const out: string[] = []
      const code = await runTriageCli(['test', '--rules'], {
        env: { KHIPU_TRIAGE_CONFIG: rulesPath }, out: (l) => { out.push(l) }, err: (l) => { out.push(l) },
        openDb, slack: { watchedFor: () => [] }, nowMs: () => NOW_S * 1000, llmDeps: { writeStderr: () => {} },
      })
      expect(code).toBe(0)
      return out.filter((l) => l.startsWith('warning:'))
    }

    it('validates the file and warns while the plugin has no chats, not after', async () => {
      expect(await run()).toEqual([expect.stringMatching(/^warning: rule 'echo': platform 'echo-lane' is not a built-in platform/)])
      storePlain(seedChat({ platform: PLUGIN, externalId: 'room-1' }))
      expect(await run()).toEqual([])
    })

    it('opens no archive for rules without a plugin platform, and turns an archive error into a warning', async () => {
      const broken = (): never => { throw new Error('archive unavailable') }
      expect(await run(broken)).toEqual(['warning: could not check rule platforms against the archive: archive unavailable'])
      fs.writeFileSync(rulesPath, JSON.stringify({ version: 1, rules: [{ id: 'k', policy: 'skip', match: { platform: 'slack', keywords: 'x' } }] }))
      expect(await run(broken)).toEqual([])
    })
  })
})

describe('notify open_links for a plugin platform', () => {
  const SOURCE = { platform: PLUGIN } as VerdictSource
  const TEMPLATE = 'https://echo.example.test/c/{chat_external_id}/m/{message_external_id}'

  it('accepts a plugin id key with the same template rules as built-ins', () => {
    const r = parseNotifyFile({ ...BASE_FILE, open_links: { [PLUGIN]: TEMPLATE, telegram: 'tg://openmessage?chat_id={chat_external_id}' } })
    expect(r.ok).toBe(true)
    if (r.ok) expect({ ...r.config.open_links }).toEqual({ [PLUGIN]: TEMPLATE, telegram: 'tg://openmessage?chat_id={chat_external_id}' })
    const bad = parseNotifyFile({ ...BASE_FILE, open_links: { [PLUGIN]: 'javascript:{chat_id}' } })
    expect(bad.ok ? [] : bad.problems.map((p) => p.path)).toEqual([`open_links.${PLUGIN}`])
  })

  it('refuses reserved and malformed keys', () => {
    const r = parseNotifyFile({ ...BASE_FILE, open_links: { all: TEMPLATE, constructor: TEMPLATE, my_space: TEMPLATE, Telegram: TEMPLATE } })
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.problems.map((p) => `${p.path}: ${p.message.split(';')[0]}`)).toEqual([
        'open_links.all: is a reserved name, not a platform',
        'open_links.constructor: is a reserved name, not a platform',
        'open_links.my_space: unknown platform',
        'open_links.Telegram: unknown platform',
      ])
    }
  })

  it('builds the Open link for a plugin platform message from its template, and gives null without one', () => {
    const msg = storePlain(seedChat({ platform: PLUGIN, externalId: 'room 1' }), { external_id: 'm/9' })
    const parsed = parseNotifyFile({ ...BASE_FILE, open_links: { [PLUGIN]: TEMPLATE } })
    if (!parsed.ok) throw new Error('config should parse')
    expect(resolveOpenUrl({ db: getDb(), templates: parsed.config.open_links }, msg, SOURCE)).toBe('https://echo.example.test/c/room%201/m/m%2F9')
    expect(resolveOpenUrl({ db: getDb(), templates: { telegram: 'tg://x?{chat_id}' } }, msg, SOURCE)).toBeNull()
    const none = parseNotifyFile(BASE_FILE)
    if (!none.ok) throw new Error('config should parse')
    expect(resolveOpenUrl({ db: getDb(), templates: none.config.open_links }, msg, SOURCE)).toBeNull()
  })

  it('a plugin platform named like an Object.prototype key gets no inherited template', () => {
    const msg = storePlain(seedChat({ platform: 'tostring' as PluginPlatform, externalId: 'r' }))
    const none = parseNotifyFile(BASE_FILE)
    if (!none.ok) throw new Error('config should parse')
    expect(resolveOpenUrl({ db: getDb(), templates: none.config.open_links }, msg, SOURCE)).toBeNull()
    expect(resolveOpenUrl({ db: getDb(), templates: {} }, msg, SOURCE)).toBeNull()
  })

  it('warns at startup about a plugin id key with no chats in the archive, not about built-ins or known plugins', () => {
    const templates = { [PLUGIN]: TEMPLATE, telegram: 'tg://x?{chat_id}' }
    expect(openLinkWarnings(getDb(), templates)).toEqual([expect.stringMatching(/^\[notify\] warning: open_links\.echo-lane: no built-in or plugin platform named 'echo-lane'/)])
    seedChat({ platform: PLUGIN, externalId: 'room-1' })
    expect(openLinkWarnings(getDb(), templates)).toEqual([])
    expect(openLinkWarnings(getDb(), { telegram: 'tg://x?{chat_id}' })).toEqual([])
    expect(openLinkWarnings(getDb(), { telegam: TEMPLATE })).toEqual([expect.stringContaining("open_links.telegam (did you mean 'telegram'?)")])
    const closed = { prepare: () => { throw new Error('closed') } } as unknown as ReturnType<typeof getDb>
    expect(openLinkWarnings(closed, templates)).toEqual(['[notify] could not check open_links platforms: closed'])
  })
})

describe('no plugin code in triage or notify', () => {
  it('no file under src/triage or src/notify imports anything under src/plugins', () => {
    const root = path.join(__dirname, '..')
    const walk = (dir: string): string[] => fs.readdirSync(path.join(root, dir)).flatMap((name) => {
      const rel = `${dir}/${name}`
      return fs.statSync(path.join(root, rel)).isDirectory() ? walk(rel) : rel.endsWith('.ts') ? [rel] : []
    })
    const bad = [...walk('src/triage'), ...walk('src/notify')].flatMap((f) => staticImports(f)
      .filter((i) => i.from.startsWith('.') && path.posix.join(path.posix.dirname(f), i.from).startsWith('src/plugins'))
      .map((i) => `${f} => ${i.from}`))
    expect(bad).toEqual([])
  })
})
