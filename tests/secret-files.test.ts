import { describe, it, expect, afterEach, beforeEach } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  SECRET_NAMES,
  SECRET_NAME_PATTERNS,
  formatSecretFileError,
  isSecretName,
  resolveSecretFiles,
} from '../src/secret-files'
import type { SecretFileError, SecretFileResult } from '../src/secret-files'

// Written out independently of the module, so a name dropped from the
// allowlist fails here.
const FIXED_NAMES = [
  'DB_KEY',
  'INGRESS_TOKEN',
  'INGRESS_SIGNING_KEY',
  'WEB_USER',
  'WEB_PASS',
  'MCP_SECRET',
  'KHIPU_LLM_API_KEY',
  'TELEGRAM_API_HASH',
  'TELEGRAM_SESSION_STRING',
  'DISCORD_TOKEN',
  'SLACK_USER_TOKEN',
  'SLACK_COOKIE',
  'EMAIL_IMAP_PASS',
  'NTFY_TOKEN',
  'PUSHOVER_APP_TOKEN',
  'PUSHOVER_USER_KEY',
  'TELEGRAM_NOTIFY_BOT_TOKEN',
]

const PATTERN_NAMES = [
  'INGRESS_TOKEN_PRESENCE',
  'INGRESS_TOKEN_ACTION_RUNNER_2',
  'SLACK_TOKEN_ACME',
  'SLACK_COOKIE_ACME_EU',
  'MCP_TOKEN_LAPTOP',
]

/** A reader over an in-memory file table that records what was asked for. */
function fakeFiles(files: Record<string, string>) {
  const reads: string[] = []
  const read = (file: string): string => {
    reads.push(file)
    const content = files[file]
    if (content === undefined) throw new Error(`ENOENT: ${file}`)
    return content
  }
  return { read, reads }
}

function resolvedEnv(result: SecretFileResult): NodeJS.ProcessEnv {
  if (!result.ok) throw new Error(`expected success, got ${result.error.kind}`)
  return result.env
}

function failure(result: SecretFileResult): SecretFileError {
  if (result.ok) throw new Error('expected an error result')
  return result.error
}

describe('the allowlist', () => {
  it('lists exactly the fixed names of requirement 6.7', () => {
    expect([...SECRET_NAMES].sort()).toEqual([...FIXED_NAMES].sort())
  })

  it('lists exactly the three name patterns', () => {
    expect(SECRET_NAME_PATTERNS.map((pattern) => pattern.source)).toEqual([
      '^INGRESS_TOKEN_[A-Z0-9_]+$',
      '^SLACK_(TOKEN|COOKIE)_[A-Z0-9_]+$',
      '^MCP_TOKEN_[A-Z0-9_]+$',
    ])
  })

  it.each([...FIXED_NAMES, ...PATTERN_NAMES])('accepts %s', (name) => {
    expect(isSecretName(name)).toBe(true)
  })

  it.each([
    '',
    'PATH',
    'KHIPU_DB_PATH',
    'TELEGRAM_API_ID',
    'SLACK_TOKEN',
    'INGRESS_TOKEN_',
    'INGRESS_TOKEN_presence',
    'MCP_TOKEN_',
    'MCP_TOOLS_LAPTOP',
    'db_key',
    'XDB_KEY',
    'DB_KEY ',
  ])('rejects %j', (name) => {
    expect(isSecretName(name)).toBe(false)
  })

  it.each([
    'DB_KEY_FILE',
    'INGRESS_TOKEN_FILE',
    'INGRESS_TOKEN_PRESENCE_FILE',
    'SLACK_TOKEN_ACME_FILE',
    'MCP_TOKEN_LAPTOP_FILE',
  ])('never treats the companion setting %s as a secret name', (name) => {
    expect(isSecretName(name)).toBe(false)
  })
})

