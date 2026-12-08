// The composer actions' decisions against a fake composer: what goes into the draft, when, and what a
// failed request leaves behind.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { ClipboardReport } from '../src/clipboard.ts'
import {
  CLIPBOARD_PROPOSAL_TITLE, CLIPBOARD_TASK_TITLE, FIXED_DRAFT, applyFixedDraft, formatClipboardReport, offerClipboardReport, type TaskComposer
} from '../src/composer.ts'

const report: ClipboardReport = {
  supported: true,
  files: ['/Users/me/a.txt', '/Users/me/folder/'],
  fileCount: 2,
  hasHtml: true,
  htmlLength: 36,
  hasImage: true,
  imageBytes: 80,
  imageTypes: ['public.png', 'public.tiff'],
  hasText: true,
  runtime: 'bun 1.2.3'
}

/** A composer that records what was done to it. task: "none" is a replacement composer without task cards. */
function fakeComposer(options: { task?: 'ok' | 'none' | 'throws' | 'aborted'; choice?: 'accepted' | 'dismissed' } = {}) {
  const calls: string[] = []
  let draft = 'what the user typed'
  const composer = {
    get draft() {
      return draft
    },
    setDraft(text: string) {
      calls.push(`setDraft(${text})`)
      draft = text
    },
    startTask({ title }: { title: string }) {
      if (options.task === 'throws') throw new Error('This composer has no task card.')
      calls.push(`startTask(${title})`)
      const controller = new AbortController()
      if (options.task === 'aborted') controller.abort()
      return {
        signal: controller.signal,
        async propose(text: string, proposal: { title: string }) {
          calls.push(`propose(${proposal.title}, ${text})`)
          return options.choice ?? 'accepted'
        },
        fail(message: string) {
          calls.push(`fail(${message})`)
        }
      }
    }
  }
  if (options.task === 'none') delete (composer as Partial<typeof composer>).startTask
  return { composer: composer as TaskComposer, calls }
}

test('the fixed-draft action replaces the draft with the fixed string', () => {
  const { composer, calls } = fakeComposer()
  assert.equal(applyFixedDraft(composer), FIXED_DRAFT)
  assert.deepEqual(calls, [`setDraft(${FIXED_DRAFT})`])
  assert.equal(composer.draft, FIXED_DRAFT)
})

test('the report becomes one block of text', () => {
  assert.equal(
    formatClipboardReport(report),
    [
      'Rich Paste looked at the clipboard:',
      'files: 2',
      '- /Users/me/a.txt',
      '- /Users/me/folder/',
      'HTML: yes, 36 characters',
      'image: yes, 80 bytes (public.png, public.tiff)',
      'text: yes',
      'backend: bun 1.2.3'
    ].join('\n')
  )
  assert.equal(formatClipboardReport({ ...report, hasHtml: false, htmlLength: 0, hasImage: false, imageBytes: null, imageTypes: [], hasText: false }).split('\n').slice(-4).join('\n'), 'HTML: no\nimage: no\ntext: no\nbackend: bun 1.2.3')
})

test('a machine that cannot read the clipboard says so in one line', () => {
  const unsupported = { ...report, supported: false, files: [], fileCount: 0, hasHtml: false, htmlLength: 0, hasImage: false, imageBytes: null, imageTypes: [], hasText: false, runtime: 'node v26.12.1' }
  assert.equal(formatClipboardReport(unsupported), 'Rich Paste: the clipboard cannot be read on this machine (node v26.12.1).')
})

test('with a task card the report is proposed, and the draft waits for Use', async () => {
  const { composer, calls } = fakeComposer()
  const outcome = await offerClipboardReport(composer, async () => report)
  assert.equal(outcome, 'accepted')
  assert.deepEqual(calls, [`startTask(${CLIPBOARD_TASK_TITLE})`, `propose(${CLIPBOARD_PROPOSAL_TITLE}, ${formatClipboardReport(report)})`])
  assert.equal(composer.draft, 'what the user typed', 'the action itself never writes the draft')
})

test("the user's choice comes back unchanged", async () => {
  const { composer, calls } = fakeComposer({ choice: 'dismissed' })
  assert.equal(await offerClipboardReport(composer, async () => report), 'dismissed')
  assert.equal(calls.length, 2)
  assert.equal(composer.draft, 'what the user typed')
})

test('a replacement composer without task cards gets the text through setDraft', async () => {
  const { composer, calls } = fakeComposer({ task: 'none' })
  assert.equal(await offerClipboardReport(composer, async () => report), 'inserted')
  assert.deepEqual(calls, [`setDraft(${formatClipboardReport(report)})`])
})

test('a composer whose startTask throws gets the text through setDraft as well', async () => {
  const { composer, calls } = fakeComposer({ task: 'throws' })
  assert.equal(await offerClipboardReport(composer, async () => report), 'inserted')
  assert.deepEqual(calls, [`setDraft(${formatClipboardReport(report)})`])
})

test('a failed request shows in the task card and leaves the draft alone', async () => {
  const { composer, calls } = fakeComposer()
  const outcome = await offerClipboardReport(composer, async () => {
    throw new Error('Could not read the macOS pasteboard: osascript failed (1): boom')
  })
  assert.equal(outcome, 'failed')
  assert.deepEqual(calls, [`startTask(${CLIPBOARD_TASK_TITLE})`, 'fail(Could not read the macOS pasteboard: osascript failed (1): boom)'])
  assert.equal(composer.draft, 'what the user typed')
})

test('without a task card a failed request is rethrown for the host to show, draft untouched', async () => {
  const { composer, calls } = fakeComposer({ task: 'none' })
  await assert.rejects(offerClipboardReport(composer, async () => { throw new Error('offline') }), /offline/)
  assert.deepEqual(calls, [])
  assert.equal(composer.draft, 'what the user typed')
})

test('a cancelled task offers nothing and reports no failure', async () => {
  const { composer, calls } = fakeComposer({ task: 'aborted' })
  assert.equal(await offerClipboardReport(composer, async () => report), 'cancelled')
  assert.deepEqual(calls, [`startTask(${CLIPBOARD_TASK_TITLE})`])
  const failing = fakeComposer({ task: 'aborted' })
  assert.equal(await offerClipboardReport(failing.composer, async () => { throw new Error('too late') }), 'cancelled')
  assert.deepEqual(failing.calls, [`startTask(${CLIPBOARD_TASK_TITLE})`])
})
