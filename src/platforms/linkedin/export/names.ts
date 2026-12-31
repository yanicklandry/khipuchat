/**
 * Compared forms of the names and profile addresses in a LinkedIn export. Pure, no I/O.
 *
 * The result of profileKey is stored as the sender identity (`sender_id`).
 * Its steps and their order are permanent: after any change, a new import would
 * no longer match the senders already in the archive. NFC comes after lower case,
 * because some letters only have a composed form in lower case.
 */

/** What LinkedIn shows instead of the name of an account that no longer exists. */
export const CLOSED_ACCOUNT = 'LinkedIn Member'

/** Trimmed, inner white space collapsed, lower case, NFC. For comparison only, never stored. */
export function nameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase().normalize('NFC')
}

/** Compared form of a profile address, for example "linkedin.com/in/jane-doe"; null when blank. */
export function profileKey(address: string): string | null {
  const path = address
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/^www\./i, '')
    .replace(/[?#].*$/s, '')
  const key = percentDecode(path).toLowerCase().normalize('NFC').replace(/\/+$/, '')
  return key.trim() === '' ? null : key
}

/** The trimmed name, or null when it is blank or "LinkedIn Member" (compared as names are, by nameKey). */
export function usableName(name: string | null): string | null {
  const trimmed = name?.trim() ?? ''
  return trimmed === '' || nameKey(trimmed) === nameKey(CLOSED_ACCOUNT) ? null : trimmed
}

/** The decoded text, or the text as it is when any encoding in it is invalid. */
function percentDecode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}
