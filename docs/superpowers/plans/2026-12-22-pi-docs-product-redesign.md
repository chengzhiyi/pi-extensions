# `@chengzhiyi/pi-docs` Product & UX Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Redesign `@chengzhiyi/pi-docs` into a calm, distraction-free, native-to-`pi-webapp` collaborative document workbench that eliminates the `/` slash-menu refresh bug, unifies saving and Markdown fidelity, and deeply integrates with `pi-webapp`'s multi-tab shell, `palette`, and floating `π` orb (`reportContext`).

**Architecture:** Separate `workspace` (`DocsHome`) from `editor` (single-column paper with default-closed drawers and floating margin outline), track local sync echoes in `App.tsx` so background sync never resets BlockNote, add lossless frontmatter / leading-H1 / Callout roundtrip helpers in `src/model/markdown.ts`, and extend the Hosted v2 runtime with `delete`, `reload_disk`, read-then-CAS `save({ force: true })`, untouched-blank GC, and comment-linked suggestion acceptance.

**Tech Stack:** TypeScript, React 19, BlockNote 0.58 (`@blocknote/core`, `@blocknote/react`, `@blocknote/mantine`, `@blocknote/code-block`), ProseMirror/Tiptap 3, Lucide icons, Vite 8, esbuild, Node built-in test runner (`node --test`), Playwright Chromium CSP E2E.

**Spec:** `docs/superpowers/specs/2026-12-22-pi-docs-product-redesign-design.md`

## Global Constraints

- **Strict Offline CSP (`HOSTED_FRAME_CSP`):** Zero external network requests, zero `unsafe-eval`, zero runtime `<style>` tags; keep `vite.config.mjs`'s fail-closed CSP adapter for BlockNote Placeholder intact.
- **Zero Host Intrusion:** Do not modify `pi-webapp` or sibling packages in `pi-extensions`; only modify `packages/docs` and plan/spec docs.
- **Backward Compatibility:** Keep `dataSchemaVersion: 1`, all 6 Agent tools (`doc_guide`, `doc_read`, `doc_create`, `doc_patch`, `doc_comment_reply`, `doc_save`), `parseOutline`/`parseSections` canonical `sectionId`s, and `production_links` working unchanged.
- **Workspace Safety:** `workspace.commit` must always pass a valid `expectedHash` (never `undefined`, and `null` only for new non-existent files); deleting a doc from `pi-docs` must never delete `.md` files on disk.
- **Bilingual, Theme & Copy Discipline:** Full `zh`/`en` localization (including AI prompts and tooltips), light/dark + optional `mount.palette` sync, optional `mount.safeAreaInsets` with `>= 84px` bottom fallback, zero developer jargon (`doc_patch`, `r6`, `baseRev`, `CAS`) in primary UI.
- **Verification Gates:** `pnpm --filter @chengzhiyi/pi-docs check`, `pnpm --filter @chengzhiyi/pi-docs test`, `pnpm --filter @chengzhiyi/pi-docs build`, `pnpm --filter @chengzhiyi/pi-docs test:csp`, and `pnpm pack:check` must all pass.

## Review Focus

- **Self-echo & slash-menu destruction:** Typing `/` and pausing > 1s (past sync debounce) must never call `editor.replaceBlocks()` or dismiss BlockNote's slash menu or escape `/` into `\/` in the live editor.
- **Strict `expectedHash` in production `pi-webapp`:** Overwriting an externally modified `.md` file via `save({ force: true })` must pass the fresh disk hash from `workspace.read` (or `null` if deleted), never omitting `expectedHash` (which returns HTTP 400 in real `pi-webapp`).
- **Leading H1 & Frontmatter roundtrip:** Opening a `.md` file with YAML frontmatter + `# Title` + `> [!WARNING]` Callout and editing body text must preserve frontmatter, keep a single title (no duplicate H1), preserve `> [!WARNING]`, and update `# Title` on disk when the title input is edited; H1-less `.md` files stay H1-less until the user edits the title input.
- **1-to-1 hosted tab ownership & empty-draft hygiene:** Clicking a doc or `+ 新建文档` from `Docs` Home opens an `editor` tab via `openPanel` while keeping `Docs` Home on Home; abandoned untouched blank docs are hidden from Recent Docs and garbage-collected after 15 minutes while still reporting a live `docId` via `reportContext` while open.
- **Stale anchors & comment-suggestion sync:** Accepting a suggestion with `commentId` auto-resolves its linked open comment; editing around a pending suggestion so its anchor breaks shows an actionable stale-anchor state instead of silently doing nothing on click.

---

### Task 1: Markdown Roundtrip Model (Frontmatter, Leading H1 Unification, Callouts)

