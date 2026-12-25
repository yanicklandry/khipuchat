/**
 * Who is behind the identifiers in the log. signal-cli prints a phone number
 * when it knows one, while its JSON (and so the archive) uses the account id
 * (ACI). The running daemon knows both; these requests only read.
 */

import type { SignalCliClient } from '../cli-types'

export interface Directory {
  /** The identity the live path would use, or null when signal-cli does not know the number. */
  resolve(printed: string): string | null
  contactName(id: string): string | undefined
  groupName(groupId: string): string | undefined
}

const isNumber = (id: string): boolean => /^\+\d+$/.test(id)
const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)
const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null) : []

/** Takes every identifier as printed: for a dry run without the daemon, and for a log without phone numbers. */
export const AS_PRINTED: Directory = {
  resolve: (printed) => printed,
  contactName: () => undefined,
  groupName: () => undefined,
}

/**
 * Reads the accounts, contacts and groups (with their members), and every other
 * known person only when `numbers` still has some without an id.
 */
export async function loadDirectory(client: SignalCliClient, numbers: Iterable<string>): Promise<Directory> {
  const ids = new Map<string, string | null>()
  const contacts = new Map<string, string>()
  const groups = new Map<string, string>()
  const learn = (person: Record<string, unknown>): void => {
    const number = str(person['number'])
    const id = str(person['uuid']) ?? str(person['aci'])
    if (number && (id || !ids.has(number))) ids.set(number, id ?? null)
    // The same name rule as the live seeding (cli-seed.ts).
    const name = str(person['name']) ?? str(person['profileName']) ?? str(person['username'])
    const key = id ?? number
    if (key && name) contacts.set(key, name)
  }

  // A daemon started for one account has no listAccounts; its own number is then among the contacts or members.
  records(await client.request<unknown>('listAccounts', {}).catch(() => [])).forEach(learn)
  records(await client.request<unknown>('listContacts', {})).forEach(learn)
  for (const group of records(await client.request<unknown>('listGroups', {}))) {
    const id = str(group['id'])
    const name = str(group['name'])
    if (id && name) groups.set(id, name)
    for (const member of records(group['members'])) learn({ number: member['number'], uuid: member['uuid'] })
  }
  if ([...numbers].some((n) => !ids.get(n))) {
    records(await client.request<unknown>('listContacts', { allRecipients: true })).forEach(learn)
  }

  return {
    // A number signal-cli knows without an id is what its JSON gives too.
    resolve: (printed) => (!isNumber(printed) ? printed : ids.has(printed) ? ids.get(printed) ?? printed : null),
    contactName: (id) => contacts.get(id),
    groupName: (id) => groups.get(id),
  }
}
