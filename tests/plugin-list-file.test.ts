import { describe, it, expect, afterEach } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { readPluginList } from '../src/plugins/plugin-list-file'
import { createPluginRunDir, fixturePath, type PluginRunDir } from './helpers/plugin-run-dir'

describe('readPluginList', () => {
  let run: PluginRunDir
  afterEach(() => run.cleanup())

  const read = () => readPluginList({ env: run.env, cwd: run.dir })

  it('reports an absent file as absent, with no errors', () => {
    run = createPluginRunDir()
    expect(read()).toEqual({ kind: 'absent', path: run.pluginListPath })
  })

  it('lives beside the archive by default', () => {
    run = createPluginRunDir({ plugins: [] })
    expect(read()).toEqual({ kind: 'read', path: run.pluginListPath, entries: [], errors: [] })
  })

  it('honours KHIPU_PLUGINS_CONFIG', () => {
    run = createPluginRunDir()
    const other = path.join(run.dir, 'elsewhere', 'list.json')
    fs.mkdirSync(path.dirname(other))
    fs.writeFileSync(other, JSON.stringify({ plugins: ['./p'] }))
    const result = readPluginList({ env: { ...run.env, KHIPU_PLUGINS_CONFIG: other }, cwd: run.dir })
    expect(result).toMatchObject({ kind: 'read', path: other, entries: [{ index: 0, folder: path.join(run.dir, 'elsewhere', 'p') }] })
  })

  it('resolves absolute folders as given and relative folders against the file directory', () => {
    run = createPluginRunDir({ plugins: ['echo', { entry: './local-plugin' }, { entry: '../up/one' }] })
    const result = read()
    expect(result.kind).toBe('read')
    if (result.kind !== 'read') return
    expect(result.entries).toEqual([
      { index: 0, folder: fixturePath('echo') },
      { index: 1, folder: path.join(run.dir, 'local-plugin') },
      { index: 2, folder: path.resolve(run.dir, '..', 'up', 'one') },
    ])
    expect(result.errors).toEqual([])
  })

  it('reports each non-string or empty entry once, naming the file, and keeps the others', () => {
    run = createPluginRunDir({ plugins: [{ entry: 42 }, 'echo', { entry: '' }, { entry: { path: 'x' } }, { entry: 'a\u0000b' }] })
    const result = read()
    if (result.kind !== 'read') throw new Error('expected read')
    expect(result.entries).toEqual([{ index: 1, folder: fixturePath('echo') }])
    expect(result.errors.map((e) => e.index)).toEqual([0, 2, 3, 4])
    for (const error of result.errors) {
      expect(error.reason).toContain(run.pluginListPath)
      expect(error.reason).toContain('not a folder path')
    }
  })

  it('reports malformed JSON as one file error without throwing', () => {
    run = createPluginRunDir({ rawPluginList: '{ "plugins": [' })
    const result = read()
    expect(result).toMatchObject({ kind: 'read', entries: [], errors: [{ index: null }] })
    if (result.kind === 'read') expect(result.errors[0].reason).toMatch(/khipu\.plugins\.json: is not valid JSON/)
  })

  it.each([
    ['an array', '["./a"]'],
    ['no plugins key', '{ "plugin": ["./a"] }'],
    ['plugins not an array', '{ "plugins": "./a" }'],
    ['null', 'null'],
  ])('reports %s as a format error', (_label, text) => {
    run = createPluginRunDir({ rawPluginList: text })
    const result = read()
    expect(result).toMatchObject({ kind: 'read', entries: [], errors: [{ index: null }] })
    if (result.kind === 'read') expect(result.errors[0].reason).toContain('must hold { "plugins"')
  })

  it('reports an unreadable file (a directory) as one error', () => {
    run = createPluginRunDir()
    fs.mkdirSync(run.pluginListPath)
    const result = read()
    expect(result).toMatchObject({ kind: 'read', entries: [], errors: [{ index: null }] })
    if (result.kind === 'read') expect(result.errors[0].reason).toMatch(/cannot read the file \(EISDIR\)/)
  })
})