**Files:**
- Modify: `packages/docs/src/model/markdown.ts`
- Test: `packages/docs/test/model.test.ts`

**Interfaces:**
- Consumes: Existing `normalizeMarkdown`, `parseOutline`, `parseSections` in `packages/docs/src/model/markdown.ts` and `CalloutKind` in `packages/docs/src/contract/types.ts`.
- Produces:
  - `export interface DocumentParts { frontmatter: string | null; leadingH1: string | null; body: string; }`
  - `export function extractDocumentParts(markdown: string): DocumentParts`
  - `export function assembleDocumentMarkdown(parts: { frontmatter: string | null; title: string; hasLeadingH1: boolean; body: string }): string`
  - `export function encodeCalloutsForBlockNote(markdown: string): string`
  - `export function decodeCalloutsFromBlockNote(markdown: string): string`

- [ ] **Step 1: Write failing unit tests in `packages/docs/test/model.test.ts`**

Add tests pinning:
1. `extractDocumentParts` splits leading YAML frontmatter (`---\npiProduction: production.json\n---`), leading `# My Title`, and `body`; returns `frontmatter: null` when absent; returns `leadingH1: null` for H1-less docs starting with `## Context`; ignores `---` horizontal rules that are not closing YAML frontmatter at line 0.
2. `assembleDocumentMarkdown` reattaches frontmatter + `# ${title}\n\n${body}` when `hasLeadingH1: true`, omits `# ${title}` when `hasLeadingH1: false`, and returns `''` for an empty blank doc (`frontmatter: null, hasLeadingH1: false, body: ''`).
3. `encodeCalloutsForBlockNote` / `decodeCalloutsFromBlockNote` roundtrip all four kinds (`NOTE`, `TIP`, `WARNING`, `IMPORTANT`) including multi-line callouts while leaving fenced code blocks and plain blockquotes untouched.

- [ ] **Step 2: Run unit tests to confirm failure**

Run: `pnpm --filter @chengzhiyi/pi-docs test`
Expected: FAIL because `extractDocumentParts`, `assembleDocumentMarkdown`, `encodeCalloutsForBlockNote`, and `decodeCalloutsFromBlockNote` are not exported yet.

- [ ] **Step 3: Implement document part & callout roundtrip helpers in `packages/docs/src/model/markdown.ts`**

- `extractDocumentParts(markdown: string)`: normalize line endings, extract leading `---\n...\n---` block only when line 0 is `---` and a closing `---` exists within the first 80 lines (matching `production-links.ts`), then check if the first non-empty line of the remainder matches `/^#\s+(.+?)\s*#*\s*$/`.
- `assembleDocumentMarkdown({ frontmatter, title, hasLeadingH1, body })`: join non-empty segments (`frontmatter`, optional `# ${title.trim()}`, trimmed `body`) with `\n\n` and pass through `normalizeMarkdown`.
- `encodeCalloutsForBlockNote` / `decodeCalloutsFromBlockNote`: use a deterministic sentinel token (e.g., `PI_CALLOUT_<KIND>::` inside blockquote or dedicated custom marker decoded cleanly during BlockNote block import/export) while skipping fenced code blocks, ensuring `> [!KIND]\n> line1\n> line2` roundtrips byte-for-byte.
- Do NOT alter `parseOutline` or `parseSections` behavior so canonical `sectionId`s stay unchanged.

- [ ] **Step 4: Run unit tests and typecheck to verify pass**

Run: `pnpm --filter @chengzhiyi/pi-docs check && pnpm --filter @chengzhiyi/pi-docs test`
Expected: PASS (all existing + new model tests green).

- [ ] **Step 5: Commit Task 1**

```bash
git add packages/docs/src/model/markdown.ts packages/docs/test/model.test.ts
git commit -m "feat(docs): add lossless frontmatter, leading H1, and callout markdown helpers"
```

---

### Task 2: Runtime Lifecycle (`delete`, `reload_disk`, Read-then-CAS Force Save, Stale Blank GC, Linked Comment Resolution)

**Files:**
- Modify: `packages/docs/src/contract/types.ts`
- Modify: `packages/docs/src/runtime/index.ts`
- Test: `packages/docs/test/runtime.test.ts`