describe('resolveSecretFiles', () => {
  it.each([...FIXED_NAMES, ...PATTERN_NAMES])('resolves %s from its file', (name) => {
    const files = fakeFiles({ '/run/secrets/value': 's3cret\n' })

    const env = resolvedEnv(
      resolveSecretFiles({ [`${name}_FILE`]: '/run/secrets/value' }, files.read),
    )

    expect(env[name]).toBe('s3cret')
    expect(files.reads).toEqual(['/run/secrets/value'])
  })

  it('resolves several secrets at once and keeps every other setting', () => {
    const files = fakeFiles({ '/s/db': 'k1', '/s/web': 'k2' })
    const input = {
      DB_KEY_FILE: '/s/db',
      WEB_PASS_FILE: '/s/web',
      WEB_USER: 'operator',
      PATH: '/usr/bin',
    }

    const env = resolvedEnv(resolveSecretFiles(input, files.read))

    expect(env).toEqual({ ...input, DB_KEY: 'k1', WEB_PASS: 'k2' })
  })

  it('returns plain values unchanged without reading anything', () => {
    const files = fakeFiles({})
    const input = Object.fromEntries(
      [...FIXED_NAMES, ...PATTERN_NAMES].map((name) => [name, `plain-${name}`]),
    )

    const env = resolvedEnv(resolveSecretFiles(input, files.read))

    expect(env).toEqual(input)
    expect(files.reads).toEqual([])
  })

  it.each([
    { content: 'value\n', expected: 'value' },
    { content: 'value\r\n', expected: 'value' },
    { content: 'value\n\n', expected: 'value\n' },
    { content: 'value', expected: 'value' },
    { content: '  value \t\n', expected: '  value \t' },
    { content: 'line one\nline two\n', expected: 'line one\nline two' },
    { content: 'value\r', expected: 'value\r' },
  ])('removes one trailing newline from $content', ({ content, expected }) => {
    const files = fakeFiles({ '/s/db': content })

    const env = resolvedEnv(resolveSecretFiles({ DB_KEY_FILE: '/s/db' }, files.read))

    expect(env['DB_KEY']).toBe(expected)
  })

  it.each(['', '\n', '\r\n'])('fails closed on a secret file containing only %j', (content) => {
    const files = fakeFiles({ '/s/db': content })

    const result = resolveSecretFiles({ DB_KEY_FILE: '/s/db' }, files.read)

    expect(result).toEqual({
      ok: false,
      error: { kind: 'empty', name: 'DB_KEY', path: '/s/db' },
    })
  })

  it('returns no partial env when a later file is empty', () => {
    const files = fakeFiles({ '/s/db': 'resolved-first', '/s/web': '\n' })

    const result = resolveSecretFiles(
      { DB_KEY_FILE: '/s/db', WEB_PASS_FILE: '/s/web' },
      files.read,
    )

    expect(result).toEqual({
      ok: false,
      error: { kind: 'empty', name: 'WEB_PASS', path: '/s/web' },
    })
    expect(JSON.stringify(result)).not.toContain('resolved-first')
  })

  it('never mutates the input env', () => {
    const input = { DB_KEY_FILE: '/s/db' }
    const files = fakeFiles({ '/s/db': 'k1' })

    const env = resolvedEnv(resolveSecretFiles(input, files.read))

    expect(input).toEqual({ DB_KEY_FILE: '/s/db' })
    expect(env).not.toBe(input)
  })

  it('reports a conflict without reading the file when both are set', () => {
    const files = fakeFiles({ '/s/db': 'from-file' })

    const error = failure(
      resolveSecretFiles({ DB_KEY: 'plain', DB_KEY_FILE: '/s/db' }, files.read),
    )

    expect(error).toEqual({ kind: 'conflict', name: 'DB_KEY' })
    expect(files.reads).toEqual([])
  })

  it('reports a conflict for a pattern name', () => {
    const error = failure(
      resolveSecretFiles(
        { MCP_TOKEN_LAPTOP: 'plain', MCP_TOKEN_LAPTOP_FILE: '/s/mcp' },
        fakeFiles({}).read,
      ),
    )

    expect(error).toEqual({ kind: 'conflict', name: 'MCP_TOKEN_LAPTOP' })
  })

  it('treats an empty plain value as not set', () => {
    const files = fakeFiles({ '/s/db': 'from-file' })

    const env = resolvedEnv(resolveSecretFiles({ DB_KEY: '', DB_KEY_FILE: '/s/db' }, files.read))

    expect(env['DB_KEY']).toBe('from-file')
  })

  it('treats an empty file setting as not set', () => {
    const files = fakeFiles({})

    const env = resolvedEnv(resolveSecretFiles({ DB_KEY: 'plain', DB_KEY_FILE: '' }, files.read))

    expect(env['DB_KEY']).toBe('plain')
    expect(files.reads).toEqual([])
  })

  it('reports an unreadable file with the setting name and path only', () => {
    const read = (): string => {
      throw new Error('boom with leaked-content')
    }

    const error = failure(resolveSecretFiles({ DB_KEY_FILE: '/s/missing' }, read))

    expect(error).toEqual({ kind: 'unreadable', name: 'DB_KEY', path: '/s/missing' })
  })

  it('returns no partial env when a later file cannot be read', () => {
    const files = fakeFiles({ '/s/db': 'resolved-first' })

    const result = resolveSecretFiles(
      { DB_KEY_FILE: '/s/db', WEB_PASS_FILE: '/s/missing' },
      files.read,
    )

    expect(result).toEqual({
      ok: false,
      error: { kind: 'unreadable', name: 'WEB_PASS', path: '/s/missing' },
    })
    expect(JSON.stringify(result)).not.toContain('resolved-first')
  })

  it.each([
    'MEDIA_DIR_FILE',
    'KHIPU_DB_PATH_FILE',
    'SLACK_TOKEN_FILE',
    'INGRESS_TOKEN_FILE_FILE',
    'SSL_CERT_FILE',
    '_FILE',
  ])('leaves the non-allowlisted setting %s alone', (setting) => {
    const files = fakeFiles({})
    const input = { [setting]: '/s/other' }

    const env = resolvedEnv(resolveSecretFiles(input, files.read))

    expect(env).toEqual(input)
    expect(files.reads).toEqual([])
  })

  it('reads INGRESS_TOKEN_FILE as the companion of INGRESS_TOKEN, not as a module token', () => {
    const files = fakeFiles({ '/s/ingress': 'token' })

    const env = resolvedEnv(
      resolveSecretFiles({ INGRESS_TOKEN_FILE: '/s/ingress' }, files.read),
    )

    expect(env).toEqual({ INGRESS_TOKEN_FILE: '/s/ingress', INGRESS_TOKEN: 'token' })
  })
})

