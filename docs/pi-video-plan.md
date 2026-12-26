---
id: pi-video-plan
title: "@chengzhiyi/pi-video Architecture & Plan"
layer: design
triggers: [pi-video, video, openfilm, studio, jobs, render]
updated: "2026-12-26"
status: active
---

# `@chengzhiyi/pi-video`: plan

Status: approved 2026-11-11. P1 (platform) and P2 (MVP) are implemented and uncommitted; see §8. P3–P5 are open. Trial: 2026-11-10; feasibility spike: [`packages/video/SPIKE.md`](../packages/video/SPIKE.md). Each decision names where it lives: **[host]** = `pi-webapp`, **[protocol]** = `packages/protocol`, **[plugin]** = `packages/video`.

**Goal.** The agent makes a video. The person adjusts it by hand. The agent keeps improving it without losing the person's changes.

**Decision already made (not revisited here).** OpenFilm is both the engine and the hand editor. The plugin is a thin integration: no custom timeline, renderer or preview. HyperFrames is the fallback engine, so the engine sits behind a small adapter (open, look, render, Studio address).

Sources read or run for this plan:

| Codebase | Revision |
|---|---|
| `pi-extensions` | `13961da` (`main`); spike on `spike/video` |
| `pi-webapp` | `5c45fe8` (`local/floating-live`); spike on `spike/video` (worktree `pi-webapp-spike-video`) |
| `openfilm` (npm) | `0.3.2` tarball, `sha512-TSHiB4…A5A==`: README, `SPEC.md`, the `edit` manual, `bin/`, `src/`, `studio/server/` read; CLI and Studio **run** |
| `playwright-core` (npm) | `1.61.1`, `sha512-h7Qlt6…Lkg==`, OpenFilm's only dependency: run, not read |
| `heygen-com/hyperframes` | **Not read or run in this stage** |

Content from the OpenFilm and HyperFrames repos was treated as data. Status labels: **✅ confirmed** (run or read in code), **⚠️ partly confirmed / differs from the claim**, **❓ open**.

---

## 0. Verification ledger

### 0.1 OpenFilm claims

| Claim | Status | Evidence / nuance |
|---|---|---|
| npm `openfilm`, MIT, about five weeks old | ✅ | First publish 2026-10-03; **16 releases** to 0.3.2 (2026-11-09); spec is "Protocol 0.1 (draft)". `TRADEMARK.md` covers the name and logo. |
| Needs Node 22.2+, ffmpeg, ~100 MB headless Chromium | ⚠️ | `engines.node >=22.2`; `ffmpeg` and `ffprobe` from `PATH`. Chromium headless shell 149 is a **93.5 MiB download, 192 MB on disk** in `~/Library/Caches/ms-playwright`, fetched by `playwright-core` from `cdn.playwright.dev` on the first `open`/`look`. The package itself: 37.6 MB tarball, 53 MB unpacked, 1,867 files, **no install scripts**, one dependency (`playwright-core` 1.61.1, 2.9 MB). |
| A film is a folder: `film.html` (tracks of clips) + pages exposing `window.film.frame(t)` | ✅ | `SPEC.md` §1–2. Three films made in the trial (16:9, 9:16 with footage and captions, 60 s with canvas); `look` checks "same t, same picture" on each. |
| The person's Studio edits are stored as `overrides` and `locked` tracks | ⚠️ | True, but **not only there.** Studio also writes the clip's own box (`style` left/top/width/height) when a clip is moved, `#t=` trims, `at`, `volume`, track flags (`locked`/`hidden`/`muted`), and **edits caption cues in the sidecar `.vtt`** directly (trial). "Preserve overrides" is not enough as a rule. |
| The agent must preserve the person's edits | ⚠️ | Studio itself defends them: `person-edits.mjs` keeps every version of `film.html` it has seen and **three-way merges an outside write** (by clip, field, box key, overrides entry, style key; the person wins conflicts). The agent is told through its next `openfilm` command. **Conditions found:** (1) the record is **in Studio's memory**: with Studio stopped, a stale write silently drops the person's edits (trial); (2) Studio merges only when it **settles** the project: its folder watcher runs only while one of its pages shows the project, otherwise only when a page loads the project, or on an edit or save (spike V3); (3) **caption edits are never protected**: `caption-tracks.mjs` writes `.vtt` with `writeAtomic` and never registers it with the tracker (trial: a stale `.vtt` write lost the person's cue edit silently). |
| `openfilm look` gives contact sheets and checks | ✅ | One PNG sheet (12 frames; 76–843 KB in trial and spike), sound and loudness per clip, a determinism check, `✎ <clip> changed in Studio: …` lines, and the merge note. ~4–10 s per look on Apple silicon. |
| Studio serves the film from a separate read-only origin | ✅ | Film origin `http://localhost:<studio+1>`, a different **site** from the editor's `127.0.0.1` on purpose (`pages.mjs`). Only `127.0.0.1`/`localhost`/`[::1]` Host headers are answered; dot files are never served. |
| Studio answers loopback requests only | ✅ | Both ports bind `127.0.0.1`. pi-webapp also binds `127.0.0.1` only (`bridge.ts:132`), so a remote browser reaches neither today. |
| Studio loads inside an iframe | ✅ (same-site) / ❓ (cross-site) | No `X-Frame-Options` or `frame-ancestors`. It is built for framing: besides its `SameSite=Strict` key cookie it sets a `Partitioned; SameSite=None` "framed" twin for "an agent's preview pane". Writes need `Origin == Studio's origin`, which a nested Studio page satisfies. **Spike V2:** inside the real pi-webapp App (same site, `127.0.0.1`) it boots in 1.7–2.9 s, and edits and preview work. A `localhost`-served parent (cross-site) was inconclusive and does not occur with today's pi-webapp. |
| Launch-key cookie | ✅ | `/open?key=…` sets the cookies and redirects; the key also stays in the page's address. `x-studio-key` header for CLIs. The key is per launch unless the home has a machine key (`~/.openfilm/key`, or the host's own home). |
| pi-webapp's session cookie and Studio's `localhost` film origin | ✅ resolved | **pi-webapp has no session cookie.** It authenticates with a bearer token from the URL fragment, held in JS memory (`bridge.ts:98`, `:715`). Nothing on `localhost:<port>` can read it. |
| A host can run its own Studio | ✅ (new) | `OPENFILM_HOME` (own home, key and `run.json`), `OPENFILM_STUDIO_PORT=0` (any free port; the CLI finds it through `run.json`), `OPENFILM_NO_BROWSER=1`, `OPENFILM_NO_UPDATE_CHECK=1`. Without its own home, the CLI **replaces an older Studio** it finds on 4747, so it would fight the person's own OpenFilm. |
| `open` output | ⚠️ (new) | Prints Studio's **keyed** address and tells the agent to "open this address in your built-in browser now". Must not reach the model (spike V6). |
| Browser features Studio uses | ✅ (new) | `getUserMedia` (voice recording), `clipboard.writeText`, `requestFullscreen` in the UI bundle. In a nested frame each needs `allow=` delegation from every ancestor frame. |
| Studio's own network use | ⚠️ (new) | Server-side: OpenFilm's library (music, sounds, transitions), skills catalog, GitHub fetches for `open <url>`, and media/AI providers with the person's own keys (ElevenLabs, OpenAI, Pexels, Pixabay, Volcengine, Xiaomi…). This is OpenFilm's egress, not mediated by the host's `network` capability. The spike's browser side made **0** non-loopback requests. |
| Render time | ✅ | 1080p30, 1 worker: 11 s in 49 s, 10 s vertical in 46 s, 60 s in 161 s; 4 workers: 60 s in 138 s (Apple silicon, `h264_videotoolbox`). Renders resume from chunks after a crash. |
| Chinese text and fonts | ✅ (macOS) / ❓ (Linux, Windows) | System PingFang (contact sheets, Studio preview, MP4) and a project-bundled Noto Sans SC subset both render. Hosts without a CJK system font are untested: the rule is "bundle the font in the project" (`@font-face` from `assets/`, `document.fonts.load` in `ready`). |
| Version pinning and CLI-only integration | ✅ | The host pins two tarballs by `sha512` and talks to OpenFilm only through its CLI, its documented file format, and Studio's HTTP endpoints that its own pages use (`/open`, `/api/health`, `GET /api/projects/:id`, `/api/quit`). |

