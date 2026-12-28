# pi-extensions

Official interactive plugins and cross-boundary protocol for [pi-webapp](https://github.com/chengzhiyi/pi-webapp) — the open-source, local-first personal Agent workbench built on Pi.

[简体中文](README.zh-CN.md) · [Packages](#packages) · [Install in pi-webapp](#install-in-pi-webapp) · [Build a plugin](#build-a-hosted-v2-plugin) · [Local development](#local-development) · [Release pipeline](#release-pipeline) · [Contributing](CONTRIBUTING.md)

## Overview

`pi-extensions` is the pnpm monorepo that maintains `@chengzhiyi/pi-web-protocol` and the official interactive plugins for `pi-webapp`. Every plugin in this workspace follows two core rules:

- **Zero host intrusion.** Plugins integrate with `pi-webapp` through versioned manifests and generic host capabilities in `@chengzhiyi/pi-web-protocol`. No plugin-specific branches live in `pi-webapp`'s host core.
- **100% offline, strict-CSP bundles.** Hosted v2 plugins bundle all browser JS, CSS, WASM, and fonts under their own `dist/` directory with SHA-256 verification (`resources.json`), zero external CDN requests, and zero `eval` on agent paths.

## Packages

### Protocol

| Package | Version / Scope | Description |
| :--- | :--- | :--- |
| [`@chengzhiyi/pi-web-protocol`](packages/protocol/README.md) | Hosted v2 & Web v1 | Versioned manifest, iframe & declarative JSON UI schemas, session actions, host capabilities (`ui.overlay`, `session.events`, `voice.broker`), and lifecycle contracts shared by `pi-webapp` and standalone plugins. |

### Interactive Plugins (Hosted v2)

All hosted v2 plugins are optional and installed on demand inside `pi-webapp`. They run locally in your workspace with human-priority editing (undo, locks, or conflict review instead of silent overwrites).

| Package | Surface | Highlights |
| :--- | :--- | :--- |
| [`@chengzhiyi/pi-3d`](packages/3d/README.md) | **3D Stage** | Three.js (MIT) interactive 3D stage with blank canvas & bundled showcases, `.glb`/`.gltf`/`.obj`/`.stl` import, GLB animations & sub-part gizmos, click interactions, camera/object locks, HD PNG/MP4 export for `pi-video`, and optional local Blender Cycles/EEVEE offline rendering. |
| [`@chengzhiyi/pi-pencil`](packages/pencil/README.md) | **OpenPencil** | Local WASM UI design editor (`.fig`, `.jam`, `.pen`, `.drawio`) with auto layout, interactive component Preview, layer locks, code export (JSX/Tailwind/HTML), and workspace `designs/` saving. |
| [`@chengzhiyi/pi-video`](packages/video/README.md) | **Video (OpenFilm)** | Multi-track video workspace powered by OpenFilm Studio (`film.html` + HTML/3D clips + locked audio tracks), frame inspection (`video_look`), and MP4/MOV/WebM rendering. Requires local `ffmpeg` (~130 MB first-run download). |
| [`@chengzhiyi/pi-excalidraw`](packages/excalidraw/README.md) | **Excalidraw** | Editable architecture & concept diagrams on the native Excalidraw canvas with CAS conflict review, `.excalidraw` workspace saving, and PNG/SVG export. |
| [`@chengzhiyi/pi-sheets`](packages/sheets/README.md) | **Sheets** | Local spreadsheet workbench built on Apache-2.0 Univer Sheets Core and MIT ExcelJS. Supports `.xlsx`/`.csv`/`.pisheet` round-trip, live Excel formula calculation, and automatic protection for hand-edited cells. |
| [`@chengzhiyi/pi-docs`](packages/docs/README.md) | **Docs** | Distraction-free collaborative Markdown paper canvas (BlockNote / Tiptap) with Docs Home, lossless YAML frontmatter/H1/Callout sync, auto-save with disk-conflict recovery, live `π` orb selection context, and red/green AI review suggestions. |
| [`@chengzhiyi/pi-companion`](packages/companion/README.md) | **3D Companion** | Character-agnostic local 3D voice companion overlay (Three.js) supporting custom `.vrm`/`.glb` avatar packs, transparent desktop & in-page overlays (`Alt+Space`), low-latency BYOK dual-track voice via `voice.broker`, and live emotion/lip-sync. |

### Pi Extensions (Web v1)

| Package | Surface | Highlights |
| :--- | :--- | :--- |
| [`@chengzhiyi/pi-plan-mode`](packages/plan-mode/README.md) | **Plan Mode** | Read-only planning mode for Pi and `pi-webapp` with interactive multi-question clarification (`ask_user`), plan approval cards (`submit_plan`), scoped temporary execution grants, and full-document preview. |

## Install in pi-webapp

End users do not need to clone or build this repository.

- **Official catalog plugins** (**3D Stage**, **OpenPencil**, **Video**, **Excalidraw**, **Sheets**, **Docs**): open `pi-webapp`, go to **Plugins → Official plugins**, and click **Install** then **Enable**.
- **Community & discoverable Hosted v2 plugins** (including **3D Companion**): open **Plugins → Discover** in `pi-webapp`, or install from npm via Pi:

```bash
pi install npm:@chengzhiyi/pi-plan-mode
```

For general `pi-webapp` installation and desktop downloads, see the [pi-webapp documentation](https://pi.emath.top/).

## Build a Hosted v2 plugin

You can build and publish standalone `pi-webapp` plugins in your own repository by depending only on `@chengzhiyi/pi-web-protocol`:

1. Declare `piWebapp.apiVersion: 2` in `package.json`, pointing to an ESM `backend.entry` exporting `createRuntime(context)` and a verified `resourcesManifest` (`./dist/resources.json`).
2. Choose a frontend mode:
   - **Iframe mode** (`frontend.mode: "iframe"`): ship a self-contained web app under `./dist/` for rich interactive canvases, editors, or 3D stages.
   - **Declarative UI mode** (`frontend.mode: "declarative"`): return `HostedDeclarativeView` JSON from action `"ui.render"` using native host UI primitives, with zero frontend build step.
3. Add `"pi-webapp-plugin"` (plus optional category keywords such as `design`, `docs`, `3d`, `video`, `devdata`) to `package.json#keywords` and declare `piWebapp.display` + `piWebapp.contribution`. `.github/workflows/update-plugin-catalog.yml` runs `scripts/build-plugin-catalog.mjs` every 6 hours to index verified npm packages into `catalog.json` on the `catalog` branch for **Plugins → Discover** without requiring a PR to `pi-webapp`.

See [`@chengzhiyi/pi-web-protocol`](packages/protocol/README.md) for the full Hosted v2 and Web v1 contract, and [`packages/excalidraw/FRONTEND.md`](packages/excalidraw/FRONTEND.md) for iframe handshake and lifecycle details.

## Local development

Requires **Node.js 22.19+** and **pnpm 10.18.1**. Joint development expects a sibling `../pi-webapp` checkout.

### First-time setup

```bash
cd ../pi-extensions
pnpm install
pnpm build

cd ../pi-webapp
npm install
npm run build
```

### Run Hosted v2 plugins against a local `pi-webapp`

Point `pi-webapp` at one or more local Hosted v2 package directories with `PI_WEBAPP_HOSTED_DEV_ROOTS` (separated by your OS path delimiter, `:` on macOS/Linux or `;` on Windows), or add their absolute paths to `~/.pi/agent/pi-web/hosted-dev.json`:

```bash
cd ../pi-webapp
PI_WEBAPP_HOSTED_DEV_ROOTS=../pi-extensions/packages/3d:../pi-extensions/packages/docs npm run start
```

### Run Web v1 plugins (`plan-mode`) with watch mode

In terminal 1:

```bash
cd ../pi-extensions
pnpm dev
```

In terminal 2:

```bash
cd ../pi-webapp
PI_WEBAPP_PLUGIN_DEV_ROOTS=../pi-extensions/packages/plan-mode npm run start
```

`PI_WEBAPP_PLUGIN_DEV_ROOTS` explicitly trusts local Web v1 package directories for development. Browser JS/CSS rebuilds refresh the page automatically, and Pi entrypoint rebuilds trigger `/web-dev-reload` once the active agent turn settles. For direct Pi TUI testing, run `pi -e ../pi-extensions/packages/plan-mode -e ./dist/extension.js` and use `/reload` after rebuilding.

### Troubleshooting & verification

- Inspect the running service URL with `npm run status` in `pi-webapp`, logs at `~/.pi/agent/pi-web/launcher.log`, and stop the background service with `npm run stop`.
- After changing `pi-webapp` host TypeScript, rebuild (`npm run build`) and restart the service.
- Run the full verification gates before opening a pull request:

```bash
cd ../pi-extensions
pnpm check && pnpm test && pnpm build && pnpm pack:check
node scripts/knowledge-guard.mjs --check
```

## Release pipeline

- **Pull requests target `alpha`.** `.github/workflows/ci.yml` runs type-checking, unit/browser/CSP tests, builds, tarball validation (`pnpm pack:check`), and isolated archive installation tests without publishing to npm.
- **Releases promote `alpha → main`.** On `main`, the release script compares each public package's source fingerprint against `piRelease.fingerprint` on npm `latest` and publishes only changed packages (plus downstream dependents if `@chengzhiyi/pi-web-protocol` changed) via npm Trusted Publishing (OIDC).
- Repository-level documentation changes (such as this root `README.md`) run CI checks without triggering npm releases.
- Preview the release plan locally without modifying files:

```bash
pnpm release:plan
```

For first-time package staging and 2FA promotion procedures, see [docs/ci-staged-first-publication.md](docs/ci-staged-first-publication.md).

## Documentation & architecture

- [Knowledge Index (`INDEX.md`)](INDEX.md) — active architecture ADRs, plugin plans, and release runbooks under [`docs/`](docs/)
- [Protocol contract (`packages/protocol/README.md`)](packages/protocol/README.md) — Hosted v2 & Web v1 API specification
- [Contributing (`CONTRIBUTING.md`)](CONTRIBUTING.md) — branch workflow, commit conventions, and verification checklist

## License

MIT. See [LICENSE](LICENSE). Individual packages include third-party notices in their `LICENSE`, `NOTICE.txt`, or `dist/THIRD-PARTY-NOTICES.txt`.
