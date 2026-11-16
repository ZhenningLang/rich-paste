// 0.3.1 desktop fixes (docs/specs/0.3.1/spec.md, Part D): async work only writes the draft and the rows it
// still owns. Same harness as plugin.test.ts: desktop/src/plugin.ts bundled against the mock SDK.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'
import { en, setLocale, zh } from '../../desktop/src/i18n.ts'
import { prepareHtml } from '../../desktop/src/maincontent.ts'

setLocale('zh')

const root = fileURLToPath(new URL('../../', import.meta.url))
const mocks = fileURLToPath(new URL('./mocks/', import.meta.url))
const out = await build({
  entryPoints: [`${root}desktop/src/plugin.ts`], bundle: true, write: false, format: 'esm', platform: 'node',
  alias: { '@hermes/plugin-sdk': `${mocks}sdk.ts`, react: `${mocks}react.ts`, 'react/jsx-runtime': `${mocks}jsx-runtime.ts` }
})
;(globalThis as any).DOMParser = class { parseFromString(html: string) { return new JSDOM(html).window.document } }
;(globalThis as any).document = Object.assign(new EventTarget(), { activeElement: null, visibilityState: 'visible', execCommand: () => false })
const plugin = (await import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0].text).toString('base64'))).default
const mock = (globalThis as any).__rpMock as { calls: { method: string; args: any[] }[]; composer: { draft: string }; host: any }
const callsOf = (m: string) => mock.calls.filter(c => c.method === m)

function sdkI18n(locale: string) {
  let bundles: Record<string, Record<string, unknown>> = {}
  const pick = (table: any, key: string, args: unknown[]) => { const m = table?.[key]; return typeof m === 'function' ? m(...args) : typeof m === 'string' ? m : null }
  return { register: (b: any) => { bundles = b; return () => {} }, t: (key: string, ...args: unknown[]) => pick(bundles[locale], key, args) ?? pick(bundles.en, key, args) ?? key }
}
function makeCtx(restResult: unknown, mode = 'never') {
  const regs: Record<string, any> = {}
  const listeners: Record<string, ((e: unknown) => void)[]> = {}
  const store: Record<string, unknown> = { convert_mode: mode }
  const rest: { path: string; opts: any }[] = []
  const ctx = {
    storage: { get: (k: string, fb: unknown) => (k in store ? store[k] : fb), set: (k: string, v: unknown) => { store[k] = v } },
    rest: async (path: string, opts: unknown) => {
      if (path !== '/version') rest.push({ path, opts })
      const r = typeof restResult === 'function' ? await (restResult as any)(path, opts) : restResult
      if (r instanceof Error) throw r
      return r
    },
    register: (c: any) => { regs[c.id] = c; return () => {} },
    registerSettingsPage: (p: any) => { regs.settings = p; return () => {} },
    addEventListener: (_t: unknown, type: string, fn: (e: unknown) => void) => { (listeners[type] ||= []).push(fn); return () => {} },
    setTimeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); (t as any).unref?.(); return () => clearTimeout(t) },
    setInterval: () => () => {},
    os: { revealPath: async () => true },
    i18n: sdkI18n('zh')
  }
  return { ctx, regs, listeners, store, rest }
}
const tick = (ms = 5) => new Promise(r => setTimeout(r, ms))
function find(tree: any, pred: (n: any) => boolean): any {
  if (!tree || typeof tree !== 'object') return null
  if (Array.isArray(tree)) { for (const t of tree) { const f = find(t, pred); if (f) return f } return null }
  if (pred(tree)) return tree
  return find(tree.props?.children, pred) || find(tree.props?.action, pred) || find(tree.props?.description, pred)
}
function findAll(tree: any, pred: (n: any) => boolean, acc: any[] = []): any[] {
  if (!tree || typeof tree !== 'object') return acc
  if (Array.isArray(tree)) { tree.forEach(t => findAll(t, pred, acc)); return acc }
  if (pred(tree)) acc.push(tree)
  findAll(tree.props?.children, pred, acc); findAll(tree.props?.action, pred, acc); findAll(tree.props?.description, pred, acc)
  return acc
}
const byText = (text: string) => (n: any) => n.props?.children === text
/** All the text in a rendered tree, for matching a row's message. */
const textOf = (tree: any): string => {
  if (tree === null || tree === undefined || typeof tree === 'boolean') return ''
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(textOf).join('')
  return textOf(tree.props?.children)
}
function paste(listeners: any, data: Record<string, string>, items: { kind: string; type: string; name?: string }[] = []) {
  const withFiles = items.map(item => ({ ...item, getAsFile: () => (item.kind === 'file' ? { name: item.name ?? '' } : null) }))
  const event = { target: { isContentEditable: true }, clipboardData: { getData: (t: string) => data[t] ?? '', items: withFiles } }
  listeners.paste.forEach((fn: any) => fn(event))
}
/** A promise the test opens by hand. */
function gate() {
  let open!: () => void
  const wait = new Promise<void>(r => { open = r })
  return { wait, open }
}
const editor = { isContentEditable: true }
const WHOLE = readFileSync(new URL('./fixtures/maincontent/whole-page.html', import.meta.url), 'utf8')

const HTML = '<h2>插件市场怎么审核</h2><p>所有插件都要提交到目录。</p><p><img src="https://x.test/a.png" alt="审核流程"></p><p>详见<a href="https://h.test/docs">官方文档</a></p>'
const PLAIN = '插件市场怎么审核\n所有插件都要提交到目录。\n详见官方文档'
const HTML2 = '<h2>第二段</h2><p>别的内容。</p><p><img src="https://x.test/b.png" alt="b"></p><p>看<a href="https://h.test/b">这里</a></p>'
const PLAIN2 = '第二段\n别的内容。\n看这里'

test('D12: the dead «full page too big» branch is gone (every accepted page restores in full)', () => {
  assert.equal('fullTooBig' in en, false)
  assert.equal('fullTooBig' in zh, false)
  const p = prepareHtml(WHOLE, { mainContent: true, parse: html => new JSDOM(html).window.document }) as Record<string, unknown>
  assert.equal(p.kind, 'whole')
  assert.equal('fullRestorable' in p, false)
})

// ---- D1 D2 D3: draft writes ----