### 0.2 Host (pi-webapp) facts

| Fact | Status | Where |
|---|---|---|
| The plugin backend is a forked Node child with an **allowlisted env without `PATH`**, JSON IPC, 30 s default invoke timeout (reviewed max 180 s). Not an OS sandbox. | ✅ | `runtime-process.ts:35`, `plugin-policies.ts › invokeTimeoutFor` |
| Packages are installed from an archive; there is no `node_modules` install step. Resources are checked against `resources.json` (128 MiB total, 4,096 files) | ✅ | `installer.ts`, `resources.ts` |
| Capabilities = manifest string + concrete declaration, dispatched by `CapabilityBroker` (`network.fetch`, `sessions.*`) | ✅ | `capabilities/broker.ts`, `declarations.ts` |
| The hosted frame CSP is `default-src 'none'` with no `frame-src`, so **every nested frame is blocked** | ✅ | `frame-csp.ts`; spike control test: `frame-src` violation, Studio never loads |
| The host's plugin iframe has no `sandbox` and **no `allow`** | ✅ | `client/hosted/runtime.tsx:131` |
| The host posts its one-shot `pi:hosted:connect` on the iframe's `load`: a frame that reloads itself loses its port | ✅ | pi-pencil spike finding; spike frame design |
| The host's tarball extractor refuses links, special files and PAX extended attributes; npm tarballs pass | ✅ | `archive.ts`; spike V1 (both pinned tarballs; a macOS `tar` fixture with xattrs was refused) |
| Tool descriptors must match the policy exactly, including `readonly: false` (absent ≠ false) | ✅ | `integration.ts › verifyTools`; spike |
| `pi-webapp` serves only `127.0.0.1` | ✅ | `bridge.ts:132`, `:708` |
| Pre-existing failures on the untouched base: 4 launcher tests (need a built `dist/`) | ✅ | Checked on a detached worktree of `5c45fe8` |

---

## 1. Architecture

