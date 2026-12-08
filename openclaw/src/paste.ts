// The paste operation's decisions and work, without the SDK: index.ts only wires it, so node:test can
// run everything here against a fake clipboard reader and a real temp directory.
//
//   gate    macOS only; not a shared Gateway; the browser is local unless the config allows otherwise
//   read    the pasteboard through osascript (clipboard.ts)
//   save    the clipboard image into the cache under a content hash, before the plan names it
//   plan    core/paste-plan.ts, style 'markdown' — the same contract every host pastes by
//   save    the long text the plan asks for; the core itself never writes a file
//
// The browser gets the finished text plus what was saved; nothing is written into a draft here.

import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { JSDOM } from 'jsdom'

import { LONG_TEXT_BYTES, planPaste, type ImageFormat, type PasteKind, type PastePlan } from '../../core/paste-plan.ts'
import { setLocale, t } from '../../core/i18n.ts'
import { IMAGE_EXT, readClipboardContents, type OsascriptRunner, type PasteboardContents } from './clipboard.ts'

/** Where saved images and long-text files go by default, under the Gateway user's home. */
export const DEFAULT_SAVE_DIR = ['.cache', 'rich-paste']

export type PasteConfig = {
  saveDir: string
  longTextBytes: number
  imageFormat: ImageFormat
  /** The clipboard is the Gateway host's even when the browser is elsewhere; this lets the user say so. */
  allowRemoteBrowser: boolean
}

/** The manifest configSchema (plugins.entries.rich-paste.config). index.ts attaches it to the entry
 *  metadata so `openclaw plugins build` writes it into openclaw.plugin.json; keep it in step with
 *  resolvePasteConfig. A plain JSON Schema, no SDK import. */
export const PASTE_CONFIG_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    saveDir: {
      type: 'string',
      description: 'Absolute directory for saved clipboard images and long-text files (~ allowed). Default: ~/.cache/rich-paste'
    },
    longTextBytes: {
      type: 'number',
      exclusiveMinimum: 0,
      description: 'Plain text of at least this many UTF-8 bytes is saved to a file and its link pasted. Default: 65536'
    },
    imageFormat: {
      type: 'string',
      description: "How a clipboard image is pasted: 'markdown' for ![name](path), or a template with {path}, {name}, {filename}, {dir}. Default: markdown"
    },
    allowRemoteBrowser: {
      type: 'boolean',
      description: "Allow rich paste when the Control UI is not opened from a loopback address. The clipboard is still the Gateway host's. Default: false"
    }
  }
} as const

/** Plugin config (plugins.entries.rich-paste.config) with defaults; a saveDir that is not absolute
 *  falls back to the default rather than failing the paste. `~` is expanded against the Gateway home. */
export function resolvePasteConfig(raw: Record<string, unknown> | undefined, home: string = homedir()): PasteConfig {
  const dir = typeof raw?.saveDir === 'string' ? raw.saveDir.trim() : ''
  const expanded = dir === '~' ? home : dir.startsWith('~/') ? join(home, dir.slice(2)) : dir
  const saveDir = expanded && isAbsolute(expanded) ? expanded : join(home, ...DEFAULT_SAVE_DIR)
  const limit = raw?.longTextBytes
  const longTextBytes = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : LONG_TEXT_BYTES
  const format = raw?.imageFormat
  const imageFormat: ImageFormat = typeof format === 'string' && format.trim() ? format : 'markdown'
  return { saveDir, longTextBytes, imageFormat, allowRemoteBrowser: raw?.allowRemoteBrowser === true }
}

export type PasteError =
  | 'shared-gateway'
  | 'remote-gateway'
  | 'unsupported-platform'
  | 'empty-clipboard'
  | 'read-failed'
  | 'save-failed'
  | 'plan-failed'

export type SavedItem = { path: string; name: string; kind: 'image' | 'long-text' }

export type PasteSuccess = {
  ok: true
  kind: Exclude<PasteKind, 'empty'>
  text: string
  multiline: boolean
  saved: SavedItem[]
  fallback?: 'too-big' | 'nothing-converted'
}

export type PasteFailure = { ok: false; error: PasteError; detail?: string }
export type PasteOutcome = PasteSuccess | PasteFailure

