// Browser entry of the OpenClaw half; `openclaw plugins build` bundles it into dist/control-ui/. It only
// wires the two composer actions: the decisions are in composer.ts, the reading happens in the backend.

import { defineControlUiPlugin } from 'openclaw/plugin-sdk/control-ui'
import { createFeatureClient, type FeatureClientContract } from 'openclaw/plugin-sdk/feature-contract'

import { applyFixedDraft, offerClipboardReport } from './composer.js'
import type { contract } from './contract.js'

// Routing only. The schemas stay in the backend's contract, so typebox is not bundled into the browser.
const browserContract = {
  pluginId: 'rich-paste',
  operations: { clipboard: { kind: 'query' } }
} satisfies FeatureClientContract<typeof contract>

export default defineControlUiPlugin({
  id: 'rich-paste',
  activate(host) {
    host.ui.registerAction({
      id: 'fixed-draft',
      label: 'Rich Paste: fixed draft',
      placement: 'composer',
      run({ composer }) {
        if (composer) applyFixedDraft(composer)
      }
    })
    // With an icon the action sits in the composer toolbar; without one it is a text button above it.
    host.ui.registerAction({
      id: 'clipboard',
      label: 'Rich Paste: clipboard',
      icon: 'fileText',
      placement: 'composer',
      async run({ composer, host }) {
        if (!composer) return
        await offerClipboardReport(composer, () => createFeatureClient<typeof contract>(browserContract, host).invoke('clipboard', {}))
      }
    })
  }
})
