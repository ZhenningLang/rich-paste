// What the macOS pasteboard holds, read by the OpenClaw plugin backend (the Gateway process) through
// osascript. Node only, no SDK import: `node --test` runs this file as it is.
//
// The file enumeration is paw-tmux-paste.sh's PAW_CLIPBOARD_FILES_JXA (same filters, same cap of 100);
// the type flags are new. Tests point the reader at a private pasteboard with RICH_PASTE_PASTEBOARD_NAME
// and never read or change the general one beyond one shape-only check.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

/** Only tests set this, to read a private pasteboard instead of the general one. */
export const PASTEBOARD_ENV = 'RICH_PASTE_PASTEBOARD_NAME'
/** Files listed at most; fileCount still says how many the pasteboard holds. */
export const MAX_FILES = 100
/** An owner that has to be asked for its data can stall; the composer must not wait for it. */
const OSA_TIMEOUT_MS = 5_000
/** A hundred paths of 4 KB fit many times over; a longer answer means something went wrong. */
const OSA_MAX_BUFFER_BYTES = 1 << 20

/**
 * JavaScript for Automation, the complete script passed to `osascript -l JavaScript -e`. In that mode argv
 * is undefined, so the pasteboard name arrives through the environment.
 *
 * It prints one line of JSON. item.types cannot be unwrapped as a whole (ObjC.unwrap then gives an array of
 * nulls); each element has to be unwrapped on its own.
 */
export const CLIPBOARD_JXA = String.raw`ObjC.import("AppKit");
var MAX_FILES = ${MAX_FILES};
// Tests point this at a private pasteboard by exporting RICH_PASTE_PASTEBOARD_NAME; nothing else sets it.
var named = ObjC.unwrap($.NSProcessInfo.processInfo.environment.objectForKey("RICH_PASTE_PASTEBOARD_NAME"));
var pasteboard = named ? $.NSPasteboard.pasteboardWithName(named) : $.NSPasteboard.generalPasteboard;
var IMAGE_TYPES = ["public.png", "public.tiff", "public.jpeg", "public.gif", "public.bmp", "public.heic", "public.webp"];
var items = pasteboard.pasteboardItems;
var paths = [], total = 0, htmlLength = 0, imageBytes = -1, imageTypes = [], hasText = false;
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
  var rawTypes = item.types, types = [], typeCount = rawTypes ? rawTypes.count : 0;
  for (var t = 0; t < typeCount; t++) types.push(ObjC.unwrap(rawTypes.objectAtIndex(t)));
  for (var t = 0; t < types.length; t++) if (IMAGE_TYPES.indexOf(types[t]) >= 0) imageTypes.push(types[t]);
  // The first representation in IMAGE_TYPES order wins, so a PNG is measured as PNG and not as TIFF.
  for (var t = 0; imageBytes < 0 && t < IMAGE_TYPES.length; t++) {
    if (types.indexOf(IMAGE_TYPES[t]) < 0) continue;
    var data = item.dataForType(IMAGE_TYPES[t]);
    if (data && !data.isNil()) imageBytes = Number(data.length);
  }
  var html = item.stringForType("public.html");
  if (html && !html.isNil()) htmlLength += ObjC.unwrap(html).length;
  var text = item.stringForType("public.utf8-plain-text");
  if (text && !text.isNil()) hasText = true;
}
JSON.stringify({ total: total, paths: paths, htmlLength: htmlLength, imageBytes: imageBytes, imageTypes: imageTypes, hasText: hasText });
`

/** The lister's answer, before it becomes a report: imageBytes is -1 without an image. */
export type PasteboardFacts = {
  total: number
  paths: string[]
  htmlLength: number
  imageBytes: number
  imageTypes: string[]
  hasText: boolean
}

