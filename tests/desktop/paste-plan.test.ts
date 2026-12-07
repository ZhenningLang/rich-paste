// 统一契约 v0 (rich-paste-backlog.md「统一契约」): 剪贴板里是什么 → 贴成什么. One group per row of the
// contract table, then the bracketed-paste rule and the options. planPaste is pure: nothing here reads a
// clipboard or writes a file.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { JSDOM } from 'jsdom'

import { htmlToMarkdown } from '../../core/convert.ts'
import { setLocale } from '../../core/i18n.ts'
import { conversionSource, prepareHtml } from '../../core/maincontent.ts'
import { markerFor } from '../../core/markers.ts'
import { LONG_TEXT_BYTES, planPaste, shellQuote, type ClipboardContents, type PastePlanOptions, type PasteStyle } from '../../core/paste-plan.ts'

setLocale('en') // labels the conversion writes are compared with the converter's own, never spelled out

const parse = (html: string) => new JSDOM(html).window.document
const SAVE_DIR = '/Users/me/.cache/rich-paste'
const STYLES: PasteStyle[] = ['terminal', 'markdown']
const plan = (clipboard: ClipboardContents, style: PasteStyle, extra: Partial<PastePlanOptions> = {}) =>
  planPaste(clipboard, { style, saveDir: SAVE_DIR, parse, ...extra })
const KB = 1024
const x = (bytes: number) => 'x'.repeat(bytes)
const WHOLE = readFileSync(new URL('./fixtures/maincontent/whole-page.html', import.meta.url), 'utf8')
const hasLineBreak = (text: string) => /[\r\n]/.test(text)
/** The 16 hex digits in the name of a saved paste ('paste-<digits>.txt'); '' when it is not such a name. */
const digestOf = (name: string) => /^paste-([0-9a-f]{16})\.txt$/.exec(name)?.[1] ?? ''

describe('contract: 1 个文件或文件夹 (one file or folder)', () => {
  test("terminal: the path, bare when the shell needs no quotes; the file name Finder also puts there as text is not what is pasted", () => {
    for (const path of ['/Users/me/notes/a.txt', '/Users/me/Projects/', '/a.b/c-d_e,f:g@h%i=j+k.txt']) {
      assert.deepEqual(plan({ files: [path], text: 'a.txt' }, 'terminal'), { kind: 'file', text: path, multiline: false, save: null }, path)
    }
  })

  test('terminal: single-quoted when needed, by the rule paw quotes with for tmux (shell_quote)', () => {
    const cases: [string, string][] = [
      ['/Users/me/notes/a b.txt', "'/Users/me/notes/a b.txt'"],
      ['/Users/me/项目/说明.md', "'/Users/me/项目/说明.md'"],
      ["/Users/me/it's.md", "'/Users/me/it'\\''s.md'"],
      ['/Users/me/$HOME.txt', "'/Users/me/$HOME.txt'"],
      ['/Users/me/*.txt', "'/Users/me/*.txt'"],
      ['/Users/me/~notes.txt', "'/Users/me/~notes.txt'"],
      ['relative.txt', "'relative.txt'"]
    ]
    for (const [path, quoted] of cases) {
      assert.equal(shellQuote(path), quoted, path)
      assert.equal(plan({ files: [path] }, 'terminal').text, quoted, path)
    }
  })

  test('markdown: [name](path), sanitised the way an image marker is (markerFor)', () => {
    assert.deepEqual(plan({ files: ['/Users/me/notes/a.txt'], text: 'a.txt' }, 'markdown'),
      { kind: 'file', text: '[a.txt](/Users/me/notes/a.txt)', multiline: false, save: null })
    assert.equal(plan({ files: ['/Users/me/Projects/ssh heavy/'] }, 'markdown').text, '[ssh heavy](/Users/me/Projects/ssh%20heavy/)')
    const odd = '/Users/me/a (b) [c].txt'
    assert.equal(plan({ files: [odd] }, 'markdown').text, markerFor('a (b) c .txt', odd).slice(1))
  })

  test('a Finder copy also puts the file icon on the clipboard as a picture: the path still wins', () => {
    assert.equal(plan({ files: ['/Users/me/a.png'], image: { path: '/tmp/icon.png' } }, 'markdown').kind, 'file')
  })

  test('blank entries are not files', () => {
    assert.equal(plan({ files: ['', '  ', '/Users/me/a.txt'] }, 'terminal').text, '/Users/me/a.txt')
    assert.equal(plan({ files: [''] }, 'terminal').kind, 'empty')
  })
})

