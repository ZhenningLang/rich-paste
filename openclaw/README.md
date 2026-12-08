# Rich Paste — OpenClaw half

A **separate OpenClaw plugin package**, not part of the Hermes plugin at the repository root.
`verify.sh` deliberately keeps it out of the Hermes release snapshot (QA1). It adds one composer
action, **Rich Paste / 富粘贴**, that reads the Gateway host's macOS clipboard and offers the paste
as Markdown — the same contract every rich-paste host follows (`core/paste-plan.ts`, T1).

The conversion is the shared `core/`, bundled into the backend at build time. The browser bundle
stays tiny (no converter, no typebox); it only wires the action and proposes the finished text.

## What a paste does

The backend `paste` operation (a session **action**, so it needs `operator.write` — it saves files):

1. **Gate.** macOS only; refuse a shared Gateway (`client.isSharedGateway()`, the clipboard is the
   host user's, not necessarily the caller's); refuse a non-local browser unless `allowRemoteBrowser`
   is set (see *Locality* below).
2. **Read** the pasteboard through `osascript`/JXA: file URLs, the HTML and plain-text flavours, and
   the first image representation written to a private temp file (never through stdout).
3. **Save** the clipboard image into the cache under a content hash (`img-<sha256[:16]>.<ext>`).
4. **Plan** with `core/paste-plan.ts`, style `markdown`, parsing HTML with **jsdom** (see *Why jsdom*).
5. **Save** the long text the plan asks for (`paste-<digest>.txt`); the core itself never writes a file.
6. Return the finished `text` plus what was `saved`. The browser offers it through
   `startTask → propose`: nothing replaces the draft until the user chooses **Use**, and **Undo**
   restores the previous draft. A refusal or failure leaves the draft alone.

Contract rows (Markdown host style): one file → `[name](path)`; several → a `- path` list; an image →
`![name](path)`; an HTML fragment → Markdown; a whole page → the article only; text ≥ 64 KB → saved,
`[name](path)`; plain text → as it is; empty → a refusal, not an empty proposal.

## Layout

```
openclaw/
  package.json            npm metadata + openclaw block (entry, controlUi source, compat, build pin)
  openclaw.plugin.json    generated manifest (build copies id/name/description/configSchema from src)
  build.mjs               esbuild: src/index.ts + ../core -> dist/index.js (openclaw, jsdom external)
  tsconfig.json           tsc --noEmit typecheck of src + ../core
  src/
    clipboard.ts          Node-only pasteboard reader (osascript/JXA). No SDK import -> unit-testable.
    paste.ts              the operation: gates, save, core plan, save. No SDK import -> unit-testable.
    messages.ts           en/zh browser strings (resolved with the SDK's translateControlUiMessage).
    composer.ts           the action's decision (startTask -> propose / fail). No SDK import.
    contract.ts           defineFeatureContract: one `paste` action (operator.write).
    index.ts              backend entry: defineFeaturePlugin -> registers the session action.
    control-ui.ts         browser entry: defineControlUiPlugin -> registerAction(placement:"composer").
  test/
    clipboard.test.ts     real osascript against a PRIVATE pasteboard; fake-runner error paths.
    paste.test.ts         fake reader + real temp dir: gates, contract rows, saving, locale.
    composer.test.ts      fake composer: propose / fail / insert / cancel; localized messages.
```

`clipboard.ts`, `paste.ts`, `composer.ts` and `messages.ts` import no SDK, so `node --test test/` runs
them directly (Node type-stripping). The SDK-touching files (`contract`, `index`, `control-ui`) are
exercised by `tsc` + `openclaw plugins build/validate` and the live scratch run below.

## Build / validate / test

```sh
cd openclaw
npm ci                 # dev deps: openclaw@2026.12.4 (types), typescript, esbuild, the converter deps
npm run build          # tsc --noEmit && node build.mjs (backend bundle) && openclaw plugins build
npm run validate       # openclaw plugins validate --json   -> { valid: true, pluginId: "rich-paste" }
npm test               # node --test test/                  -> 48 pass (live cases skip off macOS)
```

`openclaw plugins build` rewrites `openclaw.plugin.json` (`controlUi.entry` content hash,
`contracts.tools`, and `configSchema` from the entry metadata) and aligns `package.json`; a second
build is byte-identical (`plugins build --check` reports up to date). `dist/` and `node_modules/` are
git-ignored; rebuild before installing.

### How the plugin gets the core

`build.mjs` bundles the repo's `core/` (and turndown, turndown-plugin-gfm, Readability) into
`dist/index.js`, keeping `openclaw` and `jsdom` external — the same approach as `desktop/build.mjs`.
One conversion code path serves the Hermes half, this plugin and the future CLI (T2); no separate
publish or version skew. Publishing `core` as its own npm package is only worth it if a third
independent consumer appears.

### Why jsdom (not domino)

The core's whole-page rule (Readability) judges a page differently under domino than under jsdom —
a whole-page fixture came out `html` (part) with domino but `whole-page` with jsdom. The core's own
Node tests use jsdom, and the Hermes half uses the browser's DOMParser; to paste the same thing the
backend parses with **jsdom**. jsdom cannot be esbuild-bundled (it reads its default stylesheet from
disk relative to its own module), so it is a runtime `dependency`, resolved from the plugin's
`node_modules`. Verified under both Node and the Gateway's Bun runtime.

### Version pinning (the API is experimental)

- `peerDependencies.openclaw: ">=2026.12.3"`, `compat.pluginApi: ">=2026.12.3"` — a floor, not a
  ceiling; **re-test on every host upgrade**.
- The dev dependency is pinned **exactly** to `openclaw@2026.12.4` (the installed host);
  `openclaw.build.openclawVersion: "2026.12.4"`. Types come from that npm package (large, but only in
  the ignored `node_modules/`).
