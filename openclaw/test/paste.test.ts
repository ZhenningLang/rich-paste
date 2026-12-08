// The paste operation's decisions and work against a fake osascript runner and a real temp directory.
// The contract rows are the core's (core/paste-plan.ts, tested at the repo root); here we pin what the
// OpenClaw backend adds: the gates, the saving, the locale, and the outcome shape the browser gets.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { deflateSync } from 'node:zlib'

import { PASTE_CONFIG_SCHEMA, resolvePasteConfig, runPaste, type PasteConfig } from '../src/paste.ts'
import type { PasteboardContents } from '../src/clipboard.ts'

const live = process.platform === 'darwin'
const ROOT = mkdtempSync(join(tmpdir(), 'rich-paste-paste-'))
after(() => rmSync(ROOT, { recursive: true, force: true }))

let seq = 0
const freshSaveDir = () => join(ROOT, `save-${seq++}`)
const config = (over: Partial<PasteConfig> = {}): PasteConfig => ({
  saveDir: freshSaveDir(),
  longTextBytes: 64 * 1024,
  imageFormat: 'markdown',
  allowRemoteBrowser: false,
  ...over
})

/** A fake osascript runner that prints the given clipboard contents as the lister's JSON line. */
const fakeRun = (contents: Partial<PasteboardContents>) => async () =>
  JSON.stringify({ total: 0, paths: [], html: null, htmlTruncated: false, text: null, image: null, ...contents })

const paste = (contents: Partial<PasteboardContents>, over: Partial<PasteConfig> = {}, input: { browserLocal?: boolean; locale?: string } = {}) =>
  runPaste(
    { browserLocal: input.browserLocal ?? true, locale: input.locale ?? 'en' },
    { config: config(over), sharedGateway: false, platform: 'darwin', run: fakeRun(contents) }
  )

/** A valid one-colour PNG, as the clipboard reader would have written it to a temp file. */
function tinyPng(width = 8, height = 8): Buffer {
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
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) raw.set([10, 120, 200], y * (width * 3 + 1) + 1 + x * 3)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/** Write a PNG to a temp file the way the lister does, and return the image reference. */
function tempImage(bytes: Buffer = tinyPng()) {
  const tempPath = join(ROOT, `img-temp-${seq++}.png`)
  writeFileSync(tempPath, bytes)
  return { tempPath, type: 'public.png', bytes: bytes.length }
}

// ---- config ----------------------------------------------------------------

test('config defaults: ~/.cache/rich-paste, 64 KB, markdown image, no remote browser', () => {
  const c = resolvePasteConfig(undefined, '/Users/me')
  assert.deepEqual(c, { saveDir: '/Users/me/.cache/rich-paste', longTextBytes: 65536, imageFormat: 'markdown', allowRemoteBrowser: false })
})

test('config: ~ expands, an absolute path is kept, a relative one falls back to the default', () => {
  assert.equal(resolvePasteConfig({ saveDir: '~/pastes' }, '/Users/me').saveDir, '/Users/me/pastes')
  assert.equal(resolvePasteConfig({ saveDir: '/srv/pastes' }, '/Users/me').saveDir, '/srv/pastes')
  assert.equal(resolvePasteConfig({ saveDir: 'relative/dir' }, '/Users/me').saveDir, '/Users/me/.cache/rich-paste')
  assert.equal(resolvePasteConfig({ saveDir: '' }, '/Users/me').saveDir, '/Users/me/.cache/rich-paste')
})

test('config: longTextBytes and imageFormat and allowRemoteBrowser, with sane fallbacks', () => {
  assert.equal(resolvePasteConfig({ longTextBytes: 1000 }, '/h').longTextBytes, 1000)
  assert.equal(resolvePasteConfig({ longTextBytes: 0 }, '/h').longTextBytes, 65536)
  assert.equal(resolvePasteConfig({ longTextBytes: -5 }, '/h').longTextBytes, 65536)
  assert.equal(resolvePasteConfig({ longTextBytes: 'big' }, '/h').longTextBytes, 65536)
  assert.equal(resolvePasteConfig({ imageFormat: '{path}' }, '/h').imageFormat, '{path}')
  assert.equal(resolvePasteConfig({ imageFormat: '  ' }, '/h').imageFormat, 'markdown')
  assert.equal(resolvePasteConfig({ allowRemoteBrowser: true }, '/h').allowRemoteBrowser, true)
  assert.equal(resolvePasteConfig({ allowRemoteBrowser: 'yes' }, '/h').allowRemoteBrowser, false)
})

