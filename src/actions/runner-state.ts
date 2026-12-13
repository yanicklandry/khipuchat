// Whether an action runner is consuming suggestions and approvals in this process, per config
// path. The offer seam shows Do it only then, so a tap is never taken while nothing will process
// it (for example when the daemon started before khipu.actions.json existed). No imports.
const active = new Set<string>()

export function markRunnerActive(configPath: string): void { active.add(configPath) }
export function markRunnerInactive(configPath: string): void { active.delete(configPath) }
export function isRunnerActive(configPath: string): boolean { return active.has(configPath) }
