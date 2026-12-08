// The one operation of the skeleton, declared once for the backend (index.ts) and the browser
// (control-ui.ts imports it as a type only). It is a query: it only reads, so the Gateway asks the
// browser for operator.read, not operator.write.

import { Type } from 'typebox'
import { defineFeatureContract } from 'openclaw/plugin-sdk/feature-contract'

import { MAX_FILES } from './clipboard.js'

export const contract = defineFeatureContract({
  pluginId: 'rich-paste',
  operations: {
    clipboard: {
      kind: 'query',
      description: 'Describe the macOS pasteboard: the files on it, and whether it also carries HTML, an image or plain text.',
      input: Type.Object({}, { additionalProperties: false }),
      output: Type.Object(
        {
          supported: Type.Boolean(),
          files: Type.Array(Type.String({ maxLength: 4096 }), { maxItems: MAX_FILES }),
          fileCount: Type.Integer({ minimum: 0 }),
          hasHtml: Type.Boolean(),
          htmlLength: Type.Integer({ minimum: 0 }),
          hasImage: Type.Boolean(),
          imageBytes: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
          imageTypes: Type.Array(Type.String({ maxLength: 128 }), { maxItems: 32 }),
          hasText: Type.Boolean(),
          runtime: Type.String({ maxLength: 64 })
        },
        { additionalProperties: false }
      )
    }
  },
  events: {}
})
