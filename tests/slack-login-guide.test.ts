import { describe, it, expect } from 'vitest'
import { PassThrough } from 'node:stream'
import { RISK_NOTICE, CONSOLE_SNIPPET, browserSteps } from '../src/platforms/slack/login/guide'
import { createTerminalIO } from '../src/platforms/slack/login/prompt'

function collect(stream: PassThrough): () => string {
  const chunks: Buffer[] = []
  stream.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)))
  return () => Buffer.concat(chunks).toString('utf8')
}

function ttyInput(): PassThrough {
  return Object.assign(new PassThrough(), { isTTY: true, setRawMode: (_mode: boolean) => undefined })
}

function ttyOutput(): PassThrough {
  return Object.assign(new PassThrough(), { isTTY: true, columns: 200 })
}

describe('login guide text', () => {
  it('risk notice covers every item', () => {
    const text = RISK_NOTICE.toLowerCase()
    expect(text).toContain('unofficial')
    expect(text).toContain('terms of use')
    expect(text).toContain('sign out')
    expect(text).toContain('unusual access')
    expect(text).toContain('datacenter ip')
    expect(text).toContain('enterprise grid')
    expect(text).toContain('rotate')
  })

  it('browser steps include the console snippet and the cookie steps', () => {
    const steps = browserSteps()
    expect(CONSOLE_SNIPPET).toBe(
      'copy(JSON.stringify(Object.values(JSON.parse(localStorage.localConfig_v2).teams).map(t => ({ id: t.id, name: t.name, url: t.url, token: t.token }))))',
    )
    expect(steps).toContain(CONSOLE_SNIPPET)
    expect(steps).toContain('https://app.slack.com')
    expect(steps).toContain('Application (Chrome)')
    expect(steps).toContain('Storage (Firefox)')
    expect(steps).toContain('Cookies')
    expect(steps).toMatch(/cookie named d\b/)
    expect(steps).toContain('shared by all workspaces')
  })

  it('contains no em dash and no ascii arrow', () => {
    for (const text of [RISK_NOTICE, browserSteps()]) {
      expect(text).not.toContain('\u2014')
      expect(text).not.toContain('-' + '>')
    }
  })
})

describe('terminal IO', () => {
  it('echoes a visible answer but never a secret one (terminal mode)', async () => {
    const input = ttyInput()
    const output = ttyOutput()
    const err = new PassThrough()
    const read = collect(output)
    const io = createTerminalIO(input, output, err)

    const askPromise = io.ask('Account name? ')
    input.write('acme-visible\r')
    expect(await askPromise).toBe('acme-visible')

    const secretPromise = io.secret('Cookie: ')
    input.write('xoxd-fake-secret-value\r')
    expect(await secretPromise).toBe('xoxd-fake-secret-value')

    const shown = read()
    expect(shown).toContain('Account name? ')
    expect(shown).toContain('acme-visible')
    expect(shown).toContain('Cookie: ')
    expect(shown).not.toContain('xoxd-fake-secret-value')
    expect(shown.endsWith('\n')).toBe(true)
    input.end()
  })

  it('reads a long pasted secret line without echo (piped mode)', async () => {
    const input = new PassThrough()
    const output = new PassThrough()
    const err = new PassThrough()
    const read = collect(output)
    const readErr = collect(err)
    const io = createTerminalIO(input, output, err)
    const longJson = JSON.stringify(
      Array.from({ length: 200 }, (_, i) => ({ id: `T${i}`, name: `ws${i}`, url: `https://ws${i}.slack.com/`, token: `xoxc-1111-2222-fake-${i}` })),
    )
    expect(longJson.length).toBeGreaterThan(4096)

    input.write(`${longJson}\nvisible answer\n`)
    expect(await io.secret('Paste the workspace list: ')).toBe(longJson)
    expect(await io.ask('Continue? ')).toBe('visible answer')
    io.print('done')
    io.printErr('warning')

    const shown = read()
    expect(shown).not.toContain('xoxc-1111-2222-fake')
    expect(shown).toContain('Paste the workspace list: ')
    expect(shown).toContain('done\n')
    expect(readErr()).toBe('warning\n')
    input.end()
  })

  it('resolves pending questions with an empty answer on end of input', async () => {
    const input = new PassThrough()
    const io = createTerminalIO(input, new PassThrough(), new PassThrough())
    const pending = io.ask('Anything? ')
    input.end()
    expect(await pending).toBe('')
  })
})
