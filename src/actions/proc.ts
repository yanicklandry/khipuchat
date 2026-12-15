// The process table the action runner needs to stop a command left behind by a crashed daemon
// (orphans.ts) and the parent-death watchdog the executor starts next to each command. Spawns
// only /bin/ps (macOS) and the node watchdog, both without a shell; never a user command.
import { spawn } from 'node:child_process'
import * as fs from 'node:fs'

/** A live process as the kernel sees it; `start` identifies it across pid reuse. */
export interface ProcIdentity {
  readonly pid: number
  readonly ppid: number
  readonly pgid: number
  /** 'linux:<boot id>:<pid namespace>:<start ticks>' or 'darwin:<start time, UTC, to the second>' */
  readonly start: string
}
export interface ProcessTable {
  /** the live (not zombie) process with this pid, or null when there is none or it cannot be read */
  identify(pid: number): Promise<ProcIdentity | null>
  /** whether a process of ours is in the group (EPERM counts as not ours) */
  groupExists(pgid: number): boolean
  /** signals the whole group; false when there was no group to signal */
  signalGroup(pgid: number, signal: NodeJS.Signals): boolean
}

const groupExists = (pgid: number): boolean => {
  if (!Number.isInteger(pgid) || pgid <= 1) return false
  try { process.kill(-pgid, 0); return true } catch { return false }
}
const signalGroup = (pgid: number, signal: NodeJS.Signals): boolean => {
  if (!Number.isInteger(pgid) || pgid <= 1) return false
  try { process.kill(-pgid, signal); return true } catch { return false }
}

const readText = (file: string): string | null => { try { return fs.readFileSync(file, 'utf8') } catch { return null } }
const readLink = (file: string): string | null => { try { return fs.readlinkSync(file) } catch { return null } }

/** Linux: /proc/<pid>/stat (fields after the command name, which may hold spaces and parens). */
export function parseProcStat(text: string, bootId: string, pidNs: string): ProcIdentity | null {
  const close = text.lastIndexOf(')')
  const pid = Number.parseInt(text, 10)
  if (close < 0 || !Number.isInteger(pid)) return null
  const f = text.slice(close + 2).trim().split(/\s+/)
  // f[0] state, f[1] ppid, f[2] pgrp, f[19] starttime (field 22)
  if (f.length < 20 || f[0] === 'Z' || f[0] === 'X') return null
  const [ppid, pgid] = [Number(f[1]), Number(f[2])]
  if (!/^\d+$/.test(f[19]) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) return null
  return { pid, ppid, pgid, start: `linux:${bootId}:${pidNs}:${f[19]}` }
}

/** macOS: one line of `ps -o pid=,ppid=,pgid=,stat=,lstart=` run with TZ=UTC and LC_ALL=C. */
export function parsePsLine(line: string): ProcIdentity | null {
  const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S.*\S)\s*$/.exec(line)
  if (m === null || m[4].startsWith('Z')) return null
  return { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: `darwin:${m[5].replace(/\s+/g, ' ')}` }
}

function linuxTable(): ProcessTable {
  const bootId = (readText('/proc/sys/kernel/random/boot_id') ?? 'unknown').trim()
  // Our own pid namespace: an identity recorded in another namespace (another container) never matches.
  const pidNs = readLink('/proc/self/ns/pid') ?? 'unknown'
  return {
    identify: (pid) => {
      if (!Number.isInteger(pid) || pid <= 1) return Promise.resolve(null)
      const text = readText(`/proc/${pid}/stat`)
      const id = text === null ? null : parseProcStat(text, bootId, pidNs)
      return Promise.resolve(id !== null && id.pid === pid ? id : null)
    },
    groupExists, signalGroup,
  }
}

const PS_TIMEOUT_MS = 5000
function darwinTable(): ProcessTable {
  return {
    identify: (pid) => new Promise((resolve) => {
      if (!Number.isInteger(pid) || pid <= 1) { resolve(null); return }
      let out = ''
      let done = false
      const end = (id: ProcIdentity | null): void => { if (!done) { done = true; clearTimeout(timer); resolve(id) } }
      let child: ReturnType<typeof spawn>
      try {
        child = spawn('/bin/ps', ['-o', 'pid=,ppid=,pgid=,stat=,lstart=', '-p', String(pid)], {
          shell: false, stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC' },
        })
      } catch { resolve(null); return }
      const timer = setTimeout(() => { child.kill('SIGKILL'); end(null) }, PS_TIMEOUT_MS)
      child.stdout?.on('data', (c: Buffer) => { if (out.length < 4096) out += c.toString('utf8') })
      child.once('error', () => { end(null) })
      child.once('close', () => {
        const id = out.split('\n').map(parsePsLine).find((p) => p !== null && p.pid === pid) ?? null
        end(id)
      })
    }),
    groupExists, signalGroup,
  }
}

