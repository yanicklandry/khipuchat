import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3-multiple-ciphers'
import { applySchemaRegistry, SCHEMA_MODULES, type SchemaModule } from '../src/schema-registry'
import { staticImports } from './helpers/imports'


describe('schema registry', () => {
  it('lists the event stream schema first', () => {
    expect(SCHEMA_MODULES[0].name).toBe('message-events')
  })

  it('applies modules in order, exactly once per call', () => {
    const calls: string[] = []
    const modules: SchemaModule[] = ['a', 'b', 'c'].map(name => ({ name, apply: () => { calls.push(name) } }))
    const db = new Database(':memory:')
    applySchemaRegistry(db, modules)
    expect(calls).toEqual(['a', 'b', 'c'])
    applySchemaRegistry(db, modules)
    expect(calls).toEqual(['a', 'b', 'c', 'a', 'b', 'c'])
  })

  it('fails with the module name and keeps the cause', () => {
    const cause = new Error('no such table: chats')
    const modules: SchemaModule[] = [
      { name: 'ok', apply: () => undefined },
      { name: 'triage-agent', apply: () => { throw cause } },
      { name: 'never', apply: () => { throw new Error('must not run') } },
    ]
    let caught: unknown
    try { applySchemaRegistry(new Database(':memory:'), modules) } catch (err) { caught = err }
    expect((caught as Error).message).toBe('schema module "triage-agent" failed: no such table: chats')
    expect((caught as Error).cause).toBe(cause)
  })

  it('applying the real registry twice changes nothing', () => {
    const db = new Database(':memory:')
    db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY)')
    applySchemaRegistry(db)
    const schema = (): unknown[] => db.prepare('SELECT type, name, sql FROM sqlite_master ORDER BY name').all()
    const before = schema()
    expect(() => applySchemaRegistry(db)).not.toThrow()
    expect(schema()).toEqual(before)
  })

  it('keeps the registry and the event schema DDL-only (schema modules and type imports only)', () => {
    for (const file of ['src/schema-registry.ts', 'src/event-schema.ts']) {
      for (const imp of staticImports(file)) {
        const allowed = imp.typeOnly || /(^|[/-])schema$/.test(imp.from)
        expect(allowed, `${file} imports ${imp.from}`).toBe(true)
      }
    }
    expect(staticImports('src/event-schema.ts').every(imp => imp.typeOnly)).toBe(true)
  })
})