describe('contract: 多个文件或文件夹 (several files or folders)', () => {
  const files = ['/Users/me/b.txt', '/Users/me/Projects/ssh heavy/', '/Users/me/a.png']
  const LIST = '- /Users/me/b.txt\n- /Users/me/Projects/ssh heavy/\n- /Users/me/a.png'

  test('a Markdown list, one path per line, a folder ending with a slash: the same in both styles', () => {
    for (const style of STYLES) {
      assert.deepEqual(plan({ files, text: 'b.txt' }, style), { kind: 'file-list', text: LIST, multiline: true, save: null }, style)
    }
  })

  test('paths in the list are written as they are: no shell quotes, nothing encoded', () => {
    assert.equal(plan({ files: ["/Users/me/it's.txt", '/Users/me/$x/'] }, 'terminal').text, "- /Users/me/it's.txt\n- /Users/me/$x/")
  })
})

describe('contract: 图片 (a screenshot, a copied picture)', () => {
  const image = { path: '/Users/me/.cache/rich-paste/shot.png', name: '截图 1' }

  test('the host has saved it already: the default is ![name](path) in both styles, with nothing left to save', () => {
    for (const style of STYLES) {
      assert.deepEqual(plan({ image, text: 'https://x.test/shot.png' }, style),
        { kind: 'image', text: '![截图 1](/Users/me/.cache/rich-paste/shot.png)', multiline: false, save: null }, style)
    }
  })

  test("imageFormat '{path}' pastes the path alone: what paw pastes today, until the default is switched everywhere", () => {
    assert.deepEqual(plan({ image }, 'terminal', { imageFormat: '{path}' }), { kind: 'image', text: image.path, multiline: false, save: null })
  })

  test("a template takes paw's placeholders too; without a name the file's own is used; anything else stays", () => {
    assert.equal(plan({ image }, 'terminal', { imageFormat: '{dir} {filename} {name}' }).text, '/Users/me/.cache/rich-paste shot.png 截图 1')
    assert.equal(plan({ image: { path: '/shot.png' } }, 'markdown', { imageFormat: '<{name}|{filename}|{dir}|{unknown}>' }).text, '<shot.png|shot.png|/|{unknown}>')
  })

  test('a path with spaces: percent-encoded in the Markdown form, as it is in a template', () => {
    const spaced = { path: '/Users/me/My Cache/shot 1.png', name: 'shot' }
    assert.equal(plan({ image: spaced }, 'markdown').text, '![shot](/Users/me/My%20Cache/shot%201.png)')
    assert.equal(plan({ image: spaced }, 'terminal', { imageFormat: '{path}' }).text, '/Users/me/My Cache/shot 1.png')
  })
})

