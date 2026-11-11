// 0.3.0 整页粘贴只留正文: rule K (features → decision), extraction, safety gate v2, title, size limits.
// QA1 (rule K) QA2 QA3 QA4 of .long-loop qa.md. Fixtures are written for these tests (no third-party pages).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import Readability from '@mozilla/readability/Readability.js'

import {
  extractMain, GATE_V2, isWholePage, MAX_EXTRACT_DEPTH, midDeletion, normText, pageFeatures, conversionSource, prepareHtml, RULE_K, wholePageRule, type PageFeatures
} from '../../desktop/src/maincontent.ts'
import { htmlToMarkdown, MAX_HTML_BYTES, MAX_HTML_ELEMENTS, MAX_RAW_HTML_BYTES } from '../../desktop/src/convert.ts'

const parse = (html: string) => new JSDOM(html).window.document
const squeeze = (s: string | null | undefined) => (s || '').replace(/\s+/g, '')
const bytes = (s: string) => Buffer.byteLength(s, 'utf8')
const WHOLE = readFileSync(new URL('./fixtures/maincontent/whole-page.html', import.meta.url), 'utf8')
const x = (n: number, ch = 'x') => ch.repeat(n)

// ---- QA1: rule K, as features → decision (only RULE_K / pageFeatures / wholePageRule change with the rule) ----

const F = (over: Partial<PageFeatures>): PageFeatures => ({
  textChars: 5000, headShell: 0, headLink: 0, headShortLinks: 0, rootFirst: false, tailShell: 0, tailLink: 0, tailLegal: false, ...over
})

test('QA1 rule K: features → decision table', () => {
  const cases: [string, Partial<PageFeatures>, boolean][] = [
    ['chrome at both ends', { headShell: 0.5, tailShell: 0.5 }, true],
    ['site logo + 4 short links, copyright at the end', { rootFirst: true, headShortLinks: 4, tailLegal: true }, true],
    ['site logo + 3 short links', { rootFirst: true, headShortLinks: 3, tailShell: 1 }, false],
    ['4 short links but no site logo', { headShortLinks: 9, tailShell: 1 }, false],
    ['links at the start are not enough', { headLink: 0.9, tailShell: 1 }, false],
    ['link list at the end', { headShell: 1, tailLink: 0.3 }, true],
    ['only a copyright mark at the end', { headShell: 1, tailLegal: true }, true],
    ['only the start looks like chrome', { headShell: 1 }, false],
    ['only the end looks like chrome', { tailShell: 1, tailLink: 1, tailLegal: true }, false],
    ['exactly 1500 characters', { textChars: 1500, headShell: 1, tailShell: 1 }, true],
    ['1499 characters', { textChars: 1499, headShell: 1, tailShell: 1 }, false],
    ['shares exactly 0.3', { headShell: 0.3, tailShell: 0.3 }, true],
    ['head share 0.29', { headShell: 0.29, tailShell: 1 }, false],
    ['tail shares 0.29', { headShell: 1, tailShell: 0.29, tailLink: 0.29 }, false]
  ]
  for (const [name, over, want] of cases) assert.equal(wholePageRule(F(over)), want, name)
  assert.deepEqual([RULE_K.minChars, RULE_K.headWin, RULE_K.tailWin, RULE_K.headShell, RULE_K.tailShell, RULE_K.tailLink], [1500, 200, 300, 0.3, 0.3, 0.3])
  assert.deepEqual([RULE_K.rootLinkMaxAt, RULE_K.headShortLinks, RULE_K.shortLinkMax], [50, 4, 12])
})

const article = (n: number) => `<p>${x(n, 'b')}</p>`

test('QA1 chrome at both ends → whole page', () => {
  const doc = parse(`<nav>${x(100)}</nav>${article(1500)}<footer>${x(300, 'f')}</footer>`)
  assert.deepEqual(pageFeatures(doc), { textChars: 1900, headShell: 0.5, headLink: 0, headShortLinks: 0, rootFirst: false, tailShell: 1, tailLink: 0, tailLegal: false })
  assert.equal(isWholePage(doc), true)
})