test('the declared config schema lists exactly the keys resolvePasteConfig reads', () => {
  assert.deepEqual(Object.keys(PASTE_CONFIG_SCHEMA.properties).sort(), ['allowRemoteBrowser', 'imageFormat', 'longTextBytes', 'saveDir'])
  assert.equal(PASTE_CONFIG_SCHEMA.additionalProperties, false)
})

// ---- gates -----------------------------------------------------------------

test('away from macOS the operation refuses before reading anything', async () => {
  let calls = 0
  const outcome = await runPaste({ browserLocal: true, locale: 'en' }, {
    config: config(), sharedGateway: false, platform: 'linux',
    run: async () => { calls++; return '{}' }
  })
  assert.deepEqual(outcome, { ok: false, error: 'unsupported-platform' })
  assert.equal(calls, 0)
})

test('a shared Gateway is refused: the clipboard is not necessarily the caller\'s', async () => {
  const outcome = await runPaste({ browserLocal: true, locale: 'en' }, { config: config(), sharedGateway: true, platform: 'darwin', run: fakeRun({ text: 'x' }) })
  assert.deepEqual(outcome, { ok: false, error: 'shared-gateway' })
})

test('a non-local browser is refused unless the config allows it', async () => {
  const refused = await paste({ text: 'x' }, {}, { browserLocal: false })
  assert.deepEqual(refused, { ok: false, error: 'remote-gateway' })
  const allowed = await paste({ text: 'x' }, { allowRemoteBrowser: true }, { browserLocal: false })
  assert.equal(allowed.ok, true)
})

test('a failing reader becomes read-failed with one caller-safe line', async () => {
  const outcome = await runPaste({ browserLocal: true, locale: 'en' }, {
    config: config(), sharedGateway: false, platform: 'darwin',
    run: async () => { throw Object.assign(new Error('Command failed'), { code: 1, stderr: 'execution error: boom (-1743)\nmore' }) }
  })
  assert.equal(outcome.ok, false)
  if (!outcome.ok) {
    assert.equal(outcome.error, 'read-failed')
    assert.match(outcome.detail ?? '', /osascript failed \(1\): execution error: boom/)
    assert.ok(!outcome.detail!.includes('\n'), 'one line only')
  }
})

// ---- contract rows ---------------------------------------------------------

test('plain text is pasted as it is', async () => {
  const outcome = await paste({ text: 'hello world' })
  assert.deepEqual(outcome, { ok: true, kind: 'text', text: 'hello world', multiline: false, saved: [] })
})

test('an empty clipboard is empty-clipboard, not an empty proposal', async () => {
  assert.deepEqual(await paste({}), { ok: false, error: 'empty-clipboard' })
  assert.deepEqual(await paste({ text: '' }), { ok: false, error: 'empty-clipboard' })
})

test('one file becomes a Markdown link; the Finder file-name text is not what is pasted', async () => {
  const outcome = await paste({ paths: ['/Users/me/notes/a.txt'], total: 1, text: 'a.txt' })
  assert.equal(outcome.ok, true)
  if (outcome.ok) {
    assert.equal(outcome.kind, 'file')
    assert.equal(outcome.text, '[a.txt](/Users/me/notes/a.txt)')
    assert.deepEqual(outcome.saved, [])
  }
})

test('several files become a Markdown list, folders ending in /', async () => {
  const outcome = await paste({ paths: ['/Users/me/a.txt', '/Users/me/folder/'], total: 2 })
  assert.equal(outcome.ok, true)
  if (outcome.ok) {
    assert.equal(outcome.kind, 'file-list')
    assert.equal(outcome.text, '- /Users/me/a.txt\n- /Users/me/folder/')
    assert.equal(outcome.multiline, true)
  }
})

test('an HTML fragment becomes Markdown by the core\'s rules', async () => {
  const outcome = await paste({ html: '<h1>标题</h1><p>Hello <b>world</b></p>', text: '标题Hello world' })
  assert.equal(outcome.ok, true)
  if (outcome.ok) {
    assert.equal(outcome.kind, 'html')
    assert.equal(outcome.text, '# 标题\n\nHello **world**')
  }
})

test('a whole page keeps the article only (jsdom parity with the core)', { skip: !live }, async () => {
  const whole = readFileSync(new URL('../../tests/desktop/fixtures/maincontent/whole-page.html', import.meta.url), 'utf8')
  const outcome = await paste({ html: whole, text: 'plain' })
  assert.equal(outcome.ok, true)
  if (outcome.ok) assert.equal(outcome.kind, 'whole-page')
})

