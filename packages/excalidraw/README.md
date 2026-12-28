# @chengzhiyi/pi-excalidraw

Self-contained Hosted v2 Excalidraw diagramming plugin for [pi-webapp](https://github.com/chengzhiyi/pi-webapp). Runs 100% offline under strict CSP with zero host-private imports, zero runtime dependencies, direct auto-applied AI edits with server-backed undo & CAS conflict protection, `.excalidraw` workspace saving, and PNG/SVG export.

See [FRONTEND.md](https://github.com/chengzhiyi/pi-extensions/blob/main/packages/excalidraw/FRONTEND.md) for host-owned cards, page-level parameters, lifecycle/compatibility, and iframe UI negotiation.

## Install and update in pi-webapp

This is an **official optional plugin**, published as `@chengzhiyi/pi-excalidraw` on npm. It requires a `pi-webapp` host with the **Hosted v2 runtime**.

1. In `pi-webapp`, open **Plugins → Official plugins**, find **Excalidraw**, click **Install**, then **Enable**.
2. The published package already bundles Excalidraw, React, locales, CSS, and fonts under `dist/` — end users do not need to build the package or install dev dependencies.
3. Use **Check updates** in Plugins for independent plugin updates. Compatible `pi-webapp` updates also synchronize already-installed official plugins without installing absent ones or re-enabling disabled ones.

**Update & data safety behavior:**

- An open editor defers version switching by default. Close it and apply the pending update, or choose **Update and reopen now** after reviewing the warning that native undo/redo history resets on reload. Only the plugin views/runtime are replaced; the host page and `AgentSession` stay intact.
- Disabling or uninstalling retains workspace `.excalidraw` files and recovery data. Unsaved checkpoints and browser backups are recovery aids, not a replacement for explicitly saving important workspace files.

## Build and verification

Run from `packages/excalidraw` using Node.js 22.19+ (Node 24 also supported). React/ReactDOM, Excalidraw, lazy chunks, locales, CSS, fonts, and notices are bundled into `dist/` with **no installed runtime dependencies**.

```sh
node scripts/build.mjs
node --experimental-transform-types --test test/*.test.ts test/*.test.mjs
../../node_modules/.bin/tsc --noEmit
node test/frame.browser.mjs
node scripts/independent-build.mjs
node scripts/verify.mjs
node test/csp.browser.mjs
```

- `independent-build` copies the resolved build closure into `../../artifacts/independent-build`, rebuilds offline, and verifies every esbuild input stays within that directory.
- `verify` runs `pnpm pack`, validates every resource SHA-256 digest and manifest entry, extracts the tarball into a fixture `node_modules`, and imports/runs its backend.

## Production CSP font policy

The build embeds complete original WOFF2 unicode-range partitions for Excalidraw 0.18.1 instead of running a JS/WASM glyph subsetter, and removes upstream CDN fallbacks so fonts load strictly from local package assets. No `unsafe-eval` or `wasm-unsafe-eval` is required.

`test:csp` extracts the verified tarball, validates every manifest digest, serves resources under the production hosted-asset CSP, and verifies CJK thumbnails and native PNG/source exports with zero page errors, CSP violations, console errors, or external requests. See [CSP-VERIFICATION.md](https://github.com/chengzhiyi/pi-extensions/blob/main/packages/excalidraw/CSP-VERIFICATION.md) for details.

## Host integration contract

- **Manifest**: `package.json#piWebapp` (`apiVersion: 2`, runtime protocol `1`, schema `1`). Relative paths under `./dist/` are enumerated in `resources.json` with SHA-256 digests.
- **Backend (`dist/runtime.js`)**: exports `createRuntime(ctx)`. `describe()` returns the diagram tool descriptors; both tools and UI actions route through `invoke()`. The host supplies authenticated scope and generation fencing on each invocation.
- **Checkpoints & CAS**: one schema-1 `checkpoint` record per plugin/workspace/session stores `{drafts, focused}`. New state uses `expectedRevision: 0`; writes use CAS without automatic retries. `legacy.read {}` supports one-way validated import from legacy `@pi-webapp/diagrams` checkpoints without mutating old files.
- **Workspace broker**: permits only relative `.excalidraw` paths, uses `expectedHash: null` for save-as/new files, and never resolves conflicts by silent overwrite. Domain errors serialize `error.status` (`409` for stale candidates, `404` + `diagram_unavailable` to keep backups and stop polling) and `error.reason`.

## Frame protocol

Both frontend manifest entries point to `dist/frame.html` with URL parameters `parentOrigin`, `pluginId`, `generation`, and `mountId`. The host connects via `{type:'pi:hosted:connect', protocol:1, pluginId, generation, mountId}` transferring one `MessagePort` from `parentOrigin`.

- **Host RPC methods**: `describe`, `initialize(HostedViewMount)`, `update`, `flush`, `freeze`, `restore`, `dispose`. Session binding is immutable after `initialize`.
- **Plugin-to-host calls**: `action {action, input}`, `openPanel {kind, contentId, title}`, `changed {dirty, busy}`, `sendMessage`, and `abort`.
- **Flush & freeze**: flush every mounted frame; flush refuses to succeed during active IME composition, pointer interaction, text editing, or transform mutations. `freeze` returns `{mount, undoClearedOnReopen: true}` after flush; `restore` accepts only the same session. Persistent state and browser backups recover content, not native undo history.
- **Dispose**: unmounts React, cancels timers/subscriptions/blob URLs, and closes the port after replying.

## License

MIT. See [LICENSE](LICENSE) and bundled third-party notices in `dist/THIRD-PARTY-NOTICES.txt`.
