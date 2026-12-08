// The paste contract v0: what is on the clipboard → what is pasted. One pure function over a
// host-independent description of the clipboard, so that every host (the Hermes plugin, a command-line
// tool, a terminal wrapper, another desktop client) pastes the same thing.
//
//   clipboard                  | terminal                        | Markdown host
//   -------------------------- | ------------------------------- | ----------------------------------
//   one file or folder         | path, single-quoted when needed | [name](path)
//   several files or folders   | `- path` per line, folders end with `/` (both styles)
//   a picture (a screenshot)   | saved by the host, then `![name](path)` (both); `{path}` on request
//   a web fragment (with HTML) | Markdown by rich-paste's rules (both styles)
//   a whole page               | the article only (both styles)
//   long text (at least 64 KB) | saved, its path pasted          | saved, `[name](path)`
//   plain text                 | as it is (both styles)
//
// Nothing here reads a clipboard, writes a file or touches a UI: the host describes the clipboard,
// writes the file of `plan.save` if there is one, then delivers `plan.text`. Text with a line break
// (`plan.multiline`) goes into a terminal through bracketed paste, never as keys, line by line.
// Labels the conversion writes (an image that was not downloaded) come from i18n.ts: English unless
// the host called setLocale('zh').

import { htmlToMarkdown } from './convert.ts'
import { conversionSource, prepareHtml } from './maincontent.ts'
import { basename, markerFor } from './markers.ts'

/** `terminal`: a shell or an AI command line in a terminal. `markdown`: a chat client that reads Markdown. */
export type PasteStyle = 'terminal' | 'markdown'

/** What the clipboard holds, the way any host can describe it. Every field is optional; the first one set
 *  wins, in this order: files, image, html, text. (A Finder copy also puts the file names on the clipboard
 *  as text and the icon as a picture; a rich-text copy also has a plain-text flavour.) */
export interface ClipboardContents {
  /** Paths copied in a file manager; a folder's path ends with `/`. */
  files?: readonly string[]
  /** A picture (a screenshot, a copied image) that the host has already saved to a file. */
  image?: { path: string; name?: string }
  /** The clipboard's HTML flavour. */
  html?: string
  /** The clipboard's plain-text flavour. */
  text?: string
}

/** How a picture is pasted. `'markdown'` (the default) gives `![name](path)`. Anything else is a template
 *  with `{path}`, `{name}`, `{filename}` and `{dir}`, each replaced as it is: `'{path}'` is what paw
 *  pastes today. */
export type ImageFormat = 'markdown' | (string & {})

export interface PastePlanOptions {
  style: PasteStyle
  /** The directory for the file a long text is saved to (`plan.save.path`): an absolute path. */
  saveDir: string
  /** Text of at least this many bytes (UTF-8) is saved to a file instead of being pasted; Infinity never
   *  saves. Default: LONG_TEXT_BYTES. */
  longTextBytes?: number
  imageFormat?: ImageFormat
  /** HTML → Document: DOMParser in a browser, jsdom (or the like) in Node. Needed when the clipboard has HTML. */
  parse?: (html: string) => Document
  /** Web images the host downloaded, source → local path, as htmlToMarkdown takes them. */
  imageMap?: Record<string, string>
}

/** The row of the contract that was applied. */
export type PasteKind = 'file' | 'file-list' | 'image' | 'html' | 'whole-page' | 'long-text' | 'text' | 'empty'

export interface FileToSave {
  /** `saveDir` and `name`. */
  path: string
  /** The same text gives the same name: pasting it again rewrites the one file. */
  name: string
  content: string
}

export interface PastePlan {
  kind: PasteKind
  /** What to paste, exactly. */
  text: string
  /** `text` has a line break. A terminal takes it through bracketed paste (tmux load-buffer and
   *  paste-buffer -p, an emulator's own paste), never line by line as keys. */
  multiline: boolean
  /** The file to write before pasting; null when there is nothing to save. */
  save: FileToSave | null
  /** Set when the HTML was not converted: over rich-paste's size limits, or it converted to nothing. The
   *  plain-text flavour is pasted instead. */
  fallback?: 'too-big' | 'nothing-converted'
}

/** Long text starts here (UTF-8 bytes). */
export const LONG_TEXT_BYTES = 64 * 1024

const utf8Length = (text: string) => new TextEncoder().encode(text).length

/** One path as a shell needs it: bare when it needs no quoting, single-quoted otherwise, with `'` written
 *  `'\''`. The rule of paw's tmux paste (`shell_quote`), the form Finder produces when a file is dragged
 *  into a terminal, so that a path does not change when paw calls the core. */
