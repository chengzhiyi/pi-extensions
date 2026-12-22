# `@chengzhiyi/pi-docs` Product & UX Redesign Design Document

**Date:** 2026-12-22  
**Package:** `@chengzhiyi/pi-docs` (`packages/docs` in `pi-extensions`)  
**Target:** Public npm release polish & native `pi-webapp` product experience

---

## 1. Intent & Why

`@chengzhiyi/pi-docs` currently has a working technical foundation (BlockNote 0.58 + ProseMirror collaboration overlay + Hosted v2 runtime + 6 Agent tools), but from a product and user-psychology perspective it behaves like a standalone Feishu/Notion web app crammed into an iframe—ignoring the fact that it lives **inside `pi-webapp`**.

Real-world inspection inside `pi-webapp` revealed four critical product failures:

1. **Flow-Breaking P0 Bug (`/` Slash Menu Killed on Typing):** Every keystroke schedules a 650ms `sync` call. When `sync` returns, `applyServerPayload` checks `pendingMarkdownRef.current === null && prev?.markdown !== next.markdown`, which is **always true** for our own edit—triggering `editor.replaceBlocks()` and wiping/rebuilding the entire editor every 0.65s. Typing `/` causes the editor to refresh and the slash-command popup to vanish immediately, breaking cursor position and IME composition.
2. **Four-Column Claustrophobia (Attention Fragmentation):** `pi-webapp` already has a left workspace/session sidebar and a top multi-tab bar. `pi-docs` opens a 228px left rail (Outline + Documents + 75 Workspace Files) **and** a 316px right review panel (empty!) by default, squeezing actual writing into a narrow ~35% strip.
3. **Host Duplication & Missed Native Symbiosis:**
   - Top host tabs already show `Docs` and the document title, yet `pi-docs` repeats them in a heavy 46px internal header.
   - `pi-docs` ignores `mount.palette` (clashing with `pi-webapp`'s native theme tokens), ignores `reportContext` (so `pi-webapp`'s signature floating `π` composer orb has no idea which document or passage the user is viewing/selecting), leaves the floating `π` orb overlapping the bottom of the `/` slash menu, and renders its own layout-shifting `.pi-banner` on top of host toasts.
4. **Engineering Mental Model Exposed to Writers (Anti-Foolproof):**
   - Split save concepts: flashing amber `同步中…` / `已同步` (plugin state) alongside a bright blue `保存` / `未保存` button (workspace `.md` file).
   - Developer jargon in primary UI: `r6`, `r34`, *"当 AI 通过 doc_patch 修改文档时…"*.
   - Unclosable zombie `"无标题文档"` records piling up in the document list with no delete action.
   - Opening a `.md` file duplicates the `# H1` heading below the borderless title input, and editing the title input does not update the `.md` file.

This redesign rebuilds `pi-docs` around three top-tier product principles:
- **Attention is precious:** Give ~90% of the viewport to the document canvas; progressively disclose chrome only when relevant.
- **Foolproof mental model:** One calm save model, plain human language, zero orphan drafts, zero flow interruptions.
- **Deep symbiosis with `pi-webapp`:** Native visual harmony (`palette`), seamless `π` orb context (`reportContext`), clean separation between `Docs` Home tab and focused `editor` tabs, and zero host code intrusion.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. **Rock-solid typing & `/` menu flow:** Completely eliminate self-echo editor reloads, IME interruptions, and slash-menu dismissal during editing.
2. **True `pi-webapp` Tab Separation:**
   - `workspace` panel (`Docs` tab) = calm Document Home (recent docs, template creation, live-filtered workspace `.md` browser).
   - `editor` panel (document tab) = distraction-free, wide centered paper with both sidebars closed by default.
3. **Unified Foolproof Save & Cleanup:**
   - Bound `.md` / `.pidoc` files auto-save silently to disk with SHA-256 conflict detection and human-friendly recovery actions.
   - Unbound drafts auto-save silently in plugin state with a quiet one-click "Save to workspace" action when the user wants a `.md` file.
   - Support deleting/removing docs from the Docs list (never deleting workspace `.md` files on disk) and avoid cluttering the list with untouched blank docs.
