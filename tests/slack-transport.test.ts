import { describe, it, expect } from 'vitest'
import { createRateLimiter } from '../src/platforms/slack/rate-limiter'
import { createSlackTransport } from '../src/platforms/slack/transport'
import { createSlackClient } from '../src/platforms/slack/client'
import { parseSlackCredentials, type SlackCredentials } from '../src/platforms/slack/auth'
import { FakeClock, FakeSlack, channel, json, msg, workspace } from './helpers/fake-slack'

const XOXC = 'xoxc-1111-2222-3333-sessionfake'
const XOXP = 'xoxp-9999-8888-7777-appfake'
const COOKIE = 'xoxd-cookie%2Ffake%3D%3D'

function creds(fields: Record<string, string>): SlackCredentials {
  const r = parseSlackCredentials(fields)
  if (!r.ok) throw new Error(r.message)
  return r.credentials
}
const session = (): SlackCredentials => creds({ SLACK_USER_TOKEN: XOXC, SLACK_COOKIE: COOKIE })
const app = (): SlackCredentials => creds({ SLACK_USER_TOKEN: XOXP })

function setup(credentials: SlackCredentials, slack = new FakeSlack(), clock = new FakeClock()) {
  const limiter = createRateLimiter(clock)
  const transport = createSlackTransport(credentials, { fetch: slack.fetch, clock, limiter })
  return { slack, clock, limiter, transport, client: createSlackClient(transport) }
}

describe('RateLimiter', () => {
  it('spaces calls of one method at the configured rate', async () => {
    const clock = new FakeClock(0)
    const limiter = createRateLimiter(clock, { 'conversations.history': 60 })
    for (let i = 0; i < 3; i++) expect(await limiter.acquire('conversations.history', null)).toBe('ok')
    expect(clock.now()).toBe(2_000)
    expect(await limiter.acquire('users.info', null)).toBe('ok')
    expect(clock.now()).toBe(2_000)
  })

  it('refuses without waiting when the slot is past the deadline', async () => {
    const clock = new FakeClock(0)
    const limiter = createRateLimiter(clock, { 'auth.test': 1 })
    expect(await limiter.acquire('auth.test', 1_000)).toBe('ok')
    expect(await limiter.acquire('auth.test', 1_000)).toBe('deadline')
    expect(clock.now()).toBe(0)
  })

  it('blocks a penalized method until the penalty ends', async () => {
    const clock = new FakeClock(0)
    const limiter = createRateLimiter(clock)
    limiter.penalize('conversations.history', 30_000)
    expect(await limiter.acquire('conversations.history', 10_000)).toBe('deadline')
    expect(await limiter.acquire('conversations.history', null)).toBe('ok')
    expect(clock.now()).toBe(30_000)
  })
})

describe('SlackTransport request shapes', () => {
  it('session backend posts a form with the token and the d cookie, never a token in the URL', async () => {
    const slack = new FakeSlack(workspace({ token: XOXC, cookie: COOKIE, teamId: 'T1' }))
    const { client } = setup(session(), slack)
    const r = await client.authTest(null)
    expect(r).toMatchObject({ ok: true, value: { teamId: 'T1', userId: 'USELF' } })
    const call = slack.calls[0]
    expect(call.url).toBe('https://slack.com/api/auth.test')
    expect(call.url).not.toContain('xox')
    expect(call.params['token']).toBe(XOXC)
    expect(call.headers['cookie']).toBe(`d=${COOKIE}`)
    expect(call.headers['authorization']).toBeUndefined()
    expect(call.headers['content-type']).toContain('application/x-www-form-urlencoded')
  })

  it('app backend uses a Bearer header and no cookie', async () => {
    const slack = new FakeSlack(workspace({ token: XOXP, teamId: 'T2' }))
    const { client } = setup(app(), slack)
    expect(await client.authTest(null)).toMatchObject({ ok: true, value: { teamId: 'T2' } })
    const call = slack.calls[0]
    expect(call.headers['authorization']).toBe(`Bearer ${XOXP}`)
    expect(call.headers['cookie']).toBeUndefined()
    expect(call.params['token']).toBeUndefined()
  })
})

