/**
 * Main native-to-pi-webapp Docs workbench shell for @chengzhiyi/pi-docs.
 * Two-mode architecture:
 *  - `workspace` tab (`DocsHome`): calm document library (search, templates, recent docs, workspace `.md` tree)
 *  - `editor` tab: 90% distraction-free centered paper canvas, default-closed drawers,
 *    floating left-margin outline ticks, silent bound auto-save + disk conflict recovery,
 *    live `reportContext` for pi-webapp's floating `π` orb, and auto-collapsing AI Review Drawer.
 */
import { parseHostedFileContentId } from '@chengzhiyi/pi-web-protocol';
import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Code2,
  Copy,
  Download,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  GitPullRequest,
  History,
  MessageSquare,
  MoreHorizontal,
  PanelLeft,
  RefreshCw,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { stripDocAliasPrefix } from '../contract/tools.ts';
import type {
  DocComment,
  DocOutlineItem,
  DocReadPayload,
  DocRecord,
  DocStats,
  DocSuggestion,
  DocSummary,
  TextAnchor,
  WorkspaceFileEntry,
  WorkspaceFilesResult,
} from '../contract/types.ts';
import {
  assembleDocumentMarkdown,
  computeDocStats,
  extractDocumentParts,
  findAnchorRangeInMarkdown,
  markdownToFeishuHtml,
  normalizeMarkdown,
  parseOutline,
} from '../model/markdown.ts';
import {
  parseDocProductionLinks,
  type DocPanelLink,
  type DocProductionImpactSummary,
} from '../model/production-links.ts';
import { buildWorkspaceFileTree, type WorkspaceTreeNode } from '../model/workspace-tree.ts';
import { BlockNoteDocEditor, type BlockNoteDocEditorHandle } from './BlockNoteDocEditor.tsx';
import { DocsHome, type DocTemplateKind } from './DocsHome.tsx';
import { FloatingOutline } from './FloatingOutline.tsx';
import { HistoryDrawer } from './HistoryDrawer.tsx';
import {
  downloadBlob,
  fillHostComposer,
  hostState,
  invokeAction,
  isHosted,
  lifecycle,
  notifyHost,
  openHostPanel,
  reportHostContext,
  reportHostPointerActivity,
  sendHostMessage,
  setHostFlags,
  subscribeHost,
  toggleHostComposer,
} from './host.ts';
import {
  type Locale,
  buildAllCommentsPrompt,
  buildAskAiPrompt,
  buildSingleCommentPrompt,
  getCopy,
} from './i18n.ts';
import { ReviewPanel, type ReviewTab } from './ReviewPanel.tsx';

function buildTemplate(kind: DocTemplateKind, locale: Locale): { title: string; markdown: string } {
  if (locale === 'en') {
    if (kind === 'rfc') {
      return {
        title: 'Technical Design RFC',
        markdown: [
          '# Technical Design RFC',
          '',
          '## Context & Goals',
          '',
          'Summarize the problem being solved, constraints, and non-goals.',
          '',
          '> [!NOTE]',
          '> Keep state atomic, local-first, and human-controlled.',
          '',
          '## Proposed Architecture',
          '',
          '| Component | Responsibility | Risk |',
          '| --- | --- | --- |',
          '| API Layer | Request validation & routing | Low |',
          '| Storage | Atomic persistence & conflict safety | Medium |',
          '',
          '```typescript',
          'export interface PatchResult {',
          '  status: "suggestions_queued";',
          '}',
          '```',
          '',
          '## Rollout Plan',
          '',
          '- [ ] Prototype core data model',
          '- [ ] Add automated integration tests',
          '- [ ] Progressive rollout & check',
        ].join('\n'),
      };
    }
    if (kind === 'prd') {
      return {
        title: 'Product Spec (PRD)',
        markdown: [
          '# Product Spec (PRD)',
          '',
          '## Problem Statement',
          '',
          'Describe the user pain point and target audience.',
          '',
          '> [!TIP]',
          '> Select any passage and click Ask AI or Comment, or press ⌘J anytime.',
          '',
          '## Core User Flows',
          '',
          '1. Entry point & onboarding',
          '2. Primary interaction loop',
          '3. Edge cases & recovery',
          '',
          '## Acceptance Criteria',
          '',
          '- [ ] Flow verified end-to-end',
          '- [ ] Performance and accessibility checks pass',
        ].join('\n'),
      };
    }
    if (kind === 'meeting') {
      return {
        title: 'Meeting Notes',
        markdown: [
          '# Meeting Notes',
          '',
          '## Agenda',
          '',
          '- Review current sprint progress',
          '- Align on open design decisions',
          '',
          '## Decisions',
          '',
          '> [!IMPORTANT]',
          '> Record final decisions and owners clearly here.',
          '',
          '## Action Items',
          '',
          '- [ ] Follow up on open review comments',
          '- [ ] Share summary doc in workspace',
        ].join('\n'),
      };
    }
    return { title: 'Untitled Document', markdown: '' };
  }

  if (kind === 'rfc') {
    return {
      title: '技术方案设计 (RFC)',
      markdown: [
        '# 技术方案设计 (RFC)',
        '',
        '## 背景与目标',
        '',
        '说明要解决的核心问题、约束边界与非目标项。',
        '',
        '> [!NOTE]',
        '> 关键假设：所有状态落盘保持原子写入与本地优先，绝不静默覆盖人工编辑。',
        '',
        '## 核心设计',
        '',
        '| 模块 | 核心职责 | 风险评估 |',
        '| --- | --- | --- |',
        '| 协议层 | 参数校验与路由分发 | 低 |',
        '| 存储层 | 原子写入与并发冲突保护 | 中 |',
        '',
        '```typescript',
        'export interface SuggestionBatch {',
        '  docId: string;',
        '  status: "suggestions_queued";',
        '}',
        '```',
        '',
        '## 落地里程碑',
        '',
        '- [ ] 完成核心数据模型与单元测试',
        '- [ ] 联调人机审阅闭环与集成验收',
        '- [ ] 灰度发布与复盘',
      ].join('\n'),
    };
  }
  if (kind === 'prd') {
    return {
      title: '产品需求文档 (PRD)',
      markdown: [
        '# 产品需求文档 (PRD)',
        '',
        '## 需求背景',
        '',
        '描述目标用户、高频痛点以及本次改动要提升的核心体验。',
        '',
        '> [!TIP]',
        '> 选中任意段落点击「AI 改写」或「批注」，也可以随时按 ⌘J 直接与 AI 讨论当前文档。',
        '',
        '## 核心交互流程',
        '',
        '1. 用户入口与首次引导',
        '2. 核心任务主路径',
        '3. 异常态与兜底恢复',
        '',
        '## 验收清单',
        '',
        '- [ ] 主流程在桌面端与浏览器端均验证通过',
        '- [ ] 关键文案支持中英文切换与深浅色主题',
      ].join('\n'),
    };
  }
  if (kind === 'meeting') {
    return {
      title: '项目周会纪要',
      markdown: [
        '# 项目周会纪要',
        '',
        '## 讨论议题',
        '',
        '- 回顾本周关键交付进展',
        '- 对齐待拍板的方案分歧',
        '',
        '## 关键决议',
        '',
        '> [!IMPORTANT]',
        '> 在此沉淀明确结论与对应负责人。',
        '',
        '## 后续待办 (Action Items)',
        '',
        '- [ ] 跟进文档中的全部待处理批注',
        '- [ ] 本周五前提交阶段性评审稿',
      ].join('\n'),
    };
  }
  return { title: '无标题文档', markdown: '' };
}

function isConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: unknown; reason?: unknown; message?: unknown };
  if (e.status === 409) return true;
  const haystack = `${String(e.reason ?? '')} ${String(e.message ?? '')}`;
  return /conflict|already exists|409/i.test(haystack);
}