**Interfaces:**
- Consumes: `DocRecord`, `DocSummary` (`src/contract/types.ts`).
- Produces:
  - `DocSummary.isBlankDraft: boolean` (derived flag in `summarizeRecord` so UI can hide untouched blanks without guessing).
  - Human-only actions in `src/runtime/index.ts`:
    - `delete({ docId }) -> { deleted: true, docId, docs: DocSummary[] }`
    - `reload_disk({ docId }) -> DocReadPayload` (snapshots current content into `doc.history` before reloading from `record.path`)
    - `save({ docId, path?, force?: boolean })` — when `force === true` (human-only, rejected for agent `save_tool`), reads current disk `hash` via `workspace.read` (or `null` if missing) and commits with that `expectedHash`.
  - `resolve_suggestion` (`accept` / `accept_all`): when an accepted suggestion has `commentId`, automatically marks that linked open comment `status: 'resolved'`.
  - Stale untouched blank GC (`STALE_BLANK_TTL_MS = 15 * 60_000`, injectable/testable via optional `now` helper or timestamp check): removes untouched blank records older than TTL during `list`/`create` (never removing the active `excludeDocId`).

- [ ] **Step 1: Update mock broker in `packages/docs/test/runtime.test.ts` to enforce real `pi-webapp` `expectedHash` rules and write failing tests**

Update `makeHarness` `workspace.commit` to reject `arg.expectedHash === undefined` with HTTP 400 (`invalid_input`) and reject `arg.expectedHash === null` on an existing file with HTTP 409 (`file_conflict`), matching `pi-webapp`'s `state-broker.ts`.
Add tests for:
1. `delete` removes doc from `list` and `get` returns 404, while leaving the bound workspace `.md` file untouched on disk; agent `tool` calling `delete` is rejected with `403 human_only`.
2. External disk edit triggers `409` on normal `save`; `reload_disk` snapshots pre-reload markdown into `doc.history` and loads latest disk text + hash; `save({ force: true })` reads fresh disk hash and overwrites cleanly (and `save_tool` ignores/rejects `force: true`).
3. Accepting a suggestion with `commentId` automatically resolves the linked open comment in the returned `doc.comments`.
4. `isBlankDraft` is `true` for untouched default untitled empty docs and `false` once edited, bound to a path, or commented; stale blank drafts older than 15 minutes are garbage-collected on `list`/`create` without removing non-blank docs.

- [ ] **Step 2: Run runtime tests to confirm failure**

Run: `pnpm --filter @chengzhiyi/pi-docs test`
Expected: FAIL on missing actions (`delete`, `reload_disk`, `force` save, auto-resolve linked comment, `isBlankDraft`).

- [ ] **Step 3: Implement runtime actions and contract updates in `packages/docs/src/contract/types.ts` and `packages/docs/src/runtime/index.ts`**

- Add `isBlankDraft?: boolean` to `DocSummary` in `src/contract/types.ts`.
- Add `'delete'` and `'reload_disk'` to `HUMAN_ONLY` in `src/runtime/index.ts`.
- Define `DEFAULT_UNTITLED_TITLES = new Set(['Untitled Document', '无标题文档'])` and `isUntouchedBlank(rec: DocRecord): boolean` (`DEFAULT_UNTITLED_TITLES.has(rec.title) && rec.markdown.trim() === '' && !rec.path && rec.comments.length === 0 && rec.suggestions.length === 0`).
- Implement `removeFromIndex(docId)` + `delete` action (sets `doc.<docId>` value to `null` via CAS and strips `docId` from `index`).
- Implement `pruneStaleBlanks(excludeDocId?)` called during `list` and `create` (drops records where `isUntouchedBlank(rec)` and `Date.now() - rec.updatedAt > STALE_BLANK_TTL_MS`).
- Update `saveToWorkspace` to accept `force?: boolean`: when `force === true`, call `workspace.read({ path: targetPath, encoding: 'utf-8' })` (catching not-found -> `null`) to get fresh `expectedHash`, else keep existing `targetPath === record.path ? record.diskHash : null`. For `save_tool`, always pass `force: false`.
- Implement `reload_disk`: verify `record.path`, push current snapshot (`kind: 'human'`, summary `'Backup before reloading from disk'`) if modified since last snapshot, read from `workspace.read`, update `markdown`/`title`/`diskHash`/`rev`/`savedRev`, push `'import'` snapshot, CAS save, return `payloadForUi(record)`.
- In `resolve_suggestion`: whenever `res.ok` applies a suggestion `s` with `s.commentId`, find matching comment and if `status === 'open'`, set `status = 'resolved'` and `updatedAt = now`.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `pnpm --filter @chengzhiyi/pi-docs check && pnpm --filter @chengzhiyi/pi-docs test`
Expected: PASS.

- [ ] **Step 5: Commit Task 2**

```bash
git add packages/docs/src/contract/types.ts packages/docs/src/runtime/index.ts packages/docs/test/runtime.test.ts
git commit -m "feat(docs): add delete, reload_disk, read-then-CAS force save, blank GC, and linked comment resolution"
```