/** The next getDraft answers with the draft as it was when called, but only once the test releases it. */
function holdNextRead() {
  const real = mock.host.composer.getDraft
  const g = gate()
  let held = false
  mock.host.composer.getDraft = async (sid: unknown) => {
    if (held) return real(sid)
    held = true
    mock.calls.push({ method: 'getDraft', args: [sid] })
    const snapshot = mock.composer.draft
    await g.wait
    return snapshot
  }
  return {
    get held() { return held },
    release: async () => { g.open(); await tick(20); mock.host.composer.getDraft = real }
  }
}
/** The user presses Enter: the middleware runs, then Desktop empties the composer. */
async function send(regs: any, text = mock.composer.draft, attachments: unknown[] = []) {
  const out = await regs['attach-markers'].data.handler({ text, attachments })
  mock.composer.draft = ''
  return out
}
const writesSince = (n: number) => mock.calls.slice(n).filter(c => c.method === 'setDraft' || c.method === 'insertText')

test('D1 (R4): a screenshot chip still waiting for /clipboard-files never lands in the next message', async () => {
  const g = gate()
  const { ctx, regs, listeners } = makeCtx(async (path: string) => {
    if (path === '/clipboard-files') { await g.wait; return { ok: true, files: [] } }
    if (path === '/save-preview') return { path: '/c/p.png', sha256: 'abc' }
    return {}
  })
  plugin.register(ctx)
  mock.composer.draft = ''
  paste(listeners, {}, [{ kind: 'file', type: 'image/png', name: 'image.png' }])
  await tick(10)
  await send(regs, '看这张', [{ kind: 'image', path: '/d/img.png' }])
  const n = mock.calls.length
  g.open(); await tick(20)
  assert.equal(mock.composer.draft, '')
  assert.deepEqual(writesSince(n), [])
})

test('D1: a Finder file chip still waiting for /clipboard-files never lands in the next message', async () => {
  const g = gate()
  const { ctx, regs, listeners } = makeCtx(async (path: string) => {
    if (path === '/clipboard-files') { await g.wait; return { ok: true, files: [{ path: '/u/report.pdf', is_dir: false }] } }
    return {}
  })
  plugin.register(ctx)
  mock.composer.draft = 'report.pdf'
  paste(listeners, { 'text/plain': 'report.pdf' }, [{ kind: 'file', type: '', name: 'report.pdf' }])
  await tick(10)
  await send(regs)
  const n = mock.calls.length
  g.open(); await tick(20)
  assert.equal(mock.composer.draft, '')
  assert.deepEqual(writesSince(n), [])
})

test('D2 (R5): a send while convert reads the draft keeps the sent text out of the next draft', async () => {
  const { ctx, regs, listeners } = makeCtx({ results: [{ path: '/c/a.png', error: null }] })
  plugin.register(ctx)
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  const hold = holdNextRead()
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick()
  await tick(20)
  assert.ok(hold.held, 'convert is reading the draft')
  await send(regs, PLAIN)
  const n = mock.calls.length
  await hold.release()
  assert.equal(mock.composer.draft, '')
  assert.deepEqual(writesSince(n), [])
})

test('D2: a chat switch while convert reads the draft writes nothing and says so', async () => {
  const { ctx, regs, listeners } = makeCtx({ results: [{ path: '/c/a.png', error: null }] })
  plugin.register(ctx)
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  const hold = holdNextRead()
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick()
  await tick(20)
  mock.host.state.focusedSessionId.set('s2')
  const n = mock.calls.length
  await hold.release()
  mock.host.state.focusedSessionId.set('s1')
  assert.equal(mock.composer.draft, PLAIN)
  assert.deepEqual(writesSince(n), [])
  assert.ok(mock.calls.slice(n).some(c => c.method === 'notify' && c.args[0].message === '会话已切换，转换结果没有写入'))
  mock.composer.draft = ''
})

const MANY_HTML = '<h2>多图</h2>' + Array.from({ length: 3 }, (_, i) => `<p>t${i}</p><img src="https://x.test/${i}.png">`).join('')
const MANY_PLAIN = '多图\nt0\nt1\nt2'
const perUrl = async (_p: string, o: any) => ({ results: [{ path: '/c/rich-paste-cache/' + String(o?.body?.urls?.[0] ?? '').split('/').pop(), error: null }] })

test('D2: a send while 再下载 reads the draft keeps the sent text out of the next draft', async () => {
  const { ctx, regs, listeners, store } = makeCtx(perUrl)
  store.limit_images = true; store.max_images = 1
  plugin.register(ctx)
  mock.composer.draft = MANY_PLAIN
  paste(listeners, { 'text/html': MANY_HTML, 'text/plain': MANY_PLAIN })
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick(); await tick(30)
  listeners.input.forEach((fn: any) => fn({ target: editor })); await tick(350)
  const hold = holdNextRead()
  find(regs['more-images'].render(), byText('再下载 2 张')).props.onClick()
  await tick(20)
  assert.ok(hold.held, '再下载 is reading the draft')
  await send(regs)
  const n = mock.calls.length
  await hold.release()
  assert.equal(mock.composer.draft, '')
  assert.deepEqual(writesSince(n), [])
})

function audioBackend(transcribe = async () => ({ transcript: '你好', error: null }) as any) {
  let transcribes = 0
  const fn = async (path: string) => {
    if (path === '/clipboard-files') return { ok: true, files: [{ path: '/u/memo.m4a', is_dir: false }] }
    if (path.startsWith('/stt-status')) return { kind: 'local', provider: 'local', needs_download: false, model: 'base' }
    if (path === '/transcribe') { transcribes++; return transcribe() }
    return {}
  }
  return { fn, count: () => transcribes }
}
async function pasteAudio(listeners: any) {
  mock.composer.draft = 'memo.m4a'
  paste(listeners, { 'text/plain': 'memo.m4a' }, [{ kind: 'file', type: '', name: 'memo.m4a' }])
  await tick(20)
}

test('D2: a send while a transcription reads the draft keeps the transcript out of the next draft', async () => {
  const b = audioBackend()
  const { ctx, regs, listeners } = makeCtx(b.fn)
  plugin.register(ctx)
  await pasteAudio(listeners)
  assert.equal(mock.composer.draft, '@file:/u/memo.m4a')
  const hold = holdNextRead()
  find(regs.audio.render(), byText('转写')).props.onClick()
  await tick(20)
  assert.ok(hold.held, 'the transcription is reading the draft')
  await send(regs)
  const n = mock.calls.length
  await hold.release()
  assert.equal(mock.composer.draft, '')
  assert.deepEqual(writesSince(n), [])
})

