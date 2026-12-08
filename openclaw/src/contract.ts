// The one operation of the OpenClaw half, declared once for the backend (index.ts) and the browser
// (control-ui.ts imports it as a type only). It is an action, not a query: it saves files on the
// Gateway host, so the Gateway asks the browser for operator.write.

import { Type } from 'typebox'
import { defineFeatureContract } from 'openclaw/plugin-sdk/feature-contract'

// Explicit tuples: Type.Union over a .map() array loses the literal types (Static becomes never).
const kindSchema = Type.Union([
  Type.Literal('file'),
  Type.Literal('file-list'),
  Type.Literal('image'),
  Type.Literal('html'),
  Type.Literal('whole-page'),
  Type.Literal('long-text'),
  Type.Literal('text')
])
const errorSchema = Type.Union([
  Type.Literal('shared-gateway'),
  Type.Literal('remote-gateway'),
  Type.Literal('unsupported-platform'),
  Type.Literal('empty-clipboard'),
  Type.Literal('read-failed'),
  Type.Literal('save-failed'),
  Type.Literal('plan-failed')
])

export const contract = defineFeatureContract({
  pluginId: 'rich-paste',
  operations: {
    paste: {
      kind: 'action',
      description: 'Read the Gateway host\'s macOS clipboard and plan the rich paste: the text for the draft, with the clipboard image and long text saved to files on the Gateway.',
      input: Type.Object(
        {
          /** The Control UI page was opened from a loopback address: the browser is (almost certainly) on the Gateway host. */
          browserLocal: Type.Boolean(),
          /** The browser's host.locale; the core's labels in the pasted text follow it. */
          locale: Type.String({ maxLength: 35 })
        },
        { additionalProperties: false }
      ),
      output: Type.Union([
        Type.Object(
          {
            ok: Type.Literal(true),
            kind: kindSchema,
            /** What to paste, exactly; the contract's rows, Markdown style. */
            text: Type.String({ maxLength: 1_048_576 }),
            multiline: Type.Boolean(),
            /** What was written on the Gateway before this answer: the image and/or the long text. */
            saved: Type.Array(
              Type.Object(
                {
                  path: Type.String({ maxLength: 4096 }),
                  name: Type.String({ maxLength: 256 }),
                  kind: Type.Union([Type.Literal('image'), Type.Literal('long-text')])
                },
                { additionalProperties: false }
              ),
              { maxItems: 2 }
            ),
            fallback: Type.Optional(Type.Union([Type.Literal('too-big'), Type.Literal('nothing-converted')]))
          },
          { additionalProperties: false }
        ),
        Type.Object(
          {
            ok: Type.Literal(false),
            error: errorSchema,
            detail: Type.Optional(Type.String({ maxLength: 300 }))
          },
          { additionalProperties: false }
        )
      ])
    }
  },
  events: {}
})