import { describe, it, expect } from 'vitest'
import { classifyTier, planCycle, type ConversationView } from '../src/platforms/slack/scheduler'
import { resolveSlackSettings, type SlackSettings } from '../src/platforms/slack/settings'
import type { ChannelState } from '../src/platforms/slack/state-store'

const NOW = 1_700_000_000_000
const sec = (ms: number): string => `${Math.floor(ms / 1000)}.000000`

function settings(fields: Record<string, string> = {}): SlackSettings {
  return resolveSlackSettings(fields, {}).settings
}

function view(id: string, name: string | null, state: Partial<ChannelState> = {}, kind: ConversationView['kind'] = 'channel'): ConversationView {
  return {
    id, name, kind,
    state: {
      account: 'a', channelId: id, chatId: 1, cursorTs: sec(NOW - 86_400_000 * 30), lastActivityTs: null, lastPolledAt: null,
      backfillBeforeTs: null, backfillDone: true, member: true, pendingLowTs: null, pendingHighTs: null, ...state,
    },
  }
}

describe('classifyTier', () => {
  const s = settings({ SLACK_WATCH_CHANNELS: '#08-Expedition,C0WATCHED1', SLACK_EXCLUDE_CHANNELS: 'random,C0WATCHED1' })
  it('watches by name (any case, with #) and excludes over watch', () => {
    expect(classifyTier(view('C1', '08-expedition'), s, NOW)).toBe('watched')
    expect(classifyTier(view('C0WATCHED1', 'x'), s, NOW)).toBe('excluded')
    expect(classifyTier(view('C2', 'random'), s, NOW)).toBe('excluded')
  })
  it('uses the activity window for active and idle', () => {
    expect(classifyTier(view('C3', 'busy', { lastActivityTs: sec(NOW - 3_600_000) }), s, NOW)).toBe('active')
    expect(classifyTier(view('C4', 'quiet', { lastActivityTs: sec(NOW - 30 * 86_400_000) }), s, NOW)).toBe('idle')
    expect(classifyTier(view('C5', 'never'), s, NOW)).toBe('idle')
  })
  it('watches recent DMs when watch-DMs is on', () => {
    const on = settings({ SLACK_WATCH_DMS: 'true' })
    expect(classifyTier(view('D1', null, { lastActivityTs: sec(NOW - 60_000) }, 'im'), on, NOW)).toBe('watched')
    expect(classifyTier(view('G1', null, { lastActivityTs: sec(NOW - 60_000) }, 'mpim'), on, NOW)).toBe('watched')
    expect(classifyTier(view('D2', null, { lastActivityTs: sec(NOW - 30 * 86_400_000) }, 'im'), on, NOW)).toBe('idle')
    expect(classifyTier(view('D1', null, { lastActivityTs: sec(NOW - 60_000) }, 'im'), settings(), NOW)).toBe('active')
  })
})

describe('planCycle', () => {
  const s = settings({ SLACK_WATCH_CHANNELS: 'watched,C0PUBLIC1' })
  it('plans due conversations, watched first then most overdue', () => {
    const views = [
      view('C1', 'idle-overdue', { lastPolledAt: NOW - 3 * 3_600_000 }),
      view('C2', 'watched', { lastPolledAt: NOW - 61_000 }),
      view('C3', 'active-due', { lastPolledAt: NOW - 600_000, lastActivityTs: sec(NOW - 60_000) }),
      view('C4', 'active-not-due', { lastPolledAt: NOW - 60_000, lastActivityTs: sec(NOW - 60_000) }),
      view('C5', 'idle-not-due', { lastPolledAt: NOW - 60_000 }),
    ]
    const plan = planCycle(views, s, NOW, 'daemon')
    expect(plan.poll.map((p) => p.channelId)).toEqual(['C2', 'C1', 'C3'])
    expect(plan.poll[0].tier).toBe('watched')
  })

  it('lists uninitialized and pending history import conversations separately', () => {
    const plan = planCycle([
      view('C1', 'new', { cursorTs: null }),
      view('C2', 'watched', { cursorTs: null }),
      view('C3', 'importing', { backfillDone: false, lastPolledAt: NOW }),
    ], s, NOW, 'daemon')
    expect(plan.initialize.map((p) => p.channelId)).toEqual(['C2', 'C1'])
    expect(plan.backfill).toEqual(['C3'])
    expect(plan.poll).toEqual([])
  })

  it('makes every non-excluded conversation due in one-shot mode', () => {
    const views = [view('C1', 'a', { lastPolledAt: NOW }), view('C2', 'b', { lastPolledAt: NOW })]
    expect(planCycle(views, settings({ SLACK_EXCLUDE_CHANNELS: 'b' }), NOW, 'one-shot').poll.map((p) => p.channelId)).toEqual(['C1'])
  })

  it('plans non-members only when watched by ID', () => {
    const plan = planCycle([
      view('C0PUBLIC1', 'public', { member: false }),
      view('C9', 'left', { member: false }),
    ], s, NOW, 'daemon')
    expect(plan.poll.map((p) => p.channelId)).toEqual(['C0PUBLIC1'])
  })
})
