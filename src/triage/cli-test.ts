// `khipu triage test --rules` (Req 12.1 to 12.3, 12.11): validate, lint, and preview what
// the rules decide for listed or recent messages. No model call, nothing stored.
import { snapshotCatalog } from './action-catalog'
import { getMessage } from './archive-reads'
import { previewLine, previewRow, type PreviewRow } from './cli-format'
import { notFound, parseId, printJson, type CliCtx, type Handler } from './cli-shared'
import { previewRules } from './pipeline'
import { formatProblem } from './rules-parse'
import { createSlackWatchLookup, lintRules } from './rules-lint'
import { archivePluginPlatforms, unknownPlatformWarnings } from './rules-platforms'
import { loadRulesFile } from './rules-source'
import type { TriageRuleSet } from './types'

function recentMessageIds(ctx: CliCtx, n: number): number[] {
  return (ctx.db().prepare('SELECT id FROM messages ORDER BY timestamp DESC, id DESC LIMIT ?').all(n) as { id: number }[]).map((r) => r.id)
}

function previews(ctx: CliCtx, set: TriageRuleSet, ids: readonly number[]): PreviewRow[] | number {
  const rows: PreviewRow[] = []
  for (const id of ids) {
    const message = getMessage(ctx.db(), id)
    if (message === null) return notFound(ctx, 'message', id)
    const p = previewRules(id, { database: ctx.db(), rules: () => set, config: ctx.config, nowMs: ctx.nowMs }, { skipAgeCheck: true })
    rows.push(previewRow(p, message.is_sender === 1 ? 'me' : (message.sender_name ?? message.sender_id)))
  }
  return rows
}

function messageIds(ctx: CliCtx, values: Record<string, unknown>): number[] | number | null {
  const listed = (values['message'] as string[] | undefined) ?? []
  const recent = values['recent'] as string | undefined
  if (listed.length === 0 && recent === undefined) return null
  const ids: number[] = []
  for (const raw of listed) {
    const id = parseId(raw)
    if (id === null) return notFound(ctx, 'message', raw)
    ids.push(id)
  }
  if (recent !== undefined) {
    const n = parseId(recent)
    if (n === null || n > 1000) {
      ctx.err('khipu triage test: --recent needs a count from 1 to 1000')
      return 1
    }
    ids.push(...recentMessageIds(ctx, n))
  }
  return ids
}

export const runTest: Handler = (args, ctx) => {
  const json = args.values['json'] === true
  if (args.values['rules'] !== true) {
    ctx.err('khipu triage test: use --rules')
    return 1
  }
  const file = typeof args.values['file'] === 'string' ? args.values['file'] : ctx.config.rulesPath
  const load = loadRulesFile(file)
  if (!load.ok) {
    const problems = load.problems.map(formatProblem)
    if (json) printJson(ctx, { ok: false, path: file, missing: load.missing, problems, warnings: [], previews: [] })
    else {
      ctx.out(load.missing ? `no rules file at ${file}` : `invalid rules file ${file} (${problems.length} problems)`)
      for (const p of problems) ctx.out(`  ${p}`)
    }
    return 1
  }
  const set = load.ruleSet
  const snap = snapshotCatalog(ctx.catalog)
  const warnings = [
    ...snap.problems,
    ...lintRules(set, snap, ctx.options.slack ?? createSlackWatchLookup(ctx.env)),
    ...unknownPlatformWarnings(set, archivePluginPlatforms(ctx.db())),
  ]
  const ids = messageIds(ctx, args.values)
  if (typeof ids === 'number') return ids
  const rows = ids === null ? [] : previews(ctx, set, ids)
  if (typeof rows === 'number') return rows
  if (json) {
    printJson(ctx, { ok: true, path: file, version: set.fingerprint, rules: set.rules.length, problems: [], warnings, previews: rows })
    return 0
  }
  ctx.out(`ok version ${set.fingerprint}, ${set.rules.length} rules (${file})`)
  for (const w of warnings) ctx.out(`warning: ${w}`)
  for (const r of rows) ctx.out(previewLine(r))
  return 0
}