test('a clipboard image is saved under a content hash and pasted as ![name](path)', async () => {
  const bytes = tinyPng()
  const image = tempImage(bytes)
  const saveDir = freshSaveDir()
  const outcome = await paste({ image }, { saveDir })
  assert.equal(outcome.ok, true)
  if (outcome.ok) {
    assert.equal(outcome.kind, 'image')
    assert.equal(outcome.saved.length, 1)
    const saved = outcome.saved[0]
    assert.equal(saved.kind, 'image')
    assert.match(saved.name, /^img-[0-9a-f]{16}\.png$/)
    assert.equal(saved.path, join(saveDir, saved.name))
    assert.ok(existsSync(saved.path), 'the image was written')
    assert.deepEqual(readFileSync(saved.path), bytes)
    assert.equal(outcome.text, `![Image](${saved.path})`)
    assert.ok(!existsSync(image.tempPath), 'the temp file was consumed')
  }
})

test('the same image bytes land in the same file (dedup by hash)', async () => {
  const saveDir = freshSaveDir()
  const a = await paste({ image: tempImage() }, { saveDir })
  const b = await paste({ image: tempImage() }, { saveDir })
  assert.equal(a.ok && b.ok, true)
  if (a.ok && b.ok) assert.equal(a.saved[0].path, b.saved[0].path)
})

test('with files on the clipboard the image (a Finder icon) is neither saved nor pasted', async () => {
  const image = tempImage()
  const saveDir = freshSaveDir()
  const outcome = await paste({ paths: ['/Users/me/a.txt'], total: 1, image }, { saveDir })
  assert.equal(outcome.ok, true)
  if (outcome.ok) {
    assert.equal(outcome.kind, 'file')
    assert.deepEqual(outcome.saved, [])
    assert.ok(!existsSync(image.tempPath), 'the unused temp image is cleaned up')
    assert.ok(!existsSync(saveDir), 'nothing was saved')
  }
})

test('long text is saved to a file and its link pasted', async () => {
  const text = 'x'.repeat(70 * 1024)
  const saveDir = freshSaveDir()
  const outcome = await paste({ text }, { saveDir })
  assert.equal(outcome.ok, true)
  if (outcome.ok) {
    assert.equal(outcome.kind, 'long-text')
    assert.equal(outcome.saved.length, 1)
    const saved = outcome.saved[0]
    assert.equal(saved.kind, 'long-text')
    assert.match(saved.name, /^paste-[0-9a-f]{16}\.txt$/)
    assert.equal(readFileSync(saved.path, 'utf8'), text)
    assert.equal(outcome.text, `[${saved.name}](${saved.path})`)
  }
})

test('the long-text threshold is configurable', async () => {
  const text = 'y'.repeat(2000)
  const under = await paste({ text }, { longTextBytes: 64 * 1024 })
  assert.equal(under.ok && under.kind, 'text')
  const over = await paste({ text }, { longTextBytes: 1000 })
  assert.equal(over.ok && over.kind, 'long-text')
})

test('the image format is configurable ({path} pastes the bare path)', async () => {
  const outcome = await paste({ image: tempImage() }, { imageFormat: '{path}' })
  assert.equal(outcome.ok, true)
  if (outcome.ok) assert.equal(outcome.text, outcome.saved[0].path)
})

test('HTML over the stdout cap falls back to the plain text, marked too-big', async () => {
  const outcome = await paste({ htmlTruncated: true, text: 'the plain flavour' })
  assert.equal(outcome.ok, true)
  if (outcome.ok) {
    assert.equal(outcome.kind, 'text')
    assert.equal(outcome.text, 'the plain flavour')
    assert.equal(outcome.fallback, 'too-big')
  }
})

test('the core\'s labels follow the browser locale (zh image alt)', async () => {
  const zh = await paste({ image: tempImage() }, {}, { locale: 'zh-CN' })
  assert.equal(zh.ok, true)
  if (zh.ok) assert.match(zh.text, /^!\[图\]\(/)
  const en = await paste({ image: tempImage() }, {}, { locale: 'en' })
  assert.equal(en.ok, true)
  if (en.ok) assert.match(en.text, /^!\[Image\]\(/)
})

// ---- save failures ---------------------------------------------------------

test('an unusable save directory becomes save-failed, not a crash', async () => {
  // A saveDir that is an existing regular file: mkdir recursive refuses it.
  const block = join(ROOT, 'not-a-dir')
  writeFileSync(block, 'x')
  const image = await paste({ image: tempImage() }, { saveDir: block })
  assert.equal(image.ok, false)
  if (!image.ok) assert.equal(image.error, 'save-failed')
  const long = await paste({ text: 'z'.repeat(70 * 1024) }, { saveDir: block })
  assert.equal(long.ok, false)
  if (!long.ok) assert.equal(long.error, 'save-failed')
})