describe('SlackTransport failures', () => {
  it('waits out a Retry-After inside the budget and retries', async () => {
    const slack = new FakeSlack(workspace({ token: XOXP, teamId: 'T2' }))
    let n = 0
    slack.overrides.push(() => (n++ === 0 ? json({ ok: false }, 429, { 'Retry-After': '5' }) : null))
    const { client, clock } = setup(app(), slack)
    const start = clock.now()
    expect((await client.authTest(start + 60_000)).ok).toBe(true)
    expect(clock.now() - start).toBeGreaterThanOrEqual(5_000)
  })

  it('returns rate_limited when the Retry-After passes the budget', async () => {
    const slack = new FakeSlack(workspace({ token: XOXP, teamId: 'T2' }))
    slack.overrides.push(() => json({ ok: false }, 429, { 'Retry-After': '120' }))
    const { client, clock } = setup(app(), slack)
    const r = await client.authTest(clock.now() + 10_000)
    expect(r).toEqual({ ok: false, failure: { kind: 'rate_limited', retryAfterMs: 120_000 } })
    expect(slack.calls).toHaveLength(1)
  })

  it('treats a ratelimited body like a 429', async () => {
    const slack = new FakeSlack(workspace({ token: XOXP, teamId: 'T2' }))
    slack.overrides.push(() => json({ ok: false, error: 'ratelimited' }, 200, { 'Retry-After': '90' }))
    const { client, clock } = setup(app(), slack)
    expect(await client.authTest(clock.now() + 1_000)).toMatchObject({ ok: false, failure: { kind: 'rate_limited' } })
  })

  it('retries server errors three times then reports a transient failure', async () => {
    const slack = new FakeSlack(workspace({ token: XOXP, teamId: 'T2' }))
    slack.overrides.push(() => new Response('oops', { status: 503 }))
    const { client } = setup(app(), slack)
    const r = await client.authTest(null)
    expect(r).toMatchObject({ ok: false, failure: { kind: 'transient' } })
    expect(slack.calls).toHaveLength(3)
  })

  it('never puts a secret in a failure detail', async () => {
    const slack = new FakeSlack()
    slack.overrides.push(() => { throw new Error(`connect failed for ${XOXC} with d=${COOKIE}`) })
    const { client } = setup(session(), slack)
    const r = await client.authTest(null)
    expect(r.ok).toBe(false)
    const text = JSON.stringify(r)
    expect(text).not.toContain(XOXC)
    expect(text).not.toContain(COOKIE)
    expect(text).not.toContain(decodeURIComponent(COOKIE))
  })

  it('classifies Slack error codes', async () => {
    const slack = new FakeSlack()
    const { client } = setup(app(), slack)
    expect(await client.authTest(null)).toEqual({ ok: false, failure: { kind: 'auth', code: 'invalid_auth' } })
    slack.overrides.push((c) => (c.method === 'conversations.info' ? json({ ok: false, error: 'team_access_not_granted' }) : null))
    slack.workspaces.push(workspace({ token: XOXP, teamId: 'T2' }))
    expect(await client.conversationInfo('C1', null)).toEqual({ ok: false, failure: { kind: 'restricted', code: 'team_access_not_granted' } })
  })
})

describe('SlackClient', () => {
  function seeded() {
    const w = workspace({ token: XOXP, teamId: 'T2' })
    w.conversations.push(channel('C1', 'general'), channel('C2', 'old', { is_archived: true }), channel('C3', 'public', { is_member: false }))
    for (let i = 1; i <= 5; i++) w.history.set('C1', [...(w.history.get('C1') ?? []), msg(`1700000000.00000${i}`)])
    w.users.set('U1', 'Alice')
    const slack = new FakeSlack(w)
    slack.pageSize = 2
    return setup(app(), slack)
  }

  it('lists member conversations across pages without archived ones', async () => {
    const { client, slack } = seeded()
    slack.ws('T2').conversations.push(channel('C4', 'four'), channel('C5', 'five'))
    const r = await client.listMemberConversations(null)
    expect(r.ok && r.value.map((c) => c.id)).toEqual(['C1', 'C4', 'C5'])
    expect(slack.callsOf('users.conversations')[0].params['types']).toBe('public_channel,private_channel,mpim,im')
  })

  it('pages history into an ascending deduplicated complete batch', async () => {
    const { client } = seeded()
    const r = await client.fetchHistory('C1', { oldest: '1700000000.000001' }, null)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.value.messages.map((m) => m.ts)).toEqual(['1700000000.000002', '1700000000.000003', '1700000000.000004', '1700000000.000005'])
    expect(r.value).toMatchObject({ complete: true, oldestTs: '1700000000.000002', newestTs: '1700000000.000005' })
  })

  it('returns a partial batch when the page cap or the deadline stops paging', async () => {
    const { client, clock } = seeded()
    const capped = await client.fetchHistory('C1', { maxPages: 1 }, null)
    expect(capped.ok && capped.value).toMatchObject({ complete: false, newestTs: '1700000000.000005', oldestTs: '1700000000.000004' })
    const limited = await client.fetchHistory('C1', {}, clock.now() + 1_500)
    expect(limited.ok && limited.value.complete).toBe(false)
    expect(limited.ok && limited.value.messages.length).toBeGreaterThan(0)
  })

  it('resolves user names once and falls back to the user ID', async () => {
    const { client, slack } = seeded()
    expect(await client.getUserName('U1', null)).toBe('Alice')
    expect(await client.getUserName('U1', null)).toBe('Alice')
    expect(await client.getUserName('UNKNOWN', null)).toBe('UNKNOWN')
    expect(await client.getUserName('UNKNOWN', null)).toBe('UNKNOWN')
    expect(slack.callsOf('users.info')).toHaveLength(2)
  })

  it('fetches replies after a given reply without the parent', async () => {
    const { client, slack } = seeded()
    slack.post('T2', 'C1', msg('1700000001.000001', 'r1'), '1700000000.000001')
    slack.post('T2', 'C1', msg('1700000001.000002', 'r2'), '1700000000.000001')
    const all = await client.fetchReplies('C1', '1700000000.000001', null, null)
    expect(all.ok && all.value.messages.map((m) => m.text)).toEqual(['r1', 'r2'])
    const after = await client.fetchReplies('C1', '1700000000.000001', '1700000001.000001', null)
    expect(after.ok && after.value.messages.map((m) => m.text)).toEqual(['r2'])
  })
})
