// The command line, without the system clipboard. osascript is stubbed. A private pasteboard
// is used only in the darwin test at the bottom, never the general pasteboard.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { lstat, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { LONG_TEXT_BYTES } from '../../core/paste-plan.ts'
import { parseArgs } from '../../cli/src/args.ts'
import { cleanupOwned, writeOwned } from '../../cli/src/cache.ts'
import { CLIPBOARD_JXA, MAX_CLIPBOARD_FILES, parseClipboardStdout, readClipboard, type CommandRunner } from '../../cli/src/clipboard.ts'
import { DEFAULT_IMAGE_FORMAT } from '../../cli/src/run.ts'
import { main } from '../../cli/src/main.ts'
import { runPaste } from '../../cli/src/run.ts'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const PNG_B64 = PNG.toString('base64')

async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'rich-paste-cli-'))
}

describe('arguments', () => {
  test('defaults: terminal style, {path} images, 64 KB, 7 days, absolute cache dir', () => {
    const options = parseArgs([], {}, '/Users/me')
    assert.equal(options.style, 'terminal')
    assert.equal(options.imageFormat, DEFAULT_IMAGE_FORMAT)
    assert.equal(options.imageFormat, '{path}')
    assert.equal(options.longTextBytes, LONG_TEXT_BYTES)
    assert.equal(options.keepDays, 7)
    assert.equal(options.saveDir, '/Users/me/.cache/rich-paste')
    assert.equal(options.locale, 'en')
  })

  test('flags and environment, including a home-relative save dir', () => {
    const options = parseArgs(['--style', 'markdown', '--keep-days=1', '--long-text-bytes', 'infinity'], {
      RICH_PASTE_SAVE_DIR: '~/pastes',
      RICH_PASTE_IMAGE_FORMAT: 'markdown',
      PAW_PASTEBOARD_NAME: 'private-board',
      LANG: 'zh_CN.UTF-8'
    }, '/Users/me')
    assert.equal(options.style, 'markdown')
    assert.equal(options.keepDays, 1)
    assert.equal(options.longTextBytes, Number.POSITIVE_INFINITY)
    assert.equal(options.saveDir, '/Users/me/pastes')
    assert.equal(options.imageFormat, 'markdown')
    assert.equal(options.pasteboardName, 'private-board')
    assert.equal(options.locale, 'zh')
  })

  test('a relative save dir, an unknown flag, and a bad style are errors', () => {
    assert.throws(() => parseArgs(['--save-dir', 'pastes'], {}, '/Users/me'), /absolute/)
    assert.throws(() => parseArgs(['--nope'], {}, '/Users/me'), /unknown argument/)
    assert.throws(() => parseArgs(['--style', 'html'], {}, '/Users/me'), /unknown style/)
  })
})

describe('clipboard reader', () => {
  test('the JXA reads a private pasteboard and file URLs, and skips pictures once HTML is present', () => {
    assert.match(CLIPBOARD_JXA, /PAW_PASTEBOARD_NAME/)
    assert.match(CLIPBOARD_JXA, /public\.file-url/)
    assert.match(CLIPBOARD_JXA, /hasDirectoryPath/)
    assert.match(CLIPBOARD_JXA, /public\.html/)
    assert.match(CLIPBOARD_JXA, /public\.png/)
    assert.match(CLIPBOARD_JXA, new RegExp(`MAX_FILES = ${MAX_CLIPBOARD_FILES}`))
    assert.match(CLIPBOARD_JXA, /String\(html\)\.trim\(\)/)
  })

  test('files and HTML suppress a picture; the file list is capped', () => {
    const picture = { uti: 'public.png', base64: PNG_B64 }
    assert.equal(parseClipboardStdout(JSON.stringify({ files: ['/tmp/a.txt'], html: '', text: 'a.txt', image: picture })).image, null)
    assert.equal(parseClipboardStdout(JSON.stringify({ files: [], html: '<p>x</p>', text: 'x', image: picture })).image, null)
    const many = Array.from({ length: MAX_CLIPBOARD_FILES + 5 }, (_, i) => `/tmp/${i}.txt`)
    assert.equal(parseClipboardStdout(JSON.stringify({ files: many, html: '', text: '', image: null })).files.length, MAX_CLIPBOARD_FILES)
  })

  test('readClipboard passes the private pasteboard name and does not keep a parent one when unset', async () => {
    const seen: NodeJS.ProcessEnv[] = []
    const run: CommandRunner = async (_file, args, env) => {
      seen.push(env)
      assert.deepEqual(args.slice(0, 3), ['-l', 'JavaScript', '-e'])
      assert.equal(args[3], CLIPBOARD_JXA)
      return { stdout: JSON.stringify({ files: [], html: '', text: 'hello', image: null }), stderr: '', code: 0 }
    }
    const snap = await readClipboard({ pasteboardName: 'rich-paste-test', env: { PAW_PASTEBOARD_NAME: 'other', PATH: '/usr/bin' }, run })
    assert.equal(snap.text, 'hello')
    assert.equal(seen[0].PAW_PASTEBOARD_NAME, 'rich-paste-test')
    const forwarded: string[] = []
    const run2: CommandRunner = async (_file, _args, env) => {
      forwarded.push(env.PAW_PASTEBOARD_NAME ?? '')
      return { stdout: '{"files":[],"html":"","text":"","image":null}', stderr: '', code: 0 }
    }
    await readClipboard({ env: { PAW_PASTEBOARD_NAME: 'other' }, run: run2 })
    await readClipboard({ env: {}, run: run2 })
    assert.deepEqual(forwarded, ['other', ''])
  })
})

