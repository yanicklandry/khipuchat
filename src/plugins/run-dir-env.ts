// The environment plugin code paths see: the process environment, plus the run
// directory's .env for keys the environment does not set (a value in the environment
// wins, as with dotenv). The daemon, `khipu sync` status and `khipu doctor` already
// read .env; this gives the plugin loader and `khipu sync <plugin>` the same view, so
// KHIPU_DEPLOYMENT=server or a plugin's own settings in .env are honored everywhere.
import fs from 'node:fs'
import path from 'node:path'
import * as dotenv from 'dotenv'

export function withRunDirEnv(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  let text: string
  try {
    text = fs.readFileSync(path.join(cwd, '.env'), 'utf8')
  } catch {
    return env
  }
  const merged: NodeJS.ProcessEnv = { ...env }
  for (const [key, value] of Object.entries(dotenv.parse(text))) {
    if (!Object.prototype.hasOwnProperty.call(merged, key)) merged[key] = value
  }
  return merged
}
