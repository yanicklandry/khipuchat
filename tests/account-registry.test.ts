import { describe, it, expect, beforeEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { loadRegistry } from '../src/account-registry'
import { PLATFORMS } from '../src/sync-all'

// ── Helpers ──────────────────────────────────────────────────────────────────

function writeTmpConfig(obj: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-reg-'))
  const file = path.join(dir, 'khipu.config.json')
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8')
  return file
}

// ── 1. Absent config file (legacy fallback) ──────────────────────────────────

describe('loadRegistry — absent config file', () => {
  it('returns default account for telegram when env vars are set', () => {
    const env = {
      TELEGRAM_API_ID: '12345',
      TELEGRAM_API_HASH: 'abcdef',
      TELEGRAM_PHONE_NUMBER: '+1234567890',
    }
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.listAccounts('telegram')).toEqual(['default'])
  })

  it('returns credentials from env vars for the default telegram account', () => {
    const env = {
      TELEGRAM_API_ID: '12345',
      TELEGRAM_API_HASH: 'abc',
      TELEGRAM_PHONE_NUMBER: '+1',
    }
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    const creds = reg.credentialsFor('telegram', 'default')
    expect(creds.name).toBe('default')
    expect(creds.fields).toEqual({
      TELEGRAM_API_ID: '12345',
      TELEGRAM_API_HASH: 'abc',
      TELEGRAM_PHONE_NUMBER: '+1',
    })
  })

  it('returns empty list for telegram when no env vars are set', () => {
    const env: NodeJS.ProcessEnv = {}
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.listAccounts('telegram')).toEqual([])
  })

  it('returns default account for discord when DISCORD_TOKEN is set', () => {
    const env = { DISCORD_TOKEN: 'tok123' }
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.listAccounts('discord')).toEqual(['default'])
    const creds = reg.credentialsFor('discord', 'default')
    expect(creds.fields).toEqual({ DISCORD_TOKEN: 'tok123' })
  })

  it('returns default account for slack when SLACK_USER_TOKEN is set', () => {
    const env = { SLACK_USER_TOKEN: 'xoxp-abc' }
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.listAccounts('slack')).toEqual(['default'])
  })

  it('returns default account for email when EMAIL_IMAP_HOST and other vars are set', () => {
    const env = { EMAIL_IMAP_HOST: 'mail.example.com', EMAIL_IMAP_USER: 'user', EMAIL_IMAP_PASS: 'pass' }
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.listAccounts('email')).toEqual(['default'])
    const creds = reg.credentialsFor('email', 'default')
    expect(creds.fields).toEqual({ EMAIL_IMAP_HOST: 'mail.example.com', EMAIL_IMAP_USER: 'user', EMAIL_IMAP_PASS: 'pass' })
  })

  it('returns empty list for imessage (no env vars)', () => {
    const env: NodeJS.ProcessEnv = {}
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    // imessage uses local system, no env vars, so always returns ['default']
    expect(reg.listAccounts('imessage')).toEqual(['default'])
  })

  it('returns empty list for whatsapp (no env vars)', () => {
    const env: NodeJS.ProcessEnv = {}
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    // whatsapp uses local session, no env vars, so always returns ['default']
    expect(reg.listAccounts('whatsapp')).toEqual(['default'])
  })

  it('threads WHATSAPP_SESSION into the synthesized default account fields', () => {
    const env: NodeJS.ProcessEnv = { WHATSAPP_SESSION: '/custom/wa-session' }
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.credentialsFor('whatsapp', 'default').fields).toEqual({ WHATSAPP_SESSION: '/custom/wa-session' })
  })

  it('threads ZALO_SESSION into the synthesized default account fields', () => {
    const env: NodeJS.ProcessEnv = { ZALO_SESSION: '/custom/zalo-session' }
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.credentialsFor('zalo', 'default').fields).toEqual({ ZALO_SESSION: '/custom/zalo-session' })
  })

  it('threads an optional legacy ZALO_UID into the default zalo account (zalo-full-history 2.5)', () => {
    const env: NodeJS.ProcessEnv = { ZALO_UID: '283886062958706980' }
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.credentialsFor('zalo', 'default').fields).toEqual({ ZALO_UID: '283886062958706980' })
  })

  it('threads ZALO_SESSION and ZALO_UID together', () => {
    const env: NodeJS.ProcessEnv = { ZALO_SESSION: '/s', ZALO_UID: '42' }
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.credentialsFor('zalo', 'default').fields).toEqual({ ZALO_SESSION: '/s', ZALO_UID: '42' })
  })

  it('ZALO_UID never leaks into the whatsapp account', () => {
    const env: NodeJS.ProcessEnv = { ZALO_UID: '42', WHATSAPP_SESSION: '/wa' }
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.credentialsFor('whatsapp', 'default').fields).toEqual({ WHATSAPP_SESSION: '/wa' })
  })

  it('whatsapp/zalo default fields stay empty when no custom session env var is set', () => {
    const env: NodeJS.ProcessEnv = {}
    const reg = loadRegistry('/nonexistent/khipu.config.json', env)
    expect(reg.credentialsFor('whatsapp', 'default').fields).toEqual({})
    expect(reg.credentialsFor('zalo', 'default').fields).toEqual({})
  })
})