test('QA1 a forum reply thread (comment-* / reply-* classes, no nav, header or footer) is not a whole page', () => {
  const reply = (i: number) => `<div class="comment-item reply-${i}"><div class="comment-header">用户${i} 2 小时前</div><div class="reply-body"><p>${x(120, 'r')}</p></div><div class="comment-footer"><a href="https://forum.test/r${i}">回复</a></div></div>`
  const doc = parse(`<div class="comment-list">${Array.from({ length: 16 }, (_, i) => reply(i)).join('')}</div>`)
  const f = pageFeatures(doc)
  assert.ok(f.textChars >= 1500)
  assert.deepEqual([f.headShell, f.tailShell], [0, 0])
  assert.equal(isWholePage(doc), false)
})

test('QA1 a <header> holding the <h1>, and header / footer inside <article>, are not chrome', () => {
  const h1Header = parse(`<header>${x(20)}<h1>${x(150, 't')}</h1></header>${article(1500)}<footer>${x(300, 'f')}</footer>`)
  assert.equal(pageFeatures(h1Header).headShell, 0)
  assert.equal(isWholePage(h1Header), false)
  const inArticle = parse(`<article><header>${x(150)}</header>${article(1500)}<footer>${x(300, 'f')}</footer></article>`)
  assert.deepEqual([pageFeatures(inArticle).headShell, pageFeatures(inArticle).tailShell], [0, 0])
  assert.equal(isWholePage(inArticle), false)
  const inMain = parse(`<main><header>${x(150)}</header>${article(1500)}</main><footer>${x(300, 'f')}</footer>`)
  assert.equal(pageFeatures(inMain).headShell, 0, 'inside <main> too')
})

test('QA1 the first link to the site root with ≥ 4 short links at the start passes the head', () => {
  const links = (n: number) => Array.from({ length: n }, (_, i) => `<a href="https://site.test/c${i}">栏目${i}</a>`).join(' ')
  const page = (n: number) => parse(`<div><a href="https://site.test/">站点</a> ${links(n)}</div>${article(1600)}<div class="site-footer">${x(300, 'f')}</div>`)
  const four = pageFeatures(page(3))
  assert.deepEqual([four.rootFirst, four.headShortLinks, four.headShell], [true, 4, 0], 'logo + 3 = 4 short links')
  assert.equal(isWholePage(page(3)), true)
  assert.deepEqual([pageFeatures(page(2)).headShortLinks, isWholePage(page(2))], [3, false])
  const notRoot = parse(`<div><a href="https://site.test/about">站点</a> ${links(5)}</div>${article(1600)}<div class="site-footer">${x(300, 'f')}</div>`)
  assert.deepEqual([pageFeatures(notRoot).rootFirst, isWholePage(notRoot)], [false, false])
})

test('QA1 an end with only a copyright mark passes the tail', () => {
  const doc = parse(`<nav>${x(100)}</nav>${article(1600)}<p>© 2026 Example Inc.</p>`)
  const f = pageFeatures(doc)
  assert.deepEqual([f.tailShell, f.tailLink, f.tailLegal], [0, 0, true])
  assert.equal(isWholePage(doc), true)
  assert.equal(isWholePage(parse(`<nav>${x(100)}</nav>${article(1600)}<p>备案号 京ICP备12345678号</p>`)), true)
})

test('QA1 exactly 1500 / 1499 visible characters, whitespace not counted', () => {
  const page = (body: number) => parse(`<nav>${x(100)}</nav>\n  <p>${x(body, 'b')}</p>\n  <footer>${x(300, 'f')}</footer>`)
  assert.equal(isWholePage(page(1100)), true)
  assert.equal(isWholePage(page(1099)), false)
})

test('QA1 a long text node across the tail window counts by its overlap, not its midpoint', () => {
  // total 2180; tail window [1880, 2181): 220 characters of the paragraph + the 80-character footer → 80/300
  const doc = parse(`<nav>${x(100)}</nav><p>${x(2000, 'b')}</p><footer>${x(80, 'f')}</footer>`)
  const f = pageFeatures(doc)
  assert.deepEqual([f.textChars, f.headShell, f.tailShell], [2180, 0.5, 0.27])
  assert.equal(isWholePage(doc), false, 'by midpoint the footer alone would fill the window')
  assert.equal(pageFeatures(parse(`<nav>${x(100)}</nav><p>${x(2000, 'b')}</p><footer>${x(90, 'f')}</footer>`)).tailShell, 0.3)
})

