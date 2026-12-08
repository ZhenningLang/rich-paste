// The composer action's decisions, without the SDK: control-ui.ts only wires it, so node:test can run
// everything here against a fake composer.
//
// Rich paste goes through startTask → propose: nothing replaces the draft until the user chooses Use,
// and undo brings the previous draft back (composer.setDraft is not an undoable editor step). A
// replacement composer has no task card; there the text goes in through setDraft. A failed paste
// leaves the draft alone in both cases.

import type { PasteOutcome } from './paste.ts'

/** The part of the SDK's ControlUiComposerHandle that every composer action gets. */
export type DraftHandle = {
  readonly draft: string
  setDraft: (text: string) => void
}

/** What composer.startTask returns, as far as this file uses it. */
export type TaskHandle = {
  readonly signal: AbortSignal
  propose: (text: string, proposal: { title: string }) => Promise<'accepted' | 'dismissed'>
  fail: (message: string) => void
}

export type TaskComposer = DraftHandle & { startTask: (options: { title: string }) => TaskHandle }

/** Resolves one of messages.ts's keys in the browser's locale (the SDK helper in production). */
export type Translate = (key: string, params?: Record<string, string>) => string

export type RichPasteOutcome = 'accepted' | 'dismissed' | 'inserted' | 'failed' | 'cancelled'

function startTask(composer: DraftHandle | TaskComposer, title: string): TaskHandle | undefined {
  if (!('startTask' in composer)) return undefined
  try {
    return composer.startTask({ title })
  } catch {
    return undefined // a replacement composer has no task card; the text goes in through setDraft
  }
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 300)

/** Reads the clipboard through the backend and offers the finished text; see the header for the ways in. */
export async function offerRichPaste(
  composer: DraftHandle | TaskComposer,
  invoke: () => Promise<PasteOutcome>,
  t: Translate
): Promise<RichPasteOutcome> {
  const task = startTask(composer, t('taskTitle'))
  try {
    const outcome = await invoke()
    if (!outcome.ok) {
      const message = t(`error.${outcome.error}`, outcome.detail ? { detail: outcome.detail } : undefined)
      if (!task) throw new Error(message) // the host shows the error for the action; the draft is left alone
      if (task.signal.aborted) return 'cancelled'
      task.fail(message)
      return 'failed'
    }
    if (task?.signal.aborted) return 'cancelled'
    if (!task) {
      composer.setDraft(outcome.text)
      return 'inserted'
    }
    return await task.propose(outcome.text, { title: t('proposalTitle') })
  } catch (error) {
    if (!task) throw error
    if (task.signal.aborted) return 'cancelled'
    task.fail(t('error.unexpected', { detail: errorMessage(error) }))
    return 'failed'
  }
}