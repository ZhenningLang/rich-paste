// Whole-page pastes keep only the article (0.3.0, docs/specs/main-content/overview.md U-BEH-1/2/3/5).
// Pure functions over a parsed Document: the plugin parses with DOMParser, Node tests and the
// sample bench (docs/bench-main-content/run.mjs) with jsdom. Nothing here touches the network:
// the documents are inert and Readability only reads the DOM it is given (U-CTR-3).

// Readability.js alone: the package index also pulls in isProbablyReaderable, which is not used.
import Readability from '@mozilla/readability/Readability.js'

import { htmlToMarkdown, isTooLarge, MAX_HTML_ELEMENTS, rawTooLarge } from './convert.ts'

/** Visible characters, whitespace removed (spike classify.mjs `n`). */
const squeeze = (s: string | null | undefined) => (s || '').replace(/\s+/g, '')

// ---- rule K: is this paste a whole page? ----------------------------------------------------
// Ported unchanged from docs/bench-main-content/rule-k/rule.mjs (sha1 7057ecab; U-BEH-1, replaced rule I
// on 2026-11-11). Everything the rule decides with lives in RULE_K, pageFeatures() and wholePageRule():
// a new rule changes only those three.

export const RULE_K = Object.freeze({
  /** Visible characters (whitespace removed) a whole page has at least. */
  minChars: 1500,
  /** The first / last characters looked at (a Cmd+A copy starts at the site header, ends at the footer). */
  headWin: 200,
  tailWin: 300,
  /** Share of a window inside page chrome (head, tail), or inside links (tail), that marks that end. */
  headShell: 0.3,
  tailShell: 0.3,
  tailLink: 0.3,
  /** Site logo: the first link points at a site root and starts within this many characters... */
  rootLinkMaxAt: 50,
  /** ...and the head window has at least this many short links of 1..shortLinkMax characters. */
  headShortLinks: 4,
  shortLinkMax: 12,
  /** Class / id tokens that mark page chrome, at a token boundary (-, _, digit or edge)... */
  shellWords: /(?:^|[-_])(nav|navbar|navigation|menu|sidebar|side-bar|footer|header|masthead|breadcrumbs?|topbar|toolbar|copyright|cookie|banner)(?:[-_\d]|$)/i,
  /** ...unless the token starts with a content-area prefix ("comment-header", "post-footer"). */
  contentPrefix: /^(comments?|reply|replies|post|posts|entry|article|card|message|msg|topic|thread|story|answer|question|item|author|byline|media|figure|table|modal|dialog|popup|widget|cell|block|quote|code|review|discussion)[-_]/i,
  shellRoles: /^(navigation|banner|contentinfo|search)$/,
  /** A <header> / <footer> inside one of these is the article's own, not the page's. */
  sectioning: /^(ARTICLE|MAIN|SECTION|ASIDE|NAV)$/,
  /** Copyright / ICP marks: a tail with one is a page footer. */
  legal: /©|\(c\)\s*\d{4}|\bcopyright\b|all rights reserved|版权所有|ICP[备证]|公网安备/i,
  /** Not text the reader sees. */
  skip: /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/
})

/** What rule K looks at (rule.mjs `features`). Shares are rounded to two decimals. */
export interface PageFeatures {
  /** Visible characters of the paste, whitespace removed. */
  textChars: number
  headShell: number
  headLink: number
  headShortLinks: number
  /** The first link points at a site root and starts within `rootLinkMaxAt` characters. */
  rootFirst: boolean
  tailShell: number
  tailLink: number
  tailLegal: boolean
}

/** Rule K (rule.mjs `decide`): long enough, the start looks like a site header, the end like a footer. */
export function wholePageRule(f: PageFeatures): boolean {
  const r = RULE_K
  const headOK = f.headShell >= r.headShell || (f.rootFirst && f.headShortLinks >= r.headShortLinks)
  const tailOK = f.tailShell >= r.tailShell || f.tailLink >= r.tailLink || f.tailLegal
  return f.textChars >= r.minChars && headOK && tailOK
}