describe('contract: 网页片段 (a web fragment, with HTML)', () => {
  const FRAGMENT = '<h2>标题</h2><p>见 <a href="https://example.com/docs">文档</a>。</p>'
  const MARKDOWN = '## 标题\n\n见 [文档](https://example.com/docs)。'

  test('Markdown, the same in both styles; the plain-text flavour is not what is pasted', () => {
    for (const style of STYLES) {
      assert.deepEqual(plan({ html: FRAGMENT, text: '标题\n见 文档。' }, style), { kind: 'html', text: MARKDOWN, multiline: true, save: null }, style)
    }
  })

  test("rich-paste's conversion rules and nothing new: the plan is what htmlToMarkdown gives", () => {
    const table = '<table><tr><th>问题</th><th>处理</th></tr><tr><td>CI 红了</td><td>看日志</td></tr></table>'
    const code = '<h3>用法</h3><pre><code class="language-js">npm test</code></pre>'
    const picture = '<p>第一天。</p><img src="https://x.test/a.png" alt="图一"><p>第二天。</p>'
    for (const html of [table, code, picture, FRAGMENT]) assert.equal(plan({ html }, 'terminal').text, htmlToMarkdown(html), html)
    // An image nobody downloaded is a link that says so (convert.ts), not an image the model would think it has.
    assert.equal(plan({ html: picture }, 'markdown').text, '第一天。\n\n[image download failed：图一](https://x.test/a.png)\n\n第二天。')
  })

  test('images the host downloaded are markers at their place (imageMap, as htmlToMarkdown takes it)', () => {
    const html = '<p>见 <img src="https://x.test/a.png" alt="图一">。</p>'
    const local = '/Users/me/.cache/rich-paste/a.png'
    const imageMap = { 'https://x.test/a.png': local }
    assert.equal(plan({ html }, 'terminal', { imageMap }).text, '见 ![图一](/Users/me/.cache/rich-paste/a.png)。')
    assert.equal(plan({ html }, 'terminal', { imageMap }).text, '见 ' + markerFor('图一', local) + '。')
  })

  test("over rich-paste's size limits: not converted, the plain text is pasted and the plan says why", () => {
    assert.deepEqual(plan({ html: '<p>' + x(600 * KB) + '</p>', text: 'the page as text' }, 'markdown'),
      { kind: 'html', text: 'the page as text', multiline: false, save: null, fallback: 'too-big' })
  })

  test('a copy of only what the converter drops would paste nothing: the plain text goes in', () => {
    assert.deepEqual(plan({ html: '<button>Copy</button>', text: 'Copy' }, 'terminal'),
      { kind: 'html', text: 'Copy', multiline: false, save: null, fallback: 'nothing-converted' })
  })
})

describe('contract: 整个网页 (a whole page)', () => {
  test('only the article: what the converter gives for the extracted article, in both styles', () => {
    const prepared = prepareHtml(WHOLE, { mainContent: true, parse })
    assert.equal(prepared.kind, 'whole', 'the fixture is a whole page by rule K')
    for (const style of STYLES) {
      const p = plan({ html: WHOLE, text: 'the whole page as text' }, style)
      assert.equal(p.kind, 'whole-page', style)
      assert.equal(p.text, htmlToMarkdown(conversionSource(prepared)), style)
      assert.ok(p.text.startsWith('# 示例文章标题：在本机抽取网页正文'), p.text.slice(0, 60))
      assert.ok(p.text.includes('第一段MARKP1'), 'the article is there')
      assert.ok(!p.text.includes('MARKNAV'), 'the site navigation is left out')
      assert.deepEqual([p.multiline, p.save], [true, null])
    }
  })
})