export type PasteInput = { browserLocal: boolean; locale: string }

const fail = (error: PasteError, detail?: string): PasteFailure => ({ ok: false, error, ...(detail ? { detail } : {}) })

/** One caller-safe line: the message, no stack, bounded like the contract's detail field. */
function detail(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message.split('\n')[0].slice(0, 300)
}

const basename = (path: string) => path.slice(path.lastIndexOf('/') + 1)

/** The clipboard image into the cache: the same bytes always land in the same file (sha256, 16 hex). */
async function saveImage(temp: { tempPath: string; type: string }, saveDir: string): Promise<string> {
  const bytes = await readFile(temp.tempPath)
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
  const path = join(saveDir, `img-${hash}.${IMAGE_EXT[temp.type] ?? 'png'}`)
  await mkdir(saveDir, { recursive: true })
  try {
    await rename(temp.tempPath, path)
  } catch {
    await copyFile(temp.tempPath, path) // across volumes a rename is refused; a copy is not
  }
  return path
}

export type RunPasteOptions = {
  config: PasteConfig
  /** The live check from the session action's client: several people share this Gateway. */
  sharedGateway: boolean
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** Tests replace the reader; production reads the real pasteboard. */
  run?: OsascriptRunner
}

/** Everything the paste operation does, in order; see the header. Never throws: failures are outcomes. */
export async function runPaste(input: PasteInput, options: RunPasteOptions): Promise<PasteOutcome> {
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') return fail('unsupported-platform')
  if (options.sharedGateway) return fail('shared-gateway')
  if (!input.browserLocal && !options.config.allowRemoteBrowser) return fail('remote-gateway')

  const { config } = options
  let contents: PasteboardContents
  try {
    contents = await readClipboardContents(options.env ?? process.env, platform, options.run)
  } catch (error) {
    return fail('read-failed', detail(error))
  }

  const saved: SavedItem[] = []
  // The contract's order is files, image, html, text: with files on the clipboard the image (a Finder
  // icon, say) is not what gets pasted, so it is not saved either.
  const filesWin = contents.paths.length > 0
  let imagePath: string | undefined
  try {
    if (contents.image && !filesWin) {
      imagePath = await saveImage(contents.image, config.saveDir)
      saved.push({ path: imagePath, name: basename(imagePath), kind: 'image' })
    }
  } catch (error) {
    return fail('save-failed', detail(error))
  } finally {
    if (contents.image) await rm(contents.image.tempPath, { force: true }).catch(() => {})
  }

  let plan: PastePlan
  try {
    // The core's labels (an image that was not downloaded) follow the browser's language. setLocale is
    // global, so it and the synchronous plan stay in one block: no other paste can interleave.
    setLocale(input.locale.toLowerCase().startsWith('zh') ? 'zh' : 'en')
    plan = planPaste(
      {
        files: contents.paths,
        ...(imagePath ? { image: { path: imagePath, name: t('image') } } : {}),
        ...(contents.htmlTruncated ? {} : contents.html ? { html: contents.html } : {}),
        ...(contents.text !== null ? { text: contents.text } : {})
      },
      {
        style: 'markdown',
        saveDir: config.saveDir,
        longTextBytes: config.longTextBytes,
        imageFormat: config.imageFormat,
        // jsdom, as the core's own Node tests: domino judges whole pages differently (T6b finding).
        parse: html => new JSDOM(html).window.document
      }
    )
    // Over the stdout cap the HTML never arrived; the contract still says the plain text goes in.
    if (contents.htmlTruncated && plan.kind === 'text') plan = { ...plan, fallback: 'too-big' }
  } catch (error) {
    return fail('plan-failed', detail(error))
  }

  if (plan.kind === 'empty') return fail('empty-clipboard')

  if (plan.save) {
    try {
      await mkdir(config.saveDir, { recursive: true })
      await writeFile(plan.save.path, plan.save.content, 'utf8')
      saved.push({ path: plan.save.path, name: plan.save.name, kind: 'long-text' })
    } catch (error) {
      return fail('save-failed', detail(error))
    }
  }

  return {
    ok: true,
    kind: plan.kind,
    text: plan.text,
    multiline: plan.multiline,
    saved,
    ...(plan.fallback ? { fallback: plan.fallback } : {})
  }
}