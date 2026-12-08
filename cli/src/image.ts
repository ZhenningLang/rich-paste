// Clipboard pictures become a PNG file before core/paste-plan.ts sees them. PNG is kept.
// JPEG and TIFF go through /usr/bin/sips, which ships with macOS. Tests pass `toPng`.

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ClipboardImage } from './clipboard.ts'

export type ImageKind = 'png' | 'jpeg' | 'tiff'

export function imageName(png: Buffer): string {
  return `image-${createHash('sha256').update(png).digest('hex').slice(0, 16)}.png`
}

export function sniffImage(bytes: Buffer): ImageKind | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg'
  if (bytes.length >= 4 && bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) return 'tiff'
  if (bytes.length >= 4 && bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a) return 'tiff'
  return null
}

export function imageBytes(image: ClipboardImage | null): Buffer | null {
  if (!image?.base64) return null
  const bytes = Buffer.from(image.base64, 'base64')
  return bytes.length ? bytes : null
}

export async function sipsToPng(bytes: Buffer): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), 'rich-paste-image-'))
  const src = join(dir, 'in.bin')
  const out = join(dir, 'out.png')
  try {
    await writeFile(src, bytes, { mode: 0o600 })
    await new Promise<void>((resolve, reject) => {
      execFile('/usr/bin/sips', ['-s', 'format', 'png', src, '--out', out], { timeout: 15_000 }, error => {
        if (error) reject(new Error(`could not turn the clipboard image into PNG: ${error.message}`))
        else resolve()
      })
    })
    const png = await readFile(out)
    if (sniffImage(png) !== 'png') throw new Error('sips did not write a PNG')
    return png
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
