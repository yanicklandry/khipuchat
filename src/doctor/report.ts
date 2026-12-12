// Turns findings into the printed report and the exit status.
import type { Finding, Status } from './types'

const STATUS_WIDTH = 5
const FIX_INDENT = ' '.repeat(2 + STATUS_WIDTH + 1)

export interface Report {
  readonly lines: readonly string[]
  /** 1 when any finding is an error; warnings alone exit 0. */
  readonly exitCode: 0 | 1
}

export function formatFinding(finding: Finding): string[] {
  const subject = finding.subject === undefined ? '' : ` ${finding.subject}`
  const lines = [`  ${finding.status.padEnd(STATUS_WIDTH)} ${finding.check}${subject}: ${finding.message}`]
  if (finding.fix !== undefined) lines.push(`${FIX_INDENT}fix: ${finding.fix}`)
  return lines
}

export function countStatus(findings: readonly Finding[], status: Status): number {
  return findings.filter((finding) => finding.status === status).length
}

export function formatReport(findings: readonly Finding[]): Report {
  const errors = countStatus(findings, 'error')
  const warnings = countStatus(findings, 'warn')
  const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`
  return {
    lines: [
      'khipu doctor',
      ...findings.flatMap(formatFinding),
      '',
      `${errors === 0 ? 'Healthy' : 'Not healthy'}: ${plural(errors, 'error')}, ${plural(warnings, 'warning')}`,
    ],
    exitCode: errors > 0 ? 1 : 0,
  }
}
