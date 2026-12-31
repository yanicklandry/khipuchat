// One display name per built-in platform, shared by the notifications and the web UI (Req 7.5).
import { describe, it, expect } from 'vitest'
import { PLATFORM_LABELS, platformLabel } from '../src/platform-labels'
import { platformLabel as notificationLabel } from '../src/notify/redact'
import { BUILTIN_PLATFORMS } from '../src/platforms/types'

const EXPECTED = {
  telegram: 'Telegram', imessage: 'iMessage', discord: 'Discord', slack: 'Slack', email: 'Email',
  whatsapp: 'WhatsApp', signal: 'Signal', facebook: 'Facebook', zalo: 'Zalo', linkedin: 'LinkedIn',
}
/** Free-text ids, some of which are property names of every object. */
const OTHER_IDS = ['wechat', 'my-plugin', 'constructor', 'toString', '__proto__', 'hasOwnProperty', '']

describe('platform display names', () => {
  it('names every built-in platform and nothing else', () => {
    expect(PLATFORM_LABELS).toEqual(EXPECTED)
    expect(Object.keys(PLATFORM_LABELS).sort()).toEqual([...BUILTIN_PLATFORMS].sort())
  })

  it('shows LinkedIn for linkedin', () => {
    expect(platformLabel('linkedin')).toBe('LinkedIn')
  })

  it.each(OTHER_IDS)('shows the id itself for the plugin platform "%s"', (id) => {
    expect(platformLabel(id)).toBe(id)
  })
})

describe('platform names in notifications', () => {
  it.each(Object.entries(EXPECTED))('shows the shared name of %s', (id, name) => {
    expect(notificationLabel(id)).toBe(name)
  })

  it.each(OTHER_IDS)('shows the id itself for the plugin platform "%s"', (id) => {
    expect(notificationLabel(id)).toBe(id)
  })

  it('keeps its own text for a missing platform', () => {
    expect(notificationLabel(null)).toBe('khipuchat')
  })
})
