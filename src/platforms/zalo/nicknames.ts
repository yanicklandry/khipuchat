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
/** Far above any real list; ends the loop if Zalo ignores the page number. */
const MAX_PAGES = 50

/**
 * Every nickname, or null when the list could not be read completely. Null is not
 * "no nicknames": the caller must then keep the names it already has.
 */
export async function fetchNicknames(api: NicknameApi): Promise<Nicknames | null> {
  const nicknames = new Map<string, string>()
  try {
    for (let page = 1; page <= MAX_PAGES; page++) {
      const items = ((await api.getAliasList(PAGE_SIZE, page)) as { items?: unknown } | null)?.items
      if (!Array.isArray(items)) break
      for (const item of items as Array<{ userId?: unknown; alias?: unknown } | null>) {
        if (typeof item?.userId === 'string' && typeof item.alias === 'string') nicknames.set(item.userId, item.alias)
      }
      if (items.length < PAGE_SIZE) return nicknames
    }
  } catch {
    // Reported below, without the error text: it can hold contact ids.
  }
  console.error('[zalo] Could not read the nickname list; chats keep their current names.')
  return null
}