test('QA1 the whole-page fixture is a whole page', () => {
  assert.equal(isWholePage(parse(WHOLE)), true)
})

test('QA1 1000 nested levels return within a second (judging, and the whole entry point)', () => {
  const deep = `<nav>${x(150)}</nav>` + '<div>'.repeat(1000) + x(3000) + '</div>'.repeat(1000) + `<footer>${x(300)}</footer>`
  const doc = parse(deep)
  let t0 = performance.now()
  assert.equal(isWholePage(doc), true)
  assert.ok(performance.now() - t0 < 1000, `isWholePage ${performance.now() - t0} ms`)
  // Too deep for Readability to be quick (MAX_EXTRACT_DEPTH): converted as pasted, without running it.
  let ran = false
  t0 = performance.now()
  const res = prepareHtml(deep, { mainContent: true, parse }, { Readability: class { constructor() { ran = true } parse() { return null } } as never })
  assert.ok(performance.now() - t0 < 1000, `prepareHtml ${performance.now() - t0} ms`)
  assert.deepEqual([res.kind, (res as { judgedWhole: boolean }).judgedWhole, ran], ['part', true, false])
  const shallow = `<nav>${x(150)}</nav>` + '<div>'.repeat(MAX_EXTRACT_DEPTH - 3) + x(3000) + '</div>'.repeat(MAX_EXTRACT_DEPTH - 3) + `<footer>${x(300)}</footer>`
  prepareHtml(shallow, { mainContent: true, parse }, { Readability: class { constructor() { ran = true } parse() { return null } } as never })
  assert.equal(ran, true, 'at the depth limit Readability still runs')
})

// ---- QA2: extraction and safety gate v2 ----

/** The whole-page fixture with `block` placed between article paragraphs 4 and 5 (or elsewhere). */
const withBlock = (block: string, where = '<p>第五段MARKP5') => WHOLE.replace(where, block + where)
const sectionsText = (doc: Document, selector: string) => Array.from(doc.querySelectorAll(selector)).map(el => squeeze(el.textContent)).join('')

test('QA2 a whole page keeps the article; navigation, comments and footer go; removedChars counts them', () => {
  const doc = parse(WHOLE)
  const main = extractMain(doc)
  assert.ok(main)
  for (const mark of ['MARKP1', 'MARKP2', 'MARKP3', 'MARKP4', 'MARKP5', 'MARKP6', 'MARKP7', 'MARKP7B', 'MARKP7C', 'MARKP8']) assert.match(main.html, new RegExp(mark), mark)
  for (const mark of ['MARKNAV', 'MARKCOMMENT', 'MARKFOOTER']) assert.doesNotMatch(main.html, new RegExp(mark), mark)
  assert.equal(main.removedChars, sectionsText(doc, 'header, #comments, footer').length)
})

test('QA2 the gate stops the cleaning when a long article block in the middle was dropped', () => {
  // Readability drops `class="extra"` (its unlikely-candidate list); the gate's chrome words do not include it.
  const dropped = `<div class="extra"><p>${x(60, 'm')}</p></div>`
  assert.equal(extractMain(parse(withBlock(dropped))), null, '60 characters: stopped')
  assert.ok(extractMain(parse(withBlock(`<div class="extra"><p>${x(59, 'm')}</p></div>`))), '59 characters: not stopped')
})

test('QA2 a dropped chrome container or link list in the middle does not stop it', () => {
  assert.ok(extractMain(parse(withBlock(`<div class="newsletter extra"><p>${x(80, 'n')}</p></div>`))), 'newsletter container')
  // link share exactly 0.5 counts as a link list; just under 0.5 does not
  assert.ok(extractMain(parse(withBlock(`<div class="extra"><p><a href="/l">${x(40, 'l')}</a>${x(40, 'q')}</p></div>`))), 'links 0.5')
  assert.equal(extractMain(parse(withBlock(`<div class="extra"><p><a href="/l">${x(39, 'l')}</a>${x(41, 'q')}</p></div>`))), null, 'links under 0.5')
})