export function App() {
  const [mount, setMount] = useState(hostState.mount);
  const [docs, setDocs] = useState<DocSummary[]>([]);
  const [doc, setDoc] = useState<DocRecord | null>(null);
  const [removedActiveDoc, setRemovedActiveDoc] = useState(false);
  const [outline, setOutline] = useState<DocOutlineItem[]>([]);
  const [stats, setStats] = useState<DocStats>({ words: 0, characters: 0, lines: 0, readMinutes: 0 });
  const [titleDraft, setTitleDraft] = useState('');
  const [editorBodySeed, setEditorBodySeed] = useState('');
  const [sourceMode, setSourceMode] = useState(false);
  const [sourceDraft, setSourceDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [showSavingHint, setShowSavingHint] = useState(false);
  const [busy, setBusy] = useState(false);
  const [diskConflict, setDiskConflict] = useState(false);
  const [diskSaveError, setDiskSaveError] = useState<string | null>(null);
  const [fallbackError, setFallbackError] = useState<string | null>(null);
  const [fallbackToast, setFallbackToast] = useState<string | null>(null);

  // Drawers & menus: BOTH sidebars default closed for 90% pure paper focus
  const [leftOpen, setLeftOpen] = useState(false);
  const [leftTab, setLeftTab] = useState<'outline' | 'files'>('outline');
  const [rightOpen, setRightOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [reviewTab, setReviewTab] = useState<ReviewTab>('suggestions');
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [activeSuggestionId, setActiveSuggestionId] = useState<string | null>(null);
  const [selectionAnchor, setSelectionAnchor] = useState<TextAnchor | null>(null);

  // Scroll-spy & floating Find bar
  const [scrolledPastTitle, setScrolledPastTitle] = useState(false);
  const [activeHeadingIndex, setActiveHeadingIndex] = useState(0);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCount, setFindCount] = useState(0);
  const [activeFindIndex, setActiveFindIndex] = useState(0);

  // Modals
  const [openPathModal, setOpenPathModal] = useState(false);
  const [openPathInput, setOpenPathInput] = useState('');
  const [savePathModal, setSavePathModal] = useState(false);
  const [savePathInput, setSavePathInput] = useState('');

  // Workspace files
  const [wsFilesSupported, setWsFilesSupported] = useState(false);
  const [wsFiles, setWsFiles] = useState<WorkspaceFileEntry[]>([]);
  const [wsFilesTruncated, setWsFilesTruncated] = useState(false);
  const [wsFilesLoading, setWsFilesLoading] = useState(false);
  const [wsFilter, setWsFilter] = useState('');
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [prodImpact, setProdImpact] = useState<
    (DocProductionImpactSummary & { manifestLoaded?: boolean; manifestPath?: string | null }) | null
  >(null);

  const locale: Locale = mount?.locale === 'en' ? 'en' : 'zh';
  const theme: 'light' | 'dark' = mount?.theme === 'dark' ? 'dark' : 'light';
  const t = useMemo(() => getCopy(locale), [locale]);
  const isWorkspaceHome = mount?.kind === 'workspace' && (isHosted || !doc);

  const editorRef = useRef<BlockNoteDocEditorHandle | null>(null);
  const scrollContainerRef = useRef<HTMLElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const findInputRef = useRef<HTMLInputElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  // Refs for zero-disruption local sync & roundtrip fidelity
  const docRef = useRef<DocRecord | null>(null);
  const titleDraftRef = useRef('');
  const latestBodyRef = useRef('');
  const frontmatterRef = useRef<string | null>(null);
  const hasLeadingH1Ref = useRef(false);
  const lastLocalMarkdownRef = useRef<string>('');
  const lastLocalTitleRef = useRef<string>('');
  const pendingMarkdownRef = useRef<string | null>(null);
  const pendingTitleRef = useRef<string | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const diskAutoSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savingHintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSyncPromiseRef = useRef<Promise<void> | null>(null);
  const revisionEpochRef = useRef(0);
  const diskConflictRef = useRef(false);

  docRef.current = doc;
  titleDraftRef.current = titleDraft;
  diskConflictRef.current = diskConflict;

  const showNotice = useCallback((msg: string, level: 'info' | 'error' = 'info') => {
    const hostHandlesToasts = Boolean(isHosted && hostState.mount?.hostUi?.notifications);
    if (!hostHandlesToasts) {
      if (level === 'error') {
        setFallbackError(msg);
        setTimeout(() => setFallbackError((cur) => (cur === msg ? null : cur)), 5000);
      } else {
        setFallbackToast(msg);
        setTimeout(() => setFallbackToast((cur) => (cur === msg ? null : cur)), 2800);
      }
    }
    void notifyHost(msg, level);
  }, []);

  const applyServerPayload = useCallback(
    (payload: DocReadPayload, options: { forceContent?: boolean } = {}) => {
      const prev = docRef.current;
      const next = payload.doc;
      setDoc(next);
      setRemovedActiveDoc(false);
      setOutline(payload.outline);
      setStats(payload.stats);

      const switchedDoc = !prev || prev.docId !== next.docId;
      const isExternalContentChange = next.markdown !== lastLocalMarkdownRef.current;
      const shouldReloadContent =
        Boolean(options.forceContent) ||
        switchedDoc ||
        (pendingMarkdownRef.current === null && isExternalContentChange);

      if (switchedDoc || (pendingTitleRef.current === null && next.title !== lastLocalTitleRef.current)) {
        setTitleDraft(next.title);
        titleDraftRef.current = next.title;
        lastLocalTitleRef.current = next.title;
      }

      if (shouldReloadContent) {
        const parts = extractDocumentParts(next.markdown);
        frontmatterRef.current = parts.frontmatter;
        hasLeadingH1Ref.current = parts.leadingH1 !== null;
        latestBodyRef.current = parts.body;
        lastLocalMarkdownRef.current = next.markdown;
        setEditorBodySeed(parts.body);
        setSourceDraft(next.markdown);
        if (!switchedDoc) {
          editorRef.current?.loadMarkdown(parts.body);
        }
      }

      const prevPending = prev?.suggestions.filter((s) => s.status === 'pending').length ?? 0;
      const nextPending = next.suggestions.filter((s) => s.status === 'pending').length;
      if (nextPending > prevPending) {
        setHistoryOpen(false);
        setRightOpen(true);
        setReviewTab('suggestions');
      }
    },
    [],
  );

  const refreshDocList = useCallback(async () => {
    if (!isHosted) return;
    try {
      const res = await invokeAction<{ docs: DocSummary[] }>('list');
      setDocs(res.docs ?? []);
    } catch {
      // Non-fatal sidebar list refresh
    }
  }, []);

  const refreshWorkspaceFiles = useCallback(async () => {
    if (!isHosted) return;
    setWsFilesLoading(true);
    try {
      const res = await invokeAction<WorkspaceFilesResult>('list_workspace_files', {
        maxDepth: 4,
        maxEntries: 500,
      });
      setWsFilesSupported(Boolean(res?.supported));
      setWsFiles(Array.isArray(res?.entries) ? res.entries : []);
      setWsFilesTruncated(Boolean(res?.truncated));
    } catch {
      setWsFilesSupported(false);
      setWsFiles([]);
      setWsFilesTruncated(false);
    } finally {
      setWsFilesLoading(false);
    }
  }, []);

  const autoCommitBoundDisk = useCallback(async () => {
    const current = docRef.current;
    if (!current || !current.path || diskConflictRef.current) return;
    if (pendingMarkdownRef.current !== null || pendingTitleRef.current !== null) return;
    if (current.savedRev === current.rev) return;
    try {
      const res = await invokeAction<DocReadPayload & { saved?: { path: string } }>('save', {
        docId: current.docId,
        path: current.path,
      });
      setDiskConflict(false);
      setDiskSaveError(null);
      applyServerPayload(res, { forceContent: false });
      await refreshDocList();
    } catch (err) {
      if (isConflictError(err)) {
        setDiskConflict(true);
        setDiskSaveError(null);
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        setDiskSaveError(msg);
        showNotice(msg, 'error');
      }
    }
  }, [applyServerPayload, refreshDocList, showNotice]);

  const scheduleDiskAutoSave = useCallback(() => {
    if (diskAutoSaveTimerRef.current) clearTimeout(diskAutoSaveTimerRef.current);
    const current = docRef.current;
    if (!current?.path || diskConflictRef.current) return;
    diskAutoSaveTimerRef.current = setTimeout(() => {
      diskAutoSaveTimerRef.current = null;
      void autoCommitBoundDisk();
    }, 1800);
  }, [autoCommitBoundDisk]);

  const flushSyncNow = useCallback(async () => {
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    if (activeSyncPromiseRef.current) {
      await activeSyncPromiseRef.current;
    }
    const currentDoc = docRef.current;
    const mdToSync = pendingMarkdownRef.current;
    const titleToSync = pendingTitleRef.current;
    if (!currentDoc || (mdToSync === null && titleToSync === null)) {
      await setHostFlags({ dirty: false, busy: false });
      return;
    }

    const epoch = revisionEpochRef.current;
    const work = (async () => {
      savingHintTimerRef.current = setTimeout(() => setShowSavingHint(true), 800);
      await setHostFlags({ busy: true });
      try {
        const syncedMd = mdToSync ?? currentDoc.markdown;
        const syncedTitle = titleToSync ?? currentDoc.title;
        lastLocalMarkdownRef.current = syncedMd;
        lastLocalTitleRef.current = syncedTitle;
        const payload = await invokeAction<DocReadPayload>('sync', {
          docId: currentDoc.docId,
          markdown: syncedMd,
          title: syncedTitle,
        });
        if (revisionEpochRef.current !== epoch) return;
        if (pendingMarkdownRef.current === mdToSync) pendingMarkdownRef.current = null;
        if (pendingTitleRef.current === titleToSync) pendingTitleRef.current = null;
        applyServerPayload(payload, { forceContent: false });
        await refreshDocList();
        scheduleDiskAutoSave();
      } catch (err) {
        if (revisionEpochRef.current !== epoch) return;
        showNotice(err instanceof Error ? err.message : String(err), 'error');
        throw err;
      } finally {
        if (savingHintTimerRef.current) {
          clearTimeout(savingHintTimerRef.current);
          savingHintTimerRef.current = null;
        }
        setShowSavingHint(false);
        const stillDirty = pendingMarkdownRef.current !== null || pendingTitleRef.current !== null;
        await setHostFlags({ dirty: stillDirty, busy: false });
      }
    })();

    activeSyncPromiseRef.current = work;
    try {
      await work;
    } finally {
      if (activeSyncPromiseRef.current === work) {
        activeSyncPromiseRef.current = null;
      }
    }
  }, [applyServerPayload, refreshDocList, scheduleDiskAutoSave, showNotice]);

  const scheduleSync = useCallback(
    (delayMs = 900) => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      syncTimerRef.current = setTimeout(() => {
        syncTimerRef.current = null;
        // Protect IME composition & open `/` slash menu from any sync churn
        if (editorRef.current?.isBusyTyping()) {
          scheduleSync(500);
          return;
        }
        void flushSyncNow().catch(() => undefined);
      }, delayMs);
    },
    [flushSyncNow],
  );

  const loadDocument = useCallback(
    async (rawDocId: string) => {
      const docId = stripDocAliasPrefix(rawDocId);
      if (!docId) return;
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      if (diskAutoSaveTimerRef.current) {
        clearTimeout(diskAutoSaveTimerRef.current);
        diskAutoSaveTimerRef.current = null;
      }
      setLoading(true);
      setDiskConflict(false);
      setDiskSaveError(null);
      setRemovedActiveDoc(false);
      setActiveHeadingIndex(0);
      setScrolledPastTitle(false);
      setSelectionAnchor(null);
      try {
        const payload = await invokeAction<DocReadPayload>('get', { docId });
        pendingMarkdownRef.current = null;
        pendingTitleRef.current = null;
        await setHostFlags({ dirty: false, busy: false });
        applyServerPayload(payload, { forceContent: true });
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setLoading(false);
      }
    },
    [applyServerPayload, showNotice],
  );

  // Host lifecycle hooks (flush, freeze, restore, dispose)
  useEffect(() => {
    const unsub = subscribeHost(() => {
      setMount(hostState.mount ? { ...hostState.mount } : null);
    });
    lifecycle.flush = async () => {
      await flushSyncNow();
      if (diskAutoSaveTimerRef.current) {
        clearTimeout(diskAutoSaveTimerRef.current);
        diskAutoSaveTimerRef.current = null;
        await autoCommitBoundDisk();
      }
    };
    lifecycle.freeze = async () => {
      await flushSyncNow();
      if (diskAutoSaveTimerRef.current) {
        clearTimeout(diskAutoSaveTimerRef.current);
        diskAutoSaveTimerRef.current = null;
        await autoCommitBoundDisk();
      }
    };
    lifecycle.restore = async () => {
      if (docRef.current) {
        await loadDocument(docRef.current.docId);
      }
    };
    lifecycle.onRevisionChanged = async (event) => {
      const current = docRef.current;
      if (!current || event.forceReload === false) return;
      const fileMatch = event.entityId.startsWith('file:') && current.path === event.entityId.slice('file:'.length);
      if (event.entityId === current.docId || fileMatch) {
        revisionEpochRef.current += 1;
        if (syncTimerRef.current) {
          clearTimeout(syncTimerRef.current);
          syncTimerRef.current = null;
        }
        if (diskAutoSaveTimerRef.current) {
          clearTimeout(diskAutoSaveTimerRef.current);
          diskAutoSaveTimerRef.current = null;
        }
        pendingMarkdownRef.current = null;
        pendingTitleRef.current = null;
        if (activeSyncPromiseRef.current) {
          await activeSyncPromiseRef.current.catch(() => undefined);
        }
        await loadDocument(current.docId);
      }
    };
    lifecycle.dispose = async () => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      if (diskAutoSaveTimerRef.current) clearTimeout(diskAutoSaveTimerRef.current);
      if (savingHintTimerRef.current) clearTimeout(savingHintTimerRef.current);
      void reportHostContext(null);
    };
    return () => {
      unsub();
    };
  }, [autoCommitBoundDisk, flushSyncNow, loadDocument]);

  // Report live document & selection context to pi-webapp's floating `π` orb
  useEffect(() => {
    if (!isHosted) return;
    if (isWorkspaceHome || !doc || removedActiveDoc) {
      void reportHostContext(null);
      return;
    }
    const title = titleDraft || doc.title;
    const pathPart = doc.path ? `, path: ${doc.path}` : '';
    if (selectionAnchor?.quote) {
      const snippet = selectionAnchor.quote.slice(0, 42);
      const ellipsis = selectionAnchor.quote.length > 42 ? '…' : '';
      const beforePart = selectionAnchor.before ? ` (before: "${selectionAnchor.before}")` : '';
      const afterPart = selectionAnchor.after ? ` (after: "${selectionAnchor.after}")` : '';
      void reportHostContext({
        detail: `${title} · “${snippet}${ellipsis}”`,
        reference: `Docs "${title}" (docId: ${doc.docId}${pathPart}). Selected passage: "${selectionAnchor.quote}"${beforePart}${afterPart}. Use doc_read(docId="${doc.docId}") if more context is needed and doc_patch to propose red/green suggestions.`,
        entityId: doc.docId,
      });
    } else {
      void reportHostContext({
        detail: doc.path ? `${title} · ${doc.path}` : title,
        reference: `Docs "${title}" (docId: ${doc.docId}${pathPart}). Call doc_read(docId="${doc.docId}") to read this document and doc_patch to propose red/green suggestions.`,
        entityId: doc.docId,
      });
    }
  }, [doc?.docId, doc?.path, doc?.title, isWorkspaceHome, removedActiveDoc, selectionAnchor, titleDraft]);

  // Mount bootstrap
  useEffect(() => {
    if (!mount) return;
    let cancelled = false;
    void (async () => {
      setLoading(true);
      await Promise.all([refreshDocList(), refreshWorkspaceFiles()]);
      if (cancelled) return;
      const targetFilePath =
        mount.kind === 'editor'
          ? typeof mount.filePath === 'string' && mount.filePath.trim()
            ? mount.filePath.trim()
            : parseHostedFileContentId(mount.contentId)
          : null;
      if (targetFilePath) {
        if (syncTimerRef.current) {
          clearTimeout(syncTimerRef.current);
          syncTimerRef.current = null;
        }
        if (diskAutoSaveTimerRef.current) {
          clearTimeout(diskAutoSaveTimerRef.current);
          diskAutoSaveTimerRef.current = null;
        }
        setDiskConflict(false);
        setDiskSaveError(null);
        setRemovedActiveDoc(false);
        setActiveHeadingIndex(0);
        setScrolledPastTitle(false);
        setSelectionAnchor(null);
        try {
          const payload = await invokeAction<DocReadPayload>('open', { path: targetFilePath });
          if (cancelled) return;
          pendingMarkdownRef.current = null;
          pendingTitleRef.current = null;
          await setHostFlags({ dirty: false, busy: false });
          applyServerPayload(payload, { forceContent: true });
          await refreshDocList();
        } catch (err) {
          if (!cancelled) showNotice(err instanceof Error ? err.message : String(err), 'error');
        } finally {
          if (!cancelled) setLoading(false);
        }
        return;
      }
      const targetDocId = mount.kind === 'editor' && mount.contentId ? stripDocAliasPrefix(mount.contentId) : '';
      if (targetDocId) {
        await loadDocument(targetDocId);
      } else {
        setDoc(null);
        setLoading(false);
        await setHostFlags({ dirty: false, busy: false });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mount?.kind, mount?.contentId, mount?.filePath, applyServerPayload, loadDocument, refreshDocList, refreshWorkspaceFiles, showNotice]);

  // Live polling so Agent doc_patch & doc_comment_reply pop in without interrupting typing
  useEffect(() => {
    if (!isHosted || !doc?.docId || isWorkspaceHome) return;
    const timer = setInterval(() => {
      if (document.hidden || hostState.frozen) return;
      if (
        pendingMarkdownRef.current !== null ||
        pendingTitleRef.current !== null ||
        activeSyncPromiseRef.current ||
        editorRef.current?.isBusyTyping()
      ) {
        return;
      }
      const targetId = docRef.current?.docId;
      if (!targetId) return;
      void invokeAction<DocReadPayload>('get', { docId: targetId })
        .then((payload) => {
          const cur = docRef.current;
          if (!cur || cur.docId !== payload.doc.docId) return;
          if (pendingMarkdownRef.current !== null || pendingTitleRef.current !== null) return;
          if (
            payload.doc.rev !== cur.rev ||
            payload.doc.updatedAt !== cur.updatedAt ||
            payload.doc.suggestions.length !== cur.suggestions.length ||
            payload.doc.comments.length !== cur.comments.length
          ) {
            const externalMdChanged = payload.doc.markdown !== lastLocalMarkdownRef.current;
            applyServerPayload(payload, { forceContent: externalMdChanged });
            void refreshDocList();
          }
        })
        .catch(() => undefined);
    }, 2500);
    return () => clearInterval(timer);
  }, [doc?.docId, isWorkspaceHome, applyServerPayload, refreshDocList]);

  // Close `⋯` overflow menu on outside click
  useEffect(() => {
    if (!moreMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (!moreMenuRef.current?.contains(e.target as Node)) setMoreMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [moreMenuOpen]);

  const handleSaveWorkspace = useCallback(
    async (explicitPath?: string, opts: { force?: boolean } = {}) => {
      const current = docRef.current;
      if (!current) return;
      await flushSyncNow();
      const targetPath = explicitPath ?? current.path;
      if (!targetPath) {
        const stem = (titleDraftRef.current || current.title)
          .replace(/[^\w\u4e00-\u9fff-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 48);
        setSavePathInput(`docs/${stem || current.docId}.md`);
        setSavePathModal(true);
        return;
      }
      setBusy(true);
      try {
        const res = await invokeAction<DocReadPayload & { saved?: { path: string } }>('save', {
          docId: current.docId,
          path: targetPath,
          ...(opts.force ? { force: true } : {}),
        });
        setSavePathModal(false);
        setDiskConflict(false);
        setDiskSaveError(null);
        applyServerPayload(res, { forceContent: false });
        await Promise.all([refreshDocList(), refreshWorkspaceFiles()]);
        showNotice(opts.force ? t.overwroteDisk : `${t.saved}: ${res.saved?.path ?? targetPath}`);
      } catch (err) {
        if (isConflictError(err)) {
          setDiskConflict(true);
          showNotice(t.diskConflictMsg(targetPath), 'error');
        } else {
          showNotice(err instanceof Error ? err.message : String(err), 'error');
        }
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, flushSyncNow, refreshDocList, refreshWorkspaceFiles, showNotice, t],
  );

  // Global keyboard shortcuts & host pointer/composer forwarding
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (isHosted && mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        void toggleHostComposer();
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's' && docRef.current && !isWorkspaceHome) {
        e.preventDefault();
        void handleSaveWorkspace();
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && e.key === '\\' && docRef.current && !isWorkspaceHome) {
        e.preventDefault();
        setLeftOpen((v) => !v);
        return;
      }
      if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f' && docRef.current && !isWorkspaceHome) {
        e.preventDefault();
        setFindOpen(true);
        setTimeout(() => findInputRef.current?.focus(), 0);
        return;
      }
      if (e.key === 'Escape') {
        if (moreMenuOpen) setMoreMenuOpen(false);
        else if (findOpen) {
          setFindOpen(false);
          setFindQuery('');
        } else if (openPathModal) setOpenPathModal(false);
        else if (savePathModal) setSavePathModal(false);
        else if (historyOpen) setHistoryOpen(false);
        else if (leftOpen) setLeftOpen(false);
      }
    };
    const onClick = () => {
      if (isHosted) void reportHostPointerActivity();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('click', onClick, true);
    };
  }, [findOpen, handleSaveWorkspace, historyOpen, isWorkspaceHome, leftOpen, moreMenuOpen, openPathModal, savePathModal]);

  const commitCanonicalDraft = useCallback(
    (canonicalMd: string) => {
      pendingMarkdownRef.current = canonicalMd;
      lastLocalMarkdownRef.current = canonicalMd;
      setSourceDraft(canonicalMd);
      setOutline(parseOutline(canonicalMd));
      setStats(computeDocStats(canonicalMd));
      void setHostFlags({ dirty: true });
      scheduleSync();
    },
    [scheduleSync],
  );

  const handleBodyMarkdownChange = useCallback(
    (bodyMd: string) => {
      if (!docRef.current) return;
      latestBodyRef.current = bodyMd;
      const canonical = assembleDocumentMarkdown({
        frontmatter: frontmatterRef.current,
        title: titleDraftRef.current,
        hasLeadingH1: hasLeadingH1Ref.current,
        body: bodyMd,
      });
      commitCanonicalDraft(canonical);
    },
    [commitCanonicalDraft],
  );

  const handleTitleChange = useCallback(
    (nextTitle: string) => {
      if (!docRef.current) return;
      setTitleDraft(nextTitle);
      titleDraftRef.current = nextTitle;
      pendingTitleRef.current = nextTitle;
      lastLocalTitleRef.current = nextTitle;

      const trimmed = nextTitle.trim();
      const isDefaultUntitled = trimmed === '无标题文档' || trimmed === 'Untitled Document';
      if (trimmed && (!isDefaultUntitled || latestBodyRef.current.trim().length > 0)) {
        hasLeadingH1Ref.current = true;
      }

      const canonical = assembleDocumentMarkdown({
        frontmatter: frontmatterRef.current,
        title: nextTitle,
        hasLeadingH1: hasLeadingH1Ref.current,
        body: latestBodyRef.current,
      });
      commitCanonicalDraft(canonical);
    },
    [commitCanonicalDraft],
  );

  const handleSourceMarkdownChange = useCallback(
    (rawMd: string) => {
      if (!docRef.current) return;
      const normalized = normalizeMarkdown(rawMd);
      const parts = extractDocumentParts(normalized);
      frontmatterRef.current = parts.frontmatter;
      hasLeadingH1Ref.current = parts.leadingH1 !== null;
      latestBodyRef.current = parts.body;
      if (parts.leadingH1) {
        setTitleDraft(parts.leadingH1);
        titleDraftRef.current = parts.leadingH1;
        pendingTitleRef.current = parts.leadingH1;
        lastLocalTitleRef.current = parts.leadingH1;
      }
      setSourceDraft(rawMd);
      pendingMarkdownRef.current = normalized;
      lastLocalMarkdownRef.current = normalized;
      setOutline(parseOutline(normalized));
      setStats(computeDocStats(normalized));
      void setHostFlags({ dirty: true });
      scheduleSync();
    },
    [scheduleSync],
  );

  const handleCreateDoc = useCallback(
    async (template: DocTemplateKind = 'blank') => {
      await flushSyncNow();
      setBusy(true);
      try {
        const tpl = buildTemplate(template, locale);
        const payload = await invokeAction<DocReadPayload>('create', {
          title: tpl.title,
          markdown: tpl.markdown,
        });
        await refreshDocList();
        if (isHosted) {
          // Strict 1-to-1 host tab ownership: open a dedicated editor tab, never dual-load into stale tabs
          void openHostPanel('editor', payload.doc.docId, payload.doc.title).catch((err) => {
            showNotice(err instanceof Error ? err.message : String(err), 'error');
          });
        } else {
          applyServerPayload(payload, { forceContent: true });
        }
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, flushSyncNow, locale, refreshDocList, showNotice],
  );

  const handleOpenExistingDoc = useCallback(
    async (summary: DocSummary) => {
      await flushSyncNow();
      if (isHosted) {
        setLeftOpen(false);
        await openHostPanel('editor', summary.docId, summary.title).catch((err) => {
          showNotice(err instanceof Error ? err.message : String(err), 'error');
        });
      } else {
        setLeftOpen(false);
        await loadDocument(summary.docId);
      }
    },
    [flushSyncNow, loadDocument, showNotice],
  );

  const openWorkspacePath = useCallback(
    async (rawPath: string) => {
      const p = rawPath.trim();
      if (!p) return;
      await flushSyncNow();
      setBusy(true);
      try {
        const payload = await invokeAction<DocReadPayload>('open', { path: p });
        setOpenPathModal(false);
        setOpenPathInput('');
        setLeftOpen(false);
        await refreshDocList();
        if (isHosted) {
          await openHostPanel('editor', payload.doc.docId, payload.doc.title).catch(() => undefined);
        } else {
          applyServerPayload(payload, { forceContent: true });
        }
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, flushSyncNow, refreshDocList, showNotice],
  );

  const handleDeleteDoc = useCallback(
    async (docId: string) => {
      setBusy(true);
      if (docRef.current?.docId === docId) {
        if (syncTimerRef.current) {
          clearTimeout(syncTimerRef.current);
          syncTimerRef.current = null;
        }
        if (diskAutoSaveTimerRef.current) {
          clearTimeout(diskAutoSaveTimerRef.current);
          diskAutoSaveTimerRef.current = null;
        }
        pendingMarkdownRef.current = null;
        pendingTitleRef.current = null;
      }
      try {
        const res = await invokeAction<{ deleted: boolean; docs: DocSummary[] }>('delete', { docId });
        setDocs(res.docs ?? []);
        if (docRef.current?.docId === docId) {
          setDoc(null);
          setRemovedActiveDoc(true);
          setDiskConflict(false);
          setDiskSaveError(null);
          setRightOpen(false);
          setHistoryOpen(false);
          setLeftOpen(false);
          await setHostFlags({ dirty: false, busy: false });
          void reportHostContext(null);
        }
        showNotice(t.removedDocToast);
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [showNotice, t.removedDocToast],
  );

  const handleReloadFromDisk = useCallback(async () => {
    const current = docRef.current;
    if (!current) return;
    setBusy(true);
    try {
      pendingMarkdownRef.current = null;
      pendingTitleRef.current = null;
      const payload = await invokeAction<DocReadPayload>('reload_disk', { docId: current.docId });
      setDiskConflict(false);
      await setHostFlags({ dirty: false, busy: false });
      applyServerPayload(payload, { forceContent: true });
      await refreshDocList();
      showNotice(t.reloadedDisk);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusy(false);
    }
  }, [applyServerPayload, refreshDocList, showNotice, t.reloadedDisk]);

  const handleCopyFeishuRich = useCallback(async () => {
    const current = docRef.current;
    if (!current) return;
    const md = pendingMarkdownRef.current ?? current.markdown;
    const parts = extractDocumentParts(md);
    const html = markdownToFeishuHtml(parts.body, titleDraftRef.current || current.title);
    try {
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob([md], { type: 'text/plain' }),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(md);
      }
      showNotice(t.copiedFeishu);
    } catch {
      try {
        await navigator.clipboard.writeText(md);
        showNotice(t.copiedFeishu);
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      }
    }
  }, [showNotice, t.copiedFeishu]);

  const handleExport = useCallback(async (format: 'md' | 'html') => {
    const current = docRef.current;
    if (!current) return;
    const md = pendingMarkdownRef.current ?? current.markdown;
    const title = titleDraftRef.current || current.title;
    const stem = title.replace(/[^\w\u4e00-\u9fff-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50) || current.docId;
    if (format === 'md') {
      await downloadBlob(new Blob([`${normalizeMarkdown(md)}\n`], { type: 'text/markdown;charset=utf-8' }), `${stem}.md`);
    } else {
      const parts = extractDocumentParts(md);
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>${stem}</title></head><body style="max-width:780px;margin:40px auto;padding:0 24px;">${markdownToFeishuHtml(parts.body, title)}</body></html>`;
      await downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), `${stem}.html`);
    }
  }, []);

  const handleRestoreSnapshot = useCallback(
    async (targetRev: number) => {
      const current = docRef.current;
      if (!current) return;
      await flushSyncNow();
      setBusy(true);
      try {
        const payload = await invokeAction<DocReadPayload>('revert', { docId: current.docId, targetRev });
        applyServerPayload(payload, { forceContent: true });
        await refreshDocList();
        scheduleDiskAutoSave();
        setHistoryOpen(false);
        showNotice(t.reverted);
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, flushSyncNow, refreshDocList, scheduleDiskAutoSave, showNotice, t.reverted],
  );

  const handleAddComment = useCallback(
    async (anchor: TextAnchor, text: string) => {
      const current = docRef.current;
      if (!current) return;
      await flushSyncNow();
      setBusy(true);
      try {
        const payload = await invokeAction<DocReadPayload & { comment?: { id: string } }>('add_comment', {
          docId: current.docId,
          anchor,
          text,
        });
        applyServerPayload(payload, { forceContent: false });
        setHistoryOpen(false);
        setRightOpen(true);
        setReviewTab('comments');
        if (payload.comment?.id) setActiveCommentId(payload.comment.id);
        await refreshDocList();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, flushSyncNow, refreshDocList, showNotice],
  );

  const dispatchPromptToHost = useCallback(
    async (prompt: string) => {
      try {
        await sendHostMessage(prompt);
        showNotice(t.dispatchSuccess);
      } catch {
        await fillHostComposer(prompt).catch(() => undefined);
      }
    },
    [showNotice, t.dispatchSuccess],
  );

  const handleAskAiOnSelection = useCallback(
    async (anchor: TextAnchor, instruction: string) => {
      const current = docRef.current;
      if (!current) return;
      await flushSyncNow();
      const latest = docRef.current ?? current;
      const prompt = buildAskAiPrompt(locale, latest, anchor, instruction);
      await dispatchPromptToHost(prompt);
    },
    [dispatchPromptToHost, flushSyncNow, locale],
  );

  const handleDispatchSingleCommentToAi = useCallback(
    async (comment: DocComment) => {
      const current = docRef.current;
      if (!current) return;
      await flushSyncNow();
      const latest = docRef.current ?? current;
      const prompt = buildSingleCommentPrompt(locale, latest, comment);
      await dispatchPromptToHost(prompt);
    },
    [dispatchPromptToHost, flushSyncNow, locale],
  );

  const handleDispatchAllCommentsToAi = useCallback(async () => {
    const current = docRef.current;
    if (!current) return;
    await flushSyncNow();
    const latest = docRef.current ?? current;
    const openComments = latest.comments.filter((c) => c.status === 'open');
    if (!openComments.length) return;
    const prompt = buildAllCommentsPrompt(locale, latest, openComments);
    await dispatchPromptToHost(prompt);
  }, [dispatchPromptToHost, flushSyncNow, locale]);

  const handleReproposeStaleSuggestion = useCallback(
    async (sug: DocSuggestion) => {
      const current = docRef.current;
      if (!current) return;
      await flushSyncNow();
      const latest = docRef.current ?? current;
      const reason = sug.reason || (locale === 'en' ? 'Re-apply this revision onto the latest text' : '请结合最新正文重新提出此条修订建议');
      const prompt = buildAskAiPrompt(locale, latest, sug.anchor, reason);
      await dispatchPromptToHost(prompt);
    },
    [dispatchPromptToHost, flushSyncNow, locale],
  );

  const handleResolveSuggestion = useCallback(
    async (decision: 'accept' | 'reject' | 'accept_all' | 'reject_all', suggestionId?: string) => {
      const current = docRef.current;
      if (!current) return;
      await flushSyncNow();
      setBusy(true);
      try {
        const res = await invokeAction<DocReadPayload & { failed?: Array<{ message: string }> }>('resolve_suggestion', {
          docId: current.docId,
          decision,
          ...(suggestionId ? { suggestionId } : {}),
        });
        applyServerPayload(res, { forceContent: decision === 'accept' || decision === 'accept_all' });
        await refreshDocList();
        if (decision === 'accept' || decision === 'accept_all') {
          scheduleDiskAutoSave();
        }
        if (res.failed?.length) {
          showNotice(res.failed[0]!.message, 'error');
        } else {
          const remainingSugs = res.doc.suggestions.filter((s) => s.status === 'pending').length;
          const remainingCmts = res.doc.comments.filter((c) => c.status === 'open').length;
          if (remainingSugs === 0) {
            showNotice(t.allSuggestionsResolved);
            if (remainingCmts === 0) {
              setRightOpen(false);
            }
          }
        }
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, flushSyncNow, refreshDocList, scheduleDiskAutoSave, showNotice, t.allSuggestionsResolved],
  );

  const handleReplyComment = useCallback(
    async (commentId: string, text: string) => {
      const current = docRef.current;
      if (!current) return;
      setBusy(true);
      try {
        const payload = await invokeAction<DocReadPayload>('reply_comment', {
          docId: current.docId,
          commentId,
          text,
        });
        applyServerPayload(payload, { forceContent: false });
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, showNotice],
  );

  const handleToggleResolveComment = useCallback(
    async (commentId: string) => {
      const current = docRef.current;
      if (!current) return;
      setBusy(true);
      try {
        const payload = await invokeAction<DocReadPayload>('resolve_comment', {
          docId: current.docId,
          commentId,
        });
        applyServerPayload(payload, { forceContent: false });
        await refreshDocList();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, refreshDocList, showNotice],
  );

  const handleDeleteComment = useCallback(
    async (commentId: string) => {
      const current = docRef.current;
      if (!current) return;
      setBusy(true);
      try {
        const payload = await invokeAction<DocReadPayload>('delete_comment', {
          docId: current.docId,
          commentId,
        });
        applyServerPayload(payload, { forceContent: false });
        await refreshDocList();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, refreshDocList, showNotice],
  );

  const handleToggleSourceMode = (nextSource: boolean) => {
    if (nextSource === sourceMode) return;
    if (nextSource) {
      setSourceDraft(pendingMarkdownRef.current ?? doc?.markdown ?? '');
    } else {
      const parts = extractDocumentParts(sourceDraft);
      frontmatterRef.current = parts.frontmatter;
      hasLeadingH1Ref.current = parts.leadingH1 !== null;
      latestBodyRef.current = parts.body;
      setEditorBodySeed(parts.body);
      editorRef.current?.loadMarkdown(parts.body);
    }
    setSourceMode(nextSource);
    setMoreMenuOpen(false);
  };

  // UI Outline omits hoisted leading document title H1 so TOC stays clean
  const uiOutline = useMemo(() => {
    if (hasLeadingH1Ref.current && outline.length > 0 && outline[0]!.level === 1) {
      return outline.slice(1);
    }
    return outline;
  }, [outline, doc?.markdown]);

  // Track scrolled-past-title & active heading index (query BlockNote's single heading container per heading)
  const handleCanvasScroll = useCallback(() => {
    const scroller = scrollContainerRef.current;
    if (!scroller) return;
    setScrolledPastTitle(scroller.scrollTop > 76);
    const headings = scroller.querySelectorAll('.bn-editor [data-content-type="heading"]');
    if (!headings.length) return;
    const topThreshold = scroller.getBoundingClientRect().top + 110;
    let active = 0;
    headings.forEach((el, idx) => {
      if (el.getBoundingClientRect().top <= topThreshold) {
        active = idx;
      }
    });
    setActiveHeadingIndex(active);
  }, []);

  const stepFindMatch = useCallback(
    (delta: number) => {
      if (findCount === 0) return;
      const next = (activeFindIndex + delta + findCount) % findCount;
      setActiveFindIndex(next);
      editorRef.current?.scrollToFindMatch(next);
    },
    [activeFindIndex, findCount],
  );

  const pendingSuggestionCount = doc?.suggestions.filter((s) => s.status === 'pending').length ?? 0;
  const openCommentCount = doc?.comments.filter((c) => c.status === 'open').length ?? 0;
  const hasUnboundContent = Boolean(doc && !doc.path && (stats.words > 0 || (titleDraft && titleDraft !== t.untitled)));

  // Cross-plugin production link detection & exact canonical Markdown stale-anchor detection
  const activeMarkdown = sourceMode ? sourceDraft : (pendingMarkdownRef.current ?? doc?.markdown ?? '');

  const { staleSuggestionIds, staleCommentIds } = useMemo(() => {
    const staleSugs = new Set<string>();
    const staleCmts = new Set<string>();
    if (!doc || !rightOpen) return { staleSuggestionIds: staleSugs, staleCommentIds: staleCmts };
    for (const s of doc.suggestions) {
      if (s.status === 'pending' && s.op !== 'append') {
        const res = findAnchorRangeInMarkdown(activeMarkdown, s.anchor);
        if ('error' in res) staleSugs.add(s.id);
      }
    }
    for (const c of doc.comments) {
      if (c.status === 'open') {
        const res = findAnchorRangeInMarkdown(activeMarkdown, c.anchor);
        if ('error' in res) staleCmts.add(c.id);
      }
    }
    return { staleSuggestionIds: staleSugs, staleCommentIds: staleCmts };
  }, [doc, rightOpen, activeMarkdown]);

  const localProdLinks = useMemo(() => parseDocProductionLinks(activeMarkdown), [activeMarkdown]);

  useEffect(() => {
    if (!isHosted || !doc?.docId || !localProdLinks.hasLinks || isWorkspaceHome) {
      setProdImpact(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void invokeAction<DocProductionImpactSummary & { manifestLoaded?: boolean; manifestPath?: string | null }>(
        'production_links',
        { docId: doc.docId, markdown: activeMarkdown },
      )
        .then((res) => {
          if (!cancelled) setProdImpact(res);
        })
        .catch(() => {
          if (!cancelled) setProdImpact(null);
        });
    }, 350);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [doc?.docId, doc?.rev, activeMarkdown, localProdLinks.hasLinks, isWorkspaceHome]);

  const effectivePanelLinks: DocPanelLink[] = prodImpact?.panelLinks?.length ? prodImpact.panelLinks : localProdLinks.panelLinks;

  const handleOpenProductionPanel = useCallback(
    async (link: DocPanelLink) => {
      await flushSyncNow();
      try {
        await openHostPanel(link.panelKind, link.contentId, link.label);
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      }
    },
    [flushSyncNow, showNotice],
  );

  const handleDispatchProductionImpact = useCallback(async () => {
    if (!doc || !prodImpact?.impact) return;
    await flushSyncNow();
    const imp = prodImpact.impact;
    const summaryLines = [
      locale === 'en'
        ? `Incremental production update requested from doc "${doc.title}" (doc:${doc.docId}, manifest: ${prodImpact.manifestPath ?? 'production.json'}):`
        : `来自文档「${doc.title}」(doc:${doc.docId}, 清单: ${prodImpact.manifestPath ?? 'production.json'}) 的增量制作更新：`,
      `- Changed lines: ${prodImpact.changedLineIds.join(', ') || '(none)'}`,
      `- Affected shots: ${imp.affectedShotIds.join(', ') || '(none)'}`,
      `- Affected audio: ${imp.affectedAudioIds.join(', ') || '(none)'}`,
      `- Affected 3D scenes: ${imp.affectedSceneIds.join(', ') || '(none)'}`,
      ...(imp.humanLockedSkipped.length
        ? [`- Protected human-locked items (DO NOT overwrite): ${imp.humanLockedSkipped.map((s) => `${s.kind}:${s.id}`).join(', ')}`]
        : []),
    ];
    const prompt = summaryLines.join('\n');
    try {
      await fillHostComposer(prompt);
    } catch {
      await sendHostMessage(prompt).catch(() => undefined);
    }
  }, [doc, flushSyncNow, locale, prodImpact]);

  const visibleSidebarDocs = useMemo(() => docs.filter((d) => !d.isBlankDraft || d.docId === doc?.docId), [docs, doc?.docId]);
  const wsTree = useMemo(() => buildWorkspaceFileTree(wsFiles, wsFilter), [wsFiles, wsFilter]);

  const renderDrawerTree = (nodes: WorkspaceTreeNode[], depth = 0) =>
    nodes.map((node) => {
      if (node.kind === 'dir') {
        const isCollapsed = !wsFilter.trim() && !!collapsedFolders[node.path];
        return (
          <div key={`dir:${node.path}`} className="pi-ws-group">
            <button
              type="button"
              className="pi-ws-folder-row"
              data-testid="ws-folder-row"
              data-path={node.path}
              style={{ paddingLeft: 6 + depth * 12 }}
              onClick={() =>
                setCollapsedFolders((prev) => ({
                  ...prev,
                  [node.path]: !prev[node.path],
                }))
              }
            >
              {isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
              <Folder size={12} className="pi-ws-folder-icon" />
              <span className="pi-ws-name">{node.name}</span>
            </button>
            {!isCollapsed && node.children.length > 0 && (
              <div className="pi-ws-children">{renderDrawerTree(node.children, depth + 1)}</div>
            )}
          </div>
        );
      }
      const isActive = doc?.path === node.path;
      return (
        <button
          key={`file:${node.path}`}
          type="button"
          className={isActive ? 'pi-ws-file-row pi-ws-file-active' : 'pi-ws-file-row'}
          data-testid="ws-file-item"
          data-path={node.path}
          title={node.path}
          disabled={busy}
          style={{ paddingLeft: 18 + depth * 12 }}
          onClick={() => void openWorkspacePath(node.path)}
        >
          <FileText size={12} className="pi-ws-file-icon" />
          <span className="pi-ws-name">{node.name}</span>
        </button>
      );
    });

  // Render Mode 1: Calm Docs Home (`workspace` tab)
  if (isWorkspaceHome) {
    return (
      <div className="pi-shell" data-testid="docs-shell">
        {(fallbackError || fallbackToast) && (
          <div className={fallbackError ? 'pi-banner pi-banner-error' : 'pi-banner pi-banner-info'}>
            {fallbackError ?? fallbackToast}
          </div>
        )}
        <DocsHome
          locale={locale}
          docs={docs}
          wsFilesSupported={wsFilesSupported}
          wsFiles={wsFiles}
          wsFilesTruncated={wsFilesTruncated}
          wsFilesLoading={wsFilesLoading}
          busy={busy}
          onCreateDoc={handleCreateDoc}
          onOpenDoc={handleOpenExistingDoc}
          onOpenWorkspacePath={openWorkspacePath}
          onDeleteDoc={handleDeleteDoc}
          onRefreshWorkspaceFiles={refreshWorkspaceFiles}
        />
      </div>
    );
  }

  // Render Mode 2: Focused Paper Canvas (`editor` tab)
  const seenOutlineTitle = new Map<string, number>();
  const drawerOutlineItems = uiOutline.map((item) => {
    const key = item.title.trim();
    const occurrence = seenOutlineTitle.get(key) ?? 0;
    seenOutlineTitle.set(key, occurrence + 1);
    return { item, occurrence };
  });

  return (
    <div className="pi-shell" data-testid="docs-shell">
      {/* Minimal 40px Calm Top Bar */}
      <header className="pi-topbar">
        <div className="pi-topbar-left">
          <button
            type="button"
            className={leftOpen ? 'pi-icon-btn pi-icon-btn-active' : 'pi-icon-btn'}
            data-testid="toggle-left-drawer"
            title={`${t.outline} / ${t.filesTab} (⌘\\)`}
            onClick={() => setLeftOpen((v) => !v)}
          >
            <PanelLeft size={15} />
          </button>

          {doc && (
            <>
              <span
                className={scrolledPastTitle ? 'pi-topbar-title pi-topbar-title-visible' : 'pi-topbar-title'}
                title={titleDraft || doc.title}
              >
                {titleDraft || doc.title}
              </span>

              {diskConflict ? (
                <button
                  type="button"
                  className="pi-status-pill pi-status-warn"
                  data-testid="save-status-pill"
                  onClick={() => scrollContainerRef.current?.scrollTo({ top: 0, behavior: 'smooth' })}
                >
                  <AlertTriangle size={12} />
                  <span>{t.diskConflictShort}</span>
                </button>
              ) : diskSaveError ? (
                <button
                  type="button"
                  className="pi-status-pill pi-status-warn"
                  data-testid="save-status-pill"
                  title={diskSaveError}
                  disabled={busy}
                  onClick={() => void handleSaveWorkspace()}
                >
                  <AlertTriangle size={12} />
                  <span>{t.unsaved}</span>
                </button>
              ) : doc.path ? (
                <span className="pi-status-quiet" data-testid="save-status-pill" title={doc.path}>
                  <Check size={12} />
                  <span>{showSavingHint ? t.saving : t.saved}</span>
                </span>
              ) : hasUnboundContent ? (
                <button
                  type="button"
                  className="pi-status-action"
                  data-testid="save-workspace-btn"
                  disabled={busy}
                  onClick={() => void handleSaveWorkspace()}
                >
                  <Save size={12} />
                  <span>{t.saveToWorkspace}</span>
                </button>
              ) : (
                <span className="pi-status-quiet" data-testid="save-status-pill">
                  {showSavingHint ? t.saving : t.saved}
                </span>
              )}
            </>
          )}
        </div>

        <div className="pi-topbar-right">
          {doc && (
            <>
              {sourceMode && (
                <button
                  type="button"
                  className="pi-btn pi-btn-subtle pi-btn-sm"
                  onClick={() => handleToggleSourceMode(false)}
                >
                  <BookOpen size={13} />
                  <span>{t.richMode}</span>
                </button>
              )}

              <button
                type="button"
                className={
                  pendingSuggestionCount + openCommentCount > 0
                    ? 'pi-review-pill pi-review-pill-active'
                    : rightOpen
                      ? 'pi-icon-btn pi-icon-btn-active'
                      : 'pi-icon-btn'
                }
                data-testid="toggle-review-btn"
                title={t.suggestions}
                onClick={() => {
                  setHistoryOpen(false);
                  setRightOpen((v) => !v);
                }}
              >
                <GitPullRequest size={14} />
                {pendingSuggestionCount + openCommentCount > 0 && (
                  <span>{t.reviewPillSummary(pendingSuggestionCount, openCommentCount)}</span>
                )}
              </button>

              <div className="pi-more-wrap" ref={moreMenuRef}>
                <button
                  type="button"
                  className={moreMenuOpen ? 'pi-icon-btn pi-icon-btn-active' : 'pi-icon-btn'}
                  data-testid="more-menu-btn"
                  title={t.moreActions}
                  onClick={() => setMoreMenuOpen((v) => !v)}
                >
                  <MoreHorizontal size={16} />
                </button>
                {moreMenuOpen && (
                  <div className="pi-dropdown pi-dropdown-right" data-testid="more-menu">
                    <button
                      type="button"
                      className="pi-dropdown-item"
                      data-testid="menu-find-btn"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setFindOpen(true);
                        setTimeout(() => findInputRef.current?.focus(), 0);
                      }}
                    >
                      <Search size={14} />
                      <span>{t.findInDoc}</span>
                      <kbd className="pi-kbd">⌘F</kbd>
                    </button>
                    <button
                      type="button"
                      className="pi-dropdown-item"
                      data-testid="menu-source-toggle"
                      onClick={() => handleToggleSourceMode(!sourceMode)}
                    >
                      {sourceMode ? <BookOpen size={14} /> : <Code2 size={14} />}
                      <span>{sourceMode ? t.richMode : t.sourceMode}</span>
                    </button>
                    <button
                      type="button"
                      className="pi-dropdown-item"
                      data-testid="menu-history-btn"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setRightOpen(false);
                        setHistoryOpen((v) => !v);
                      }}
                    >
                      <History size={14} />
                      <span>{t.historyTitle}</span>
                    </button>
                    <div className="pi-dropdown-sep" />
                    <button
                      type="button"
                      className="pi-dropdown-item"
                      data-testid="copy-feishu-btn"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleCopyFeishuRich();
                      }}
                    >
                      <Copy size={14} />
                      <span>{t.copyFeishu}</span>
                    </button>
                    <button
                      type="button"
                      className="pi-dropdown-item"
                      data-testid="menu-save-as-btn"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        const stem = (titleDraft || doc.title)
                          .replace(/[^\w\u4e00-\u9fff-]+/g, '-')
                          .replace(/^-+|-+$/g, '')
                          .slice(0, 48);
                        setSavePathInput(doc.path ?? `docs/${stem || doc.docId}.md`);
                        setSavePathModal(true);
                      }}
                    >
                      <Save size={14} />
                      <span>{doc.path ? t.saveAsWorkspace : t.saveToWorkspace}</span>
                      <kbd className="pi-kbd">⌘S</kbd>
                    </button>
                    <button
                      type="button"
                      className="pi-dropdown-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleExport('md');
                      }}
                    >
                      <Download size={14} />
                      <span>{t.exportMd}</span>
                    </button>
                    <button
                      type="button"
                      className="pi-dropdown-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleExport('html');
                      }}
                    >
                      <Download size={14} />
                      <span>{t.exportHtml}</span>
                    </button>
                    <div className="pi-dropdown-sep" />
                    <button
                      type="button"
                      className="pi-dropdown-item pi-dropdown-danger"
                      data-testid="menu-delete-doc"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleDeleteDoc(doc.docId);
                      }}
                    >
                      <Trash2 size={14} />
                      <span>{t.removeFromList}</span>
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </header>

      {(fallbackError || fallbackToast) && (
        <div className={fallbackError ? 'pi-banner pi-banner-error' : 'pi-banner pi-banner-info'}>
          {fallbackError ?? fallbackToast}
        </div>
      )}

      {/* Actionable External Disk Conflict Bar */}
      {doc && diskConflict && doc.path && (
        <div className="pi-conflict-bar" data-testid="disk-conflict-bar">
          <div className="pi-conflict-msg">
            <AlertTriangle size={14} />
            <span>{t.diskConflictMsg(doc.path)}</span>
          </div>
          <div className="pi-conflict-actions">
            <button
              type="button"
              className="pi-btn pi-btn-ghost pi-btn-sm"
              data-testid="conflict-reload-btn"
              disabled={busy}
              onClick={() => void handleReloadFromDisk()}
            >
              {t.reloadFromDisk}
            </button>
            <button
              type="button"
              className="pi-btn pi-btn-primary pi-btn-sm"
              data-testid="conflict-overwrite-btn"
              disabled={busy}
              onClick={() => void handleSaveWorkspace(doc.path ?? undefined, { force: true })}
            >
              {t.overwriteDisk}
            </button>
            <button
              type="button"
              className="pi-btn pi-btn-ghost pi-btn-sm"
              disabled={busy}
              onClick={() => {
                setSavePathInput(doc.path ?? '');
                setSavePathModal(true);
              }}
            >
              {t.saveAsNewFile}
            </button>
          </div>
        </div>
      )}

      <div className="pi-workspace">
        {/* On-Demand Left Slide-Over Drawer (Outline | Files) */}
        {leftOpen && (
          <aside className="pi-left-rail" data-testid="left-drawer">
            <div className="pi-drawer-tabs">
              <button
                type="button"
                className={leftTab === 'outline' ? 'pi-drawer-tab pi-drawer-tab-active' : 'pi-drawer-tab'}
                onClick={() => setLeftTab('outline')}
              >
                {t.outline}
              </button>
              <button
                type="button"
                className={leftTab === 'files' ? 'pi-drawer-tab pi-drawer-tab-active' : 'pi-drawer-tab'}
                onClick={() => setLeftTab('files')}
              >
                {t.filesTab}
              </button>
              <button
                type="button"
                className="pi-icon-btn pi-icon-btn-xs pi-drawer-tab-close"
                onClick={() => setLeftOpen(false)}
              >
                <X size={13} />
              </button>
            </div>

            {leftTab === 'outline' ? (
              <div className="pi-left-body">
                {drawerOutlineItems.length === 0 ? (
                  <div className="pi-rail-empty">{t.noHeadings}</div>
                ) : (
                  <nav className="pi-toc" aria-label={t.outline}>
                    {drawerOutlineItems.map(({ item, occurrence }, idx) => (
                      <button
                        key={item.id}
                        type="button"
                        className={
                          idx === activeHeadingIndex
                            ? `pi-toc-item pi-toc-l${item.level} pi-toc-active`
                            : `pi-toc-item pi-toc-l${item.level}`
                        }
                        onClick={() => editorRef.current?.scrollToHeading(item, occurrence)}
                      >
                        {item.title}
                      </button>
                    ))}
                  </nav>
                )}
              </div>
            ) : (
              <div className="pi-left-body">
                <div className="pi-rail-heading-row">
                  <span className="pi-rail-heading">{t.documents}</span>
                  <button
                    type="button"
                    className="pi-link-btn pi-link-inline"
                    data-testid="new-doc-btn"
                    disabled={busy}
                    onClick={() => void handleCreateDoc('blank')}
                  >
                    <FilePlus2 size={13} />
                    <span>{t.newDoc}</span>
                  </button>
                </div>
                <div className="pi-doc-list">
                  {visibleSidebarDocs.map((item) => (
                    <div
                      key={item.docId}
                      className={item.docId === doc?.docId ? 'pi-doc-row pi-doc-row-active' : 'pi-doc-row'}
                      onClick={() => void handleOpenExistingDoc(item)}
                    >
                      <div className="pi-doc-row-main">
                        <div className="pi-doc-row-title">{item.title}</div>
                        <div className="pi-doc-row-meta">
                          {item.pendingSuggestionCount > 0 && (
                            <span className="pi-mini-tag pi-mini-green">+{item.pendingSuggestionCount}</span>
                          )}
                          {item.openCommentCount > 0 && (
                            <span className="pi-mini-tag pi-mini-amber">
                              <MessageSquare size={10} /> {item.openCommentCount}
                            </span>
                          )}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="pi-icon-btn pi-icon-btn-xs pi-doc-row-del"
                        title={t.removeFromList}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteDoc(item.docId);
                        }}
                      >
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                </div>

                <button
                  type="button"
                  className="pi-btn pi-btn-ghost pi-btn-sm pi-full-btn"
                  data-testid="open-md-modal-btn"
                  onClick={() => setOpenPathModal(true)}
                >
                  <FolderOpen size={13} />
                  <span>{t.openMd}</span>
                </button>

                {wsFilesSupported && (
                  <div className="pi-drawer-ws" data-testid="workspace-files-section">
                    <div className="pi-rail-heading-row">
                      <span className="pi-rail-heading">{t.workspaceFiles}</span>
                      <button
                        type="button"
                        className="pi-icon-btn pi-icon-btn-xs"
                        title={t.refreshFiles}
                        disabled={wsFilesLoading}
                        onClick={() => void refreshWorkspaceFiles()}
                      >
                        <RefreshCw size={11} />
                      </button>
                    </div>
                    <div className="pi-ws-search-wrap">
                      <Search size={12} className="pi-ws-search-icon" />
                      <input
                        type="text"
                        className="pi-input pi-input-sm pi-ws-search-input"
                        data-testid="workspace-files-filter"
                        placeholder={t.openPathPlaceholder}
                        value={wsFilter}
                        onChange={(e) => setWsFilter(e.target.value)}
                      />
                    </div>
                    <div className="pi-ws-tree" data-testid="workspace-files-tree">
                      {wsTree.length === 0 ? (
                        <div className="pi-rail-empty">{wsFilter.trim() ? t.noMatchingFiles : t.noWorkspaceFiles}</div>
                      ) : (
                        renderDrawerTree(wsTree)
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </aside>
        )}

        {/* Center Spacious Paper Canvas */}
        <main className="pi-canvas-scroll" ref={scrollContainerRef} onScroll={handleCanvasScroll}>
          {/* Floating In-Doc Find Bar */}
          {findOpen && doc && (
            <div className="pi-find-bar" data-testid="find-bar">
              <Search size={13} className="pi-find-icon" />
              <input
                ref={findInputRef}
                type="text"
                className="pi-find-input"
                data-testid="find-input"
                placeholder={t.findPlaceholder}
                value={findQuery}
                onChange={(e) => {
                  setFindQuery(e.target.value);
                  setActiveFindIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    stepFindMatch(e.shiftKey ? -1 : 1);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setFindOpen(false);
                    setFindQuery('');
                  }
                }}
              />
              <span className="pi-find-count">
                {findQuery.trim()
                  ? findCount > 0
                    ? `${activeFindIndex + 1} / ${findCount}`
                    : t.findNoMatches
                  : ''}
              </span>
              <button
                type="button"
                className="pi-icon-btn pi-icon-btn-xs"
                title={t.findPrev}
                disabled={findCount === 0}
                onClick={() => stepFindMatch(-1)}
              >
                <ChevronUp size={13} />
              </button>
              <button
                type="button"
                className="pi-icon-btn pi-icon-btn-xs"
                title={t.findNext}
                disabled={findCount === 0}
                onClick={() => stepFindMatch(1)}
              >
                <ChevronDown size={13} />
              </button>
              <button
                type="button"
                className="pi-icon-btn pi-icon-btn-xs"
                onClick={() => {
                  setFindOpen(false);
                  setFindQuery('');
                }}
              >
                <X size={13} />
              </button>
            </div>
          )}

          {/* Minimal Floating Margin Outline when Left Drawer is Closed */}
          {doc && !leftOpen && !sourceMode && (
            <FloatingOutline
              items={uiOutline}
              activeIndex={activeHeadingIndex}
              label={t.outline}
              onSelectHeading={(item, occurrence) => editorRef.current?.scrollToHeading(item, occurrence)}
            />
          )}

          {loading ? (
            <div className="pi-center-state">{t.loading}</div>
          ) : removedActiveDoc || !doc ? (
            <div className="pi-removed-state" data-testid="doc-removed-state">
              <FileText size={28} className="pi-removed-icon" />
              <h2>{t.removedDocTitle}</h2>
              <p>{t.removedDocDesc}</p>
              <button
                type="button"
                className="pi-btn pi-btn-primary"
                disabled={busy}
                onClick={() => void handleCreateDoc('blank')}
              >
                <FilePlus2 size={14} />
                <span>{t.newDoc}</span>
              </button>
            </div>
          ) : (
            <article className="pi-paper">
              <div className="pi-paper-header">
                <input
                  ref={titleInputRef}
                  type="text"
                  className="pi-doc-title-input"
                  data-testid="doc-title-input"
                  placeholder={t.untitled}
                  value={titleDraft}
                  onChange={(e) => handleTitleChange(e.target.value)}
                />
                <div className="pi-doc-meta">
                  <span>
                    {stats.words} {t.wordsUnit}
                  </span>
                  {stats.readMinutes > 0 && (
                    <>
                      <span>·</span>
                      <span>
                        {stats.readMinutes} {t.minRead}
                      </span>
                    </>
                  )}
                  {doc.path && (
                    <>
                      <span>·</span>
                      <span className="pi-meta-path">{doc.path}</span>
                    </>
                  )}
                  {pendingSuggestionCount > 0 && (
                    <>
                      <span>·</span>
                      <button
                        type="button"
                        className="pi-meta-badge pi-meta-green"
                        onClick={() => {
                          setHistoryOpen(false);
                          setRightOpen(true);
                          setReviewTab('suggestions');
                        }}
                      >
                        {t.pendingCount(pendingSuggestionCount)}
                      </button>
                    </>
                  )}
                  {openCommentCount > 0 && (
                    <>
                      <span>·</span>
                      <button
                        type="button"
                        className="pi-meta-badge pi-meta-amber"
                        onClick={() => {
                          setHistoryOpen(false);
                          setRightOpen(true);
                          setReviewTab('comments');
                        }}
                      >
                        {t.openCommentsCount(openCommentCount)}
                      </button>
                    </>
                  )}
                </div>

                {localProdLinks.hasLinks && (
                  <div className="pi-prod-bar" data-testid="doc-production-links">
                    <span className="pi-prod-title">{t.productionLinks}</span>
                    {localProdLinks.shotIds.length > 0 && (
                      <span className="pi-pill">{t.shotsLabel(localProdLinks.shotIds.length)}</span>
                    )}
                    {localProdLinks.lines.length > 0 && (
                      <span className="pi-pill">{t.linesLabel(localProdLinks.lines.length)}</span>
                    )}
                    {prodImpact?.impact && prodImpact.changedLineIds.length > 0 && (
                      <>
                        <span className="pi-pill pi-pill-warn" data-testid="doc-production-impact">
                          {t.impactLabel(
                            prodImpact.changedLineIds.length,
                            prodImpact.impact.affectedShotIds.length,
                            prodImpact.impact.affectedSceneIds.length,
                          )}
                        </span>
                        {prodImpact.impact.humanLockedSkipped.length > 0 && (
                          <span className="pi-pill">
                            🔒 {t.lockedSkippedLabel(prodImpact.impact.humanLockedSkipped.length)}
                          </span>
                        )}
                        <button
                          type="button"
                          className="pi-link-btn pi-link-inline"
                          data-testid="doc-dispatch-impact-btn"
                          onClick={() => void handleDispatchProductionImpact()}
                        >
                          {t.sendImpactToAi}
                        </button>
                      </>
                    )}
                    {effectivePanelLinks.length > 0 && (
                      <div className="pi-prod-jumps">
                        {effectivePanelLinks.slice(0, 6).map((link) => (
                          <button
                            key={link.contentId}
                            type="button"
                            className="pi-prod-jump-btn"
                            data-testid={`doc-jump-${link.plugin}`}
                            title={link.contentId}
                            onClick={() => void handleOpenProductionPanel(link)}
                          >
                            {link.label} ↗
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {sourceMode ? (
                <div className="pi-source-wrap">
                  <textarea
                    className="pi-source-editor"
                    data-testid="markdown-source-editor"
                    value={sourceDraft}
                    onChange={(e) => handleSourceMarkdownChange(e.target.value)}
                  />
                </div>
              ) : (
                <BlockNoteDocEditor
                  ref={editorRef}
                  docKey={doc.docId}
                  initialMarkdown={editorBodySeed}
                  locale={locale}
                  theme={theme}
                  comments={doc.comments}
                  suggestions={doc.suggestions}
                  activeCommentId={activeCommentId}
                  activeSuggestionId={activeSuggestionId}
                  findQuery={findOpen ? findQuery : ''}
                  activeFindIndex={activeFindIndex}
                  onFindCountChange={setFindCount}
                  onSelectionChange={setSelectionAnchor}
                  onMarkdownChange={handleBodyMarkdownChange}
                  onAddComment={handleAddComment}
                  onAskAi={handleAskAiOnSelection}
                  onSelectComment={(id) => {
                    setActiveCommentId(id);
                    setHistoryOpen(false);
                    setRightOpen(true);
                    setReviewTab('comments');
                  }}
                  onSelectSuggestion={(id) => {
                    setActiveSuggestionId(id);
                    setHistoryOpen(false);
                    setRightOpen(true);
                    setReviewTab('suggestions');
                  }}
                  onResolveSuggestion={(id, decision) => {
                    void handleResolveSuggestion(decision, id);
                  }}
                />
              )}
            </article>
          )}
        </main>

        {/* On-Demand Right Review Drawer (Auto-opens on Suggestions/Comments, Auto-closes when resolved) */}
        {doc && rightOpen && !historyOpen && (
          <ReviewPanel
            tab={reviewTab}
            onTabChange={setReviewTab}
            locale={locale}
            suggestions={doc.suggestions}
            comments={doc.comments}
            activeSuggestionId={activeSuggestionId}
            activeCommentId={activeCommentId}
            staleSuggestionIds={staleSuggestionIds}
            staleCommentIds={staleCommentIds}
            busy={busy}
            onClose={() => setRightOpen(false)}
            onSelectSuggestion={(id, anchor) => {
              setActiveSuggestionId(id);
              editorRef.current?.scrollToAnchor(anchor);
            }}
            onResolveSuggestion={handleResolveSuggestion}
            onReproposeSuggestion={handleReproposeStaleSuggestion}
            onSelectComment={(id, anchor) => {
              setActiveCommentId(id);
              editorRef.current?.scrollToAnchor(anchor);
            }}
            onReplyComment={handleReplyComment}
            onToggleResolveComment={handleToggleResolveComment}
            onDeleteComment={handleDeleteComment}
            onDispatchSingleCommentToAi={handleDispatchSingleCommentToAi}
            onDispatchAllCommentsToAi={handleDispatchAllCommentsToAi}
          />
        )}

        {/* On-Demand Slide-Over Version History Drawer */}
        {doc && historyOpen && (
          <HistoryDrawer
            locale={locale}
            history={doc.history}
            currentMarkdown={pendingMarkdownRef.current ?? doc.markdown}
            currentRev={doc.rev}
            busy={busy}
            onRestore={handleRestoreSnapshot}
            onClose={() => setHistoryOpen(false)}
          />
        )}
      </div>

      {/* In-frame Modal: Open Workspace .md */}
      {openPathModal && (
        <div className="pi-modal-backdrop" onClick={() => setOpenPathModal(false)}>
          <div className="pi-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pi-modal-title">{t.openMd}</div>
            <input
              type="text"
              className="pi-input"
              autoFocus
              data-testid="open-path-input"
              placeholder={t.openPathPlaceholder}
              value={openPathInput}
              onChange={(e) => setOpenPathInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void openWorkspacePath(openPathInput);
                if (e.key === 'Escape') setOpenPathModal(false);
              }}
            />
            <div className="pi-modal-actions">
              <button type="button" className="pi-btn pi-btn-ghost pi-btn-sm" onClick={() => setOpenPathModal(false)}>
                {t.cancel}
              </button>
              <button
                type="button"
                className="pi-btn pi-btn-primary pi-btn-sm"
                data-testid="confirm-open-path"
                disabled={!openPathInput.trim() || busy}
                onClick={() => void openWorkspacePath(openPathInput)}
              >
                {t.openBtn}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* In-frame Modal: Save Path */}
      {savePathModal && (
        <div className="pi-modal-backdrop" onClick={() => setSavePathModal(false)}>
          <div className="pi-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pi-modal-title">{t.savePathPrompt}</div>
            <input
              type="text"
              className="pi-input"
              autoFocus
              data-testid="save-path-input"
              value={savePathInput}
              onChange={(e) => setSavePathInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleSaveWorkspace(savePathInput.trim());
                if (e.key === 'Escape') setSavePathModal(false);
              }}
            />
            <div className="pi-modal-actions">
              <button type="button" className="pi-btn pi-btn-ghost pi-btn-sm" onClick={() => setSavePathModal(false)}>
                {t.cancel}
              </button>
              <button
                type="button"
                className="pi-btn pi-btn-primary pi-btn-sm"
                data-testid="confirm-save-path"
                disabled={!savePathInput.trim() || busy}
                onClick={() => void handleSaveWorkspace(savePathInput.trim())}
              >
                {t.saveBtn}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