---

### Task 3: Host Symbiosis (`palette`, `reportContext`), Humanized `i18n.ts`, and Collaboration + Find Overlay

**Files:**
- Modify: `packages/docs/src/frame/host.ts`
- Modify: `packages/docs/src/frame/i18n.ts`
- Modify: `packages/docs/src/frame/tiptap-extensions.ts`
- Test: `packages/docs/test/model.test.ts` (add pure overlay/copy assertions)

**Interfaces:**
- Consumes: `HostedPalette` from `@chengzhiyi/pi-web-protocol`, `DocComment`, `DocSuggestion`, `TextAnchor` from `src/contract/types.ts`.
- Produces:
  - `reportHostContext(context: { detail?: string; reference?: string } | null): Promise<void>` in `src/frame/host.ts`.
  - Host `mount.palette` mapped onto `--bg`, `--bg-subtle`, `--bg-elevated`, `--bg-hover`, `--border`, `--text`, `--text-secondary`, `--accent`, `--accent-text`, `--red` in `applyThemeAttributes`.
  - Localized `getCopy(locale)` with zero developer jargon (`doc_patch`, `r6`, `baseRev` removed), AI quick-action preset list `aiPresets`, localized prompt builders (`buildAskAiPrompt`, `buildSingleCommentPrompt`, `buildAllCommentsPrompt`), relative time formatter `formatRelativeTime(timestamp, locale)`.
  - Upgraded `createCollaborationOverlayExtension(callbacks)` supporting `locale`, `findQuery: string`, `activeFindIndex: number`, and `onFindMatchesChange?: (count: number) => void`; exports `findAllMatchesInPmDoc(doc, query)` and `isAnchorFoundInPmDoc(doc, anchor)`.

- [ ] **Step 1: Add unit test assertions in `packages/docs/test/model.test.ts` for copy hygiene & localized prompts**

Assert:
- Neither `getCopy('zh')` nor `getCopy('en')` contains raw developer strings (`doc_patch`, `baseRev`, `CAS`) in any UI string value.
- `buildAskAiPrompt` and `buildAllCommentsPrompt` emit English instructions for `'en'` and Chinese instructions for `'zh'`.

- [ ] **Step 2: Run test to verify failure**

Run: `pnpm --filter @chengzhiyi/pi-docs test`
Expected: FAIL because `buildAskAiPrompt`, `buildAllCommentsPrompt` are not exported and `noSuggestionsHint` still contains `doc_patch`.

- [ ] **Step 3: Update `packages/docs/src/frame/host.ts`, `packages/docs/src/frame/i18n.ts`, and `packages/docs/src/frame/tiptap-extensions.ts`**

- **`host.ts`**:
  - Export `reportHostContext(context: { detail?: string; reference?: string } | null): Promise<void>` sending `hostCall('reportContext', context)`.
  - In `applyThemeAttributes(mount)`: map valid non-empty strings from `mount.palette` (`background` -> `--bg`, `surface` -> `--bg-subtle`, `text` -> `--text`, `muted` -> `--text-secondary`, `border` -> `--border`, `hover` -> `--bg-hover`, `accent` -> `--accent`, `accentText` -> `--accent-text`, `danger` -> `--red`) and reset when absent.
- **`i18n.ts`**:
  - Remove `doc_patch` from `noSuggestionsHint`; add clean bilingual strings for `DocsHome`, single calm status (`已保存` / `Saved`, `保存中…`, `保存到工作区`, `磁盘有更新`), disk conflict bar (`工作区文件已被外部修改`, `加载磁盘最新版本`, `覆盖磁盘文件`, `另存为…`), overflow `⋯` menu items, Version History drawer, Find bar (`查找文档内容…`, `无匹配`), Callout slash items (`提示块 Note/Tip/Warning/Important`), stale anchor badge (`原文已变更`, `重新请 AI 提议`, `忽略`), single-comment `交给 AI`, and `aiPresets` (`精简`/`润色`/`扩写`/`翻译`/`整理为列表` + English equivalents).
  - Export `buildAskAiPrompt`, `buildSingleCommentPrompt`, `buildAllCommentsPrompt`, and `formatRelativeTime`.
- **`tiptap-extensions.ts`**:
  - Extend `OverlayState` with `locale: 'zh' | 'en'`, `findQuery: string`, `activeFindIndex: number`.
  - For suggestions where `proposedText.length > 120 || proposedText.includes('\n')`, render a compact pill (`✨ AI 建议修改` / `✨ AI suggestion`) next to the `✓ / ✕` chips (with localized `title` attributes) instead of a crammed truncated inline wall of text; keep inline green preview for short single-line edits.
  - Render `.pi-find-match` and `.pi-find-match-active` decorations for case-insensitive `findQuery` matches in `buildDecorations`, and export `findAllMatchesInPmDoc(doc, query): Array<{ from: number; to: number }>`.