test('QA2 a dropped block before the first or after the last kept block does not stop it', () => {
  const block = `<div class="extra"><p>${x(120, 'o')}</p></div>`
  // The title is a kept block too, so «before» means before the title.
  assert.ok(extractMain(parse(withBlock(block, '<h1>示例文章标题'))), 'before the article')
  assert.ok(extractMain(parse(WHOLE.replace('</article>', block + '</article>'))), 'after the article')
})

test('QA2 midDeletion reports the dropped block (gate constants from eval.mjs)', () => {
  assert.deepEqual([GATE_V2.minDropped, GATE_V2.minAnchor, GATE_V2.prefix, GATE_V2.linkShare], [60, 15, 400, 0.5])
  const doc = parse(`<p>${x(20, 'a')}</p><p>${x(70, 'b')}</p><p>${x(20, 'c')}</p>`)
  assert.equal(midDeletion(doc, `${x(20, 'a')}\n\n${x(20, 'c')}`), x(70, 'b'))
  assert.equal(midDeletion(doc, `${x(20, 'a')}\n\n${x(70, 'b')}\n\n${x(20, 'c')}`), null)
  // a block over 400 characters is matched by its first 400
  const long = parse(`<p>${x(20, 'a')}</p><p>${x(450, 'b')}</p><p>${x(20, 'c')}</p>`)
  assert.equal(midDeletion(long, `${x(20, 'a')} ${x(400, 'b')} ${x(20, 'c')}`), null)
})

test('QA2 normText: link targets, image slots, Markdown punctuation and whitespace go; malformed input ends', () => {
  assert.equal(normText('## A [link](https://x.test/a "t") **b** ![i](</p q>) 1 c​'), 'alinkbic')
  for (const s of ['](' + '\\'.repeat(5000), '](' + '<'.repeat(5000), '[' + '](('.repeat(3000), ']("' + '\\"'.repeat(3000)]) {
    const t0 = performance.now()
    normText(s)
    assert.ok(performance.now() - t0 < 500, 'linear on malformed input')
  }
})

test('QA2 Readability returning null, throwing or finding nothing → null; the input document is not changed', () => {
  const doc = parse(WHOLE)
  const before = doc.documentElement.outerHTML
  assert.equal(extractMain(doc, { Readability: class { parse() { return null } } as never }), null)
  assert.equal(extractMain(doc, { Readability: class { parse(): never { throw new Error('boom') } } as never }), null)
  assert.equal(extractMain(doc, { Readability: class { constructor() { throw new Error('ctor') } parse() { return null } } as never }), null)
  const empty = (doc2: Document) => { const el = doc2.createElement('div'); el.innerHTML = '<p>  </p>'; return el }
  assert.equal(extractMain(doc, { Readability: class { d: Document; constructor(d: Document) { this.d = d } parse() { return { content: empty(this.d) } } } as never }), null)
  assert.ok(extractMain(doc))
  assert.equal(doc.documentElement.outerHTML, before)
})

// ---- QA3: title ----

test('QA3 the page\'s first <h1> heads the article when the article has no title; never twice', () => {
  // The fixture's title is inside <article>: Readability keeps it as an <h2> (no <h1> left), so the page's
  // <h1> heads the article and the demoted copy goes (review conform B3).
  const kept = extractMain(parse(WHOLE))!
  assert.ok(kept.html.startsWith('<h1>示例文章标题：在本机抽取网页正文</h1>'), kept.html.slice(0, 80))
  assert.equal(kept.doc.querySelectorAll('h1').length, 1)
  assert.equal((kept.html.match(/示例文章标题/g) ?? []).length, 1, 'the title once')
  assert.equal(kept.doc.querySelector('h2'), null, 'no <h2> copy of it')
  // Title outside the article (in the site header): Readability drops it, so it goes in first.
  const outside = WHOLE.replace('<h1>示例文章标题：在本机抽取网页正文</h1>', '').replace('<header class="site-header">', '<header class="site-header"><h1>外面的标题TITLEOUT</h1>')
  const main = extractMain(parse(outside))!
  assert.ok(main.html.startsWith('<h1>外面的标题TITLEOUT</h1>'), main.html.slice(0, 80))
  // An empty first <h1> is skipped for the next one.
  const twoH1 = outside.replace('<header class="site-header">', '<header class="site-header"><h1> </h1>')
  assert.ok(extractMain(parse(twoH1))!.html.startsWith('<h1>外面的标题TITLEOUT</h1>'))
})