const classAndId = (el: Element) => (el.getAttribute('class') || '') + ' ' + (el.getAttribute('id') || '')
const visibleLength = (s: string | null | undefined) => squeeze(s).length

function classIsShell(el: Element): boolean {
  return classAndId(el).split(/\s+/).some(t => t && RULE_K.shellWords.test(t) && !RULE_K.contentPrefix.test(t))
}

function isRootHref(href: string | null): boolean {
  try {
    const u = new URL(href || '')
    return /^https?:$/.test(u.protocol) && /^\/?(index\.\w+)?$/.test(u.pathname) && !u.search
  } catch {
    return false
  }
}

interface Seg { at: number; len: number; shell: boolean; link: boolean; text: string }

export function pageFeatures(doc: Document): PageFeatures {
  const body = doc.body
  if (!body) return { textChars: 0, headShell: 0, headLink: 0, headShortLinks: 0, rootFirst: false, tailShell: 0, tailLink: 0, tailLegal: false }
  const memo = new Map<Element, boolean>()
  // Page chrome: <nav> or a chrome role; a <header>/<footer> outside article/main/section/aside/nav (a
  // <header> holding an <h1> is the article's); or a chrome class / id token. <aside> is not chrome.
  const shell = (el: Element | null): boolean => {
    if (!el || el === body || el.nodeType !== 1) return false
    const known = memo.get(el)
    if (known !== undefined) return known
    const tag = el.tagName.toUpperCase()
    const role = (el.getAttribute('role') || '').toLowerCase()
    let here = tag === 'NAV' || RULE_K.shellRoles.test(role)
    if (!here && (tag === 'HEADER' || tag === 'FOOTER')) {
      here = !(tag === 'HEADER' && el.querySelector('h1'))
      for (let q = el.parentElement; here && q && q !== body; q = q.parentElement) if (RULE_K.sectioning.test(q.tagName.toUpperCase())) here = false
    }
    if (!here) here = classIsShell(el)
    const r = here || shell(el.parentElement)
    memo.set(el, r)
    return r
  }
  // Text in document order; offsets count visible characters. Each element's offset is noted too.
  const segs: Seg[] = []
  const elAt = new Map<Node, number>()
  let total = 0
  const walker = doc.createTreeWalker(body, 0x1 | 0x4, {
    acceptNode: (x: Node) => (x.nodeType === 1 && RULE_K.skip.test((x as Element).tagName.toUpperCase()) ? 2 : 1)
  })
  for (let x = walker.nextNode(); x; x = walker.nextNode()) {
    if (x.nodeType === 1) {
      elAt.set(x, total)
      continue
    }
    const len = visibleLength(x.nodeValue)
    if (!len) continue
    const parent = x.parentElement!
    segs.push({ at: total, len, shell: shell(parent), link: !!parent.closest('a'), text: x.nodeValue || '' })
    total += len
  }
  const anchors = Array.from(body.querySelectorAll('a[href]'))
  // A window counts each text node by its character overlap with it (not by its midpoint).
  const win = (from: number, to: number) => {
    let cnt = 0
    let sh = 0
    let ln = 0
    let text = ''
    for (const s of segs) {
      const o = Math.min(s.at + s.len, to) - Math.max(s.at, from)
      if (o <= 0) continue
      cnt += o
      if (s.shell) sh += o
      if (s.link) ln += o
      text += s.text + ' '
    }
    const inWin = anchors.filter(a => { const at = elAt.get(a); return at !== undefined && at >= from && at < to })
    const shortLinks = inWin.filter(a => { const l = visibleLength(a.textContent); return l > 0 && l <= RULE_K.shortLinkMax }).length
    const r2 = (v: number) => (cnt ? Math.round(v / cnt * 100) / 100 : 0)
    return { shell: r2(sh), link: r2(ln), shortLinks, legal: RULE_K.legal.test(text) }
  }
  const head = win(0, RULE_K.headWin)
  const tail = win(total - RULE_K.tailWin, total + 1)
  // Site-logo signal: the first link points at a site root and starts near the top.
  const firstA = anchors[0]
  const rootFirst = !!firstA && isRootHref(firstA.getAttribute('href')) && (elAt.get(firstA) ?? Infinity) < RULE_K.rootLinkMaxAt
  return {
    textChars: total, headShell: head.shell, headLink: head.link, headShortLinks: head.shortLinks, rootFirst,
    tailShell: tail.shell, tailLink: tail.link, tailLegal: tail.legal
  }
}

