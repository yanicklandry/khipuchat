import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  accountNameFor,
  accountSlug,
  applyCredentialWrite,
  envVarNames,
  nodeWriterFs,
  planCredentialWrite,
  type ValidatedWorkspace,
} from '../src/platforms/slack/login/credential-writer'
import type { SlackIdentity } from '../src/platforms/slack/types'

const COOKIE = 'xoxd-fake%2Bcookie%3D'
const TOKEN_ACME = 'xoxc-1111-2222-fake-acme'
const TOKEN_BETA = 'xoxc-3333-4444-fake-beta'

function identity(teamId: string, teamName: string, url: string): SlackIdentity {
  return { teamId, teamName, url, userId: 'U1', userName: 'someone', enterpriseId: null }
}

function workspace(token: string, account: string, url: string): ValidatedWorkspace {
  return {
    candidate: { token, hintName: null, hintUrl: null },
    identity: identity(`T-${account}`, account, url),
    account,
  }
}

const ACME = workspace(TOKEN_ACME, 'acme-corp', 'https://acme-corp.slack.com/')
const BETA = workspace(TOKEN_BETA, 'beta', 'https://beta.slack.com/')

let dir: string
let envPath: string
let configPath: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-writer-'))
  envPath = path.join(dir, '.env')
  configPath = path.join(dir, 'khipu.config.json')
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

function mode(p: string): number {
  return fs.statSync(p).mode & 0o777
}

function noSecrets(lines: readonly string[]): void {
  const text = lines.join('\n')
  expect(text).not.toContain(TOKEN_ACME)
  expect(text).not.toContain(TOKEN_BETA)
  expect(text).not.toContain(COOKIE)
}

describe('naming', () => {
  it('derives the slug from the url subdomain, else the team name', () => {
    expect(accountSlug(identity('T1', 'Acme Corp', 'https://acme-corp.slack.com/'))).toBe('acme-corp')
    expect(accountSlug(identity('T1', 'Acme Corp', 'https://big.enterprise.slack.com/'))).toBe('big')
    expect(accountSlug(identity('T1', 'Acme Corp!', 'not a url'))).toBe('acme-corp')
    expect(accountSlug(identity('T1', 'Acme Corp', 'https://example.org/'))).toBe('acme-corp')
  })

  it('keeps an existing name, else de-duplicates the slug', () => {
    const id = identity('T1', 'Acme', 'https://acme.slack.com/')
    expect(accountNameFor(id, 'work', new Set(['acme']))).toBe('work')
    expect(accountNameFor(id, null, new Set())).toBe('acme')
    expect(accountNameFor(id, null, new Set(['acme']))).toBe('acme-2')
    expect(accountNameFor(id, null, new Set(['acme', 'acme-2']))).toBe('acme-3')
  })

  it('builds per-account variable names', () => {
    expect(envVarNames('acme-corp')).toEqual({ token: 'SLACK_TOKEN_ACME_CORP', cookie: 'SLACK_COOKIE_ACME_CORP' })
    expect(envVarNames('work.2')).toEqual({ token: 'SLACK_TOKEN_WORK_2', cookie: 'SLACK_COOKIE_WORK_2' })
  })
})

describe('planCredentialWrite', () => {
  it('chooses the plan kind', () => {
    const base = { cookie: COOKIE }
    expect(planCredentialWrite({ ...base, workspaces: [ACME], configExists: true, printOnly: true }).kind).toBe('print')
    expect(planCredentialWrite({ ...base, workspaces: [ACME], configExists: true, printOnly: false }).kind).toBe('config')
    expect(planCredentialWrite({ ...base, workspaces: [ACME], configExists: false, printOnly: false })).toEqual({
      kind: 'legacy',
      env: { SLACK_USER_TOKEN: TOKEN_ACME, SLACK_COOKIE: COOKIE },
    })
    const snippet = planCredentialWrite({ ...base, workspaces: [ACME, BETA], configExists: false, printOnly: false })
    expect(snippet).toEqual({
      kind: 'snippet',
      env: {
        SLACK_TOKEN_ACME_CORP: TOKEN_ACME,
        SLACK_COOKIE_ACME_CORP: COOKIE,
        SLACK_TOKEN_BETA: TOKEN_BETA,
        SLACK_COOKIE_BETA: COOKIE,
      },
      entries: [
        { name: 'acme-corp', SLACK_USER_TOKEN: '$SLACK_TOKEN_ACME_CORP', SLACK_COOKIE: '$SLACK_COOKIE_ACME_CORP' },
        { name: 'beta', SLACK_USER_TOKEN: '$SLACK_TOKEN_BETA', SLACK_COOKIE: '$SLACK_COOKIE_BETA' },
      ],
    })
  })
})

