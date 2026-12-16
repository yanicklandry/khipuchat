import { describe, it, expect, expectTypeOf } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  PLUGIN_API_VERSION,
  SUPPORTED_PLUGIN_API_VERSIONS,
  type HostRequirement,
  type PluginChat,
  type PluginInsertResult,
  type PluginMessage,
} from '../src/plugins/contract'
import type { ChatType, InsertOutcome, MessageType } from '../src/db'
import type { PlatformRequirement } from '../src/platforms/types'

// contract.ts repeats these value sets because it imports nothing. If one side changes,
// these assertions fail and the contract version has to be reviewed.
describe('plugin contract', () => {
  it('chat type values equal the archive ChatType', () => {
    expectTypeOf<PluginChat['type']>().toEqualTypeOf<ChatType>()
  })

  it('message type values equal the archive MessageType', () => {
    expectTypeOf<PluginMessage['type']>().toEqualTypeOf<MessageType>()
  })

  it('insert outcome values equal the archive InsertOutcome', () => {
    expectTypeOf<PluginInsertResult['outcome']>().toEqualTypeOf<InsertOutcome>()
  })

  it('host requirement values equal the platform requirement', () => {
    expectTypeOf<HostRequirement>().toEqualTypeOf<PlatformRequirement>()
  })

  it('supports its own version', () => {
    expect(SUPPORTED_PLUGIN_API_VERSIONS).toContain(PLUGIN_API_VERSION)
  })

  it('imports nothing', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'plugins', 'contract.ts'), 'utf8')
    expect(source).not.toMatch(/^\s*import\s/m)
    expect(source).not.toMatch(/\brequire\(/)
  })
})
