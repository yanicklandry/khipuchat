import { describe, expect, it } from 'vitest'
import { checkAgentNode, checkCredentials, checkLogSize, checkNodeVersion } from '../src/doctor/environment-checks'

describe('checkNodeVersion', () => {
  it('is ok on Node 24', () => {
    expect(checkNodeVersion('24.15.0')).toMatchObject({ status: 'ok', message: expect.stringContaining('24.15.0') })
  })

  it('is an error on another major version', () => {
    expect(checkNodeVersion('22.11.0')).toMatchObject({ status: 'error', fix: expect.stringContaining('npm ci') })
  })
})

describe('checkAgentNode', () => {
  const node = '/opt/homebrew/bin/node'
  it('reports the version the agent runs', () => {
    expect(checkAgentNode(node, 'v24.15.0\n')).toEqual([
      { status: 'ok', check: 'node', subject: 'sync agent', message: `Node 24.15.0 (${node})` },
    ])
  })

  it('is an error when the agent runs another Node', () => {
    const [finding] = checkAgentNode(node, 'v22.1.0')
    expect(finding).toMatchObject({ status: 'error', fix: 'run khipu setup-sync under Node 24' })
  })

  it('says nothing when the version is unknown', () => {
    expect(checkAgentNode(node, null)).toEqual([])
  })
})

describe('checkLogSize', () => {
  const base = { logPath: '/Users/example/Library/Logs/khipuchat-sync.log', totalLimitBytes: 20_000_000 }

  it('is ok within the bound, counting the rotated copy', () => {
    expect(checkLogSize({ ...base, logBytes: 9_000_000, rotatedBytes: 10_000_000 })).toMatchObject({
      status: 'ok',
      message: expect.stringMatching(/^19\.0 MB/),
    })
  })

  it('warns above the bound', () => {
    expect(checkLogSize({ ...base, logBytes: 25_000_000, rotatedBytes: null }).status).toBe('warn')
  })

  it('is an error for the 325 MB log of the old crash loop', () => {
    const finding = checkLogSize({ ...base, logBytes: 325_000_000, rotatedBytes: null })
    expect(finding).toMatchObject({ status: 'error', fix: expect.stringContaining('khipu setup-sync') })
    expect(finding.message).toContain('325.0 MB')
  })

  it('is an info line without a log', () => {
    expect(checkLogSize({ ...base, logBytes: null, rotatedBytes: null }).status).toBe('info')
  })
})

describe('checkCredentials', () => {
  const config = JSON.stringify({
    telegram: [{ name: 'default', apiId: '$TELEGRAM_API_ID', apiHash: '$TELEGRAM_API_HASH' }],
    slack: [{ name: 'default', token: '$SLACK_USER_TOKEN', cookie: '$SLACK_COOKIE' }],
    zalo: [{ name: 'default' }],
  })
  const env = { TELEGRAM_API_ID: '1', TELEGRAM_API_HASH: 'h', SLACK_USER_TOKEN: 'xoxc-secret' }

  it('names a missing variable, never a value', () => {
    const findings = checkCredentials({ configText: config, configReadError: null, env })
    expect(findings).toEqual([
      {
        status: 'error',
        check: 'credentials',
        subject: 'slack/default',
        message: 'field "cookie" needs SLACK_COOKIE, which is not set in the environment or .env',
        fix: 'add the variable to .env (khipu setup-env), or fix khipu.config.json',
      },
    ])
    expect(JSON.stringify(findings)).not.toContain('xoxc-secret')
  })

  it('is ok when every variable is set', () => {
    expect(checkCredentials({ configText: config, configReadError: null, env: { ...env, SLACK_COOKIE: 'c' } })).toEqual([
      { status: 'ok', check: 'credentials', message: '3 accounts in khipu.config.json, every variable set' },
    ])
  })

  it('does not print a literal secret written after "$"', () => {
    const literal = JSON.stringify({ slack: [{ name: 'work', token: '$xoxc-1234-literal-secret' }] })
    const [finding] = checkCredentials({ configText: literal, configReadError: null, env: {} })
    expect(finding.message).toBe('field "token" has a "$" value that does not name a set variable')
    expect(JSON.stringify(finding)).not.toContain('literal-secret')
  })

  it('reports invalid JSON and unreadable files', () => {
    expect(checkCredentials({ configText: '{', configReadError: null, env: {} })[0]).toMatchObject({
      status: 'error',
      message: 'khipu.config.json is not valid JSON',
    })
    expect(checkCredentials({ configText: null, configReadError: 'EACCES', env: {} })[0].message).toBe(
      'cannot read khipu.config.json (EACCES)',
    )
  })

  it('warns about an unknown platform key', () => {
    const findings = checkCredentials({ configText: JSON.stringify({ slak: [{ name: 'default' }] }), configReadError: null, env: {} })
    expect(findings[0]).toMatchObject({ status: 'warn', subject: 'slak', message: expect.stringContaining('not a known platform') })
  })

  it('warns when nothing is configured, usually a run from the wrong folder', () => {
    expect(checkCredentials({ configText: null, configReadError: null, env: {} })[0]).toMatchObject({
      status: 'warn',
      fix: expect.stringContaining('project folder'),
    })
    expect(checkCredentials({ configText: '{"slack":[]}', configReadError: null, env: {} })[0].status).toBe('warn')
  })

  it('warns about a partial legacy .env setup', () => {
    const findings = checkCredentials({ configText: null, configReadError: null, env: { TELEGRAM_API_ID: '1' } })
    expect(findings).toEqual([
      {
        status: 'warn',
        check: 'credentials',
        subject: 'telegram',
        message: 'set in .env without TELEGRAM_API_HASH, TELEGRAM_PHONE_NUMBER',
        fix: 'khipu setup-env',
      },
    ])
  })

  it('counts complete legacy platforms, also for an empty config file', () => {
    expect(checkCredentials({ configText: '{}', configReadError: null, env: { DISCORD_TOKEN: 't' } })).toEqual([
      { status: 'ok', check: 'credentials', message: 'legacy .env setup (no accounts in khipu.config.json): 1 platform configured in .env' },
    ])
  })
})
