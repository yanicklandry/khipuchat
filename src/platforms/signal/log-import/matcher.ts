/**
 * A small backtracking matcher over lines. The log does not mark where a text
 * that spans several lines ends, so a text field offers every possible end, the
 * nearest first, and the lines after it decide: an end counts only when the rest
 * of the entry matches from there, in the order signal-cli prints it.
 */

export interface Match<T> { next: number; draft: T }
/** Every way to match from line `at`; the draft carries what was read so far. */
export type Step<T> = (lines: readonly string[], at: number, draft: T) => Iterable<Match<T>>
type Read<T> = (draft: T, groups: readonly string[]) => T

export function line<T>(pattern: RegExp, read?: Read<T>): Step<T> {
  return function* (lines, at, draft) {
    const m = at < lines.length ? pattern.exec(lines[at]!) : null
    if (m) yield { next: at + 1, draft: read ? read(draft, m) : draft }
  }
}

/** Whether line `at` is certainly a field, so that no text can go on over it. */
export type IsField = (lines: readonly string[], at: number) => boolean

/** `<prefix>text`, where the text may go on over the next lines, up to a certain field. */
export function text<T>(prefix: string, isField: IsField, read?: (draft: T, value: string) => T): Step<T> {
  return function* (lines, at, draft) {
    if (!lines[at]?.startsWith(prefix)) return
    for (let end = at + 1; end <= lines.length; end++) {
      const value = (): string => [lines[at]!.slice(prefix.length), ...lines.slice(at + 1, end)].join('\n')
      yield { next: end, draft: read ? read(draft, value()) : draft }
      if (end < lines.length && isField(lines, end)) return
    }
  }
}

/**
 * One after the other. What follows depends on the position only, not on the
 * draft, so each position is tried once per step, with its first draft: without
 * this an entry that does not match takes exponential time.
 */
export function seq<T>(...steps: ReadonlyArray<Step<T>>): Step<T> {
  return function* (lines, start, startDraft) {
    const tried = steps.map(() => new Set<number>())
    function* run(i: number, at: number, draft: T): Iterable<Match<T>> {
      const step = steps[i]
      if (!step) { yield { next: at, draft }; return }
      for (const m of step(lines, at, draft)) {
        if (tried[i]!.has(m.next)) continue
        tried[i]!.add(m.next)
        yield* run(i + 1, m.next, m.draft)
      }
    }
    yield* run(0, start, startDraft)
  }
}

/** Skipped only when it does not start here: a line that could open it is never passed over. */
export function optional<T>(step: Step<T>): Step<T> {
  return function* (lines, at, draft) {
    let any = false
    for (const m of step(lines, at, draft)) { any = true; yield m }
    if (!any) yield { next: at, draft }
  }
}

/** One or more, as many as there are; each position is tried once, as in seq. */
export function many<T>(step: Step<T>): Step<T> {
  return function* (lines, start, startDraft) {
    const tried = new Set<number>()
    function* run(at: number, draft: T, first: boolean): Iterable<Match<T>> {
      let any = false
      for (const m of step(lines, at, draft)) {
        any = true
        if (tried.has(m.next)) continue
        tried.add(m.next)
        yield* run(m.next, m.draft, false)
      }
      if (!any && !first) yield { next: at, draft }
    }
    yield* run(start, startDraft, true)
  }
}

/** A heading and every line indented under it, whatever they say. */
export function block<T>(heading: RegExp, indent: string): Step<T> {
  return function* (lines, at, draft) {
    if (at >= lines.length || !heading.test(lines[at]!)) return
    let next = at + 1
    while (next < lines.length && lines[next]!.startsWith(indent)) next++
    yield { next, draft }
  }
}

/**
 * The first way to read all the lines, or null when there is none. Shorter texts
 * are tried first: every later line could belong to a text, so a line that reads
 * as a field in its place is taken as one.
 */
export function matchAll<T>(step: Step<T>, lines: readonly string[], start: T): T | null {
  for (const m of step(lines, 0, start)) if (m.next === lines.length) return m.draft
  return null
}