- Verified against host **2026.12.4 (ba32dcf)**, Gateway runtime **Bun** (`bin/bun`).

## Config (`plugins.entries.rich-paste.config`)

| key | default | meaning |
|---|---|---|
| `saveDir` | `~/.cache/rich-paste` | absolute dir (`~` allowed) for saved images and long text; a non-absolute value falls back to the default |
| `longTextBytes` | `65536` | plain text of at least this many UTF-8 bytes is saved to a file and its link pasted |
| `imageFormat` | `markdown` | `markdown` → `![name](path)`; or a template with `{path}` `{name}` `{filename}` `{dir}` |
| `allowRemoteBrowser` | `false` | allow rich paste when the Control UI is not opened from a loopback address (the clipboard is still the Gateway host's) |

`defineFeaturePlugin` has no `configSchema` option, so `index.ts` declares it on the authoring
metadata (`toolPluginMetadataSymbol`, a public SDK export) that `openclaw plugins build` reads.

## Locality gating

The backend reads the **Gateway host's** clipboard, not the browser's machine. Two gates:

- **Shared Gateway** — `client.isSharedGateway()` (a live check the SDK gives the session action).
  When several people share the Gateway, the clipboard is the host user's, so the operation refuses.
- **Non-local browser** — the browser passes `browserLocal` (the Control UI page origin is loopback:
  `localhost`, `127.*`, `::1`). A non-loopback origin may be another machine, so the operation refuses
  unless `allowRemoteBrowser` is set. This is a heuristic: an SSH tunnel looks local, and a LAN-IP
  address of the *same* machine looks remote — `allowRemoteBrowser` is the escape hatch for the latter.

## Live check without touching your OpenClaw (scratch instance)

Verified on a throwaway Gateway with an isolated state dir and a free port, never the operator's live
instance. Recipe (pass the scratch env **explicitly per command**; in zsh an unquoted `$VAR` holding
several assignments is *not* word-split, so `env $SCRATCH openclaw …` silently keeps the operator's
`OPENCLAW_CONFIG_PATH`/token — always add `--expect-url` so a mis-resolved target fails):

```sh
S=/tmp/rp-scratch; R=~/.openclaw/runtime/current; mkdir -p "$S/state" "$S/workspace" "$S/save"
openssl rand -hex 32 > "$S/token"
cat > "$S/state/openclaw.json5" <<EOF
{ gateway: { mode: "local", bind: "loopback", port: 19590, reload: { mode: "off" },
             auth: { mode: "token", token: "$(cat "$S/token")" } },
  discovery: { mdns: { mode: "off" } },
  agents: { defaults: { workspace: "$S/workspace", skipBootstrap: true } },
  plugins: { load: { paths: ["$PWD"] },
             entries: { "rich-paste": { enabled: true, config: { saveDir: "$S/save" } } } } }
EOF
# keep stdin open (the Gateway exits when its host lifeline/stdin closes); clear the operator env:
sleep 3600 | env -i PATH="/usr/bin:/bin:/usr/sbin:/sbin:$R/bin" HOME="$HOME" TMPDIR="$S/tmp" \
  OPENCLAW_STATE_DIR="$S/state" OPENCLAW_CONFIG_PATH="$S/state/openclaw.json5" \
  OPENCLAW_DISABLE_BONJOUR=1 OPENCLAW_SKIP_CHANNELS=1 OPENCLAW_GATEWAY_HOST_LIFELINE=stdin \
  RICH_PASTE_PASTEBOARD_NAME="rp-scratch-pb" \
  "$R/bin/bun" "$R/lib/node_modules/openclaw/openclaw.mjs" gateway run --port 19590 --bind loopback &
# Backend probe (seed the private pasteboard first; see test/clipboard.test.ts's writer):
env -i PATH="/usr/bin:/bin:/usr/sbin:/sbin:$R/bin" HOME="$HOME" \
  OPENCLAW_STATE_DIR="$S/state" OPENCLAW_CONFIG_PATH="$S/state/openclaw.json5" \
  "$R/bin/bun" "$R/lib/node_modules/openclaw/openclaw.mjs" gateway call plugins.sessionAction \
  --port 19590 --token "$(cat "$S/token")" --expect-url ws://127.0.0.1:19590 --json \
  --params '{"pluginId":"rich-paste","actionId":"paste","payload":{"browserLocal":true,"locale":"en"}}'
# Browser: open http://127.0.0.1:19590/, sign in with $S/token, open the composer "+" menu → Rich Paste
# → 富粘贴. The proposal card offers the text; Use writes the draft with an Undo receipt.
```

Clipboard tests use a **private** pasteboard via `RICH_PASTE_PASTEBOARD_NAME`; the general pasteboard
is only read once, shape-only, never written. Release the private pasteboard and remove `$S` when done.

## What the live run showed (2026.12.4)

- Backend through the real transport (Bun): plain text, HTML fragment, whole page, image (en `![Image]`
  / zh `![图]`, dedup by hash), long text (saved file + link), one file (`[name](path)`); saved files
  land in `saveDir`. Gates: `browserLocal:false` → `remote-gateway`. Schema: an extra payload field or
  a missing required field → `INVALID_REQUEST`; an unknown action → `UNAVAILABLE`.
- Browser (zh locale): the action label is **富粘贴**; the proposal card shows the finished text with
  **忽略 / 使用** and "不会自动发送"; **Use** writes the draft as one undoable step with an **撤销**
  receipt; **Undo** restores the previous draft. An empty clipboard shows the failure card
  "剪贴板是空的，没有可贴的内容。" with "你的草稿未更改" and **重试**.