describe('what is pasted', () => {
  test('one file, several files, plain text, and HTML', async () => {
    const saveDir = await tempDir()
    try {
      assert.equal((await runPaste({ snapshot: { files: ['/Users/me/a b.txt'], html: '', text: 'a b.txt', image: null }, saveDir })).text, "'/Users/me/a b.txt'")
      const list = await runPaste({ snapshot: { files: ['/Users/me/a.txt', '/Users/me/dir/'], html: '', text: '', image: null }, saveDir })
      assert.equal(list.text, '- /Users/me/a.txt\n- /Users/me/dir/')
      assert.equal(list.multiline, true)
      assert.equal((await runPaste({ snapshot: { files: [], html: '', text: 'hello\nthere', image: null }, saveDir })).text, 'hello\nthere')
      const html = await runPaste({ snapshot: { files: [], html: '<p>Hello <b>there</b></p>', text: 'Hello there', image: null }, saveDir, style: 'markdown' })
      assert.equal(html.kind, 'html')
      assert.match(html.text, /Hello/)
      assert.match(html.text, /there/)
    } finally {
      await rm(saveDir, { recursive: true, force: true })
    }
  })

  test('a picture is saved and pasted as {path} unless asked for Markdown', async () => {
    const saveDir = await tempDir()
    try {
      const image = { uti: 'public.png', base64: PNG_B64 }
      const pasted = await runPaste({ snapshot: { files: [], html: '', text: '', image }, saveDir })
      assert.equal(pasted.kind, 'image')
      assert.equal(pasted.text, pasted.saved)
      assert.match(pasted.text, /\/image-[0-9a-f]{16}\.png$/)
      assert.ok(!pasted.text.startsWith('!['))
      const png = await readFile(pasted.saved!)
      assert.deepEqual(png, PNG)
      assert.equal((await stat(pasted.saved!)).mode & 0o777, 0o600)
      const markdown = await runPaste({ snapshot: { files: [], html: '', text: '', image }, saveDir, imageFormat: 'markdown' })
      assert.match(markdown.text, /^!\[image-/)
    } finally {
      await rm(saveDir, { recursive: true, force: true })
    }
  })

  test('HTML wins over a picture preview, and a short text does not create the save dir', async () => {
    const saveDir = join(await tempDir(), 'absent')
    try {
      const image = { uti: 'public.tiff', base64: Buffer.from('not-an-image').toString('base64') }
      let converted = false
      const pasted = await runPaste({
        snapshot: { files: [], html: '<p>Hello</p>', text: 'Hello', image },
        saveDir,
        toPng: async () => { converted = true; return PNG }
      })
      assert.equal(pasted.kind, 'html')
      assert.equal(converted, false)
      assert.equal(pasted.saved, null)
      await assert.rejects(stat(saveDir), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
    } finally {
      await rm(join(saveDir, '..'), { recursive: true, force: true })
    }
  })

  test('text of at least 64 KB is saved; one byte less is pasted; the threshold is configurable', async () => {
    const saveDir = await tempDir()
    try {
      const at = 'y'.repeat(LONG_TEXT_BYTES)
      const saved = await runPaste({ snapshot: { files: [], html: '', text: at, image: null }, saveDir, style: 'terminal' })
      assert.equal(saved.kind, 'long-text')
      assert.match(saved.text, /^\/.*\/paste-[0-9a-f]{16}\.txt$/)
      assert.equal(await readFile(saved.saved!, 'utf8'), at)
      const under = await runPaste({ snapshot: { files: [], html: '', text: 'y'.repeat(LONG_TEXT_BYTES - 1), image: null }, saveDir })
      assert.equal(under.kind, 'text')
      assert.equal(under.saved, null)
      const early = await runPaste({ snapshot: { files: [], html: '', text: 'hello', image: null }, saveDir, longTextBytes: 4, style: 'markdown' })
      assert.equal(early.kind, 'long-text')
      assert.match(early.text, /^\[paste-/)
      const tiff = Buffer.from([0x49, 0x49, 0x2a, 0x00, 1])
      const picture = await runPaste({
        snapshot: { files: [], html: '', text: '', image: { uti: 'public.tiff', base64: tiff.toString('base64') } },
        saveDir,
        toPng: async () => PNG
      })
      assert.equal(picture.kind, 'image')
      assert.deepEqual(await readFile(picture.saved!), PNG)
      const html = await readFile(new URL('../desktop/fixtures/maincontent/whole-page.html', import.meta.url), 'utf8')
      const page = await runPaste({ snapshot: { files: [], html, text: 'plain', image: null }, saveDir, style: 'markdown' })
      assert.equal(page.kind, 'whole-page')
      assert.match(page.text, /示例文章标题/)
      assert.doesNotMatch(page.text, /MARKNAV/)
    } finally {
      await rm(saveDir, { recursive: true, force: true })
    }
  })
})

describe('cleanup', () => {
  test('deletes only owned files older than keep-days, not symlinks or strangers', async () => {
    const saveDir = await tempDir()
    const now = Date.parse('2026-12-08T00:00:00Z')
    const old = new Date(now - 8 * 24 * 60 * 60 * 1000)
    try {
      const stale = await writeOwned(saveDir, 'paste-0123456789abcdef.txt', 'old')
      const fresh = await writeOwned(saveDir, 'image-0123456789abcdef.png', PNG)
      await utimes(stale, old, old)
      await writeFile(join(saveDir, 'notes.txt'), 'keep')
      await symlink(fresh, join(saveDir, 'paste-ffffffffffffeeee.txt'))
      const removed = await cleanupOwned(saveDir, 7, now)
      assert.equal(removed, 1)
      await assert.rejects(stat(stale), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
      assert.deepEqual(await readFile(fresh), PNG)
      assert.equal(await readFile(join(saveDir, 'notes.txt'), 'utf8'), 'keep')
      assert.equal((await lstat(join(saveDir, 'paste-ffffffffffffeeee.txt'))).isSymbolicLink(), true)
      const link = join(saveDir, 'linked-dir')
      await symlink(saveDir, link)
      assert.equal(await cleanupOwned(link, 0, now), 0)
      await assert.rejects(writeOwned(link, 'paste-aaaaaaaaaaaaaaaa.txt', 'no'))
    } finally {
      await rm(saveDir, { recursive: true, force: true })
    }
  })

  test('a paste with keep-days 0 still leaves the file it just wrote', async () => {
    const saveDir = await tempDir()
    try {
      const stale = await writeOwned(saveDir, 'paste-0123456789abcdef.txt', 'old')
      await utimes(stale, new Date(0), new Date(0))
      const pasted = await runPaste({
        snapshot: { files: [], html: '', text: 'hello', image: null },
        saveDir,
        longTextBytes: 1,
        keepDays: 0
      })
      await assert.rejects(stat(stale), (error: NodeJS.ErrnoException) => error.code === 'ENOENT')
      assert.equal(await readFile(pasted.saved!, 'utf8'), 'hello')
    } finally {
      await rm(saveDir, { recursive: true, force: true })
    }
  })
})

describe('the command', () => {
  test('--help prints usage and does not read a clipboard', async () => {
    const out: string[] = []
    const err: string[] = []
    const stdout = process.stdout.write
    const stderr = process.stderr.write
    process.stdout.write = ((chunk: string | Uint8Array) => { out.push(String(chunk)); return true }) as typeof process.stdout.write
    process.stderr.write = ((chunk: string | Uint8Array) => { err.push(String(chunk)); return true }) as typeof process.stderr.write
    try {
      assert.equal(await main(['--help'], {}), 0)
    } finally {
      process.stdout.write = stdout
      process.stderr.write = stderr
    }
    assert.match(out.join(''), /--image-format/)
    assert.equal(err.join(''), '')
  })

  test('importing main does not paste: a bad flag fails before any clipboard read', async () => {
    const stderr = process.stderr.write
    process.stderr.write = (() => true) as typeof process.stderr.write
    try {
      assert.equal(await main(['--style', 'nope'], { PAW_PASTEBOARD_NAME: 'do-not-read' }), 1)
    } finally {
      process.stderr.write = stderr
    }
  })
})

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code: code ?? 1, stdout, stderr }))
  })
}

