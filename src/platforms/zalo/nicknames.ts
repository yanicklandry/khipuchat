/**
 * Nicknames the user gave to contacts in Zalo. Zalo shows them in place of the
 * contact's own name, and only on the user's side, so they come from their own list.
 */

/** Contact uid to nickname. */
export type Nicknames = ReadonlyMap<string, string>

export interface NicknameApi {
  getAliasList(count?: number, page?: number): Promise<unknown>
}

const PAGE_SIZE = 100

/** The entries of one page, or null when any of them is unreadable. */
function readPage(answer: unknown): Array<[string, string]> | null {
  const items = (answer as { items?: unknown } | null)?.items
  if (!Array.isArray(items)) return null
  const entries: Array<[string, string]> = []
  for (const item of items as Array<{ userId?: unknown; alias?: unknown } | null>) {
    if (typeof item?.userId !== 'string' || typeof item.alias !== 'string') return null
    entries.push([item.userId, item.alias])
  }
  return entries
}

/**
 * Every nickname, or null when the list could not be read completely. Null is not
 * "no nicknames": the caller must then keep the names it already has.
 */
export async function fetchNicknames(api: NicknameApi): Promise<Nicknames | null> {
  const nicknames = new Map<string, string>()
  try {
    for (let page = 1; ; page++) {
      const entries = readPage(await api.getAliasList(PAGE_SIZE, page))
      if (entries === null) break
      const known = nicknames.size
      for (const [uid, nickname] of entries) nicknames.set(uid, nickname)
      if (entries.length < PAGE_SIZE) return nicknames
      // A full page with nothing new: Zalo ignores the page number, so the rest is unreachable.
      if (nicknames.size === known) break
    }
  } catch {
    // Reported below, without the error text: it can hold contact ids.
  }
  console.error('[zalo] Could not read the nickname list; chats keep their current names.')
  return null
}