/** What the backend operation returns to the composer. Bounded JSON, so every list has a cap. */
export type ClipboardReport = {
  /** False away from macOS; nothing below was read then. */
  supported: boolean
  /** Absolute paths in pasteboard order, a folder ending in "/". At most MAX_FILES entries. */
  files: string[]
  /** Files on the pasteboard, also beyond the cap. */
  fileCount: number
  hasHtml: boolean
  /** Length of the HTML in UTF-16 code units. */
  htmlLength: number
  hasImage: boolean
  /** Bytes of the image representation, PNG preferred; null without an image. */
  imageBytes: number | null
  /** Image type identifiers the items declare, in pasteboard order. */
  imageTypes: string[]
  hasText: boolean
  /** Engine the plugin backend runs in, for the interface report: "bun 1.x" or "node v26.x". */
  runtime: string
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

/** Parses the lister's single line. Anything else throws, so a half-printed answer never passes for an empty clipboard. */
export function parsePasteboardJson(stdout: string): PasteboardFacts {
  let value: unknown
  try {
    value = JSON.parse(stdout.trim())
  } catch {
    throw new Error('the pasteboard reader did not print JSON')
  }
  const facts = value as Record<string, unknown> | null
  if (facts === null || typeof facts !== 'object') throw new Error('the pasteboard reader did not print an object')
  const { total, paths, htmlLength, imageBytes, imageTypes, hasText } = facts
  if (!isCount(total) || !isCount(htmlLength) || !isImageBytes(imageBytes)) {
    throw new Error('the pasteboard reader printed numbers it should not')
  }
  if (!Array.isArray(paths) || !paths.every(path => typeof path === 'string')) throw new Error('the pasteboard reader printed no path list')
  if (!Array.isArray(imageTypes) || !imageTypes.every(type => typeof type === 'string')) throw new Error('the pasteboard reader printed no image type list')
  if (typeof hasText !== 'boolean') throw new Error('the pasteboard reader printed no text flag')
  return { total, paths: [...paths], htmlLength, imageBytes, imageTypes: [...imageTypes], hasText }
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/** -1 when the pasteboard holds no image; isCount() shifted by one. */
function isImageBytes(value: unknown): value is number {
  return typeof value === 'number' && isCount(value + 1)
}

function describeRuntime(): string {
  const bun = (process.versions as NodeJS.ProcessVersions & { bun?: string }).bun
  return bun ? `bun ${bun}` : `node ${process.version}`
}

function emptyReport(supported: boolean): ClipboardReport {
  return {
    supported,
    files: [],
    fileCount: 0,
    hasHtml: false,
    htmlLength: 0,
    hasImage: false,
    imageBytes: null,
    imageTypes: [],
    hasText: false,
    runtime: describeRuntime()
  }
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
 * Describes the pasteboard: the files on it and whether it also carries HTML, an image or plain text.
 * Rejects when the pasteboard cannot be read; the feature layer turns that into the operation's error.
 */
export async function readClipboard(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  run: OsascriptRunner = runOsascript
): Promise<ClipboardReport> {
  if (platform !== 'darwin') return emptyReport(false)
  let stdout: string
  try {
    stdout = await run(CLIPBOARD_JXA, env)
  } catch (error) {
    throw new Error(`Could not read the macOS pasteboard: ${describeFailure(error)}`, { cause: error })
  }
  let facts: PasteboardFacts
  try {
    facts = parsePasteboardJson(stdout)
  } catch (error) {
    throw new Error(`Could not read the macOS pasteboard: ${describeBadAnswer(error)}`, { cause: error })
  }
  return {
    supported: true,
    files: facts.paths,
    fileCount: facts.total,
    hasHtml: facts.htmlLength > 0,
    htmlLength: facts.htmlLength,
    hasImage: facts.imageBytes > 0,
    imageBytes: facts.imageBytes > 0 ? facts.imageBytes : null,
    imageTypes: facts.imageTypes,
    hasText: facts.hasText,
    runtime: describeRuntime()
  }
}