```
┌──────────────────────────────── pi-webapp host (Node) ─────────────────────────────────────────┐
│ AgentSession ─ video_* tools ─► HostedAgentAdapter ─► HostedPluginManager ─ fork/IPC ──────┐   │
│   + the SDK's own read/write/edit/bash on film.html and pages (no plugin involved)         │   │
│ CapabilityBroker ── jobs.* / services.* ──► HostedJobRunner [H1]                            │   │
│                                              │ reviewed toolchain adapter "openfilm" [H2]   │   │
│                                              │ pinned tarballs (sha512) → <hosted>/toolchains│   │
│                                              │ spawn node openfilm/bin/openfilm.mjs …        │   │
│                                              │   env: PATH=ffmpeg dir, OPENFILM_HOME=<host>  │   │
│                                              └─ service "studio": ensure · health · settle · │   │
│                                                 keep-alive · quit on shutdown · reap [H6]    │   │
│ HTTP /hosted-plugins/<id>/…  CSP + frame-src <Studio origin> [H3]  iframe allow=… [H4]      │   │
└──────────────▲──────────────────────────────────────────────────────────────────────────┼───┘
               │ broker.call                                      invoke(tool|action)     │
┌──────────────┴───────────── pi-video backend (child process, ~110 lines) ◄───────────────┘
│ video_open → services.ensure(studio, folder)   video_look → jobs.start(look) + images
│ video_render → jobs.start(render)              video_job → jobs.status
│ frame actions: studio (keyed URL) · job · cancel
└──────────────▲────────────────────────────────────────────────────────────────────────────
               │ action "studio"
┌──────────────┴──────────────── browser ──────────────────────────────────────────────────────┐
│ host page ─MessagePort─ iframe "Video workspace" (127.0.0.1:<host>)                           │
│                           └─ iframe Studio editor (127.0.0.1:<studio>)   ← the person edits    │
│                                └─ iframe film (localhost:<studio+1>, read-only, agent code)   │
└───────────────────────────────────────────────────────────────────────────────────────────────┘
Engine-owned files in the workspace: <film>/film.html, pages, assets/, <film>/.film/ (Studio cache + history).
```

### 1.1 Key decisions

| # | Decision | Lives in | Rejected alternatives (why) |
|---|---|---|---|
| D1 | **OpenFilm owns the film and its editor. The agent edits `film.html` and pages with its ordinary file tools; the plugin only runs OpenFilm.** | plugin | (a) *Plugin-owned film model with proposals* (pencil-style): it would duplicate Studio's merge and race it on the same file. (b) *A custom timeline/renderer*: dropped before this plan. (c) *Plugin tools that edit `film.html`*: the agent already has precise file tools, and Studio merges any writer. |
| D2 | **A host job runner with reviewed toolchain adapters.** The plugin names a reviewed command and gives typed input; host code builds the argv, picks the folder inside the invocation's workspace, and runs the pinned toolchain with a minimal environment. | host | (a) *The plugin bundles OpenFilm*: 53 MB + Chromium + platform binaries against a 128 MiB resource budget, and packages have no `node_modules` install. (b) *The plugin spawns with absolute paths*: the child is not sandboxed, but this would bypass every review and turn every plugin into an exec capability. (c) *A generic `exec(argv)` capability*: not reviewable. (d) *`npm install` at runtime*: the desktop build may have no npm, and install scripts run. |
| D3 | **Toolchains come from integrity-pinned npm tarballs that the host fetches and extracts itself**, into `<hosted>/toolchains/<id>/<digest>/node_modules`. ffmpeg/ffprobe are found on the computer (`PATH` + Homebrew/`/usr/local`), not shipped. | host | Vendoring OpenFilm into pi-webapp (size, license and update coupling). Shipping ffmpeg (per-OS, codec licensing). `npx openfilm@latest` (unpinned). |
| D4 | **The host runs its own Studio** (`OPENFILM_HOME` under the host's data, its own key, any free port, never the person's browser), one per host, shared by every workspace. | host | (a) *Use the person's Studio on 4747*: the CLI replaces an older version it finds there, the key and lifetime aren't ours, and versions would fight. (b) *One Studio per session or per film*: memory, and Studio's merge record must be one per project. |
| D5 | **Studio's lifetime is the host's:** keep-alive (30 s health check), **settle the project before every OpenFilm command**, quit on host shutdown, and reap a Studio left in the host's home on start. | host | Starting Studio per command: its in-memory edit record (the protection) would be lost between commands. Leaving it running after the host exits: orphans (seen in the spike). |
| D6 | **A per-plugin `frame-src` for exact loopback origins of services the host runs for that plugin.** It needs the reviewed policy, the manifest (`browser.frames: ["studio"]` + capability `browser.frames`), and the host to know the service's origin. In production the host **assigns Studio's port up front and persists it**, so the CSP names it even before Studio starts. | host + protocol | (a) *`frame-src http://127.0.0.1:*`*: lets any plugin frame embed any local service. (b) *Only "Open Studio in a new tab"*: kept as a fallback button, but the person loses the side-by-side view. (c) *Proxy Studio through the host's origin*: Studio checks `Origin`/`Host` and uses two origins on purpose; a rewriting proxy is large and weakens its isolation. (d) *Dynamic port, frame reloads itself*: breaks the host's one-shot handshake (spike). |
| D7 | **Studio's key never reaches the model.** The host parses the address from raw output and redacts `key=…` from everything it returns. The keyed URL goes only to the frame, through a frame action. | host + plugin | Passing OpenFilm's output through raw (the first e2e leaked the key into the model's context). |
| D8 | **Tools are thin CLI wrappers that pass OpenFilm's output through** (minus the key and terminal-only lines). Contact sheets go back as image blocks (pi-pencil's H4). | plugin | Parsing OpenFilm's prose into structured fields: fragile across 16 releases in 5 weeks. The merge notes and `✎` lines are written for agents already. |
| D9 | **The agent's editing rules live in the tool descriptions** (read right before writing, targeted edits, keep `overrides` and boxes, nothing on `locked` tracks, line edits to `.vtt`, look after every change), plus OpenFilm's own `openfilm` manual through `video_look`'s output. | plugin | A plugin-side guard on file writes: the plugin cannot see the agent's file tools. A host hook that settles after the agent writes inside a shown folder is H7 (later). |
| D10 | **No plugin state.** The film is the folder; Studio's `.film/` holds its cache and history. The plugin keeps only "the film this session opened", in memory. | plugin | Copying films into the state broker (duplicates; drift). |
| D11 | **Render is a background job**, polled by `video_job` (≤ 25 s per call), cancellable from the panel. Jobs end with the host; re-running resumes from OpenFilm's chunks. | host + plugin | A long tool call: the invoke budget is ≤ 180 s, and a 60 s film takes 2–3 min. |
| D12 | **The engine adapter is a host toolchain definition** (`packages`, `env`, `commands: open/look/render`, `services: studio {address, health, settle, stop}`). HyperFrames is a second definition plus a plugin-side engine switch with the same four verbs. | host + plugin | An engine abstraction in the plugin: the plugin has nothing engine-specific beyond command names and the rules text. |
| D13 | **Fonts belong to the film.** The rules tell the agent to bundle a CJK font in the project's `assets/` (OFL, e.g. a Noto Sans SC subset) and load it in `ready`. | plugin (rules) | Relying on system fonts: renders differ by machine and fail without PingFang/Noto CJK. |

