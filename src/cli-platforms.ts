// The extra platform names the query CLI accepts in --platform: loaded plugin
// platforms and every platform present in the archive (so the messages of a removed
// plugin stay filterable). Loads plugins only when called.
import { getDb } from './db'
import { listArchivePlatforms } from './db-readonly'
import { getPlatformRegistry } from './plugins/platform-registry'

export function knownCliPlatforms(): readonly string[] {
  return [...new Set([...getPlatformRegistry().pluginPlatforms(), ...listArchivePlatforms(getDb())])]
}
