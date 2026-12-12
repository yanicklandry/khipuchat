import * as fs from 'node:fs'
import * as path from 'node:path'

/** Static imports of a source file: [specifier, typeOnly]. */
export function staticImports(file: string): Array<{ from: string; typeOnly: boolean }> {
  const source = fs.readFileSync(path.join(__dirname, '..', '..', file), 'utf8')
  const found: Array<{ from: string; typeOnly: boolean }> = []
  for (const match of source.matchAll(/^\s*(import|export)\s+(type\s+)?[^'";]*?from\s+['"]([^'"]+)['"]/gm)) {
    found.push({ from: match[3], typeOnly: match[2] !== undefined })
  }
  for (const match of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) found.push({ from: match[1], typeOnly: false })
  for (const match of source.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)|\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    found.push({ from: match[1] ?? match[2], typeOnly: false })
  }
  return found
}
