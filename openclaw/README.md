# Rich Paste — OpenClaw half (interface-check skeleton, T6a)

This folder is a **separate OpenClaw plugin package**, not part of the Hermes plugin at the
repository root. `verify.sh` deliberately keeps it out of the Hermes release snapshot (QA1).
It exists to prove, on this machine's OpenClaw, the three interfaces a real rich-paste
(T6b) will depend on — before any conversion logic is wired in:

1. a **composer action** can change the draft (`composer.setDraft`, and the safer
   `startTask` → `propose` → user **Use** path);
2. the **plugin backend** can read the macOS pasteboard (file URLs, HTML presence/length,
   image presence/size) from the Gateway process;
3. the package passes **`openclaw plugins validate`**.

It does **not** implement rich paste. No HTML→Markdown conversion, no image saving, no
long-text handling. Those belong to T6b and to the shared `core/` (T1).

## Layout

```
openclaw/
  package.json            npm metadata + openclaw block (entry, controlUi source, compat, build pin)
  openclaw.plugin.json    generated manifest (id/name/description copied from src/index.ts by build)
  tsconfig.json           tsc: src -> dist (NodeNext, strict)
  src/
    clipboard.ts          Node-only pasteboard reader (osascript/JXA). No SDK import -> unit-testable.
    composer.ts           the two actions' decisions, SDK-free -> unit-testable with a fake composer.
    contract.ts           defineFeatureContract: one `clipboard` query (operator.read).
    index.ts              backend entry: defineFeaturePlugin -> registers the session action.
    control-ui.ts         browser entry: defineControlUiPlugin -> registerAction(placement:"composer").
  test/
    clipboard.test.ts     real osascript against a PRIVATE pasteboard; fake-runner error paths.
    composer.test.ts      fake composer: what reaches the draft, when; failure leaves draft alone.
```

`src/clipboard.ts` and `src/composer.ts` import no SDK, so `node --test test/` runs them
directly (Node type-stripping) with no install. The SDK-touching files (`contract`, `index`,
`control-ui`) are only exercised by `tsc` + `openclaw plugins build/validate` and by the live
scratch run below.

## Build / validate / test

```sh
cd openclaw
npm ci                 # dev deps: openclaw@2026.12.3 (types), typescript, esbuild, @types/node
npm run build          # tsc -p tsconfig.json && openclaw plugins build
npm run validate       # openclaw plugins validate --json   -> { valid: true, pluginId: "rich-paste" }
npm test               # node --test test/                  -> 24 pass (live cases skip off macOS)
```

`openclaw plugins build` rewrites `openclaw.plugin.json` (adds `controlUi.entry` =
`dist/control-ui/<sha256>/index.js`, `contracts.tools`) and aligns `package.json`; a second
build is byte-identical. `dist/` and `node_modules/` are git-ignored; rebuild before installing.

### Version pinning (the API is experimental)

- `peerDependencies.openclaw: ">=2026.12.3"`, `openclaw.compat.pluginApi: ">=2026.12.3"`,
  `openclaw.build.openclawVersion: "2026.12.3"` — a floor, not a ceiling. OpenClaw only enforces
  floors (`install.minHostVersion` / `compat.pluginApi`); there is no upper bound, so **re-test on
  every host upgrade**.
