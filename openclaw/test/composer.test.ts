// The composer action's decisions against a fake composer: what goes into the draft, when, and what a
// failed paste leaves behind. The translate function mirrors the SDK's translateControlUiMessage
// (dotted keys, {name} placeholders); the real helper is exercised in the live browser check.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { offerRichPaste, type TaskComposer, type Translate } from '../src/composer.ts'
import { messagesFor } from '../src/messages.ts'
import type { PasteOutcome } from '../src/paste.ts'

/** Dotted-key lookup with {name} interpolation, as the SDK helper does; missing keys return the key. */
function makeT(locale: string): Translate {
  return (key, params) => {
    const value = key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown>)?.[part], messagesFor(locale))
    if (typeof value !== 'string') return key
    return value.replace(/\{(\w+)\}/g, (_, name: string) => params?.[name] ?? `{${name}}`)
  }
}
const t = makeT('en')

const ok: PasteOutcome = { ok: true, kind: 'text', text: 'the finished paste', multiline: false, saved: [] }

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

test('with a task card the finished text is proposed, and the draft waits for Use', async () => {
  const { composer, calls } = fakeComposer()
  const outcome = await offerRichPaste(composer, async () => ok, t)
  assert.equal(outcome, 'accepted')
  assert.deepEqual(calls, [`startTask(${t('taskTitle')})`, `propose(${t('proposalTitle')}, the finished paste)`])
  assert.equal(composer.draft, 'what the user typed', 'the action itself never writes the draft')
})

test("the user's choice comes back unchanged", async () => {
  const { composer, calls } = fakeComposer({ choice: 'dismissed' })
  assert.equal(await offerRichPaste(composer, async () => ok, t), 'dismissed')
  assert.equal(calls.length, 2)
  assert.equal(composer.draft, 'what the user typed')
})

test('a replacement composer without task cards gets the text through setDraft', async () => {
  const { composer, calls } = fakeComposer({ task: 'none' })
  assert.equal(await offerRichPaste(composer, async () => ok, t), 'inserted')
  assert.deepEqual(calls, ['setDraft(the finished paste)'])
})

test('a composer whose startTask throws gets the text through setDraft as well', async () => {
  const { composer, calls } = fakeComposer({ task: 'throws' })
  assert.equal(await offerRichPaste(composer, async () => ok, t), 'inserted')
  assert.deepEqual(calls, ['setDraft(the finished paste)'])
})

test('a refused paste shows its localized reason in the task card and leaves the draft alone', async () => {
  const { composer, calls } = fakeComposer()
  const outcome = await offerRichPaste(composer, async () => ({ ok: false, error: 'empty-clipboard' }), t)
  assert.equal(outcome, 'failed')
  assert.deepEqual(calls, [`startTask(${t('taskTitle')})`, `fail(${t('error.empty-clipboard')})`])
  assert.equal(composer.draft, 'what the user typed')
})

test('a read failure carries its detail into the localized message', async () => {
  const { composer, calls } = fakeComposer()
  const outcome = await offerRichPaste(composer, async () => ({ ok: false, error: 'read-failed', detail: 'osascript failed (1)' }), t)
  assert.equal(outcome, 'failed')
  assert.deepEqual(calls, [`startTask(${t('taskTitle')})`, 'fail(Could not read the clipboard: osascript failed (1))'])
})

test('every gate error has a message (no key leaks through)', async () => {
  for (const error of ['shared-gateway', 'remote-gateway', 'unsupported-platform', 'empty-clipboard', 'read-failed', 'save-failed', 'plan-failed'] as const) {
    const { composer, calls } = fakeComposer()
    const outcome = await offerRichPaste(composer, async () => ({ ok: false, error, detail: 'd' }), t)
    assert.equal(outcome, 'failed')
    const failCall = calls.find(c => c.startsWith('fail('))!
    assert.ok(!failCall.includes(`error.${error}`), `the key error.${error} was resolved, not leaked`)
    assert.ok(failCall.length > 'fail()'.length)
  }
})

test('a thrown request shows in the task card and leaves the draft alone', async () => {
  const { composer, calls } = fakeComposer()
  const outcome = await offerRichPaste(composer, async () => { throw new Error('offline') }, t)
  assert.equal(outcome, 'failed')
  assert.deepEqual(calls, [`startTask(${t('taskTitle')})`, 'fail(Rich paste failed: offline)'])
  assert.equal(composer.draft, 'what the user typed')
})

test('without a task card a refused or thrown request is rethrown for the host, draft untouched', async () => {
  const refused = fakeComposer({ task: 'none' })
  await assert.rejects(offerRichPaste(refused.composer, async () => ({ ok: false, error: 'empty-clipboard' }), t), /clipboard is empty/)
  assert.deepEqual(refused.calls, [])
  const thrown = fakeComposer({ task: 'none' })
  await assert.rejects(offerRichPaste(thrown.composer, async () => { throw new Error('offline') }, t), /offline/)
  assert.deepEqual(thrown.calls, [])
  assert.equal(refused.composer.draft, 'what the user typed')
})

test('a cancelled task offers nothing and reports no failure', async () => {
  const { composer, calls } = fakeComposer({ task: 'aborted' })
  assert.equal(await offerRichPaste(composer, async () => ok, t), 'cancelled')
  assert.deepEqual(calls, [`startTask(${t('taskTitle')})`])
  const failing = fakeComposer({ task: 'aborted' })
  assert.equal(await offerRichPaste(failing.composer, async () => { throw new Error('too late') }, t), 'cancelled')
  assert.deepEqual(failing.calls, [`startTask(${t('taskTitle')})`])
  const refused = fakeComposer({ task: 'aborted' })
  assert.equal(await offerRichPaste(refused.composer, async () => ({ ok: false, error: 'empty-clipboard' }), t), 'cancelled')
})

test('the strings follow the locale (zh)', async () => {
  const zh = makeT('zh-CN')
  const { composer, calls } = fakeComposer()
  await offerRichPaste(composer, async () => ({ ok: false, error: 'empty-clipboard' }), zh)
  assert.deepEqual(calls, ['startTask(富粘贴：正在读剪贴板)', 'fail(剪贴板是空的，没有可贴的内容。)'])
  assert.equal(zh('actionLabel'), '富粘贴')
})