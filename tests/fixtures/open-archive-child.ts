// Opens each archive path read from stdin with initDb, so that several of these
// processes can be released on the same file at once.
// Prints "ready", then one "ok" or "error <code> <message>" line for each path.
import * as readline from 'node:readline'
import { initDb } from '../../src/db'

readline.createInterface({ input: process.stdin }).on('line', (dbPath) => {
  try {
    initDb(dbPath).close()
    process.stdout.write('ok\n')
  } catch (err) {
    const { code, message } = err as { code?: string; message: string }
    process.stdout.write(`error ${code} ${message}\n`)
  }
})
process.stdout.write('ready\n')