test('D2: a send while a copied chip is put back keeps the sent text out of the next draft', async () => {
  for (const data of [
    { 'text/plain': '@image:`截图 1`' },
    { 'text/html': '<span>前</span><span contenteditable="false" data-ref-text="@image:`截图 1`">截图 1</span><span>后</span>', 'text/plain': '前截图 1后' }
  ]) {
    const { ctx, regs, listeners } = makeCtx({})
    plugin.register(ctx)
    mock.composer.draft = '前截图 1后 @image:`截图 1`'
    const hold = holdNextRead()
    paste(listeners, data)
    await tick(20)
    assert.ok(hold.held, 'reading the draft')
    await send(regs)
    const n = mock.calls.length
    await hold.release()
    assert.equal(mock.composer.draft, '', JSON.stringify(data))
    assert.deepEqual(writesSince(n), [])
  }
})

test('D2: a send while a Finder paste reads the draft keeps the sent text out of the next draft', async () => {
  const { ctx, regs, listeners } = makeCtx(async (path: string) =>
    path === '/clipboard-files' ? { ok: true, files: [{ path: '/u/report.pdf', is_dir: false }] } : {})
  plugin.register(ctx)
  mock.composer.draft = '看看 report.pdf'
  const hold = holdNextRead()
  paste(listeners, { 'text/plain': 'report.pdf' }, [{ kind: 'file', type: '', name: 'report.pdf' }])
  await tick(20)
  assert.ok(hold.held, 'reading the draft')
  await send(regs)
  const n = mock.calls.length
  await hold.release()
  assert.equal(mock.composer.draft, '')
  assert.deepEqual(writesSince(n), [])
})

test('D2: removing a top-strip image after switching chats mid-read writes nothing', async () => {
  const { ctx, regs, listeners } = makeCtx({})
  plugin.register(ctx)
  mock.composer.draft = '一 ![a](/c/rich-paste-cache/a.png) 二'
  listeners.input.forEach((fn: any) => fn({ target: editor })); await tick(350)
  const hold = holdNextRead()
  find(regs.strip.render(), (n: any) => n.props?.['aria-label'] === '移除图 1').props.onClick()
  await tick(10)
  assert.ok(hold.held)
  mock.host.state.focusedSessionId.set('s2')
  const n = mock.calls.length
  await hold.release()
  mock.host.state.focusedSessionId.set('s1')
  assert.deepEqual(writesSince(n), [])
  mock.composer.draft = ''
})

