// Flags and environment for the command line. Unknown flags fail; they are never ignored.

import { homedir } from 'node:os'

import { LONG_TEXT_BYTES } from '../../core/paste-plan.ts'
import { DEFAULT_IMAGE_FORMAT, DEFAULT_KEEP_DAYS, DEFAULT_STYLE, defaultSaveDir } from './run.ts'

export const HELP = `rich-paste — print the text to paste for what is on the macOS clipboard

The rules live in core/paste-plan.ts (contract v0). This reads the clipboard, writes a long
text or a picture into the save directory, and prints what the host should paste. Text with a
newline is printed as it is; a terminal has to bracket-paste it, not send it as keys.

Options:
  --style terminal|markdown     Where it will be pasted. Default: terminal
                                (RICH_PASTE_STYLE)
  --save-dir DIR                Absolute directory for saved files. Default: ~/.cache/rich-paste
                                (RICH_PASTE_SAVE_DIR)
  --long-text-bytes N           UTF-8 size at which text is saved instead of pasted.
                                Default: 65536. "infinity" never saves
                                (RICH_PASTE_LONG_TEXT_BYTES)
  --image-format FMT            How a picture is pasted. Default: {path}
                                Placeholders: {path} {name} {filename} {dir}. "markdown" is ![]()
                                The shared switch to the Markdown default is not done here
                                (RICH_PASTE_IMAGE_FORMAT)
  --keep-days N                 Delete saved files older than this many days. Default: 7
                                (RICH_PASTE_KEEP_DAYS)
  --pasteboard NAME             Read this pasteboard instead of the general one
                                (PAW_PASTEBOARD_NAME)
  --json                        Print {kind,text,multiline,saved} instead of the paste text
  --help                        Show this help

A clipboard that also has HTML is a web fragment, not a picture. Finder file icons are not
pasted as images. Cleanup deletes only paste-<16 hex>.txt and image-<16 hex>.png in the save
directory, never another file, and never a symlink.
`

export interface CliOptions {
  help: boolean
  json: boolean
  style: 'terminal' | 'markdown'
  saveDir: string
  longTextBytes: number
  imageFormat: string
  keepDays: number
  pasteboardName?: string
  locale: 'en' | 'zh'
}

function expandHome(value: string, home: string): string {
  if (value === '~') return home
  if (value.startsWith('~/')) return home + value.slice(1)
  return value
}

function flagValue(argv: string[], index: number, name: string): [string, number] {
  const current = argv[index]
  const eq = current.indexOf('=')
  if (eq >= 0) return [current.slice(eq + 1), index]
  const next = argv[index + 1]
  if (!next || next.startsWith('--')) throw new Error(`${name} needs a value`)
  return [next, index + 1]
}

function positive(value: string, name: string): number {
  if (value === 'infinity' || value === 'Infinity') return Number.POSITIVE_INFINITY
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) throw new Error(`${name} must be a positive number or infinity (got ${JSON.stringify(value)})`)
  return number
}

export function parseArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, home = homedir()): CliOptions {
  let style = env.RICH_PASTE_STYLE ?? DEFAULT_STYLE
  let saveDir = env.RICH_PASTE_SAVE_DIR ?? defaultSaveDir(home)
  let longText = env.RICH_PASTE_LONG_TEXT_BYTES ?? String(LONG_TEXT_BYTES)
  let imageFormat = env.RICH_PASTE_IMAGE_FORMAT ?? DEFAULT_IMAGE_FORMAT
  let keepDays = env.RICH_PASTE_KEEP_DAYS ?? String(DEFAULT_KEEP_DAYS)
  let pasteboardName = env.PAW_PASTEBOARD_NAME || undefined
  let help = false
  let json = false
  const args = [...argv]
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--') break
    if (arg === '--help' || arg === '-h') help = true
    else if (arg === '--json') json = true
    else if (arg === '--style' || arg.startsWith('--style=')) {
      ;[style, i] = flagValue(args, i, '--style')
    } else if (arg === '--save-dir' || arg.startsWith('--save-dir=')) {
      ;[saveDir, i] = flagValue(args, i, '--save-dir')
    } else if (arg === '--long-text-bytes' || arg.startsWith('--long-text-bytes=')) {
      ;[longText, i] = flagValue(args, i, '--long-text-bytes')
    } else if (arg === '--image-format' || arg.startsWith('--image-format=')) {
      ;[imageFormat, i] = flagValue(args, i, '--image-format')
    } else if (arg === '--keep-days' || arg.startsWith('--keep-days=')) {
      ;[keepDays, i] = flagValue(args, i, '--keep-days')
    } else if (arg === '--pasteboard' || arg.startsWith('--pasteboard=')) {
      ;[pasteboardName, i] = flagValue(args, i, '--pasteboard')
    } else throw new Error(`unknown argument ${JSON.stringify(arg)}`)
  }
  if (style !== 'terminal' && style !== 'markdown') throw new Error(`unknown style ${JSON.stringify(style)}`)
  saveDir = expandHome(saveDir, home)
  if (!saveDir.startsWith('/')) throw new Error(`save dir must be an absolute path (got ${JSON.stringify(saveDir)})`)
  const days = Number(keepDays)
  if (!Number.isFinite(days) || days < 0) throw new Error(`keep-days must be a number >= 0 (got ${JSON.stringify(keepDays)})`)
  const lang = env.LANG ?? env.LC_ALL ?? ''
  return {
    help,
    json,
    style,
    saveDir,
    longTextBytes: positive(longText, 'long-text-bytes'),
    imageFormat,
    keepDays: days,
    ...(pasteboardName ? { pasteboardName } : {}),
    locale: lang === 'zh' || lang.startsWith('zh_') || lang.startsWith('zh.') ? 'zh' : 'en'
  }
}
