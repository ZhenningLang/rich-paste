// Backend entry of the OpenClaw half. defineFeaturePlugin registers the contract operation as a session
// action, which the browser reaches with createFeatureClient; this code runs in the Gateway process on
// the machine whose pasteboard is read. The build (build.mjs) bundles it with the repo's core/, keeping
// openclaw and jsdom external.

import { defineFeaturePlugin } from 'openclaw/plugin-sdk/feature-plugin'
import { toolPluginMetadataSymbol } from 'openclaw/plugin-sdk/tool-plugin'

import { contract } from './contract.ts'
import { PASTE_CONFIG_SCHEMA, resolvePasteConfig, runPaste } from './paste.ts'

const entry = defineFeaturePlugin({
  contract,
  name: 'Rich Paste',
  // The build copies id, name and description from here into openclaw.plugin.json.
  description: 'Paste the clipboard into the composer as Markdown: files, images and web excerpts.',
  setup(api) {
    const config = resolvePasteConfig(api.pluginConfig)
    return {
      paste: (input, context) => {
        // The live check the SDK gives the session action: several people share this Gateway, so the
        // clipboard is the host user's, not necessarily the caller's. Anything but a session action
        // (a tool or command surface, if ever declared) gets the strict answer.
        const sharedGateway =
          context.source === 'session-action' ? (context.action.client?.isSharedGateway?.() ?? false) : true
        return runPaste(input, { config, sharedGateway })
      }
    }
  }
})

// defineFeaturePlugin has no configSchema option; declare it on the authoring metadata the build reads
// (the symbol is a public SDK export) so `openclaw plugins build` writes it into the manifest.
entry[toolPluginMetadataSymbol].configSchema = PASTE_CONFIG_SCHEMA

export default entry