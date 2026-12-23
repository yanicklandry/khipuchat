/**
 * Read-only access to a Facebook export given as folders and/or zip files.
 * Zip entries are read in place (never extracted), so there is no zip-slip
 * surface; folder reads never follow symlinks or leave the folder.
 * Facebook splits large exports into several zips: pass them all and they
 * are read as one export (the first source that has a path wins). The one
 * exception is a JSON file at the top: encrypted chats exports name every chat
 * `<name>_<n>.json`, so the same name in two downloads is not the same file.
 */

import fs from 'fs'
import path from 'path'
import * as unzipper from 'unzipper'

/** Largest single file read (a conversation chunk or a photo). */
export const MAX_FILE_BYTES = 256 * 1024 * 1024

export interface ExportSource {
  /** Every file, as a `/`-separated path relative to the export root. */
  files(): readonly string[]
  /** The same files grouped by the input (folder or zip) they come from, in input order. */
  groups(): readonly (readonly string[])[]
  read(rel: string): Promise<Buffer>
  /** Find a path an export file refers to (exact, or under a top folder). */
  resolve(ref: string): string | null
}

interface Backend {
  files: string[]
  read(rel: string): Promise<Buffer>
}

function folderBackend(root: string): Backend {
  const base = path.resolve(root)
  const files: string[] = []
  const walk = (dir: string, rel: string): void => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name
      if (ent.isDirectory()) walk(path.join(dir, ent.name), r)
      else if (ent.isFile()) files.push(r)
    }
  }
  walk(base, '')
  const known = new Set(files)
  return {
    files,
    async read(rel) {
      if (!known.has(rel)) throw new Error('not in export')
      const full = path.join(base, ...rel.split('/'))
      const st = fs.lstatSync(full)
      if (!st.isFile()) throw new Error('not a file')
      if (st.size > MAX_FILE_BYTES) throw new Error('file too large')
      return fs.readFileSync(full)
    },
  }
}

async function zipBackend(file: string): Promise<Backend> {
  const dir = await unzipper.Open.file(file)
  const entries = new Map<string, unzipper.ZipEntry>()
  for (const e of dir.files) {
    if (e.type !== 'File') continue
    const rel = e.path.replace(/\\/g, '/').replace(/^\/+/, '')
    if (rel.split('/').includes('..') || entries.has(rel)) continue
    entries.set(rel, e)
  }
  return {
    files: [...entries.keys()],
    async read(rel) {
      const e = entries.get(rel)
      if (!e) throw new Error('not in export')
      if (e.uncompressedSize > MAX_FILE_BYTES) throw new Error('file too large')
      return e.buffer()
    },
  }
}

export async function openExport(inputs: readonly string[]): Promise<ExportSource> {
  const owner = new Map<string, { backend: Backend; rel: string }>()
  const groups: string[][] = []
  for (const [i, input] of inputs.entries()) {
    const st = fs.statSync(input)
    const backend = st.isDirectory() ? folderBackend(input) : await zipBackend(input)
    const mine: string[] = []
    for (const f of backend.files) {
      const name = owner.has(f) && /^[^/]+\.json$/i.test(f) ? `input-${i + 1}/${f}` : f
      if (owner.has(name)) continue
      owner.set(name, { backend, rel: f })
      mine.push(name)
    }
    groups.push(mine.sort())
  }
  const files = [...owner.keys()].sort()
  // Every path suffix that starts at a folder boundary, so a reference written
  // relative to the export root still resolves when the export sits under a top folder.
  const bySuffix = new Map<string, string>()
  for (const f of files) {
    const parts = f.split('/')
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(i).join('/')
      if (!bySuffix.has(suffix)) bySuffix.set(suffix, f)
    }
  }
  return {
    files: () => files,
    groups: () => groups,
    read: (rel) => {
      const f = owner.get(rel)
      return f ? f.backend.read(f.rel) : Promise.reject(new Error('not in export'))
    },
    resolve: (ref) => {
      const clean = ref.replace(/\\/g, '/').replace(/^\.?\/+/, '')
      if (clean === '' || clean.split('/').includes('..')) return null
      return owner.has(clean) ? clean : (bySuffix.get(clean) ?? null)
    },
  }
}