// ---- QA4: size limits (UTF-8, strictly greater refuses) ----

/** Pads `html` with a comment of Chinese characters (3 bytes each) to exactly `size` bytes. */
function padTo(html: string, size: number): string {
  const room = size - bytes(html) - bytes('<!---->')
  assert.ok(room >= 0)
  return html + `<!--${'中'.repeat(Math.floor(room / 3))}${'a'.repeat(room % 3)}-->`
}
const spyParse = () => {
  const calls: string[] = []
  return { calls, parse: (h: string) => { calls.push(h); return parse(h) } }
}
/** A Readability stand-in that "extracts" exactly `inner`, so the article's size can be set to the byte. */
const fixedReader = (inner: string) => class {
  d: Document
  constructor(d: Document) { this.d = d }
  parse() { const el = this.d.createElement('div'); el.innerHTML = inner; return { content: el } }
}
const ARTICLE_PS = Array.from(WHOLE.matchAll(/<p>第[^<]*<\/p>/g)).map(m => m[0]).join('')

test('QA4 raw 2 MB: exactly 2 MB is judged, one byte more is refused without parsing or Readability', () => {
  const at = padTo(WHOLE, MAX_RAW_HTML_BYTES)
  assert.equal(bytes(at), MAX_RAW_HTML_BYTES)
  assert.equal(prepareHtml(at, { mainContent: true, parse }).kind, 'whole')
  const spy = spyParse()
  let readabilityRan = false
  const over = padTo(WHOLE, MAX_RAW_HTML_BYTES + 1)
  const res = prepareHtml(over, { mainContent: true, parse: spy.parse }, { Readability: class { constructor() { readabilityRan = true } parse() { return null } } as never })
  assert.equal(res.kind, 'tooBig')
  assert.deepEqual(spy.calls, [], 'not parsed')
  assert.equal(readabilityRan, false)
})

test('QA4 converted target 512 KB: exactly 512 KB passes, one byte more is refused (whole page and partial)', () => {
  const inner = (size: number) => {
    const head = `<h1>T</h1>${ARTICLE_PS}<p>`
    const room = size - bytes(head) - bytes('</p>')
    return head + '中'.repeat(Math.floor(room / 3)) + 'a'.repeat(room % 3) + '</p>'
  }
  const page = padTo(WHOLE, 600 * 1024)
  const atLimit = prepareHtml(page, { mainContent: true, parse }, { Readability: fixedReader(inner(MAX_HTML_BYTES)) as never })
  assert.equal(atLimit.kind, 'whole')
  assert.equal(bytes((atLimit as { target: string }).target), MAX_HTML_BYTES)
  assert.equal(prepareHtml(page, { mainContent: true, parse }, { Readability: fixedReader(inner(MAX_HTML_BYTES + 1)) as never }).kind, 'tooBig')
  const partial = (size: number) => padTo(ARTICLE_PS, size)
  assert.equal(prepareHtml(partial(MAX_HTML_BYTES), { mainContent: true, parse }).kind, 'part')
  assert.equal(prepareHtml(partial(MAX_HTML_BYTES + 1), { mainContent: true, parse }).kind, 'tooBig')
})

test('QA4 20000 elements: exactly 20000 passes, 20001 is refused (whole page article and partial)', () => {
  // A parsed document adds html, head and body.
  const spans = (n: number) => `<div>${'<i>.</i>'.repeat(n - 1)}</div>`
  const page = WHOLE
  const article = (elements: number) => `<h1>T</h1>${ARTICLE_PS}${spans(elements - 3 - 1 - (ARTICLE_PS.match(/<p>/g) ?? []).length)}`
  const at = prepareHtml(page, { mainContent: true, parse }, { Readability: fixedReader(article(MAX_HTML_ELEMENTS)) as never })
  assert.equal(at.kind, 'whole')
  assert.equal((at as { article: Document }).article.getElementsByTagName('*').length, MAX_HTML_ELEMENTS)
  assert.equal(prepareHtml(page, { mainContent: true, parse }, { Readability: fixedReader(article(MAX_HTML_ELEMENTS + 1)) as never }).kind, 'tooBig')
  const partial = (elements: number) => `<p>${x(30)}</p>${spans(elements - 3 - 1)}`
  assert.equal(prepareHtml(partial(MAX_HTML_ELEMENTS), { mainContent: true, parse }).kind, 'part')
  assert.equal(prepareHtml(partial(MAX_HTML_ELEMENTS + 1), { mainContent: true, parse }).kind, 'tooBig')
})