- The dev dependency is pinned **exactly** to `openclaw@2026.12.3` (the installed host), not
  `latest` (the scaffold's default, which was already 2026.12.4 here). Types come from that npm
  package; it is large (~350 MB on disk) but lives only in the ignored `node_modules/`.
- Verified against host **2026.12.3 (c690870)**, Gateway runtime **Bun 1.4.4 / node 26.12.1**.

## Live check without touching your OpenClaw (scratch instance)

The composer/backend behaviour was verified on a throwaway Gateway with an isolated state dir
and a free port, never the operator's live instance (per `docs/help/testing-live.md`). Recipe:

```sh
S=/tmp/rp-scratch; mkdir -p "$S/state" "$S/workspace"
openssl rand -hex 32 > "$S/token"
cat > "$S/state/openclaw.json5" <<EOF
{ gateway: { mode: "local", bind: "loopback", port: 19589, reload: { mode: "off" },
             auth: { mode: "token", token: "$(cat "$S/token")" } },
  discovery: { mdns: { mode: "off" } },
  agents: { defaults: { workspace: "$S/workspace", skipBootstrap: true } },
  plugins: { load: { paths: ["$PWD"] }, entries: { "rich-paste": { enabled: true } } } }
EOF
# keep stdin open (the Gateway exits when its host lifeline/stdin closes):
sleep 3600 | env OPENCLAW_STATE_DIR="$S/state" OPENCLAW_CONFIG_PATH="$S/state/openclaw.json5" \
  OPENCLAW_DISABLE_BONJOUR=1 OPENCLAW_SKIP_CHANNELS=1 \
  openclaw gateway run --port 19589 --bind loopback &
# then open http://127.0.0.1:19589/ in a browser and sign in with $S/token.
# Backend-only probe (no browser):
env OPENCLAW_STATE_DIR="$S/state" OPENCLAW_CONFIG_PATH="$S/state/openclaw.json5" \
  openclaw gateway call plugins.sessionAction --port 19589 --token "$(cat "$S/token")" --json \
  --params '{"pluginId":"rich-paste","actionId":"clipboard","payload":{}}'
```

Notes learned the hard way:
- The Gateway shuts down when its **stdin lifeline closes**; launch it with a held-open stdin
  (`sleep … |`), not a detached `nohup … &` whose parent exits.
- Pass the scratch env **explicitly per command** (`env A=… B=… openclaw …`). In zsh an unquoted
  `$VAR` holding several assignments is *not* word-split, so `env $SCRATCH openclaw …` silently
  keeps the operator's `OPENCLAW_CONFIG_PATH`/token. Always add `--expect-url ws://127.0.0.1:<port>`
  to `gateway call` so a mis-resolved target fails instead of hitting the live Gateway.
- Clipboard tests use a **private** pasteboard via `RICH_PASTE_PASTEBOARD_NAME`; the general
  pasteboard is only read once, shape-only, never written.

## What the live run showed (design input for T6b)

- `composer.setDraft(text)` replaces the draft immediately but is **not** an undoable editor step
  (Cmd+Z did not restore the previous text). Prefer `composer.startTask(...)` → `task.propose(text,
  {title})`: the host shows a proposal card; **Use** replaces the draft as one undoable step with an
  **Undo** receipt, and Cmd+Z restores the previous draft. Nothing is sent. This matches the Hermes
  half's "always undo-able" rule.
- A composer action's `run` context carries `host`, so the action can call the backend itself:
  `createFeatureClient(contract, host).invoke("clipboard", {})` → Gateway `plugins.sessionAction`
  → backend handler in the Gateway process (Bun) → `osascript`.
- Actions are bound to the pane/session that invoked them; switching sessions does not leak the
  draft edit. With an `icon` the action is a toolbar button (wide layout) or lives in the "+"
  menu (narrow); without an icon it is a text button above the composer.
- The backend reads the pasteboard of the **Gateway host**, not the browser's machine. On a shared
  or remote Gateway that is the wrong clipboard; T6b must gate on locality (`client.isSharedGateway()`
  / connection) before offering rich paste.

## How the plugin should get the core (recommendation for T6b)

Bundle the repo's `core/` (T1) into the backend at build time with esbuild (as `desktop/build.mjs`
already bundles `desktop/src`), keeping `openclaw` imports external. That keeps one conversion code
path shared with the Hermes half and the future CLI (T2), with no separate publish/version-skew.
Publishing `core` as its own npm package is only worth it if a third independent consumer appears.
Conversion belongs in the **backend** (Node/Bun, `domino`+`turndown` work there), returning finished
text to the composer; keep the browser bundle tiny (this skeleton's is ~2.7 KB, no typebox).