describe('contract: 很长的文字 (long text, at least 64 KB)', () => {
  test('the threshold is 64 KB of UTF-8; one byte less is pasted as it is', () => {
    assert.equal(LONG_TEXT_BYTES, 64 * KB)
    for (const style of STYLES) {
      assert.deepEqual(plan({ text: x(LONG_TEXT_BYTES - 1) }, style), { kind: 'text', text: x(LONG_TEXT_BYTES - 1), multiline: false, save: null }, style)
    }
  })

  test('Chinese counts by bytes, not characters: 21845 characters (65535 bytes) are short, 21846 are long', () => {
    assert.equal(plan({ text: '长'.repeat(21845) }, 'terminal').kind, 'text')
    assert.equal(plan({ text: '长'.repeat(21846) }, 'terminal').kind, 'long-text')
  })

  test('at the threshold a terminal gets the path of the file to save', () => {
    const text = x(LONG_TEXT_BYTES)
    const p = plan({ text }, 'terminal')
    assert.equal(p.kind, 'long-text')
    assert.deepEqual(p.save, { path: SAVE_DIR + '/' + p.save.name, name: p.save.name, content: text })
    assert.match(digestOf(p.save.name), /^[0-9a-f]{16}$/)
    assert.equal(p.text, p.save.path)
    assert.deepEqual([p.multiline, p.fallback], [false, undefined])
  })

  test('at the threshold a Markdown host gets [name](path) of that file', () => {
    const text = x(LONG_TEXT_BYTES)
    const p = plan({ text }, 'markdown')
    assert.equal(p.kind, 'long-text')
    assert.deepEqual(p.save, { path: SAVE_DIR + '/' + p.save.name, name: p.save.name, content: text })
    assert.equal(p.text, '[' + p.save.name + '](' + p.save.path + ')')
  })

  test('the core does not write the file: it says which one, with what content, and nothing appears on disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'rp-plan-'))
    try {
      const p = plan({ text: x(LONG_TEXT_BYTES) }, 'terminal', { saveDir: dir })
      assert.deepEqual(p.save, { path: join(dir, p.save.name), name: p.save.name, content: x(LONG_TEXT_BYTES) })
      assert.deepEqual(readdirSync(dir), [])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('the same text always gives the same file; another text gives another', () => {
    const first = plan({ text: x(LONG_TEXT_BYTES) + 'a' }, 'terminal').save
    assert.deepEqual(plan({ text: x(LONG_TEXT_BYTES) + 'a' }, 'markdown').save, first)
    assert.notEqual(plan({ text: x(LONG_TEXT_BYTES) + 'b' }, 'terminal').save.name, first.name)
    assert.equal(digestOf(first.name).length, 16)
  })

  test("a directory with a space in its name: quoted for a terminal, percent-encoded for Markdown; a trailing slash is fine", () => {
    const dir = '/Users/Zhenning Lang/cache'
    const t = plan({ text: x(LONG_TEXT_BYTES) }, 'terminal', { saveDir: dir + '/' })
    const m = plan({ text: x(LONG_TEXT_BYTES) }, 'markdown', { saveDir: dir })
    assert.equal(t.save.path, dir + '/' + t.save.name)
    assert.equal(t.text, "'" + t.save.path + "'")
    assert.equal(m.text, '[' + m.save.name + '](' + m.save.path.replace(/ /g, '%20') + ')')
  })

  test('longTextBytes is configurable; Infinity never saves', () => {
    assert.equal(plan({ text: x(100) }, 'terminal', { longTextBytes: 100 }).kind, 'long-text')
    assert.equal(plan({ text: x(99) }, 'terminal', { longTextBytes: 100 }).kind, 'text')
    assert.equal(plan({ text: x(LONG_TEXT_BYTES * 2) }, 'terminal', { longTextBytes: Infinity }).kind, 'text')
    assert.throws(() => plan({ text: 'x' }, 'terminal', { longTextBytes: 0 }), /longTextBytes/)
  })

  test('without an absolute saveDir there is no file to name: a TypeError, never a wrong paste', () => {
    const text = x(LONG_TEXT_BYTES)
    for (const saveDir of [undefined, '', 'cache', '~/.cache/rich-paste']) {
      assert.throws(() => planPaste({ text }, { style: 'terminal', saveDir } as PastePlanOptions), /saveDir/, String(saveDir))
    }
  })
})

describe('contract: 普通文字 (plain text)', () => {
  test('as it is, in both styles', () => {
    for (const text of ['hello', '  spaced  ', '价格 - 优惠 = 实付 #tag $HOME *src/', 'line 1\nline 2\r\nline 3\n']) {
      for (const style of STYLES) {
        assert.deepEqual(plan({ text }, style), { kind: 'text', text, multiline: hasLineBreak(text), save: null }, style + ' ' + JSON.stringify(text))
      }
    }
  })

  test('nothing on the clipboard: nothing to paste', () => {
    for (const style of STYLES) assert.deepEqual(plan({}, style), { kind: 'empty', text: '', multiline: false, save: null })
    assert.equal(plan({ text: '' }, 'markdown').kind, 'empty')
  })
})

describe('the rows are tried in order: files, image, html, text', () => {
  const all = { files: ['/Users/me/a.txt'], image: { path: '/tmp/icon.png' }, html: '<p>rich</p>', text: 'plain' }

  test('a Finder copy (icon as a picture, names as text) and a copied web picture (HTML beside it) still land on their row', () => {
    assert.equal(plan(all, 'markdown').kind, 'file')
    assert.equal(plan({ ...all, files: [] }, 'markdown').kind, 'image')
    assert.equal(plan({ ...all, files: [], image: undefined }, 'markdown').kind, 'html')
    assert.equal(plan({ ...all, files: [], image: undefined, html: '  ' }, 'markdown').kind, 'text')
  })
})

describe('带换行的内容在终端里必须走 bracketed paste (text with a line break goes through bracketed paste)', () => {
  test('multiline is set exactly when the text has a line break', () => {
    const plans = [
      plan({ files: ['/a.txt', '/b/'] }, 'terminal'),                                              // a file list
      plan({ html: WHOLE }, 'terminal'),                                                           // an article
      plan({ html: '<h2>标题</h2><p>正文</p>' }, 'terminal'),                                       // a fragment
      plan({ text: '第一行\n第二行' }, 'terminal'),                                                 // multi-line plain text
      plan({ files: ['/Users/me/a b.txt'], text: 'x' }, 'terminal'),                               // one quoted path
      plan({ image: { path: '/a b.png' } }, 'terminal', { imageFormat: '{path}' }),               // an image by template
      plan({ text: x(LONG_TEXT_BYTES) }, 'markdown'),                                              // [name](path) of a saved text
      plan({ files: ['/Users/me/a\nb.txt'] }, 'terminal'),
      plan({ files: ['/Users/me/a\nb.txt'] }, 'markdown')                                         // a line break in a path: kept by a terminal, encoded away by a Markdown link
    ]
    assert.deepEqual(plans.map(p => p.multiline), [true, true, true, true, false, false, false, true, false])
    for (const p of plans) assert.equal(p.multiline, hasLineBreak(p.text), p.text.slice(0, 40))
  })
})

describe('options', () => {
  test('an unknown style and a missing clipboard are refused', () => {
    assert.throws(() => planPaste({ text: 'x' }, { style: 'Terminal' as PasteStyle, saveDir: SAVE_DIR, parse }), /unknown style/)
    assert.throws(() => planPaste(null as never, { style: 'terminal', saveDir: SAVE_DIR }), /clipboard/)
  })

  test("HTML is parsed with the host's parser, once", () => {
    const seen: string[] = []
    const p = planPaste({ html: '<p>a</p>' }, { style: 'terminal', saveDir: SAVE_DIR, parse: html => { seen.push(html); return parse(html) } })
    assert.deepEqual([p.text, seen], ['a', ['<p>a</p>']])
  })

  test('in Node there is no DOMParser: HTML without options.parse is refused, saying what to pass', { skip: typeof DOMParser !== 'undefined' && 'this runtime has a DOMParser' }, () => {
    assert.throws(() => planPaste({ html: '<p>a</p>' }, { style: 'terminal', saveDir: SAVE_DIR }), /options\.parse/)
  })

  test("labels the conversion writes follow i18n.ts: the converter's own, in the active language", () => {
    const html = '<p>a <img src="https://x.test/a.png" alt="图"></p>'
    const english = 'a [image download failed：图](https://x.test/a.png)'
    assert.equal(plan({ html }, 'terminal').text, english)
    setLocale('zh')
    try {
      assert.equal(plan({ html }, 'terminal').text, htmlToMarkdown(html))
      assert.notEqual(plan({ html }, 'terminal').text, english)
    } finally {
      setLocale('en')
    }
  })

  test('planning changes nothing it was given', () => {
    const clipboard = { files: ['/Users/me/a b.txt', '/Users/me/dir/'], html: '<p>a</p>', text: 'line 1\nline 2' }
    const before = structuredClone(clipboard)
    for (const style of STYLES) {
      plan({ files: clipboard.files }, style)
      plan({ html: clipboard.html }, style)
      plan({ text: clipboard.text }, style)
    }
    assert.deepEqual(clipboard, before)
  })
})
