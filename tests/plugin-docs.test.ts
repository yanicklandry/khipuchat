import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const root = path.resolve(__dirname, '..')
const read = (rel: string): string => readFileSync(path.join(root, rel), 'utf8')

describe('plugin docs', () => {
  const guide = read('docs/PLUGINS.md')

  it('covers the operator and author topics', () => {
    for (const topic of [
      'khipu.plugins.json',
      'khipu doctor',
      'Removing a plugin',
      'server deployment',
      'full access',
      'apiVersion',
      'requirement',
      'isConfigured',
      'default',
      'WATCH_INTERVAL_',
      'How failures are reported',
      'Node.js 24',
    ]) {
      expect(guide, topic).toContain(topic)
    }
  })

  it('names no private platform in the plugin feature files', () => {
    const files = [
      'docs/PLUGINS.md',
      'src/plugins/contract.ts',
      'src/plugins/loader.ts',
      'src/plugins/platform-registry.ts',
      'src/plugins/adapter-wrapper.ts',
      'src/plugins/sync-entry.ts',
      'src/plugins/daemon-adapters.ts',
      'src/plugins/plugin-list-file.ts',
    ]
    for (const file of [...files, 'tests/plugin-doctor.test.ts']) expect(read(file).toLowerCase(), file).not.toContain('wechat')
  })

  it('steering describes the plugins directory and the widened platform type', () => {
    expect(read('.kiro/steering/structure.md')).toContain('src/plugins/')
    expect(read('.kiro/steering/tech.md')).toContain('PluginPlatform')
  })
})
