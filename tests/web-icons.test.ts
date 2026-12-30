import { describe, it, expect } from 'vitest'
import { platformLabel } from '../src/platform-labels'
import { buildPlatformIconMap } from '../src/web/icons'
import { HTML_PAGE } from '../src/web/ui'
import { runPage, textOf } from './helpers/web-page'

describe('buildPlatformIconMap', () => {
  const map = buildPlatformIconMap()

  it('includes an icon for each known platform', () => {
    for (const platform of ['telegram', 'discord', 'whatsapp', 'imessage', 'email']) {
      expect(map[platform], `missing icon for ${platform}`).toBeTruthy()
    }
  })

  it('does not include platforms without a known icon (caller renders letter fallback)', () => {
    // slack and signal have no simple-icons entry wired in KNOWN
    expect(map['slack']).toBeUndefined()
    expect(map['signal']).toBeUndefined()
  })

  it('renders each icon as a 16px inline SVG using currentColor', () => {
    for (const svg of Object.values(map)) {
      expect(svg).toContain('<svg ')
      expect(svg).toContain('width="16"')
      expect(svg).toContain('height="16"')
      expect(svg).toContain('fill="currentColor"')
    }
  })

  it('strips the xmlns attribute (not needed for inline HTML5 SVG)', () => {
    for (const svg of Object.values(map)) {
      expect(svg).not.toContain('xmlns=')
    }
  })

  it('produces a JSON-serialisable map (safe to embed as PLATFORM_ICONS)', () => {
    expect(() => JSON.parse(JSON.stringify(map))).not.toThrow()
  })
})

describe('platform names in the page (chat list and search badges, filter buttons)', () => {
  const icons = buildPlatformIconMap()

  it.each([['linkedin', 'LinkedIn'], ['slack', 'Slack'], ['signal', 'Signal']])(
    'shows the letter and the name on the badges of %s, which has no icon', async (platform, name) => {
      const page = await runPage(HTML_PAGE, [platform])
      for (const badge of page.badges(platform)) {
        expect(textOf(badge)).toBe(`${name[0]} ${name}`)
        expect(badge).toContain(` title="${name}"`)
      }
    })

  it('keeps the letter alone on a filter button, with the name as tooltip and accessible name', async () => {
    const button = (await runPage(HTML_PAGE, ['linkedin'])).button('linkedin')
    expect(textOf(button.innerHTML)).toBe('L')
    expect(button.title).toBe('LinkedIn')
    expect(button.attributes['aria-label']).toBe('LinkedIn')
  })

  it('shows only the icon for a platform that has one, with its name as tooltip', async () => {
    const platforms = Object.keys(icons)
    const page = await runPage(HTML_PAGE, platforms)
    for (const platform of platforms) {
      const name = platformLabel(platform)
      const button = page.button(platform)
      expect(button.innerHTML).toBe(icons[platform])
      expect(button.title).toBe(name)
      expect(button.attributes['aria-label']).toBe(name)
      for (const badge of page.badges(platform)) {
        expect(badge).toContain(icons[platform])
        expect(badge).toContain(` title="${name}"`)
        expect(textOf(badge)).toBe('')
      }
    }
  })

  it('titles each icon with the display name, the tooltip a browser shows over the icon itself', () => {
    for (const [platform, svg] of Object.entries(icons)) {
      expect(svg.match(/<title>.*?<\/title>/g)).toEqual([`<title>${platformLabel(platform)}</title>`])
    }
  })

  it('escapes a plugin id in the text and in the tooltip', async () => {
    const id = '<img src=x>"&'
    const page = await runPage(HTML_PAGE, [id])
    for (const badge of page.badges(id)) {
      expect(badge).not.toContain('<img')
      expect(badge).toContain(' title="&lt;img src=x&gt;&quot;&amp;"')
      expect(textOf(badge)).toBe('&lt; &lt;img src=x&gt;&quot;&amp;')
    }
    expect(textOf(page.button(id).innerHTML)).toBe('&lt;')
    expect(page.button(id).title).toBe(id)
    expect(page.button(id).attributes['aria-label']).toBe(id)
  })

  it.each(['constructor', 'toString', '__proto__'])('treats the plugin id %s as an ordinary name', async (id) => {
    const page = await runPage(HTML_PAGE, [id])
    for (const badge of page.badges(id)) expect(textOf(badge)).toBe(`${id[0].toUpperCase()} ${id}`)
    expect(textOf(page.button(id).innerHTML)).toBe(id[0].toUpperCase())
    expect(page.button(id).title).toBe(id)
  })
})
