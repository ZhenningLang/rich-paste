// The two composer actions of the interface-check skeleton, without the SDK: control-ui.ts only wires
// them, so node:test can run the decisions here against a fake composer.
//
//   fixed draft   replaces the draft with a fixed string through composer.setDraft
//   clipboard     asks the backend what the pasteboard holds and offers the answer as a proposal
//
// The proposal is the path Rich Paste will take for real: nothing replaces the draft until the user
// chooses Use, and undo brings the previous draft back. A replacement composer has no task card; there
// the text goes in through setDraft. A failed request leaves the draft alone in both cases.

import type { ClipboardReport } from './clipboard.js'

export const FIXED_DRAFT = 'Rich Paste: the composer action replaced this draft.'
export const CLIPBOARD_TASK_TITLE = 'Reading the clipboard'
export const CLIPBOARD_PROPOSAL_TITLE = 'Rich Paste: clipboard'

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

export type ReportOutcome = 'accepted' | 'dismissed' | 'inserted' | 'failed' | 'cancelled'

export function applyFixedDraft(composer: DraftHandle): string {
  composer.setDraft(FIXED_DRAFT)
  return FIXED_DRAFT
}

/** The report as the text offered to the draft: one block, so accepting it replaces the draft once. */
export function formatClipboardReport(report: ClipboardReport): string {
  if (!report.supported) return 'Rich Paste: the clipboard cannot be read on this machine (' + report.runtime + ').'
  const lines = ['Rich Paste looked at the clipboard:', 'files: ' + report.fileCount, ...report.files.map(file => '- ' + file)]
  lines.push('HTML: ' + (report.hasHtml ? 'yes, ' + report.htmlLength + ' characters' : 'no'))
  lines.push('image: ' + (report.imageBytes === null ? 'no' : 'yes, ' + report.imageBytes + ' bytes (' + report.imageTypes.join(', ') + ')'))
  lines.push('text: ' + (report.hasText ? 'yes' : 'no'))
  lines.push('backend: ' + report.runtime)
  return lines.join('\n')
}

function startTask(composer: DraftHandle | TaskComposer, title: string): TaskHandle | undefined {
  if (!('startTask' in composer)) return undefined
  try {
    return composer.startTask({ title })
  } catch {
    return undefined // a replacement composer has no task card; the text goes in through setDraft
  }
}

/** Reads the clipboard through the backend and offers the result; see the header for the two ways in. */
export async function offerClipboardReport(
  composer: DraftHandle | TaskComposer,
  invoke: () => Promise<ClipboardReport>
): Promise<ReportOutcome> {
  const task = startTask(composer, CLIPBOARD_TASK_TITLE)
  try {
    const text = formatClipboardReport(await invoke())
    if (!task) {
      composer.setDraft(text)
      return 'inserted'
    }
    if (task.signal.aborted) return 'cancelled'
    return await task.propose(text, { title: CLIPBOARD_PROPOSAL_TITLE })
  } catch (error) {
    if (!task) throw error // the host shows the error for the action; the draft is left alone
    if (task.signal.aborted) return 'cancelled'
    task.fail(error instanceof Error ? error.message : String(error))
    return 'failed'
  }
}
