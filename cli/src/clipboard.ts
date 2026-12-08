// Read a macOS pasteboard into the host-independent shape core/paste-plan.ts takes.
// Nothing here writes a file. Tests pass `run` and never touch the system clipboard;
// PAW_PASTEBOARD_NAME (the same variable paw uses) points osascript at a private pasteboard.

import { execFile } from 'node:child_process'

/** How many Finder paths one paste will carry. The same cap as paw's tmux paste. */
export const MAX_CLIPBOARD_FILES = 100

/** One osascript call: file URLs, HTML, plain text, and a picture when the paste is a picture.
 *  A paste that has HTML is a web fragment; a TIFF sitting next to it is a preview, not the paste.
 *  Finder icons are skipped because file URLs win and the picture is not read. */
export const CLIPBOARD_JXA = `ObjC.import("AppKit");
var MAX_FILES = ${MAX_CLIPBOARD_FILES};
function unwrap(value) {
  return value && !value.isNil() ? ObjC.unwrap(value) : "";
}
var named = unwrap($.NSProcessInfo.processInfo.environment.objectForKey("PAW_PASTEBOARD_NAME"));
var pasteboard = named ? $.NSPasteboard.pasteboardWithName(named) : $.NSPasteboard.generalPasteboard;
var items = pasteboard.pasteboardItems;
var files = [];
var manager = $.NSFileManager.defaultManager;
for (var i = 0; items && i < items.count && files.length < MAX_FILES; i++) {
  var raw = items.objectAtIndex(i).stringForType("public.file-url");
  if (!raw || raw.isNil()) continue;
  var url = $.NSURL.URLWithString(raw);
  if (!url || url.isNil() || !url.isFileURL) continue;
  var path = unwrap(url.path);
  if (typeof path !== "string" || path.charAt(0) !== "/") continue;
  var broken = false;
  for (var c = 0; c < path.length; c++) {
    var code = path.charCodeAt(c);
    if (code === 10 || code === 13) broken = true;
  }
  if (broken) continue;
  if (!manager.fileExistsAtPath(path)) continue;
  if (url.hasDirectoryPath) {
    while (path.charAt(path.length - 1) === "/") path = path.slice(0, -1);
    path = path + "/";
  }
  files.push(path);
}
var html = "";
var text = "";
var image = null;
if (files.length === 0) {
  html = unwrap(pasteboard.stringForType("public.html"));
  text = unwrap(pasteboard.stringForType("public.utf8-plain-text"));
  if (!String(html).trim()) {
    var types = ["public.png", "public.jpeg", "public.tiff"];
    for (var t = 0; t < types.length; t++) {
      var data = pasteboard.dataForType(types[t]);
      if (!data || data.isNil()) continue;
      var b64 = unwrap(data.base64EncodedStringWithOptions(0));
      if (b64) { image = { uti: types[t], base64: b64 }; break; }
    }
  }
}
JSON.stringify({ files: files, html: html, text: text, image: image });`

export interface ClipboardImage {
  uti: string
  base64: string
}

export interface ClipboardSnapshot {
  files: string[]
  html: string
  text: string
  image: ClipboardImage | null
}

export interface CommandResult {
  stdout: string
  stderr: string
  code: number
}

export type CommandRunner = (file: string, args: string[], env: NodeJS.ProcessEnv) => Promise<CommandResult>

/** Drop a picture when files or HTML already say what the paste is. Cap the file list. */
export function normalizeSnapshot(raw: Partial<ClipboardSnapshot> | null | undefined): ClipboardSnapshot {
  const files = Array.isArray(raw?.files)
    ? raw.files.filter((path): path is string => typeof path === 'string' && path.startsWith('/') && !/[\n\r]/.test(path)).slice(0, MAX_CLIPBOARD_FILES)
    : []
  const html = typeof raw?.html === 'string' ? raw.html : ''
  const text = typeof raw?.text === 'string' ? raw.text : ''
  const image = raw?.image
  const picture = !files.length && !html.trim() && image && typeof image.base64 === 'string' && image.base64
    ? { uti: typeof image.uti === 'string' ? image.uti : '', base64: image.base64 }
    : null
  return { files, html, text, image: picture }
}

/** Parse the JSON the JXA prints. Throws when osascript did not print a snapshot. */
export function parseClipboardStdout(stdout: string): ClipboardSnapshot {
  let value: unknown
  try {
    value = JSON.parse(stdout.trim() || 'null')
  } catch {
    throw new Error('clipboard reader did not print JSON')
  }
  if (!value || typeof value !== 'object') throw new Error('clipboard reader did not print a snapshot')
  return normalizeSnapshot(value as Partial<ClipboardSnapshot>)
}

export function defaultRunner(timeoutMs = 15_000): CommandRunner {
  return (file, args, env) => new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
        reject(new Error('reading the clipboard needs macOS /usr/bin/osascript'))
        return
      }
      if (error && (error.killed || (error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')) {
        reject(new Error(`clipboard reader failed: ${error.message}`))
        return
      }
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0
      resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code })
    })
  })
}

/** Read the pasteboard named by `pasteboardName`, else `PAW_PASTEBOARD_NAME`, else the general pasteboard. */
export async function readClipboard(options: {
  pasteboardName?: string
  env?: NodeJS.ProcessEnv
  run?: CommandRunner
} = {}): Promise<ClipboardSnapshot> {
  const parent = options.env ?? process.env
  const name = options.pasteboardName ?? parent.PAW_PASTEBOARD_NAME ?? ''
  const env: NodeJS.ProcessEnv = { ...parent }
  if (name) env.PAW_PASTEBOARD_NAME = name
  else delete env.PAW_PASTEBOARD_NAME
  const run = options.run ?? defaultRunner()
  let result: CommandResult
  try {
    result = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', CLIPBOARD_JXA], env)
  } catch (error) {
    throw new Error(error instanceof Error ? error.message : String(error))
  }
  if (result.code !== 0) {
    const detail = result.stderr.trim() || `osascript exited ${result.code}`
    throw new Error(`could not read the clipboard: ${detail}`)
  }
  return parseClipboardStdout(result.stdout)
}
