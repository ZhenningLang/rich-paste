// rich-paste desktop half. Built by esbuild into desktop/plugin.js (npm run build).
//
// Passive by design (U-CTR-1): the paste listener only reads clipboardData. It
// never calls preventDefault / stopPropagation. It edits the draft when the user
// clicks 「转为 Markdown」, or by itself when the paste decision says so (smart mode,
// dogfood 11-07: pictures inside text, tables, structured documents; always 撤销-able).

import { atom, Button, COMPOSER_AREAS, Tip, Dialog, DialogContent, DialogTitle, host, Input, ListRow, MessageTextContent, SETTINGS_PLUGINS_AREA, ToggleRow, useValue } from '@hermes/plugin-sdk'
import { useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

import { bindI18n, t } from '../../core/i18n.ts'
import { convertHtml, describeSummary, fillImages, missedImageLabel, pasteDecision, pasteShape, smallImages, type SkipReason } from '../../core/convert.ts'
import { conversionSource, prepareHtml, type Prepared } from '../../core/maincontent.ts'
import {
  applyDraftMarkers, AUDIO_EXT_RE, basename, hasChip, chipsToMarkers, insertAfterChip, CONVERTIBLE_EXT_RE, countScreenshots, isImageFile, isPluginCachePath, localImageMarkers,
  locatePasted, refChip, removeMarkers, replaceRange, screenshotChip, VIDEO_EXT_RE, type Draft, type DraftAttachment, type PendingRef,
  hasRefChips, linkFor, looksLikeMarkdown, markerFor, screenshotChipNumbers, type ShotTarget
} from '../../core/markers.ts'
import {
  DEFAULTS, fetchParams, normalizeCount, normalizeSettings, readSettings, STT_MODELS, type NumberKey, type RichPasteSettings, type StorageLike
} from './settings.ts'

const PLUGIN_ID = 'rich-paste'
const STRIP_REFRESH_MS = 1500
const INPUT_REFRESH_MS = 300
/** Long enough for Desktop's submit to clear its toasts first (dogfood 11-10, real run). */
const SEND_NOTE_DELAY_MS = 500
const FETCH_TIMEOUT_MS = 180_000
/** Images downloaded at the same time; each is its own request so progress can be counted. */
const FETCH_CONCURRENCY = 3
/** Desktop stores a paste longer than this as composer-pastes/pasted_content_*.txt instead of
 *  putting it in the composer (apps/desktop/src/app/chat/composer/large-paste.ts:11). */
const DESKTOP_LONG_PASTE_CHARS = 3_000
const PASTE_FILE_RE = /[\\/]composer-pastes[\\/]pasted_content_[\w-]+\.txt$/
const LONG_PASTES_KEY = 'long_pastes'
/** Saved long pastes older than this are dropped on load (the cache keeps images 7 days by default). */
const LONG_PASTE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const LONG_KEY_CHARS = 400

/** Control and zero-width characters Desktop may strip before writing the paste file. */
const strip = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\ufeff]/g, '')
const longKey = (plain: string) => strip(plain).slice(0, LONG_KEY_CHARS)
/** End of the pasted plain text: with the opening and length it tells apart pastes that start alike (review 11-08). */
const LONG_TAIL_CHARS = 200
const longTail = (plain: string) => strip(plain).slice(-LONG_TAIL_CHARS)
/** For comparing with the .txt: the backend reads it with universal newlines, so `\r` never survives there. */
const norm = (text: string) => strip(text).replace(/\r/g, '')
/** One long paste's identity within a chat. Entries saved before 11-08 have no tail. */
const longId = (l: { key: string; tail?: string; chars: number }) => `${l.key}\u0000${l.tail ?? ''}\u0000${l.chars}`

/** The saved long-paste index, minus anything malformed or expired. */
function loadLongPastes(storage: { get: <T>(key: string, fallback: T) => T }): never[] | any[] {
  const raw = storage.get<unknown>(LONG_PASTES_KEY, [])
  if (!Array.isArray(raw)) return []
  const now = Date.now()
  return raw.filter(l => l && typeof l === 'object' && typeof l.sessionId === 'string' && typeof l.key === 'string'
    && typeof l.mdPath === 'string' && typeof l.savedAt === 'number' && now - l.savedAt < LONG_PASTE_TTL_MS)
}
/** Digests of a few attachment files at send; past this the send goes on with order-based binding. */
const DIGEST_TIMEOUT_MS = 5_000

