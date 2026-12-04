// Lists every reason a sync agent install cannot work, before anything changes.
// Pure: the installer gathers the facts, so nothing here touches the machine.
import type { SyncAgentLimits, SyncAgentPaths } from './settings'

export type FileRole = 'daemon-script' | 'node' | 'tsx' | 'supervisor' | 'shell'

export interface PreflightFacts {
  readonly platform: NodeJS.Platform
  /** process.versions.node */
  readonly nodeVersion: string
  readonly exists: (absolutePath: string) => boolean
  /** Null when no log exists. */
  readonly logSizeBytes: number | null
  /** From fs.statfsSync; null when unknown. */
  readonly freeBytesInLogDir: number | null
}

export type PreflightProblem =
  | { readonly kind: 'unsupported-os'; readonly platform: NodeJS.Platform }
  | { readonly kind: 'wrong-node'; readonly found: string; readonly required: '24' }
  | { readonly kind: 'missing-file'; readonly role: FileRole; readonly path: string }
  | { readonly kind: 'insufficient-space'; readonly neededBytes: number; readonly freeBytes: number }

const REQUIRED_NODE_MAJOR = '24'

const ROLE_LABELS: Readonly<Record<FileRole, string>> = {
  node: 'Node binary',
  tsx: 'tsx package',
  supervisor: 'supervisor script',
  shell: 'shell',
  'daemon-script': 'daemon script',
}

/** An empty list means the installer may start changing state. */
export function checkPreflight(
  paths: SyncAgentPaths,
  facts: PreflightFacts,
  limits: Pick<SyncAgentLimits, 'logTotalLimitBytes'>,
): readonly PreflightProblem[] {
  // Nothing else is meaningful without launchd.
  if (facts.platform !== 'darwin') return [{ kind: 'unsupported-os', platform: facts.platform }]

  const problems: PreflightProblem[] = []
  if (facts.nodeVersion.split('.')[0] !== REQUIRED_NODE_MAJOR) {
    problems.push({ kind: 'wrong-node', found: facts.nodeVersion, required: REQUIRED_NODE_MAJOR })
  }

  const requiredFiles: ReadonlyArray<readonly [FileRole, string]> = [
    ['node', paths.nodePath],
    ['tsx', paths.tsxPackageDir],
    ['supervisor', paths.supervisorScript],
    ['shell', paths.shellPath],
    ['daemon-script', paths.daemonScript],
  ]
  for (const [role, path] of requiredFiles) {
    if (!facts.exists(path)) problems.push({ kind: 'missing-file', role, path })
  }

  // Only a log above the total limit is archived. The archive is compressed, so
  // asking for the full log size is deliberately cautious.
  const { logSizeBytes, freeBytesInLogDir } = facts
  if (
    logSizeBytes !== null &&
    logSizeBytes > limits.logTotalLimitBytes &&
    freeBytesInLogDir !== null &&
    freeBytesInLogDir < logSizeBytes
  ) {
    problems.push({ kind: 'insufficient-space', neededBytes: logSizeBytes, freeBytes: freeBytesInLogDir })
  }
  return problems
}

export function describeProblem(problem: PreflightProblem): string {
  switch (problem.kind) {
    case 'unsupported-os':
      return `Background sync setup is macOS only (found: ${problem.platform})`
    case 'wrong-node':
      return `Node ${problem.required} is required (found: ${problem.found})`
    case 'missing-file':
      return `Missing ${ROLE_LABELS[problem.role]}: ${problem.path}`
    case 'insufficient-space':
      return (
        `Not enough free space to archive the Sync log: ${problem.neededBytes} bytes needed, ` +
        `${problem.freeBytes} bytes free`
      )
  }
}