test('QA4 a 600 KB whole page converts its article; a 600 KB partial selection is refused as in 0.2.1', () => {
  const big = WHOLE.replace('</section>', `${'<div class="comment"><p>读者留言MARKCOMMENT，内容很长很长。</p></div>'.repeat(9000)}</section>`)
  assert.ok(bytes(big) > 600 * 1024 && bytes(big) < MAX_RAW_HTML_BYTES, String(bytes(big)))
  const res = prepareHtml(big, { mainContent: true, parse })
  assert.equal(res.kind, 'whole')
  assert.ok(bytes((res as { target: string }).target) < MAX_HTML_BYTES)
  assert.equal((res as { full: string }).full, big)
  assert.equal(prepareHtml(padTo(ARTICLE_PS, 600 * 1024), { mainContent: true, parse }).kind, 'tooBig')
})

test('QA4 whole page the gate stopped, over 512 KB → refused; the setting off → 0.2.1 limits on the paste', () => {
  const gated = padTo(withBlock(`<div class="extra"><p>${x(80, 'm')}</p></div>`), 600 * 1024)
  assert.equal(prepareHtml(gated, { mainContent: true, parse }).kind, 'tooBig')
  const res = prepareHtml(withBlock(`<div class="extra"><p>${x(80, 'm')}</p></div>`), { mainContent: true, parse })
  assert.deepEqual([res.kind, (res as { judgedWhole: boolean }).judgedWhole], ['part', true])
  // Off: rule K never runs; a 600 KB whole page is too big before parsing, like 0.2.1.
  const spy = spyParse()
  assert.equal(prepareHtml(padTo(WHOLE, 600 * 1024), { mainContent: false, parse: spy.parse }).kind, 'tooBig')
  assert.deepEqual(spy.calls, [])
  const off = prepareHtml(WHOLE, { mainContent: false, parse })
  assert.deepEqual([off.kind, (off as { target: string }).target], ['part', WHOLE])
})

test('QA16 more than 20000 elements is too big before rule K and Readability (whole page or not); exactly 20000 is judged', () => {
  // A parsed document adds html, head and body; the fixture's own elements count too.
  const own = parse(WHOLE).getElementsByTagName('*').length
  const page = (n: number) => WHOLE.replace('</footer>', `<div class="footer-links">${'<span>.</span>'.repeat(n - own - 1)}</div></footer>`)
  assert.equal(parse(page(MAX_HTML_ELEMENTS)).getElementsByTagName('*').length, MAX_HTML_ELEMENTS)
  assert.equal(prepareHtml(page(MAX_HTML_ELEMENTS), { mainContent: true, parse }).kind, 'whole')
  let readabilityRan = false
  const res = prepareHtml(page(MAX_HTML_ELEMENTS + 1), { mainContent: true, parse }, { Readability: class { constructor() { readabilityRan = true } parse() { return null } } as never })
  assert.equal(res.kind, 'tooBig')
  assert.equal(readabilityRan, false, 'Readability never runs')
  // Every accepted page can be restored in full (U-DEC-3 as narrowed by QA16).
  assert.equal((prepareHtml(WHOLE, { mainContent: true, parse }) as { fullRestorable: boolean }).fullRestorable, true)
})

test('QA16 Readability is told the same element limit (maxElemsToParse)', () => {
  let options: Record<string, unknown> = {}
  prepareHtml(WHOLE, { mainContent: true, parse }, { Readability: class { constructor(_d: Document, o: Record<string, unknown>) { options = o } parse() { return null } } as never })
  assert.equal(options.maxElemsToParse, MAX_HTML_ELEMENTS)
})

// ---- QA14: one parse per paste; Readability works on a copy ----

