/**
 * Which profile of a LinkedIn export is the member's own. Pure, no I/O.
 *
 * A sent mark, once stored, is never removed, so any doubt gives no owner: the first rule that applies decides
 * alone, and a rule that does not lead to exactly one profile never hands over to the next.
 */
import { nameKey, profileKey } from './names'
import type { Owner, ProfileIndex, ProfileInfo } from './people'

export type OwnerResult =
  | { readonly kind: 'known'; readonly owner: Owner }
  | { readonly kind: 'unknown' }
  /** The given address is of no profile in the input, or is not an address at all. */
  | { readonly kind: 'me-not-found' }

type Entry = readonly [profile: string, info: ProfileInfo]

/**
 * Takes the index of the whole input, the usable name of Profile.csv or null, and the address given by the user in
 * any form, or null when none was given. A blank address counts as given.
 */
export function findOwner(profiles: ProfileIndex, memberName: string | null, me: string | null): OwnerResult {
  if (me !== null) {
    const profile = profileKey(me)
    const info = profile === null ? undefined : profiles.get(profile)
    return profile === null || info === undefined ? { kind: 'me-not-found' } : known([profile, info])
  }

  const ranked = mostActiveFirst([...profiles])
  if (memberName !== null) {
    const key = nameKey(memberName)
    const [first, second] = ranked.filter(([, info]) => info.names.has(key))
    // The member takes part in every conversation, so somebody more active means that this is a namesake.
    if (first === undefined || !received(first) || activity(first) < activity(ranked[0]!)) return { kind: 'unknown' }
    return second === undefined || activity(first) > activity(second) ? known(first) : { kind: 'unknown' }
  }

  // A single profile may be the contact, so without anybody to compare with there is no owner.
  const [first, second] = ranked
  if (first === undefined || second === undefined || !received(first)) return { kind: 'unknown' }
  const all = new Set(ranked.flatMap(([, { conversations }]) => [...conversations])).size
  const clear = activity(first) >= 2 * activity(second) && 2 * activity(first) > all
  return clear ? known(first) : { kind: 'unknown' }
}

/** Under the member name rule, `names` already holds the member name: that is how the profile was found. */
function known([profile, { names }]: Entry): OwnerResult {
  return { kind: 'known', owner: { profile, names } }
}

/**
 * Whether the counts can be trusted for this profile. In an export without recipient addresses, everybody is only
 * seen where they wrote, and a contact may look more active than the member.
 */
const received = ([, info]: Entry): boolean => info.received

const activity = ([, { conversations }]: Entry): number => conversations.size

const mostActiveFirst = (entries: Entry[]): Entry[] => entries.sort((a, b) => activity(b) - activity(a))
