// The pasteboard reader through the real osascript, against a private named pasteboard. The general
// pasteboard (whatever the user last copied) is never changed, and read once, shape only.
//
// The fake-runner cases run everywhere; the live ones need macOS and are skipped elsewhere.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { deflateSync } from 'node:zlib'

import { CLIPBOARD_JXA, MAX_FILES, PASTEBOARD_ENV, parsePasteboardJson, readClipboard } from '../src/clipboard.ts'

const live = process.platform === 'darwin'
const SANDBOX = live ? mkdtempSync(join(tmpdir(), 'rich-paste-test-')) : ''
const PASTEBOARD = `rich-paste-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
const ENV = { ...process.env, [PASTEBOARD_ENV]: PASTEBOARD }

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
const read = () => readClipboard(ENV)

after(() => {
  if (!live) return
  try {
    execFileSync('/usr/bin/osascript', ['-l', 'JavaScript', '-e', RELEASE, PASTEBOARD], { stdio: 'ignore' })
  } catch {
    // the pasteboard goes away with this login session anyway
  }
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
  // A raw line break inside that regular expression would end the script early.
  assert.ok(CLIPBOARD_JXA.includes('!/[\\n\\r]/.test(p)'), 'the newline filter stays escaped inside the script')
  assert.equal(MAX_FILES, 100)
})

test('the reader hands the environment to osascript', async () => {
  const seen: NodeJS.ProcessEnv[] = []
  const report = await readClipboard({ ...process.env, [PASTEBOARD_ENV]: 'rich-paste-unit' }, 'darwin', async (source, env) => {
    seen.push(env)
    assert.equal(source, CLIPBOARD_JXA)
    return '{"total":0,"paths":[],"htmlLength":0,"imageBytes":-1,"imageTypes":[],"hasText":false}'
  })
  assert.equal(seen[0][PASTEBOARD_ENV], 'rich-paste-unit')
  assert.deepEqual(report.files, [])
  assert.equal(report.supported, true)
})

test('away from macOS nothing is read and the report says so', async () => {
  let calls = 0
  const report = await readClipboard(ENV, 'linux', async () => {
    calls++
    return ''
  })
  assert.equal(calls, 0)
  assert.equal(report.supported, false)
  assert.deepEqual([report.files, report.fileCount, report.hasHtml, report.hasImage, report.imageBytes, report.hasText], [[], 0, false, false, null, false])
  assert.match(report.runtime, /^(bun |node v)/)
})

test('the answer becomes a report, with hasHtml and hasImage derived from the sizes', () => {
  const facts = parsePasteboardJson('{"total":3,"paths":["/a/b.txt"],"htmlLength":36,"imageBytes":80,"imageTypes":["public.png"],"hasText":true}\n')
  assert.deepEqual(facts, { total: 3, paths: ['/a/b.txt'], htmlLength: 36, imageBytes: 80, imageTypes: ['public.png'], hasText: true })
})

test('an answer that is not what the reader prints is refused', () => {
  for (const bad of ['', 'not json', 'null', '[]', '{"total":"1","paths":[],"htmlLength":0,"imageBytes":-1,"imageTypes":[],"hasText":false}', '{"total":1,"paths":"x","htmlLength":0,"imageBytes":-1,"imageTypes":[],"hasText":false}', '{"total":1,"paths":[],"htmlLength":0,"imageBytes":-2,"imageTypes":[],"hasText":false}', '{"total":1,"paths":[],"htmlLength":0,"imageBytes":0,"imageTypes":[],"hasText":"yes"}']) {
    assert.throws(() => parsePasteboardJson(bad), /pasteboard reader/, bad)
  }
})

test('a failing osascript becomes one caller-safe error', async () => {
  const failure = Object.assign(new Error('Command failed'), { code: 1, stderr: 'execution error: not allowed (-1743)\n' })
  await assert.rejects(readClipboard(ENV, 'darwin', async () => { throw failure }), { message: 'Could not read the macOS pasteboard: osascript failed (1): execution error: not allowed (-1743)' })
  const timeout = Object.assign(new Error('Command failed'), { killed: true, code: null })
  await assert.rejects(readClipboard(ENV, 'darwin', async () => { throw timeout }), { message: 'Could not read the macOS pasteboard: osascript did not answer within 5 seconds' })
  await assert.rejects(readClipboard(ENV, 'darwin', async () => 'garbage'), { message: 'Could not read the macOS pasteboard: the pasteboard reader did not print JSON' })
})

test('every file copied in Finder is listed, in order, as it is named', { skip: !live }, async () => {
  mkdirSync(join(SANDBOX, 'folder'))
  const plain = touch(join(SANDBOX, 'plain.txt'))
  const spaced = touch(join(SANDBOX, 'two words.txt'))
  const quoted = touch(join(SANDBOX, "it's.txt"))
  const chinese = touch(join(SANDBOX, '中文 名.txt'))
  put(plain, join(SANDBOX, 'folder'), spaced, quoted, chinese)
  const report = await read()
  // Only a folder is marked, by a trailing slash; quoting for a shell is the caller's job.
  assert.deepEqual(report.files, [plain, join(SANDBOX, 'folder') + '/', spaced, quoted, chinese])
  assert.equal(report.fileCount, 5)
  assert.deepEqual([report.hasHtml, report.hasImage, report.hasText], [false, false, false])
  assert.equal(report.supported, true)
})

test('a file that no longer exists is left out of the list and off the count', { skip: !live }, async () => {
  const plain = touch(join(SANDBOX, 'plain.txt'))
  const spaced = touch(join(SANDBOX, 'two words.txt'))
  put(plain, join(SANDBOX, 'gone.txt'), spaced)
  const report = await read()
  assert.deepEqual(report.files, [plain, spaced])
  assert.equal(report.fileCount, 2)
})

test('a long Finder selection is cut at the limit and still counted in full', { skip: !live }, async () => {
  const paths: string[] = []
  for (let index = 0; index < MAX_FILES + 3; index++) paths.push(touch(join(SANDBOX, `f${String(index).padStart(3, '0')}.txt`)))
  put(...paths)
  const report = await read()
  assert.equal(report.files.length, MAX_FILES)
  assert.deepEqual(report.files, paths.slice(0, MAX_FILES))
  assert.equal(report.fileCount, MAX_FILES + 3)
})

test('HTML is reported with its length, next to the plain text it ships with', { skip: !live }, async () => {
  const html = '<h1>标题</h1><p>Hello <b>world</b></p>'
  put(`html:${html}`)
  const report = await read()
  assert.equal(report.hasHtml, true)
  assert.equal(report.htmlLength, html.length)
  assert.equal(report.hasText, true)
  assert.equal(report.hasImage, false)
})

test('an image is reported with the size of its PNG, not of its TIFF', { skip: !live }, async () => {
  const png = join(SANDBOX, 'shot.png')
  const bytes = tinyPng()
  writeFileSync(png, bytes)
  put(`png:${png}`)
  const report = await read()
  assert.equal(report.hasImage, true)
  assert.equal(report.imageBytes, bytes.length)
  assert.deepEqual(report.imageTypes, ['public.png', 'public.tiff'])
  assert.equal(report.hasHtml, false)
})

test('plain text is no file list, no HTML and no image', { skip: !live }, async () => {
  put('text:plain text, not a file')
  const report = await read()
  assert.deepEqual([report.files, report.fileCount, report.hasHtml, report.hasImage, report.imageBytes], [[], 0, false, false, null])
  assert.equal(report.hasText, true)
})

test('an empty pasteboard reads as empty everywhere', { skip: !live }, async () => {
  put()
  const report = await read()
  assert.deepEqual([report.files, report.fileCount, report.hasHtml, report.hasImage, report.imageBytes, report.hasText], [[], 0, false, false, null, false])
})

test('without the test variable the reader answers about the general pasteboard (shape only)', { skip: !live }, async () => {
  // Must not depend on what the user last copied.
  const report = await readClipboard(process.env)
  assert.equal(report.supported, true)
  assert.equal(typeof report.fileCount, 'number')
  assert.equal(report.files.length, Math.min(report.fileCount, MAX_FILES))
})