4. **Native `pi-webapp` Integration:**
   - Apply `mount.palette` seamlessly in both light and dark modes.
   - Continuously report active document & text selection via `reportContext` so `⌘J` / floating `π` orb works with zero copy-pasting.
   - Keep safe bottom clearance so the floating `π` orb never overlaps the `/` menu or last paragraph.
   - Route routine toasts exclusively to host `notify` when `hostUi.notifications` is enabled (no layout-jumping inline banner).
5. **Effortless AI Co-Editing Loop:**
   - Selection toolbar with `Ask AI` quick-action chips + custom instruction (properly localized in `zh`/`en`).
   - Right Review Drawer stays hidden when there are 0 pending suggestions and 0 open comments; slides open automatically when suggestions/comments appear, and auto-closes once the last item is resolved.
   - Link suggestions to their `commentId` (auto-resolving linked comments on accept), support per-comment "Send to AI", render multi-line/block suggestions legibly (not truncated into a 180-char inline span), and gracefully handle stale anchors.
6. **Markdown Fidelity & Essential Writing Polish:**
   - Unify borderless title input with leading `# H1` (zero duplicate titles, edits write back to `.md`).
   - Preserve leading YAML frontmatter (`--- ... ---`) losslessly across visual edits.
   - Preserve and style Callout blocks (`> [!NOTE|TIP|WARNING|IMPORTANT]`) losslessly in the visual editor.
   - Add visual Version History drawer with diff preview, floating minimal hover Outline indicator, in-doc Find (`⌘F`), `⌘S` save, `⌘\` drawer toggle, and clean Export/Copy menu (Feishu/Notion rich HTML, `.md`, `.html`).
7. **Release Hygiene:** Trim unused BlockNote locale chunks (bundle `zh`/`en` only) and align `README.md` / `package.json` copy with actual product capabilities.

### Non-Goals
- No cloud accounts, remote storage, or multi-user real-time CRDT collaboration.
- No modifications to `pi-webapp` host source code (strict zero-intrusion Hosted v2 plugin boundary).
- No breaking changes to existing Agent tools (`doc_guide`, `doc_read`, `doc_create`, `doc_patch`, `doc_comment_reply`, `doc_save`) or `production_links` cross-plugin workflow.
- No breaking migration of stored `DocRecord` (`dataSchemaVersion` stays `1`).

### Anti-Goals (Failure Conditions Even If Code Works)
- Any cursor jump, IME breakage, or `/` slash-menu collapse caused by background sync or polling.
- Empty Outline / Suggestions / Comments panels taking permanent screen columns on a blank document.
- Flashing "Syncing…" pills or developer jargon (`r6`, `r34`, `doc_patch`, `CAS`) anywhere in primary UI.
- Floating `π` orb covering the `/` slash menu or bottom typing line.
- Duplicate `# H1` titles when opening a standard `.md` file, or silently corrupting YAML frontmatter / Callouts.

---

## 3. Constraints

