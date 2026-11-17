// 0.3.2 (owner 2026-11-17): a post copied from x.com did not convert. Its photo is a CSS background inside an
// aria-label element (no <img>), its text keeps line breaks with white-space: pre-wrap, and a partial selection
// cuts the timestamp link's text to one character. Fixture: tests/desktop/fixtures/x/tweet.html.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import domino from '@mixmark-io/domino'
import { JSDOM } from 'jsdom'

import { convertHtml, extractImageSources, htmlToMarkdown, pasteDecision, pasteShape, summarizeDocument } from '../../desktop/src/convert.ts'
import { setLocale } from '../../desktop/src/i18n.ts'

setLocale('zh')
// The plugin parses with the browser's DOMParser; Node tests give it jsdom's.
;(globalThis as any).DOMParser ??= class { parseFromString(html: string) { return new JSDOM(html).window.document } }

const TWEET = readFileSync(new URL('./fixtures/x/tweet.html', import.meta.url), 'utf8')
const LARGE = 'https://pbs.twimg.com/media/ABCdef123?format=jpg&name=large'
const LOCAL = '/Users/me/.hermes/cache/rich-paste-cache/20261117/img1.jpg'
const doc = (html: string) => domino.createDocument(html)
const decide = (html: string) => pasteDecision(pasteShape(doc(html), html), 'smart')

const TEXT = '周末去湖边走了一圈，水面很平。\n\n远处的雪山比上次清楚，拍了一张。\n下次想早点出门。'
const TIME = '[2026-11-16 11:26 UTC](https://x.com/someone/status/1234567890)'

test('0.3.2: an x.com post with a photo converts by itself, like any text with a picture', () => {
  assert.equal(summarizeDocument(doc(TWEET)).images, 1)
  assert.deepEqual(decide(TWEET), { action: 'auto', reason: 'interleave' })
})

test('0.3.2: the background photo is downloaded at full size and goes in after the text, line breaks kept', () => {
  assert.deepEqual(extractImageSources(TWEET), [LARGE])
  assert.equal(htmlToMarkdown(TWEET, { [LARGE]: LOCAL }), `${TEXT}\n\n![图像](${LOCAL})\n\n${TIME}`)
  // Not downloaded: a link that says so, as for any web image.
  assert.equal(htmlToMarkdown(TWEET), `${TEXT}\n\n[图片下载失败：图像](${LARGE})\n\n${TIME}`)
})

test('0.3.2: a whole page\'s article (an element, not a string) gets the same treatment', () => {
  const body = new JSDOM(TWEET).window.document.body
  const before = body.innerHTML
  assert.equal(htmlToMarkdown(body as unknown as Element, { [LARGE]: LOCAL }), `${TEXT}\n\n![图像](${LOCAL})\n\n${TIME}`)
  assert.equal(body.innerHTML, before, 'the caller\'s element is not changed')
})

test('0.3.2: an <img> from pbs.twimg.com is fetched at full size too', () => {
  const html = '<p>今天的照片，颜色比手机上看到的更暖一些。</p><img src="https://pbs.twimg.com/media/XYZ?format=png&name=small" alt="湖">'
  assert.deepEqual(extractImageSources(html), ['https://pbs.twimg.com/media/XYZ?format=png&name=large'])
  // Other hosts and avatars are left as they are.
  assert.deepEqual(extractImageSources('<img src="https://pbs.twimg.com/profile_images/1/a_normal.jpg"><img src="https://x.test/a.jpg?name=small">'),
    ['https://pbs.twimg.com/profile_images/1/a_normal.jpg', 'https://x.test/a.jpg?name=small'])
})

const BG = (url: string) => `background-image: url(&quot;${url}&quot;)`
const PROSE = '<p>这是一段足够长的正文，用来确认判断只看图片本身。</p>'

test('0.3.2: a background only counts as a picture when the page marks it as one (role="img" or aria-label)', () => {
  // Decoration: a background with no label (a banner, a card's texture) is not a picture.
  const decoration = `<div style="${BG('https://x.test/texture.jpg')}"></div>${PROSE}`
  assert.equal(summarizeDocument(doc(decoration)).images, 0)
  assert.doesNotMatch(htmlToMarkdown(decoration), /texture/)
  // role="img" works like aria-label; the URL on the element itself works like one inside it.
  const role = `<span role="img" style="${BG('https://x.test/p.jpg')}"></span>${PROSE}`
  assert.equal(summarizeDocument(doc(role)).images, 1)
  assert.match(htmlToMarkdown(role), /\(https:\/\/x\.test\/p\.jpg\)/)
})

test('0.3.2: labelled backgrounds that are not photos stay out (icons, text, an <img> already there, data: URLs)', () => {
  const cases = [
    `<span aria-label="关闭" style="${BG('https://x.test/icons/close.svg')}"></span>${PROSE}`,
    `<span aria-label="提示" style="${BG('data:image/png;base64,AAAA')}"></span>${PROSE}`,
    `<div aria-label="标签" style="${BG('https://x.test/tag.png')}">新品</div>${PROSE}`
  ]
  for (const html of cases) {
    assert.equal(summarizeDocument(doc(html)).images, 0, html)
    assert.doesNotMatch(htmlToMarkdown(html), /x\.test|data:image/, html)
  }
  const withImg = `<div aria-label="图像" style="${BG('https://x.test/bg.jpg')}"><img src="https://x.test/real.jpg"></div>${PROSE}`
  assert.equal(summarizeDocument(doc(withImg)).images, 1)
  assert.deepEqual(extractImageSources(withImg), ['https://x.test/real.jpg'])
})

test('0.3.2: nested labels give one picture, not two', () => {
  const html = `<div aria-label="相册"><div aria-label="图像"><div style="${BG('https://x.test/p.jpg')}"></div></div></div>${PROSE}`
  assert.equal(summarizeDocument(doc(html)).images, 1)
  assert.equal(convertHtml(html).images.length, 1)
})

test('0.3.2: line breaks are kept only where the page shows them (pre-wrap / pre-line), not inside white-space: normal', () => {
  assert.equal(htmlToMarkdown('<div style="white-space: pre-line">第一行\n第二行</div>'), '第一行\n第二行')
  assert.equal(htmlToMarkdown('<div style="white-space: pre-wrap"><span style="white-space: normal">第一行\n第二行</span></div>'), '第一行 第二行')
  assert.equal(htmlToMarkdown('<div>第一行\n第二行</div>'), '第一行 第二行')
})

test('0.3.2: a timestamp link shows its full time, whatever part of it was selected', () => {
  const html = '<a href="https://x.com/a/status/1"><time datetime="2026-01-02T03:04:05.000Z">上午</time></a>'
  assert.equal(htmlToMarkdown(html), '[2026-01-02 03:04 UTC](https://x.com/a/status/1)')
  // A link with more than the time in it, or a time without a datetime, is converted as before.
  assert.equal(htmlToMarkdown('<a href="https://x.test/p">发表于 <time datetime="2026-01-02T03:04:05Z">昨天</time></a>'), '[发表于 昨天](https://x.test/p)')
  assert.equal(htmlToMarkdown('<a href="https://x.test/p"><time>昨天</time></a>'), '[昨天](https://x.test/p)')
})
