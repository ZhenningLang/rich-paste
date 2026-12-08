// Browser entry of the OpenClaw half; `openclaw plugins build` bundles it into dist/control-ui/. It only
// wires the composer action: the decisions are in composer.ts, the reading and saving in the backend.
// The bundle stays small: no typebox, no core, no DOM library.

import { defineControlUiPlugin, translateControlUiMessage } from 'openclaw/plugin-sdk/control-ui'
import { createFeatureClient, type FeatureClientContract } from 'openclaw/plugin-sdk/feature-contract'

import { offerRichPaste } from './composer.ts'
import { messagesFor } from './messages.ts'
import type { contract } from './contract.ts'

// Routing only. The schemas stay in the backend's contract, so typebox is not bundled into the browser.
const browserContract = {
  pluginId: 'rich-paste',
  operations: { paste: { kind: 'action' } }
} satisfies FeatureClientContract<typeof contract>

/** A loopback page origin means the browser is on the Gateway host (barring a tunnel, which looks
 *  local and is the user's own choice). Anything else may be another machine: the backend gates it. */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host.endsWith('.localhost') || /^127\./.test(host) || host === '::1' || host === '[::1]'
}

export default defineControlUiPlugin({
  id: 'rich-paste',
  activate(host) {
    const t = (key: string, params?: Record<string, string>) => translateControlUiMessage(messagesFor, host.locale, key, params)
    host.ui.registerAction({
      id: 'rich-paste',
      label: t('actionLabel'),
      // The host icon registry (2026.12.3/4) has no clipboard/paste icon; fileText is the closest.
      icon: 'fileText',
      placement: 'composer',
      // The host re-resolves as the pane changes, so the label follows a locale switch.
      resolve: () => ({ label: t('actionLabel') }),
      async run({ composer, host }) {
        if (!composer) return
        if (!host.connection.connected) throw new Error(t('error.disconnected'))
        if (!host.connection.canWrite) throw new Error(t('error.no-write'))
        const client = createFeatureClient<typeof contract>(browserContract, host)
        await offerRichPaste(
          composer,
          () => client.invoke('paste', { browserLocal: isLoopbackHost(location.hostname), locale: host.locale }),
          t
        )
      }
    })
  }
})