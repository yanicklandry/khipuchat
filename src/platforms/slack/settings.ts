/**
 * Typed Slack settings per account. An account field (khipu.config.json) wins over
 * the environment, which wins over the default. Invalid numbers fall back to the
 * default with a warning naming the setting.
 */

export interface SlackSettings {
  /** normalized: IDs as-is, names lowercased without '#' */
  readonly watch: readonly string[]
  readonly exclude: readonly string[]
  readonly watchDms: boolean
  readonly watchedIntervalMs: number
  readonly activeIntervalMs: number
  readonly idleIntervalMs: number
  readonly activeWindowMs: number
  readonly threadWindowMs: number
  readonly maxThreadChecks: number
  /** least time between two scans of a conversation's recent parents for new replies */
  readonly threadScanMs: number
  /** history pages a scan reads per poll; a longer window continues on the next poll */
  readonly threadScanPages: number
  readonly conversationRefreshMs: number
  readonly authCheckMs: number
  readonly recheckMs: number
  readonly cycleBudgetMs: number
  /** null => unlimited */
  readonly backfillDays: number | null
  readonly backfillPagesPerCycle: number
  readonly degradedAfterCycles: number
  readonly teamId: string | null
}

export interface SettingsResult {
  readonly settings: SlackSettings
  readonly warnings: readonly string[]
}

const DAY_MS = 86_400_000

type NumberKey = Exclude<keyof SlackSettings, 'watch' | 'exclude' | 'watchDms' | 'backfillDays' | 'teamId'>

/** setting key => [variable name, default value in the variable's unit, multiplier to the setting's unit] */
const NUMBERS: ReadonlyArray<readonly [NumberKey, string, number, number]> = [
  ['watchedIntervalMs', 'SLACK_WATCHED_INTERVAL_MS', 60_000, 1],
  ['activeIntervalMs', 'SLACK_ACTIVE_INTERVAL_MS', 300_000, 1],
  ['idleIntervalMs', 'SLACK_IDLE_INTERVAL_MS', 3_600_000, 1],
  ['activeWindowMs', 'SLACK_ACTIVE_WINDOW_DAYS', 7, DAY_MS],
  ['threadWindowMs', 'SLACK_THREAD_WINDOW_DAYS', 7, DAY_MS],
  ['maxThreadChecks', 'SLACK_MAX_THREAD_CHECKS', 20, 1],
  ['threadScanMs', 'SLACK_THREAD_SCAN_MS', 120_000, 1],
  ['threadScanPages', 'SLACK_THREAD_SCAN_PAGES', 1, 1],
  ['conversationRefreshMs', 'SLACK_CONVERSATION_REFRESH_MS', 1_800_000, 1],
  ['authCheckMs', 'SLACK_AUTH_CHECK_MS', 1_800_000, 1],
  ['recheckMs', 'SLACK_REAUTH_RECHECK_MS', 3_600_000, 1],
  ['cycleBudgetMs', 'SLACK_CYCLE_BUDGET_MS', 45_000, 1],
  ['backfillPagesPerCycle', 'SLACK_BACKFILL_PAGES_PER_CYCLE', 5, 1],
  ['degradedAfterCycles', 'SLACK_DEGRADED_AFTER_CYCLES', 3, 1],
]

/** Normalizes a watch or exclude entry: conversation IDs kept, names lowercased without '#'. */
export function normalizeEntry(entry: string): string {
  const trimmed = entry.trim()
  if (/^[CDG][A-Z0-9]{6,}$/.test(trimmed)) return trimmed
  return trimmed.replace(/^#/, '').toLowerCase()
}

function parseList(raw: string | undefined): string[] {
  if (!raw) return []
  return raw.split(',').map(normalizeEntry).filter((s) => s.length > 0)
}

export function resolveSlackSettings(
  fields: Readonly<Record<string, string>>,
  env: NodeJS.ProcessEnv = process.env,
): SettingsResult {
  const warnings: string[] = []
  const read = (name: string): string | undefined => {
    const field = fields[name]
    if (field !== undefined && field.trim() !== '') return field.trim()
    const fromEnv = env[name]
    return fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv.trim() : undefined
  }

  const numbers = {} as Record<NumberKey, number>
  for (const [key, name, fallback, unit] of NUMBERS) {
    const raw = read(name)
    let value = fallback
    if (raw !== undefined) {
      const parsed = Number(raw)
      if (Number.isFinite(parsed) && parsed > 0) value = parsed
      else warnings.push(`[slack] ${name}=${raw} is invalid; using ${fallback}`)
    }
    numbers[key] = Math.round(value * unit)
  }

  let backfillDays: number | null = null
  const rawDays = read('SLACK_BACKFILL_DAYS')
  if (rawDays !== undefined) {
    const parsed = Number(rawDays)
    if (Number.isFinite(parsed) && parsed >= 0) backfillDays = parsed === 0 ? null : parsed
    else warnings.push(`[slack] SLACK_BACKFILL_DAYS=${rawDays} is invalid; using unlimited`)
  }

  return {
    settings: {
      ...numbers,
      watch: parseList(read('SLACK_WATCH_CHANNELS')),
      exclude: parseList(read('SLACK_EXCLUDE_CHANNELS')),
      watchDms: /^(1|true|yes)$/i.test(read('SLACK_WATCH_DMS') ?? ''),
      backfillDays,
      teamId: read('SLACK_TEAM_ID') ?? null,
    },
    warnings,
  }
}