/** Run `task` over `items` with at most `limit` in flight. */
async function inPool<T>(items: T[], limit: number, task: (item: T, index: number) => Promise<void>): Promise<void> {
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next++
      await task(items[index], index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
}
/** Must equal dashboard/plugin_api.py API_VERSION (tests/desktop/sdk-surface checks). */
export const BACKEND_API = 12
/** Images downloaded on their own per paste, whatever the setting (rp_cache.MAX_IMAGES_PER_REQUEST). */
export const MAX_IMAGES_PER_PASTE = 50
const is404 = (err: unknown) => /^404\b/.test(String((err as { message?: unknown })?.message ?? err))

type SessionId = string | null

interface Hint {
  /** One paste: every version of its row (offer → busy → converted → offer after 撤销) keeps this id. */
  id: number
  mode: 'offer' | 'busy' | 'converted'
  /** Pinned composer address: a session id or `'new'`. */
  sessionId: string
  html: string
  /** What is converted: a whole page's parsed article (QA14: no second parse), else `html`; absent = `html`. */
  source?: string | Element
  plain: string
  summary: string
  /** Plain text past Desktop's long-paste limit: Desktop made it a .txt, so the Markdown waits for send. */
  long?: boolean
  /** Images downloaded so far while busy (dogfood 11-07: visible progress). */
  progress?: { done: number; total: number }
  /** Why it converted by itself (smart mode), shown next to 撤销. */
  reason?: string
  /** What an auto conversion swapped, for 撤销: the Markdown it wrote and the text it replaced
   *  (review 11-08: 撤销 swaps only that back, so text typed afterwards stays). */
  swap?: { markdown: string; original: string }
  /** A whole page cut down to its article (0.3.0); `html` is then the article. */
  cleaned?: Cleaned
  /** Busy restoring the full page, not converting (the row says so). */
  restoring?: boolean
  /** Why 撤销 did nothing (0.3.1 D9), shown in the row until it is dismissed or tried again. */
  error?: string
}

/** What 恢复全文 needs (U-BEH-4): the page as pasted (every accepted page may be converted whole, QA16). */
interface Cleaned {
  full: string
  removedChars: number
}

const parseHtml = (html: string) => new DOMParser().parseFromString(html, 'text/html')

interface FetchResult {
  url: string
  path: string | null
  error: string | null
  /** [width, height] in pixels; backends before 11-10 do not send it. */
  size?: number[]
}

interface CacheStats {
  bytes: number
  files: number
  dir: string
}

// Plugin context surface used here (structural; the SDK owns the real type).
interface Ctx {
  storage: StorageLike
  rest: <T>(path: string, opts?: { method?: string; body?: unknown; timeoutMs?: number }) => Promise<T>
  register: (c: Record<string, unknown>) => () => void
  /** Optional: hosts older than the settings-page helper only have `register` (SDK docs). */
  registerSettingsPage?: (page: Record<string, unknown>) => () => void
  addEventListener: (target: EventTarget, type: string, listener: (e: Event) => void, options?: AddEventListenerOptions | boolean) => () => void
  setTimeout: (fn: () => void, ms: number) => () => void
  setInterval: (fn: () => void, ms: number) => () => void
  os: {
    revealPath: (path: string) => Promise<boolean>
    pickOpenPath?: (options?: { defaultPath?: string; title?: string; filters?: { extensions: string[]; name: string }[] }) => Promise<null | string>
  }
  files?: { requestFolder?: () => Promise<{ ok: boolean; folder: { path: string } | null }> }
  onDispose?: (fn: () => void) => void
  /** Plugin locale bundles (Desktop's language); older hosts have none and get English. */
  i18n?: Parameters<typeof bindI18n>[0]
}

/** Busy rows end in dots cycling . → .. → ... (dogfood 11-07); a static … read as stuck.
 *  Fixed width so the text does not jump; reduced motion shows a still "...". */
const BUSY_DOTS_CSS = `
.rp-dots { display: inline-block; width: 1.5em; text-align: left; }
.rp-dots::after { content: '.'; animation: rp-dots 1.2s steps(1, end) infinite; }
@keyframes rp-dots { 0% { content: '.'; } 33% { content: '..'; } 66% { content: '...'; } }
@media (prefers-reduced-motion: reduce) { .rp-dots::after { content: '...'; animation: none; } }
.rp-busy-bar { position: relative; height: 3px; margin: 0 2px; border-radius: 2px; overflow: hidden;
  background: color-mix(in srgb, var(--ui-accent) 18%, transparent); }
.rp-busy-fill { height: 100%; border-radius: 2px; background: var(--ui-accent); transition: width 0.3s ease-out; }
.rp-busy-sweep { width: 30%; animation: rp-busy-sweep 1.1s ease-in-out infinite; }
button.rp-copy-title { font: inherit; color: inherit; background: none; border: 0; padding: 0;
  text-decoration: underline dotted transparent; text-underline-offset: 4px; transition: color 0.15s, text-decoration-color 0.15s; }
button.rp-link { color: var(--ui-accent); }
button.rp-link:hover { text-decoration: underline; text-underline-offset: 3px; }
button.rp-copy-title:hover, button.rp-copy-title:focus-visible { color: var(--ui-accent); text-decoration-color: currentColor; }
@keyframes rp-busy-sweep { 0% { transform: translateX(-100%); } 100% { transform: translateX(340%); } }
@media (prefers-reduced-motion: reduce) { .rp-busy-sweep { animation: none; width: 100%; opacity: 0.5; } }`

/** 预览 (dogfood 11-08, a real Wikipedia paste needed sideways scrolling): nothing inside the
 *  preview may be wider than the window; a wide table scrolls on its own, long words wrap. */
const PREVIEW_CSS = `
.rp-preview { overflow-x: hidden; overflow-wrap: anywhere; }
.rp-preview * { max-width: 100%; min-width: 0; box-sizing: border-box; }
.rp-preview img, .rp-preview video { height: auto; }
.rp-preview pre { white-space: pre-wrap; overflow-wrap: anywhere; }
.rp-preview table { display: block; overflow-x: auto; }
.rp-preview a, .rp-preview code { overflow-wrap: anywhere; word-break: break-word; }
.rp-preview img { margin: 0; }
`
// The last rule (0.3.2, owner 11-17): Typography's \`.prose :where(img) { margin: 2em 0 }\` slid the framed image
// down out of its frame and over the next line. Desktop zeroes it only inside chat messages (styles.css,
// #122100); the preview is not one. Scoped to the plugin's own class, not Desktop's markup (review 11-10).
const PLUGIN_CSS = BUSY_DOTS_CSS + '\n' + PREVIEW_CSS

/** 「正在…」 followed by the animated dots. */
const busyText = (text: string, after = '') =>
  jsxs('span', { children: [text, jsx('span', { className: 'rp-dots', 'aria-hidden': true }), after] })
/** 恢复全文 at work: images counted once they download; Enter sends the draft as it is. */
const restoringText = (p?: { done: number; total: number }) =>
  busyText(p && p.total ? t('downloading', p.done, p.total) : t('restoring'), t('enterSendsDraft'))

/** Inline (Desktop's stylesheet may lack sr-only for plugin markup): read by screen readers, not shown. */
/** Desktop lays the underside out as one wrapping flex row: each plugin row takes a full line (11-08). */
const LINE = { flexBasis: '100%', minWidth: 0 }
const VISUALLY_HIDDEN = { position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0 } as const

const CONVERT_MODE_LABEL = { smart: 'modeSmart', always: 'modeAlways', never: 'modeNever' } as const
const CONVERT_MODE_HELP = { smart: 'modeSmartHelp', always: 'modeAlwaysHelp', never: 'modeNeverHelp' } as const

/** The local STT models offered in settings (11-08). Sizes: Hugging Face model trees, checked 2026-11-08. */
const STT_MODEL_LABEL = { '': 'sttFollow', base: 'sttFast', small: 'sttBetter', turbo: 'sttBest' } as const
const STT_MODEL_HELP = { '': 'sttFollowHelp', base: 'sttBaseHelp', small: 'sttSmallHelp', turbo: 'sttTurboHelp' } as const


/** Desktop keeps warnings until closed. The plugin's warnings only report what already happened
 *  (an image kept as a link, a chat switched), so they leave by themselves; errors still stay. */
const WARNING_MS = 8_000

const notify = (kind: 'info' | 'warning' | 'error' | 'success', message: string, detail?: string) => {
  try {
    host.notify({ kind, message, ...(detail ? { detail } : {}), ...(kind === 'warning' ? { durationMs: WARNING_MS } : {}) })
  } catch {
    // toasts are best-effort
  }
}

const unique = <T,>(items: T[]) => Array.from(new Set(items))

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  const mb = bytes / (1024 * 1024)
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1)} MB`
}

/** Local paths from a Finder copy (`text/uri-list` of file:// URIs), if Desktop exposes them. */
function finderPaths(data: DataTransfer): string[] {
  const list = data.getData('text/uri-list') || ''
  return list
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.startsWith('file://'))
    .map(line => {
      try {
        return decodeURIComponent(new URL(line).pathname)
      } catch {
        return ''
      }
    })
    .filter(Boolean)
}

function isComposerTarget(target: EventTarget | null): boolean {
  return !!target && (target as HTMLElement).isContentEditable === true
}

/** Plain text of copied composer HTML with every chip written as its `data-ref-text`. */
function refTextFromHtml(html: string): string {
  let doc: Document
  try {
    doc = parseHtml(html)
  } catch {
    return ''
  }
  const BLOCK = /^(P|DIV|LI|H[1-6]|BLOCKQUOTE|PRE)$/
  let out = ''
  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        out += child.nodeValue ?? ''
        continue
      }
      if (child.nodeType !== 1) continue
      const el = child as Element
      const ref = el.getAttribute('data-ref-text')
      if (ref) {
        out += ref
        continue
      }
      if (el.nodeName === 'BR') {
        out += '\n'
        continue
      }
      if (el.nodeName === 'SCRIPT' || el.nodeName === 'STYLE' || el.nodeName === 'svg' || el.nodeName === 'SVG') continue
      const block = BLOCK.test(el.nodeName)
      if (block && out && !out.endsWith('\n')) out += '\n'
      walk(el)
      if (block && !out.endsWith('\n')) out += '\n'
    }
  }
  walk(doc.body ?? doc)
  return out.replace(/\u00a0/g, ' ').trim()
}

/** Rows under the composer kept as a list, where each async task changes only the row it owns (0.3.1
 *  D4/D7): `own` puts the task's row in place of `from` (or adds it), and its `show` lands only while the
 *  task's row is still shown — another paste, a send or 忽略 may have taken it away meanwhile. */
function rowList<T>(add: (list: T[], row: T) => T[] = (list, row) => [...list, row]) {
  const list = atom<T[]>([])
  const swap = (prev: T, next: T | null): boolean => {
    const rows = list.get()
    if (!rows.includes(prev)) return false
    list.set(next ? rows.map(x => (x === prev ? next : x)) : rows.filter(x => x !== prev))
    return true
  }
  const drop = (gone: (row: T) => boolean) => {
    const rows = list.get()
    const kept = rows.filter(row => !gone(row))
    if (kept.length !== rows.length) list.set(kept)
  }
  const put = (row: T) => list.set(add(list.get(), row))
  const own = (first: T, from?: T) => {
    let shown: T | null = first
    if (from === undefined || !swap(from, first)) put(first)
    return {
      owns: () => shown !== null && list.get().includes(shown),
      show: (next: T | null) => {
        if (shown === null || !swap(shown, next)) return false
        shown = next
        return true
      }
    }
  }
  return { list, swap, drop, put, own }
}

export default {
  id: PLUGIN_ID,
  name: 'Rich Paste',
  register(ctx: Ctx) {
    bindI18n(ctx.i18n)
    const settings = atom<RichPasteSettings>(readSettings(ctx.storage))
    /** The rows under the composer, one per paste (0.3.1 D4). A new paste's row takes the place of its
     *  chat's settled rows (as the one row did before 0.3.1); rows of conversions still at work stay, so
     *  their result still has somewhere to go, and other chats' rows stay (review 2). */
    const hintRows = rowList<Hint>((list, row) => [...list.filter(x => x.mode === 'busy' || x.sessionId !== row.sessionId), row])
    const hints = hintRows.list
    const { swap: swapHint, drop: dropHints, put: addHint, own: ownRow } = hintRows
    let hintIds = 0
    const draftText = atom('')
    /** Rows whose text was seen in the draft at least once (see checkHintsAgainst). */
    const hintSeen = new WeakSet<Hint>()

    const focusedSession = (): SessionId => host.state.focusedSessionId.get() ?? null
    /** Address pinned at paste time: the focused session, or the SDK's `'new'` draft (never the
     *  bus-resolved `null`, which follows whatever composer is active later — A:S2). */
    const pinnedAddress = (): string => host.state.focusedSessionId.get() ?? 'new'
    const stillActive = (address: string, switched = 'sessionSwitched') => {
      if (pinnedAddress() === address) return true
      notify('warning', t(switched))
      return false
    }
    /** Finder/Raycast paths read for a paste, shown as chips until send (D5/D6). */
    const pendingRefs: PendingRef[] = []
    /** «截图 N» → SHA-256 of the pasted bytes (11-07), matched against the attachment files at send. */
    const screenshotDigests = new Map<string, string>()
    /** Screenshot numbers restart in every chat and after every send (review 11-08): key by chat too,
     *  and forget a chat's numbers once its message has gone. */
    const shotKey = (address: string, n: number) => `${address}\u0000${n}`
    const forgetShots = (address: string) => {
      for (const map of [screenshotDigests]) {
        for (const key of [...map.keys()]) if (key.startsWith(`${address}\u0000`)) map.delete(key)
      }
    }
    /** 预览 (dogfood 11-07): the draft text it shows, or null when closed. */
    const split = atom<string | null>(null)
    /** Audio pasted as file chips, offered for transcription (D10). */
    interface AudioHint { sessionId: string; paths: string[]; busy: boolean }
    const audioHint = atom<AudioHint | null>(null)
    /** The offer's chip was seen in the draft at least once (see refreshDraft). */
    let audioSeen = false
    const consent = atom<{ message: string; resolve: (ok: boolean) => void } | null>(null)
    /** Paths the backend returned this session: the only local images the plugin attaches (D2). */
    const downloaded = new Set<string>()
    const isOwnImage = (path: string) =>
      downloaded.has(path) || isPluginCachePath(path) || pendingRefs.some(r => r.kind === 'image' && r.path === path)
    const readDraft = async (sessionId: SessionId) => (await host.composer.getDraft(sessionId)) ?? ''

    // ---- async work and the draft (0.3.1 D1–D3) ----
    /** Sends per chat. Work started for a chat applies only while no send happened there since. */
    const sends = new Map<string, number>()
    const sendsIn = (address: string) => sends.get(address) ?? 0
    /** Work in flight; a send in its chat cancels it. `announce`: the send then says the message went as it is. */
    const running = new Set<{ sessionId: string; announce: boolean }>()
    const startRun = (sessionId: string, announce = false) => {
      const run = { sessionId, announce }
      const at = sendsIn(sessionId)
      running.add(run)
      return { live: () => sendsIn(sessionId) === at, end: () => { running.delete(run) } }
    }
    /** Thrown inside a draft job whose work no longer applies; withDraft turns it into its result. */
    const STALE = Symbol('stale')
    interface DraftJob {
      /** The draft now. Checked before and after the read. */
      read: () => Promise<string>
      set: (next: string) => Promise<boolean>
      insert: (text: string, mode: 'inline' | 'block') => Promise<boolean>
    }
    const draftQueues = new Map<string, Promise<void>>()
    /** Run `fn` alone in the chat's draft queue: queued draft jobs of that chat wait until it is done. */
    const inDraftQueue = async <T,>(address: string, fn: () => Promise<T>): Promise<T> => {
      const before = draftQueues.get(address) ?? Promise.resolve()
      let release!: () => void
      const turn = new Promise<void>(resolve => { release = resolve })
      const tail = before.then(() => turn)
      draftQueues.set(address, tail)
      try {
        await before
        return await fn()
      } finally {
        release()
        if (draftQueues.get(address) === tail) draftQueues.delete(address)
      }
    }
    /** One read-modify-write of a chat's draft at a time (D3): jobs for a chat run whole, in order, so a
     *  write never rests on a draft read before another job's write. Every read and write first checks that
     *  `live()` holds (no send cancelled the work) and the chat is still the one in front (D1/D2); a job that
     *  no longer applies stops there and resolves to STALE (a chat switch says so, once, with `switched`:
     *  the i18n key naming what was not written). */
    const withDraft = async <T,>(address: string, live: () => boolean, job: (d: DraftJob) => Promise<T>, switched = 'sessionSwitched'): Promise<T | typeof STALE> => {
      let warned = false
      const check = () => {
        if (!live()) throw STALE
        if (pinnedAddress() !== address) {
          if (!warned) notify('warning', t(switched))
          warned = true
          throw STALE
        }
      }
      try {
        return await inDraftQueue(address, async () => {
          check()
          return job({
            read: async () => {
              check()
              const draft = await readDraft(address)
              check()
              return draft
            },
            set: async next => {
              check()
              return host.composer.setDraft(address, next)
            },
            insert: async (text, mode) => {
              check()
              return host.composer.insertText(address, text, { mode })
            }
          })
        })
      } catch (err) {
        if (err === STALE) return STALE
        throw err
      }
    }

    // ---- stale backend (D7): the gateway mounts plugin routes once, so after an update it keeps
    // serving the old backend until restarted. Tip only on proof: /version is missing while a
    // route every version has still answers, or /version reports a different api. Network
    // errors, a stopped gateway or a disabled plugin never raise it.
    type Tip = 'restart' | 'reload'
    const tip = atom<Tip | null>(null)
    let tipDismissed = false
    const checkBackend = async (): Promise<Tip | null> => {
      let found: Tip | null = null
      try {
        const res = await ctx.rest<{ api?: unknown }>('/version')
        const api = typeof res?.api === 'number' ? res.api : null
        if (api !== null && api < BACKEND_API) found = 'restart'
        else if (api !== null && api > BACKEND_API) found = 'reload'
      } catch (err) {
        if (is404(err)) {
          try {
            await ctx.rest('/cache-stats')
            found = 'restart'
          } catch {
            found = null
          }
        }
      }
      tip.set(found)
      return found
    }
    const restartMessage = () => t('restartGateway')
    /** Where a cache-writing route writes, and the user's cleanup setting so it can clear expired days (0.3.1 D13). */
    const cacheBody = (s = settings.get()) => ({ cache_dir: s.cache_dir || null, cleanup: fetchParams(s).cleanup })

    const updateSettings = (patch: Partial<Record<keyof RichPasteSettings, unknown>>) => {
      const current = settings.get()
      const next = normalizeSettings({ ...current, ...patch })
      const changed = (Object.keys(next) as (keyof RichPasteSettings)[]).filter(key => next[key] !== current[key])
      if (!changed.length) return
      settings.set(next)
      for (const key of changed) ctx.storage.set(key, next[key])
    }

    const hintById = (id: number) => hints.get().find(x => x.id === id) ?? null
    /** dogfood 11-10: a row stays until sent, 忽略/Esc, or the text it is about leaves the draft
     *  (deleted, or the composer emptied). It only goes once that text was seen in the draft, so a
     *  poll that runs before the paste lands does not take it away. Long pastes live in an attachment. */
    const checkHintsAgainst = (draft: string) => {
      const here = pinnedAddress()
      dropHints(h => {
        if (h.mode === 'busy' || h.long || h.error || h.sessionId !== here) return false
        const present = h.mode === 'converted'
          ? Boolean(h.swap?.markdown) && draft.includes(h.swap!.markdown)
          : Boolean(h.plain.trim()) && locatePasted(draft, h.plain) !== null
        if (present) hintSeen.add(h)
        return !present && hintSeen.has(h)
      })
    }

    let refreshing = false
    const refreshDraft = async () => {
      if (refreshing) return
      refreshing = true
      try {
        const live = await host.composer.getDraft(focusedSession())
        const text = live ?? ''
        if (text !== draftText.get()) draftText.set(text)
        if (typeof live === 'string') checkHintsAgainst(live)
        // An audio offer whose chips were all deleted goes too (11-08); only on a live answer, and only
        // once a chip was seen: right after the paste Desktop can still answer with the draft from
        // before the chip went in, which took the offer away at once (dogfood 11-10, real run).
        const a = audioHint.get()
        if (typeof live === 'string' && a && !a.busy && a.sessionId === pinnedAddress()) {
          if (a.paths.some(path => hasChip(live, 'file', path))) audioSeen = true
          else if (audioSeen) audioHint.set(null)
        }
      } catch {
        // no live composer: keep the last value
      } finally {
        refreshing = false
      }
    }

    // ---- convert (U-BEH-2/3) ----
    /** Download web images one request each (progress 1/3). The count limit is the caller's;
     *  the size limit is the backend's. Every request carries the user's cache cleanup setting; the
     *  backend runs the cleanup at most once an hour (0.3.1 D13). */
    const downloadImages = async (
      srcs: string[], s: RichPasteSettings, live: () => boolean, onProgress: (done: number, total: number) => void
    ): Promise<{ map: Record<string, string>; notes: Record<string, SkipReason>; sizes: Record<string, number[] | undefined> }> => {
      const map: Record<string, string> = {}
      const notes: Record<string, SkipReason> = {}
      const sizes: Record<string, number[] | undefined> = {}
      if (!srcs.length) return { map, notes, sizes }
      const params = fetchParams(s)
      let done = 0
      const report = () => { if (live()) onProgress(done, srcs.length) }
      report()
      await inPool(srcs, FETCH_CONCURRENCY, async src => {
        try {
          const res = await ctx.rest<{ results: FetchResult[] }>('/fetch-images', {
            method: 'POST',
            // Chromium's clipboard HTML carries no source page URL, so no Referer is sent.
            body: { ...params, urls: [src], limits: { ...params.limits, max_images: null } },
            timeoutMs: FETCH_TIMEOUT_MS
          })
          const r = res.results?.[0]
          if (r?.path) {
            map[src] = r.path
            sizes[src] = r.size
            downloaded.add(r.path)
          } else if (r?.error === 'over_limit') {
            notes[src] = 'count'
          } else if (r?.error === 'too_large') {
            notes[src] = 'size'
          }
        } catch {
          // backend off or this image failed: it stays a link
        } finally {
          done += 1
          report()
        }
      })
      return { map, notes, sizes }
    }

    /** Web images the count limit held back, offered as 再下载 N 张 for that paste (11-07). */
    interface Leftover {
      sessionId: string
      images: { src: string; alt: string; n: number }[]
      busy?: { done: number; total: number }
      /** The long paste these belong to (its plain text), instead of the draft. */
      long?: string
      /** The paste (hint id) these belong to: 再下载 fills only the Markdown its 撤销 row wrote. */
      of?: number
      /** The Markdown that paste wrote, for telling its links from another paste's once its row is gone. */
      markdown?: string
      /** Why the last 再下载 did not finish (review 6); the row offers it again. */
      error?: string
    }
    /** Long pastes converted aside, waiting to replace Desktop's .txt at send (11-07). The Markdown
     *  lives in a cache file (mdPath) and storage keeps only this index, so a reload keeps them. */
    interface LongPaste {
      sessionId: string
      /** Opening of the pasted plain text (control chars stripped): finds the .txt at send. */
      key: string
      /** End of the pasted plain text (control chars stripped), checked against the .txt's end. */
      tail?: string
      chars: number
      images: number
      savedAt: number
      mdPath?: string | null
      markdown?: string
      /** 收起: the row is hidden; the send still swaps the .txt if it is attached (11-08). */
      hidden?: boolean
      /** Kept the article only (0.3.0). In memory only: after a reload the row has no 恢复全文. */
      cleaned?: Cleaned
      /** A send could not swap its .txt for the Markdown, so it went as plain text (0.3.1 D10): the row
       *  stays and says so, until 忽略 or the next send. */
      failed?: boolean
    }
    const longPastes = atom<LongPaste[]>(loadLongPastes(ctx.storage))
    const setLongs = (next: LongPaste[]) => {
      longPastes.set(next)
      ctx.storage.set(LONG_PASTES_KEY, next.filter(l => l.mdPath).map(({ markdown: _m, cleaned: _c, ...index }) => index))
    }
    const sameLong = (a: LongPaste, b: LongPaste) => a === b || (a.sessionId === b.sessionId && longId(a) === longId(b))
    /** The long paste whose 恢复全文 is running, with its download progress. */
    const longRestoring = atom<{ entry: LongPaste; progress?: { done: number; total: number } } | null>(null)
    const markdownOf = async (l: LongPaste): Promise<string | null> => {
      if (typeof l.markdown === 'string') return l.markdown
      if (!l.mdPath) return null
      try {
        const res = await ctx.rest<{ markdown: string | null }>('/read-markdown', { method: 'POST', body: { path: l.mdPath }, timeoutMs: DIGEST_TIMEOUT_MS })
        return typeof res?.markdown === 'string' ? res.markdown : null
      } catch (err) {
        if (is404(err)) void checkBackend()
        return null
      }
    }
    /** Write the Markdown to the cache and remember where; the entry stays usable in memory if this fails. */
    /** Write Markdown to the cache; its path, or null when the backend could not. */
    const saveMarkdown = async (markdown: string | undefined): Promise<string | null> => {
      try {
        const res = await ctx.rest<{ path: string | null }>('/save-markdown', {
          method: 'POST',
          body: { markdown, ...cacheBody() },
          timeoutMs: FETCH_TIMEOUT_MS
        })
        return typeof res?.path === 'string' && res.path ? res.path : null
      } catch (err) {
        if (is404(err)) void checkBackend()
        return null
      }
    }
    const keepOnDisk = async (entry: LongPaste) => {
      const path = await saveMarkdown(entry.markdown)
      if (!path) return
      // Only while the entry still holds this Markdown: a 恢复全文 saved meanwhile keeps its own file.
      setLongs(longPastes.get().map(l => (sameLong(l, entry) && l.markdown === entry.markdown ? { ...l, mdPath: path } : l)))
    }
    /** 再下载 rows (0.3.1 D7): each belongs to its chat and its paste; a paste's new row replaces its old one. */
    const sameSource = (a: Leftover, b: Leftover) => a.sessionId === b.sessionId && (a.long !== undefined ? a.long === b.long : a.of !== undefined && a.of === b.of)
    const leftoverRows = rowList<Leftover>((list, row) => [...list.filter(x => !sameSource(x, row)), row])
    const leftovers = leftoverRows.list
    /** A paste's 再下载 row after converting it: its images held back, or none (its old row goes). */
    const setLeftoverFor = (source: Omit<Leftover, 'images'>, images: Leftover['images']) => {
      const row: Leftover = { ...source, images }
      if (images.length) leftoverRows.put(row)
      else leftoverRows.drop(x => sameSource(x, row))
    }

    const fetchMore = async (lo: Leftover) => {
      const { live, end } = startRun(lo.sessionId)
      const mine = leftoverRows.own({ ...lo, busy: { done: 0, total: lo.images.length }, error: undefined }, lo)
      const settled = () => { mine.show(null) }
      try {
        const { map, notes } = await downloadImages(lo.images.map(i => i.src), settings.get(), live, (done, total) => {
          mine.show({ ...lo, busy: { done, total }, error: undefined })
        })
        if (!live()) return
        if (!stillActive(lo.sessionId, 'switchedImages')) {
          settled()
          return
        }
        const entry = lo.long !== undefined ? longPastes.get().find(l => l.sessionId === lo.sessionId && longId(l) === lo.long) : null
        const entryMarkdown = entry ? await markdownOf(entry) : null
        if (lo.long !== undefined && (!entry || entryMarkdown === null)) {
          settled()
          return
        }
        const failed: number[] = []
        const sized: number[] = []
        for (const image of lo.images) if (!map[image.src]) (notes[image.src] === 'size' ? sized : failed).push(image.n)
        // A row with 撤销 / 恢复全文 finds its paste by the Markdown it wrote. Then the images go only into
        // that Markdown, found exactly once, and the row follows it; anything else (the Markdown twice or
        // gone, a link outside it) changes nothing and the row goes (fail-closed, orchestrator ruling
        // 2026-11-11 21:4x; review A: a second identical paste took the first one's images and 撤销).
        const count = (text: string, part: string) => text.split(part).length - 1
        const fill = (draft: string, owner: Hint | null, own = false): { next: string; part: string } | null => {
          let start = 0
          let stop = draft.length
          if (owner) {
            start = draft.indexOf(owner.swap!.markdown)
            stop = start + owner.swap!.markdown.length
            if (start < 0 || draft.indexOf(owner.swap!.markdown, start + 1) >= 0) return null
          }
          let part = draft.slice(start, stop)
          for (const image of lo.images) {
            const from = linkFor(missedImageLabel('count'), image.alt, image.src)
            const path = map[image.src]
            const to = path ? markerFor(image.alt, path) : linkFor(missedImageLabel(notes[image.src]), image.alt, image.src)
            // Without its row a paste is found by its links only: a link more often in the draft than in the
            // Markdown this paste wrote (the same page pasted again) could be another paste's, so nothing
            // changes (0.3.1 D7: the row can outlive its 撤销).
            if (!owner && !own && lo.markdown !== undefined && count(part, from) > count(lo.markdown, from)) return null
            if (part.includes(from)) part = part.replace(from, () => to) // a function: `$` in alt or URL is text, not a pattern
            else if (owner && draft.includes(from)) return null
          }
          return { next: draft.slice(0, start) + part + draft.slice(stop), part }
        }
        let mismatch = false
        let owner = null as Hint | null
        if (entry) {
          const filled = fill(entryMarkdown!, null, true)!
          const updated: LongPaste = { ...entry, markdown: filled.next, images: entry.images + Object.keys(map).length, mdPath: null }
          setLongs(longPastes.get().map(l => (l === entry ? updated : l)))
          void keepOnDisk(updated)
        } else {
          const wrote = await withDraft(lo.sessionId, live, async d => {
            const draft = await d.read()
            const h = lo.of === undefined ? null : hintById(lo.of)
            owner = h && h.mode === 'converted' && h.sessionId === lo.sessionId && h.swap?.markdown ? h : null
            const filled = fill(draft, owner)
            if (!filled) {
              mismatch = true
              return
            }
            if ((await d.set(filled.next)) && owner) {
              const next = { ...owner, swap: { ...owner.swap!, markdown: filled.part } }
              if (swapHint(owner, next) && hintSeen.has(owner)) hintSeen.add(next)
            }
          }, 'switchedImages')
          if (wrote === STALE) {
            settled()
            return
          }
        }
        if (mismatch) {
          notify('warning', t('swapMismatch'))
          if (owner) swapHint(owner, null)
          void refreshDraft()
          settled()
          return
        }
        if (failed.length) notify('warning', t('imagesFailed', failed))
        if (sized.length) notify('info', t('imagesTooBig', sized))
        void refreshDraft()
        settled()
      } catch {
        // The draft could not be read or written: the row comes back, saying so, instead of staying busy.
        if (live()) mine.show({ ...lo, busy: undefined, error: t('moreFailed') })
      } finally {
        end()
      }
    }

    /** HTML → Markdown with its web images downloaded (U-BEH-2/3); null once `live` turns false.
     *  Converting a paste and 恢复全文 both come through here, so both get the same image limits. */
    interface Rendered {
      markdown: string
      images: number
      failed: number[]
      sizeSkipped: number[]
      small: number
      countSkipped: { src: string; alt: string; n: number }[]
    }
    const render = async (html: string | Element, live: () => boolean, onProgress: (done: number, total: number) => void): Promise<Rendered | null> => {
      const s = settings.get()
      // 「第 k 张」 counts every image in page order; only http(s)/data images can be downloaded.
      const converted = convertHtml(html)   // one turndown pass (D3)
      const allImages = unique(converted.images.map(image => image.src))
      const sources = allImages.filter(src => /^(https?:|data:image\/)/i.test(src))
      const failed = allImages.flatMap((src, i) => (sources.includes(src) ? [] : [i + 1]))
      // The count limit is applied here so each image can be its own request (progress 1/3).
      // Even «no limit» stops at MAX_IMAGES_PER_PASTE (review 11-10); the rest get «Download N more».
      const allowed = sources.slice(0, s.limit_images ? Math.min(s.max_images, MAX_IMAGES_PER_PASTE) : MAX_IMAGES_PER_PASTE)
      const { map, notes, sizes } = await downloadImages(allowed, s, live, onProgress)
      const small = smallImages(sizes, Object.keys(map))
      small.forEach(src => { delete map[src]; notes[src] = 'small' })
      sources.slice(allowed.length).forEach(src => { notes[src] = 'count' })
      if (!live()) return null
      const countSkipped: { src: string; alt: string; n: number }[] = []
      const sizeSkipped: number[] = []
      sources.forEach(src => {
        if (map[src] || notes[src] === 'small') return
        const n = allImages.indexOf(src) + 1
        if (notes[src] === 'count') countSkipped.push({ src, alt: converted.images.find(i => i.src === src)?.alt ?? '', n })
        else if (notes[src] === 'size') sizeSkipped.push(n)
        else failed.push(n)
      })
      failed.sort((a, b) => a - b)
      return { markdown: fillImages(converted, map, notes), images: Object.keys(map).length, failed, sizeSkipped, small: small.length, countSkipped }
    }
    const reportImages = (r: Rendered) => {
      if (r.failed.length) notify('warning', t('imagesFailed', r.failed))
      if (r.sizeSkipped.length) notify('info', t('imagesTooBig', r.sizeSkipped))
      if (r.small) notify('info', t('smallSkipped', r.small))
    }

    /** Sending a chat cancels every conversion of its own (dogfood 11-07: Enter = send as is; review 11-08:
     *  a second paste must not hide the first one from the cancel). */
    const convert = async (h: Hint, auto: boolean) => {
      const { live, end } = startRun(h.sessionId, true)
      const row = ownRow({ ...h, mode: 'busy' }, h)
      try {
        const r = await render(h.source ?? h.html, live, (done, total) => {
          row.show({ ...h, mode: 'busy', progress: { done, total } })
        })
        if (!r) return
        const { markdown, countSkipped } = r
        if (h.long) {
          // Desktop holds this paste as a .txt attachment: keep the Markdown aside; at send it replaces
          // that file in the message (11-07). Writing it into the composer would send the text twice.
          const plain = h.plain.trim()
          const key = longKey(plain)
          const entry: LongPaste = {
            sessionId: h.sessionId, key, tail: longTail(plain), chars: plain.length, images: r.images, savedAt: Date.now(), markdown,
            ...(h.cleaned ? { cleaned: h.cleaned } : {})
          }
          setLongs([...longPastes.get().filter(l => !sameLong(l, entry)), entry])
          void keepOnDisk(entry)
          reportImages(r)
          setLeftoverFor({ sessionId: h.sessionId, long: longId(entry) }, countSkipped)
          row.show(null)
          return
        }
        let original = ''
        const wrote = await withDraft(h.sessionId, live, async d => {
          const draft = await d.read()
          const range = h.plain.trim() ? locatePasted(draft, h.plain) : null
          if (range && (await d.set(replaceRange(draft, range, markdown)))) {
            original = draft.slice(range.start, range.end)
            return
          }
          await d.insert(markdown, 'block')
          notify('info', h.plain.trim() ? t('appendedNoOriginal') : t('appended'))
        })
        if (wrote === STALE) {
          row.show(null) // switched chats (a send already took the row away)
          return
        }
        reportImages(r)
        // Images held back by the count limit: the row below offers 再下载 for this paste (11-07).
        setLeftoverFor({ sessionId: h.sessionId, of: h.id, markdown }, countSkipped)
        void refreshDraft()
        // A cleaned page keeps its row after the button too: it carries 恢复全文 (U-BEH-4/6).
        row.show(auto || h.cleaned ? { ...h, mode: 'converted', swap: { markdown, original } } : null)
      } catch (err) {
        if (!live()) return
        row.show(null)
        try {
          host.notifyError(err, t('convertFailed'))
        } catch {
          notify('error', t('convertFailed'))
        }
      } finally {
        end()
      }
    }

    /** 恢复全文 in the draft (U-BEH-4): the full page converted, swapped for the article Markdown this
     *  paste wrote (located as 撤销 does), so text typed since stays. 撤销 afterwards still gives back the
     *  pasted plain text. Cancelled by a send like any conversion; a failure leaves the article version. */
    const restoreFull = async (h: Hint) => {
      const cleaned = h.cleaned
      const swap = h.swap
      if (!cleaned || !swap) return
      const { live, end } = startRun(h.sessionId, true)
      // Only this restore's own row is updated: a second paste meanwhile keeps its row.
      const row = ownRow({ ...h, mode: 'busy', restoring: true }, h)
      const show = row.show
      try {
        const r = await render(cleaned.full, live, (done, total) => show({ ...h, mode: 'busy', restoring: true, progress: { done, total } }))
        if (!r) return
        // A send or a switch while the draft was being read: that draft is the one sent (review A, 11-11).
        const outcome = await withDraft(h.sessionId, live, async d => {
          const draft = await d.read()
          const at = draft.lastIndexOf(swap.markdown)
          // The article Markdown is gone from the draft: nothing left for this row to act on.
          if (at < 0) return 'gone'
          // The same article is in the draft twice (pasted again): which one is this paste's is unknown.
          if (draft.indexOf(swap.markdown) !== at) return 'twice'
          return (await d.set(replaceRange(draft, { start: at, end: at + swap.markdown.length }, r.markdown))) ? 'done' : 'refused'
        })
        if (outcome === STALE) {
          if (live()) show(null)
          return
        }
        if (outcome !== 'done') {
          notify('warning', t(outcome === 'twice' ? 'restoreAmbiguous' : 'restoreEdited'))
          show(outcome === 'gone' ? null : h)
          return
        }
        reportImages(r)
        if (row.owns()) setLeftoverFor({ sessionId: h.sessionId, of: h.id, markdown: r.markdown }, r.countSkipped)
        void refreshDraft()
        show({ ...h, mode: 'converted', html: cleaned.full, source: undefined, cleaned: undefined, swap: { markdown: r.markdown, original: swap.original } })
      } catch {
        if (!live()) return
        show(h)
        notify('error', t('restoreFailed'))
      } finally {
        end()
      }
    }

    /** 恢复全文 for a long paste: the full page is converted and saved; only once the new file is saved
     *  does the entry switch to it (key, tail and length stay, so the send still finds its .txt). */
    const restoreLong = async (l: LongPaste) => {
      const cleaned = l.cleaned
      if (!cleaned || longRestoring.get()) return
      const { live, end } = startRun(l.sessionId, true)
      longRestoring.set({ entry: l })
      // The same paste made again meanwhile replaced this entry: savedAt tells the two apart.
      const current = () => longPastes.get().find(x => sameLong(x, l) && x.savedAt === l.savedAt)
      try {
        const r = await render(cleaned.full, live, (done, total) => longRestoring.set({ entry: l, progress: { done, total } }))
        if (!r || !current()) return
        const path = await saveMarkdown(r.markdown)
        const entry = current()
        if (!live() || !entry) return
        if (!path) {
          notify('warning', t('restoreFailed'))
          return
        }
        const updated: LongPaste = { ...entry, markdown: r.markdown, mdPath: path, images: r.images, cleaned: undefined }
        setLongs(longPastes.get().map(x => (x === entry ? updated : x)))
        reportImages(r)
        // Only this paste's 再下载 row changes; another paste's row stays.
        setLeftoverFor({ sessionId: l.sessionId, long: longId(updated) }, r.countSkipped)
      } catch {
        if (live()) notify('error', t('restoreFailed'))
      } finally {
        end()
        if (longRestoring.get()?.entry === l) longRestoring.set(null)
      }
    }

    /** At send: each long paste whose .txt is still attached is replaced by its Markdown, appended to
     *  the text (images then interleave as usual). Unmatched ones are done with: the user removed the file.
     *  `failed`: the ones whose Markdown could not be used (the .txt could not be read, or the cached .md is
     *  gone); their .txt goes as it is and the caller says so (0.3.1 D10). */
    const withLongPastes = async (draft: Draft, longs: LongPaste[]): Promise<{ draft: Draft; failed: LongPaste[] }> => {
      const attachments = Array.isArray(draft.attachments) ? draft.attachments : []
      const candidates = attachments.filter(a => a && a.kind === 'file' && typeof a.path === 'string' && PASTE_FILE_RE.test(a.path))
      if (!candidates.length) return { draft, failed: [] }
      let files: Record<string, { chars: number; head: string; tail?: string } | null>
      try {
        files = (await ctx.rest<{ files: typeof files }>('/paste-files', { method: 'POST', body: { paths: candidates.map(a => a.path) }, timeoutMs: DIGEST_TIMEOUT_MS })).files ?? {}
      } catch (err) {
        if (is404(err)) void checkBackend()
        return { draft, failed: longs }
      }
      const failed: LongPaste[] = []
      const replaced = new Set<unknown>()
      const parts: string[] = []
      // Same opening, same end (when both sides know it), and the closest length wins: two pastes that
      // start alike each find their own file (review 11-08).
      const fits = (long: LongPaste, info: { chars: number; head: string; tail?: string }) => {
        const head = norm(info.head)
        const key = norm(long.key)
        if (!head || !(key.startsWith(head) || head.startsWith(key))) return false
        if (typeof info.tail !== 'string' || typeof long.tail !== 'string') return true
        const tail = norm(info.tail)
        const mine = norm(long.tail)
        return !!tail && (mine.endsWith(tail) || tail.endsWith(mine))
      }
      // A .txt the backend could not read may be any of them: a paste without a match then counts as failed,
      // not as removed (review 1).
      const unreadable = candidates.some(a => !files[a.path as string])
      for (const long of longs) {
        let match: (typeof candidates)[number] | undefined
        for (const a of candidates) {
          const info = files[a.path as string]
          if (!info || replaced.has(a) || !fits(long, info)) continue
          if (!match || Math.abs(info.chars - long.chars) < Math.abs(files[match.path as string]!.chars - long.chars)) match = a
        }
        if (!match) {
          if (unreadable) failed.push(long)
          continue
        }
        const markdown = await markdownOf(long)
        if (markdown === null) {
          failed.push(long) // the cache was cleaned: Desktop's plain .txt goes as it is
          continue
        }
        replaced.add(match)
        parts.push(markdown)
      }
      if (!parts.length) return { draft, failed }
      const text = [draft.text.trimEnd(), ...parts].filter(Boolean).join('\n\n')
      return { draft: { ...draft, text, attachments: attachments.filter(a => !replaced.has(a)) }, failed }
    }

    /** A toast raised while the send middleware runs is wiped: Desktop calls clearNotifications() as it
     *  submits, right after the middleware returns (use-middleware-submit.ts → submit.ts). Show it after. */
    const notifyAfterSend = (kind: 'info' | 'warning', message: string) => {
      ctx.setTimeout(() => notify(kind, message), SEND_NOTE_DELAY_MS)
    }

    /** A row button that removes its own row left keyboard focus nowhere (the window corner); put the
     *  caret back in the composer (dogfood 11-10, real run). */
    const backToComposer = () => {
      ctx.setTimeout(() => { try { host.composer.focus?.(focusedSession()) } catch { /* older hosts */ } }, 0)
    }

    /** On send (dogfood 11-07): the message goes as it is. A conversion still running for this chat is
     *  cancelled so its result never lands in the emptied composer; an offer or 撤销 row goes too. */
    const onSend = (address: string) => {
      sends.set(address, sendsIn(address) + 1)
      const mine = [...running].filter(run => run.sessionId === address)
      mine.forEach(run => running.delete(run))
      if (mine.some(run => run.announce)) notifyAfterSend('info', t('sentAsIs'))
      dropHints(h => h.sessionId === address)
      leftoverRows.drop(lo => lo.sessionId === address)
    }

    /** 撤销 puts the pasted text back and offers 转为 Markdown again (dogfood 11-10: after 撤销 there
     *  was nowhere left to convert from). */
    const undo = async (shownAs: Hint) => {
      const h = hintById(shownAs.id) ?? shownAs
      const swap = h.swap
      let outcome: 'done' | 'gone' | 'twice' | 'refused' = 'gone'
      if (swap?.markdown) {
        const { live, end } = startRun(h.sessionId)
        const res = await withDraft(h.sessionId, live, async d => {
          const draft = await d.read()
          const at = draft.indexOf(swap.markdown)
          if (at < 0) return 'gone'
          // The same Markdown twice: which one is this paste's is unknown, so nothing is guessed (0.3.1 D9).
          if (draft.lastIndexOf(swap.markdown) !== at) return 'twice'
          return (await d.set(replaceRange(draft, { start: at, end: at + swap.markdown.length }, swap.original))) ? 'done' : 'refused'
        }, 'switchedUndo').finally(end)
        if (res === STALE) return // sent or switched: the row went with it, or stays for its chat
        outcome = res
      }
      const current = hintById(h.id) ?? h
      if (outcome === 'done') {
        // Only now does the row change: it turns back into its own offer, in place; other pastes' rows stay.
        leftoverRows.drop(lo => lo.sessionId === h.sessionId && lo.of === h.id)
        swapHint(current, { ...h, mode: 'offer', swap: undefined, reason: undefined, error: undefined })
      } else if (current.mode === 'converted') {
        // Only on a row that still offers 撤销: a second click queued behind a successful one finds the
        // row already back to its offer, where an error would never show (review 3).
        swapHint(current, { ...current, error: t(outcome === 'twice' ? 'undoAmbiguous' : 'undoEdited') })
      }
      void refreshDraft()
    }

    /** Chips for pasteboard entries, remembered so they become attachments on send. */
    const chipsFor = (entries: { path: string; isDir: boolean }[]): string[] =>
      entries.map(e => {
        const kind = e.isDir ? 'folder' : isImageFile(e.path) ? 'image' : 'file'
        if (!pendingRefs.some(r => r.path === e.path && r.kind === kind)) pendingRefs.push({ path: e.path, kind })
        return refChip(kind, e.path)
      })
    const offerTranscription = (sessionId: string, entries: { path: string; isDir: boolean }[]) => {
      const paths = entries.filter(e => !e.isDir && AUDIO_EXT_RE.test(e.path)).map(e => e.path)
      if (paths.length) {
        audioSeen = false
        audioHint.set({ sessionId, paths, busy: false })
      }
    }
    /** Several chips become a Markdown list, one per line (D8). */
    const asList = (chips: string[]) => chips.map(c => `- ${c}`).join('\n')

    /** File/folder paths on the macOS pasteboard for this paste (D5/D6). Chromium names only
     *  the first file of a multi-file copy: when the pasteboard's first entry is that file, all
     *  entries are this paste; otherwise only entries named in the paste are kept. */
    const pasteboardEntries = async (names: string[]): Promise<{ path: string; isDir: boolean }[]> => {
      if (!names.length) return []
      try {
        const res = await ctx.rest<{ ok?: boolean; files?: { path?: unknown; is_dir?: unknown }[] }>('/clipboard-files')
        const all = (res?.ok && Array.isArray(res.files) ? res.files : [])
          .filter(f => typeof f?.path === 'string')
          .map(f => ({ path: f.path as string, isDir: f.is_dir === true }))
        if (all.length && basename(all[0].path) === names[0]) return all
        const wanted = new Set(names)
        return all.filter(e => wanted.has(basename(e.path)))
      } catch (err) {
        if (is404(err)) await checkBackend()
        return []
      }
    }

    /** Send-time PNG for formats Desktop cannot preview (TIFF from Raycast, HEIC, BMP, AVIF).
     *  Never throws: a failed conversion keeps the original, Hermes then transcodes it itself. */
    const convertImages = async (draft: Draft): Promise<Draft> => {
      const attachments = Array.isArray(draft.attachments) ? draft.attachments : []
      if (!attachments.some(a => a?.kind === 'image' && typeof a.path === 'string' && CONVERTIBLE_EXT_RE.test(a.path))) return draft
      const s = settings.get()
      const next: DraftAttachment[] = []
      for (const a of attachments) {
        if (a?.kind !== 'image' || typeof a.path !== 'string' || !CONVERTIBLE_EXT_RE.test(a.path)) {
          next.push(a)
          continue
        }
        try {
          const res = await ctx.rest<{ path?: string | null }>('/to-png', {
            method: 'POST',
            body: { path: a.path, ...cacheBody(s) },
            timeoutMs: FETCH_TIMEOUT_MS
          })
          if (typeof res?.path === 'string' && res.path) {
            const { previewUrl: _p, thumbnailUrl: _t, ...rest } = a as DraftAttachment & { previewUrl?: unknown; thumbnailUrl?: unknown }
            next.push({ ...rest, path: res.path, label: basename(a.label || a.path).replace(CONVERTIBLE_EXT_RE, '') + '.png' })
            continue
          }
        } catch (err) {
          if (is404(err)) void checkBackend()  // keep the original; Hermes transcodes it itself
        }
        next.push(a)
      }
      return { ...draft, attachments: next }
    }

    /** Upload a pasted image as a preview copy (D9). Silent on any failure. */
    const savePreview = async (file: (Blob & { size: number; type: string }) | null | undefined): Promise<{ path: string | null; sha256: string | null } | null> => {
      if (!file || typeof file.arrayBuffer !== 'function' || file.size > 20 * 1024 * 1024) return null
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        let binary = ''
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
        const res = await ctx.rest<{ path?: string | null; sha256?: string | null }>('/save-preview', {
          method: 'POST',
          body: { data_url: `data:${file.type || 'image/png'};base64,${btoa(binary)}`, ...cacheBody() },
          timeoutMs: FETCH_TIMEOUT_MS
        })
        return {
          path: typeof res?.path === 'string' && res.path ? res.path : null,
          sha256: typeof res?.sha256 === 'string' && res.sha256 ? res.sha256 : null
        }
      } catch (err) {
        if (is404(err)) void checkBackend()
        return null
      }
    }

    /** At send (dogfood 11-07): pin each «截图 N» to the image attachment with the same bytes; one whose
     *  attachment was removed is dropped. Unknown digests or an old backend keep the order-based binding. */
    const shotTargets = async (draft: Draft, address: string): Promise<ShotTarget> => {
      const keep: ShotTarget = () => undefined
      if (!screenshotChipNumbers(draft?.text ?? '').some(n => screenshotDigests.has(shotKey(address, n)))) return keep
      const images = (Array.isArray(draft.attachments) ? draft.attachments : []).filter(a => a && a.kind === 'image')
      const paths = images.map(a => a.path).filter((p): p is string => typeof p === 'string' && !!p)
      let digests: Record<string, string | null> = {}
      if (paths.length) {
        try {
          digests = (await ctx.rest<{ digests: Record<string, string | null> }>('/file-digests', { method: 'POST', body: { paths }, timeoutMs: DIGEST_TIMEOUT_MS })).digests ?? {}
        } catch (err) {
          if (is404(err)) void checkBackend()
          return keep
        }
      }
      return n => {
        const want = screenshotDigests.get(shotKey(address, n))
        if (!want) return undefined
        const index = images.findIndex(a => typeof a.path === 'string' && digests[a.path] === want)
        if (index >= 0) return `rp-image:${index}`
        // Dropped only when every image could be read and none has these bytes (review 11-08).
        return images.every(a => typeof a.path === 'string' && typeof digests[a.path] === 'string') ? null : undefined
      }
    }

    // ---- audio transcription (D10): Hermes' own STT through the plugin backend ----
    interface SttStatus { kind?: string; provider?: string | null; needs_download?: boolean; model?: string | null; download_mb?: number | null; language?: string | null }
    /** First use of a cloud provider, a model download or an unknown setup asks once (stored per setup). */
    const ensureConsent = async (): Promise<boolean> => {
      let status: SttStatus
      try {
        const model = settings.get().stt_model
        status = await ctx.rest<SttStatus>(model ? `/stt-status?model=${encodeURIComponent(model)}` : '/stt-status')
      } catch (err) {
        if (is404(err)) await checkBackend()
        notify('warning', tip.get() === 'restart' ? restartMessage() : t('sttUnknown'))
        return false
      }
      if (status?.kind === 'none') {
        notify('warning', t('sttMissing'))
        return false
      }
      const key = `stt_ok:${status?.kind}:${status?.provider ?? ''}:${status?.model ?? ''}`
      const lang = status?.language ? t('sttLanguage', status.language) : ''
      let message = ''
      if (status?.kind === 'cloud') message = t('sttCloud', status.provider, lang)
      else if (status?.kind === 'local' && status.needs_download) {
        message = t('sttDownload', status.model, status.download_mb, lang)
      } else if (status?.kind !== 'local' && status?.kind !== 'command') message = t('sttUnclear', lang)
      if (!message || ctx.storage.get(key, false) === true) return true
      const ok = await new Promise<boolean>(resolve => consent.set({ message, resolve }))
      consent.set(null)
      if (ok) ctx.storage.set(key, true)
      return ok
    }

    const TRANSCRIBE_ERRORS: Record<string, string> = { unsupported_type: 'sttUnsupported', not_found: 'sttNotFound', too_large: 'sttTooLarge' }
    /** One line for a toast: a 402/401 from a cloud STT reads as an account problem, the rest is cut short. */
    const shortReason = (error: string) => {
      const reason = error.replace(/^failed: /, '')
      if (/HTTP 402|out of credits|spending-limit/i.test(reason)) return t('sttNoCredits')
      if (/HTTP 401|HTTP 403|api key/i.test(reason)) return t('sttBadKey')
      return reason.length > 120 ? `${reason.slice(0, 120)}…` : reason
    }
    /** 转写 for one offer row. The row is busy from the click on, also while the setup is checked and
     *  the consent dialog is open (0.3.1 D5); only that row is cleared at the end (D8). */
    const transcribe = async (offer: AudioHint) => {
      if (offer.busy || audioHint.get() !== offer) return
      const { sessionId, paths } = offer
      const mine: AudioHint = { ...offer, busy: true }
      audioHint.set(mine)
      const { live, end } = startRun(sessionId)
      try {
        if (!(await ensureConsent())) {
          if (audioHint.get() === mine) audioHint.set(offer) // not now: the offer stays
          return
        }
        for (const path of paths) {
          if (!live()) return
          let res: { transcript?: string | null; error?: string | null }
          try {
            const model = settings.get().stt_model
            res = await ctx.rest('/transcribe', { method: 'POST', body: model ? { path, model } : { path }, timeoutMs: 600_000 })
          } catch (err) {
            if (is404(err)) await checkBackend()
            notify('error', tip.get() === 'restart' ? restartMessage() : t('transcribeFailed', basename(path)))
            continue
          }
          if (res?.error) {
            notify('error', TRANSCRIBE_ERRORS[res.error] ? t('transcribeError', basename(path), t(TRANSCRIBE_ERRORS[res.error])) : t('transcribeFailedWhy', basename(path), shortReason(res.error)))
            continue
          }
          const transcript = (res?.transcript || '').trim()
          if (!transcript) {
            notify('info', t('noSpeech', basename(path)))
            continue
          }
          const wrote = await withDraft(sessionId, live, async d => {
            const next = insertAfterChip(await d.read(), 'file', path, `\n> ${t('transcriptQuote')}${transcript.split(/\r?\n/).join('\n> ')}\n`)
            if (next === null) notify('warning', t('audioChipGone', basename(path)))
            else await d.set(next)
          }, 'switchedTranscript')
          if (wrote === STALE) return
          void refreshDraft()
        }
      } finally {
        end()
        if (audioHint.get() === mine) audioHint.set(null)
      }
    }

    // ---- passive paste listener (U-BEH-1/4/5) ----
    const onPaste = (event: ClipboardEvent) => {
      const data = event.clipboardData
      if (!data || !isComposerTarget(event.target)) return
      const sessionId = pinnedAddress()
      // Markers this paste is about to put in are cancelled by a send in its chat (D1).
      const { live, end } = startRun(sessionId)
      const settle = (work: Promise<unknown>) => void work.finally(end)
      const html = data.getData('text/html') || ''
      const plain = data.getData('text/plain') || ''
      const fileItems = Array.from(data.items || []).filter(item => item.kind === 'file')
      const imageItems = fileItems.filter(item => item.type.startsWith('image/'))

      // Markers go in through the SDK only (review 11-10). It appends after what was typed; the SDK
      // has no insert-at-caret option yet. Chip text hydrates into chips (D6). When no composer
      // takes the text, the attachment is there but its marker is not: say so. Several chips are a
      // list in its own paragraph (the SDK's block insert keeps the line breaks).
      const placeChips = async (d: DraftJob, chips: string[]) => {
        if (chips.length > 1) await d.insert(asList(chips), 'block')
        else if (!(await d.insert(chips[0], 'inline'))) notify('warning', t('markerFailed'))
      }
      // Names are read now: DataTransfer items detach once this handler returns.
      const names = fileItems.map(item => item.getAsFile()?.name || '').filter(Boolean)
      const imageFiles = imageItems.map(item => item.getAsFile())

      if (imageItems.length > 0) {
        // Screenshot, copied image, Raycast entry or Finder image file: the core attaches the
        // blob itself, so no conversion is offered (it would download the image again); we add a
        // `@image:截图 N` chip. Desktop's Chromium hands over only the FIRST file of a multi-file
        // Finder copy, so the rest come from the pasteboard (D6).
        ctx.setTimeout(() => settle((async () => {
          const saves = imageFiles.map(file => savePreview(file))
          const restEntries = (await pasteboardEntries(names)).slice(imageItems.length)
          if (!live()) return
          const rest = chipsFor(restEntries)
          // Numbered and put in as one job, so two quick pastes never take the same N (D3).
          const placed = await withDraft(sessionId, live, async d => {
            const first = countScreenshots(await d.read()) + 1
            saves.forEach((saved, i) => {
              const key = shotKey(sessionId, first + i)
              screenshotDigests.delete(key)
              void saved.then(res => { if (res?.sha256 && live()) screenshotDigests.set(key, res.sha256) })
            })
            await placeChips(d, [...imageItems.map((_item, i) => screenshotChip(first + i)), ...rest])
          }, 'switchedMarker')
          if (placed === STALE) return
          void refreshDraft()
          offerTranscription(sessionId, restEntries)
        })()), 0)
        return
      }

      if (fileItems.length > 0) {
        // Finder files and folders: a chip now; on send a readable label plus a file attachment
        // (Desktop's own send flow calls `file.attach`, A:S5) or an `@folder:` ref. The paste
        // event usually carries no path (never for a folder), so paths come from the pasteboard.
        const direct = finderPaths(data)
        settle((async () => {
          const entries = direct.length ? direct.map(path => ({ path, isDir: false })) : await pasteboardEntries(names)
          if (!live()) return
          if (!entries.length) {
            notify('info', tip.get() === 'restart'
              ? restartMessage()
              : t('noFilePath', names[0] || t('thisFile')))
            return
          }
          const chips = chipsFor(entries)
          const placed = await withDraft(sessionId, live, async d => {
            // The core pasted the plain text (the file names) already: swap it for the chips.
            const draft = plain.trim() ? await d.read() : ''
            const range = draft ? locatePasted(draft, plain) : null
            if (range && (await d.set(replaceRange(draft, range, chips.length > 1 ? asList(chips) : chips[0])))) return
            // One chip waits a moment, so the core's own paste is in first.
            if (chips.length === 1) await new Promise<void>(resolve => { ctx.setTimeout(resolve, 0) })
            await placeChips(d, chips)
          }, 'switchedMarker')
          if (placed === STALE) return
          void refreshDraft()
          offerTranscription(sessionId, entries)
        })())
        return
      }

      // A copied chip reference (a chip copied out of the composer) arrives as plain text: the core pastes it as
      // words, so put the draft back through setDraft, which turns references into chips.
      if (!html && hasRefChips(plain)) {
        ctx.setTimeout(() => settle(withDraft(sessionId, live, async d => {
          await d.set(await d.read())
          void refreshDraft()
        }, 'switchedMarker')), 0)
        return
      }
      end() // nothing below puts a marker in
      if (!html) return
      // Desktop copies a chip as its label only ("截图 1"); its HTML keeps `data-ref-text`.
      // Put the chips back over the plain text the core just pasted (D7).
      if (html.includes('data-ref-text')) {
        const restored = refTextFromHtml(html)
        if (restored && restored !== plain.trim()) {
          ctx.setTimeout(() => settle(withDraft(sessionId, live, async d => {
            const draft = await d.read()
            const range = locatePasted(draft, plain)
            if (range) await d.set(replaceRange(draft, range, restored))
            void refreshDraft()
          }, 'switchedMarker')), 0)
          return
        }
      }
      // One entry point (0.3.0, U-BEH-5): raw ≤ 2 MB; a whole page becomes its article before the
      // 512 KB / 20000-element limits; anything else is checked and converted as in 0.2.1.
      let prepared: Prepared
      let shape
      let source: string | Element
      try {
        prepared = prepareHtml(html, { mainContent: settings.get().main_content, parse: parseHtml })
        if (prepared.kind === 'tooBig') {
          notify('info', t('tooBig'))
          return
        }
        // Whether to convert is decided on the paste as pasted, as in 0.2.1: cleaning changes what is
        // converted, never whether (orchestrator ruling 2026-11-11, review B S1).
        shape = pasteShape(prepared.doc, html)
        source = conversionSource(prepared)
      } catch {
        return
      }
      const decision = pasteDecision(shape, settings.get().convert_mode)
      if (decision.action === 'none') return
      const long = plain.trim().length > DESKTOP_LONG_PASTE_CHARS
      const cleaned: Cleaned | null = prepared.kind === 'whole'
        ? { full: prepared.full, removedChars: prepared.removedChars }
        : null
      const next: Hint = {
        id: ++hintIds, mode: 'offer', sessionId, html: prepared.target, source, plain, summary: describeSummary(shape.summary), ...(long ? { long } : {}), ...(cleaned ? { cleaned } : {})
      }
      if (decision.action === 'auto') {
        // Let the core insert its plain text first, then replace it.
        ctx.setTimeout(() => void convert({ ...next, reason: decision.reason === 'always' ? undefined : decision.reason }, true), 0)
      } else {
        addHint(next)
      }
    }

    // The plugin's own classes only (busy dots, its preview); no rule targets Desktop's markup (review 11-10).
    if (typeof document.createElement === 'function' && document.head) {
      const style = document.createElement('style')
      style.textContent = PLUGIN_CSS
      document.head.append(style)
      ctx.onDispose?.(() => style.remove())
    }
    ctx.addEventListener(document, 'paste', event => {
      try {
        onPaste(event as ClipboardEvent)
      } catch {
        // never disturb the core paste
      }
    }, { capture: true })

    // Hint disappears on Esc (U-BEH-1; dogfood 11-10: typing and time no longer take it away). Only an Esc
    // typed in the composer, with none of the plugin's dialogs open, and only that chat's rows (0.3.1 D6:
    // Esc that closed 预览 took 撤销 and 恢复全文 with it; this capture listener runs before the dialog's).
    ctx.addEventListener(document, 'keydown', event => {
      if ((event as KeyboardEvent).key !== 'Escape' || !isComposerTarget(event.target)) return
      if (split.get() !== null || consent.get() !== null) return
      const here = pinnedAddress()
      dropHints(h => h.mode !== 'busy' && h.sessionId === here)
    }, { capture: true })
    let cancelInputRefresh: (() => void) | null = null
    ctx.addEventListener(document, 'input', event => {
      if (!isComposerTarget(event.target)) return
      const e = event as InputEvent
      cancelInputRefresh?.()
      cancelInputRefresh = ctx.setTimeout(() => void refreshDraft(), INPUT_REFRESH_MS)
    }, { capture: true })
    // ceiling: the SDK has no draft-change subscription, so the top strip polls getDraft
    // (visible window only). Replace with a subscription once the SDK offers one.
    ctx.setInterval(() => {
      if (document.visibilityState !== 'hidden') void refreshDraft()
    }, STRIP_REFRESH_MS)

    /** 恢复全文 (U-BEH-4). */
    const restoreButton = (onRestore: () => void) =>
      jsx(Button, { type: 'button', size: 'xs', variant: 'text', className: 'rp-link', onClick: onRestore, children: t('restoreFull') })

    // ---- underside: 「转为 Markdown」 / 「已转换。撤销」, one row per paste ----
    function hintRow(h: Hint) {
      const row = 'flex items-center gap-2 px-1 py-0.5 text-xs text-(--ui-text-tertiary)'
      // A click acts on the row as it is now (再下载 may have updated it since this render).
      const current = () => hintById(h.id) ?? h
      if (h.mode === 'busy') {
        const p = h.progress
        return jsx('div', {
          className: row,
          role: 'status',
          style: { ...LINE, color: 'var(--ui-accent)' },
          children: h.restoring
            ? restoringText(p)
            : busyText(p && p.total ? t('downloading', p.done, p.total) : t('converting'), t('enterSendsOriginal'))
        }, h.id)
      }
      if (h.mode === 'converted') {
        const c = h.cleaned
        return jsxs('div', {
          className: row,
          style: LINE,
          children: [
            h.error
              ? jsx('span', { role: 'alert', children: h.error })
              : jsx('span', { children: c ? t('cleanedReason', c.removedChars) : h.reason ? t('autoConverted') : t('converted') }),
            ...(c ? [restoreButton(() => { backToComposer(); void restoreFull(current()) })] : []),
            jsx(Button, { type: 'button', size: 'xs', variant: 'text', onClick: () => { backToComposer(); void undo(current()) }, children: t('undo') }),
            ...(h.error ? [jsx(Button, { type: 'button', size: 'xs', variant: 'text', onClick: () => { swapHint(current(), null); backToComposer() }, children: t('dismiss') })] : [])
          ]
        }, h.id)
      }
      return jsxs('div', {
        className: row,
        style: LINE,
        children: [
          jsx(Button, { type: 'button', size: 'xs', variant: 'secondary', onClick: () => { backToComposer(); void convert(current(), false) }, children: t('toMarkdown') }),
          jsx(Button, { type: 'button', size: 'xs', variant: 'text', onClick: () => { swapHint(current(), null); backToComposer() }, children: t('dismiss') }),
          jsx('span', { children: h.summary })
        ]
      }, h.id)
    }
    function Underside() {
      const all = useValue(hints)
      const focused = useValue(host.state.focusedSessionId)
      const mine = all.filter(h => h.sessionId === (focused ?? 'new'))
      if (!mine.length) return null
      if (mine.length === 1) return hintRow(mine[0])
      return jsx('div', { style: LINE, children: mine.map(hintRow) })
    }

    // ---- top strip: local images that will be attached on send (F2) ----
    function TopStrip() {
      const text = useValue(draftText)
      const items = localImageMarkers(text).filter(item => isOwnImage(item.path))
      if (!items.length) return null
      const remove = async (path: string) => {
        const address = pinnedAddress()
        const { live, end } = startRun(address)
        await withDraft(address, live, async d => { await d.set(removeMarkers(await d.read(), path)) }, 'switchedRemove').finally(end)
        void refreshDraft()
      }
      return jsxs('div', {
        className: 'flex flex-wrap items-center gap-1.5 px-2 py-1 text-xs text-(--ui-text-tertiary)',
        children: [
          jsx('span', { children: t('imagesWillSend') }),
          ...items.map((item, i) =>
            jsxs('span', {
              className: 'inline-flex items-center gap-1 rounded bg-(--ui-bg-quaternary) px-1.5 py-0.5 text-(--ui-text-secondary)',
              title: item.path,
              children: [
                jsx('span', { children: t('imageItem', i + 1, basename(item.path)) }),
                jsx('button', {
                  type: 'button',
                  'aria-label': t('removeImage', i + 1),
                  className: 'text-(--ui-text-tertiary) hover:text-(--ui-text-primary)',
                  onClick: () => void remove(item.path),
                  children: '×'
                })
              ]
            }, item.path)
          )
        ]
      })
    }

    function BackendTip() {
      const shown = useValue(tip)
      if (!shown || tipDismissed) return null
      const row = 'flex items-center gap-2 px-1 py-0.5 text-xs text-(--ui-text-tertiary)'
      const restart = async () => {
        tip.set(null)
        try {
          await host.restartGateway()
        } finally {
          ctx.setTimeout(() => void checkBackend(), 8000)
        }
      }
      return jsxs('div', {
        className: row,
        style: LINE,
        children: shown === 'restart'
          ? [
              jsx('span', { children: restartMessage() }),
              jsx(Button, { type: 'button', size: 'xs', variant: 'secondary', onClick: () => void restart(), children: t('restartButton') }),
              jsx(Button, { type: 'button', size: 'xs', variant: 'text', onClick: () => { tipDismissed = true; tip.set(null) }, children: '×' })
            ]
          : [
              jsx('span', { children: t('desktopOlder') }),
              jsx(Button, { type: 'button', size: 'xs', variant: 'text', onClick: () => { tipDismissed = true; tip.set(null) }, children: '×' })
            ]
      })
    }

    /** Above the editor, for a markdown draft only: a 预览 button. Sent bubbles are core UI the
     *  plugin can't reach, and the editor can't be split, so the preview opens its own view. */
    function MarkdownPreview() {
      const text = useValue(draftText)
      if (!looksLikeMarkdown(text)) return null
      const open = async () => {
        let latest = text
        try {
          latest = await readDraft(focusedSession())
        } catch {
          // keep the last known draft
        }
        split.set(latest)
      }
      return jsx('div', {
        className: 'flex items-center px-1',
        children: jsx(Button, { type: 'button', size: 'xs', variant: 'text', className: 'rp-link', title: t('previewTitle'), onClick: () => void open(), children: t('preview') })
      })
    }

    /** The draft rendered with Desktop's own markdown, read-only. Sizes are inline styles: Desktop's
     *  stylesheet only has the classes its own source uses. */
    function SplitDialog() {
      const text = useValue(split)
      if (text === null) return null
      // Back to the composer: the dialog opens from state, not a trigger, so focus fell to the window's
      // first control and a keyboard user needed a dozen Tabs to type again (dogfood 11-10, real run).
      const close = () => {
        split.set(null)
        backToComposer()
      }
      return jsx(Dialog, {
        open: true,
        onOpenChange: (open: boolean) => { if (!open) close() },
        children: jsxs(DialogContent, {
          fitContent: true,
          'aria-describedby': undefined,
          // Desktop centres dialogs with left: 50%, so a content-sized one stops at half the window and
          // clipped a wider body (dogfood 11-08): the dialog itself gets the width, the body fills it.
          style: { width: 'min(960px, 88vw)' },
          children: [
            // Radix needs a title for screen readers; it is not shown (dogfood 11-07: no heading).
            jsx(DialogTitle, { style: VISUALLY_HIDDEN, children: t('preview') }),
            jsx('div', {
              'aria-label': t('rendered'),
              className: 'text-sm rp-preview',
              style: { width: '100%', maxHeight: '72vh', overflowY: 'auto', overflowWrap: 'anywhere' },
              children: jsx(MessageTextContent, { text, media: false })
            }),
            jsx('div', {
              className: 'flex justify-end pt-2',
              children: jsx(Button, { type: 'button', size: 'xs', variant: 'secondary', onClick: close, children: t('close') })
            })
          ]
        })
      })
    }

    /** 「这段长内容（N 字）会按 Markdown 发送，含 K 张图。预览 · 改回纯文字」 (11-07). */
    function LongRow() {
      const all = useValue(longPastes)
      const focused = useValue(host.state.focusedSessionId)
      const restoring = useValue(longRestoring)
      const mine = all.filter(l => l.sessionId === (focused ?? 'new') && !l.hidden)
      if (!mine.length) return null
      const row = 'flex items-center gap-2 px-1 py-0.5 text-xs text-(--ui-text-tertiary)'
      const cleanedParts = (l: LongPaste) => {
        if (!l.cleaned) return []
        if (restoring && sameLong(restoring.entry, l)) {
          return [jsx('span', { role: 'status', style: { color: 'var(--ui-accent)' }, children: restoringText(restoring.progress) })]
        }
        const reason = jsx('span', { children: t('cleanedReason', l.cleaned.removedChars) })
        // One long restore at a time: the other rows offer theirs once it is done.
        if (restoring) return [reason]
        return [reason, restoreButton(() => { backToComposer(); void restoreLong(l) })]
      }
      return jsxs('div', {
        style: LINE,
        children: mine.map(l =>
          jsxs('div', {
            className: row,
            children: [
              l.failed
                ? jsx('span', { role: 'alert', children: t('longNotUsed') })
                : jsx('span', { children: t('longPaste', l.chars, l.images) }),
              ...(l.failed ? [] : cleanedParts(l)),
              jsx(Button, { type: 'button',
                size: 'xs',
                variant: 'text',
                className: 'rp-link',
                onClick: async () => {
                  const markdown = await markdownOf(l)
                  if (markdown === null) notify('warning', t('longGone'))
                  else split.set(markdown)
                },
                children: t('preview')
              }),
              jsx(Button, { type: 'button',
                size: 'xs',
                variant: 'text',
                onClick: () => {
                  setLongs(longPastes.get().filter(x => x !== l))
                  leftoverRows.drop(lo => lo.sessionId === l.sessionId && lo.long === longId(l))
                  backToComposer()
                },
                // A row that only reports a failed send offers 忽略: the message has gone already.
                children: t(l.failed ? 'dismiss' : 'backToPlain')
              }),
              // The plugin cannot see Desktop's attachments, so a removed .txt leaves this row behind;
              // 收起 lets the user put it away (the send matches the .txt anyway, 11-08).
              ...(l.failed ? [] : [jsx(Button, { type: 'button',
                size: 'xs',
                variant: 'text',
                onClick: () => { setLongs(longPastes.get().map(x => (x === l ? { ...x, hidden: true, cleaned: undefined } : x))); backToComposer() },
                children: t('collapse')
              })])
            ]
          }, longId(l)))
      })
    }

    /** 「第 4、5 张超出张数上限，没有下载。再下载 2 张 · 忽略」 below the composer (11-07), one row per paste. */
    function MoreImages() {
      const all = useValue(leftovers)
      const focused = useValue(host.state.focusedSessionId)
      const text = useValue(draftText)
      const longs = useValue(longPastes)
      const row = 'flex items-center gap-2 px-1 py-0.5 text-xs text-(--ui-text-tertiary)'
      const rows = all.filter(lo => {
        if (lo.sessionId !== (focused ?? 'new')) return false
        if (lo.busy) return true
        // Hidden once its links are gone (the user deleted them, or the draft was sent).
        return lo.long !== undefined
          ? longs.some(l => l.sessionId === lo.sessionId && longId(l) === lo.long)
          : lo.images.some(i => text.includes(linkFor(missedImageLabel('count'), i.alt, i.src)))
      }).map((lo, i) => lo.busy
        ? jsx('div', { className: row, role: 'status', style: { ...LINE, color: 'var(--ui-accent)' }, children: busyText(t('downloading', lo.busy.done, lo.busy.total), t('enterSendsDraft')) }, i)
        : jsxs('div', {
            className: row,
            style: LINE,
            children: [
              lo.error ? jsx('span', { role: 'alert', children: lo.error }) : jsx('span', { children: t('overLimit', lo.images.map(i => i.n)) }),
              jsx(Button, { type: 'button', size: 'xs', variant: 'secondary', onClick: () => void fetchMore(lo), children: t('downloadMore', lo.images.length) }),
              jsx(Button, { type: 'button', size: 'xs', variant: 'text', onClick: () => { leftoverRows.swap(lo, null); backToComposer() }, children: t('dismiss') })
            ]
          }, i))
      if (!rows.length) return null
      return rows.length === 1 ? rows[0] : jsx('div', { style: LINE, children: rows })
    }

    /** A thin bar across the top of the composer while converting (dogfood 11-07). Real fraction when
     *  images are downloading, a sweep otherwise. */
    function BusyBar() {
      const all = useValue(hints)
      const los = useValue(leftovers)
      const focused = useValue(host.state.focusedSessionId)
      const here = focused ?? 'new'
      const h = all.filter(x => x.mode === 'busy' && x.sessionId === here).pop()
      const lo = los.filter(x => x.busy && x.sessionId === here).pop()
      const converting = Boolean(h)
      const fetching = Boolean(lo)
      if (!converting && !fetching) return null
      const p = converting ? h!.progress : lo!.busy
      const fraction = p && p.total ? Math.max(0.06, p.done / p.total) : null
      return jsx('div', {
        className: 'rp-busy-bar',
        role: 'progressbar',
        'aria-label': t('converting'),
        ...(p && p.total ? { 'aria-valuemin': 0, 'aria-valuemax': p.total, 'aria-valuenow': p.done } : {}),
        children: jsx('div', { className: fraction === null ? 'rp-busy-fill rp-busy-sweep' : 'rp-busy-fill', style: fraction === null ? undefined : { width: `${fraction * 100}%` } })
      })
    }

    function AudioPanel() {
      const h = useValue(audioHint)
      const c = useValue(consent)
      const focused = useValue(host.state.focusedSessionId)
      const row = 'flex items-center gap-2 px-1 py-0.5 text-xs text-(--ui-text-tertiary)'
      const label = h ? (h.paths.length > 1 ? t('nAudios', h.paths.length) : t('quotedName', basename(h.paths[0]))) : ''
      if (!(h && h.sessionId === (focused ?? 'new')) && !c) return null
      return jsxs('div', {
        style: LINE,
        children: [
          h && h.sessionId === (focused ?? 'new')
            ? h.busy
              ? jsx('div', { className: row, role: 'status', children: busyText(t('transcribing', label), t('longAudio')) })
              : jsxs('div', {
                  className: row,
                  children: [
                    jsx(Button, { type: 'button', size: 'xs', variant: 'secondary', onClick: () => { backToComposer(); void transcribe(h) }, children: t('transcribe') }),
                    jsx(Button, { type: 'button', size: 'xs', variant: 'text', onClick: () => { audioHint.set(null); backToComposer() }, children: t('dismiss') }),
                    jsx('span', { children: t('audioDetected', label) })
                  ]
                })
            : null,
          c
            ? jsx(Dialog, {
                open: true,
                onOpenChange: (open: boolean) => { if (!open) c.resolve(false) },
                children: jsxs(DialogContent, {
                  className: 'max-w-md',
                  children: [
                    jsx(DialogTitle, { children: t('transcribeTitle') }),
                    jsx('p', { className: 'text-sm', children: c.message }),
                    jsxs('div', {
                      className: 'flex justify-end gap-2 pt-2',
                      children: [
                        jsx(Button, { type: 'button', size: 'sm', variant: 'text', onClick: () => c.resolve(false), children: t('cancel') }),
                        jsx(Button, { type: 'button', size: 'sm', variant: 'secondary', onClick: () => c.resolve(true), children: t('continueTranscribe') })
                      ]
                    })
                  ]
                })
              })
            : null
        ]
      })
    }

    ctx.register({ id: 'hint', area: COMPOSER_AREAS.underside, render: () => jsx(Underside, {}) })
    ctx.register({ id: 'audio', area: COMPOSER_AREAS.underside, render: () => jsx(AudioPanel, {}) })
    ctx.register({ id: 'split', area: COMPOSER_AREAS.underside, render: () => jsx(SplitDialog, {}) })
    ctx.register({ id: 'tip', area: COMPOSER_AREAS.underside, render: () => jsx(BackendTip, {}) })
    ctx.setTimeout(() => void checkBackend(), 0)
    ctx.register({ id: 'strip', area: COMPOSER_AREAS.top, render: () => jsx(TopStrip, {}) })
    ctx.register({ id: 'long-paste', area: COMPOSER_AREAS.underside, render: () => jsx(LongRow, {}) })
    ctx.register({ id: 'more-images', area: COMPOSER_AREAS.underside, render: () => jsx(MoreImages, {}) })
    ctx.register({ id: 'busy-bar', area: COMPOSER_AREAS.top, order: -1, render: () => jsx(BusyBar, {}) })
    ctx.register({ id: 'md-preview', area: COMPOSER_AREAS.top, render: () => jsx(MarkdownPreview, {}) })
    ctx.register({
      id: 'attach-markers',
      area: COMPOSER_AREAS.middleware,
      data: {
        handler: async (draft: Draft) => {
          // The chat is read and its work cancelled before anything is awaited: Desktop has already emptied
          // the composer, and the user may switch chats while the long pastes are looked up (0.3.1 D10).
          const address = pinnedAddress()
          const longs = longPastes.get().filter(l => l.sessionId === address)
          onSend(address)
          if (longs.length) {
            let res: { draft: Draft; failed: LongPaste[] }
            try {
              res = await withLongPastes(draft, longs)
            } catch {
              res = { draft, failed: longs }
            }
            draft = res.draft
            // The message always goes. Records go once the send has dealt with them; one whose Markdown could
            // not be used stays, shown, with the reason, until 忽略 or the next send (0.3.1 D10).
            // Matched by identity, not object: saving the .md meanwhile replaces an entry's object.
            const among = (list: LongPaste[], l: LongPaste) => list.some(x => sameLong(x, l))
            setLongs(longPastes.get().flatMap(l => !among(longs, l) ? [l] : among(res.failed, l) ? [{ ...l, failed: true, hidden: false }] : []))
            if (res.failed.length) notifyAfterSend('warning', t('longNotUsed'))
          }
          const { draft: unchipped, used, dropped } = chipsToMarkers(draft, pendingRefs, await shotTargets(draft, address))
          forgetShots(address)
          if (dropped.length) notifyAfterSend('info', t('shotsRemoved', dropped.map(n => t('screenshot', n))))
          const marked = applyDraftMarkers(unchipped, isOwnImage)
          if (used.size) pendingRefs.splice(0, pendingRefs.length, ...pendingRefs.filter(r => !used.has(r.path)))
          return convertImages(marked)
        }
      }
    })

    // ---- settings page (U-BEH-7/8; mockups/settings.html, settings-nodelete.html) ----
    /** A typed number is saved shortly after the last keystroke (0.3.1 D11: closing the page without
     *  leaving the field lost it), once it is a valid count; blur still saves and tidies the field. */
    const NUMBER_SAVE_MS = 400
    const pendingNumber = new Map<NumberKey, () => void>()
    const saveNumberSoon = (field: NumberKey, value: string) => {
      // Empty or half typed: the last valid value stays on its way (review 5); blur tidies the field.
      if (!Number.isFinite(normalizeCount(value, NaN))) return
      pendingNumber.get(field)?.()
      pendingNumber.delete(field)
      pendingNumber.set(field, ctx.setTimeout(() => {
        pendingNumber.delete(field)
        updateSettings({ [field]: value })
      }, NUMBER_SAVE_MS))
    }
    function NumberInput({ field, unit }: { field: NumberKey; unit: string }) {
      const value = useValue(settings)[field]
      const [draft, setDraft] = useState(String(value))
      useEffect(() => setDraft(String(value)), [value])
      return jsxs('div', {
        className: 'flex items-center gap-2',
        children: [
          jsx(Input, {
            className: 'w-20',
            inputMode: 'numeric',
            value: draft,
            onChange: (e: { target: { value: string } }) => {
              setDraft(e.target.value)
              saveNumberSoon(field, e.target.value)
            },
            onBlur: () => {
              pendingNumber.get(field)?.()
              pendingNumber.delete(field)
              updateSettings({ [field]: draft })
              setDraft(String(settings.get()[field]))
            }
          }),
          jsx('span', { className: 'text-xs text-(--ui-text-tertiary)', children: unit })
        ]
      })
    }

    const numberRow = (show: boolean, title: string, field: NumberKey, unit: string) =>
      show
        ? jsx(ListRow, {
            title,
            description: t('numberHelp', DEFAULTS[field]),
            action: jsx(NumberInput, { field, unit })
          })
        : null

    function Section({ title, children }: { title: string; children: unknown[] }) {
      return jsxs('section', {
        className: 'pt-4',
        children: [jsx('div', { className: 'pb-1 text-xs font-medium text-(--ui-text-tertiary)', children: title }), ...children]
      })
    }

    function SettingsPage() {
      const s = useValue(settings)
      const [stats, setStats] = useState<CacheStats | null>(null)
      const [statsError, setStatsError] = useState(false)

      useEffect(() => {
        let live = true
        setStatsError(false)
        ctx.rest<CacheStats>(`/cache-stats?cache_dir=${encodeURIComponent(s.cache_dir)}`)
          .then(r => live && setStats(r))
          .catch(() => live && setStatsError(true))
        return () => {
          live = false
        }
      }, [s.cache_dir])

      const dirLabel = s.cache_dir || stats?.dir || '$HERMES_HOME/cache/rich-paste/'
      const usage = stats ? t('usage', stats.files, formatBytes(stats.bytes)) : statsError ? t('usageFailed') : t('usageLoading')
      const reveal = async () => {
        const ok = await ctx.os.revealPath(stats?.dir || s.cache_dir)
        if (!ok) notify('warning', t('folderMissing'))
      }
      const pickFolder = async () => {
        const picked = await ctx.files?.requestFolder?.()
        if (picked?.ok && picked.folder?.path) updateSettings({ cache_dir: picked.folder.path })
      }
      const revealButton = jsx(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => void reveal(), children: t('openFolder') })

      return jsxs('div', {
        className: 'flex flex-col',
        children: [
          jsx('div', { className: 'text-base font-medium', children: t('pluginName') }),
          jsx('div', { className: 'text-sm text-(--ui-text-tertiary)', children: t('pluginTagline') }),
          jsx(Section, {
            title: t('sectionPaste'),
            children: [
              jsx(ListRow, {
                title: t('pasteWeb'),
                description: t(CONVERT_MODE_HELP[s.convert_mode]),
                action: jsx('div', {
                  className: 'flex items-center gap-1',
                  role: 'group',
                  'aria-label': t('pasteWeb'),
                  children: (['smart', 'always', 'never'] as const).map(mode =>
                    jsx(Button, { type: 'button',
                      size: 'sm',
                      variant: s.convert_mode === mode ? 'secondary' : 'outline',
                      'aria-pressed': s.convert_mode === mode,
                      onClick: () => updateSettings({ convert_mode: mode }),
                      children: t(CONVERT_MODE_LABEL[mode])
                    }, mode))
                })
              }),
              jsx(ToggleRow, {
                checked: s.main_content,
                label: t('mainContent'),
                description: t('mainContentHelp'),
                onChange: (on: boolean) => updateSettings({ main_content: on })
              }),
              jsx(ToggleRow, {
                checked: s.limit_images,
                label: t('limitCount'),
                description: t('limitCountHelp'),
                onChange: (on: boolean) => updateSettings({ limit_images: on })
              }),
              numberRow(s.limit_images, t('maxImages'), 'max_images', t('unitImages')),
              jsx(ToggleRow, {
                checked: s.limit_image_size,
                label: t('limitSize'),
                description: t('limitSizeHelp', DEFAULTS.max_image_mb),
                onChange: (on: boolean) => updateSettings({ limit_image_size: on })
              }),
              numberRow(s.limit_image_size, t('maxSize'), 'max_image_mb', t('unitMb'))
            ]
          }),
          jsx(Section, {
            title: t('sectionImages'),
            children: [
              jsx(ToggleRow, {
                checked: s.cache_auto_delete,
                label: t('autoDelete'),
                description: t('autoDeleteHelp'),
                onChange: (on: boolean) => updateSettings({ cache_auto_delete: on })
              }),
              s.cache_auto_delete
                ? numberRow(true, t('keepDays'), 'cache_days', t('unitDays'))
                : jsxs('div', {
                    role: 'alert',
                    className: 'flex flex-wrap items-center gap-2 py-3 text-sm text-destructive',
                    children: [
                      jsx('span', {
                        children: stats
                          ? t('noAutoDeleteUsage', formatBytes(stats.bytes), stats.files)
                          : t('noAutoDelete')
                      }),
                      revealButton
                    ]
                  }),
              jsx(ListRow, {
                title: t('folder'),
                description: jsx('span', { className: 'font-mono break-all', children: dirLabel }),
                action: jsxs('div', {
                  className: 'flex gap-2',
                  children: [
                    jsx(Button, { type: 'button', size: 'sm', variant: 'outline', onClick: () => void pickFolder(), children: t('chooseFolder') }),
                    jsx(Button, { type: 'button', size: 'sm', variant: 'text', disabled: !s.cache_dir, onClick: () => updateSettings({ cache_dir: '' }), children: t('resetFolder') })
                  ]
                })
              }),
              s.cache_auto_delete
                ? jsx(ListRow, { title: t('currentUsage'), description: usage, action: revealButton })
                : null
            ]
          }),
          jsx(Section, {
            title: t('sectionStt'),
            children: [
              jsx(ListRow, {
                title: t('sttModel'),
                description: t('sttModelHelp', t(STT_MODEL_HELP[s.stt_model]), t('sttNote')),
                action: jsx('div', {
                  className: 'flex items-center gap-1',
                  role: 'group',
                  'aria-label': t('sttModel'),
                  children: STT_MODELS.map(model =>
                    jsx(Button, { type: 'button',
                      size: 'sm',
                      variant: s.stt_model === model ? 'secondary' : 'outline',
                      'aria-pressed': s.stt_model === model,
                      onClick: () => updateSettings({ stt_model: model }),
                      children: t(STT_MODEL_LABEL[model])
                    }, model || 'hermes'))
                })
              })
            ]
          })
        ]
      })
    }

    const page = { id: 'settings', title: t('pluginName'), icon: 'clippy', order: 0, render: () => jsx(SettingsPage, {}) }
    if (typeof ctx.registerSettingsPage === 'function') ctx.registerSettingsPage(page)
    else ctx.register({ ...page, area: SETTINGS_PLUGINS_AREA, data: { icon: page.icon } })
  }
}
