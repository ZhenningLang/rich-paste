// Backend entry of the OpenClaw half. defineFeaturePlugin registers every contract operation as a session
// action, which the browser reaches with host.request('plugins.sessionAction'); this code runs in the
// Gateway process on the machine whose pasteboard is read.

import { defineFeaturePlugin } from 'openclaw/plugin-sdk/feature-plugin'

import { readClipboard } from './clipboard.js'
import { contract } from './contract.js'

export default defineFeaturePlugin({
  contract,
  name: 'Rich Paste',
  // The build copies id, name and description from here into openclaw.plugin.json.
  description: 'Paste the clipboard into the composer as Markdown: files, images and web excerpts.',
  setup() {
    return {
      clipboard: () => readClipboard()
    }
  }
})