export function isWholePage(doc: Document): boolean {
  return wholePageRule(pageFeatures(doc))
}

// ---- safety gate v2 ---------------------------------------------------------------------------
// Ported unchanged from docs/bench-main-content/scripts/eval.mjs (`norm`, `blocks`, `midDeletion`):
// Readability dropped a long block in the middle of what it kept that is not chrome and not
// mostly links → it cut the article itself, so the paste is converted whole.

export const GATE_V2 = Object.freeze({
  /** A dropped block at least this long (normalised characters) between kept blocks stops the cleaning. */
  minDropped: 60,
  /** Only blocks this long decide where the kept span starts and ends. */
  minAnchor: 15,
  /** Longer blocks are matched by this many leading characters. */
  prefix: 400,
  /** A block whose link text is at least this share is a link list, not article. */
  linkShare: 0.5,
  blocks: 'p,li,h1,h2,h3,h4,h5,h6,pre,blockquote,td,th,dd,dt,figcaption',
  /** Dropped blocks inside these tags, or under a class / id with these words, are page chrome
   *  (eval.mjs SHELL_WORD; rule I's word list, kept here for the gate when rule K replaced rule I). */
  shellTag: /^(NAV|ASIDE|FOOTER|HEADER|FORM)$/,
  shellWord: /(?:^|[-_\s])(nav|navbar|navigation|menu|sidebar|side-bar|footer|header|masthead|breadcrumbs?|comments?|related|recommend|share|social|subscribe|newsletter|login|signin|signup|cookie|banner|toolbar|topbar|ad|ads|advert|advertisement|sponsor|promo)(?:[-_\s\d]|$)/i
})

/** One normalisation for the pasted blocks and the Markdown output (eval.mjs `norm`, verbatim): link targets,
 *  image slots (convert.ts SLOT_OPEN / SLOT_CLOSE, U+E000 / U+E001), Markdown punctuation, zero-width
 *  characters and whitespace go; lower case. */