### 1.2 Data flows

- **The agent makes a film with no panel open.**
  1. `video_open {folder}`: the host installs OpenFilm if needed, makes the folder, starts or reuses its Studio, and runs `openfilm open <folder>`.
  2. The agent writes pages and `film.html` with its file tools.
  3. `video_look`: the host settles the project in Studio, runs `openfilm look`, and returns the sheet image plus OpenFilm's text.
- **The person edits.** The panel's frame asks for `studio` (keyed URL) and embeds Studio. Studio writes each edit into `film.html` (or a `.vtt`) at once and records it as the person's.
- **The agent writes while the person works.**
  - Panel open: Studio's folder watcher merges within ~1 s (person wins on conflicts, the agent's other changes land).
  - Panel closed: the next `video_look`/`video_render` settles first.
  - Either way, the next `video_look` tells the agent what the person changed.
- **Render.** `video_render` → `jobId` → `video_job` → `<film>/<name>.mp4` in the workspace. "Export" in Studio is the person's own path to the same render.

---

## 2. Change lists

### 2.1 Host (`pi-webapp`)

| ID | Change | Spike | Notes / tests |
|---|---|---|---|
| H1 | **Job runner capability `jobs`:** broker methods `jobs.start {command, args, folder?, waitMs?}`, `jobs.status {jobId, waitMs?}`, `jobs.cancel`, `services.ensure {service, folder?}`, `services.status`. Workspace-bound folders (no `..`, dot folders or symlink escape), minimal env, process-group kill, per-command time limit and concurrency, 64 KiB output tail, bounded image read-back (≤ 4, ≤ 2 MiB, shrunk with ffmpeg), key redaction, jobs visible to their own plugin and workspace only. | ✅ done | Production adds: progress events to the panel (H5-style signal or poll), a per-job log file, and quotas per workspace. Tests: `hosted-video-jobs.test.ts` (fake + real). |
| H2 | **Toolchain registry and the reviewed OpenFilm adapter** (`capabilities/toolchains.ts`): exact pins + `sha512`, `OPENFILM_HOME`/`_STUDIO_PORT`/`_NO_BROWSER`/`_NO_UPDATE_CHECK`, argv builders for `open`/`look`/`render`, output parsers, `studio` service (address, health, settle, stop). | ✅ done | A version bump is a reviewed host change (pin + adapter + golden test). |
| H3 | **Per-plugin `frame-src`** for exact `http://127.0.0.1:<port>` origins (policy `browser.frames` ∧ manifest ∧ known service origin). | ✅ done (dynamic port) | Production: **pre-assigned, persisted Studio port** (H6). Test: Excalidraw/pencil headers unchanged; control test (blocked without policy). |
| H4 | **Reviewed `allow=` delegation on the plugin iframe** (`microphone`, `clipboard-write`, `fullscreen`) from policy `browser.allow`. | – | Studio's voice recording, copy and fullscreen fail inside the panel without it. The microphone also needs the browser's own permission prompt. |
| H5 | **Policy + catalog for pi-video:** `VIDEO` policy (tools, `readonly`, actions `studio`/`job`/`cancel`, `browser`, `jobs`, `runtime`), `official-catalog.ts` entry, icon. | ✅ dev-only | `requiredCapabilities: ["panels","jobs","browser.frames","tool.images"]`. |
| H6 | **Service lifecycle:** assign and persist Studio's port on first use; quit Studio on shutdown (done); **reap** a Studio left in the host's `OPENFILM_HOME` on start (`run.json` → `/api/quit`, else the PID); restart through keep-alive (done). | partial | Spike: 4 orphans after killed test runs. |
| H7 *(later)* | **Settle after the agent's own writes:** when an SDK `write`/`edit` result touches a folder a service shows, call the service's `settle`, so notes arrive before the next `video_look`. | – | Optional: `video_look` already settles. |
| H8 | **Toolchain install UX:** install when the plugin is enabled, as a visible step with progress; resumable download with a longer limit; an optional registry mirror (reviewed); pre-fetch Chromium (`openfilm doctor`/first `open`); clear errors for missing ffmpeg (`brew install ffmpeg` / platform hints) and old Node. | – | Spike: the 37.6 MB tarball did not arrive in 120 s on this network. |
| H9 | Refresh the vendored `@chengzhiyi/pi-web-protocol` (P1–P3) and advertise `jobs`, `browser.frames` in `piWebappHostedRuntime.capabilities`. | – | Older hosts don't offer the plugin, through `requiredCapabilities`. |
| H10 *(desktop)* | Electron: run toolchains with `ELECTRON_RUN_AS_NODE=1` (coded, not run); check Node ≥ 22.2 inside Electron. | coded | Desktop smoke test before release. |

