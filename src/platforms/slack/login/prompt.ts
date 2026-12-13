/** Terminal IO for `khipu slack login`: visible questions and non-echoed secret input over node:readline. */
import * as readline from 'node:readline'
import { Writable } from 'node:stream'

export interface LoginIO {
  print(text: string): void
  printErr(text: string): void
  ask(question: string): Promise<string>
  /** Reads one line without echoing it; accepts one long line (pasted JSON). */
  secret(question: string): Promise<string>
}

/** Forwards writes to the target unless muted; readline echoes through it. */
class MutableOutput extends Writable {
  muted = false

  constructor(private readonly target: NodeJS.WritableStream) {
    super()
  }

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (!this.muted) this.target.write(chunk)
    callback()
  }
}

function isTty(stream: NodeJS.ReadableStream | NodeJS.WritableStream): boolean {
  return (stream as { isTTY?: boolean }).isTTY === true
}

/**
 * Builds a LoginIO over the given streams (default: the process streams).
 * On a TTY readline runs in terminal (raw) mode, which also lifts the kernel
 * line-length limit for long pasted lines; secret input is muted at the
 * output so nothing typed is echoed.
 */
export function createTerminalIO(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stdout,
  errOutput: NodeJS.WritableStream = process.stderr,
): LoginIO {
  const mutable = new MutableOutput(output)
  let rl: readline.Interface | null = null
  let closed = false
  const lines: string[] = []
  const waiters: Array<(line: string) => void> = []

  function getInterface(): readline.Interface {
    if (rl) return rl
    const created = readline.createInterface({
      input,
      output: mutable,
      terminal: isTty(input) && isTty(output),
      historySize: 0,
      crlfDelay: Infinity,
    })
    created.on('line', (line: string) => {
      const waiter = waiters.shift()
      if (waiter) waiter(line)
      else lines.push(line)
      if (waiters.length === 0) created.pause()
    })
    created.on('close', () => {
      closed = true
      for (const waiter of waiters.splice(0)) waiter('')
    })
    rl = created
    return created
  }

  function nextLine(prompt: string): Promise<string> {
    const queued = lines.shift()
    if (queued !== undefined) return Promise.resolve(queued)
    if (closed) return Promise.resolve('')
    const iface = getInterface()
    return new Promise<string>((resolve) => {
      waiters.push(resolve)
      iface.setPrompt(prompt)
      iface.prompt()
    })
  }

  return {
    print(text: string): void {
      output.write(`${text}\n`)
    },
    printErr(text: string): void {
      errOutput.write(`${text}\n`)
    },
    async ask(question: string): Promise<string> {
      const queued = lines.length > 0 || closed
      if (queued) output.write(`${question}\n`)
      const answer = await nextLine(question)
      return answer.trim()
    },
    async secret(question: string): Promise<string> {
      output.write(question)
      mutable.muted = true
      try {
        const answer = await nextLine('')
        return answer.trim()
      } finally {
        mutable.muted = false
        output.write('\n')
      }
    },
  }
}