- [ ] **Step 4: Run tests and typecheck to verify pass**

Run: `pnpm --filter @chengzhiyi/pi-docs check && pnpm --filter @chengzhiyi/pi-docs test`
Expected: PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add packages/docs/src/frame/host.ts packages/docs/src/frame/i18n.ts packages/docs/src/frame/tiptap-extensions.ts packages/docs/test/model.test.ts
git commit -m "feat(docs): integrate host palette/reportContext, humanize copy, and upgrade collaboration/find overlay"
```

---

### Task 4: BlockNote Editor Core Upgrade (`BlockNoteDocEditor.tsx`)

**Files:**
- Modify: `packages/docs/src/frame/BlockNoteDocEditor.tsx`

**Interfaces:**
- Consumes: `encodeCalloutsForBlockNote`, `decodeCalloutsFromBlockNote` (`src/model/markdown.ts`), `createCollaborationOverlayExtension`, `findAllMatchesInPmDoc`, `locateAnchorInPmDoc` (`src/frame/tiptap-extensions.ts`), `getCopy` (`src/frame/i18n.ts`).
- Produces:
  - `BlockNoteDocEditorHandle`:
    - `loadMarkdown(bodyMarkdown: string): void`
    - `scrollToHeading(item: DocOutlineItem, occurrenceIndex: number): void`
    - `scrollToAnchor(anchor: TextAnchor): boolean` (returns `false` when anchor not found)
    - `scrollToFindMatch(index: number): void`
    - `isAnchorPresent(anchor: TextAnchor): boolean`
    - `isBusyTyping(): boolean` (true during IME composition or open slash menu)
    - `getRichHtml(): string`
  - Props additions: `findQuery: string`, `activeFindIndex: number`, `onFindCountChange: (count: number) => void`, `onSelectionChange: (anchor: TextAnchor | null) => void`, `onActiveHeadingChange: (headingIndex: number) => void`.

- [ ] **Step 1: Register custom Callout block spec & custom `/` slash menu items in `BlockNoteDocEditor.tsx`**

- Define `CalloutBlock` via `createReactBlockSpec({ type: 'callout', propSchema: { kind: { default: 'note', values: ['note', 'tip', 'warning', 'important'] } }, content: 'inline' }, ...)` rendering a subtle icon + accent-bordered callout container with click-to-cycle kind pill and editable `contentRef`.
- Build `BlockNoteSchema.create({ blockSpecs: { ...defaultBlockSpecs, callout: CalloutBlock() } })` and pass to `useCreateBlockNote`.
- Use `<SuggestionMenuController triggerCharacter="/" getItems={...} />` merging `getDefaultReactSlashMenuItems(editor)` with localized Callout items (`提示块 / Callout`).
- On `loadMarkdownIntoEditor(bodyMarkdown)`: run `encodeCalloutsForBlockNote`, parse via `editor.tryParseMarkdownToBlocks`, convert sentinel blockquotes into `{ type: 'callout', props: { kind }, content }` blocks, then `replaceBlocks`.
- On `handleChange`: convert `callout` blocks back through `decodeCalloutsFromBlockNote` after `editor.blocksToMarkdownLossy` so `> [!NOTE|TIP|WARNING|IMPORTANT]` roundtrips cleanly.

- [ ] **Step 2: Add IME/slash-menu guards, AI quick-action preset chips, selection reporting, Find scroll, and accurate heading scroll**

- Attach `compositionstart` / `compositionend` listeners on `tiptap.view.dom` updating `isComposingRef`; implement `isBusyTyping()` checking `isComposingRef.current || Boolean(document.querySelector('.bn-suggestion-menu'))`.
- Debounce selection changes (200ms) from `tiptap.on('selectionUpdate', ...)` and emit `onSelectionChange(anchor | null)` so `App.tsx` can feed `reportHostContext`.
- In the inline `Ask AI` popover: clamp `top` so the popover bottom stays at least `96px` above viewport bottom (clearing the `π` orb), and render `t.aiPresets` one-click buttons above the textarea that immediately submit the preset instruction.
- Update `scrollToHeading(item, occurrenceIndex)` to match the `occurrenceIndex`-th heading element with matching level/text (handling duplicate heading titles accurately), and add `scrollToFindMatch(index)` using `findAllMatchesInPmDoc`.
- Push `locale`, `findQuery`, `activeFindIndex` into `OVERLAY_PLUGIN_KEY` meta and report `findAllMatchesInPmDoc(...).length` via `onFindCountChange`.

- [ ] **Step 3: Typecheck and build check**

Run: `pnpm --filter @chengzhiyi/pi-docs check`
Expected: PASS with zero TypeScript errors.

- [ ] **Step 4: Commit Task 4**

```bash
git add packages/docs/src/frame/BlockNoteDocEditor.tsx
git commit -m "feat(docs): add callout block, IME/slash guards, AI presets, selection context, and find support in editor"
```

---

### Task 5: Focused Product UI Surfaces (`DocsHome`, `FloatingOutline`, `HistoryDrawer`, `ReviewPanel`, `App`, `frame.css`)

**Files:**
- Create: `packages/docs/src/frame/DocsHome.tsx`
- Create: `packages/docs/src/frame/FloatingOutline.tsx`
- Create: `packages/docs/src/frame/HistoryDrawer.tsx`
- Modify: `packages/docs/src/frame/ReviewPanel.tsx`
- Modify: `packages/docs/src/frame/App.tsx`
- Modify: `packages/docs/src/frame/frame.css`

**Interfaces:**
- Consumes: All helpers/types from Tasks 1–4.
- Produces: Complete Approach A UI across `DocsHome` (`workspace` mode) and focused paper `editor` mode with minimal top chrome, floating outline, left slide-over drawer, auto-collapsing review drawer, version history drawer, disk conflict recovery bar, in-doc Find bar, and unified CSS using host `palette` variables.

- [ ] **Step 1: Create `packages/docs/src/frame/DocsHome.tsx`**

Implement calm centered `workspace` home (`max-width: 780px`, `data-testid="docs-welcome"`):
- Top row: title, `+ 新建文档` button with lightweight template dropdown (`tpl-blank`, `tpl-rfc`, `tpl-prd`, `tpl-meeting`), and unified search/open input (`workspace-files-filter`, pressing `Enter` on a `.md`/`.pidoc` path opens it).
- Recent Docs list: filters out `item.isBlankDraft`, displays title, `formatRelativeTime`, path badge (if bound), pending review/comment pills, and a clean remove icon button (`delete-doc-<id>`).
- Workspace `.md` / `.pidoc` collapsible tree (`workspace-files-section`, `workspace-files-tree`, `ws-file-item`) filtered by the same search box.
- All clicks delegate to callbacks (`onCreateDoc`, `onOpenDoc`, `onOpenWorkspacePath`, `onDeleteDoc`, `onRefreshWorkspaceFiles`).

- [ ] **Step 2: Create `packages/docs/src/frame/FloatingOutline.tsx` and `packages/docs/src/frame/HistoryDrawer.tsx`**

- **`FloatingOutline.tsx`**: Renders on wide viewports when `items.length >= 2` and Left Drawer is closed. Shows minimal left-edge horizontal ticks (highlighting `activeIndex`); hovering smoothly reveals the translucent heading list card where clicking invokes `onSelectHeading(item, occurrenceIndex)`.
- **`HistoryDrawer.tsx`**: Slide-over drawer listing `doc.history` newest-first with `formatRelativeTime` and human-readable kind labels (`创建文档`, `手动编辑`, `采纳 AI 修订`, `从磁盘加载`, `恢复版本`). Selecting a snapshot computes `computeWordDiff(snapshot.markdown, currentMarkdown)` and renders a clean red/green diff preview with a `恢复到此版本` (`revert-to-rev`) button.

- [ ] **Step 3: Upgrade `packages/docs/src/frame/ReviewPanel.tsx`**

- Remove `r{sug.baseRev}` developer tag; show human-friendly op label + relative time.
- If `sug.commentId` matches a comment in `comments`, show a subtle linked-comment reference pill.
- Accept `staleSuggestionIds: Set<string>` and `staleCommentIds: Set<string>`; render a calm `原文已变更` warning badge with `重新请 AI 提议` / `忽略` actions on stale items.
- Add per-comment `交给 AI` button (`dispatch-comment-<id>`) on each open comment card (and show batch `全部交给 AI` button when `openComments.length >= 1`).

- [ ] **Step 4: Refactor `packages/docs/src/frame/App.tsx`**

Wire every Approach A behavior cleanly:
1. **P0 Sync Echo Fix:** Track `lastLocalMarkdownRef`, `lastLocalTitleRef`, `frontmatterRef`, and `hasLeadingH1Ref`. In `applyServerPayload`, NEVER call `editorRef.current.loadMarkdown()` when `next.markdown === lastLocalMarkdownRef.current` or while `pendingMarkdownRef.current !== null`; only reload on true external updates (doc switch, `forceContent: true`, or poll returning a different markdown while idle and `!editorRef.current?.isBusyTyping()`).
2. **IME/Slash-Menu Protected Debounce & Bound Auto-Save:**
   - Debounce plugin `sync` at `900ms`; if `editorRef.current?.isBusyTyping()`, reschedule for `500ms` rather than firing mid-slash-menu.
   - For bound docs (`doc.path !== null && !diskConflict`), schedule silent disk auto-save (`1800ms` after sync). On HTTP 409 conflict, set `diskConflict = true` and render the calm actionable conflict bar (`加载磁盘最新版本` -> `reload_disk`, `覆盖磁盘文件` -> `save({ force: true })`, `另存为…` -> save modal).
3. **Strict 1-to-1 Hosted Tab Ownership:**
   - When `mount.kind === 'workspace'`, ALWAYS render `DocsHome` when `isHosted` (clicking create/open calls `openHostPanel('editor', doc.docId, doc.title)` and refreshes the Home list without mutating the workspace tab into a duplicate editor; when `!isHosted` standalone, open inline).
   - Inside a hosted `editor` tab, Left Drawer file/doc clicks and `+ 新建` flush and call `openHostPanel('editor', target.docId, target.title)`.
   - Deleting the active doc inside a hosted `editor` tab renders a calm "已从列表移除" empty state (explicitly noting disk `.md` files are untouched) with `+ 新建文档`.
4. **Minimal Top Chrome + Default-Closed Drawers:**
   - Default `leftOpen = false`, `rightOpen = false`.
   - Top bar (`40px`): `[☰]` Left Drawer toggle, scrolled-past-title fade-in title, single calm save indicator (`已保存` / `保存到工作区` / `磁盘有更新`, zero `r6` pill), Review Drawer pill (highlighted only when counts > 0), and `⋯` overflow menu (`Markdown 源码`, `复制富文本`, `导出 .md`, `导出 .html`, `保存/另存为`, `版本历史`, `文内查找`, `移除文档`).
   - Auto-open Review Drawer when new suggestions arrive or user adds a comment; auto-close when the last pending suggestion is resolved and `openComments === 0` (with a calm toast).
5. **Live `reportContext`, Shortcuts & Notification Discipline:**
   - Call `reportHostContext(...)` whenever active doc or text selection changes; send `null` on `DocsHome` or unmount.
   - Global keybindings: `⌘/Ctrl+S` (immediate save or save-path modal), `⌘/Ctrl+\` (toggle Left Drawer), `⌘/Ctrl+F` (open/focus floating Find bar), `Esc` (close Find bar / menus / drawers / modals), keeping `⌘/Ctrl+J` forwarding `toggleComposer`.
   - When `hostState.mount?.hostUi?.notifications` is true, send routine info/error toasts only to `notifyHost` (no `.pi-banner` jumping layout).
6. **Leading H1 & Frontmatter Assembly:**
   - On load/reload, call `extractDocumentParts(doc.markdown)` to store `frontmatterRef`, `hasLeadingH1Ref`, and pass `body` to `BlockNoteDocEditor`.
   - On body or title edit, call `assembleDocumentMarkdown(...)` (promoting `hasLeadingH1Ref = true` if the user explicitly edits the title input) so `sync` and disk saves stay canonical.
   - Filter hoisted leading H1 out of the UI Outline passed to `FloatingOutline` & Left Drawer (keeping canonical `outline` untouched on runtime).

- [ ] **Step 5: Redesign `packages/docs/src/frame/frame.css`**

- Map `:root` variables cleanly with `mount.palette` overrides and sync `--bn-colors-editor-background`, `--bn-colors-editor-text`, `--bn-colors-menu-background`, `--bn-colors-menu-text`, `--bn-colors-hovered-background`, `--bn-colors-border` to host palette.
- Style spacious paper (`max-width: 760px`, bottom padding `max(160px, calc(100px + var(--pi-safe-bottom, 84px)))`), slash menu max-height & bottom clearance (`max-height: min(320px, calc(100vh - 180px))` and safe z-index/spacing above `π` orb), minimal 40px topbar, `⋯` dropdown menu, Left Slide-Over Drawer (`大纲 | 文件`), `FloatingOutline` margin ticks & hover card, `HistoryDrawer`, `DocsHome`, Callout block variants (`note`/`tip`/`warning`/`important`), AI preset chips, Find bar (`.pi-find-bar`, `.pi-find-match`, `.pi-find-match-active`), and Disk Conflict bar.

- [ ] **Step 6: Verify TypeScript compilation and build**

Run: `pnpm --filter @chengzhiyi/pi-docs check && pnpm --filter @chengzhiyi/pi-docs build`
Expected: PASS cleanly with zero TS or Vite/CSP build errors.

- [ ] **Step 7: Commit Task 5**

```bash
git add packages/docs/src/frame/
git commit -m "feat(docs): redesign UI into focused paper canvas, Docs Home, auto-save, and native pi-webapp symbiosis"
```

---

### Task 6: Bundle Trimming, Release Copy Hygiene & Full Chromium CSP E2E Verification

**Files:**
- Modify: `packages/docs/vite.config.mjs`
- Modify: `packages/docs/package.json`
- Modify: `packages/docs/README.md`
- Modify: `packages/docs/test/csp.browser.mjs`

**Interfaces:**
- Consumes: Built `dist/` artifacts and `dist/resources.json` from `packages/docs/scripts/build.mjs`.
- Produces: Lean offline bundle (unused BlockNote emoji locales trimmed), accurate release metadata/README, and comprehensive Chromium CSP E2E test covering every Approach A guarantee and regression guard.

- [ ] **Step 1: Add fail-safe emoji-locale trimmer plugin to `packages/docs/vite.config.mjs`**

In `vite.config.mjs`, add a small Vite plugin (`trimUnusedEmojiLocales`) targeting `@blocknote/core/dist/emoji-data.js` so only `en` and `zh` locale dynamic imports are kept (falling back to `en` for any other key). Verify `dist/assets/` no longer emits unused `ar/de/es/fa/fr/he/hr/is/it/ja/ko/nb/nl/pl/pt/ru/sk/tr/uk/uz/vi` chunks while keeping `blocknoteCspAdapter` intact.

- [ ] **Step 2: Update `packages/docs/package.json` description & `packages/docs/README.md`**

Align `package.json` description/display text and `README.md` with the actual BlockNote-based, distraction-free, `pi-webapp`-native product (auto-save, `π` orb `reportContext`, host palette harmony, Callouts, frontmatter/H1 fidelity, version history, Find, and red/green AI suggestions). Do NOT alter `piWebapp` manifest schema validity or unrelated fields.

- [ ] **Step 3: Upgrade `packages/docs/test/csp.browser.mjs` to test the full Approach A product flow & all Review Focus regressions**

Update mock broker to match `pi-webapp`'s strict `expectedHash` contract, record `reportContext` and `openPanel` RPCs, and assert end-to-end in real Chromium under `HOSTED_FRAME_CSP`:
1. `Docs` Home (`kind: 'workspace'`) renders cleanly with NO left/right rails, shows Workspace Files tree, and clicking RFC template calls `openPanel('editor', docId, title)` while keeping `Docs` Home intact.
2. Mounting the `editor` tab (`kind: 'editor', contentId: 'doc:<id>'`) renders focused paper with both Left Drawer and Right Review Drawer **closed by default**, emits `reportContext` with the docId, and maps `mount.palette`.
3. **P0 Slash-Menu Regression Test:** Focus editor, type `/`, verify `.bn-suggestion-menu` opens, wait `1200ms` (past the sync debounce!), and assert `.bn-suggestion-menu` is **still visible** and text was NOT reset or escaped to `\/`.
4. Select text -> FormattingToolbar -> `Ask AI` preset / `Comment` -> amber highlight appears -> `reportContext` includes selection -> single-comment or batch dispatch sends message -> Agent `doc_patch` auto-opens Review Drawer with red/green decorations -> Accept applies cleanly, auto-resolves linked comment, and auto-closes Review Drawer when empty.
5. Bound `.md` file opens with single unified title (no duplicate `# H1`), edits auto-save cleanly to disk, external disk edit triggers conflict bar, and clicking `覆盖磁盘文件` succeeds via read-then-CAS.
6. Zero CSP violations, zero external network requests, zero console/page errors, and clean `flush` + `dispose`.

- [ ] **Step 4: Run full verification suite**

Run:
```bash
pnpm --filter @chengzhiyi/pi-docs check && \
pnpm --filter @chengzhiyi/pi-docs test && \
pnpm --filter @chengzhiyi/pi-docs build && \
pnpm --filter @chengzhiyi/pi-docs test:csp && \
pnpm pack:check
```
Expected: All 5 gates pass with zero errors, and `dist/` size drops by ~2.5+ MiB from trimmed unused emoji locales.

- [ ] **Step 5: Commit Task 6**

```bash
git add packages/docs/vite.config.mjs packages/docs/package.json packages/docs/README.md packages/docs/test/csp.browser.mjs
git commit -m "chore(docs): trim unused emoji locales, update release docs, and expand CSP browser E2E"
```
