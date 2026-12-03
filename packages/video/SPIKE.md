# pi-video feasibility spike: results

Date: 2026-11-11 (trial: 2026-11-10).

| Repo | Branch | Base |
|---|---|---|
| `pi-extensions` | `spike/video` | `main`, `13961da` |
| `pi-webapp` (worktree `../pi-webapp-spike-video`) | `spike/video` | `local/floating-live`, `5c45fe8` |

- Engine: `openfilm@0.3.2` with `playwright-core@1.61.1`, exact pins, `sha512` integrity checked by the host. Not modified.
- Machine: Apple silicon, macOS 26, Node 24.21, ffmpeg 7.1.1 (Homebrew), Playwright 1.64.1 Chromium for the host's browser tests.
- Plan: [`docs/pi-video-plan.md`](../../docs/pi-video-plan.md) §5.

**Verdict: GO, with conditions.** Everything the plan depends on works through the real host: the job runner (V1), the embedded Studio (V2), the agent loop with the person's edits kept (V3), render as a background job (V4) and Chinese text (V5). Two findings change the design: Studio protects the person's edits only when it *settles* the project (V3), and the host must keep Studio's key away from the model (V6).

## Results

| # | Criterion | Result |
|---|---|---|
| **V1** Host job runner | The host fetches the two pinned tarballs, checks `sha512`, and extracts them with its own extractor: no npm, no install scripts. It finds ffmpeg/ffprobe, then runs reviewed commands (`open`, `look`, `render`) with argv built from typed input, in a folder inside the invocation's workspace, with a minimal environment. **Fake toolchain:** unreviewed commands and unknown plugins are refused. `..`, absolute paths, dot folders and a symlink out of the workspace are refused. `PI_*`, `NODE_OPTIONS` and `npm_config_*` do not reach the child. Cancel, timeout and per-command concurrency work. Output keeps the last 64 KiB. Images are read back only from inside the workspace. A tampered tarball is refused before anything is written. **Real OpenFilm:** install + first `look` takes **3.9–9.7 s** (tarballs local; Chromium already cached); Studio starts in **0.57–0.71 s**, and a second `ensure` reuses it in ~0.5 s. | **PASS** |
| **V2** Studio inside the plugin panel | The built pi-webapp App mounts the plugin's workspace frame. That frame embeds the host's own Studio (`127.0.0.1:<own port>`) under a per-plugin `frame-src`. The editor boots in **1.7–2.9 s**. The person's edit, made from inside the nested Studio page with Studio's own cookie (no key header), reaches `film.html`, and Studio's preview (a third frame level, its `localhost` film origin) shows it. **0** page errors, **0** browser requests to non-loopback hosts. **Control:** the same plugin without the reviewed `browser.frames` gets a `frame-src` CSP violation, and Studio never loads. 3/3 consecutive runs pass (one more flake fixed in the test: it read the frame's globals before its script ran). Screenshot: `spike-studio-embedded.png`. | **PASS** |
| **V3** Agent keeps the person's edits | Through the real host (bridge, manager, forked worker, SDK session with the SDK's own `write` tool): `video_open` → `write` title.html + film.html → `video_look` (contact sheet as an image block) → the person sets a text override in Studio → the agent writes `film.html` **whole from its stale copy**, adding a clip → `video_look`. On disk: the agent's new clip **and** the person's override. The look result carries Studio's note: "The person changed these in Studio while you worked…" and "✎ title changed in Studio". With the panel open, the same stale write is merged live (browser test). **Finding:** Studio merges only when it *settles* a project: while one of its pages watches the folder, when a page loads the project, or when it edits or saves. With the panel closed, the first e2e run lost the edit to the stale write: `look` drew the stale film and printed no note. Fix (in the spike): the host settles the project (a keyed `GET /api/projects/:id`, as a page does) before every command that reads it. | **PASS** (after fix) |
| **V4** Render as a background job | `video_render` returns a `jobId` at once. `video_job` (waits ≤ 25 s per call) reports progress, then the file: `videos/hello/hello.mp4`. 2 s at 1280×720 renders in **3.3–5.2 s**. Trial numbers at 1080p30: 11 s in 49 s, 60 s in 161 s (1 worker) / 138 s (4 workers). | **PASS** |
| **V5** Chinese text | 「你好，视频 / 你好，世界」 in contact sheets, Studio's preview and the MP4. Trial: system PingFang and a project-bundled Noto Sans SC both render, with no missing glyphs. | **PASS** (macOS only) |
| **V6** Studio's key | `openfilm open` prints Studio's keyed address and tells the agent to open it in a browser. The first e2e caught it reaching the model. The host now redacts `key=…` from all job output and parses the address from the raw output itself. The plugin drops OpenFilm's terminal-only address lines. Only the frame gets the keyed URL, through a frame action. | **PASS** (after fix) |
| **V7** Host lifecycle | Studio stops when the host shuts down (`/api/quit` with the key from the host's `run.json`). **Finding:** killed test runs left 4 Studios running (their homes deleted). A host that dies without a clean shutdown leaves its Studio behind: the host must reap it on the next start. | partial |
| V8 Cross-site embed | pi-webapp served as `localhost` (a different site from Studio's `127.0.0.1`) → Studio's partitioned cookie path. Inconclusive in the trial (hidden browser pane); pi-webapp binds and serves `127.0.0.1` only, so this case does not arise today. | open |

## Human–agent loop, as the spike ran it

1. The agent calls `video_open {folder:"videos/hello"}`. The host installs OpenFilm if needed, starts its own Studio (OpenFilm home under the host's data, any free port, never the person's browser) and opens the folder. The model sees "Opened videos/hello in Studio…" plus the editing rules, never the address.
2. The agent writes `title.html` and `film.html` with its ordinary file tools, then calls `video_look` and sees the contact sheet.
3. The person opens the Video panel: Studio, embedded. They edit the title text. Studio writes `overrides` into `film.html` at once.
4. The agent rewrites `film.html` from its old copy. With the panel open, Studio's watcher merges within ~1 s. With it closed, the next `video_look` or `video_render` settles first. Either way, the person's override stays, the agent's clip lands, and `video_look` tells the agent.
5. `video_render` → `video_job` → `videos/hello/hello.mp4`.

## What changed

### Host (`pi-webapp-spike-video`, uncommitted; +63/−9 in 7 files, 2 new modules)
- **`capabilities/jobs.ts`** (new, 315 lines): `HostedJobRunner`. Broker methods `jobs.start` / `jobs.status` / `jobs.cancel` / `services.ensure` / `services.status`. Installs toolchains from integrity-checked tarballs. Workspace-bound folders, minimal environment, process-group kill, timeouts, concurrency, 64 KiB output tail, bounded image read-back (≤ 4, ≤ 2 MiB, re-encoded smaller with ffmpeg when needed), key redaction, settle-before-command, keep-alive (30 s health check), `dispose()` on host shutdown.
- **`capabilities/toolchains.ts`** (new): the reviewed OpenFilm adapter: pins, `env` (`OPENFILM_HOME`, `OPENFILM_STUDIO_PORT=0`, `OPENFILM_NO_BROWSER`, `OPENFILM_NO_UPDATE_CHECK`), argv builders for `open`/`look`/`render`, output parsers (`→ <path>`), and the `studio` service (address, health, settle, stop).
- `broker.ts` / `declarations.ts`: capability `jobs` (manifest) routes `jobs.*`/`services.*` to the runner. Which toolchain and commands is the host's policy, never the manifest.
- `frame-csp.ts`: `hostedFrameCsp({ frames })` adds `frame-src` with **exact** `http://127.0.0.1:<port>` origins only. `manifestRequestsFrames()`.
- `integration.ts`: frame CSP gets `frame-src` when the reviewed policy names the service, the manifest asks for it (`browser.frames` + capability `browser.frames`), and the host runs it now. The runner is disposed on shutdown.
- `plugin-policies.ts`: reviewed `VIDEO` policy (4 tools, actions `studio`/`job`/`cancel`, `browser.frames: ["studio"]`, `jobs: {toolchain: "openfilm", …}`, invoke timeout 60 s). `dev-plugins.ts`: dev-only `KNOWN` entry, no production catalog card. `capabilities/bootstrap.ts`: production wiring of the runner (`<hosted>/toolchains`).
- Tests: `test/hosted-video-jobs.test.ts` (fake + real toolchain), `test/hosted-video-e2e.test.ts` (real host), `test/browser/hosted-video-mount.spec.ts` (real App + control). Three existing assertions that list plugin ids / declaration fields were updated for `pi-video` / `jobs`.
- Suites (`test/hosted-*.test.ts` + the jobs test): 204 tests; 191 passed, 4 skipped and 9 failed on the first run. The 3 assertion updates now pass. The 4 launcher tests fail identically on the untouched base (they need a built `dist/`). 1 dev-root test needs `pi-extensions/packages/github/package.json`, which this checkout lacks. 1 was the real-OpenFilm test fetching 37.6 MB from the registry: it hit the runner's 120 s download timeout, which is itself a finding (plan H8).

### Plugin (`packages/video`, private `0.0.1`, 4 resources, 15 KB)
- `src/server/runtime.js`: tools `video_open`, `video_look`, `video_render`, `video_job`. Frame actions `studio`, `job`, `cancel`. No dependencies and no state beyond the film each session opened (in memory).
- `src/client/frame.{html,js,css}`: hosted-v2 handshake (pi-pencil's, without Vue), embedded Studio, "Open Studio in a new tab", Refresh.
- `scripts/build.mjs`: copies into `dist/` and writes `resources.json`.

## Findings that change the plan

1. **Protection is a Studio *settle*, not a file property.** Keep Studio running for the host's lifetime, settle before every OpenFilm command, and keep the panel's Studio page watching while it is open. A host hook that settles after the agent's own `write`/`edit` of a shown folder would deliver notes sooner (plan H7).
2. **The person's edits live in more places than `overrides`:** the clip's own box (`style` left/top/width/height), `#t=` trims, `at`, track flags, and sidecar `.vtt` files. Caption edits are not protected by Studio at all. The tool descriptions say so; an upstream fix is needed.
3. **The frame cannot reload itself** (the host's connect is one-shot on `load`). A document served before Studio ran has no `frame-src`. The host should assign Studio's port up front so the CSP can always name it.
4. **Studio's key must be redacted** from everything returned to a plugin.
5. **First-run install is large and slow on some networks** (37.6 MB tarball over 120 s here; then ~94 MB of Chromium from `cdn.playwright.dev` on the first `look`). Make it an explicit, visible, resumable step when the plugin is enabled, not a side effect of a tool call.
6. **Studio needs `allow=` delegation** (microphone, clipboard-write, fullscreen) that the host's plugin iframe does not give today.
7. **The host's reviewer compares `readonly` strictly.** Non-readonly tools must say `readonly: false`.
8. **Leftover Studios** after a crash: reap the host's own Studio on start.

## Open
- V8 cross-site embed (only if pi-webapp is ever served under another host name).
- Linux and Windows: ffmpeg discovery, CJK fonts without PingFang, Chromium download, `ELECTRON_RUN_AS_NODE` in the desktop build (coded, not run).
- Two agents (two sessions) on one film: Studio's notes are per agent, and the host's commands are all "unknown agent".
- HyperFrames as the fallback toolchain: not read or run in this stage.
- A real model run (the e2e scripts the model).

## Reproduce

```sh
# pi-extensions/packages/video
node scripts/build.mjs && pnpm pack --pack-destination ../../artifacts
# pi-webapp-spike-video (node_modules linked from the main checkout; web/dist copied from it)
export PI_OPENFILM_TARBALLS=<folder with openfilm-0.3.2.tgz and playwright-core-1.61.1.tgz>   # else the registry
node --import ./test/setup-env.mjs --experimental-strip-types --test test/hosted-video-jobs.test.ts
PI_VIDEO_TGZ=…/artifacts/chengzhiyi-pi-video-0.0.1.tgz node --import ./test/setup-env.mjs --experimental-strip-types --test test/hosted-video-e2e.test.ts
npx playwright test test/browser/hosted-video-mount.spec.ts   # PI_VIDEO_ROOT defaults to ../pi-extensions/packages/video
```
