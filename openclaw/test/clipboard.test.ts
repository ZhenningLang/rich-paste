// The pasteboard reader through the real osascript, against a private named pasteboard. The general
// pasteboard (whatever the user last copied) is never changed, and read once, shape only.
//
// The fake-runner cases run everywhere; the live ones need macOS and are skipped elsewhere.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { deflateSync } from 'node:zlib'

import { CLIPBOARD_JXA, HTML_CHAR_CAP, MAX_FILES, PASTEBOARD_ENV, parsePasteboardJson, readClipboardContents } from '../src/clipboard.ts'

const live = process.platform === 'darwin'
const SANDBOX = live ? mkdtempSync(join(tmpdir(), 'rich-paste-test-')) : ''
const PASTEBOARD = `rich-paste-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
const ENV = { ...process.env, [PASTEBOARD_ENV]: PASTEBOARD }
/** Temp image files the reader wrote; removed at the end so the test leaves nothing behind. */
const tempImages: string[] = []

// Puts things on the private pasteboard, one item per spec: a path, "html:<markup>", "text:<string>" or
// "png:<path>". The items hand their data to the pasteboard server lazily, so the script reads them back
// and waits a moment before it exits; a reader started right after would otherwise find them empty.
const WRITER = `ObjC.import("AppKit");
function run(argv) {
  var pb = $.NSPasteboard.pasteboardWithName(argv[0]);
  pb.clearContents;
  var arr = $.NSMutableArray.alloc.init;
  for (var i = 1; i < argv.length; i++) {
    var spec = argv[i], cut = spec.indexOf(":"), kind = spec.charAt(0) === "/" ? "file" : spec.slice(0, cut), value = spec.charAt(0) === "/" ? spec : spec.slice(cut + 1);
    var item = $.NSPasteboardItem.alloc.init;
    if (kind === "file") item.setStringForType($.NSURL.fileURLWithPath(value).absoluteString, "public.file-url");
    if (kind === "html") { item.setStringForType(value, "public.html"); item.setStringForType(value.replace(/<[^>]+>/g, ""), "public.utf8-plain-text"); }
    if (kind === "text") item.setStringForType(value, "public.utf8-plain-text");
    if (kind === "png") {
      var data = $.NSData.dataWithContentsOfFile(value);
      item.setDataForType(data, "public.png");
      item.setDataForType($.NSBitmapImageRep.imageRepWithData(data).representationUsingTypeProperties($.NSBitmapImageFileTypeTIFF, $()), "public.tiff");
    }
    arr.addObject(item);
  }
  pb.writeObjects(arr);
  var written = pb.pasteboardItems;
  for (var j = 0; j < written.count; j++) {
    var types = written.objectAtIndex(j).types;
    for (var k = 0; k < types.count; k++) written.objectAtIndex(j).dataForType(types.objectAtIndex(k));
  }
  delay(0.3);
  return "";
}
`

const RELEASE = 'ObjC.import("AppKit"); function run(argv) { var pb = $.NSPasteboard.pasteboardWithName(argv[0]); try { pb.releaseGlobally; } catch (e) { pb.clearContents; } return ""; }'

function osascript(script: string, args: string[]) {
  execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-', ...args], { input: script, stdio: ['pipe', 'pipe', 'ignore'] })
}

const put = (...specs: string[]) => osascript(WRITER, [PASTEBOARD, ...specs])
const read = () => readClipboardContents(ENV)

after(() => {
  if (!live) return
  try {
    execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', RELEASE, PASTEBOARD], { stdio: 'ignore' })
  } catch {
    // the pasteboard goes away with this login session anyway
  }
  for (const path of tempImages) rmSync(path, { force: true })
  rmSync(SANDBOX, { recursive: true, force: true })
})

function touch(path: string) {
  writeFileSync(path, '')
  return path
}

/** A valid PNG of one colour, 8-bit RGB: enough for the pasteboard to recognise and measure it. */
function tinyPng(width = 16, height = 16): Buffer {
  const crc32 = (buf: Buffer) => {
    let crc = 0xffffffff
    for (const byte of buf) {
      let c = (crc ^ byte) & 0xff
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      crc = (crc >>> 8) ^ c
    }
    return (crc ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4)
    length.writeUInt32BE(data.length)
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(typed))
    return Buffer.concat([length, typed, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set([200, 40, 90], y * (width * 3 + 1) + 1 + x * 3)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

test('the reader points itself at the pasteboard named in the environment', () => {
  assert.match(CLIPBOARD_JXA, /pasteboardWithName\(named\) : \$\.NSPasteboard\.generalPasteboard/)
  assert.ok(CLIPBOARD_JXA.includes(`"${PASTEBOARD_ENV}"`))
  assert.ok(CLIPBOARD_JXA.includes(`var MAX_FILES = ${MAX_FILES};`))
  assert.ok(CLIPBOARD_JXA.includes(`var HTML_CHAR_CAP = ${HTML_CHAR_CAP};`))
  // A raw line break inside that regular expression would end the script early.
  assert.ok(CLIPBOARD_JXA.includes('!/[\\n\\r]/.test(p)'), 'the newline filter stays escaped inside the script')
  assert.equal(MAX_FILES, 100)
})

test('the reader hands the environment to osascript', async () => {
  const seen: NodeJS.ProcessEnv[] = []
  const contents = await readClipboardContents({ ...process.env, [PASTEBOARD_ENV]: 'rich-paste-unit' }, 'darwin', async (source, env) => {
    seen.push(env)
    assert.equal(source, CLIPBOARD_JXA)
    return '{"total":0,"paths":[],"html":null,"htmlTruncated":false,"text":null,"image":null}'
  })
  assert.equal(seen[0][PASTEBOARD_ENV], 'rich-paste-unit')
  assert.deepEqual(contents.paths, [])
  assert.equal(contents.html, null)
  assert.equal(contents.image, null)
})

test('away from macOS the reader refuses rather than pretending the clipboard is empty', async () => {
  let calls = 0
  await assert.rejects(readClipboardContents(ENV, 'linux', async () => {
    calls++
    return ''
  }), /only readable on macOS/)
  assert.equal(calls, 0)
})

test('the answer becomes the clipboard contents, image as a temp file reference', () => {
  const contents = parsePasteboardJson('{"total":3,"paths":["/a/b.txt"],"html":"<p>x</p>","htmlTruncated":false,"text":"x","image":{"tempPath":"/tmp/rich-paste-abc.png","type":"public.png","bytes":80}}\n')
  assert.deepEqual(contents, {
    total: 3,
    paths: ['/a/b.txt'],
    html: '<p>x</p>',
    htmlTruncated: false,
    text: 'x',
    image: { tempPath: '/tmp/rich-paste-abc.png', type: 'public.png', bytes: 80 }
  })
})

test('an answer that is not what the reader prints is refused', () => {
  const base = { total: 1, paths: [], html: null, htmlTruncated: false, text: null, image: null }
  const bad = [
    '', 'not json', 'null', '[]',
    JSON.stringify({ ...base, total: '1' }),
    JSON.stringify({ ...base, paths: 'x' }),
    JSON.stringify({ ...base, html: 5 }),
    JSON.stringify({ ...base, htmlTruncated: 'yes' }),
    JSON.stringify({ ...base, text: 5 }),
    JSON.stringify({ ...base, image: { tempPath: 'relative.png', type: 'public.png', bytes: 1 } }),
    JSON.stringify({ ...base, image: { tempPath: '/tmp/a.png', type: 'public.png', bytes: 0 } })
  ]
  for (const answer of bad) assert.throws(() => parsePasteboardJson(answer), /pasteboard reader/, answer)
})

test('a failing osascript becomes one caller-safe error', async () => {
  const failure = Object.assign(new Error('Command failed'), { code: 1, stderr: 'execution error: not allowed (-1743)\n' })
  await assert.rejects(readClipboardContents(ENV, 'darwin', async () => { throw failure }), { message: 'Could not read the macOS pasteboard: osascript failed (1): execution error: not allowed (-1743)' })
  const timeout = Object.assign(new Error('Command failed'), { killed: true, code: null })
  await assert.rejects(readClipboardContents(ENV, 'darwin', async () => { throw timeout }), { message: 'Could not read the macOS pasteboard: osascript did not answer within 10 seconds' })
  await assert.rejects(readClipboardContents(ENV, 'darwin', async () => 'garbage'), { message: 'Could not read the macOS pasteboard: the pasteboard reader did not print JSON' })
})

test('every file copied in Finder is listed, in order, as it is named', { skip: !live }, async () => {
  mkdirSync(join(SANDBOX, 'folder'))
  const plain = touch(join(SANDBOX, 'plain.txt'))
  const spaced = touch(join(SANDBOX, 'two words.txt'))
  const quoted = touch(join(SANDBOX, "it's.txt"))
  const chinese = touch(join(SANDBOX, '中文 名.txt'))
  put(plain, join(SANDBOX, 'folder'), spaced, quoted, chinese)
  const contents = await read()
  // Only a folder is marked, by a trailing slash; quoting for a shell is the caller's job.
  assert.deepEqual(contents.paths, [plain, join(SANDBOX, 'folder') + '/', spaced, quoted, chinese])
  assert.equal(contents.total, 5)
  assert.deepEqual([contents.html, contents.text, contents.image], [null, null, null])
})

test('a file that no longer exists is left out of the list and off the count', { skip: !live }, async () => {
  const plain = touch(join(SANDBOX, 'plain.txt'))
  const spaced = touch(join(SANDBOX, 'two words.txt'))
  put(plain, join(SANDBOX, 'gone.txt'), spaced)
  const contents = await read()
  assert.deepEqual(contents.paths, [plain, spaced])
  assert.equal(contents.total, 2)
})

test('a long Finder selection is cut at the limit and still counted in full', { skip: !live }, async () => {
  const paths: string[] = []
  for (let index = 0; index < MAX_FILES + 3; index++) paths.push(touch(join(SANDBOX, `f${String(index).padStart(3, '0')}.txt`)))
  put(...paths)
  const contents = await read()
  assert.equal(contents.paths.length, MAX_FILES)
  assert.deepEqual(contents.paths, paths.slice(0, MAX_FILES))
  assert.equal(contents.total, MAX_FILES + 3)
})

test('HTML arrives as the string, next to the plain text it ships with', { skip: !live }, async () => {
  const html = '<h1>标题</h1><p>Hello <b>world</b></p>'
  put(`html:${html}`)
  const contents = await read()
  assert.equal(contents.html, html)
  assert.equal(contents.htmlTruncated, false)
  assert.equal(contents.text, '标题Hello world')
  assert.equal(contents.image, null)
})

test('an image is written to a private temp file as PNG, not carried through stdout', { skip: !live }, async () => {
  const png = join(SANDBOX, 'shot.png')
  const bytes = tinyPng()
  writeFileSync(png, bytes)
  put(`png:${png}`)
  const contents = await read()
  assert.ok(contents.image, 'an image was found')
  tempImages.push(contents.image!.tempPath)
  assert.equal(contents.image!.type, 'public.png')
  assert.equal(contents.image!.bytes, bytes.length)
  assert.ok(existsSync(contents.image!.tempPath), 'the temp file exists')
  assert.deepEqual(readFileSync(contents.image!.tempPath), bytes, 'the temp file holds the PNG bytes')
  assert.equal(contents.html, null)
})

test('plain text is no file list, no HTML and no image', { skip: !live }, async () => {
  put('text:plain text, not a file')
  const contents = await read()
  assert.deepEqual([contents.paths, contents.total, contents.html, contents.image], [[], 0, null, null])
  assert.equal(contents.text, 'plain text, not a file')
})

test('an empty pasteboard reads as empty everywhere', { skip: !live }, async () => {
  put()
  const contents = await read()
  assert.deepEqual([contents.paths, contents.total, contents.html, contents.htmlTruncated, contents.text, contents.image], [[], 0, null, false, null, null])
})

test('without the test variable the reader answers about the general pasteboard (shape only)', { skip: !live }, async () => {
  // Must not depend on what the user last copied.
  const contents = await readClipboardContents(process.env)
  assert.equal(typeof contents.total, 'number')
  assert.equal(contents.paths.length, Math.min(contents.total, MAX_FILES))
  if (contents.image) tempImages.push(contents.image.tempPath)
})