describe('resolveSecretFiles with the default reader', () => {
  let tmp: string

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khipu-secret-files-'))
  })

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('reads a real file', () => {
    const file = path.join(tmp, 'db_key')
    fs.writeFileSync(file, 'from-disk\n')

    const env = resolvedEnv(resolveSecretFiles({ DB_KEY_FILE: file }))

    expect(env['DB_KEY']).toBe('from-disk')
  })

  it('reports a real zero-byte file as empty', () => {
    const file = path.join(tmp, 'db_key')
    fs.writeFileSync(file, '')

    const error = failure(resolveSecretFiles({ DB_KEY_FILE: file }))

    expect(error).toEqual({ kind: 'empty', name: 'DB_KEY', path: file })
  })

  it.each(['absent', '.'])('reports %j as unreadable', (name) => {
    const file = path.join(tmp, name)

    const error = failure(resolveSecretFiles({ DB_KEY_FILE: file }))

    expect(error).toEqual({ kind: 'unreadable', name: 'DB_KEY', path: file })
  })
})

describe('formatSecretFileError', () => {
  it('names both conflicting settings', () => {
    expect(formatSecretFileError({ kind: 'conflict', name: 'DB_KEY' })).toBe(
      'DB_KEY and DB_KEY_FILE are both set; set only one of them',
    )
  })

  it('names the setting and path of an unreadable file', () => {
    expect(
      formatSecretFileError({ kind: 'unreadable', name: 'DB_KEY', path: '/s/missing' }),
    ).toBe('DB_KEY_FILE: cannot read the file "/s/missing"')
  })

  it('names the setting and path of an empty file', () => {
    expect(formatSecretFileError({ kind: 'empty', name: 'DB_KEY', path: '/s/db' })).toBe(
      'DB_KEY_FILE: the file "/s/db" is empty',
    )
  })

  it('prints no secret value for either failure', () => {
    const plain = 'plain-secret-value'
    const content = 'file-secret-value'
    const read = (): string => {
      throw new Error(content)
    }

    const messages = [
      resolveSecretFiles({ DB_KEY: plain, DB_KEY_FILE: '/s/db' }, () => content),
      resolveSecretFiles({ WEB_PASS: plain, DB_KEY_FILE: '/s/db' }, read),
    ].map((result) => formatSecretFileError(failure(result)))

    for (const message of messages) {
      expect(message).not.toContain(plain)
      expect(message).not.toContain(content)
    }
  })
})