describe('private pasteboard (darwin)', () => {
  test('the built command reads a private pasteboard and saves a long text there', { skip: process.platform !== 'darwin' }, async () => {
    const name = `rich-paste-t2-${process.pid}-${Date.now()}`
    const saveDir = await tempDir()
    const file = join(saveDir, 'note.txt')
    await writeFile(file, 'note')
    const writer = `ObjC.import("AppKit");
var env = $.NSProcessInfo.processInfo.environment;
var board = ObjC.unwrap(env.objectForKey("PAW_PASTEBOARD_NAME"));
if (!board) throw new Error("refusing to write the general pasteboard");
var pb = $.NSPasteboard.pasteboardWithName(board);
pb.clearContents;
var path = ObjC.unwrap(env.objectForKey("RICH_PASTE_TEST_PATH"));
if (path) {
  var url = $.NSURL.fileURLWithPath(path);
  pb.setStringForType(url.absoluteString, $("public.file-url"));
  var back = pb.stringForType("public.file-url");
  if (!back || back.isNil()) throw new Error("file url readback failed");
} else {
  var text = ObjC.unwrap(env.objectForKey("RICH_PASTE_TEST_TEXT"));
  pb.setStringForType($(text), $("public.utf8-plain-text"));
  if (ObjC.unwrap(pb.stringForType("public.utf8-plain-text")) !== text) throw new Error("text readback failed");
}
delay(0.3);`
    const writeBoard = (extra: NodeJS.ProcessEnv) => {
      const env: NodeJS.ProcessEnv = { ...process.env, ...extra, PAW_PASTEBOARD_NAME: name }
      if (!extra.RICH_PASTE_TEST_PATH) delete env.RICH_PASTE_TEST_PATH
      if (!extra.RICH_PASTE_TEST_TEXT) delete env.RICH_PASTE_TEST_TEXT
      return run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', writer], env)
    }
    try {
      const textWrite = await writeBoard({ RICH_PASTE_TEST_TEXT: 'hello from rich-paste' })
      assert.equal(textWrite.code, 0, textWrite.stderr)
      const bin = fileURLToPath(new URL('../../cli/rich-paste.cjs', import.meta.url))
      const pasted = await run(process.execPath, [bin, '--json'], {
        ...process.env,
        PAW_PASTEBOARD_NAME: name,
        RICH_PASTE_SAVE_DIR: saveDir,
        RICH_PASTE_LONG_TEXT_BYTES: '4'
      })
      assert.equal(pasted.code, 0, pasted.stderr)
      const body = JSON.parse(pasted.stdout) as { kind: string; saved: string }
      assert.equal(body.kind, 'long-text')
      assert.equal(await readFile(body.saved, 'utf8'), 'hello from rich-paste')

      const fileWrite = await writeBoard({ RICH_PASTE_TEST_PATH: file })
      assert.equal(fileWrite.code, 0, fileWrite.stderr)
      const asFile = await run(process.execPath, [bin, '--json', '--style', 'terminal'], {
        ...process.env,
        PAW_PASTEBOARD_NAME: name,
        RICH_PASTE_SAVE_DIR: saveDir
      })
      assert.equal(asFile.code, 0, asFile.stderr)
      const fileBody = JSON.parse(asFile.stdout) as { kind: string; text: string }
      assert.equal(fileBody.kind, 'file')
      assert.equal(fileBody.text, file)
    } finally {
      await rm(saveDir, { recursive: true, force: true })
    }
  })
})
