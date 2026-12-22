/**
 * Main Feishu-style collaborative Docs shell powered by BlockNote 0.58 + Lucide icons.
 * 3-pane responsive layout:
 *  - Left Rail: Outline (TOC) + Workspace Documents + Open .md
 *  - Center Paper: Borderless Title + BlockNote Block Editor (drag handles, `/` menu, interactive tables, Shiki code blocks, image paste)
 *  - Right Review Panel: AI Red/Green Suggestions + Inline Comments with batch dispatch to Agent
 */
import { parseHostedFileContentId } from '@chengzhiyi/pi-web-protocol';
import {
  Blocks,
  BookOpen,
  ChevronDown,
  ChevronRight,
  ClipboardList,
  Code2,
  Copy,
  Download,
  FilePlus2,
  FileText,
  Folder,
  FolderOpen,
  MessageSquare,
  PanelLeft,
  PanelRight,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Target,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { stripDocAliasPrefix } from '../contract/tools.ts';
import type {
  DocOutlineItem,
  DocReadPayload,
  DocRecord,
  DocStats,
  DocSummary,
  TextAnchor,
  WorkspaceFileEntry,
  WorkspaceFilesResult,
} from '../contract/types.ts';
import {
  computeDocStats,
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
import {
  downloadBlob,
  fillHostComposer,
  hostState,
  invokeAction,
  isHosted,
  lifecycle,
  notifyHost,
  openHostPanel,
  reportHostPointerActivity,
  sendHostMessage,
  setHostFlags,
  subscribeHost,
  toggleHostComposer,
} from './host.ts';
import { type Locale, getCopy } from './i18n.ts';
import { ReviewPanel, type ReviewTab } from './ReviewPanel.tsx';

function buildTemplate(kind: 'blank' | 'rfc' | 'prd' | 'meeting', locale: Locale): { title: string; markdown: string } {
  if (locale === 'en') {
    if (kind === 'rfc') {
      return {
        title: 'Technical Design RFC',
        markdown: [
          '## Context & Goals',
          '',
          'Summarize the problem being solved, constraints, and non-goals.',
          '',
          '> Key architectural assumption: keep state atomic and offline-first.',
          '',
          '## Proposed Architecture',
          '',
          '| Component | Responsibility | Risk |',
          '| --- | --- | --- |',
          '| API Layer | Request validation & routing | Low |',
          '| Storage | Atomic persistence & CAS | Medium |',
          '',
          '```typescript',
          'export interface PatchResult {',
          '  rev: number;',
          '  status: "suggestions_queued";',
          '}',
          '```',
          '',
          '## Rollout Plan',
          '',
          '- [ ] Prototype core data model',
          '- [ ] Add automated integration tests',
          '- [ ] Progressive rollout & telemetry check',
        ].join('\n'),
      };
    }
    if (kind === 'prd') {
      return {
        title: 'Product Requirements (PRD)',
        markdown: [
          '## Problem Statement',
          '',
          'Describe the user pain point and target audience.',
          '',
          '> Tip: Select any passage and click **Ask AI** or **Comment** in the floating toolbar.',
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
          '## Agenda',
          '',
          '- Review current sprint progress',
          '- Align on open design decisions',
          '',
          '## Decisions',
          '',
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
        '## 背景与目标',
        '',
        '说明要解决的核心问题、约束边界与非目标项。',
        '',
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
        '  baseRev: number;',
        '  status: "suggestions_queued";',
        '}',
        '```',
        '',
        '## 落地里程碑',
        '',
        '- [ ] 完成核心数据模型与单元测试',
        '- [ ] 联调人机审阅闭环与集成验收',
        '- [ ] 灰度发布与监控复盘',
      ].join('\n'),
    };
  }
  if (kind === 'prd') {
    return {
      title: '产品需求文档 (PRD)',
      markdown: [
        '## 需求背景',
        '',
        '描述目标用户、高频痛点以及本次改动要提升的核心指标。',
        '',
        '> 提示：选中任意段落点击浮动工具栏的「批注」或「让 AI 改」，可以直接让 Agent 补充竞品对比或验收标准。',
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
        '## 讨论议题',
        '',
        '- 回顾本周关键交付进展',
        '- 对齐待拍板的方案分歧',
        '',
        '## 关键决议',
        '',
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

export function App() {
  const [mount, setMount] = useState(hostState.mount);
  const [docs, setDocs] = useState<DocSummary[]>([]);
  const [doc, setDoc] = useState<DocRecord | null>(null);
  const [outline, setOutline] = useState<DocOutlineItem[]>([]);
  const [stats, setStats] = useState<DocStats>({ words: 0, characters: 0, lines: 0, readMinutes: 0 });
  const [titleDraft, setTitleDraft] = useState('');
  const [sourceMode, setSourceMode] = useState(false);
  const [sourceDraft, setSourceDraft] = useState('');
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusToast, setStatusToast] = useState<string | null>(null);

  const [leftOpen, setLeftOpen] = useState(() => window.innerWidth >= 900);
  const [rightOpen, setRightOpen] = useState(() => window.innerWidth >= 1120);
  const [reviewTab, setReviewTab] = useState<ReviewTab>('suggestions');
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [activeSuggestionId, setActiveSuggestionId] = useState<string | null>(null);

  const [openPathModal, setOpenPathModal] = useState(false);
  const [openPathInput, setOpenPathInput] = useState('');
  const [savePathModal, setSavePathModal] = useState(false);
  const [savePathInput, setSavePathInput] = useState('');

  const [wsFilesSupported, setWsFilesSupported] = useState(false);
  const [wsFiles, setWsFiles] = useState<WorkspaceFileEntry[]>([]);
  const [wsFilesTruncated, setWsFilesTruncated] = useState(false);
  const [wsFilesLoading, setWsFilesLoading] = useState(false);
  const [wsTreeOpen, setWsTreeOpen] = useState(true);
  const [wsFilter, setWsFilter] = useState('');
  const [collapsedFolders, setCollapsedFolders] = useState<Record<string, boolean>>({});
  const [prodImpact, setProdImpact] = useState<(DocProductionImpactSummary & { manifestLoaded?: boolean; manifestPath?: string | null }) | null>(null);

  const locale: Locale = mount?.locale === 'en' ? 'en' : 'zh';
  const theme: 'light' | 'dark' = mount?.theme === 'dark' ? 'dark' : 'light';
  const t = useMemo(() => getCopy(locale), [locale]);

  const editorRef = useRef<BlockNoteDocEditorHandle | null>(null);
  const docRef = useRef<DocRecord | null>(null);
  const pendingMarkdownRef = useRef<string | null>(null);
  const pendingTitleRef = useRef<string | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeSyncPromiseRef = useRef<Promise<void> | null>(null);

  docRef.current = doc;

  const showNotice = useCallback((msg: string, level: 'info' | 'error' = 'info') => {
    if (level === 'error') {
      setErrorMsg(msg);
      setTimeout(() => setErrorMsg((cur) => (cur === msg ? null : cur)), 5000);
    } else {
      setStatusToast(msg);
      setTimeout(() => setStatusToast((cur) => (cur === msg ? null : cur)), 2800);
    }
    void notifyHost(msg, level);
  }, []);

  const applyServerPayload = useCallback(
    (payload: DocReadPayload, options: { forceContent?: boolean } = {}) => {
      const prev = docRef.current;
      const next = payload.doc;
      setDoc(next);
      setOutline(payload.outline);
      setStats(payload.stats);

      const switchedDoc = !prev || prev.docId !== next.docId;
      const shouldReloadContent =
        options.forceContent || switchedDoc || (pendingMarkdownRef.current === null && prev?.markdown !== next.markdown);

      if (switchedDoc || pendingTitleRef.current === null) {
        setTitleDraft(next.title);
      }

      if (shouldReloadContent) {
        setSourceDraft(next.markdown);
        if (!switchedDoc) {
          editorRef.current?.loadMarkdown(next.markdown);
        }
      }

      const prevPending = prev?.suggestions.filter((s) => s.status === 'pending').length ?? 0;
      const nextPending = next.suggestions.filter((s) => s.status === 'pending').length;
      if (nextPending > prevPending) {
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

    const work = (async () => {
      setSyncing(true);
      await setHostFlags({ busy: true });
      try {
        const payload = await invokeAction<DocReadPayload>('sync', {
          docId: currentDoc.docId,
          markdown: mdToSync ?? currentDoc.markdown,
          title: titleToSync ?? currentDoc.title,
        });
        if (pendingMarkdownRef.current === mdToSync) pendingMarkdownRef.current = null;
        if (pendingTitleRef.current === titleToSync) pendingTitleRef.current = null;
        applyServerPayload(payload, { forceContent: false });
        await refreshDocList();
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
        throw err;
      } finally {
        setSyncing(false);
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
  }, [applyServerPayload, refreshDocList, showNotice]);

  const scheduleSync = useCallback(() => {
    if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    syncTimerRef.current = setTimeout(() => {
      syncTimerRef.current = null;
      void flushSyncNow().catch(() => undefined);
    }, 650);
  }, [flushSyncNow]);

  const loadDocument = useCallback(
    async (rawDocId: string) => {
      const docId = stripDocAliasPrefix(rawDocId);
      if (!docId) return;
      setLoading(true);
      setErrorMsg(null);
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

  useEffect(() => {
    const unsub = subscribeHost(() => {
      setMount(hostState.mount ? { ...hostState.mount } : null);
    });
    lifecycle.flush = async () => {
      await flushSyncNow();
    };
    lifecycle.freeze = async () => {
      await flushSyncNow();
    };
    lifecycle.restore = async () => {
      if (docRef.current) {
        await loadDocument(docRef.current.docId);
      }
    };
    lifecycle.dispose = async () => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    };
    return () => {
      unsub();
    };
  }, [flushSyncNow, loadDocument]);

  // Forward Mod+J to host composer toggle and report pointer activity for host auto-dismiss/focus
  useEffect(() => {
    if (!isHosted) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        void toggleHostComposer();
      }
    };
    const onClick = () => {
      void reportHostPointerActivity();
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('click', onClick, true);
    };
  }, []);

  useEffect(() => {
    if (!mount) return;
    let cancelled = false;
    void (async () => {
      setLoading(true);
      await Promise.all([refreshDocList(), refreshWorkspaceFiles()]);
      if (cancelled) return;
      const targetFilePath = mount.kind === 'editor'
        ? (typeof mount.filePath === 'string' && mount.filePath.trim()
          ? mount.filePath.trim()
          : parseHostedFileContentId(mount.contentId))
        : null;
      if (targetFilePath) {
        try {
          const payload = await invokeAction<DocReadPayload>('open', { path: targetFilePath });
          if (cancelled) return;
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
        setLoading(false);
        await setHostFlags({ dirty: false, busy: false });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mount?.kind, mount?.contentId, mount?.filePath, applyServerPayload, loadDocument, refreshDocList, refreshWorkspaceFiles, showNotice]);

  // Live polling so Agent doc_patch & doc_comment_reply pop in smoothly
  useEffect(() => {
    if (!isHosted || !doc?.docId) return;
    const timer = setInterval(() => {
      if (document.hidden || hostState.frozen) return;
      if (pendingMarkdownRef.current !== null || pendingTitleRef.current !== null || activeSyncPromiseRef.current) return;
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
            applyServerPayload(payload, { forceContent: payload.doc.markdown !== cur.markdown });
            void refreshDocList();
          }
        })
        .catch(() => undefined);
    }, 2500);
    return () => clearInterval(timer);
  }, [doc?.docId, applyServerPayload, refreshDocList]);

  const handleMarkdownChange = useCallback(
    (md: string) => {
      if (!docRef.current) return;
      pendingMarkdownRef.current = md;
      setSourceDraft(md);
      setOutline(parseOutline(md));
      setStats(computeDocStats(md));
      void setHostFlags({ dirty: true });
      scheduleSync();
    },
    [scheduleSync],
  );

  const handleCreateDoc = useCallback(
    async (template: 'blank' | 'rfc' | 'prd' | 'meeting' = 'blank') => {
      await flushSyncNow();
      setBusy(true);
      try {
        const tpl = buildTemplate(template, locale);
        const payload = await invokeAction<DocReadPayload>('create', {
          title: tpl.title,
          markdown: tpl.markdown,
        });
        applyServerPayload(payload, { forceContent: true });
        await refreshDocList();
        if (mount?.kind === 'workspace') {
          void openHostPanel('editor', payload.doc.docId, payload.doc.title).catch(() => undefined);
        }
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, flushSyncNow, locale, mount?.kind, refreshDocList, showNotice],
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
        applyServerPayload(payload, { forceContent: true });
        await refreshDocList();
        showNotice(`${t.openBtn}: ${payload.doc.path ?? p}`);
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, flushSyncNow, refreshDocList, showNotice, t.openBtn],
  );

  const handleOpenWorkspaceFile = useCallback(async () => {
    await openWorkspacePath(openPathInput);
  }, [openPathInput, openWorkspacePath]);

  const handleSaveWorkspace = useCallback(
    async (explicitPath?: string) => {
      const current = docRef.current;
      if (!current) return;
      await flushSyncNow();
      const targetPath = explicitPath ?? current.path;
      if (!targetPath) {
        setSavePathInput(`docs/${current.title.replace(/[^\w\u4e00-\u9fff-]+/g, '-').slice(0, 48) || current.docId}.md`);
        setSavePathModal(true);
        return;
      }
      setBusy(true);
      try {
        const res = await invokeAction<DocReadPayload & { saved?: { path: string } }>('save', {
          docId: current.docId,
          path: targetPath,
        });
        setSavePathModal(false);
        applyServerPayload(res, { forceContent: false });
        await Promise.all([refreshDocList(), refreshWorkspaceFiles()]);
        showNotice(`${t.saved}: ${res.saved?.path ?? targetPath}`);
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, flushSyncNow, refreshDocList, refreshWorkspaceFiles, showNotice, t.saved],
  );

  const handleCopyFeishuRich = useCallback(async () => {
    const current = docRef.current;
    if (!current) return;
    const md = pendingMarkdownRef.current ?? current.markdown;
    const html = markdownToFeishuHtml(md, titleDraft || current.title);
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
  }, [showNotice, t.copiedFeishu, titleDraft]);

  const handleExport = useCallback(
    async (format: 'md' | 'html') => {
      const current = docRef.current;
      if (!current) return;
      const md = pendingMarkdownRef.current ?? current.markdown;
      const stem = (titleDraft || current.title).replace(/[^\w\u4e00-\u9fff-]+/g, '-').slice(0, 50) || current.docId;
      if (format === 'md') {
        await downloadBlob(new Blob([`${normalizeMarkdown(md)}\n`], { type: 'text/markdown;charset=utf-8' }), `${stem}.md`);
      } else {
        const html = `<!doctype html><html><head><meta charset="utf-8"><title>${stem}</title></head><body style="max-width:780px;margin:40px auto;padding:0 24px;">${markdownToFeishuHtml(md, titleDraft || current.title)}</body></html>`;
        await downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), `${stem}.html`);
      }
    },
    [titleDraft],
  );

  const handleRevert = useCallback(async () => {
    const current = docRef.current;
    if (!current) return;
    await flushSyncNow();
    setBusy(true);
    try {
      const payload = await invokeAction<DocReadPayload>('revert', { docId: current.docId });
      applyServerPayload(payload, { forceContent: true });
      await refreshDocList();
      showNotice(t.reverted);
    } catch (err) {
      showNotice(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBusy(false);
    }
  }, [applyServerPayload, flushSyncNow, refreshDocList, showNotice, t.reverted]);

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

  const handleAskAiOnSelection = useCallback(
    async (anchor: TextAnchor, instruction: string) => {
      const current = docRef.current;
      if (!current) return;
      await flushSyncNow();
      const latest = docRef.current ?? current;
      const prompt = [
        `请针对文档「${latest.title}」(docId: \`${latest.docId}\`, rev: ${latest.rev}) 中的以下选中内容提出修订建议（请使用 \`doc_patch\` 提交红绿修订，不要整篇重写）：`,
        '',
        `> ${anchor.quote}`,
        '',
        `修改要求：${instruction}`,
      ].join('\n');
      try {
        await sendHostMessage(prompt);
        showNotice(t.dispatchSuccess);
      } catch {
        await fillHostComposer(prompt).catch(() => undefined);
      }
    },
    [flushSyncNow, showNotice, t.dispatchSuccess],
  );

  const handleDispatchAllCommentsToAi = useCallback(async () => {
    const current = docRef.current;
    if (!current) return;
    await flushSyncNow();
    const latest = docRef.current ?? current;
    const openComments = latest.comments.filter((c) => c.status === 'open');
    if (!openComments.length) return;

    const lines = [
      `请审阅并处理文档「${latest.title}」(docId: \`${latest.docId}\`, rev: ${latest.rev}) 中的全部 ${openComments.length} 条划词批注。`,
      '请先用 `doc_read` 读取最新内容，再用 `doc_patch` 为每条批注提交精准的红绿修订建议（在 op 中带上对应的 `commentId`），并用 `doc_comment_reply` 回复说明修改点：',
      '',
      ...openComments.map(
        (c, i) =>
          `${i + 1}. [commentId: \`${c.id}\`] 划词原文：「${c.anchor.quote.slice(0, 140)}」\n   批注要求：${c.text}`,
      ),
    ];
    const prompt = lines.join('\n');
    try {
      await sendHostMessage(prompt);
      showNotice(t.dispatchSuccess);
    } catch {
      await fillHostComposer(prompt).catch(() => undefined);
    }
  }, [flushSyncNow, showNotice, t.dispatchSuccess]);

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
        if (res.failed?.length) {
          showNotice(res.failed[0]!.message, 'error');
        }
      } catch (err) {
        showNotice(err instanceof Error ? err.message : String(err), 'error');
      } finally {
        setBusy(false);
      }
    },
    [applyServerPayload, flushSyncNow, refreshDocList, showNotice],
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
      editorRef.current?.loadMarkdown(sourceDraft);
    }
    setSourceMode(nextSource);
  };

  const pendingSuggestionCount = doc?.suggestions.filter((s) => s.status === 'pending').length ?? 0;
  const openCommentCount = doc?.comments.filter((c) => c.status === 'open').length ?? 0;
  const unsaved = doc ? doc.savedRev === null || doc.savedRev !== doc.rev || pendingMarkdownRef.current !== null : false;

  const activeMarkdown = sourceMode ? sourceDraft : (pendingMarkdownRef.current ?? doc?.markdown ?? '');
  const localProdLinks = useMemo(() => parseDocProductionLinks(activeMarkdown), [activeMarkdown]);

  useEffect(() => {
    if (!isHosted || !doc?.docId || !localProdLinks.hasLinks) {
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
  }, [doc?.docId, doc?.rev, activeMarkdown, localProdLinks.hasLinks]);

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

  const wsFileCount = useMemo(
    () => wsFiles.filter((e) => e.kind === 'file').length,
    [wsFiles],
  );
  const wsTree = useMemo(
    () => buildWorkspaceFileTree(wsFiles, wsFilter),
    [wsFiles, wsFilter],
  );

  const renderWorkspaceTreeNodes = (nodes: WorkspaceTreeNode[], depth = 0) =>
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
              <div className="pi-ws-children">{renderWorkspaceTreeNodes(node.children, depth + 1)}</div>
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

  return (
    <div className="pi-shell" data-testid="docs-shell">
      {/* Top Feishu-style Header Bar */}
      <header className="pi-topbar">
        <div className="pi-topbar-left">
          <button
            type="button"
            className={leftOpen ? 'pi-icon-btn pi-icon-btn-active' : 'pi-icon-btn'}
            title={t.outline}
            onClick={() => setLeftOpen((v) => !v)}
          >
            <PanelLeft size={16} />
          </button>
          <span className="pi-brand">
            <FileText size={15} className="pi-brand-icon" />
            <span>{t.appName}</span>
          </span>
          {doc && (
            <>
              <span className="pi-divider">/</span>
              <span className="pi-topbar-title" title={titleDraft || doc.title}>
                {titleDraft || doc.title}
              </span>
              <span className={unsaved ? 'pi-pill pi-pill-warn' : 'pi-pill pi-pill-ok'} data-testid="save-status-pill">
                {syncing ? t.syncing : unsaved ? t.unsaved : t.saved}
              </span>
              <span className="pi-pill" data-testid="doc-rev-pill">
                r{doc.rev}
              </span>
            </>
          )}
        </div>

        <div className="pi-topbar-right">
          {doc && (
            <>
              <div className="pi-segmented">
                <button
                  type="button"
                  className={!sourceMode ? 'pi-seg-btn pi-seg-active' : 'pi-seg-btn'}
                  onClick={() => handleToggleSourceMode(false)}
                >
                  <BookOpen size={12} />
                  <span>{t.richMode}</span>
                </button>
                <button
                  type="button"
                  className={sourceMode ? 'pi-seg-btn pi-seg-active' : 'pi-seg-btn'}
                  onClick={() => handleToggleSourceMode(true)}
                >
                  <Code2 size={12} />
                  <span>{t.sourceMode}</span>
                </button>
              </div>
              {doc.history.length >= 2 && (
                <button
                  type="button"
                  className="pi-btn pi-btn-ghost pi-btn-sm"
                  data-testid="revert-btn"
                  title={t.revert}
                  disabled={busy}
                  onClick={() => void handleRevert()}
                >
                  <RotateCcw size={13} />
                  <span className="pi-hide-narrow">{t.revert}</span>
                </button>
              )}
              <button
                type="button"
                className="pi-btn pi-btn-ghost pi-btn-sm"
                data-testid="copy-feishu-btn"
                title={t.copyFeishu}
                onClick={() => void handleCopyFeishuRich()}
              >
                <Copy size={13} />
                <span className="pi-hide-narrow">{t.copyFeishu}</span>
              </button>
              <button
                type="button"
                className="pi-btn pi-btn-ghost pi-btn-sm"
                title={t.exportMd}
                onClick={() => void handleExport('md')}
              >
                <Download size={13} />
              </button>
              <button
                type="button"
                className="pi-btn pi-btn-primary pi-btn-sm"
                data-testid="save-workspace-btn"
                disabled={busy}
                onClick={() => void handleSaveWorkspace()}
              >
                <Save size={13} />
                <span>{t.saveBtn}</span>
              </button>
              <button
                type="button"
                className={rightOpen ? 'pi-btn pi-btn-subtle pi-btn-sm' : 'pi-btn pi-btn-ghost pi-btn-sm'}
                data-testid="toggle-review-btn"
                title={t.suggestions}
                onClick={() => setRightOpen((v) => !v)}
              >
                <PanelRight size={14} />
                {pendingSuggestionCount > 0 && <span className="pi-dot pi-dot-green" />}
                {openCommentCount > 0 && <span className="pi-dot pi-dot-amber" />}
                {pendingSuggestionCount + openCommentCount > 0 && (
                  <span>{pendingSuggestionCount + openCommentCount}</span>
                )}
              </button>
            </>
          )}
        </div>
      </header>

      {(errorMsg || statusToast) && (
        <div className={errorMsg ? 'pi-banner pi-banner-error' : 'pi-banner pi-banner-info'}>
          {errorMsg ?? statusToast}
        </div>
      )}

      <div className="pi-workspace">
        {/* Left Outline & Documents Rail */}
        {leftOpen && (
          <aside className="pi-left-rail">
            {doc && (
              <section className="pi-rail-section">
                <div className="pi-rail-heading">{t.outline}</div>
                {outline.length === 0 ? (
                  <div className="pi-rail-empty">{t.noHeadings}</div>
                ) : (
                  <nav className="pi-toc" aria-label="Outline">
                    {outline.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        className={`pi-toc-item pi-toc-l${item.level}`}
                        onClick={() => editorRef.current?.scrollToHeading(item)}
                      >
                        {item.title}
                      </button>
                    ))}
                  </nav>
                )}
              </section>
            )}

            <section className="pi-rail-section pi-rail-docs">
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
                {docs.map((item) => (
                  <button
                    key={item.docId}
                    type="button"
                    className={item.docId === doc?.docId ? 'pi-doc-row pi-doc-row-active' : 'pi-doc-row'}
                    onClick={async () => {
                      await flushSyncNow();
                      await loadDocument(item.docId);
                    }}
                  >
                    <div className="pi-doc-row-title">{item.title}</div>
                    <div className="pi-doc-row-meta">
                      <span>r{item.rev}</span>
                      {item.pendingSuggestionCount > 0 && (
                        <span className="pi-mini-tag pi-mini-green">+{item.pendingSuggestionCount}</span>
                      )}
                      {item.openCommentCount > 0 && (
                        <span className="pi-mini-tag pi-mini-amber">
                          <MessageSquare size={10} /> {item.openCommentCount}
                        </span>
                      )}
                    </div>
                  </button>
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
            </section>

            {wsFilesSupported && (
              <section className="pi-rail-section pi-rail-docs" data-testid="workspace-files-section">
                <div className="pi-rail-heading-row">
                  <button
                    type="button"
                    className="pi-ws-section-toggle"
                    data-testid="workspace-files-toggle"
                    onClick={() => setWsTreeOpen((v) => !v)}
                  >
                    {wsTreeOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                    <span className="pi-rail-heading">{t.workspaceFiles}</span>
                    {wsFileCount > 0 && <span className="pi-ws-count">{wsFileCount}</span>}
                  </button>
                  <button
                    type="button"
                    className="pi-icon-btn pi-icon-btn-xs"
                    data-testid="refresh-workspace-files-btn"
                    title={t.refreshFiles}
                    disabled={wsFilesLoading}
                    onClick={() => void refreshWorkspaceFiles()}
                  >
                    <RefreshCw size={11} />
                  </button>
                </div>
                {wsTreeOpen && (
                  <>
                    <div className="pi-ws-search-wrap">
                      <Search size={12} className="pi-ws-search-icon" />
                      <input
                        type="text"
                        className="pi-input pi-input-sm pi-ws-search-input"
                        data-testid="workspace-files-filter"
                        placeholder={t.filterWorkspaceFiles}
                        value={wsFilter}
                        onChange={(e) => setWsFilter(e.target.value)}
                      />
                    </div>
                    <div className="pi-ws-tree" data-testid="workspace-files-tree">
                      {wsTree.length === 0 ? (
                        <div className="pi-rail-empty">
                          {wsFilter.trim() ? t.noMatchingFiles : t.noWorkspaceFiles}
                        </div>
                      ) : (
                        renderWorkspaceTreeNodes(wsTree)
                      )}
                    </div>
                    {wsFilesTruncated && (
                      <div className="pi-ws-truncated">{t.workspaceFilesTruncated}</div>
                    )}
                  </>
                )}
              </section>
            )}
          </aside>
        )}

        {/* Center Feishu Document Canvas */}
        <main className="pi-canvas-scroll">
          {loading ? (
            <div className="pi-center-state">{t.loading}</div>
          ) : !doc ? (
            <div className="pi-welcome" data-testid="docs-welcome">
              <h1 className="pi-welcome-title">{t.welcomeTitle}</h1>
              <p className="pi-welcome-sub">{t.welcomeSubtitle}</p>
              <div className="pi-tpl-grid">
                <button
                  type="button"
                  className="pi-tpl-card"
                  data-testid="tpl-blank"
                  disabled={busy}
                  onClick={() => void handleCreateDoc('blank')}
                >
                  <span className="pi-tpl-icon-wrap pi-tpl-blue">
                    <FileText size={18} />
                  </span>
                  <span className="pi-tpl-title">{t.tplBlank}</span>
                  <span className="pi-tpl-desc">{t.tplBlankDesc}</span>
                </button>
                <button
                  type="button"
                  className="pi-tpl-card"
                  data-testid="tpl-rfc"
                  disabled={busy}
                  onClick={() => void handleCreateDoc('rfc')}
                >
                  <span className="pi-tpl-icon-wrap pi-tpl-purple">
                    <Blocks size={18} />
                  </span>
                  <span className="pi-tpl-title">{t.tplRfc}</span>
                  <span className="pi-tpl-desc">{t.tplRfcDesc}</span>
                </button>
                <button
                  type="button"
                  className="pi-tpl-card"
                  data-testid="tpl-prd"
                  disabled={busy}
                  onClick={() => void handleCreateDoc('prd')}
                >
                  <span className="pi-tpl-icon-wrap pi-tpl-green">
                    <Target size={18} />
                  </span>
                  <span className="pi-tpl-title">{t.tplPrd}</span>
                  <span className="pi-tpl-desc">{t.tplPrdDesc}</span>
                </button>
                <button
                  type="button"
                  className="pi-tpl-card"
                  data-testid="tpl-meeting"
                  disabled={busy}
                  onClick={() => void handleCreateDoc('meeting')}
                >
                  <span className="pi-tpl-icon-wrap pi-tpl-amber">
                    <ClipboardList size={18} />
                  </span>
                  <span className="pi-tpl-title">{t.tplMeeting}</span>
                  <span className="pi-tpl-desc">{t.tplMeetingDesc}</span>
                </button>
              </div>
              <div className="pi-welcome-open">
                <input
                  type="text"
                  className="pi-input"
                  placeholder={t.openPathPlaceholder}
                  value={openPathInput}
                  onChange={(e) => setOpenPathInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleOpenWorkspaceFile();
                  }}
                />
                <button
                  type="button"
                  className="pi-btn pi-btn-primary"
                  disabled={!openPathInput.trim() || busy}
                  onClick={() => void handleOpenWorkspaceFile()}
                >
                  {t.openBtn}
                </button>
              </div>
            </div>
          ) : (
            <article className="pi-paper">
              <div className="pi-paper-header">
                <input
                  type="text"
                  className="pi-doc-title-input"
                  data-testid="doc-title-input"
                  placeholder={t.untitled}
                  value={titleDraft}
                  onChange={(e) => {
                    const val = e.target.value;
                    setTitleDraft(val);
                    pendingTitleRef.current = val;
                    void setHostFlags({ dirty: true });
                    scheduleSync();
                  }}
                />
                <div className="pi-doc-meta">
                  <span>
                    {stats.words} {t.wordsUnit}
                  </span>
                  <span>·</span>
                  <span>
                    {stats.readMinutes} {t.minRead}
                  </span>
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
                    onChange={(e) => {
                      const md = e.target.value;
                      setSourceDraft(md);
                      handleMarkdownChange(md);
                    }}
                  />
                </div>
              ) : (
                <BlockNoteDocEditor
                  ref={editorRef}
                  docKey={doc.docId}
                  initialMarkdown={doc.markdown}
                  locale={locale}
                  theme={theme}
                  comments={doc.comments}
                  suggestions={doc.suggestions}
                  activeCommentId={activeCommentId}
                  activeSuggestionId={activeSuggestionId}
                  onMarkdownChange={handleMarkdownChange}
                  onAddComment={handleAddComment}
                  onAskAi={handleAskAiOnSelection}
                  onSelectComment={(id) => {
                    setActiveCommentId(id);
                    setRightOpen(true);
                    setReviewTab('comments');
                  }}
                  onSelectSuggestion={(id) => {
                    setActiveSuggestionId(id);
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

        {/* Right Feishu-style Review Panel */}
        {doc && rightOpen && (
          <ReviewPanel
            tab={reviewTab}
            onTabChange={setReviewTab}
            locale={locale}
            suggestions={doc.suggestions}
            comments={doc.comments}
            activeSuggestionId={activeSuggestionId}
            activeCommentId={activeCommentId}
            busy={busy}
            onSelectSuggestion={(id, anchor) => {
              setActiveSuggestionId(id);
              editorRef.current?.scrollToAnchor(anchor);
            }}
            onResolveSuggestion={handleResolveSuggestion}
            onSelectComment={(id, anchor) => {
              setActiveCommentId(id);
              editorRef.current?.scrollToAnchor(anchor);
            }}
            onReplyComment={handleReplyComment}
            onToggleResolveComment={handleToggleResolveComment}
            onDeleteComment={handleDeleteComment}
            onDispatchAllCommentsToAi={handleDispatchAllCommentsToAi}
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
                if (e.key === 'Enter') void handleOpenWorkspaceFile();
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
                onClick={() => void handleOpenWorkspaceFile()}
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