test('QA14 a paste is parsed once (whole page and partial selection); the article document is not a second parse', () => {
  const whole = spyParse()
  const res = prepareHtml(WHOLE, { mainContent: true, parse: whole.parse })
  assert.equal(res.kind, 'whole')
  assert.equal(whole.calls.length, 1, 'whole page: judged, extracted and size-checked on one parse')
  // The article document the paste decision reads holds exactly the article HTML, with no parse of its own.
  const doc = (res as { article: Document }).article
  assert.equal(doc.body.innerHTML, (res as { target: string }).target)
  assert.equal(doc.head.childNodes.length, 0)
  const part = spyParse()
  assert.equal(prepareHtml(ARTICLE_PS, { mainContent: true, parse: part.parse }).kind, 'part')
  assert.equal(part.calls.length, 1, 'partial selection: one parse')
})

// ---- QA14: what the converter gets (orchestrator ruling 2026-11-11 21:4x) ----

test('QA14 a whole page converts its parsed article; a partial selection, the setting off and a page the gate stopped convert the HTML string, as in 0.2.1', () => {
  const whole = prepareHtml(WHOLE, { mainContent: true, parse })
  assert.equal(whole.kind, 'whole')
  assert.equal(conversionSource(whole as never), (whole as { article: Document }).article.body)
  const gated = withBlock(`<div class="extra"><p>${x(80, 'm')}</p></div>`)
  const cases: [string, boolean][] = [[ARTICLE_PS, true], [WHOLE, false], [gated, true], ['<b>前文</b><textarea>后文', true]]
  for (const [html, mainContent] of cases) {
    const p = prepareHtml(html, { mainContent, parse })
    assert.equal(p.kind, 'part')
    assert.equal(conversionSource(p as never), html, 'the string as pasted, byte for byte')
  }
})

// ---- QA17 QA18 QA14: inputs that made the paste handler freeze (security review F1–F3) ----