const SHELL_SAFE = /^\/[A-Za-z0-9_/.@%+=,:-]+$/
export function shellQuote(path: string): string {
  return SHELL_SAFE.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`
}

/** `[name](path)` with the name and the path sanitised exactly as an image marker is (markers.ts `markerFor`):
 *  brackets and line breaks leave the name; whitespace and `%<>()[]` of the path are percent-encoded. */
function fileLink(name: string, path: string): string {
  return markerFor(name, path).slice(1) // `![alt](target)` without the `!`
}

const parentDir = (path: string) => {
  const at = path.lastIndexOf('/')
  return at < 0 ? '' : at === 0 ? '/' : path.slice(0, at)
}

/** 16 hex digits for a text: two FNV-1a 32-bit hashes of its UTF-16 code units, forwards from the 32-bit
 *  offset basis and backwards from the low half of the 64-bit one (two seeds of one run would be related). */
function digest(text: string): string {
  const fnv = (offset: number, charAt: (i: number) => number) => {
    let h = offset
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ charAt(i), 0x01000193) >>> 0
    return h.toString(16).padStart(8, '0')
  }
  return fnv(0x811c9dc5, i => text.charCodeAt(i)) + fnv(0x84222325, i => text.charCodeAt(text.length - 1 - i))
}

function imageText(image: { path: string; name?: string }, format: ImageFormat): string {
  const filename = basename(image.path)
  const name = image.name || filename
  if (format === 'markdown') return markerFor(name, image.path)
  const values: Record<string, string> = { path: image.path, name, filename, dir: parentDir(image.path) }
  return format.replace(/\{(path|name|filename|dir)\}/g, (placeholder, key: string) => values[key] ?? placeholder)
}

function htmlParser(options: PastePlanOptions): (html: string) => Document {
  if (options.parse) return options.parse
  if (typeof DOMParser !== 'undefined') return html => new DOMParser().parseFromString(html, 'text/html')
  throw new TypeError('planPaste: HTML needs options.parse (DOMParser in a browser, jsdom in Node)')
}

function savePath(dir: string, name: string): string {
  if (typeof dir !== 'string' || !dir.startsWith('/')) {
    throw new TypeError(`planPaste: long text needs options.saveDir, an absolute directory (got ${JSON.stringify(dir)})`)
  }
  return `${dir.replace(/\/+$/, '')}/${name}`
}

/** What to paste for what the clipboard holds (the table at the top of this file). */
export function planPaste(clipboard: ClipboardContents, options: PastePlanOptions): PastePlan {
  if (!clipboard || typeof clipboard !== 'object') throw new TypeError('planPaste: the clipboard contents are missing')
  if (options?.style !== 'terminal' && options?.style !== 'markdown') throw new TypeError(`planPaste: unknown style ${JSON.stringify(options?.style)}`)
  const limit = options.longTextBytes ?? LONG_TEXT_BYTES
  if (typeof limit !== 'number' || Number.isNaN(limit) || limit <= 0) throw new TypeError(`planPaste: longTextBytes must be a positive number (got ${JSON.stringify(options.longTextBytes)})`)
  const terminal = options.style === 'terminal'
  const plan = (kind: PasteKind, text: string, save: FileToSave | null = null, fallback?: PastePlan['fallback']): PastePlan =>
    ({ kind, text, multiline: /[\r\n]/.test(text), save, ...(fallback ? { fallback } : {}) })

  const files = Array.isArray(clipboard.files) ? clipboard.files.filter(path => typeof path === 'string' && path.trim()) : []
  if (files.length === 1) return plan('file', terminal ? shellQuote(files[0]) : fileLink(basename(files[0]), files[0]))
  if (files.length > 1) return plan('file-list', files.map(path => `- ${path}`).join('\n'))

  if (clipboard.image?.path) return plan('image', imageText(clipboard.image, options.imageFormat ?? 'markdown'))

  const html = clipboard.html ?? ''
  if (html.trim()) {
    const plain = clipboard.text ?? ''
    const prepared = prepareHtml(html, { mainContent: true, parse: htmlParser(options) })
    if (prepared.kind === 'tooBig') return plan('html', plain, null, 'too-big')
    const markdown = htmlToMarkdown(conversionSource(prepared), options.imageMap)
    // A copy of only what the converter drops (an icon, a button) would paste nothing: the plain text goes in.
    if (!markdown.trim() && plain.trim()) return plan('html', plain, null, 'nothing-converted')
    return plan(prepared.kind === 'whole' ? 'whole-page' : 'html', markdown)
  }

  const text = clipboard.text ?? ''
  if (!text) return plan('empty', '')
  if (utf8Length(text) < limit) return plan('text', text)
  const name = `paste-${digest(text)}.txt`
  const save = { path: savePath(options.saveDir, name), name, content: text }
  return plan('long-text', terminal ? shellQuote(save.path) : fileLink(name, save.path), save)
}
