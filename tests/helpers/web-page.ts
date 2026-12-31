// Runs the web UI's own script without a browser, to test what it renders.
import vm from 'node:vm'

/** The few DOM features the page script uses. Markup stays as the string the page wrote. */
class FakeElement {
  innerHTML = ''
  textContent = ''
  title = ''
  value = ''
  className = ''
  dataset: Record<string, unknown> = {}
  children: FakeElement[] = []
  attributes: Record<string, string> = {}
  listeners: Record<string, () => unknown> = {}
  classList = { add() {}, remove() {}, toggle() {} }
  setAttribute(name: string, value: string) { this.attributes[name] = value }
  appendChild(child: FakeElement) { this.children.push(child) }
  addEventListener(type: string, listener: () => unknown) { this.listeners[type] = listener }
}

/** Runs the script of a page from buildHtmlPage over one chat and one search result per platform. */
export async function runPage(html: string, platforms: string[]) {
  const elements = new Map<string, FakeElement>()
  const byId = (id: string) => {
    if (!elements.has(id)) elements.set(id, new FakeElement())
    return elements.get(id)!
  }
  const rows = platforms.map((platform, i) => ({
    chat_id: i + 1, name: 'Chat', chat_name: 'Chat', type: 'private', platform, account: 'default',
    message_count: 1, sender_name: null, text: 'hello', timestamp: 1700000000,
  }))
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]
  vm.runInNewContext(script, {
    document: { getElementById: byId, createElement: () => new FakeElement(), querySelectorAll: () => [] },
    fetch: async () => ({ json: async () => rows }),
  })
  byId('q').value = 'hello'
  await byId('search-btn').listeners.click()
  const badge = (el: FakeElement) => el.innerHTML.match(/<span class="badge[^>]*>.*?<\/span>(?=<span>|<\/div>)/)![0]
  return {
    button: (platform: string) => byId('platform-filter').children.find(b => b.dataset.platform === platform)!,
    badges: (platform: string) =>
      ['chat-list', 'panel'].map(id => badge(byId(id).children[platforms.indexOf(platform)])),
  }
}

/** The text a reader sees: no tags, and no icon title. */
export const textOf = (html: string) => html.replace(/<title>.*?<\/title>/g, '').replace(/<[^>]*>/g, '')