/** The real process table of this platform; on other platforms nothing is ever identified. */
export function systemProcessTable(platform: NodeJS.Platform = process.platform): ProcessTable {
  if (platform === 'linux') return linuxTable()
  if (platform === 'darwin') return darwinTable()
  return { identify: () => Promise.resolve(null), groupExists: () => false, signalGroup: () => false }
}

/**
 * The watchdog, run as `node -e WATCHDOG_SCRIPT <pgid> <graceMs> <pollMs>` in its own session.
 * The daemon holds the other end of its stdin. "done" on stdin: the run ended normally, exit.
 * End of stdin without "done": the daemon died (crash, SIGKILL, OOM), so SIGTERM the group,
 * then SIGKILL it after the grace. It also exits as soon as it sees the group gone (checked every
 * pollMs), so signalling a group id the kernel has since given to another process would need the
 * group to empty, its id to be reused, and the daemon to die, all within one poll interval.
 */
export const WATCHDOG_SCRIPT = `
const g = Number(process.argv[1]), grace = Number(process.argv[2]), poll = Number(process.argv[3]);
if (!(g > 1) || !(grace >= 0) || !(poll > 0)) process.exit(2);
const alive = () => { try { process.kill(-g, 0); return true } catch { return false } };
const sig = (s) => { try { process.kill(-g, s) } catch {} };
let buf = '', fired = false;
const watch = setInterval(() => { if (!alive()) process.exit(0) }, poll);
const fire = () => {
  if (fired) return; fired = true; clearInterval(watch);
  if (!alive()) process.exit(0);
  sig('SIGTERM');
  const t0 = Date.now();
  setInterval(() => { if (!alive()) process.exit(0); if (Date.now() - t0 >= grace) { sig('SIGKILL'); process.exit(0) } }, Math.min(poll, 100));
};
process.stdin.on('data', (c) => { buf = (buf + c).slice(-16); if (buf.includes('done')) process.exit(0) });
process.stdin.on('end', fire);
process.stdin.on('error', fire);
`

export interface Watchdog {
  /** the run ended normally: the watchdog exits without signalling */
  release(): void
}
export interface WatchdogOptions {
  /** SIGTERM to SIGKILL, default 5000 */
  readonly graceMs?: number
  /** how often it checks that the group still exists, default 1000 */
  readonly pollMs?: number
  /** default process.execPath */
  readonly nodePath?: string
}
export type StartWatchdog = (pgid: number, options?: WatchdogOptions) => Watchdog | null

/** Starts the watchdog for a command's process group; null when it cannot start (the startup reaper is then the only fallback). */
export const startWatchdog: StartWatchdog = (pgid, options = {}) => {
  if (process.platform === 'win32' || !Number.isInteger(pgid) || pgid <= 1) return null
  let child: ReturnType<typeof spawn>
  try {
    child = spawn(options.nodePath ?? process.execPath, ['-e', WATCHDOG_SCRIPT, String(pgid), String(options.graceMs ?? 5000), String(options.pollMs ?? 1000)], {
      // Own session: outlives the daemon's process group (launchd and terminals signal that group).
      shell: false, detached: true, stdio: ['pipe', 'ignore', 'ignore'], env: {}, windowsHide: true,
    })
  } catch { return null }
  // First, before any return: an unhandled 'error' (ENOENT, EAGAIN, EMFILE) would crash the daemon.
  child.once('error', () => { /* a failed spawn leaves only the reaper */ })
  const stdin = child.stdin
  stdin?.on('error', () => { /* the watchdog already exited */ })
  if (child.pid === undefined) return null
  if (stdin === null) {
    // Never child.kill() here: without a pid it would signal pid 0, our own process group.
    try { process.kill(child.pid, 'SIGKILL') } catch { /* gone */ }
    return null
  }
  child.unref()
  ;(stdin as unknown as { unref?: () => void }).unref?.()
  let released = false
  return {
    release(): void {
      if (released) return
      released = true
      try { stdin.end('done\n') } catch { /* already gone */ }
    },
  }
}