// ── 2. Config file present ────────────────────────────────────────────────────

describe('loadRegistry — config file present', () => {
  it('listAccounts returns names in config-declared order', () => {
    const configPath = writeTmpConfig({
      slack: [
        { name: 'work', userToken: 'tok-work' },
        { name: 'personal', userToken: 'tok-personal' },
        { name: 'oss', userToken: 'tok-oss' },
      ],
    })
    const reg = loadRegistry(configPath, {})
    expect(reg.listAccounts('slack')).toEqual(['work', 'personal', 'oss'])
  })

  it('listAccounts returns empty array for platform not in config', () => {
    const configPath = writeTmpConfig({ slack: [{ name: 'work', userToken: 'tok' }] })
    const reg = loadRegistry(configPath, {})
    expect(reg.listAccounts('telegram')).toEqual([])
  })

  it('credentialsFor returns fields from config (raw values)', () => {
    const configPath = writeTmpConfig({
      slack: [
        { name: 'work', userToken: 'xoxp-direct' },
      ],
    })
    const reg = loadRegistry(configPath, {})
    const creds = reg.credentialsFor('slack', 'work')
    expect(creds.name).toBe('work')
    expect(creds.fields['userToken']).toBe('xoxp-direct')
  })

  it('credentialsFor resolves $VAR references using the provided env', () => {
    const configPath = writeTmpConfig({
      slack: [
        { name: 'work', userToken: '$SLACK_WORK_TOKEN' },
      ],
    })
    const env = { SLACK_WORK_TOKEN: 'xoxp-resolved' }
    const reg = loadRegistry(configPath, env)
    const creds = reg.credentialsFor('slack', 'work')
    expect(creds.fields['userToken']).toBe('xoxp-resolved')
  })

  it('telegram config with multiple accounts returns names in order', () => {
    const configPath = writeTmpConfig({
      telegram: [
        { name: 'personal', apiId: '111', apiHash: 'aaa', phoneNumber: '+1' },
        { name: 'work', apiId: '222', apiHash: 'bbb', phoneNumber: '+2' },
      ],
    })
    const reg = loadRegistry(configPath, {})
    expect(reg.listAccounts('telegram')).toEqual(['personal', 'work'])
  })

  it('empty config file results in legacy fallback for env-configured platforms', () => {
    const configPath = writeTmpConfig({})
    const env = { TELEGRAM_API_ID: '1', TELEGRAM_API_HASH: 'h', TELEGRAM_PHONE_NUMBER: '+1' }
    const reg = loadRegistry(configPath, env)
    expect(reg.listAccounts('telegram')).toEqual(['default'])
  })
})

// ── 3. credentialsFor edge cases ─────────────────────────────────────────────

describe('credentialsFor', () => {
  it('throws for unknown account', () => {
    const configPath = writeTmpConfig({ slack: [{ name: 'work', userToken: 'tok' }] })
    const reg = loadRegistry(configPath, {})
    expect(() => reg.credentialsFor('slack', 'unknown')).toThrow()
  })

  it('throws for platform not in registry', () => {
    const configPath = writeTmpConfig({ slack: [{ name: 'work', userToken: 'tok' }] })
    const reg = loadRegistry(configPath, {})
    expect(() => reg.credentialsFor('discord', 'default')).toThrow()
  })
})

// ── 4. Validation errors ──────────────────────────────────────────────────────