- **Strict Offline CSP (`HOSTED_FRAME_CSP`):** Zero external network requests, zero `unsafe-eval`, zero runtime `<style>` tags. Keep `vite.config.mjs`'s fail-closed CSP adapter for BlockNote's Placeholder extension intact.
- **Hosted v2 Protocol Only:** Only use standard RPCs in `@chengzhiyi/pi-web-protocol` (`action`, `notify`, `sendMessage`, `fillComposer`, `openPanel`, `reportContext`, `toggleComposer`, `pointerActivity`, `downloadFile`, `changed`). Note that `mount.safeAreaInsets` and `mount.palette` are optional on older hosts—always provide graceful defaults.
- **Workspace Safety:** Writing to disk must always use `workspace.commit` with `expectedHash` when bound to a file (never silently overwrite external disk edits). Deleting a document record from plugin state must NEVER delete the user's `.md` file on disk.
- **Bilingual & Theme Parity:** Every user-facing string, tooltip, and AI prompt supports `zh` and `en`; all surfaces honor `light`/`dark` + `mount.palette`.
- **Verification Gates:** `pnpm check`, `pnpm test`, `pnpm build`, `pnpm --filter @chengzhiyi/pi-docs test:csp`, and `pnpm pack:check` must all pass. Only touch `packages/docs` (do not disturb uncommitted work in sibling packages).

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs |
| :--- | :--- | :--- |
| **Approach A (Selected): Pure Paper Canvas + Progressive Disclosure** | Separate `Docs` Home tab (`workspace`) from distraction-free single-column `editor` tab; default-closed drawers; unified silent auto-save; native `palette` + `reportContext` symbiosis; on-demand AI Review Drawer; root-cause fix for `/` sync bug + Markdown roundtrip fidelity. | Most focused, calm, native-feeling experience inside `pi-webapp`; users who want to jump rapidly across many `.md` files open the lightweight left drawer (`⌘\` / top-left icon) or switch to the `Docs` Home tab. |
| **Approach B: Classic Two-Pane Workbench** | Keep a streamlined permanent left file/doc tree inside the editor tab, hide right panel until needed, add auto-save and `reportContext`. | Faster multi-file hopping inside one tab, but creates a "double left sidebar" feel next to `pi-webapp`'s own workspace sidebar. |
| **Approach C: Incremental Cleanup of Existing 3-Pane Shell** | Keep current 3-pane layout, fix `/` bug, collapse right panel by default, tidy topbar buttons and jargon. | Lowest change volume, but still feels like a miniature standalone app embedded in an iframe rather than a native `pi-webapp` canvas. |

**Why Approach A was chosen:** `pi-webapp` already owns workspace navigation, multi-tab management, and the floating `π` AI orb. `pi-docs` should lean into the host instead of duplicating it—giving writers maximum focus and zero cognitive friction.

---

## 5. Product & Interaction Specification (Approach A)

### 5.1 Root-Cause Fix: Zero-Disruption Sync & Editor Stability
1. **Track Local Echoes:** Maintain `lastLocalMarkdownRef` and `lastLocalTitleRef` representing the exact canonical Markdown/title currently held by the editor.
   - When `sync` returns, update metadata (`rev`, `savedRev`, `diskHash`, `history`, `updatedAt`) WITHOUT calling `editorRef.current.loadMarkdown()` if the returned `next.markdown` matches what we just synced (or while `pendingMarkdownRef.current !== null`).
   - Only reload the visual editor (`loadMarkdown`) on true external mutations: initial mount, switching `docId`, accepting a suggestion, reverting history, reloading from disk, or a poll update whose `markdown` differs from `lastLocalMarkdownRef.current` while no local edit is pending.
2. **Protect Active Typing, IME, and `/` Slash Menu:**
   - Track `isComposingRef` via `compositionstart` / `compositionend` on the editor DOM; never fire debounced sync during active IME composition.
   - Pause debounced sync while BlockNote's slash menu (`[class*="bn-suggestion-menu"]` or editor suggestion menu open state) is visible; resume cleanly once closed or on explicit `flush`.
   - Use a calm debounce (~900ms for plugin state sync; ~1800ms for bound disk auto-save). Explicit `flush` (`⌘S`, tab switch, `freeze`, AI dispatch, suggestion accept) flushes immediately.
3. **Slash Character Preservation:** When the user types a bare `/` to open the slash menu, ensure BlockNote's temporary `/` is never rewritten back into the editor as escaped `\/`.

### 5.2 Two-Mode Tab Architecture

#### Mode 1: `Docs` Home (`mount.kind === 'workspace'`)
- Centered, spacious layout (`max-width: 780px`, bottom clearance for `π` orb), **no sidebars**:
  - **Header Row:** Compact title (`文档` / `Docs`), primary `+ 新建文档` button with subtle template dropdown (`空白文档` / `技术方案` / `产品需求` / `会议纪要`), and a unified search bar (`搜索文档或工作区 .md 文件…`) that filters both Recent Docs and Workspace Files simultaneously. Also supports typing a relative path (e.g. `docs/spec.md`) and pressing `Enter` to open/create.
  - **Recent Documents Grid/List:** Shows non-empty / user-created docs (filtering out untouched empty blank stubs), each showing title, relative updated time, subtle file path (if bound to `.md`), pending AI review / comment badge (if > 0), and hover/inline delete button (`移除` — removes from Docs list only, never deletes disk file).
  - **Workspace Markdown Files (when `workspace.list` supported):** Clean collapsible directory/file list below Recent Docs (or filtered instantly by the unified search bar).
  - **Strict 1-to-1 Host Tab Ownership *(Builder-check call)*:** In hosted mode (`isHosted`), clicking a Recent Doc, Workspace `.md` file, or `+ 新建文档` from `Docs` Home calls `openPanel('editor', doc.docId, doc.title)` and **keeps the `Docs` Home tab on Home** (instead of also loading the doc inline inside the workspace tab, which previously spawned two concurrent editors for the same doc). In non-hosted standalone preview mode, it loads inline.

#### Mode 2: Focused Paper Canvas (`mount.kind === 'editor'`, or standalone inline doc view)
- **Default State:** Single-column centered paper (`max-width: 760px`, generous horizontal/vertical whitespace). Both Left Drawer and Right Review Drawer are **closed by default**.
- **Minimal Top Bar (40px height, hairline border):**
  - **Left cluster:**
    - `[☰]` Toggle Left Slide-Over Drawer (shortcut `⌘\`).
    - When scrolled past the paper title, quietly fade in the document title (no duplicate title when at top of page!).
    - **Single Calm Save Indicator:**
      - Bound `.md` file synced cleanly -> subtle muted text `已保存` (or tiny quiet check icon; no loud colored pill, no flashing `同步中…` unless saving takes > 800ms).
      - Unbound draft with content -> quiet subtle button `保存到工作区` (triggers save-path modal or `⌘S`).
      - Bound `.md` file with external disk conflict -> calm amber pill `磁盘有更新` (opens/focuses conflict bar).
      - **Never display** `r6`, `r34`, or simultaneous `已同步` + `未保存`.
  - **Right cluster (max 3–4 calm controls):**
    - **Review Drawer Trigger:**
      - When `pendingSuggestions > 0` or `openComments > 0`: highlighted calm pill showing exact human count (e.g., `3 条修订` / `2 条批注`) to toggle the right Review Drawer.
      - When 0 pending/open: subtle ghost icon button (so users can still inspect resolved comments or empty state if curious, without visual noise).
    - **Copy Rich (`复制`)** or tucked neatly: keep top bar ultra-clean — put **Quick Share/Copy** OR place secondary tools inside **`⋯` More Menu**:
      - `Markdown 源码视图` / `可视化编辑` toggle
      - `复制为飞书 / Notion 格式`
      - `导出 .md` / `导出 .html`
      - `另存为工作区文件…` (`⌘S`)
      - `版本历史` (opens History Drawer)
      - `文内查找` (`⌘F`)
      - `从列表移除文档`
- **Floating Minimal Hover Outline (Left Paper Margin):**
  - On viewports `>= 1040px` when `outline.length >= 2` and the Left Drawer is closed, render a minimal vertical stack of short horizontal tick lines (length scaled by heading level H1–H4, current visible heading highlighted via scroll-spy) along the left margin.
  - Hovering the ticks smoothly expands a floating translucent TOC card showing heading titles; clicking scrolls smoothly to that exact heading index (handling duplicate heading titles accurately).
- **Left Slide-Over Drawer (On-Demand via `[☰]` or `⌘\`):**
  - Overlay/push drawer (`260px`) with clean 2-tab switch (`大纲` | `文件`), avoiding 3 cramped stacked scroll areas.
  - `文件` tab contains Recent Docs (with delete button & `+ 新建`) and collapsible Workspace `.md` tree with live filter.
  - **Navigation Contract *(Builder-check call)*:** Because `pi-webapp` keys each hosted `editor` tab 1-to-1 by `(kind, mount.contentId)` with a host-owned tab title (no `renameTab`/`closePanel` RPC), clicking another doc/file or `+ 新建` in the Left Drawer while hosted flushes current edits and calls `openPanel('editor', targetDocId, targetTitle)` to open or focus that doc's own host tab (preventing tab-title drift and multi-tab auto-save races). In standalone non-hosted mode, it switches in-place.
  - Clicking outside or pressing `Esc` closes the drawer cleanly.
- **Removed Active Doc State *(Builder-check call)*:** If the user triggers `⋯ → 从列表移除文档` on the active doc inside a hosted `editor` tab (where the plugin cannot close its own host tab), render a calm empty state explaining the doc was removed from the Docs list (and that any bound `.md` file on disk was untouched) with a `+ 新建文档` button.
- **Bottom Safe Breathing Room for `π` Orb:**
  - Always reserve at least `max(160px, calc(100px + var(--pi-safe-bottom, 84px)))` padding at the bottom of `.pi-paper`.
  - Constrain BlockNote's `/` slash menu (`max-height: min(320px, calc(100vh - 180px))` and bottom safe offset) and inline Comment/AI popovers so they never collide with the bottom-center `π` orb (`bottom >= 96px` clearance).

### 5.3 Unified Foolproof Save, Conflict Recovery & Markdown Fidelity
1. **Auto-Save Bound Workspace Files:**
   - When `doc.path` is set (e.g. opened from workspace `.md` or previously saved via `save`), automatically commit edits to disk after ~1.8s of quiet idle (after plugin state sync), passing `expectedHash: record.diskHash`.
   - `⌘/Ctrl+S`: immediately flushes and saves to disk (if bound), or opens the Save-to-Workspace path modal (if unbound, pre-filled with `docs/<slug>.md`).
2. **External Disk Conflict Recovery (Zero Silent Overwrite):**
   - If `workspace.commit` returns HTTP 409 (file modified outside `pi-docs`, e.g., by IDE, Git, or shell):
     - Pause disk auto-save for this doc and mark `diskConflict: true`.
     - Display a calm, persistent actionable bar at the top of the canvas: *"工作区文件 `docs/xxx.md` 已被外部修改"* with clear buttons:
       - **`加载磁盘最新版本`**: snapshots current editor content into `doc.history` first (so nothing is lost!), reloads from disk, clears conflict.
       - **`覆盖磁盘文件` *(Builder-check call)*:** Because `pi-webapp`'s `state-broker.ts` requires a valid `expectedHash` (rejecting omitted `expectedHash` with 400 and `null` on existing files with 409), human-only `save({ force: true })` performs a **zero-intrusion read-then-CAS commit** inside `pi-docs` runtime: it calls `workspace.read` to obtain the current on-disk `hash` (or `null` if externally deleted) and passes that fresh `expectedHash` to `workspace.commit`. Also offer `另存为…` fallback if the external file cannot be read. Test harnesses (`test/runtime.test.ts`, `test/csp.browser.mjs`) MUST mirror `pi-webapp`'s strict `expectedHash` enforcement.
3. **Document Deletion & Empty Draft Hygiene *(Builder-check call)*:**
   - Add human-only runtime action `delete` (`{ docId }`): removes `docId` from `index` and clears `doc.<docId>` state (NEVER touches workspace `.md` files on disk).
   - Add human-only runtime action `reload_disk` (`{ docId }`) for conflict recovery (snapshots current state into history, re-reads `record.path` from workspace broker).
   - Add optional `force?: boolean` on human-only `save` action (disallowed on agent `save_tool`) for explicit conflict overwrite via read-then-CAS.
   - **Eager Creation + UI Filtering + Stale Blank GC:** Creating a blank doc eagerly allocates a `docId` so `reportContext` immediately gives the floating `π` orb a live target (allowing the user to open a blank doc and immediately ask `π` *"帮我写一份 PRD"* without spawning a second tab). Because `pi-webapp` does not send a `dispose` RPC on tab close, untouched blank stubs (`isUntouchedBlank`: default untitled title, empty markdown, `path === null`, 0 comments, 0 suggestions) are hidden from the Recent Docs UI and silently garbage-collected by runtime `list`/`create` once older than 15 minutes (excluding the currently requested `docId`).
4. **Markdown Roundtrip Fidelity *(Builder-check call)*:**
   - **Leading YAML Frontmatter:** Split leading `---\n...\n---\n` before loading into BlockNote; store frontmatter in memory/editor session and reattach verbatim on serialize. (Visible & editable in Markdown source mode; `production_links` continues parsing it transparently.)
   - **Title ↔ Leading `# H1` Unification & Outline Stability:**
     - Add pure helpers in `src/model/markdown.ts`: `extractDocumentParts(markdown)` -> `{ frontmatter, leadingH1, body }` and `assembleDocumentMarkdown({ frontmatter, title, hasLeadingH1, body })`.
     - When opening a `.md` file that starts with `# Title`, `doc.title` gets `Title` and BlockNote edits `body` (zero duplicate `# Title` on screen). Editing the borderless title updates `# Title` in `doc.markdown` and on disk.
     - If an opened `.md` file has NO leading `# H1` (e.g., starts with `## Context`), `hasLeadingH1` starts `false` so body-only edits preserve its H1-less structure; **if the user explicitly edits the borderless title input**, promote `hasLeadingH1` to `true` and prepend `# <new title>\n\n` so title edits always persist faithfully to `.md`.
     - For newly created user docs: blank docs remain `markdown: ''` until the user edits the title or body (preserving `isUntouchedBlank`); once edited, persist `# <title>` when a non-default title is set. Existing `doc_create` Agent tool behavior stays 100% unchanged.
     - **`parseOutline` / `sectionId` Stability:** Keep `parseOutline` and `parseSections` on canonical `doc.markdown` **unchanged** so Agent `doc_read({ sectionId })` and `doc_patch({ sectionId })` remain 100% backward compatible. In the visual UI Outline (floating hover ticks & Left Drawer), omit the hoisted leading doc-title H1 entry so the TOC cleanly lists document sections (and accurately maps heading clicks by occurrence index, even for duplicate heading titles).
   - **Callouts (`> [!NOTE|TIP|WARNING|IMPORTANT]`):**
     - Register a lightweight custom BlockNote `callout` block (with `kind: 'note' | 'tip' | 'warning' | 'important'`, selectable in `/` menu, styled with calm subtle tint & left accent bar) and lossless pre/post conversion to/from GitHub/Feishu `> [!KIND]` Markdown syntax so Callouts render faithfully and roundtrip without data loss.

### 5.4 Native `pi-webapp` AI Symbiosis & Review Experience
1. **Live `reportContext` to Host (`π` Orb):**
   - Add `reportHostContext(context: { detail?: string; reference?: string } | null)` to `src/frame/host.ts`.
   - In `editor` mode:
     - Report active document context whenever doc loads/renames/saves.
     - On text selection change (debounced 200ms): report selected snippet + surrounding context + `docId` so pressing `⌘J` or clicking `π` lets the user speak naturally ("精简这段", "翻译成英文") without mentioning doc IDs.
   - Clear context (`null`) on `Docs` Home or unmount.
2. **Selection Action Bar (`✨ AI 改写` & `💬 批注`):**
   - Clicking `✨ AI 改写` opens a compact popover anchored safely above/below selection (clamped inside viewport & above `π` orb):
     - Shows **5 one-click preset chips** (`精简` / `润色` / `扩写` / `翻译` / `整理为列表`, localized in `en`: `Tighten`, `Polish`, `Expand`, `Translate`, `To bullets`) + free-text input.
     - Dispatches localized (`zh` or `en`) prompt via `sendHostMessage` (falling back to `fillHostComposer`).
3. **Progressive-Disclosure Review Drawer & Inline Decorations:**
   - **Auto-open / Auto-close:** Closed when `pendingSuggestions === 0 && openComments === 0`. Opens smoothly when a new suggestion arrives or user creates a comment. When the user resolves the last pending suggestion (and `openComments === 0`), auto-closes the drawer and shows a calm host toast.
   - **Legible Block & Inline Suggestions:**
     - For short inline replacements (`<= 120` chars, single line): render inline red strikethrough + green pill + localized `✓ / ✕` buttons.
     - For multi-line or long (`> 120` chars) suggestions: render a clean compact inline badge (`✨ AI 建议修改 · 点击查看`) + `✓ / ✕` chips so the document flow isn't mangled, while clicking opens/highlights the full word-diff card in the Review Drawer.
   - **Comment ↔ Suggestion Linkage:**
     - When a suggestion has `commentId`, display a subtle reference badge on the suggestion card.
     - When accepting a suggestion with `commentId`, automatically mark that linked open comment as `resolved` in `resolve_suggestion` (and surface it cleanly).
   - **Single-Comment Dispatch:** Each open comment card has a direct `交给 AI` button (in addition to `全部交给 AI` when 2+ open comments exist).
   - **Stale Anchor Recovery:** Detect when a pending suggestion or open comment anchor cannot be found in the current document; show a calm muted badge (`原文已变更`) on its card with `重新请 AI 提议` / `忽略` actions rather than silently failing on click.
   - **Human-Friendly Copy:** Remove every developer string (`doc_patch`, `r6`, `baseRev`) from user-facing UI. Show relative time or calm labels (`AI 建议`, `替换`, `新增`, `删除`).

### 5.5 Visual Harmony, Version History & Shortcuts
1. **Host Palette Integration (`mount.palette`):**
   - In `host.ts` (`applyThemeAttributes`), read `mount.palette` when provided and map onto CSS variables (`--bg`, `--bg-subtle`, `--text`, `--text-secondary`, `--border`, `--bg-hover`, `--accent`, `--accent-text`, `--red`), keeping carefully tuned defaults when standalone or on older hosts.
   - Also harmonize BlockNote's `--bn-colors-*` variables with the mapped host palette so paper, popovers, slash menu, and host shell feel like one unified native app.
2. **Version History Drawer (Replaces Blind `撤回版本`):**
   - Accessible from the `⋯` menu (`版本历史`).
   - Displays `doc.history` in reverse chronological order with human-readable timestamps (`刚刚`, `3 分钟前`, `今天 14:20`) and localized kind labels (`创建文档`, `手动编辑`, `采纳 AI 修订`, `从磁盘加载`, `恢复版本`).
   - Clicking any snapshot displays a clean word-level diff preview against the current document and a `恢复到此版本` button.
3. **In-Doc Find (`⌘/Ctrl+F`) & Keyboard Shortcuts:**
   - `⌘/Ctrl+F`: opens a sleek floating top-right Find bar inside the editor (highlights matches in ProseMirror via overlay decorations, shows `2 / 8`, Enter/Shift+Enter to jump, Esc to close).
   - `⌘/Ctrl+S`: immediate save / bind workspace path.
   - `⌘/Ctrl+\`: toggle Left Drawer.
   - `⌘/Ctrl+J`: continues forwarding `toggleComposer` to host `π` orb.
   - `Esc`: closes active popover, Find bar, modal, or drawer.
4. **Notification Discipline:**
   - When `hostState.mount?.hostUi?.notifications` is true, route routine info/success/error notices exclusively to `notifyHost` (no `.pi-banner` jumping the layout). Keep `.pi-banner` solely as a standalone fallback when `hostUi.notifications` is absent.
5. **Bundle & Release Hygiene:**
   - Keep only `zh` and `en` BlockNote locales (do not pull all 20+ locale files into `dist/assets/`).
   - Update `packages/docs/README.md` and `packages/docs/package.json` description to accurately reflect BlockNote, native `pi-webapp` symbiosis, auto-save, and Callouts.

---

## 6. Left to the Builder

- Exact CSS spacing tokens, border radii, shadow elevations, and drawer slide transition timings.
- Exact implementation of the BlockNote custom `callout` block schema & Markdown pre/post-processor.
- Exact Vite/Rollup tree-shaking or alias strategy to avoid bundling unused `@blocknote/core/locales` chunks while preserving strict offline CSP compliance.
- Exact `data-testid` adjustments and new unit/browser test assertions across `test/model.test.ts`, `test/runtime.test.ts`, and `test/csp.browser.mjs` (must cover the `/` slash-menu non-refresh regression, `reportContext`, auto-save + conflict recovery, delete doc, frontmatter/H1/callout roundtrip, and `Docs` Home vs `editor` layout).
