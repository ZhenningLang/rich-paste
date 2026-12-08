// What the macOS pasteboard holds, read by the OpenClaw plugin backend (the Gateway process) through
// osascript. Node only, no SDK import: `node --test` runs this file as it is.
//
// The file enumeration is paw-tmux-paste.sh's PAW_CLIPBOARD_FILES_JXA (same filters, same cap of 100).
// On top of the list it returns the HTML and plain-text flavours as strings, and writes the first
// image representation to a private temp file (never through stdout: a screenshot can be many MB).
// Tests point the reader at a private pasteboard with RICH_PASTE_PASTEBOARD_NAME and never read or
// change the general one beyond one shape-only check.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

/** Only tests set this, to read a private pasteboard instead of the general one. */
export const PASTEBOARD_ENV = 'RICH_PASTE_PASTEBOARD_NAME'
/** Files listed at most; fileCount still says how many the pasteboard holds. */
export const MAX_FILES = 100
/** HTML longer than this (UTF-16 code units) is not carried through stdout; the core's own raw limit
 *  is 2 MB UTF-8, far below this cap, so a truncated answer only ever means "too big to convert". */
export const HTML_CHAR_CAP = 4_000_000
/** An owner that has to be asked for its data can stall; the composer must not wait for it forever. */
const OSA_TIMEOUT_MS = 10_000
/** The plain-text flavour can be many MB (it is saved to a file by the plan); 64 MB is the hard stop. */
const OSA_MAX_BUFFER_BYTES = 64 << 20

/** Image representations in preference order: a PNG is taken as PNG, not as the TIFF beside it. */
export const IMAGE_TYPES = ['public.png', 'public.tiff', 'public.jpeg', 'public.gif', 'public.bmp', 'public.heic', 'public.webp'] as const
export const IMAGE_EXT: Record<string, string> = {
  'public.png': 'png',
  'public.tiff': 'tiff',
  'public.jpeg': 'jpg',
  'public.gif': 'gif',
  'public.bmp': 'bmp',
  'public.heic': 'heic',
  'public.webp': 'webp'
}

/**
 * JavaScript for Automation, the complete script passed to `osascript -l JavaScript -e`. In that mode argv
 * is undefined, so the pasteboard name arrives through the environment.
 *
 * It prints one line of JSON. item.types cannot be unwrapped as a whole (ObjC.unwrap then gives an array of
 * nulls); each element has to be unwrapped on its own. The image goes to a temp file, not into the JSON.
 */
export const CLIPBOARD_JXA = String.raw`ObjC.import("AppKit");
var MAX_FILES = ${MAX_FILES};
var HTML_CHAR_CAP = ${HTML_CHAR_CAP};
// Tests point this at a private pasteboard by exporting RICH_PASTE_PASTEBOARD_NAME; nothing else sets it.
var named = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("RICH_PASTE_PASTEBOARD_NAME"));
var pasteboard = named ? $.NSPasteboard.pasteboardWithName(named) : $.NSPasteboard.generalPasteboard;
var IMAGE_TYPES = ${JSON.stringify(IMAGE_TYPES)};
var IMAGE_EXT = ${JSON.stringify(IMAGE_EXT)};
var items = pasteboard.pasteboardItems;
var paths = [], total = 0, html = null, htmlTruncated = false, text = null, image = null;
for (var i = 0; items && i < items.count; i++) {
  var item = items.objectAtIndex(i);
  var s = item.stringForType("public.file-url");
  if (s && !s.isNil()) {
    var u = $.NSURL.URLWithString(s);
    if (u && !u.isNil() && u.isFileURL) {
      var p = ObjC.unwrap(u.path);
      if (typeof p === "string" && p.charAt(0) === "/" && !/[\n\r]/.test(p) && $.NSFileManager.defaultManager.fileExistsAtPath(p)) {
        total++;
        if (paths.length < MAX_FILES) paths.push(u.hasDirectoryPath ? p + "/" : p);
      }
    }
  }
  if (html === null && !htmlTruncated) {
    var h = item.stringForType("public.html");
    if (h && !h.isNil()) {
      var hs = ObjC.unwrap(h);
      if (hs.length > HTML_CHAR_CAP) htmlTruncated = true; else html = hs;
    }
  }
  if (text === null) {
    var tx = item.stringForType("public.utf8-plain-text");
    if (tx && !tx.isNil()) text = ObjC.unwrap(tx);
  }
  if (image === null) {
    var rawTypes = item.types, types = [], typeCount = rawTypes ? rawTypes.count : 0;
    for (var t = 0; t < typeCount; t++) types.push(ObjC.unwrap(rawTypes.objectAtIndex(t)));
    for (var t = 0; t < IMAGE_TYPES.length; t++) {
      if (types.indexOf(IMAGE_TYPES[t]) < 0) continue;
      var data = item.dataForType(IMAGE_TYPES[t]);
      if (data && !data.isNil() && data.length > 0) {
        var tempPath = ObjC.unwrap($.NSTemporaryDirectory()) + "rich-paste-" + ObjC.unwrap($.NSProcessInfo.processInfo.globallyUniqueString) + "." + IMAGE_EXT[IMAGE_TYPES[t]];
        if (data.writeToFileAtomically(tempPath, true)) {
          image = { tempPath: tempPath, type: IMAGE_TYPES[t], bytes: Number(data.length) };
        }
        break;
      }
    }
  }
}
JSON.stringify({ total: total, paths: paths, html: html, htmlTruncated: htmlTruncated, text: text, image: image });
`

