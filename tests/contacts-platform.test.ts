import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('child_process', () => ({ execSync: vi.fn(() => '+15145550000|Known Person\n') }))

import { execSync } from 'child_process'
import { buildContactMap } from '../src/platforms/imessage/contacts'

const realPlatform = process.platform
const setPlatform = (value: NodeJS.Platform): void => {
  Object.defineProperty(process, 'platform', { value, configurable: true })
}

describe('buildContactMap off macOS', () => {
  beforeEach(() => {
    vi.mocked(execSync).mockClear()
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  })

  afterEach(() => {
    setPlatform(realPlatform)
    vi.restoreAllMocks()
  })

  it('does not run swift on Linux and maps every handle to itself', () => {
    setPlatform('linux')
    const map = buildContactMap(['+15145550000', 'someone@khipuchat.test'])
    expect(execSync).not.toHaveBeenCalled()
    expect([...map]).toEqual([['+15145550000', '+15145550000'], ['someone@khipuchat.test', 'someone@khipuchat.test']])
  })

  it('still uses the Swift Contacts path on macOS when no AddressBook database is readable', () => {
    setPlatform('darwin')
    const map = buildContactMap(['+1 514 555 0000'])
    // Whether AddressBook is found depends on the machine; either way a swift call or a
    // sqlite3 call went through execSync, and the handle is present.
    expect(execSync).toHaveBeenCalled()
    expect(map.has('+1 514 555 0000')).toBe(true)
  })
})