describe('applyCredentialWrite', () => {
  it('config: upserts .env and config entries, keeps everything else, 0600', () => {
    fs.writeFileSync(envPath, '# my settings\nOTHER=keep-me\nSLACK_TOKEN_BETA=old-value\n\nDISCORD_TOKEN=abc\n', { mode: 0o644 })
    const config = {
      telegram: [{ name: 'main', TELEGRAM_API_ID: '$TG_ID' }],
      slack: [
        { name: 'beta', SLACK_USER_TOKEN: '$OLD', SLACK_COOKIE: '$OLD_C', SLACK_WATCH_CHANNELS: 'general,dev' },
        { name: 'other', SLACK_USER_TOKEN: '$SLACK_TOKEN_OTHER', SLACK_COOKIE: '$SLACK_COOKIE_OTHER' },
      ],
      extra: { keep: true },
    }
    fs.writeFileSync(configPath, JSON.stringify(config))

    const plan = planCredentialWrite({ workspaces: [ACME, BETA], cookie: COOKIE, configExists: true, printOnly: false })
    const result = applyCredentialWrite(plan, { envPath, configPath }, nodeWriterFs)

    const env = fs.readFileSync(envPath, 'utf8')
    expect(env).toBe(
      [
        '# my settings',
        'OTHER=keep-me',
        `SLACK_TOKEN_BETA=${TOKEN_BETA}`,
        '',
        'DISCORD_TOKEN=abc',
        `SLACK_TOKEN_ACME_CORP=${TOKEN_ACME}`,
        `SLACK_COOKIE_ACME_CORP=${COOKIE}`,
        `SLACK_COOKIE_BETA=${COOKIE}`,
        '',
      ].join('\n'),
    )
    expect(mode(envPath)).toBe(0o600)

    const text = fs.readFileSync(configPath, 'utf8')
    expect(text.endsWith('}\n')).toBe(true)
    expect(text).toContain('\n  "telegram"')
    expect(JSON.parse(text)).toEqual({
      telegram: [{ name: 'main', TELEGRAM_API_ID: '$TG_ID' }],
      slack: [
        { name: 'beta', SLACK_USER_TOKEN: '$SLACK_TOKEN_BETA', SLACK_COOKIE: '$SLACK_COOKIE_BETA', SLACK_WATCH_CHANNELS: 'general,dev' },
        { name: 'other', SLACK_USER_TOKEN: '$SLACK_TOKEN_OTHER', SLACK_COOKIE: '$SLACK_COOKIE_OTHER' },
        { name: 'acme-corp', SLACK_USER_TOKEN: '$SLACK_TOKEN_ACME_CORP', SLACK_COOKIE: '$SLACK_COOKIE_ACME_CORP' },
      ],
      extra: { keep: true },
    })
    expect(fs.existsSync(`${configPath}.tmp`)).toBe(false)
    expect(result.lines).toEqual([
      `saved acme-corp to ${envPath} and ${configPath}`,
      `saved beta to ${envPath} and ${configPath}`,
    ])
    noSecrets([...result.lines, ...result.errLines])
  })

  it('config: adds a slack array when the config has none', () => {
    fs.writeFileSync(configPath, '{"discord":[{"name":"d","DISCORD_TOKEN":"$D"}]}')
    const plan = planCredentialWrite({ workspaces: [ACME], cookie: COOKIE, configExists: true, printOnly: false })
    applyCredentialWrite(plan, { envPath, configPath }, nodeWriterFs)
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
    expect(parsed.discord).toEqual([{ name: 'd', DISCORD_TOKEN: '$D' }])
    expect(parsed.slack).toHaveLength(1)
    expect(mode(envPath)).toBe(0o600)
  })

  it('config: invalid JSON throws before anything is written', () => {
    fs.writeFileSync(configPath, '{ not json')
    const plan = planCredentialWrite({ workspaces: [ACME], cookie: COOKIE, configExists: true, printOnly: false })
    expect(() => applyCredentialWrite(plan, { envPath, configPath }, nodeWriterFs)).toThrow()
    expect(fs.existsSync(envPath)).toBe(false)
  })

  it('legacy: upserts SLACK_USER_TOKEN and SLACK_COOKIE, creates no config', () => {
    fs.writeFileSync(envPath, 'A=1\nSLACK_USER_TOKEN=xoxp-old-fake\n# note\n', { mode: 0o644 })
    const plan = planCredentialWrite({ workspaces: [ACME], cookie: COOKIE, configExists: false, printOnly: false })
    const result = applyCredentialWrite(plan, { envPath, configPath }, nodeWriterFs)
    expect(fs.readFileSync(envPath, 'utf8')).toBe(`A=1\nSLACK_USER_TOKEN=${TOKEN_ACME}\n# note\nSLACK_COOKIE=${COOKIE}\n`)
    expect(mode(envPath)).toBe(0o600)
    expect(fs.existsSync(configPath)).toBe(false)
    noSecrets([...result.lines, ...result.errLines])
  })

  it('legacy: creates the .env with mode 0600 when missing', () => {
    const plan = planCredentialWrite({ workspaces: [ACME], cookie: COOKIE, configExists: false, printOnly: false })
    applyCredentialWrite(plan, { envPath, configPath }, nodeWriterFs)
    expect(fs.readFileSync(envPath, 'utf8')).toBe(`SLACK_USER_TOKEN=${TOKEN_ACME}\nSLACK_COOKIE=${COOKIE}\n`)
    expect(mode(envPath)).toBe(0o600)
  })

  it('snippet: writes per-account lines, prints entries and the file-mode note, creates no config', () => {
    const plan = planCredentialWrite({ workspaces: [ACME, BETA], cookie: COOKIE, configExists: false, printOnly: false })
    const result = applyCredentialWrite(plan, { envPath, configPath }, nodeWriterFs)
    const env = fs.readFileSync(envPath, 'utf8')
    expect(env).toContain(`SLACK_TOKEN_ACME_CORP=${TOKEN_ACME}`)
    expect(env).toContain(`SLACK_COOKIE_BETA=${COOKIE}`)
    expect(mode(envPath)).toBe(0o600)
    expect(fs.existsSync(configPath)).toBe(false)
    const text = result.lines.join('\n')
    expect(text).toContain('"SLACK_USER_TOKEN": "$SLACK_TOKEN_ACME_CORP"')
    expect(text).toContain('"name": "beta"')
    expect(text).toContain('file-based configuration')
    noSecrets([...result.lines, ...result.errLines])
  })

  it('print: writes nothing, prints env lines and entries, warns on stderr', () => {
    const plan = planCredentialWrite({ workspaces: [ACME, BETA], cookie: COOKIE, configExists: false, printOnly: true })
    const result = applyCredentialWrite(plan, { envPath, configPath }, nodeWriterFs)
    expect(fs.readdirSync(dir)).toEqual([])
    expect(result.lines).toContain(`SLACK_TOKEN_ACME_CORP=${TOKEN_ACME}`)
    expect(result.lines).toContain(`SLACK_COOKIE_BETA=${COOKIE}`)
    expect(result.lines.join('\n')).toContain('"SLACK_COOKIE": "$SLACK_COOKIE_BETA"')
    expect(result.errLines.join('\n')).toMatch(/secrets/)
    expect(result.errLines.join('\n')).not.toContain(TOKEN_ACME)
  })

  it('quotes env values that need it', () => {
    const plan = planCredentialWrite({ workspaces: [ACME], cookie: 'has space"quote', configExists: false, printOnly: false })
    applyCredentialWrite(plan, { envPath, configPath }, nodeWriterFs)
    expect(fs.readFileSync(envPath, 'utf8')).toContain('SLACK_COOKIE="has space\\"quote"')
  })
})