test('D3: two conversions finishing in the opposite order both land (draft writes are serialized)', async () => {
  const gA = gate()
  const gB = gate()
  const { ctx, regs, listeners } = makeCtx(async (_path: string, opts: any) => {
    const url = opts?.body?.urls?.[0]
    if (url === 'https://x.test/a.png') { await gA.wait; return { results: [{ path: '/c/a.png', error: null }] } }
    if (url === 'https://x.test/b.png') { await gB.wait; return { results: [{ path: '/c/b.png', error: null }] } }
    return {}
  })
  plugin.register(ctx)
  mock.composer.draft = PLAIN + '\n' + PLAIN2
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick()
  await tick()
  paste(listeners, { 'text/html': HTML2, 'text/plain': PLAIN2 })
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick()
  await tick()
  // B (started second) finishes first and is held while reading the draft; A finishes meanwhile.
  const hold = holdNextRead()
  gB.open(); await tick(10)
  assert.ok(hold.held, 'B reads the draft')
  gA.open(); await tick(10)
  await hold.release()
  await tick(20)
  assert.match(mock.composer.draft, /## 插件市场怎么审核/, 'A landed')
  assert.match(mock.composer.draft, /## 第二段/, 'B landed')
  assert.ok(!mock.composer.draft.includes('插件市场怎么审核\n所有插件'), 'no plain text of A left')
  mock.composer.draft = ''
})

// ---- D4: a conversion updates only the hint row it owns ----

test('D4 (R1): a running conversion\'s progress and result never wipe a newer paste\'s offer row', async () => {
  const g = gate()
  const { ctx, regs, listeners } = makeCtx(async (_path: string, opts: any) => {
    if (opts?.body?.urls?.[0] === 'https://x.test/a.png') { await g.wait; return { results: [{ path: '/c/a.png', error: null }] } }
    return { results: [{ path: '/c/b.png', error: null }] }
  })
  plugin.register(ctx)
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick()
  await tick()
  mock.composer.draft = PLAIN + '\n' + PLAIN2
  paste(listeners, { 'text/html': HTML2, 'text/plain': PLAIN2 })
  assert.ok(find(regs.hint.render(), byText('转为 Markdown')), 'B offered')
  g.open(); await tick(30)
  assert.match(mock.composer.draft, /^## 插件市场怎么审核/, 'A converted')
  const offer = find(regs.hint.render(), byText('转为 Markdown'))
  assert.ok(offer, 'B\'s offer row survives A finishing')
  await offer.props.onClick(); await tick(30)
  assert.match(mock.composer.draft, /## 第二段/, 'and still converts B')
  mock.composer.draft = ''
})

test('D4: two auto conversions running at once each keep their own 撤销', async () => {
  const gA = gate()
  const gB = gate()
  const { ctx, regs, listeners } = makeCtx(async (_path: string, opts: any) => {
    const url = opts?.body?.urls?.[0]
    if (url === 'https://x.test/a.png') { await gA.wait; return { results: [{ path: '/c/a.png', error: null }] } }
    if (url === 'https://x.test/b.png') { await gB.wait; return { results: [{ path: '/c/b.png', error: null }] } }
    return {}
  }, 'always')
  plugin.register(ctx)
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  await tick()
  mock.composer.draft = PLAIN + '\n' + PLAIN2
  paste(listeners, { 'text/html': HTML2, 'text/plain': PLAIN2 })
  await tick()
  gB.open(); await tick(20)
  gA.open(); await tick(20)
  assert.match(mock.composer.draft, /^## 插件市场怎么审核[\s\S]*## 第二段/)
  const undos = findAll(regs.hint.render(), byText('撤销'))
  assert.equal(undos.length, 2, 'one 撤销 per conversion')
  // Each 撤销 gives back its own paste.
  await undos[1].props.onClick(); await tick(20)
  assert.match(mock.composer.draft, /^## 插件市场怎么审核[\s\S]*\n第二段\n别的内容。\n看这里$/)
  await findAll(regs.hint.render(), byText('撤销'))[0].props.onClick(); await tick(20)
  assert.equal(mock.composer.draft, PLAIN + '\n' + PLAIN2)
  mock.composer.draft = ''
})

// ---- D7: each 再下载 row belongs to its chat and its paste ----

const input = (listeners: any) => listeners.input.forEach((fn: any) => fn({ target: editor }))
/** Paste MANY with the count limit at 1 and convert it: leaves a 再下载 2 张 row. */
async function manyWithLeftover(regs: any, listeners: any) {
  mock.composer.draft += (mock.composer.draft ? '\n' : '') + MANY_PLAIN
  paste(listeners, { 'text/html': MANY_HTML, 'text/plain': MANY_PLAIN })
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick(); await tick(30)
  input(listeners); await tick(350)
  assert.ok(find(regs['more-images'].render(), byText('再下载 2 张')), '再下载 row shown')
}

test('D7 (R7): a later conversion without leftovers keeps an earlier paste\'s 再下载 row', async () => {
  const { ctx, regs, listeners, store } = makeCtx(perUrl)
  store.limit_images = true; store.max_images = 1
  plugin.register(ctx)
  mock.composer.draft = ''
  await manyWithLeftover(regs, listeners)
  mock.composer.draft += '\n' + PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick(); await tick(30)
  input(listeners); await tick(350)
  assert.ok(find(regs['more-images'].render(), byText('再下载 2 张')), 'A\'s row survives B')
  mock.composer.draft = ''
})

test('D7: a conversion in another chat keeps this chat\'s 再下载 row', async () => {
  const { ctx, regs, listeners, store } = makeCtx(perUrl)
  store.limit_images = true; store.max_images = 1
  plugin.register(ctx)
  mock.composer.draft = ''
  await manyWithLeftover(regs, listeners)
  const mine = mock.composer.draft
  mock.host.state.focusedSessionId.set('s2')
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick(); await tick(30)
  mock.host.state.focusedSessionId.set('s1')
  mock.composer.draft = mine
  input(listeners); await tick(350)
  assert.ok(find(regs['more-images'].render(), byText('再下载 2 张')), 'row back in its chat')
  mock.composer.draft = ''
})

test('D7: 撤销 of another paste keeps the 再下载 row', async () => {
  const { ctx, regs, listeners, store } = makeCtx(perUrl)
  store.limit_images = true; store.max_images = 1
  plugin.register(ctx)
  mock.composer.draft = ''
  await manyWithLeftover(regs, listeners)
  find(regs.settings.render(), byText('总是转换')).props.onClick() // B converts by itself
  mock.composer.draft += '\n' + PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  await tick(30)
  await find(regs.hint.render(), byText('撤销')).props.onClick(); await tick(20)
  assert.ok(mock.composer.draft.endsWith('\n' + PLAIN), 'B undone')
  input(listeners); await tick(350)
  assert.ok(find(regs['more-images'].render(), byText('再下载 2 张')), 'A\'s row survives B\'s 撤销')
  mock.composer.draft = ''
})

test('D7: 再下载 progress writes only its own row; another paste\'s row stays', async () => {
  const g = gate()
  let holding = false
  const { ctx, regs, listeners, store } = makeCtx(async (p: string, o: any) => {
    if (holding) await g.wait
    return perUrl(p, o)
  })
  store.limit_images = true; store.max_images = 1
  plugin.register(ctx)
  mock.composer.draft = ''
  await manyWithLeftover(regs, listeners)
  // A second paste with its own held-back images (other URLs).
  const html2 = MANY_HTML.replace(/x\.test\/(\d)/g, 'y.test/$1').replace('多图', '另一组')
  const plain2 = MANY_PLAIN.replace('多图', '另一组')
  mock.composer.draft += '\n' + plain2
  paste(listeners, { 'text/html': html2, 'text/plain': plain2 })
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick(); await tick(30)
  input(listeners); await tick(350)
  let buttons = findAll(regs['more-images'].render(), byText('再下载 2 张'))
  assert.equal(buttons.length, 2, 'both pastes have their row')
  holding = true
  buttons[0].props.onClick(); await tick(10)
  const tree = regs['more-images'].render()
  assert.match(textOf(tree), /正在下载/, 'the first row is busy')
  assert.equal(findAll(tree, byText('再下载 2 张')).length, 1, 'the second row is still offered')
  holding = false; g.open(); await tick(40)
  input(listeners); await tick(350)
  buttons = findAll(regs['more-images'].render(), byText('再下载 2 张'))
  assert.equal(buttons.length, 1, 'the second row is still there after the first finished')
  assert.match(mock.composer.draft, /x\.test|rich-paste-cache\/1\.png/)
  mock.composer.draft = ''
})

// ---- D5 D8: transcription ----

test('D5 (R6): 转写 is busy from the first click, also while /stt-status answers; a second click does nothing', async () => {
  let transcribes = 0
  const { ctx, regs, listeners } = makeCtx(async (path: string) => {
    if (path === '/clipboard-files') return { ok: true, files: [{ path: '/u/memo.m4a', is_dir: false }] }
    if (path.startsWith('/stt-status')) { await tick(30); return { kind: 'local', provider: 'local', needs_download: false, model: 'base' } }
    if (path === '/transcribe') { transcribes++; return { transcript: '你好' } }
    return {}
  })
  plugin.register(ctx)
  await pasteAudio(listeners)
  const btn = find(regs.audio.render(), byText('转写'))
  btn.props.onClick()
  assert.equal(find(regs.audio.render(), byText('转写')), null, 'no 转写 button once clicked')
  assert.match(textOf(regs.audio.render()), /正在转写/)
  btn.props.onClick() // the same button, clicked again before the row re-rendered
  await tick(80)
  assert.equal(transcribes, 1)
  assert.equal((mock.composer.draft.match(/转写：你好/g) ?? []).length, 1)
  mock.composer.draft = ''
})

test('D5: 取消 in the consent dialog gives the 转写 offer back', async () => {
  const { ctx, regs, listeners } = makeCtx(async (path: string) => {
    if (path === '/clipboard-files') return { ok: true, files: [{ path: '/u/memo.m4a', is_dir: false }] }
    if (path.startsWith('/stt-status')) return { kind: 'local', provider: 'local', needs_download: true, model: 'base', download_mb: 150 }
    return {}
  })
  plugin.register(ctx)
  await pasteAudio(listeners)
  find(regs.audio.render(), byText('转写')).props.onClick()
  await tick(10)
  find(regs.audio.render(), byText('取消')).props.onClick()
  await tick(10)
  assert.ok(find(regs.audio.render(), byText('转写')), 'offer back')
  mock.composer.draft = ''
})

test('D8: a transcription ending leaves a newer audio offer in place', async () => {
  const g = gate()
  let files = [{ path: '/u/memo.m4a', is_dir: false }]
  const { ctx, regs, listeners } = makeCtx(async (path: string) => {
    if (path === '/clipboard-files') return { ok: true, files }
    if (path.startsWith('/stt-status')) return { kind: 'local', provider: 'local', needs_download: false, model: 'base' }
    if (path === '/transcribe') { await g.wait; return { transcript: '你好' } }
    return {}
  })
  plugin.register(ctx)
  await pasteAudio(listeners)
  find(regs.audio.render(), byText('转写')).props.onClick()
  await tick(10)
  files = [{ path: '/u/second.m4a', is_dir: false }]
  mock.composer.draft += ' second.m4a'
  paste(listeners, { 'text/plain': 'second.m4a' }, [{ kind: 'file', type: '', name: 'second.m4a' }])
  await tick(20)
  assert.match(textOf(regs.audio.render()), /second\.m4a/, 'the newer offer is shown')
  g.open(); await tick(20)
  assert.match(mock.composer.draft, /转写：你好/, 'the first transcript landed')
  assert.ok(find(regs.audio.render(), byText('转写')), 'the newer offer is still there')
  assert.match(textOf(regs.audio.render()), /second\.m4a/)
  mock.composer.draft = ''
})

// ---- D6: Esc ----

const esc = (listeners: any, target: unknown) => listeners.keydown.forEach((fn: any) => fn({ key: 'Escape', target }))

test('D6 (R2): closing the 预览 dialog with Esc keeps 撤销 and 恢复全文', async () => {
  const { ctx, regs, listeners } = makeCtx({ results: [{ path: '/c/a.png', error: null }] }, 'always')
  plugin.register(ctx)
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  await tick(20)
  input(listeners); await tick(350)
  find(regs['md-preview'].render(), byText('预览')).props.onClick(); await tick(10)
  assert.ok(regs.split.render(), 'preview open')
  esc(listeners, { isContentEditable: false }) // Radix closes the dialog; our capture listener runs first
  assert.ok(find(regs.hint.render(), byText('撤销')), 'kept while the preview was open')
  esc(listeners, editor) // focus still in the composer behind the dialog
  assert.ok(find(regs.hint.render(), byText('撤销')), 'kept: a dialog is open')
  regs.split.render().props.onOpenChange(false)
  esc(listeners, undefined) // no target: not the composer
  assert.ok(find(regs.hint.render(), byText('撤销')), 'kept: not from the composer')
  esc(listeners, editor)
  assert.equal(regs.hint.render(), null, 'Esc in the composer dismisses it')
  mock.composer.draft = ''
})

test('D6: Esc in another chat\'s composer leaves this chat\'s row', async () => {
  const { ctx, regs, listeners } = makeCtx({ results: [] })
  plugin.register(ctx)
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  mock.host.state.focusedSessionId.set('s2')
  esc(listeners, editor)
  mock.host.state.focusedSessionId.set('s1')
  assert.ok(find(regs.hint.render(), byText('转为 Markdown')), 'row of s1 kept')
  esc(listeners, editor)
  assert.equal(regs.hint.render(), null)
})

// ---- D13 (backend P4): every cache-writing request carries the user's cleanup setting ----

test('D13: /save-preview, /to-png, /save-markdown and every /fetch-images carry the user\'s cleanup setting', async () => {
  for (const autoDelete of [true, false]) {
    const { ctx, regs, listeners, store, rest } = makeCtx(async (path: string, opts: any) => {
      if (path === '/save-preview') return { path: '/c/p.png', sha256: 'abc' }
      if (path === '/to-png') return { path: '/c/x.png' }
      if (path === '/save-markdown') return { path: '/c/md.md' }
      if (path === '/fetch-images') return { results: [{ path: '/c/rich-paste-cache/' + opts.body.urls[0].split('/').pop(), error: null }] }
      if (path === '/clipboard-files') return { ok: true, files: [] }
      return {}
    }, 'always')
    store.cache_auto_delete = autoDelete
    store.cache_days = 3
    plugin.register(ctx)
    const want = { auto_delete: autoDelete, days: 3 }
    // A screenshot: its preview copy is saved.
    mock.composer.draft = ''
    const shot = { name: 'image.png', size: 3, type: 'image/png', arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }
    listeners.paste.forEach((fn: any) => fn({ target: editor, clipboardData: { getData: () => '', items: [{ kind: 'file', type: 'image/png', getAsFile: () => shot }] } }))
    await tick(20)
    // A long paste with three images: the Markdown is saved aside, every image downloaded.
    const long = '很长的一段文字。'.repeat(400)
    const html = `<h2>长文</h2><p>${long}</p>` + [1, 2, 3].map(i => `<p>t${i}</p><img src="https://x.test/${i}.png">`).join('')
    paste(listeners, { 'text/html': html, 'text/plain': `长文\n${long}\nt1\nt2\nt3` })
    await tick(60)
    // A TIFF attachment at send: converted to PNG.
    await send(regs, '看图', [{ kind: 'image', path: '/u/scan.tiff' }])
    const bodies = (route: string) => rest.filter(r => r.path === route).map(r => r.opts.body)
    for (const route of ['/save-preview', '/save-markdown', '/to-png']) {
      assert.ok(bodies(route).length > 0, `${route} called`)
      for (const body of bodies(route)) assert.deepEqual(body.cleanup, want, `${route} auto_delete=${autoDelete}`)
    }
    assert.equal(bodies('/fetch-images').length, 3)
    for (const body of bodies('/fetch-images')) assert.deepEqual(body.cleanup, want, `/fetch-images auto_delete=${autoDelete}`)
  }
})

// ---- D9: 撤销 ----

test('D9: 撤销 refuses when the converted text is in the draft twice; the row stays and says why', async () => {
  const { ctx, regs, listeners } = makeCtx({ results: [{ path: '/c/a.png', error: null }] }, 'always')
  plugin.register(ctx)
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  await tick(20)
  const md = mock.composer.draft
  mock.composer.draft = md + '\n' + md // the same Markdown pasted again by hand
  const before = mock.composer.draft
  const n = mock.calls.length
  await find(regs.hint.render(), byText('撤销')).props.onClick(); await tick(20)
  assert.equal(mock.composer.draft, before, 'no guess with lastIndexOf')
  assert.deepEqual(writesSince(n), [])
  const row = regs.hint.render()
  assert.ok(find(row, byText('撤销')), 'row kept')
  assert.match(textOf(row), /输入框里有两份相同的转换内容，分不清是哪一份，没有撤销/)
  input(listeners); await tick(350)
  assert.ok(regs.hint.render(), 'the error stays until dismissed')
  mock.composer.draft = ''
})

test('D9: when setDraft refuses, 撤销 keeps the row with an error instead of clearing it', async () => {
  const { ctx, regs, listeners } = makeCtx({ results: [{ path: '/c/a.png', error: null }] }, 'always')
  plugin.register(ctx)
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  await tick(20)
  const realSet = mock.host.composer.setDraft
  mock.host.composer.setDraft = async () => false
  try {
    await find(regs.hint.render(), byText('撤销')).props.onClick(); await tick(20)
  } finally {
    mock.host.composer.setDraft = realSet
  }
  const row = regs.hint.render()
  assert.ok(find(row, byText('撤销')), 'row kept, 撤销 can be tried again')
  assert.match(textOf(row), /转换后的内容已经改过，没有撤销/)
  await find(row, byText('撤销')).props.onClick(); await tick(20)
  assert.equal(mock.composer.draft, PLAIN, 'the retry works')
  mock.composer.draft = ''
})

// ---- D10: a long paste whose Markdown cannot be used at send ----

const LONG_TEXT = '这是一段很长的文字，用来超过 Desktop 的长粘贴阈值。'.repeat(140)
const LONG_HTML = `<h2>长文</h2><p>${LONG_TEXT}</p><img src="https://x.test/1.png" alt="一"><table><tr><td>a</td></tr></table>`
const LONG_PLAIN = `长文\n${LONG_TEXT}\na`
const LONG_TXT = '/h/.hermes/composer-pastes/pasted_content_1.txt'
function longBackend(opts: { pasteFiles: () => unknown; readMarkdown?: () => unknown }) {
  return async (path: string) => {
    if (path === '/paste-files') return opts.pasteFiles()
    if (path === '/save-markdown') return { path: '/c/md.md' }
    if (path === '/read-markdown') return opts.readMarkdown ? opts.readMarkdown() : { markdown: '## 长文' }
    return { results: [{ path: '/c/a.png', error: null }] }
  }
}
const pasteFilesOk = () => ({ files: { [LONG_TXT]: { chars: LONG_PLAIN.length, head: LONG_PLAIN.slice(0, 200) } } })

const NOT_USED = '这段长内容按纯文字发出了：没能换成 Markdown'
async function longPasted(regs: any, listeners: any) {
  mock.composer.draft = ''
  paste(listeners, { 'text/html': LONG_HTML, 'text/plain': LONG_PLAIN })
  await tick(30)
  assert.ok(regs['long-paste'].render(), 'long row shown')
}
/** A send as Desktop runs it: the composer is emptied first, then the middleware runs; only a null answer
 *  (a cancelled send) puts the draft back. `during` runs while the middleware is still working. */
async function trySend(regs: any, text = mock.composer.draft, attachments: unknown[] = [{ kind: 'file', path: LONG_TXT }], during?: () => Promise<void>) {
  const saved = mock.composer.draft
  mock.composer.draft = ''
  const pending = regs['attach-markers'].data.handler({ text, attachments })
  if (during) await during()
  const out = await pending
  if (out === null) mock.composer.draft = saved
  return out
}
const toasts = (from: number) => mock.calls.slice(from).filter(c => c.method === 'notify').map(c => c.args[0].message)

test('D10 (R3): /paste-files failing: the message goes as plain .txt, a toast says so, the row keeps the reason', async () => {
  let fail = false
  const { ctx, regs, listeners } = makeCtx(longBackend({ pasteFiles: () => (fail ? new Error('500 boom') : pasteFilesOk()) }), 'always')
  plugin.register(ctx)
  await longPasted(regs, listeners)
  fail = true
  const n = mock.calls.length
  const sent = await trySend(regs, '')
  assert.ok(sent, 'the send is never cancelled')
  assert.deepEqual(sent.attachments.map((a: any) => a.path), [LONG_TXT], 'with the plain .txt')
  await tick(600)
  assert.ok(toasts(n).includes(NOT_USED), 'a toast says so')
  const row = regs['long-paste'].render()
  assert.match(textOf(row), new RegExp(NOT_USED), 'the row keeps the reason')
  assert.equal(find(row, byText('仍然发送')), null, 'no send-anyway button')
  find(row, byText('忽略')).props.onClick()
  assert.equal(regs['long-paste'].render(), null, '忽略 puts it away')
})

test('D10: after a failed send, the next send that can read the .txt again still swaps it', async () => {
  let fail = false
  const { ctx, regs, listeners } = makeCtx(longBackend({ pasteFiles: () => (fail ? new Error('500 boom') : pasteFilesOk()) }), 'always')
  plugin.register(ctx)
  await longPasted(regs, listeners)
  fail = true
  assert.ok(await trySend(regs, ''))
  fail = false
  const sent = await trySend(regs, '')
  assert.match(sent.text, /## 长文/)
  assert.equal(regs['long-paste'].render(), null, 'used up')
})

test('D10: a long paste whose cached Markdown is gone goes as plain .txt and says so', async () => {
  const { ctx, regs, listeners } = makeCtx(longBackend({ pasteFiles: pasteFilesOk, readMarkdown: () => ({ markdown: null, error: 'not_found' }) }), 'always')
  plugin.register(ctx)
  await longPasted(regs, listeners)
  plugin.register(ctx) // a reload: the Markdown is only on disk now
  const n = mock.calls.length
  const sent = await trySend(regs, '')
  assert.equal(sent.text, '')
  await tick(600)
  assert.ok(toasts(n).includes(NOT_USED))
  assert.match(textOf(regs['long-paste'].render()), new RegExp(NOT_USED))
})

test('D10 (review 1): a .txt that /paste-files cannot read is not sent as plain text without a word', async () => {
  const { ctx, regs, listeners } = makeCtx(longBackend({ pasteFiles: () => ({ files: { [LONG_TXT]: null } }) }), 'always')
  plugin.register(ctx)
  await longPasted(regs, listeners)
  const n = mock.calls.length
  assert.ok(await trySend(regs, ''), 'goes')
  await tick(600)
  assert.ok(toasts(n).includes(NOT_USED))
  assert.match(textOf(regs['long-paste'].render()), new RegExp(NOT_USED))
})

/** A long paste waiting at send, plus a short paste converting (its image held), in s1. */
function weighedSend(pasteFiles: () => unknown) {
  const gPF = gate()
  const gImg = gate()
  const made = makeCtx(async (path: string, o: any) => {
    if (path === '/paste-files') { await gPF.wait; return pasteFiles() }
    if (path === '/save-markdown') return { path: '/c/md.md' }
    if (path === '/read-markdown') return { markdown: '## 长文' }
    if (o?.body?.urls?.[0] === 'https://x.test/a.png') { await gImg.wait; return { results: [{ path: '/c/a.png', error: null }] } }
    return { results: [{ path: '/c/1.png', error: null }] }
  }, 'always')
  return { ...made, gPF, gImg }
}

test('D10 (REVIEW-F): a conversion finishing while the send reads /paste-files never writes into the emptied composer', async () => {
  const { ctx, regs, listeners, gPF, gImg } = weighedSend(() => new Error('500 boom'))
  plugin.register(ctx)
  await longPasted(regs, listeners)
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN }) // auto-converts, its image held
  await tick(10)
  const n = mock.calls.length
  const sent = await trySend(regs, PLAIN, undefined, async () => {
    await tick(5)
    gImg.open(); await tick(20) // the conversion finishes during the send
    gPF.open()
  })
  await tick(30)
  assert.equal(sent.text, PLAIN, 'the message went as it was')
  assert.equal(mock.composer.draft, '', 'nothing appended to the emptied composer')
  assert.deepEqual(writesSince(n), [])
  assert.equal(regs.hint.render(), null, 'the sent paste has no row left')
})

test('D10 (REVIEW-G): a draft poll during the send writes nothing and drops no row of another chat', async () => {
  const { ctx, regs, listeners, gPF } = weighedSend(pasteFilesOk)
  plugin.register(ctx)
  // A converted row in s2, then the send in s1.
  mock.host.state.focusedSessionId.set('s2')
  mock.composer.draft = PLAIN2
  paste(listeners, { 'text/html': HTML2, 'text/plain': PLAIN2 }); await tick(30)
  const draftS2 = mock.composer.draft
  mock.host.state.focusedSessionId.set('s1')
  await longPasted(regs, listeners)
  const n = mock.calls.length
  const sent = await trySend(regs, '', undefined, async () => {
    input(listeners); await tick(350) // a poll sees the composer Desktop emptied
    gPF.open()
  })
  assert.match(sent.text, /## 长文/, 'swapped')
  assert.deepEqual(writesSince(n), [])
  mock.host.state.focusedSessionId.set('s2')
  mock.composer.draft = draftS2
  assert.ok(find(regs.hint.render(), byText('撤销')), 's2 keeps its row')
  mock.host.state.focusedSessionId.set('s1')
  mock.composer.draft = ''
})

test('D10 (REVIEW-H): a chat switch while the send reads /paste-files cancels the sending chat\'s work, not the other\'s', async () => {
  const { ctx, regs, listeners, gPF, gImg } = weighedSend(pasteFilesOk)
  plugin.register(ctx)
  await longPasted(regs, listeners)
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN }) // s1's conversion, held on its image
  await tick(10)
  const sent = await trySend(regs, PLAIN, undefined, async () => {
    await tick(5)
    mock.host.state.focusedSessionId.set('s2') // the user switches while the send is weighed
    gPF.open()
  })
  assert.ok(sent)
  mock.host.state.focusedSessionId.set('s1') // back in s1, typing the next message
  mock.composer.draft = '下一条'
  gImg.open(); await tick(30)
  assert.equal(mock.composer.draft, '下一条', 'the sent paste\'s conversion does not land in the next message')
  mock.composer.draft = ''
})

// ---- D11: settings numbers ----

test('D11: a settings number is saved while typing (debounced), not only on blur; a half-typed value is not', async () => {
  const { ctx, regs, store } = makeCtx({ bytes: 0, files: 0, dir: '/c' })
  store.limit_images = true
  plugin.register(ctx)
  const field = () => find(find(regs.settings.render(), (n: any) => n.props?.title === '每次最多下载'), (n: any) => n.type === 'Input')
  field().props.onChange({ target: { value: '' } })
  await tick(700)
  assert.equal(store.max_images, undefined, 'an emptied field is not saved as the default while typing')
  field().props.onChange({ target: { value: '3' } })
  field().props.onChange({ target: { value: '30' } })
  await tick(700)
  assert.equal(store.max_images, 30, 'saved without leaving the field')
  assert.equal(find(regs.settings.render(), (n: any) => n.props?.title === '每次最多下载') !== null, true)
})

test('D7: a page with the same held-back image twice still gets it from 再下载 (one paste, not two)', async () => {
  const { ctx, regs, listeners, store } = makeCtx(perUrl)
  store.limit_images = true; store.max_images = 1
  plugin.register(ctx)
  const html = '<h2>重复</h2><p>t0</p><img src="https://x.test/0.png"><p>t1</p><img src="https://x.test/1.png" alt="同"><p>t2</p><img src="https://x.test/1.png" alt="同">'
  const plain = '重复\nt0\nt1\nt2'
  mock.composer.draft = plain
  paste(listeners, { 'text/html': html, 'text/plain': plain })
  find(regs.hint.render(), byText('转为 Markdown')).props.onClick(); await tick(30)
  input(listeners); await tick(350)
  find(regs['more-images'].render(), (n: any) => /^再下载/.test(n.props?.children)).props.onClick(); await tick(30)
  assert.match(mock.composer.draft, /!\[同\]\(\/c\/rich-paste-cache\/1\.png\)/, 'filled')
  assert.equal(callsOf('notify').filter(c => c.args[0].message === '输入框里的转换内容对不上，没有改动；撤销和恢复全文已停用').length, 0)
  mock.composer.draft = ''
})

// ---- review of fix/0.3.1 (2026-11-16) ----

test('review 2: an auto conversion in chat B keeps chat A\'s 撤销 row', async () => {
  const { ctx, regs, listeners } = makeCtx({ results: [{ path: '/c/a.png', error: null }] }, 'always')
  plugin.register(ctx)
  mock.composer.draft = PLAIN
  paste(listeners, { 'text/html': HTML, 'text/plain': PLAIN })
  await tick(20)
  assert.ok(find(regs.hint.render(), byText('撤销')), 'A converted')
  const draftA = mock.composer.draft
  mock.host.state.focusedSessionId.set('s2')
  mock.composer.draft = PLAIN2
  paste(listeners, { 'text/html': HTML2, 'text/plain': PLAIN2 })
  await tick(20)
  mock.host.state.focusedSessionId.set('s1')
  mock.composer.draft = draftA
  assert.ok(find(regs.hint.render(), byText('撤销')), 'A\'s row is still there')
  mock.composer.draft = ''
})

test('review 3: a second 撤销 click queued behind the first leaves no hidden error on the row', async () => {
  // A whole page: its row keeps 恢复全文, so after converting again the row is still there to show an error.
  const { ctx, regs, listeners } = makeCtx(async (path: string, opts: any) =>
    path === '/fetch-images' ? { results: [{ path: '/c/' + opts.body.urls[0].split('/').pop(), error: null }] } : {}, 'smart')
  plugin.register(ctx)
  const plain = '示例文章（整页粘贴的纯文本）\n导航 正文 评论 页脚'
  mock.composer.draft = plain
  paste(listeners, { 'text/html': WHOLE, 'text/plain': plain })
  await tick(60)
  const undo = find(regs.hint.render(), byText('撤销'))
  assert.ok(undo, 'cleaned and converted')
  undo.props.onClick()
  undo.props.onClick()
  await tick(30)
  assert.equal(mock.composer.draft, plain)
  const offer = find(regs.hint.render(), byText('转为 Markdown'))
  assert.ok(offer, 'back to the offer')
  offer.props.onClick(); await tick(60)
  const row = regs.hint.render()
  assert.ok(find(row, byText('撤销')), 'converted again, row kept')
  assert.equal(find(row, (n: any) => n.props?.role === 'alert'), null, 'no stale error from the second click')
  mock.composer.draft = ''
})

test('review 4: work dropped by a chat switch says what was not written', async () => {
  const cases: [string, (listeners: any, regs: any) => Promise<void>, string][] = [
    ['screenshot', async listeners => { paste(listeners, {}, [{ kind: 'file', type: 'image/png', name: 'image.png' }]) }, '会话已切换，附件块没有加进去'],
    ['Finder file', async listeners => { paste(listeners, { 'text/plain': 'report.pdf' }, [{ kind: 'file', type: '', name: 'report.pdf' }]) }, '会话已切换，附件块没有加进去']
  ]
  for (const [name, act, message] of cases) {
    const g = gate()
    const { ctx, regs, listeners } = makeCtx(async (path: string) => {
      if (path === '/clipboard-files') { await g.wait; return { ok: true, files: [{ path: '/u/report.pdf', is_dir: false }] } }
      return {}
    })
    plugin.register(ctx)
    mock.composer.draft = 'report.pdf'
    await act(listeners, regs)
    await tick(10)
    mock.host.state.focusedSessionId.set('s2')
    const n = mock.calls.length
    g.open(); await tick(20)
    mock.host.state.focusedSessionId.set('s1')
    const notes = mock.calls.slice(n).filter(c => c.method === 'notify').map(c => c.args[0].message)
    assert.deepEqual(notes, [message], name)
  }
  // A transcript.
  const b = audioBackend()
  const { ctx, regs, listeners } = makeCtx(b.fn)
  plugin.register(ctx)
  await pasteAudio(listeners)
  const hold = holdNextRead()
  find(regs.audio.render(), byText('转写')).props.onClick()
  await tick(20)
  mock.host.state.focusedSessionId.set('s2')
  const n = mock.calls.length
  await hold.release()
  mock.host.state.focusedSessionId.set('s1')
  assert.deepEqual(mock.calls.slice(n).filter(c => c.method === 'notify').map(c => c.args[0].message), ['会话已切换，转写结果没有写入'])
  mock.composer.draft = ''
})

test('review 6: 再下载 whose draft write throws gives its row back with the reason instead of staying busy', async () => {
  const { ctx, regs, listeners, store } = makeCtx(perUrl)
  store.limit_images = true; store.max_images = 1
  plugin.register(ctx)
  mock.composer.draft = ''
  await manyWithLeftover(regs, listeners)
  const realSet = mock.host.composer.setDraft
  mock.host.composer.setDraft = async () => { throw new Error('no composer') }
  try {
    find(regs['more-images'].render(), byText('再下载 2 张')).props.onClick(); await tick(30)
  } finally {
    mock.host.composer.setDraft = realSet
  }
  const row = regs['more-images'].render()
  assert.doesNotMatch(textOf(row), /正在下载/, 'not stuck busy')
  assert.match(textOf(row), /再下载没有完成，输入框没有改动/)
  assert.ok(find(row, byText('再下载 2 张')), 'can be tried again')
  mock.composer.draft = ''
})

test('review 5 (D11): a valid number stays saved when a stray key follows, even without leaving the field', async () => {
  const { ctx, regs, store } = makeCtx({ bytes: 0, files: 0, dir: '/c' })
  store.limit_images = true
  plugin.register(ctx)
  const field = () => find(find(regs.settings.render(), (n: any) => n.props?.title === '每次最多下载'), (n: any) => n.type === 'Input')
  field().props.onChange({ target: { value: '30' } })
  field().props.onChange({ target: { value: '30a' } })
  await tick(700) // the page is closed here: no blur
  assert.equal(store.max_images, 30)
})
