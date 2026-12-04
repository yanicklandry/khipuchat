/**
 * Pure parsing of the zca-js `getUserInfo` response. This is the only place that
 * knows the response shape, which is unverified against a live account.
 */
export interface ZaloUserProfile {
  uid: string
  displayName: string | null
  zaloName: string | null
}

/** Subset of zca-js UserInfoResponse that this adapter reads. */
export interface RawUserInfoResponse {
  changed_profiles?: Record<string, { userId?: unknown; displayName?: unknown; zaloName?: unknown }>
  unchanged_profiles?: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

/** Profiles for the requested uids only, at most one per uid; any input is accepted. */
export function parseUserInfo(raw: unknown, requested: readonly string[]): ZaloUserProfile[] {
  const changed = isRecord(raw) ? (raw as RawUserInfoResponse).changed_profiles : undefined
  if (!isRecord(changed)) return []

  const wanted = new Set(requested)
  // Keys and userId values may be a bare uid or carry a `_<suffix>`.
  const match = (id: unknown): string | undefined => {
    const bare = typeof id === 'string' ? id.replace(/_.*$/, '') : ''
    return wanted.has(bare) ? bare : undefined
  }

  const profiles = new Map<string, ZaloUserProfile>()
  for (const [key, entry] of Object.entries(changed)) {
    if (!isRecord(entry)) continue
    const uid = match(entry.userId) ?? match(key)
    if (uid === undefined || profiles.has(uid)) continue
    profiles.set(uid, { uid, displayName: text(entry.displayName), zaloName: text(entry.zaloName) })
  }
  return [...profiles.values()]
}
