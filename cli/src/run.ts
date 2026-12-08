// Turn a clipboard snapshot into the text a host should paste, writing the file the contract
// asks for. The picture default is `{path}`, not Markdown: paw still pastes a path, and the
// switch to `![name](path)` waits for the shared change (backlog「默认决定」).

import { homedir } from 'node:os'
import { join } from 'node:path'

import { LONG_TEXT_BYTES, planPaste, type PastePlan, type PasteStyle } from '../../core/paste-plan.ts'
import { setLocale } from '../../core/i18n.ts'
import { cleanupOwned, writeOwned } from './cache.ts'
import { normalizeSnapshot, type ClipboardSnapshot } from './clipboard.ts'
import { parseHtml } from './dom.ts'
import { imageBytes, imageName, sipsToPng, sniffImage } from './image.ts'

/** What paw pastes for an image today. Not the contract's future Markdown default. */
export const DEFAULT_IMAGE_FORMAT = '{path}'
export const DEFAULT_KEEP_DAYS = 7
export const DEFAULT_STYLE: PasteStyle = 'terminal'

export function defaultSaveDir(home = homedir()): string {
  return join(home, '.cache', 'rich-paste')
}

export interface RunResult {
  kind: PastePlan['kind']
  text: string
  multiline: boolean
  /** The file written for this paste (a long text or a picture); null when nothing was saved. */
  saved: string | null
}

export interface RunInput {
  snapshot: ClipboardSnapshot
  style?: PasteStyle
  saveDir: string
  longTextBytes?: number
  imageFormat?: string
  keepDays?: number
  now?: number
  locale?: 'en' | 'zh'
  parse?: (html: string) => Document
  /** JPEG/TIFF → PNG. Default: /usr/bin/sips. PNG does not call it. */
  toPng?: (bytes: Buffer) => Promise<Buffer>
}

function saveDirectory(dir: string): string {
  if (typeof dir !== 'string' || !dir.startsWith('/')) {
    throw new TypeError(`save dir must be an absolute path (got ${JSON.stringify(dir)})`)
  }
  return dir.replace(/\/+$/, '') || '/'
}

export async function runPaste(input: RunInput): Promise<RunResult> {
  const snapshot = normalizeSnapshot(input.snapshot)
  const dir = saveDirectory(input.saveDir)
  const style = input.style ?? DEFAULT_STYLE
  const keepDays = input.keepDays ?? DEFAULT_KEEP_DAYS
  const now = input.now ?? Date.now()
  setLocale(input.locale === 'zh' ? 'zh' : 'en')
  // Age out files before writing, so a keep-days of 0 cannot delete the file this paste just wrote.
  await cleanupOwned(dir, keepDays, now)

  let image: { path: string; name: string } | undefined
  const bytes = imageBytes(snapshot.image)
  const kind = bytes ? sniffImage(bytes) : null
  if (bytes && kind) {
    try {
      const png = kind === 'png' ? bytes : await (input.toPng ?? sipsToPng)(bytes)
      if (sniffImage(png) !== 'png') throw new Error('clipboard image did not become a PNG')
      const name = imageName(png)
      image = { path: await writeOwned(dir, name, png), name }
    } catch (error) {
      // A broken picture must not swallow a plain-text paste that is also there.
      if (!snapshot.text) throw error
    }
  }

  const plan = planPaste(
    { files: snapshot.files, html: snapshot.html, text: snapshot.text, ...(image ? { image } : {}) },
    {
      style,
      saveDir: dir,
      longTextBytes: input.longTextBytes ?? LONG_TEXT_BYTES,
      imageFormat: input.imageFormat ?? DEFAULT_IMAGE_FORMAT,
      parse: input.parse ?? parseHtml
    }
  )
  if (plan.save) await writeOwned(dir, plan.save.name, plan.save.content)
  return { kind: plan.kind, text: plan.text, multiline: plan.multiline, saved: plan.save?.path ?? image?.path ?? null }
}

export function render(result: RunResult, json: boolean): string {
  if (!json) return result.text
  return JSON.stringify({ kind: result.kind, text: result.text, multiline: result.multiline, saved: result.saved }) + '\n'
}
