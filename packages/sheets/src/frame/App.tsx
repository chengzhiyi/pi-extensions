/**
 * Main React UI for the hosted v2 @chengzhiyi/pi-sheets iframe.
 * Combines a compact spreadsheet toolbar, human-edit lock inspector,
 * conflict review banner for Agent patch proposals, and the Univer Sheets canvas.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  normalizeRevisionEntityId,
  parseHostedFileContentId,
  type HostedViewMount,
} from '@chengzhiyi/pi-web-protocol';
import type {
  CellConflictDiff,
  HumanLockMap,
  PatchProposal,
  SheetWorkbookData,
  WorkbookSummary,
} from '../contract/types.ts';
import { createWorkbookData } from '../workbook/model.ts';
import {
  downloadBlob,
  hostState,
  invokeAction,
  isHosted,
  lifecycle,
  mountedPromise,
  notifyHost,
  setHostFlags,
  subscribeHost,
} from './host.ts';
import { type EditedCellCoord, UniverSheetBridge } from './univer-bridge.ts';

interface LoadedDocument {
  docId: string;
  title: string;
  rev: number;
  path: string | null;
  savedRev: number | null;
  workbook: SheetWorkbookData;
  humanEditedCells: HumanLockMap;
  proposals: Array<Omit<PatchProposal, 'ops' | 'safeOps'>>;
  changes: Array<{ rev: number; title: string; at: string; reverted: boolean; undoable: boolean }>;
}

interface GlobalSheetsHandle {
  ready: boolean;
  docId: string | null;
  rev: number;
  errors: string[];
  bridge: UniverSheetBridge | null;
  flush: () => Promise<void>;
  refresh: () => Promise<void>;
}

declare global {
  var __piSheets: GlobalSheetsHandle | undefined;
}

const COPY = {
  en: {
    brand: 'Sheets',
    newSheet: 'New',
    openFile: 'Open',
    importFile: 'Import',
    save: 'Save',
    exportXlsx: 'Export .xlsx',
    exportCsv: 'Export .csv',
    appView: 'App View',
    gridView: 'Edit Grid',
    undoAgent: 'Undo Agent',
    lockedBadge: (n: number) => `${n} protected`,
    conflictBadge: (n: number) => `${n} conflict${n > 1 ? 's' : ''} · Review`,
    reviewLater: 'Review later',
    noLocked: 'No human-edited locks yet. Edit any cell to protect it from Agent overwrites.',
    unlock: 'Unlock',
    unlockAll: 'Unlock all',
    syncing: 'Syncing…',
    saved: 'Saved',
    unsaved: 'Unsaved',
    emptyTitle: 'No workbook open yet',
    emptySubtitle: 'Create a spreadsheet, import a local .csv / .xlsx file, or ask the Agent to build one from workspace files.',
    createBlank: 'Create workbook',
    openPromptTitle: 'Open workspace file (.xlsx, .csv, .pisheet)',
    openPlaceholder: 'sheets/budget.xlsx',
    cancel: 'Cancel',
    confirmOpen: 'Open',
    reviewTitle: 'Agent patch conflicts with your edits',
    reviewSummary: (safe: number, conflicts: number) =>
      `${safe} non-conflicting change(s) ready · ${conflicts} protected cell(s) preserved`,
    applySafe: 'Apply non-conflicting changes',
    keepOriginal: 'Keep original',
    colCell: 'Cell',
    colYours: 'Your value (protected)',
    colProposed: 'Agent proposed',
    statusAppliedSafe: 'Applied non-conflicting changes; your edits were preserved.',
    statusKeptOriginal: 'Kept original workbook; Agent proposal dismissed.',
    statusSaved: (p: string) => `Saved to ${p}`,
    statusExported: (n: string) => `Exported ${n}`,
  },
  zh: {
    brand: '表格',
    newSheet: '新建',
    openFile: '打开',
    importFile: '导入',
    save: '保存',
    exportXlsx: '导出 .xlsx',
    exportCsv: '导出 .csv',
    appView: '系统视图',
    gridView: '表格编辑',
    undoAgent: '撤销 AI 修改',
    lockedBadge: (n: number) => `已保护 ${n} 格`,
    conflictBadge: (n: number) => `${n} 处冲突 · 待审阅`,
    reviewLater: '稍后处理',
    noLocked: '暂无手改锁定单元格。在画布中修改任意单元格后，AI 后续更新不会静默覆盖它。',
    unlock: '解锁',
    unlockAll: '全部解锁',
    syncing: '同步中…',
    saved: '已保存',
    unsaved: '未保存',
    emptyTitle: '当前没有打开的工作簿',
    emptySubtitle: '可以新建表格、导入本地 .csv / .xlsx 文件，或让 Agent 直接从工作区目录生成带公式的多 Sheet 工作簿。',
    createBlank: '新建工作簿',
    openPromptTitle: '打开工作区文件（.xlsx / .csv / .pisheet）',
    openPlaceholder: 'sheets/budget.xlsx',
    cancel: '取消',
    confirmOpen: '打开',
    reviewTitle: 'Agent 修改与你的手改单元格存在冲突',
    reviewSummary: (safe: number, conflicts: number) =>
      `${safe} 处非冲突修改可安全合并 · ${conflicts} 处手改单元格已保护`,
    applySafe: '应用非冲突修改',
    keepOriginal: '保留原表',
    colCell: '单元格',
    colYours: '你的内容（已保护）',
    colProposed: 'Agent 建议值',
    statusAppliedSafe: '已应用所有非冲突修改，你的手改单元格保持不变。',
    statusKeptOriginal: '已保留原表并忽略本次冲突提案。',
    statusSaved: (p: string) => `已保存到 ${p}`,
    statusExported: (n: string) => `已导出 ${n}`,
  },
} as const;

function extractEditorFilePath(m: HostedViewMount | null | undefined): string | null {
  if (!m || m.kind !== 'editor') return null;
  if (typeof m.filePath === 'string' && m.filePath.trim()) return m.filePath.trim();
  return parseHostedFileContentId(m.contentId);
}

function extractEditorDocId(m: HostedViewMount | null | undefined): string | null {
  if (!m || m.kind !== 'editor' || !m.contentId) return null;
  if (extractEditorFilePath(m)) return null;
  const id = m.contentId.replace(/^sheet:/, '').trim();
  return id || null;
}

function formatCellValue(v: { value: string | number | boolean | null; formula: string | null }): string {
  if (v.formula) {
    return v.value !== null && v.value !== '' ? `${v.formula} (${String(v.value)})` : v.formula;
  }
  if (v.value === null || v.value === '') return '(empty)';
  return String(v.value);
}

function createStandaloneSample(): LoadedDocument {
  const wb = createWorkbookData('Q4 Budget Demo', [
    {
      name: 'Summary',
      freezeHeaderRow: true,
      columnWidths: { A: 180, B: 110, C: 120, D: 130 },
      rows: [
        ['Item', 'Qty', 'Unit Price', 'Subtotal'],
        ['Cloud Servers', 4, 120, '=B2*C2'],
        ['Domain & DNS', 2, 35, '=B3*C3'],
        ['Design Assets', 3, 60, '=B4*C4'],
        ['Total', '', '', '=SUM(D2:D4)'],
      ],
    },
    {
      name: 'Notes',
      rows: [
        ['Field', 'Detail'],
        ['Engine', 'Univer Sheets Core (Apache-2.0)'],
        ['Mode', 'Standalone Offline Preview'],
      ],
    },
  ]);
  return {
    docId: 'demo',
    title: wb.name,
    rev: 1,
    path: null,
    savedRev: null,
    workbook: wb,
    humanEditedCells: {},
    proposals: [],
    changes: [],
  };
}

export function App() {
  const [mount, setMount] = useState<HostedViewMount | null>(hostState.mount);
  const [workbooks, setWorkbooks] = useState<WorkbookSummary[]>([]);
  const [doc, setDoc] = useState<LoadedDocument | null>(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showLocks, setShowLocks] = useState(false);
  const [showConflictModal, setShowConflictModal] = useState(false);
  const [showOpenDialog, setShowOpenDialog] = useState(false);
  const [openPath, setOpenPath] = useState('');
  const [appView, setAppView] = useState(false);

  const locale: 'zh' | 'en' = mount?.locale?.startsWith('zh') ? 'zh' : 'en';
  const theme: 'light' | 'dark' = mount?.theme === 'dark' ? 'dark' : 'light';
  const t = COPY[locale];

  const containerRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const bridgeRef = useRef<UniverSheetBridge | null>(null);
  const docRef = useRef<LoadedDocument | null>(null);
  const dirtyRef = useRef(false);
  const syncingRef = useRef(false);
  const frozenRef = useRef(false);
  const pendingEditsRef = useRef<EditedCellCoord[]>([]);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const errorsRef = useRef<string[]>([]);
  const lastViewSyncKeyRef = useRef<string | null>(null);
  const lastProposalIdRef = useRef<string | null>(null);
  const activeSyncPromiseRef = useRef<Promise<void> | null>(null);
  const revisionEpochRef = useRef(0);

  docRef.current = doc;
  dirtyRef.current = dirty;

  const pushError = useCallback((err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    errorsRef.current = [...errorsRef.current, message].slice(-20);
    setErrorMsg(message);
    void notifyHost(message, 'error');
  }, []);

  const syncNow = useCallback(async () => {
    if (!isHosted || !docRef.current || !bridgeRef.current) return;
    if (!dirtyRef.current && pendingEditsRef.current.length === 0) return;
    if (syncingRef.current) return;

    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }

    const current = docRef.current;
    const editedCells = pendingEditsRef.current.splice(0, pendingEditsRef.current.length);
    const epoch = revisionEpochRef.current;
    syncingRef.current = true;
    setBusy(true);
    void setHostFlags({ busy: true, dirty: true });

    const work = (async () => {
      try {
        const snapshot = await bridgeRef.current?.saveSnapshot();
        if (!snapshot || revisionEpochRef.current !== epoch) return;
        const res = await invokeAction<{
          rev: number;
          newlyLocked: string[];
          humanEditedCells: HumanLockMap;
        }>('sync', {
          docId: current.docId,
          baseRev: current.rev,
          workbook: snapshot,
          editedCells,
        });
        if (revisionEpochRef.current !== epoch) return;
        setDoc((prev) =>
          prev && prev.docId === current.docId
            ? { ...prev, rev: res.rev, workbook: snapshot, humanEditedCells: res.humanEditedCells }
            : prev,
        );
        setDirty(false);
        void setHostFlags({ dirty: false, busy: false });
        setErrorMsg(null);
      } catch (error) {
        if (revisionEpochRef.current !== epoch) return;
        const errObj = error as Error & { reason?: string };
        if (errObj?.reason === 'stale_base') {
          // Reload latest server revision so user never loses visibility of updates
          const fresh = await invokeAction<LoadedDocument>('get', { docId: current.docId });
          if (revisionEpochRef.current !== epoch) return;
          setDoc(fresh);
          bridgeRef.current?.loadSnapshot(fresh.workbook);
          setDirty(false);
          void setHostFlags({ dirty: false, busy: false });
        } else {
          pushError(error);
          void setHostFlags({ busy: false });
        }
      } finally {
        syncingRef.current = false;
        setBusy(false);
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
  }, [pushError]);

  const scheduleSync = useCallback(
    (editedCells: EditedCellCoord[]) => {
      if (frozenRef.current) return;
      if (editedCells.length > 0) {
        pendingEditsRef.current.push(...editedCells);
      }
      setDirty(true);
      void setHostFlags({ dirty: true });
      if (!isHosted) return;
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      syncTimerRef.current = setTimeout(() => {
        void syncNow();
      }, 450);
    },
    [syncNow],
  );

  const loadDocument = useCallback(
    async (docId: string, forceReload = false) => {
      if (!isHosted) return;
      if (forceReload && syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      const current = docRef.current;
      const pendingCount = current?.proposals.filter((p) => p.status === 'pending').length ?? 0;
      const res = await invokeAction<LoadedDocument & { unchanged?: boolean }>('get', {
        docId,
        ...(current && current.docId === docId && !forceReload
          ? { sinceRev: current.rev, sinceProposals: pendingCount }
          : {}),
      });
      if (res.unchanged) return;
      setDoc(res);
      const nextMode = res.workbook.custom?.viewMode;
      const syncKey = `${res.docId}:${typeof nextMode === 'string' ? nextMode : ''}`;
      if (lastViewSyncKeyRef.current !== syncKey && (nextMode === 'app' || nextMode === 'grid')) {
        lastViewSyncKeyRef.current = syncKey;
        setAppView(nextMode === 'app');
      }
      setDirty(false);
      pendingEditsRef.current = [];
      void setHostFlags({ dirty: false, busy: false });
      bridgeRef.current?.loadSnapshot(res.workbook);
    },
    [],
  );

  const openedMountFileRef = useRef<string | null>(null);

  const refreshWorkspace = useCallback(async () => {
    if (!isHosted || frozenRef.current) return;
    try {
      const requestedFile = extractEditorFilePath(hostState.mount);
      if (requestedFile && openedMountFileRef.current !== requestedFile) {
        const opened = await invokeAction<{ docId: string }>('open', { path: requestedFile });
        openedMountFileRef.current = requestedFile;
        const list = await invokeAction<WorkbookSummary[]>('list', {});
        setWorkbooks(list);
        await loadDocument(opened.docId, true);
        return;
      }
      const list = await invokeAction<WorkbookSummary[]>('list', {});
      setWorkbooks(list);
      const requestedId = extractEditorDocId(hostState.mount);
      const targetId = requestedId || docRef.current?.docId || list[0]?.docId;
      if (targetId && !dirtyRef.current && !syncingRef.current) {
        await loadDocument(targetId);
      }
    } catch (error) {
      pushError(error);
    }
  }, [loadDocument, pushError]);

  const shouldMountCanvas = !isHosted || (mount !== null && mount.kind !== 'controller');

  // Mount Univer canvas once when container is ready (skip for headless controller mounts)
  useEffect(() => {
    if (!shouldMountCanvas) return;
    if (!containerRef.current) return;
    if (bridgeRef.current) return;

    const bridge = new UniverSheetBridge({
      container: containerRef.current,
      locale,
      darkMode: theme === 'dark',
      onUserMutation: (cells) => scheduleSync(cells),
    });
    bridgeRef.current = bridge;

    if (!isHosted) {
      const sample = createStandaloneSample();
      setDoc(sample);
      bridge.loadSnapshot(sample.workbook);
    } else if (docRef.current) {
      bridge.loadSnapshot(docRef.current.workbook);
    }

    globalThis.__piSheets = {
      ready: true,
      docId: docRef.current?.docId ?? null,
      rev: docRef.current?.rev ?? 0,
      errors: errorsRef.current,
      bridge,
      flush: syncNow,
      refresh: refreshWorkspace,
    };

    return () => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      bridge.dispose();
      bridgeRef.current = null;
    };
    // Initialize Univer once per visible frame mount; theme updates use setDarkMode dynamically
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shouldMountCanvas]);

  // Keep debug handle synced
  useEffect(() => {
    if (globalThis.__piSheets) {
      globalThis.__piSheets.docId = doc?.docId ?? null;
      globalThis.__piSheets.rev = doc?.rev ?? 0;
      globalThis.__piSheets.errors = errorsRef.current;
    }
  }, [doc]);

  // Sync theme attribute and Univer dark mode
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    bridgeRef.current?.setDarkMode(theme === 'dark');
  }, [theme]);

  // Reflow Univer viewport when toggling System App View vs Grid Edit View
  useEffect(() => {
    const raf = requestAnimationFrame(() => {
      window.dispatchEvent(new Event('resize'));
    });
    return () => cancelAnimationFrame(raf);
  }, [appView]);

  // Subscribe to host mount changes & register lifecycle hooks
  useEffect(() => {
    const unsub = subscribeHost(() => {
      setMount(hostState.mount ? { ...hostState.mount } : null);
    });

    lifecycle.onMountChange = (nextMount) => {
      setMount({ ...nextMount });
      const target = extractEditorDocId(nextMount);
      if (target && target !== docRef.current?.docId) {
        void loadDocument(target, true);
      }
    };
    lifecycle.flush = async () => {
      await syncNow();
    };
    lifecycle.freeze = () => {
      frozenRef.current = true;
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
    };
    lifecycle.restore = () => {
      frozenRef.current = false;
      void refreshWorkspace();
    };
    lifecycle.onRevisionChanged = async (event) => {
      const current = docRef.current;
      if (!current) return;
      const normalizedEntityId = normalizeRevisionEntityId(event.entityId, 'sheet:') ?? event.entityId;
      const fileMatch =
        normalizedEntityId.startsWith('file:') &&
        current.path !== null &&
        current.path === normalizedEntityId.slice('file:'.length);
      if (normalizedEntityId !== current.docId && !fileMatch) return;
      if (!event.forceReload && (dirtyRef.current || syncingRef.current)) return;
      revisionEpochRef.current += 1;
      if (syncTimerRef.current) {
        clearTimeout(syncTimerRef.current);
        syncTimerRef.current = null;
      }
      pendingEditsRef.current = [];
      dirtyRef.current = false;
      setDirty(false);
      if (activeSyncPromiseRef.current) {
        await activeSyncPromiseRef.current.catch(() => undefined);
      }
      await setHostFlags({ dirty: false, busy: false });
      await loadDocument(current.docId, true);
    };
    lifecycle.dispose = () => {
      frozenRef.current = true;
      bridgeRef.current?.dispose();
      bridgeRef.current = null;
    };

    if (isHosted) {
      void mountedPromise.then(async (initialMount) => {
        setMount(initialMount);
        if (initialMount.kind === 'controller') return;
        await refreshWorkspace();
      });
    }

    return unsub;
  }, [loadDocument, refreshWorkspace, syncNow]);

  // Background poll to pick up Agent tool mutations and conflict proposals
  useEffect(() => {
    if (!isHosted) return;
    const timer = setInterval(() => {
      if (frozenRef.current || dirtyRef.current || syncingRef.current) return;
      if (hostState.mount?.kind === 'controller' || hostState.mount?.visible === false) return;
      void refreshWorkspace();
    }, 1800);
    return () => clearInterval(timer);
  }, [refreshWorkspace]);

  const handleCreateNew = async () => {
    if (!isHosted) {
      const sample = createStandaloneSample();
      setDoc(sample);
      bridgeRef.current?.loadSnapshot(sample.workbook);
      return;
    }
    setBusy(true);
    try {
      const created = await invokeAction<{ docId: string }>('create', { title: 'Untitled Workbook' });
      const list = await invokeAction<WorkbookSummary[]>('list', {});
      setWorkbooks(list);
      await loadDocument(created.docId, true);
    } catch (error) {
      pushError(error);
    } finally {
      setBusy(false);
    }
  };

  const handleOpenWorkspaceFile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!openPath.trim() || !isHosted) return;
    setBusy(true);
    try {
      const opened = await invokeAction<{ docId: string }>('open', { path: openPath.trim() });
      setShowOpenDialog(false);
      setOpenPath('');
      const list = await invokeAction<WorkbookSummary[]>('list', {});
      setWorkbooks(list);
      await loadDocument(opened.docId, true);
    } catch (error) {
      pushError(error);
    } finally {
      setBusy(false);
    }
  };

  const handleLocalFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !isHosted) return;
    setBusy(true);
    try {
      const buffer = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < buffer.length; i += 1) binary += String.fromCharCode(buffer[i]);
      const base64 = btoa(binary);
      const imported = await invokeAction<{ docId: string }>('import_file', {
        name: file.name,
        base64,
      });
      const list = await invokeAction<WorkbookSummary[]>('list', {});
      setWorkbooks(list);
      await loadDocument(imported.docId, true);
    } catch (error) {
      pushError(error);
    } finally {
      setBusy(false);
    }
  };

  const handleSave = async () => {
    if (!doc || !isHosted) return;
    await syncNow();
    setBusy(true);
    try {
      const saved = await invokeAction<{ path: string; rev: number }>('save', {
        docId: doc.docId,
        path: doc.path ?? undefined,
      });
      setDoc((prev) => (prev ? { ...prev, path: saved.path, savedRev: saved.rev } : prev));
      void notifyHost(t.statusSaved(saved.path), 'info');
    } catch (error) {
      pushError(error);
    } finally {
      setBusy(false);
    }
  };

  const handleExport = async (format: 'xlsx' | 'csv') => {
    if (!doc) return;
    if (isHosted) {
      await syncNow();
      setBusy(true);
      try {
        const exported = await invokeAction<{ name: string; mimeType: string; base64: string }>('export_bytes', {
          docId: doc.docId,
          format,
        });
        const raw = atob(exported.base64);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
        await downloadBlob(new Blob([bytes], { type: exported.mimeType }), exported.name);
        void notifyHost(t.statusExported(exported.name), 'info');
      } catch (error) {
        pushError(error);
      } finally {
        setBusy(false);
      }
    }
  };

  const handleResolveProposal = async (proposalId: string, mode: 'non_conflicting' | 'reject' | 'accept_all') => {
    if (!doc || !isHosted) return;
    setBusy(true);
    try {
      await invokeAction('resolve_proposal', { docId: doc.docId, proposalId, mode });
      await loadDocument(doc.docId, true);
      void notifyHost(mode === 'reject' ? t.statusKeptOriginal : t.statusAppliedSafe, 'info');
    } catch (error) {
      pushError(error);
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async (keys?: string[]) => {
    if (!doc || !isHosted) return;
    setBusy(true);
    try {
      const res = await invokeAction<{ humanEditedCells: HumanLockMap }>('unlock_cells', {
        docId: doc.docId,
        ...(keys ? { keys } : { all: true }),
      });
      setDoc((prev) => (prev ? { ...prev, humanEditedCells: res.humanEditedCells } : prev));
    } catch (error) {
      pushError(error);
    } finally {
      setBusy(false);
    }
  };

  const handleRevertAgent = async () => {
    if (!doc || !isHosted) return;
    setBusy(true);
    try {
      await invokeAction('revert', { docId: doc.docId });
      await loadDocument(doc.docId, true);
    } catch (error) {
      pushError(error);
    } finally {
      setBusy(false);
    }
  };

  const pendingProposal = useMemo(
    () => doc?.proposals.find((p) => p.status === 'pending') ?? null,
    [doc],
  );
  useEffect(() => {
    const nextId = pendingProposal?.id ?? null;
    if (nextId && nextId !== lastProposalIdRef.current) {
      setShowConflictModal(true);
    } else if (!nextId) {
      setShowConflictModal(false);
    }
    lastProposalIdRef.current = nextId;
  }, [pendingProposal?.id]);
  const lockedList = useMemo(() => Object.entries(doc?.humanEditedCells ?? {}), [doc]);
  const canUndoAgent = useMemo(() => !!doc?.changes.some((c) => c.undoable), [doc]);

  // Controller mount stays headless (no visible UI)
  if (mount?.kind === 'controller') {
    return null;
  }

  return (
    <div className="ps-shell" data-theme={theme} data-app-view={appView ? 'true' : 'false'}>
      <header className="ps-toolbar">
        <div className="ps-toolbar-left">
          <span className="ps-brand">{t.brand}</span>
          {workbooks.length > 0 && (
            <select
              className="ps-select"
              aria-label="Workbook selector"
              value={doc?.docId ?? ''}
              onChange={(e) => {
                if (e.target.value) void loadDocument(e.target.value, true);
              }}
            >
              {workbooks.map((wb) => (
                <option key={wb.docId} value={wb.docId}>
                  {wb.title}
                </option>
              ))}
            </select>
          )}
          {doc && workbooks.length === 0 && <span className="ps-doc-title">{doc.title}</span>}
          {doc && (
            <span className="ps-status-pill" data-state={dirty || busy ? 'dirty' : 'clean'}>
              {busy || dirty ? t.syncing : doc.savedRev === doc.rev && doc.path ? t.saved : `rev ${doc.rev}`}
            </span>
          )}
        </div>

        <div className="ps-toolbar-right">
          <button type="button" className="ps-btn" onClick={handleCreateNew} disabled={busy}>
            + {t.newSheet}
          </button>
          {isHosted && (
            <>
              <button type="button" className="ps-btn" onClick={() => setShowOpenDialog(true)} disabled={busy}>
                {t.openFile}
              </button>
              <button
                type="button"
                className="ps-btn"
                onClick={() => fileInputRef.current?.click()}
                disabled={busy}
              >
                {t.importFile}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                accept=".xlsx,.csv,.pisheet"
                className="ps-hidden"
                onChange={handleLocalFileChange}
              />
            </>
          )}
          {doc && (
            <button
              type="button"
              className="ps-btn ps-btn-view"
              data-active={appView ? 'true' : 'false'}
              data-testid="toggle-app-view-btn"
              onClick={() => setAppView((v) => !v)}
            >
              {appView ? t.gridView : t.appView}
            </button>
          )}
          {doc && isHosted && (
            <>
              <button type="button" className="ps-btn" onClick={handleSave} disabled={busy}>
                {t.save}
              </button>
              <button type="button" className="ps-btn" onClick={() => void handleExport('xlsx')} disabled={busy}>
                {t.exportXlsx}
              </button>
              <button type="button" className="ps-btn" onClick={() => void handleExport('csv')} disabled={busy}>
                {t.exportCsv}
              </button>
            </>
          )}
          {canUndoAgent && (
            <button type="button" className="ps-btn" onClick={handleRevertAgent} disabled={busy}>
              {t.undoAgent}
            </button>
          )}
          {pendingProposal && (
            <button
              type="button"
              className="ps-btn ps-btn-conflict"
              data-testid="open-conflict-modal-btn"
              onClick={() => setShowConflictModal(true)}
            >
              <span className="ps-conflict-dot" aria-hidden="true" />
              {t.conflictBadge(pendingProposal.conflicts.length)}
            </button>
          )}
          {doc && (
            <div className="ps-lock-wrap">
              <button
                type="button"
                className="ps-btn ps-btn-lock"
                data-active={lockedList.length > 0 ? 'true' : 'false'}
                onClick={() => setShowLocks((v) => !v)}
              >
                {t.lockedBadge(lockedList.length)}
              </button>
              {showLocks && (
                <div className="ps-popover" role="dialog" aria-label="Protected cells">
                  <div className="ps-popover-head">
                    <strong>{t.lockedBadge(lockedList.length)}</strong>
                    {lockedList.length > 0 && isHosted && (
                      <button type="button" className="ps-link-btn" onClick={() => void handleUnlock()}>
                        {t.unlockAll}
                      </button>
                    )}
                  </div>
                  {lockedList.length === 0 ? (
                    <p className="ps-popover-empty">{t.noLocked}</p>
                  ) : (
                    <ul className="ps-lock-list">
                      {lockedList.map(([key, lock]) => (
                        <li key={key} className="ps-lock-item">
                          <div>
                            <span className="ps-mono">
                              {lock.sheetName}!{lock.a1}
                            </span>
                            <span className="ps-lock-val">
                              {formatCellValue({ value: lock.value, formula: lock.formula })}
                            </span>
                          </div>
                          {isHosted && (
                            <button
                              type="button"
                              className="ps-link-btn"
                              onClick={() => void handleUnlock([key])}
                            >
                              {t.unlock}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      {errorMsg && (
        <div className="ps-error-bar" role="alert">
          <span>{errorMsg}</span>
          <button type="button" className="ps-link-btn" onClick={() => setErrorMsg(null)}>
            ×
          </button>
        </div>
      )}

      {pendingProposal && showConflictModal && (
        <div
          className="ps-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={t.reviewTitle}
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowConflictModal(false);
          }}
        >
          <section className="ps-modal ps-conflict-modal" data-testid="conflict-review-banner">
            <div className="ps-conflict-head">
              <div className="ps-conflict-head-main">
                <span className="ps-conflict-pill">{t.conflictBadge(pendingProposal.conflicts.length)}</span>
                <h3 className="ps-conflict-title">{pendingProposal.title || t.reviewTitle}</h3>
                <p className="ps-conflict-meta">
                  {t.reviewSummary(
                    pendingProposal.nonConflictingPreview.length,
                    pendingProposal.conflicts.length,
                  )}
                </p>
              </div>
              <button
                type="button"
                className="ps-modal-close"
                aria-label={t.reviewLater}
                onClick={() => setShowConflictModal(false)}
              >
                ×
              </button>
            </div>

            <div className="ps-diff-table-wrap">
              <table className="ps-diff-table">
                <thead>
                  <tr>
                    <th>{t.colCell}</th>
                    <th>{t.colYours}</th>
                    <th>{t.colProposed}</th>
                  </tr>
                </thead>
                <tbody>
                  {pendingProposal.conflicts.slice(0, 12).map((c: CellConflictDiff) => (
                    <tr key={c.key}>
                      <td className="ps-mono">
                        {c.sheetName}!{c.a1}
                      </td>
                      <td>
                        <span className="ps-val-chip ps-val-current">{formatCellValue(c.current)}</span>
                      </td>
                      <td>
                        <span className="ps-val-chip ps-val-proposed">{formatCellValue(c.proposed)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="ps-conflict-footer">
              <button
                type="button"
                className="ps-btn ps-btn-ghost"
                disabled={busy}
                onClick={() => setShowConflictModal(false)}
              >
                {t.reviewLater}
              </button>
              <div className="ps-review-actions">
                <button
                  type="button"
                  className="ps-btn"
                  data-testid="keep-original-btn"
                  disabled={busy}
                  onClick={() => void handleResolveProposal(pendingProposal.id, 'reject')}
                >
                  {t.keepOriginal}
                </button>
                <button
                  type="button"
                  className="ps-btn ps-btn-primary"
                  data-testid="apply-non-conflicting-btn"
                  disabled={busy}
                  onClick={() => void handleResolveProposal(pendingProposal.id, 'non_conflicting')}
                >
                  {t.applySafe}
                </button>
              </div>
            </div>
          </section>
        </div>
      )}

      {showOpenDialog && (
        <div className="ps-modal-backdrop" role="dialog" aria-modal="true" aria-label={t.openPromptTitle}>
          <form className="ps-modal" onSubmit={handleOpenWorkspaceFile}>
            <h3>{t.openPromptTitle}</h3>
            <input
              type="text"
              className="ps-input"
              placeholder={t.openPlaceholder}
              value={openPath}
              onChange={(e) => setOpenPath(e.target.value)}
              autoFocus
            />
            <div className="ps-modal-actions">
              <button type="button" className="ps-btn" onClick={() => setShowOpenDialog(false)}>
                {t.cancel}
              </button>
              <button type="submit" className="ps-btn ps-btn-primary" disabled={!openPath.trim() || busy}>
                {t.confirmOpen}
              </button>
            </div>
          </form>
        </div>
      )}

      <main className="ps-canvas-stage">
        {!doc && isHosted && (
          <div className="ps-empty-overlay">
            <h2>{t.emptyTitle}</h2>
            <p>{t.emptySubtitle}</p>
            <button type="button" className="ps-btn ps-btn-primary" onClick={handleCreateNew} disabled={busy}>
              + {t.createBlank}
            </button>
          </div>
        )}
        <div ref={containerRef} className="ps-univer-host" data-testid="univer-canvas-host" />
      </main>
    </div>
  );
}