describe('loadRegistry — validation errors', () => {
  it('throws missing_env when a $VAR field references an absent environment variable', () => {
    const configPath = writeTmpConfig({
      slack: [
        { name: 'work', userToken: '$MISSING_VAR' },
      ],
    })
    const env: NodeJS.ProcessEnv = {}
    let caught: unknown
    try {
      loadRegistry(configPath, env)
    } catch (err) {
      caught = err
    }
    expect(caught).toBeDefined()
    expect((caught as { kind: string }).kind).toBe('missing_env')
    expect((caught as { variable: string }).variable).toBe('MISSING_VAR')
    expect((caught as { account: string }).account).toBe('work')
  })

  it('throws duplicate_name when two accounts on the same platform share a name', () => {
    const configPath = writeTmpConfig({
      slack: [
        { name: 'work', userToken: 'tok-1' },
        { name: 'work', userToken: 'tok-2' },
      ],
    })
    let caught: unknown
    try {
      loadRegistry(configPath, {})
    } catch (err) {
      caught = err
    }
    expect(caught).toBeDefined()
    expect((caught as { kind: string }).kind).toBe('duplicate_name')
    expect((caught as { platform: string }).platform).toBe('slack')
    expect((caught as { name: string }).name).toBe('work')
  })

  it('throws empty_name when an account entry has an empty name', () => {
    const configPath = writeTmpConfig({
      slack: [
        { name: '', userToken: 'tok' },
      ],
    })
    let caught: unknown
    try {
      loadRegistry(configPath, {})
    } catch (err) {
      caught = err
    }
    expect(caught).toBeDefined()
    expect((caught as { kind: string }).kind).toBe('empty_name')
  })

  it('treats account names case-sensitively — Work and work are distinct, not duplicates', () => {
    const configPath = writeTmpConfig({
      slack: [
        { name: 'Work', userToken: 'tok-Work' },
        { name: 'work', userToken: 'tok-work' },
      ],
    })
    const reg = loadRegistry(configPath, {})
    expect(reg.listAccounts('slack')).toEqual(['Work', 'work'])
    expect(reg.credentialsFor('slack', 'Work').fields['userToken']).toBe('tok-Work')
    expect(reg.credentialsFor('slack', 'work').fields['userToken']).toBe('tok-work')
  })
})

// ── README examples ──────────────────────────────────────────────────────────

/** The ```json blocks of README.md that follow `marker`, up to the next `## ` heading. */
function readmeJsonBlocks(marker: string): string[] {
  const readme = fs.readFileSync(path.join(__dirname, '..', 'README.md'), 'utf8')
  const start = readme.indexOf(marker)
  if (start < 0) throw new Error(`README marker not found: ${marker}`)
  const rest = readme.slice(start + marker.length)
  const end = rest.search(/^## /m)
  const section = end < 0 ? rest : rest.slice(0, end)
  return [...section.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1])
}

/** Every `$VAR` the config references, set to a dummy value. */
function envFor(text: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const m of text.matchAll(/"\$([A-Z0-9_]+)"/g)) env[m[1]] = `value-of-${m[1]}`
  return env
}

/** The credential fields each platform's adapter reads (src/platforms/<platform>/sync.ts). */
const ADAPTER_FIELDS: Record<string, readonly string[]> = {
  telegram: ['TELEGRAM_API_ID', 'TELEGRAM_API_HASH', 'TELEGRAM_SESSION_STRING'],
  slack: ['SLACK_USER_TOKEN', 'SLACK_COOKIE'],
  discord: ['DISCORD_TOKEN'],
  email: ['EMAIL_IMAP_HOST', 'EMAIL_IMAP_USER', 'EMAIL_IMAP_PASS'],
  signal: ['BEEPER_ACCESS_TOKEN', 'SIGNAL_CLI_SOCKET'],
  facebook: ['BEEPER_ACCESS_TOKEN'],
  whatsapp: ['WHATSAPP_SESSION'],
  zalo: ['ZALO_SESSION', 'ZALO_UID'],
  imessage: [],
}

describe('loadRegistry: README khipu.config.json examples', () => {
  const sections = ['## Multi-account configuration', '**QR logins.**']

  for (const marker of sections) {
    it(`every example under "${marker}" loads with named accounts and no literal secrets`, () => {
      const blocks = readmeJsonBlocks(marker)
      expect(blocks.length).toBeGreaterThan(0)
      for (const block of blocks) {
        const raw = JSON.parse(block) as Record<string, Array<Record<string, string>>>
        const reg = loadRegistry(writeTmpConfig(raw), envFor(block))
        for (const [platform, entries] of Object.entries(raw)) {
          expect(PLATFORMS as readonly string[]).toContain(platform)
          expect(Array.isArray(entries)).toBe(true)
          expect(reg.listAccounts(platform as never)).toEqual(entries.map((e) => e.name))
          for (const entry of entries) {
            const creds = reg.credentialsFor(platform as never, entry.name)
            for (const [field, value] of Object.entries(entry)) {
              if (field === 'name') continue
              expect(ADAPTER_FIELDS[platform]).toContain(field)
              // Credentials are $VAR references resolved from the environment, never literals.
              expect(value.startsWith('$')).toBe(true)
              expect(creds.fields[field]).toBe(`value-of-${value.slice(1)}`)
            }
          }
        }
      }
    })
  }

  it('the multi-account example leaves WhatsApp out of the daemon', () => {
    const [block] = readmeJsonBlocks('## Multi-account configuration')
    const reg = loadRegistry(writeTmpConfig(JSON.parse(block)), envFor(block))
    expect(reg.listAccounts('whatsapp')).toEqual([])
    expect(reg.listAccounts('zalo')).toEqual(['default'])
    expect(reg.credentialsFor('zalo', 'default').fields).toEqual({})
  })

  it('a referenced variable that is unset fails with the documented message', () => {
    const [block] = readmeJsonBlocks('## Multi-account configuration')
    const env = envFor(block)
    delete env['TELEGRAM_SESSION_STRING']
    expect(() => loadRegistry(writeTmpConfig(JSON.parse(block)), env)).toThrow('Missing env var "TELEGRAM_SESSION_STRING"')
  })
})