/** The image the lister wrote to a private temp file; the backend moves it into the cache and cleans up. */
export type ImageTemp = { tempPath: string; type: string; bytes: number }

/** The lister's answer: the clipboard described the way core/paste-plan takes it, plus the temp image. */
export type PasteboardContents = {
  total: number
  paths: string[]
  html: string | null
  htmlTruncated: boolean
  text: string | null
  image: ImageTemp | null
}

/** Runs the lister and returns what it printed. Tests replace it to exercise the failure paths. */
export type OsascriptRunner = (source: string, env: NodeJS.ProcessEnv) => Promise<string>

const execFileAsync = promisify(execFile)

async function runOsascript(source: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await execFileAsync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', source], {
    env,
    timeout: OSA_TIMEOUT_MS,
    maxBuffer: OSA_MAX_BUFFER_BYTES,
    encoding: 'utf8'
  })
  return stdout
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function isImageTemp(value: unknown): value is ImageTemp {
  if (value === null || typeof value !== 'object') return false
  const image = value as Record<string, unknown>
  return typeof image.tempPath === 'string' && image.tempPath.startsWith('/') && typeof image.type === 'string' && isCount(image.bytes) && image.bytes > 0
}

/** Parses the lister's single line. Anything else throws, so a half-printed answer never passes for an empty clipboard. */
export function parsePasteboardJson(stdout: string): PasteboardContents {
  let value: unknown
  try {
    value = JSON.parse(stdout.trim())
  } catch {
    throw new Error('the pasteboard reader did not print JSON')
  }
  const facts = value as Record<string, unknown> | null
  if (facts === null || typeof facts !== 'object') throw new Error('the pasteboard reader did not print an object')
  const { total, paths, html, htmlTruncated, text, image } = facts
  if (!isCount(total)) throw new Error('the pasteboard reader printed numbers it should not')
  if (!Array.isArray(paths) || !paths.every(path => typeof path === 'string')) throw new Error('the pasteboard reader printed no path list')
  if (!(html === null || typeof html === 'string')) throw new Error('the pasteboard reader printed no HTML answer')
  if (typeof htmlTruncated !== 'boolean') throw new Error('the pasteboard reader printed no HTML truncation flag')
  if (!(text === null || typeof text === 'string')) throw new Error('the pasteboard reader printed no text answer')
  if (!(image === null || isImageTemp(image))) throw new Error('the pasteboard reader printed no image answer')
  return { total, paths: [...paths], html, htmlTruncated, text, image: image === null ? null : { ...image } }
}

/** The exit status and, when there is one, the first line of osascript's stderr. execFile's own message is left out: it repeats the whole script. */
function describeFailure(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const failure = error as Error & { killed?: boolean; code?: number | string; stderr?: string }
  if (failure.killed) return `osascript did not answer within ${OSA_TIMEOUT_MS / 1000} seconds`
  const line = (failure.stderr ?? '').split('\n').find(candidate => candidate.trim())
  return `osascript failed (${failure.code ?? 'unknown status'})${line ? `: ${line.trim().slice(0, 200)}` : ''}`
}

/** The reader's own words about an answer it could not use; they name no path and carry no stack. */
function describeBadAnswer(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Reads the pasteboard: the files on it, its HTML and plain-text flavours, and its first image
 * representation written to a private temp file. Rejects when the pasteboard cannot be read; the
 * feature layer turns that into the operation's error. macOS only: the caller gates the platform.
 */
export async function readClipboardContents(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  run: OsascriptRunner = runOsascript
): Promise<PasteboardContents> {
  if (platform !== 'darwin') throw new Error('the macOS pasteboard is only readable on macOS')
  let stdout: string
  try {
    stdout = await run(CLIPBOARD_JXA, env)
  } catch (error) {
    throw new Error(`Could not read the macOS pasteboard: ${describeFailure(error)}`, { cause: error })
  }
  try {
    return parsePasteboardJson(stdout)
  } catch (error) {
    throw new Error(`Could not read the macOS pasteboard: ${describeBadAnswer(error)}`, { cause: error })
  }
}