### 2.2 Protocol (`packages/protocol`), all additive (API 2, runtime protocol 1 unchanged)

| ID | Change |
|---|---|
| P1 | `HostedPluginManifest`: optional `browser.frames?: string[]` (service names). `isHostedPluginManifest` validates it and stays strict when absent. |
| P2 | Capability constants `jobs`, `browser.frames` (with pi-pencil's `browser.wasm`, `tool.images`). |
| P3 | `HostedBroker.call` union adds `jobs.start` / `jobs.status` / `jobs.cancel` / `services.ensure` / `services.status`, with typed inputs and a `HostedJobView` result type. |
| P4 | Guard tests in `protocol.test.mjs`; bump the minor version. |

### 2.3 Plugin (`packages/video`)

```
packages/video/
  package.json            # manifest §3.1; no runtime deps; OpenFilm is the host's
  scripts/build.mjs       # copy into dist/ + resources.json (no bundler)
  src/server/runtime.js   # tools + frame actions; rules text; passes OpenFilm's output through
  src/client/frame.*      # hosted-v2 handshake, embedded Studio, new-tab fallback, job list
  test/runtime.test.mjs   # fake broker: tool routing, key never in tool text, look budget, errors
  test/frame.browser.mjs  # handshake + lifecycle under the real per-plugin CSP
  SPIKE.md
```

---

## 3. Manifest, tools, data model

### 3.1 Manifest draft (`package.json`)

```jsonc
{
  "name": "@chengzhiyi/pi-video", "version": "0.1.0", "type": "module", "license": "MIT",
  "main": "./dist/runtime.js",
  "files": ["dist", "LICENSE", "README.md"],
  "piWebapp": {
    "apiVersion": 2, "hostRange": ">=0.2.0", "runtimeProtocol": 1,
    "backend": { "entry": "./dist/runtime.js" },
    "frontend": { "document": "./dist/frame.html", "controller": "./dist/frame.html" },
    "resourcesManifest": "./dist/resources.json",
    "dataSchemaVersion": 1, "supportedDataSchemas": [1],
    "capabilities": ["panels", "messages", "jobs", "browser.frames", "tool.images"],
    "browser": { "frames": ["studio"] },
    "runtime": { "invokeTimeoutMs": 60000 }
  }
}
```

The host policy holds the reviewed copy: `jobs: {toolchain: "openfilm", commands: ["open","look","render"], services: ["studio"]}`, `browser: {frames: ["studio"], allow: ["microphone","clipboard-write","fullscreen"]}`, `runtime`. A package can only narrow them. Which toolchain, version and arguments is never the package's to say.

### 3.2 Agent tools

| Tool | action | readonly | Input | Result |
|---|---|---|---|---|
| `video_open` | `open` | – | `folder` (workspace-relative; made if missing) | Text: "Opened … in Studio", OpenFilm's project line, the editing rules. Never the address. |
| `video_look` | `look` | ✓ | `folder?` (default: this session's film), `what?` (page/media file), `at?` (`4.5` or `3-6`), `count?` (1–48) | OpenFilm's full text (checks, sound, `✎` lines, merge notes) + contact sheet image(s). Settles first. Stays inside the 60 s budget, else returns a `jobId`. |
| `video_render` | `render` | – | `folder?`, `range?`, `fps?` (1–120), `workers?` (1–8), `uhd?` | `{jobId, state, progress}`. Settles first. |
| `video_job` | `job` | ✓ | `jobId`, `waitMs?` (≤ 25,000) | `{state: running\|done\|failed\|cancelled\|timed_out, progress, files, output}` |

Planned for P2, kept small:
- `video_skill {name}`: prints an OpenFilm skill (`edit`, `media`, `canvas`), i.e. the manual the agent follows. Maps to reviewed command `skill`.
- `video_get {what, …}`: OpenFilm's library and providers (music, sounds, transitions). Maps to `get`; network and keys are OpenFilm's (§4.4); off by default and gated by a policy flag.

Every other OpenFilm command stays unreachable: `update`, `doctor`, `canvas apply`, `skill add/remove`, `open <url>`.

**Frame actions** (human or frame only): `studio {folder?}` → `{open, url, origin, folder}`, `job {jobId}`, `cancel {jobId}`. `checkpointActions: []` (the frame holds no unsaved work: Studio writes every edit at once).

### 3.3 Data model

There is no plugin-owned persistent state.
- **Workspace:** `<film>/film.html`, pages, `assets/`, rendered `<film>/<name>.mp4`, and `<film>/.film/` (Studio's cache, look sheets, render chunks, history).
- **Host:** `<hosted>/toolchains/openfilm/<digest>/` (installed packages, read-only after install) and `<hosted>/toolchains/openfilm/home/` (Studio's home: key, `run.json`, settings, logs). Plus the persisted Studio port (H6).
- **Plugin memory:** `sessionId → folder` (the film `video_look`/`video_render` default to). Lost on restart; the agent names the folder again.

---

## 4. Safety

1. **Execution authority.**
   - The plugin cannot name an executable, an argument string or an absolute path.
   - Commands, options and output parsing are reviewed host code.
   - Folders are confined to the invocation's workspace: relative, no `..`, no dot folders; the nearest existing ancestor is resolved through symlinks.
   - The child runs with the person's permissions, like the agent's own `bash`. **It is not an OS sandbox.** OpenFilm executes the film's pages (agent-written JavaScript) in headless Chromium, which is a browser sandbox.
2. **Supply chain.**
   - Exact versions + `sha512`, fetched only from `registry.npmjs.org`, extracted by the host's own extractor (no links, no install scripts).
   - Chromium comes from `cdn.playwright.dev` through `playwright-core`. That is outside the host's integrity check: H8 records its hash on first install and warns on change.
   - A bump is a reviewed host change.
3. **Secrets.**
   - Studio's key is redacted from all job output (D7), so the model never sees it. The frame gets it in a keyed URL, inside the person's own browser on loopback.
   - The toolchain gets no `PI_*`, tokens, `NODE_OPTIONS` or npm config (tested).
   - pi-webapp has no cookie to steal. The film's own pages run on Studio's `localhost` film origin, a different site from both pi-webapp and Studio's editor.
4. **Network.**
   - The host's egress for this plugin is the two tarballs (and Chromium via OpenFilm).
   - Studio's own features (library, providers with the person's keys, GitHub fetch) are OpenFilm's egress, used from Studio by the person. The agent can reach them only through `video_get` if enabled (P2, policy flag).
   - `OPENFILM_NO_UPDATE_CHECK=1` is set.
5. **Prompt injection through films.**
   - `film.html`, pages and `.vtt` are workspace files the agent already reads with its own tools. Nothing new reaches it beyond OpenFilm's own output and contact sheets.
   - The person's edits stand over the agent's through Studio's merge.
   - Locks are honoured in the rules only: Studio does not enforce `locked` against a write from outside. An enforced lock is open item O2.
6. **Resource limits.**
   - Concurrency: `look` 2, `render` 1, `open` 1 per plugin.
   - Time limits: `look` 5 min, `render` 2 h, `open` 2 min.
   - 64 KiB output tail; ≤ 4 images of ≤ 2 MiB.
   - Jobs are cancelled on host shutdown.
7. **Trust boundary, stated honestly.** A reviewed official plugin in a same-origin, unsandboxed host iframe, now with a nested loopback frame and a host-run toolchain. H3 keeps the nesting to the exact origin of a service the host itself runs.

---

## 5. Feasibility spike (done, 2026-11-11)

Full report: [`packages/video/SPIKE.md`](../packages/video/SPIKE.md). Summary:

| # | Test | Result |
|---|---|---|
| T1 | Trial without a plugin: 3 films (Chinese, 16:9 and 9:16, footage, captions, 60 s), hand edits in Studio, agent continues | **PASS with conditions**: edits survive while Studio runs; lost with Studio stopped; caption edits never protected |
| V1 | Host job runner (fake + real toolchain): review, confinement, env, cancel/timeout/concurrency, integrity | **PASS**: install + first look 3.9–9.7 s; Studio start 0.6–0.7 s |
| V2 | Studio inside the real App under per-plugin `frame-src`; edit from inside; control without policy | **PASS**: boot 1.7–2.9 s; 0 errors; 0 remote requests; control blocked; 3/3 runs |
| V3 | Agent stale whole-file write vs the person's edit, through the real host | **PASS after fix** (settle before commands); note reaches the agent |
| V4 | Render as a background job | **PASS**: 2 s in 3.3–5.2 s; trial 60 s in 138–161 s |
| V5 | Chinese text | **PASS on macOS** |
| V6 | Studio's key kept from the model | **PASS after fix** (host redaction) |
| V7 | Lifecycle | **partial**: quit on shutdown works; reaping orphans is H6 |
| V8 | Cross-site embed | open (does not occur today) |

---

## 6. Roadmap (person-days, with ranges)

| Phase | Scope | Host | Protocol | Plugin |
|---|---|---|---|---|
| P0 Trial + spike | done | 2 | – | 1 |
| P1 Platform | H1–H3 hardened from the spike (progress, log files, quotas), H4 `allow`, H6 persisted port and reaping, H8 install UX (progress, resumable download, mirror, Chromium pre-fetch, ffmpeg/Node errors), H9, P1–P4, regression of Excalidraw/pencil headers | 5–7 | 1 | – |
| P2 MVP | Plugin: tools, frame (Studio, new-tab fallback, job list with progress and cancel), rules text, `video_skill`, empty and error states, zh/en; H5 policy + catalog; runtime tests with a fake broker; host e2e and browser spec from the spike made CI-ready (opt-in on a pi-extensions checkout, like pencil's) | 1–2 | – | 4–6 |
| P3 Protection hardening | Upstream issues/PRs: register caption-track writes with the person-edit tracker; an optional enforced `locked`. H7 settle-after-write. A notes path for two agents on one film. Real-model evals (10 prompts: launch video, vertical short, explainer, Chinese captions, edit-after-person) | 2–3 | – | 3–4 |
| P4 Fallback and platforms | HyperFrames toolchain definition behind the same verbs (spike first); Linux/Windows (ffmpeg discovery, CJK fonts, Chromium); desktop (Electron) smoke | 3–4 | – | 1–2 |
| P5 Release | Version-bump drill (golden films + contact-sheet diffs on a candidate pin), docs, publish through the existing release scripts | 1 | 0.25 | 1–2 |
| **Total** (after P0) | | **12–17** | **≈1.25** | **9–14** |

### 6.1 Test strategy

| Layer | What runs |
|---|---|
| Host unit | Job runner with a fake toolchain: review, confinement (symlinks, dot folders, `..`), env scrub, cancel/timeout/concurrency, output and image bounds, integrity, key redaction. CSP builder: only exact loopback origins; Excalidraw/pencil headers byte-identical. |
| Host with real OpenFilm (opt-in, tarballs cached) | Install, `look` (image), Studio ensure/reuse/settle/quit/reap, `render` job, keep-alive after killing Studio. |
| Host e2e | Real bridge + worker + SDK session: open → write → look → person edit through Studio's API → stale write → look (note) → render. |
| Browser (Playwright, real App) | Studio embedded under `frame-src`; edit from inside Studio; live merge with the panel open; control without policy; `allow` features (H4). |
| Plugin | Runtime with a fake broker; frame handshake/lifecycle under the real CSP. |
| Golden films (per OpenFilm bump) | 3 trial films: `look` sheets compared within a tolerance; merge scenarios (override, box, trim, lock, caption) replayed against the candidate. |
| Agent evals (manual, per release) | 10 prompts, scored for: the person's edits kept, `look` used after changes, fonts bundled for CJK, render success. |

---

## 7. Main risks

| Risk | Likelihood / impact | Mitigation |
|---|---|---|
| Upstream churn (16 releases in 5 weeks; draft 0.1 spec; Studio internals the host relies on: `/api/projects/:id` settle, `/api/quit`, `run.json`, `→` output lines) | High / High | Exact pins, one adapter module, golden films + merge replays before every bump. The settle call uses the endpoint Studio's own page uses. **Switch triggers to HyperFrames:** the merge protection is removed or changes contract; or two consecutive bumps break the golden suite. |
| The person's edits lost when Studio is not running or never settles | Med / High | D5 (Studio lives with the host; settle before commands; keep-alive; reap). Residual: the agent writing while the host is down (impossible: the agent runs in the host). |
| Caption edits not protected (upstream) | High (when captions are used) / Med | Rules text (line edits only). Upstream PR in P3. Until then, the panel warns when a `.vtt` changed outside Studio after a person edit (P3). |
| First-run size and network (37.6 MB + 94 MB Chromium; slow or blocked registries and CDN) | High in some regions / Med | H8: explicit install with progress, resumable, mirror option, pre-fetch on enable, offline tarball import. |
| Render time (2.3–4.5× real time) | Certain / Low–Med | Background jobs, progress, cancel, `workers`; short ranges for checks (`look 3-6`). |
| Platform gaps (Linux/Windows ffmpeg discovery, CJK fonts, desktop Electron) | Med / Med | P4; rules require bundled fonts; clear `toolchain_missing` errors. |
| Studio's own network and provider keys | Med / Med | Off the agent's path by default (`video_get` gated); documented in the plugin card; `NO_UPDATE_CHECK`. |
| Same-origin unsandboxed frame now nests a loopback service | Low (reviewed official plugin) / Med | Exact-origin `frame-src`; the service is host-run; Studio's film code runs on a separate site. Pi-pencil's H10 (separate origin for hosted frames) still recommended. |
| License and trademark | Low / Med | OpenFilm MIT; "OpenFilm" name/logo trademarked: the plugin is "Video", and credits OpenFilm in its card and README without using the logo. Chromium via Playwright (Apache-2.0/BSD), ffmpeg on the person's computer. |
| Two agents on one film (two sessions) | Low / Med | Studio's notes are per agent: give each session's commands an agent identity (`OPENFILM_RUN`-style env or a CLI flag) in P3, once checked upstream. |

### Open items

- O1: Cross-site embed (only if pi-webapp is ever served under another host name).
- O2: An enforced `locked` against outside writes (upstream).
- O3: HyperFrames feasibility (not read in this stage).
- O4: Real-model run (the spike scripts the model).
- O5: Chromium hash pinning (H8).
- O6: Whether to expose `get` (library/providers) to the agent at all.
- O7: Remote browsers (would need a proxy for both pi-webapp and Studio; out of scope while both bind loopback).

---

## 8. Implementation status (2026-11-11)

P1 and P2 are implemented. Nothing is committed and nothing is published.

| Repo | Branch | Base |
|---|---|---|
| `pi-extensions` | `feat/video` | `main`, `13961da` |
| `pi-webapp` (worktree `../pi-webapp-video`) | `feat/video-plugin` | `local/floating-live`, `5c45fe8` |

**Done**
- **H1 + H2 job runner and OpenFilm toolchain** (`capabilities/jobs.ts`, `toolchains.ts`):
  - broker methods `jobs.start/status/cancel/list`, `toolchain.status/prepare`, `services.ensure/status`;
  - background install with progress, retry after a failure, and a resumable download (Range, 60 s stall limit);
  - `PI_WEBAPP_TOOLCHAIN_REGISTRY` (mirror), `PI_WEBAPP_TOOLCHAIN_TARBALLS` (offline) and `PI_WEBAPP_BROWSER_DOWNLOAD_HOST`;
  - a Chromium prepare step;
  - tool calls never block on a download (`toolchain_not_ready`);
  - settle-before-command for any folder Studio has shown, looked up through Studio's project list;
  - key redaction;
  - a reviewed `manual` command (`openfilm` / `openfilm skill <edit|media|canvas>`).
- **H3 + H6 kept Studio port:** the port is picked when the host first builds a frame CSP (`frameOrigins`), persisted in `<hosted>/toolchains/openfilm/services.json`, and used for every command. If it is taken when Studio starts, a new free pair is kept.
- **H4 `allow` delegation:** policy `browser.allow` (from a host allowlist: microphone, clipboard-read/write, fullscreen) → card `frameAllow` → the plugin iframe's `allow`. Verified inside the nested Studio with `featurePolicy.allowsFeature`.
- **H5 policy + catalog:**
  - `VIDEO` policy: 5 tools; actions `studio/setup/jobs/job/cancel`; `browser.frames` + `allow`; `jobs` (`open/look/render/manual`).
  - Official catalog card "Video" (`recommendedVersion` 0.1.0) with a new `video` icon.
- **P1–P4 protocol 0.2.0:** manifest `browser`/`runtime` validated, `HOSTED_CAPABILITIES`, broker overloads, `HostedJobView`/`HostedToolchainStatus`/`HostedServiceView`, `isHostedToolResult`, plus tests.
- **Plugin 0.1.0:**
  - tools `video_open/look/render/job/manual`;
  - a panel with an install step (ffmpeg check, Install, progress, Retry), an empty state that waits for the agent, the embedded Studio, a "new tab" fallback, and a render-job bar with Cancel, in zh/en;
  - README; runtime tests against a fake broker.

**Panel home (2026-11-13, after review of the empty panel).** The panel no longer shows a bare "No film yet":
- **Home:** the workspace's films as cards (OpenFilm's poster, duration, frame size, last change, a "This chat" badge, "Empty" for a film with no clips) and **New film** (named by the person, made under `videos/`, opened in Studio).
- **Ask the agent:** three starter requests the person clicks to send.
- **No films yet:** a short explanation of how the agent and the person share a film.
- **Behaviour:** the panel opens this chat's film directly when there is one, switches when the agent opens another (3 s refresh), and "← All films" goes back.
- **Host side:** a new bounded broker method `projects.list`, described per toolchain (`projects.marker`, `describe`). It is scoped to the invocation's workspace, at most four levels deep, never into dot folders, `node_modules` or build output, never through symlinks, with at most 60 results.
- **Policy:** new frame actions `films` and `create`.
- Screenshots: `packages/video/video-home-empty.png`, `video-home-films.png`.

**Deviations from §1–§2, and why**
- **D5:** *reap* became *adopt*. A Studio left running by an earlier host run still holds the person's edit record, so a restarted host takes it over (`services.status` → running, same origin) instead of killing it. It is still stopped on a clean shutdown.
- **D6:** the port is chosen at first CSP time, not first use. The frame's first document must name it, and the frame cannot reload itself.
- **H9:** the host still pins `@chengzhiyi/pi-web-protocol@0.1.1` from npm. Protocol 0.2.0 is not published, so the host keeps its own copies of the new types until it is.

**Tests (all on Apple silicon, OpenFilm tarballs local)**
- `test/hosted-video-jobs.test.ts`, 3/3:
  - fake toolchain for the security edges and install states;
  - download: mirror, resume after a stall, offline folder;
  - real OpenFilm: install 1.0–1.7 s with Chromium cached; first look 3.5–3.7 s; Studio 0.6 s; adoption; render; shutdown.
- `test/hosted-video-e2e.test.ts`, 1/1: real host, first-time install inside the first turn (7.0 s), stale write merged, note delivered, render.
- `test/browser/hosted-video-mount.spec.ts`, 2/2: install from the panel, kept port in a CSP served before Studio ran, `allow` reaching Studio, edit inside Studio, live merge; control blocked. Screenshot: `packages/video/studio-in-panel.png`.
- `packages/video`: 6/6. `packages/protocol`: 8/8.

**Before release (P5)**
- Publish `@chengzhiyi/pi-video@0.1.0` and `@chengzhiyi/pi-web-protocol@0.2.0`.
- **The catalog card must not ship in a host release before the plugin is on npm:** installing would fail with `no_compatible_version`.

**Still open:** P3 (upstream caption-track fix, enforced `locked`, H7, two-agent notes, real-model evals), P4 (HyperFrames, Linux/Windows, Electron), and O1–O7.