export function normText(s: string): string {
  return dropLinkTargets(s || '').replace(/[\ue000-\ue001]\d*/g, '')
    .replace(/[\\*_`#>\[\]|!~\-\u200b\u2060\ufeff]/g, '').replace(/\s+/g, '').toLowerCase()
}

/** JS `\s`, by character code (a regex per character made a 2 MB scan twice as slow). */
function isSpace(c: number): boolean {
  return c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff
}
/** What `.` does not match: a line end. */
const isLineEnd = (c: number) => c === 10 || c === 13 || c === 0x2028 || c === 0x2029
const BACKSLASH = 92

/** eval.mjs's `s.replace(/\]\((?:<[^>]*>|(?:\\.|[^)\s\\])*)(?:\s+"(?:\\.|[^"\\])*")?\)/g, '')` (a Markdown link
 *  target, with an optional title, goes), in linear time: that regex backtracks quadratically on a long
 *  run with many `](` and no `)` (security review F1: 90 KB took 10 s). Each part of it can match in one
 *  way only, so the end of every run is computed once, right to left. */
function dropLinkTargets(s: string): string {
  if (!s.includes('](')) return s
  const n = s.length
  // target[p]: end of (?:\\.|[^)\s\\])* from p; title[p]: end of (?:\\.|[^"\\])* from p; space[p]: end of \s* from p.
  const target = new Int32Array(n + 2)
  const title = new Int32Array(n + 2)
  const space = new Int32Array(n + 2)
  target[n] = title[n] = space[n] = n
  target[n + 1] = title[n + 1] = space[n + 1] = n + 1
  for (let p = n - 1; p >= 0; p--) {
    const c = s.charCodeAt(p)
    const space_ = isSpace(c)
    const escaped = c === BACKSLASH && p + 1 < n && !isLineEnd(s.charCodeAt(p + 1))
    target[p] = escaped ? target[p + 2] : c === BACKSLASH || c === 41 /* ) */ || space_ ? p : target[p + 1]
    title[p] = escaped ? title[p + 2] : c === BACKSLASH || c === 34 /* " */ ? p : title[p + 1]
    space[p] = space_ ? space[p + 1] : p
  }
  /** The match end after the link target ends at `j`: an optional title, then `)`; -1 if none. */
  const close = (j: number) => {
    if (j < n && isSpace(s.charCodeAt(j))) {
      const q = space[j]
      if (q < n && s[q] === '"') {
        const e = title[q + 1]
        if (e + 1 < n && s[e] === '"' && s[e + 1] === ')') return e + 2
      }
    }
    return j < n && s[j] === ')' ? j + 1 : -1
  }
  let out = ''
  let last = 0
  let gt = -2 // the next '>' at or after where it was last looked for (-1: none left)
  for (let i = s.indexOf(']('); i >= 0; i = s.indexOf('](', i)) {
    const p = i + 2
    let end = -1
    if (p < n && s[p] === '<') {
      if (gt !== -1 && gt < p + 1) gt = s.indexOf('>', p + 1)
      if (gt >= 0) end = close(gt + 1)
    }
    if (end < 0) end = close(target[p])
    if (end < 0) {
      i++
      continue
    }
    out += s.slice(last, i)
    last = i = end
  }
  return out + s.slice(last)
}

interface Block { t: string; shell: boolean; links: number }

/** Leaf-ish text blocks in document order. */
function textBlocks(doc: Document): Block[] {
  // Remembered per element, so the ancestor walks add up to one pass over the tree (QA14).
  const memo = new Map<Element, boolean>()
  const shell = (el: Element | null): boolean => {
    if (!el || el.nodeType !== 1) return false
    const known = memo.get(el)
    if (known !== undefined) return known
    const r = GATE_V2.shellTag.test(el.tagName) || GATE_V2.shellWord.test(classAndId(el)) || shell(el.parentElement)
    memo.set(el, r)
    return r
  }
  const all = Array.from(doc.querySelectorAll(GATE_V2.blocks))
  // Document order puts a block's block descendants right after it: «no block inside» is «the next one is
  // not inside», the same test as eval.mjs's `!el.querySelector(BLOCKS)` without searching each subtree.
  return all
    .filter((el, i) => !(i + 1 < all.length && el.contains(all[i + 1])))
    .map(el => {
      const t = normText(el.textContent || '')
      const a = Array.from(el.querySelectorAll('a')).reduce((sum, link) => sum + normText(link.textContent || '').length, 0)
      return { t, shell: shell(el), links: t.length ? a / t.length : 0 }
    })
    .filter(b => b.t.length > 0)
}

/** The first dropped block that stops the cleaning (normalised text), or null when none does. */
export function midDeletion(doc: Document, markdown: string): string | null {
  const blocks = textBlocks(doc)
  const out = normText(markdown)
  const kept = blocks.map(b => b.t.length >= GATE_V2.minAnchor && out.includes(b.t.length > GATE_V2.prefix ? b.t.slice(0, GATE_V2.prefix) : b.t))
  const first = kept.indexOf(true)
  const last = kept.lastIndexOf(true)
  for (let i = first + 1; first >= 0 && i < last; i++) {
    const b = blocks[i]
    if (kept[i] || b.t.length < GATE_V2.minDropped) continue
    if (!b.shell && b.links < GATE_V2.linkShare) return b.t
  }
  return null
}

// ---- extraction -------------------------------------------------------------------------------

export interface MainContent {
  /** The article as HTML, headed by the page's first <h1> when Readability left it out. */
  html: string
  /** Visible characters (whitespace removed) the cleaning took out. */
  removedChars: number
  /** The article as a document (Readability's copy, its body now the article): the size check and the
   *  converter read it, so a paste is parsed once (QA14). */
  doc: Document
}

type ReadabilityLike = new (doc: Document, options?: Record<string, unknown>) => { parse(): { content?: unknown } | null }

export interface ExtractDeps {
  /** Readability's constructor; tests swap it to fail on purpose. */
  Readability?: ReadabilityLike
}

/** ceiling: pages nested deeper than this are not cleaned (converted as pasted, as in 0.2.1); raise it if
 *  real pastes reach it. Readability's time grows with nesting depth faster than linearly (jsdom: 0.2 s at 200 levels, 4 s at
 *  512, 15 s at 1000). The deepest of the 63 sample pastes is 34 levels; past this a paste is converted
 *  as pasted rather than freezing the composer (coder decision 2026-11-11, outside the spec). */
export const MAX_EXTRACT_DEPTH = 128

function deeperThan(root: Element, limit: number): boolean {
  const stack: [Element, number][] = [[root, 1]]
  while (stack.length) {
    const [el, depth] = stack.pop()!
    if (depth > limit) return true
    for (let child = el.firstElementChild; child; child = child.nextElementSibling) stack.push([child, depth + 1])
  }
  return false
}

/** Readability on a copy of `doc` (the caller's document is left as it was), then the gate and the
 *  title (U-BEH-2/3). Null means: do not clean (Readability failed or found nothing, the gate stopped
 *  it, or the page is nested too deep to run it quickly). */
export function extractMain(doc: Document, deps: ExtractDeps = {}): MainContent | null {
  if (!doc.body || deeperThan(doc.body, MAX_EXTRACT_DEPTH)) return null
  let article: Element | null = null
  let work: Document | null = null
  try {
    // A copy in a fresh about:blank document: Readability rewrites the DOM it reads, and it resolves
    // relative links against the document URL, which for DOMParser output would be the app's own.
    work = doc.implementation.createHTMLDocument('')
    work.replaceChild(work.importNode(doc.documentElement, true), work.documentElement)
    // Security review F3: Readability rewrites every srcset with a regex that backtracks quadratically on a
    // long run without spaces (80 000 characters took 8 s). The converter never reads srcset.
    for (const el of Array.from(work.querySelectorAll('[srcset]'))) el.removeAttribute('srcset')
    const Reader = deps.Readability ?? (Readability as unknown as ReadabilityLike)
    // keepClasses: the converter reads classes (code language, bold, screen-reader-only) as it does
    // for any paste; Readability's own class clean-up would lose them.
    const reader = new Reader(work, { keepClasses: true, serializer: (el: Element) => el, maxElemsToParse: MAX_HTML_ELEMENTS })
    // A srcset Readability writes itself (a lazy image takes any attribute that looks like «x.jpg 1…») would
    // meet the same regex: on this reader it matches nothing, so srcset values stay as they are (unread).
    const own = reader as unknown as { REGEXPS?: Record<string, RegExp> }
    if (own.REGEXPS?.srcsetUrl) own.REGEXPS = { ...own.REGEXPS, srcsetUrl: /(?!)/g }
    const parsed = reader.parse()
    article = parsed && parsed.content && typeof (parsed.content as Element).querySelector === 'function' ? parsed.content as Element : null
  } catch {
    return null
  }
  if (!work || !article || !squeeze(article.textContent)) return null
  if (midDeletion(doc, htmlToMarkdown(article)) !== null) return null
  // U-BEH-3: an article without an <h1> is headed by the page's first <h1>. Readability turns every <h1>
  // it keeps into an <h2>; that demoted copy of the title goes, so the title is there once, as the <h1>.
  const title = Array.from(doc.querySelectorAll('h1')).find(h => (h.textContent || '').trim())
  if (title && !article.querySelector('h1')) {
    const sameText = (el: Element) => squeeze(el.textContent) === squeeze(title.textContent)
    Array.from(article.querySelectorAll('h2')).find(sameText)?.remove()
    article.insertBefore(article.ownerDocument.importNode(title, true), article.firstChild)
  }
  const removedChars = Math.max(0, squeeze(doc.body.textContent).length - squeeze(article.textContent).length)
  // The same document a parse of the article HTML would give: empty head, the article in the body.
  work.head?.replaceChildren()
  work.body.replaceChildren(...Array.from(article.childNodes))
  return { html: work.body.innerHTML, removedChars, doc: work }
}

// ---- the one entry point: judge, clean, check sizes ------------------------------------------

export interface PrepareOptions {
  /** The 整页粘贴只留正文 setting (U-BEH-7). Off = 0.2.1 behaviour, rule K never runs. */
  mainContent: boolean
  /** HTML → Document (DOMParser in the plugin, jsdom in Node). */
  parse: (html: string) => Document
}

export type Prepared =
  | { kind: 'tooBig' }
  /** Converted as pasted (a partial selection, the setting off, or cleaning not possible). `judgedWhole`:
   *  rule K said whole page but the cleaning did not happen; the plugin ignores it, the bench reports it. */
  | { kind: 'part'; target: string; doc: Document; judgedWhole: boolean }
  /** A whole page: the article goes in; `full` is kept for 恢复全文. `doc` is the page as pasted (whether
   *  to convert is decided on it, as in 0.2.1); `article` is what gets converted. */
  | { kind: 'whole'; target: string; doc: Document; article: Document; full: string; removedChars: number; fullRestorable: boolean }

/** Every paste, the 转为 Markdown button and the bench go through here (U-BEH-5/6). The paste is parsed
 *  once; Readability works on a copy; a partial selection costs only the rule-K pass on top of 0.2.1 (QA14).
 *  Limits:
 *  raw ≤ 2 MB and ≤ 20000 elements before anything else (QA16); whole page → article, then 512 KB / 20000
 *  elements on the article;
 *  otherwise 512 KB / 20000 elements on the paste, as in 0.2.1. */
export function prepareHtml(html: string, opts: PrepareOptions, deps: ExtractDeps = {}): Prepared {
  if (!opts.mainContent) {
    // 0.2.1 order: the byte limit before parsing.
    if (isTooLarge(html)) return { kind: 'tooBig' }
    const doc = opts.parse(html)
    return isTooLarge(html, doc) ? { kind: 'tooBig' } : { kind: 'part', target: html, doc, judgedWhole: false }
  }
  if (rawTooLarge(html)) return { kind: 'tooBig' }
  const doc = opts.parse(html)
  // QA16 (owner 2026-11-11, security review F2): more than 20000 elements is too big before rule K and
  // Readability run (255 000 elements took 36 s), whole page or not, as in 0.2.1.
  if (doc.getElementsByTagName('*').length > MAX_HTML_ELEMENTS) return { kind: 'tooBig' }
  const whole = isWholePage(doc)
  const main = whole ? extractMain(doc, deps) : null
  if (main) {
    if (isTooLarge(main.html, main.doc)) return { kind: 'tooBig' }
    return {
      kind: 'whole', target: main.html, doc, article: main.doc, full: html, removedChars: main.removedChars,
      // U-DEC-3 as narrowed by QA16: the raw paste was accepted (≤ 2 MB, ≤ 20000 elements), so 恢复全文 is.
      fullRestorable: true
    }
  }
  return isTooLarge(html, doc) ? { kind: 'tooBig' } : { kind: 'part', target: html, doc, judgedWhole: whole }
}

/** What the converter gets for a prepared paste (QA14, orchestrator ruling 2026-11-11 21:4x): a whole page's
 *  article is converted from its body, with no second parse; anything else (a partial selection, the setting
 *  off, cleaning given up) is the HTML string as pasted, which turndown parses itself exactly as in 0.2.1.
 *  Re-arranging an already parsed document cannot reproduce turndown's own parse inside <x-turndown>
 *  (raw-text elements, quirks mode, error recovery), so a partial paste keeps 0.2.1's two parses. */
export function conversionSource(p: Exclude<Prepared, { kind: 'tooBig' }>): string | Element {
  return p.kind === 'whole' ? p.article.body : p.target
}