describe('loadRegistry: $VAR from the .env beside the config file', () => {
  function configWithEnvFile(config: unknown, dotEnv: string): string {
    const file = writeTmpConfig(config)
    fs.writeFileSync(path.join(path.dirname(file), '.env'), dotEnv, 'utf8')
    return file
  }

  const config = {
    slack: [{ name: 'default', SLACK_USER_TOKEN: '$SLACK_USER_TOKEN' }],
    zalo: [{ name: 'default' }],
  }

  it('resolves a variable the environment lacks from that .env (one-shot scripts do not load it)', () => {
    const reg = loadRegistry(configWithEnvFile(config, 'SLACK_USER_TOKEN=from-dotenv\n'), {})
    expect(reg.credentialsFor('slack', 'default').fields['SLACK_USER_TOKEN']).toBe('from-dotenv')
    expect(reg.listAccounts('zalo')).toEqual(['default'])
  })

  it('prefers the environment over that .env, as dotenv does', () => {
    const reg = loadRegistry(configWithEnvFile(config, 'SLACK_USER_TOKEN=from-dotenv\n'), { SLACK_USER_TOKEN: 'from-env' })
    expect(reg.credentialsFor('slack', 'default').fields['SLACK_USER_TOKEN']).toBe('from-env')
  })

  it('still fails when neither defines the variable', () => {
    expect(() => loadRegistry(configWithEnvFile(config, 'OTHER=1\n'), {})).toThrow('Missing env var "SLACK_USER_TOKEN"')
  })

  it('does not change the no-file fallback, which reads the environment alone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-reg-'))
    fs.writeFileSync(path.join(dir, '.env'), 'SLACK_USER_TOKEN=from-dotenv\n', 'utf8')
    const reg = loadRegistry(path.join(dir, 'khipu.config.json'), {})
    expect(reg.listAccounts('slack')).toEqual([])
  })

  it('does not load that .env into process.env', () => {
    loadRegistry(configWithEnvFile(config, 'KHIPU_REGISTRY_TEST_ONLY=1\nSLACK_USER_TOKEN=x\n'), {})
    expect(process.env['KHIPU_REGISTRY_TEST_ONLY']).toBeUndefined()
  })
})

describe('loadRegistry: LinkedIn entries, which name an import-only platform', () => {
  const linkedin = [{ name: 'me', token: '$LINKEDIN_UNSET' }, { name: 'me' }, { name: '' }]

  it('ignores them, so an unset variable or a bad name in them is no error', () => {
    const reg = loadRegistry(writeTmpConfig({ linkedin, slack: [{ name: 'work', SLACK_COOKIE: '$SLACK_COOKIE' }] }), { SLACK_COOKIE: 'c' })
    expect(reg.listAccounts('linkedin')).toEqual([])
    expect(reg.listAccounts('slack')).toEqual(['work'])
    expect(reg.credentialsFor('slack', 'work').fields).toEqual({ SLACK_COOKIE: 'c' })
    expect(reg.listAccounts('imessage')).toEqual([])
  })

  it('keeps the .env setup of the other platforms when the file lists only LinkedIn', () => {
    const reg = loadRegistry(writeTmpConfig({ linkedin }), { DISCORD_TOKEN: 't' })
    expect(reg.credentialsFor('discord', 'default').fields).toEqual({ DISCORD_TOKEN: 't' })
    expect(reg.listAccounts('imessage')).toEqual(['default'])
    expect(reg.listAccounts('linkedin')).toEqual([])
  })

  it('still reports an unset variable of another platform', () => {
    expect(() => loadRegistry(writeTmpConfig({ linkedin, slack: [{ name: 'work', SLACK_COOKIE: '$SLACK_COOKIE' }] }), {})).toThrow(
      'Missing env var "SLACK_COOKIE"',
    )
  })
})

describe('loadRegistry: a file that holds no object', () => {
  it.each([
    ['null', null, ['default']],
    ['a number', 5, ['default']],
    ['an empty array', [], ['default']],
    ['an array', ['telegram'], []],
    ['a string', 'telegram', []],
  ])('reads %s as before', (_label, content, discord) => {
    expect(loadRegistry(writeTmpConfig(content), { DISCORD_TOKEN: 't' }).listAccounts('discord')).toEqual(discord)
  })
})
