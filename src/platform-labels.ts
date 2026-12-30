import { isBuiltinPlatform, type BuiltinPlatform } from './platforms/types'

/** Display name of every built-in platform. The type makes a missing name a compile error. */
export const PLATFORM_LABELS: Readonly<Record<BuiltinPlatform, string>> = {
  telegram: 'Telegram',
  imessage: 'iMessage',
  discord: 'Discord',
  slack: 'Slack',
  email: 'Email',
  whatsapp: 'WhatsApp',
  signal: 'Signal',
  facebook: 'Facebook',
  zalo: 'Zalo',
  linkedin: 'LinkedIn',
}

/** Display name; the id itself for a plugin platform. */
export function platformLabel(platform: string): string {
  return isBuiltinPlatform(platform) ? PLATFORM_LABELS[platform] : platform
}