/** eval.mjs's normText, verbatim: the reference the linear rewrite must match. */
const normTextRegex = (s: string) => (s || '').replace(/\]\((?:<[^>]*>|(?:\\.|[^)\s\\])*)(?:\s+"(?:\\.|[^"\\])*")?\)/g, '').replace(/[\ue000-\ue001]\d*/g, '')
  .replace(/[\\*_`#>\[\]|!~\-\u200b\u2060\ufeff]/g, '').replace(/\s+/g, '').toLowerCase()

test('QA17 normText gives what the eval.mjs regex gives (fixed cases and 20000 random strings)', () => {
  const fixed = ['[a](https://x.test/a)', '[a](<b c>) d', '[a](b "t\\"x") e', '[a](b\\)c) f', '[a](b\n"t")', '[a](b \n "t")g', '](', ']()',
    '](<>)', '](<a>"t")', '](< "t")', '](a\\', '](a\\\n)', '[x](y)[z](w)', ']](a)', '](a "b" )', '](a"b")', '](\u2028)', '](a\u00a0"t")']
  for (const s of fixed) assert.equal(normText(s), normTextRegex(s), JSON.stringify(s))
  const alphabet = [']', '(', ')', '<', '>', '"', '\\', ' ', '\n', 'a', 'b', '](', '\u2028', '\u00a0']
  let seed = 7
  const rand = (k: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k }
  for (let i = 0; i < 20000; i++) {
    let s = ''
    for (let j = rand(24); j > 0; j--) s += alphabet[rand(alphabet.length)]
    assert.equal(normText(s), normTextRegex(s), JSON.stringify(s))
  }
})

test('QA17 normText is linear: \'](\' × 1e6 and \'a](\' × 5e5 each return within 2 s in Node (chromium.mjs: ≤ 100 ms each)', () => {
  // The eval.mjs regex did not finish these in 300 s; the 100 ms budget is judged in Chrome (qa.md rulings).
  for (const s of [']('.repeat(1e6), 'a]('.repeat(5e5)]) {
    const t0 = performance.now()
    normText(s)
    const ms = performance.now() - t0
    assert.ok(ms < 2000, `${ms.toFixed(0)} ms for ${s.slice(0, 6)}… × ${s.length}`)
  }
})

test('QA18 srcset is dropped before Readability; the converter never read it, so the Markdown is the same', () => {
  const img = (srcset: string) => `<p>文字<img src="https://e.test/a.png" alt="图"${srcset}>后文</p>`
  assert.equal(htmlToMarkdown(img(' srcset="https://e.test/a-2x.png 2x, https://e.test/a-3x.png 3x"')), htmlToMarkdown(img('')))
  const withSrcset = WHOLE.replace('<img src="https://example.test/img/figure.png"', '<img srcset="https://example.test/img/figure-2x.png 2x" src="https://example.test/img/figure.png"')
  assert.notEqual(withSrcset, WHOLE)
  const a = prepareHtml(withSrcset, { mainContent: true, parse }) as { kind: string; target: string; article: Document }
  const b = prepareHtml(WHOLE, { mainContent: true, parse }) as { kind: string; target: string }
  assert.equal(a.kind, 'whole')
  assert.equal(a.article.querySelector('[srcset]'), null)
  assert.equal(htmlToMarkdown(a.target), htmlToMarkdown(b.target))
})

/** The three inputs of the security review, as whole pages (the same as docs/bench-main-content/lib.mjs). */
const adversarial = {
  // F1: a long run with no spaces and no ')', full of '](' — 90 000 bytes in the article.
  linkRun: WHOLE.replace('<p>第五段MARKP5', `<p>${'a]('.repeat(30000)}</p><p>第五段MARKP5`),
  // F2: 2 050 020 bytes, 256 000 <p>.
  manyElements: '<p>x</p>'.repeat(256252) + '<br>',
  // F3: an article image whose srcset is 80 000 characters without a space, then ' b'.
  srcset: WHOLE.replace('<img src="https://example.test/img/figure.png"', `<img src="https://example.test/img/figure.png" srcset="${'a'.repeat(80000)} b"`)
}

/** Node + jsdom only guards against a regression (the old code took 10–36 s on these); the time budgets
 *  (≤ 500 ms each, the refusal ≤ 100 ms) are judged in Chrome by chromium.mjs (qa.md rulings). */
const NODE_GUARD_MS = 2000

test('QA14 the security review\'s inputs: each prepareHtml (the parse aside) ≤ 2 s in Node; 256 000 elements are refused before rule K and Readability', () => {
  assert.equal(bytes(adversarial.manyElements), 2050020)
  for (const [name, html] of Object.entries(adversarial)) {
    const doc = parse(html) // jsdom's parse is not what is timed (Chrome: chromium.mjs times all of it)
    // Rule K walks the page with a TreeWalker (pageFeatures); Readability is constructed per extraction.
    let walked = 0
    const createTreeWalker = doc.createTreeWalker.bind(doc)
    doc.createTreeWalker = ((...args: Parameters<Document['createTreeWalker']>) => { walked++; return createTreeWalker(...args) }) as Document['createTreeWalker']
    let readabilityRan = 0
    class SpyReadability extends (Readability as unknown as new (d: Document, o?: unknown) => { parse(): unknown }) {
      constructor(d: Document, o?: unknown) { super(d, o); readabilityRan++ }
    }
    const t0 = performance.now()
    const res = prepareHtml(html, { mainContent: true, parse: () => doc }, { Readability: SpyReadability as never })
    const ms = performance.now() - t0
    assert.ok(ms <= NODE_GUARD_MS, `${name}: ${ms.toFixed(0)} ms`)
    if (name === 'manyElements') {
      assert.deepEqual([res.kind, walked, readabilityRan], ['tooBig', 0, 0], 'refused before rule K and Readability')
    } else {
      assert.deepEqual([res.kind, walked > 0, readabilityRan], ['whole', true, 1], name)
    }
  }
})

test('QA18 an image Readability makes lazy-load from another attribute does not bring the srcset back', () => {
  // Readability copies an attribute that looks like a srcset («x.jpg 1…») into srcset on a lazy image.
  const html = WHOLE.replace('<img src="https://example.test/img/figure.png"', `<img class="lazy" data-lazy="x.jpg 1${'a'.repeat(80000)} b"`)
  const doc = parse(html)
  const t0 = performance.now()
  prepareHtml(html, { mainContent: true, parse: () => doc })
  const ms = performance.now() - t0
  assert.ok(ms <= NODE_GUARD_MS, `${ms.toFixed(0)} ms (the old code: 9.6 s; chromium.mjs judges ≤ 500 ms)`)
})
