// Files the command line writes for a paste, and the only files it will delete.
// Long text is paste-<16 hex>.txt (the name core/paste-plan.ts chooses). A picture is
// image-<16 hex>.png. Anything else in the directory, including a symlink with one of
// those names, is left alone. The directory itself is never removed.

import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'

export const OWNED_FILE = /^(?:paste-[0-9a-f]{16}\.txt|image-[0-9a-f]{16}\.png)$/
const DAY_MS = 24 * 60 * 60 * 1000

export function assertOwnedName(name: string): void {
  if (!OWNED_FILE.test(name)) throw new Error(`refusing to write ${JSON.stringify(name)}`)
}

/** Delete owned files in `dir` whose age is greater than `keepDays`. A missing directory
 *  deletes nothing. A symlink directory deletes nothing. Returns how many files went. */
export async function cleanupOwned(dir: string, keepDays: number, now = Date.now()): Promise<number> {
  if (typeof keepDays !== 'number' || !Number.isFinite(keepDays) || keepDays < 0) {
    throw new TypeError(`keepDays must be a number >= 0 (got ${JSON.stringify(keepDays)})`)
  }
  let info
  try {
    info = await lstat(dir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return 0
  const root = await realpath(dir)
  const maxAge = keepDays * DAY_MS
  let removed = 0
  for (const name of await readdir(dir)) {
    if (!OWNED_FILE.test(name)) continue
    const full = join(dir, name)
    let st
    try {
      st = await lstat(full)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
      throw error
    }
    if (st.isSymbolicLink() || !st.isFile()) continue
    if (await realpath(full) !== join(root, name)) continue
    if (now - st.mtimeMs > maxAge) {
      await unlink(full)
      removed++
    }
  }
  return removed
}

/** Write `name` inside a real directory (created mode 0700 when missing). Refuses a symlink
 *  directory and any name this module does not own. The write is a temp file plus rename. */
export async function writeOwned(dir: string, name: string, data: Buffer | string): Promise<string> {
  assertOwnedName(name)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await lstat(dir)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`save dir is not a real directory: ${dir}`)
  const dest = join(dir, name)
  const tmp = join(dir, `.${name}.${randomBytes(6).toString('hex')}.part`)
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: 'wx' })
    await rename(tmp, dest)
  } catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
  return dest
}
