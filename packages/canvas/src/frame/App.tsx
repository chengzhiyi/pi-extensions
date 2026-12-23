/**
 * Minimalist Local-First Spatial Multimodal Canvas (`@chengzhiyi/pi-canvas`).
 * Ruthless subtraction aligned with Flora / TapNow / Lovart:
 * - Zero top toolbars, zero Four-Gate default chrome, zero bottom composer collision
 * - Silent auto-save + quiet top-left document pill (`title + ⋯`)
 * - Ultra-clean 2-icon left floating rail (`+ Add Node` & `⊞ Workspace Assets`)
 * - Real typed nodes created directly in workspace (Text, Image, Video, Audio, Docs, Excalidraw, 3D, Sheets)
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  parseHostedFileContentId,
  type AssetsListResult,
  type HostedViewMount,
  type PeerAdapterPeer,
  type WorkflowJobView,
  type WorkspaceAssetSnapshot,
  type WorkspaceAssetView,
} from '@chengzhiyi/pi-web-protocol';
import {
  Background,
  BackgroundVariant,
  ConnectionMode,
  MarkerType,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  useReactFlow,
  useViewport,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
  type OnSelectionChangeParams,
} from '@xyflow/react';
import { getUpstreamContext } from '../contract/graph.ts';
import { createTemplateDocument, type CanvasTemplateId } from '../contract/templates.ts';
import {
  classifyFileMediaKind,
  nodeDisplayName,
  stripCanvasAliasPrefix,
  toJsonCanvasString,
  type CanvasDocument,
  type CanvasEdge,
  type CanvasNode,
  type CanvasSide,
} from '../contract/types.ts';
import type { WorkspaceCanvasEntry, WorkspaceCanvasListResult } from '../runtime/files.ts';
import { ASSET_DRAG_MIME, AssetDrawer, SnapshotsPopover } from './AssetDrawer.tsx';
import {
  applyThemeTokens,
  downloadBlob,
  fillHostComposer,
  hostState,
  invokeAction,
  isHosted,
  lifecycle,
  notifyHost,
  openHostPanel,
  openHostResource,
  reportHostContext,
  reportHostPointerActivity,
  sendHostMessage,
  setHostFlags,
  subscribeHost,
  toggleHostComposer,
} from './host.ts';
import {
  CANVAS_NODE_TYPES,
  revokeAllCachedAssets,
  type CanvasFlowNode,
  type CanvasNodeCallbacks,
} from './nodes/CanvasNodes.tsx';

interface DraftSummary {
  id: string;
  title: string;
  revision: number;
  nodeCount: number;
  edgeCount: number;
  lockedCount: number;
  proposalCount: number;
  staleCount: number;
  workspacePath: string | null;
  dirtyOnDisk: boolean;
  canRevert: boolean;
}

interface ClientDraft extends DraftSummary {
  document: CanvasDocument;
  selection: string[];
}

type LeftPopoverKind = 'none' | 'add' | 'assets' | 'snapshots';
type PluginNodePreset = 'doc' | 'excalidraw' | 'scene3d' | 'sheet';

interface QuickBranchState {
  sourceNodeId: string | null;
  side: 'left' | 'right';
  screenX: number;
  screenY: number;
  flowPos?: { x: number; y: number };
}

function toFlowNodes(
  doc: CanvasDocument,
  callbacks: CanvasNodeCallbacks,
  locale: 'zh' | 'en',
  selectedIds: Set<string>,
  safeZoneNodeIds: Set<string>,
  peers: PeerAdapterPeer[],
  activeJobProgress: Record<string, WorkflowJobView>,
  workspaceAssetBase?: string,
): CanvasFlowNode[] {
  const ordered = [...doc.nodes].sort((a, b) => (a.type === 'group' ? -1 : 0) - (b.type === 'group' ? -1 : 0));
  const singleSelected = selectedIds.size === 1;
  return ordered.map((node) => ({
    id: node.id,
    type: node.type,
    position: { x: node.x, y: node.y },
    width: node.width,
    height: node.height,
    style: { width: node.width, height: node.height },
    zIndex: node.type === 'group' ? 0 : 10,
    selected: selectedIds.has(node.id),
    data: {
      canvasNode: node,
      callbacks,
      locale,
      workspaceAssetBase,
      safeZoneActive: safeZoneNodeIds.has(node.id),
      singleSelected,
      peers,
      activeJob: activeJobProgress[node.id],
    },
  }));
}

function toFlowEdges(doc: CanvasDocument, selectedEdgeIds: Set<string>, selectedNodeIds: Set<string>): Edge[] {
  return doc.edges.map((e) => {
    const semantic = e['x-pi']?.semantic;
    const isSelected = selectedEdgeIds.has(e.id);
    const isAdjacent = selectedNodeIds.has(e.fromNode) || selectedNodeIds.has(e.toNode);
    const stroke = isSelected || isAdjacent
      ? 'var(--pc-accent)'
      : semantic === 'reference'
        ? 'var(--pc-edge-ref)'
        : 'var(--pc-edge)';
    return {
      id: e.id,
      type: 'default',
      source: e.fromNode,
      target: e.toNode,
      sourceHandle: e.fromSide ?? 'right',
      targetHandle: e.toSide ?? 'left',
      label: e.label,
      selected: isSelected,
      animated: isAdjacent,
      markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: stroke },
      style: {
        stroke,
        strokeWidth: isSelected ? 2.2 : isAdjacent ? 1.9 : 1.4,
        ...(semantic === 'reference' ? { strokeDasharray: '5 4' } : {}),
      },
      labelStyle: { fontSize: 11, fontWeight: 500, fill: 'var(--pc-muted)' },
      labelBgStyle: { fill: 'var(--pc-bg)', fillOpacity: 0.9 },
      labelBgPadding: [5, 2] as [number, number],
      labelBgBorderRadius: 5,
    };
  });
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const comma = result.indexOf(',');
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => reject(new Error('Failed to read dropped file'));
    reader.readAsDataURL(file);
  });
}

function resolveMountFilePath(mount?: HostedViewMount | null): string | null {
  if (!mount || mount.kind !== 'editor') return null;
  if (typeof mount.filePath === 'string' && mount.filePath.trim()) return mount.filePath.trim();
  return parseHostedFileContentId(mount.contentId);
}

function resolveMountCanvasId(contentId?: string): string | undefined {
  if (!contentId || contentId === 'workspace') return undefined;
  if (parseHostedFileContentId(contentId)) return undefined;
  const stripped = stripCanvasAliasPrefix(contentId);
  return stripped && stripped !== 'workspace' ? stripped : undefined;
}

function pluginPresetSeed(kind: PluginNodePreset, zh: boolean): {
  fileName: string;
  text: string;
  pluginHint: string;
  title: string;
  width: number;
  height: number;
} {
  const stamp = Date.now().toString(36).slice(-4);
  if (kind === 'doc') {
    return {
      fileName: `note-${stamp}.md`,
      text: zh ? '# 新文档\n\n在这里记录想法、脚本或产品方案。双击进入 Docs 协作编辑。' : '# New Document\n\nWrite your notes, script, or spec here. Double-click to open in Docs.',
      pluginHint: '@chengzhiyi/pi-docs',
      title: zh ? '新文档' : 'Document',
      width: 280,
      height: 210,
    };
  }
  if (kind === 'excalidraw') {
    return {
      fileName: `sketch-${stamp}.excalidraw`,
      text: JSON.stringify({
        type: 'excalidraw',
        version: 2,
        source: 'pi-canvas',
        elements: [
          { id: 'box-1', type: 'rectangle', x: 30, y: 40, width: 140, height: 80, strokeColor: '#2563eb', backgroundColor: '#eff6ff', strokeWidth: 2, opacity: 100, isDeleted: false },
          { id: 'txt-1', type: 'text', x: 56, y: 70, width: 90, height: 24, text: zh ? '核心构思' : 'Core Idea', fontSize: 18, strokeColor: '#1e3a8a', backgroundColor: 'transparent', strokeWidth: 1, opacity: 100, isDeleted: false },
          { id: 'arr-1', type: 'arrow', x: 170, y: 80, width: 65, height: 0, points: [[0, 0], [65, 0]], strokeColor: '#64748b', backgroundColor: 'transparent', strokeWidth: 2, opacity: 100, isDeleted: false },
          { id: 'box-2', type: 'rectangle', x: 235, y: 40, width: 140, height: 80, strokeColor: '#059669', backgroundColor: '#ecfdf5', strokeWidth: 2, opacity: 100, isDeleted: false },
          { id: 'txt-2', type: 'text', x: 266, y: 70, width: 80, height: 24, text: zh ? '下一步' : 'Next', fontSize: 18, strokeColor: '#065f46', backgroundColor: 'transparent', strokeWidth: 1, opacity: 100, isDeleted: false },
        ],
        appState: { viewBackgroundColor: '#ffffff' },
        files: {},
      }, null, 2),
      pluginHint: '@chengzhiyi/pi-excalidraw',
      title: zh ? '手绘草图' : 'Excalidraw',
      width: 300,
      height: 200,
    };
  }
  if (kind === 'scene3d') {
    return {
      fileName: `stage-${stamp}.pi3d`,
      text: JSON.stringify({
        version: 1,
        title: zh ? '3D 舞台' : '3D Stage',
        environment: { background: '#0f172a', ambientIntensity: 0.75, grid: true },
        camera: { position: [5, 3.6, 6], target: [0, 0.8, 0], fov: 42 },
        objects: [
          { id: 'floor', name: 'Floor', type: 'box', position: [0, -0.1, 0], scale: [8, 0.2, 8], material: { color: '#1e293b' } },
          { id: 'hero', name: 'Hero', type: 'box', position: [0, 0.9, 0], scale: [1.5, 1.8, 1.5], material: { color: '#38bdf8' } },
          { id: 'orb', name: 'Accent', type: 'sphere', position: [2, 1.4, 0.4], scale: [0.7, 0.7, 0.7], material: { color: '#f59e0b' } },
        ],
      }, null, 2),
      pluginHint: '@chengzhiyi/pi-3d',
      title: zh ? '3D 舞台' : '3D Stage',
      width: 300,
      height: 200,
    };
  }
  return {
    fileName: `sheet-${stamp}.pisheet`,
    text: JSON.stringify({
      id: `sheet-${stamp}`,
      name: zh ? '数据表' : 'Sheet',
      sheetOrder: ['main'],
      sheets: {
        main: {
          id: 'main',
          name: zh ? '主表' : 'Main',
          rowCount: 20,
          columnCount: 8,
          cellData: {
            0: { 0: { v: zh ? '项目' : 'Item' }, 1: { v: zh ? '类型' : 'Type' }, 2: { v: zh ? '数量' : 'Qty' }, 3: { v: zh ? '状态' : 'Status' } },
            1: { 0: { v: zh ? '示例 01' : 'Sample 01' }, 1: { v: 'Docs' }, 2: { v: 1 }, 3: { v: zh ? '就绪' : 'Ready' } },
            2: { 0: { v: zh ? '示例 02' : 'Sample 02' }, 1: { v: '3D' }, 2: { v: 2 }, 3: { v: zh ? '进行中' : 'Active' } },
          },
        },
      },
    }, null, 2),
    pluginHint: '@chengzhiyi/pi-sheets',
    title: zh ? '数据表格' : 'Sheets',
    width: 300,
    height: 190,
  };
}

function ZoomPill({ locale }: { locale: 'zh' | 'en' }) {
  const rf = useReactFlow();
  const { zoom } = useViewport();
  const zh = locale === 'zh';
  return (
    <div className="pc-zoom-pill" data-testid="canvas-zoom-pill">
      <button type="button" className="pc-zoom-btn" onClick={() => void rf.zoomOut({ duration: 150 })} title={zh ? '缩小' : 'Zoom out'}>
        −
      </button>
      <button
        type="button"
        className="pc-zoom-pct"
        onClick={() => void rf.fitView({ padding: 0.26, duration: 220 })}
        title={zh ? '适配画布视图' : 'Fit view'}
      >
        {Math.round(zoom * 100)}%
      </button>
      <button type="button" className="pc-zoom-btn" onClick={() => void rf.zoomIn({ duration: 150 })} title={zh ? '放大' : 'Zoom in'}>
        +
      </button>
    </div>
  );
}

function CanvasInner() {
  const rf = useReactFlow<CanvasFlowNode, Edge>();
  const [, setHostTick] = useState(0);
  const [canvases, setCanvases] = useState<DraftSummary[]>([]);
  const [draft, setDraft] = useState<ClientDraft | null>(() => {
    if (isHosted) return null;
    const doc = createTemplateDocument('blank', 'Untitled Canvas');
    return {
      id: 'local-preview',
      title: 'Untitled Canvas',
      revision: 1,
      nodeCount: doc.nodes.length,
      edgeCount: doc.edges.length,
      lockedCount: 0,
      proposalCount: 0,
      staleCount: 0,
      workspacePath: null,
      dirtyOnDisk: false,
      canRevert: false,
      document: doc,
      selection: [],
    };
  });

  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<string[]>([]);
  const [safeZoneNodeIds, setSafeZoneNodeIds] = useState<Set<string>>(() => new Set());
  const [leftPopover, setLeftPopover] = useState<LeftPopoverKind>('none');
  const [showDocMenu, setShowDocMenu] = useState(false);
  const [showJson, setShowJson] = useState(false);
  const [quickBranch, setQuickBranch] = useState<QuickBranchState | null>(null);
  const [pendingBranchLink, setPendingBranchLink] = useState<{ sourceNodeId: string; side: 'left' | 'right' } | null>(null);

  const [workspaceAssets, setWorkspaceAssets] = useState<WorkspaceAssetView[]>([]);
  const [assetSnapshots, setAssetSnapshots] = useState<WorkspaceAssetSnapshot[]>([]);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [peers, setPeers] = useState<PeerAdapterPeer[]>([{ nodeId: 'local', name: 'Local', online: true, local: true, tags: ['local'], linkType: 'local', rttMs: 0 }]);
  const [activeJobProgress, setActiveJobProgress] = useState<Record<string, WorkflowJobView>>({});

  // Modals
  const [showOpenModal, setShowOpenModal] = useState(false);
  const [openPathInput, setOpenPathInput] = useState('');
  const [wsCanvasFiles, setWsCanvasFiles] = useState<WorkspaceCanvasEntry[]>([]);
  const [wsCanvasSupported, setWsCanvasSupported] = useState(false);
  const [wsCanvasFilter, setWsCanvasFilter] = useState('');
  const [showRenameModal, setShowRenameModal] = useState(false);
  const [renameInput, setRenameInput] = useState('');

  const [dragOver, setDragOver] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const lastPaneClickRef = useRef<{ time: number; x: number; y: number } | null>(null);

  const draftRef = useRef<ClientDraft | null>(draft);
  draftRef.current = draft;
  const dirtyDocRef = useRef<CanvasDocument | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const selectedRef = useRef<string[]>(selectedNodeIds);
  selectedRef.current = selectedNodeIds;
  const editingRef = useRef(false);
  const initialLoadedRef = useRef(false);

  const locale = hostState.mount?.locale ?? 'zh';
  const zh = locale === 'zh';
  const workspaceAssetBase = hostState.mount?.workspaceAssetBase;
  const mountFocusNodeId = hostState.mount?.focusNodeId;

  useEffect(() => subscribeHost(() => setHostTick((v) => v + 1)), []);

  // Restore focus to target node when returning via host "Return to Canvas" breadcrumb
  useEffect(() => {
    if (!mountFocusNodeId || !draft) return;
    const node = draft.document.nodes.find((n) => n.id === mountFocusNodeId);
    if (!node) return;
    setSelectedNodeIds([node.id]);
    try {
      void rf.setCenter(node.x + node.width / 2, node.y + node.height / 2, { zoom: 1, duration: 240 });
    } catch {
      /* ignore if viewport not ready */
    }
  }, [mountFocusNodeId, draft?.id, rf]);

  const refreshWorkspaceAssets = useCallback(async (syncStale = false) => {
    if (!isHosted) return;
    setAssetsLoading(true);
    try {
      if (syncStale && draftRef.current) {
        const res = await invokeAction<{ canvas: ClientDraft; manifest: AssetsListResult }>('assets_sync_stale', { canvasId: draftRef.current.id });
        if (res.canvas) setDraft(res.canvas);
        if (res.manifest) {
          setWorkspaceAssets(res.manifest.assets ?? []);
          setAssetSnapshots(res.manifest.snapshots ?? []);
        }
      } else {
        const res = await invokeAction<AssetsListResult>('assets_list', {});
        setWorkspaceAssets(res.assets ?? []);
        setAssetSnapshots(res.snapshots ?? []);
      }
    } catch {
      /* Degrade silently when host lacks workspace.assets */
    } finally {
      setAssetsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isHosted || !draft?.id) return;
    void refreshWorkspaceAssets(true);
    void invokeAction<{ peers: PeerAdapterPeer[] }>('workflow_list_peers', {})
      .then((res) => { if (Array.isArray(res.peers) && res.peers.length) setPeers(res.peers); })
      .catch(() => {});
  }, [draft?.id, refreshWorkspaceAssets]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setQuickBranch(null);
        setShowDocMenu(false);
        setLeftPopover('none');
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j' && isHosted) {
        e.preventDefault();
        void toggleHostComposer();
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
  }, []);

  const persistLocalBackup = useCallback((current: ClientDraft) => {
    try {
      const session = hostState.mount?.sessionId || 'local';
      localStorage.setItem(`pi-canvas:${session}:${current.id}`, toJsonCanvasString(current.document));
    } catch {
      /* ignore quota */
    }
  }, []);

  const flushSync = useCallback(async () => {
    if (syncTimerRef.current) {
      clearTimeout(syncTimerRef.current);
      syncTimerRef.current = null;
    }
    const current = draftRef.current;
    const pendingDoc = dirtyDocRef.current;
    if (!isHosted || !current || !pendingDoc) {
      await setHostFlags({ dirty: false, busy: false });
      return;
    }
    setSyncing(true);
    await setHostFlags({ busy: true });
    try {
      const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('sync', {
        canvasId: current.id,
        expectedRevision: current.revision,
        document: pendingDoc,
        selection: selectedRef.current,
      });
      dirtyDocRef.current = null;
      let latestCanvas = res.canvas;
      let latestCanvases = res.canvases;
      // Silent auto-save to workspace disk when this canvas is already bound to a workspace .canvas file
      if (latestCanvas.workspacePath) {
        try {
          const saved = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('save_file', {
            canvasId: latestCanvas.id,
            document: latestCanvas.document,
          });
          latestCanvas = saved.canvas;
          latestCanvases = saved.canvases;
        } catch {
          /* Keep synced draft in state store if disk commit conflicts */
        }
      }
      setDraft(latestCanvas);
      setCanvases(latestCanvases);
      persistLocalBackup(latestCanvas);
      await setHostFlags({ dirty: false, busy: false });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('revision') || msg.includes('版本已更新')) {
        const fresh = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('get', { canvasId: current.id });
        dirtyDocRef.current = null;
        setDraft(fresh.canvas);
        setCanvases(fresh.canvases);
        await setHostFlags({ dirty: false, busy: false });
      } else {
        await setHostFlags({ busy: false });
        throw error;
      }
    } finally {
      setSyncing(false);
    }
  }, [persistLocalBackup]);

  const scheduleSync = useCallback(
    (nextDoc: CanvasDocument) => {
      dirtyDocRef.current = nextDoc;
      if (draftRef.current) persistLocalBackup({ ...draftRef.current, document: nextDoc });
      if (!isHosted) return;
      void setHostFlags({ dirty: true });
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      syncTimerRef.current = setTimeout(() => {
        void flushSync().catch((err) => notifyHost(String(err), 'error'));
      }, 500);
    },
    [flushSync, persistLocalBackup],
  );

  const loadCanvas = useCallback(
    async (rawCanvasId?: string) => {
      if (!isHosted) return;
      const canvasId = rawCanvasId ? stripCanvasAliasPrefix(rawCanvasId) : undefined;
      const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>(
        'get',
        canvasId ? { canvasId } : {},
      );
      dirtyDocRef.current = null;
      setDraft(res.canvas);
      setCanvases(res.canvases);
      setSelectedNodeIds(res.canvas.selection ?? []);
      await setHostFlags({ dirty: false, busy: false });
      requestAnimationFrame(() => rf.fitView({ padding: 0.26, duration: 220 }));
    },
    [rf],
  );

  const openMountedFile = useCallback(
    async (filePath: string) => {
      if (!isHosted) return;
      const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('open_file', { path: filePath });
      dirtyDocRef.current = null;
      setDraft(res.canvas);
      setCanvases(res.canvases);
      setSelectedNodeIds([]);
      requestAnimationFrame(() => rf.fitView({ padding: 0.26, duration: 220 }));
    },
    [rf],
  );

  useEffect(() => {
    lifecycle.flush = flushSync;
    lifecycle.dispose = () => {
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      revokeAllCachedAssets();
    };
    lifecycle.onMountChange = (mount) => {
      applyThemeTokens(mount);
      if (mount.kind === 'controller' || mount.visible === false) return;
      const explicitFile = resolveMountFilePath(mount);
      if (explicitFile) {
        if (draftRef.current?.workspacePath !== explicitFile) {
          void flushSync()
            .catch(() => undefined)
            .then(() => openMountedFile(explicitFile))
            .catch((err) => notifyHost(String(err), 'error'));
        }
        return;
      }
      const explicitId = resolveMountCanvasId(mount.contentId);
      if (explicitId) {
        void flushSync()
          .catch(() => undefined)
          .then(() => loadCanvas(explicitId))
          .catch(() => undefined);
        return;
      }
      if (!dirtyDocRef.current && !editingRef.current) {
        void loadCanvas(draftRef.current?.id).catch(() => undefined);
      }
    };
    if (!initialLoadedRef.current && isHosted && hostState.connected && hostState.mount?.kind !== 'controller') {
      initialLoadedRef.current = true;
      const targetFile = resolveMountFilePath(hostState.mount);
      if (targetFile) {
        void openMountedFile(targetFile).catch((err) => notifyHost(String(err), 'error'));
      } else {
        const targetId = resolveMountCanvasId(hostState.mount?.contentId);
        void loadCanvas(targetId).catch((err) => notifyHost(String(err), 'error'));
      }
    }
  }, [flushSync, loadCanvas, openMountedFile]);

  // Background refresh for Agent `canvas_patch` updates while idle
  useEffect(() => {
    if (!isHosted) return;
    const timer = setInterval(() => {
      if (hostState.mount?.kind === 'controller' || hostState.mount?.visible === false) return;
      if (dirtyDocRef.current || editingRef.current || syncing) return;
      const cur = draftRef.current;
      if (!cur) return;
      void invokeAction<{ focusedId: string | null; canvases: DraftSummary[] }>('list')
        .then((res) => {
          setCanvases(res.canvases);
          const match = res.canvases.find((c) => c.id === cur.id);
          if (match && match.revision > cur.revision) {
            void loadCanvas(cur.id);
          }
        })
        .catch(() => undefined);
    }, 3000);
    return () => clearInterval(timer);
  }, [loadCanvas, syncing]);

  // Report context to pi-webapp's unified floating composer
  useEffect(() => {
    if (!isHosted || !draft) return;
    if (selectedNodeIds.length === 0) {
      void reportHostContext({
        detail: `${draft.title}`,
        reference: `Canvas "${draft.title}" (canvasId: ${draft.id}, panel: canvas:${draft.id}). Use canvas_read to inspect.`,
      });
      return;
    }
    const nodes = selectedNodeIds
      .map((id) => draft.document.nodes.find((n) => n.id === id))
      .filter((n): n is CanvasNode => !!n);
    const names = nodes.map((n) => nodeDisplayName(n)).slice(0, 3).join(', ');
    const detail = nodes.length === 1 ? `${draft.title} · ${names}` : `${draft.title} · ${nodes.length}`;
    const reference = `Canvas "${draft.title}" (canvasId: ${draft.id}), selected nodeIds: ${JSON.stringify(selectedNodeIds)}. Call canvas_read(canvasId="${draft.id}", nodeId="${selectedNodeIds[0]}", includeUpstream=true) to read content and upstream dependencies.`;
    void reportHostContext({ detail, reference });
  }, [draft, selectedNodeIds]);

  const mutateDocument = useCallback(
    (updater: (doc: CanvasDocument) => CanvasDocument) => {
      setDraft((prev) => {
        if (!prev) return prev;
        const nextDoc = updater(prev.document);
        scheduleSync(nextDoc);
        return {
          ...prev,
          document: nextDoc,
          nodeCount: nextDoc.nodes.length,
          edgeCount: nextDoc.edges.length,
          lockedCount: nextDoc.nodes.filter((n) => n['x-pi']?.locked).length,
          proposalCount: nextDoc.nodes.filter((n) => !!n['x-pi']?.proposal).length,
          staleCount: nextDoc.nodes.filter((n) => n['x-pi']?.runState === 'stale').length,
          dirtyOnDisk: true,
        };
      });
    },
    [scheduleSync],
  );

  const handleResolveProposal = useCallback(
    async (nodeId: string, decision: 'accept' | 'reject' | 'fork') => {
      if (!draftRef.current) return;
      await flushSync();
      if (!isHosted) return;
      const res = await invokeAction<{ canvas: ClientDraft }>('resolve_proposal', {
        canvasId: draftRef.current.id,
        nodeId,
        decision,
      });
      setDraft(res.canvas);
    },
    [flushSync],
  );

  const handleToggleSafeZone = useCallback((nodeId: string) => {
    setSafeZoneNodeIds((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  }, []);

  const handleDispatchNodeJob = useCallback(async (node: CanvasNode) => {
    if (!draftRef.current || !isHosted) return;
    const currentId = draftRef.current.id;
    await flushSync();
    try {
      const res = await invokeAction<{ job: WorkflowJobView; canvas?: ClientDraft }>('workflow_dispatch_job', {
        canvasId: currentId,
        nodeId: node.id,
        targetNode: node['x-pi']?.targetNode ?? 'local',
      });
      if (res.canvas) setDraft(res.canvas);
      setActiveJobProgress((prev) => ({ ...prev, [node.id]: res.job }));
      void notifyHost(zh ? `已派发后台任务 (${res.job.targetNode})` : `Dispatched job on ${res.job.targetNode}`);
      const jobId = res.job.jobId;
      const poll = async () => {
        for (let i = 0; i < 120; i += 1) {
          await new Promise((r) => setTimeout(r, 1500));
          const st = await invokeAction<{ job: WorkflowJobView; canvas?: ClientDraft }>('workflow_job_status', {
            canvasId: currentId,
            nodeId: node.id,
            jobId,
          });
          setActiveJobProgress((prev) => ({ ...prev, [node.id]: st.job }));
          if (st.canvas) setDraft(st.canvas);
          if (st.job.state === 'done' || st.job.state === 'failed' || st.job.state === 'cancelled') {
            void refreshWorkspaceAssets(true);
            break;
          }
        }
      };
      void poll().catch(() => {});
    } catch (error) {
      void notifyHost(error instanceof Error ? error.message : String(error), 'error');
    }
  }, [flushSync, refreshWorkspaceAssets, zh]);

  const handleRunSpecificNode = useCallback(async (nodeId: string) => {
    const current = draftRef.current;
    if (!current) return;
    await flushSync();
    const target = current.document.nodes.find((n) => n.id === nodeId);
    if (!target) return;
    if (target['x-pi']?.runMode === 'job' && target['x-pi']?.jobSpec) {
      await handleDispatchNodeJob(target);
      return;
    }
    const upstream = getUpstreamContext(current.document, nodeId);
    const upstreamDesc =
      upstream.length > 0
        ? upstream.map((u) => `- [${u.locked ? '锁定参考' : u.type}] ${u.title}${u.file ? ` (${u.file})` : ''}`).join('\n')
        : zh ? '（无显式上游连线）' : '(no explicit upstream links)';
    const prompt = zh
      ? `请针对画布「${current.title}」(canvasId: ${current.id}) 中的节点「${nodeDisplayName(target)}」(nodeId: ${target.id}) 进行生成/更新。\n先调用 canvas_read(canvasId="${current.id}", nodeId="${target.id}", includeUpstream=true) 读取完整上游依赖，再结合以下关联参考执行并调用 canvas_patch 回填结果（切勿覆盖已锁定节点）：\n${upstreamDesc}`
      : `Please generate/update node "${nodeDisplayName(target)}" (nodeId: ${target.id}) in canvas "${current.title}" (canvasId: ${current.id}). Call canvas_read(canvasId="${current.id}", nodeId="${target.id}", includeUpstream=true) first, honor upstream references, and write back via canvas_patch:\n${upstreamDesc}`;
    await sendHostMessage(prompt);
    void notifyHost(zh ? '已交由 Agent 基于上游上下文执行' : 'Sent to Agent with upstream context');
  }, [flushSync, handleDispatchNodeJob, zh]);

  const handleAskNodesInComposer = useCallback(async (nodeIds: string[]) => {
    const current = draftRef.current;
    if (!current || nodeIds.length === 0) return;
    await flushSync();
    const names = nodeIds
      .map((id) => current.document.nodes.find((n) => n.id === id))
      .filter((n): n is CanvasNode => !!n)
      .map((n) => `「${nodeDisplayName(n)}」`)
      .join('、');
    const text = zh
      ? `结合画布「${current.title}」(canvasId: ${current.id}) 中的 ${names}（nodeIds: ${nodeIds.join(', ')}），帮我：`
      : `Based on ${names} in canvas "${current.title}" (canvasId: ${current.id}), please: `;
    await fillHostComposer(text);
  }, [flushSync, zh]);

  const handleToggleLockNodes = useCallback((nodeIds: string[]) => {
    if (!draftRef.current || nodeIds.length === 0) return;
    const targets = draftRef.current.document.nodes.filter((n) => nodeIds.includes(n.id));
    const nextLocked = !targets.every((n) => n['x-pi']?.locked);
    mutateDocument((doc) => ({
      ...doc,
      nodes: doc.nodes.map((n) =>
        nodeIds.includes(n.id) ? { ...n, 'x-pi': { ...(n['x-pi'] ?? {}), locked: nextLocked } } : n,
      ),
    }));
  }, [mutateDocument]);

  const handleDeleteNodesAndEdges = useCallback((nodeIds: string[], edgeIds: string[] = []) => {
    if (nodeIds.length === 0 && edgeIds.length === 0) return;
    const dropNodes = new Set(nodeIds);
    const dropEdges = new Set(edgeIds);
    mutateDocument((doc) => ({
      ...doc,
      nodes: doc.nodes.filter((n) => !dropNodes.has(n.id)),
      edges: doc.edges.filter((e) => !dropEdges.has(e.id) && !dropNodes.has(e.fromNode) && !dropNodes.has(e.toNode)),
    }));
    setSelectedNodeIds((prev) => prev.filter((id) => !dropNodes.has(id)));
    setSelectedEdgeIds((prev) => prev.filter((id) => !dropEdges.has(id)));
  }, [mutateDocument]);

  const callbacks = useMemo<CanvasNodeCallbacks>(
    () => ({
      onUpdateNode: (nodeId, updater) => {
        mutateDocument((doc) => ({
          ...doc,
          nodes: doc.nodes.map((n) => (n.id === nodeId ? updater(n) : n)),
        }));
      },
      onResolveProposal: (nodeId, decision) => {
        void handleResolveProposal(nodeId, decision).catch((err) => notifyHost(String(err), 'error'));
      },
      onEditingChange: (editing) => {
        editingRef.current = editing;
        void setHostFlags({ busy: editing });
      },
      onToggleSafeZone: handleToggleSafeZone,
      onOpenPanel: (kind, contentId, title) => {
        void flushSync().then(() => openHostPanel(kind, contentId, title)).catch((err) => notifyHost(String(err), 'error'));
      },
      onOpenResource: (node) => {
        if (!draftRef.current || !node.file) return;
        const d = draftRef.current;
        const returnContentId = d.workspacePath ? `file:${d.workspacePath}` : d.id;
        const matchedAsset = workspaceAssets.find((a) => a.path === node.file || (node['x-pi']?.assetId && a.assetId === node['x-pi'].assetId));
        void openHostResource({
          path: node.file,
          ...(node.subpath ? { subpath: node.subpath } : {}),
          ...(node['x-pi']?.pluginHint ? { pluginHint: node['x-pi'].pluginHint } : {}),
          ...(matchedAsset?.origin.kind === 'remote' ? { ownerNode: matchedAsset.origin.ownerNode } : {}),
          returnTo: {
            kind: 'editor',
            contentId: returnContentId,
            title: d.title || 'Canvas',
            focusNodeId: node.id,
          },
        });
      },
      onTogglePinMode: (nodeId) => {
        mutateDocument((doc) => ({
          ...doc,
          nodes: doc.nodes.map((n) => {
            if (n.id !== nodeId) return n;
            const meta = n['x-pi'] ?? {};
            const nextPin = meta.pinMode === 'pinned' ? 'latest' : 'pinned';
            const pinnedSha256 = nextPin === 'pinned'
              ? (meta.observedSha256 && /^[a-f0-9]{64}$/.test(meta.observedSha256)
                ? meta.observedSha256
                : workspaceAssets.find((a) => a.assetId === meta.assetId || (n.type === 'file' && a.path === n.file))?.sha256)
              : undefined;
            return {
              ...n,
              'x-pi': {
                ...meta,
                pinMode: nextPin,
                ...(pinnedSha256 ? { pinnedSha256 } : { pinnedSha256: undefined }),
              },
            };
          }),
        }));
      },
      onQuickBranch: (nodeId, side, rect) => {
        setLeftPopover('none');
        setShowDocMenu(false);
        setQuickBranch({
          sourceNodeId: nodeId,
          side,
          screenX: side === 'right' ? rect.right + 10 : rect.left - 240,
          screenY: rect.top - 24,
        });
      },
      onRunNode: (nodeId) => void handleRunSpecificNode(nodeId),
      onAskNode: (nodeId) => void handleAskNodesInComposer([nodeId]),
      onToggleLockNode: (nodeId) => handleToggleLockNodes([nodeId]),
      onDeleteNode: (nodeId) => handleDeleteNodesAndEdges([nodeId]),
      onChangeTargetNode: (nodeId, targetNode) => {
        mutateDocument((doc) => ({
          ...doc,
          nodes: doc.nodes.map((n) => (n.id === nodeId ? { ...n, 'x-pi': { ...(n['x-pi'] ?? {}), targetNode } } : n)),
        }));
      },
    }),
    [
      flushSync,
      handleAskNodesInComposer,
      handleDeleteNodesAndEdges,
      handleResolveProposal,
      handleRunSpecificNode,
      handleToggleLockNodes,
      handleToggleSafeZone,
      mutateDocument,
      workspaceAssets,
    ],
  );

  const selectedNodeSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);
  const selectedEdgeSet = useMemo(() => new Set(selectedEdgeIds), [selectedEdgeIds]);

  const flowNodes = useMemo(
    () =>
      draft
        ? toFlowNodes(draft.document, callbacks, locale, selectedNodeSet, safeZoneNodeIds, peers, activeJobProgress, workspaceAssetBase)
        : [],
    [draft, callbacks, locale, selectedNodeSet, safeZoneNodeIds, peers, activeJobProgress, workspaceAssetBase],
  );

  const flowEdges = useMemo(
    () => (draft ? toFlowEdges(draft.document, selectedEdgeSet, selectedNodeSet) : []),
    [draft, selectedEdgeSet, selectedNodeSet],
  );

  const onNodesChange = useCallback(
    (changes: NodeChange<CanvasFlowNode>[]) => {
      let mutated = false;
      const nextSelection = new Set(selectedRef.current);

      for (const ch of changes) {
        if (ch.type === 'select') {
          if (ch.selected) nextSelection.add(ch.id);
          else nextSelection.delete(ch.id);
        } else if (ch.type === 'position' || ch.type === 'dimensions' || ch.type === 'remove') {
          mutated = true;
        }
      }
      if (nextSelection.size !== selectedRef.current.length || [...nextSelection].some((id) => !selectedRef.current.includes(id))) {
        setSelectedNodeIds([...nextSelection]);
      }
      if (!mutated) return;

      mutateDocument((doc) => {
        let nodes = [...doc.nodes];
        let edges = [...doc.edges];
        for (const ch of changes) {
          if (ch.type === 'position' && ch.position) {
            nodes = nodes.map((n) =>
              n.id === ch.id ? { ...n, x: Math.round(ch.position!.x), y: Math.round(ch.position!.y) } : n,
            );
          } else if (ch.type === 'dimensions' && ch.dimensions && ch.resizing !== undefined) {
            nodes = nodes.map((n) =>
              n.id === ch.id
                ? {
                    ...n,
                    width: Math.max(140, Math.round(ch.dimensions!.width)),
                    height: Math.max(56, Math.round(ch.dimensions!.height)),
                  }
                : n,
            );
          } else if (ch.type === 'remove') {
            nodes = nodes.filter((n) => n.id !== ch.id);
            edges = edges.filter((e) => e.fromNode !== ch.id && e.toNode !== ch.id);
          }
        }
        return { ...doc, nodes, edges };
      });
    },
    [mutateDocument],
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChange[]) => {
      const removed = new Set<string>();
      for (const ch of changes) {
        if (ch.type === 'remove') removed.add(ch.id);
      }
      if (removed.size === 0) return;
      mutateDocument((doc) => ({
        ...doc,
        edges: doc.edges.filter((e) => !removed.has(e.id)),
      }));
    },
    [mutateDocument],
  );

  const onConnect = useCallback(
    (connection: Connection) => {
      if (!connection.source || !connection.target || connection.source === connection.target) return;
      const fromSide = (connection.sourceHandle as CanvasSide | null) ?? 'right';
      const toSide = (connection.targetHandle as CanvasSide | null) ?? 'left';
      mutateDocument((doc) => {
        if (doc.edges.some((e) => e.fromNode === connection.source && e.toNode === connection.target)) return doc;
        const sourceNode = doc.nodes.find((n) => n.id === connection.source);
        const semantic = sourceNode?.['x-pi']?.locked || sourceNode?.['x-pi']?.role === 'asset-ref' ? 'reference' : 'flow';
        const edge: CanvasEdge = {
          id: `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          fromNode: connection.source!,
          fromSide,
          toNode: connection.target!,
          toSide,
          'x-pi': { semantic },
        };
        return { ...doc, edges: [...doc.edges, edge] };
      });
    },
    [mutateDocument],
  );

  const onSelectionChange = useCallback((params: OnSelectionChangeParams) => {
    setSelectedNodeIds(params.nodes.map((n) => n.id));
    setSelectedEdgeIds(params.edges.map((e) => e.id));
  }, []);

  // ---------- Node Creation (Text / Group / Real Plugin Nodes / Media Import) ----------
  const computeBranchCoords = (branch: QuickBranchState | null): { x: number; y: number } => {
    if (branch?.flowPos) return { x: Math.round(branch.flowPos.x - 140), y: Math.round(branch.flowPos.y - 90) };
    if (branch?.sourceNodeId && draftRef.current) {
      const src = draftRef.current.document.nodes.find((n) => n.id === branch.sourceNodeId);
      if (src) {
        const offsetX = branch.side === 'right' ? src.width + 88 : -(300 + 88);
        return { x: Math.round(src.x + offsetX), y: Math.round(src.y) };
      }
    }
    const center = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    return { x: Math.round(center.x - 140), y: Math.round(center.y - 90) };
  };

  const makeBranchEdge = (newNodeId: string, branch: QuickBranchState | null): CanvasEdge | null => {
    if (!branch?.sourceNodeId) return null;
    const isRight = branch.side === 'right';
    return {
      id: `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      fromNode: isRight ? branch.sourceNodeId : newNodeId,
      fromSide: 'right',
      toNode: isRight ? newNodeId : branch.sourceNodeId,
      toSide: 'left',
      'x-pi': { semantic: 'flow' },
    };
  };

  const addTextCard = (branch: QuickBranchState | null = null) => {
    const pos = computeBranchCoords(branch);
    const id = `card-${Date.now().toString(36)}`;
    const edge = makeBranchEdge(id, branch);
    mutateDocument((doc) => ({
      ...doc,
      nodes: [
        ...doc.nodes,
        {
          id,
          type: 'text',
          x: pos.x,
          y: pos.y,
          width: 260,
          height: 150,
          text: zh ? '双击直接输入文字或 Prompt…' : 'Double-click to write text or prompt…',
          'x-pi': { title: zh ? '文本' : 'Note', role: 'note', origin: 'human' },
        },
      ],
      edges: edge ? [...doc.edges, edge] : doc.edges,
    }));
    setSelectedNodeIds([id]);
    setQuickBranch(null);
    setLeftPopover('none');
  };

  const addPluginNode = async (kind: PluginNodePreset, branch: QuickBranchState | null = null) => {
    const seed = pluginPresetSeed(kind, zh);
    const pos = computeBranchCoords(branch);
    setQuickBranch(null);
    setLeftPopover('none');

    let workspacePath = `canvases/${seed.fileName}`;
    if (isHosted) {
      try {
        const saved = await invokeAction<{ path: string }>('import_asset', {
          fileName: seed.fileName,
          text: seed.text,
        });
        workspacePath = saved.path;
      } catch (err) {
        void notifyHost(err instanceof Error ? err.message : String(err), 'error');
        return;
      }
    }

    const id = `${kind}-${Date.now().toString(36)}`;
    const edge = makeBranchEdge(id, branch);
    mutateDocument((doc) => ({
      ...doc,
      nodes: [
        ...doc.nodes,
        {
          id,
          type: 'file',
          file: workspacePath,
          x: pos.x,
          y: pos.y,
          width: seed.width,
          height: seed.height,
          'x-pi': {
            title: seed.title,
            role: 'step',
            pluginHint: seed.pluginHint,
            origin: 'human',
          },
        },
      ],
      edges: edge ? [...doc.edges, edge] : doc.edges,
    }));
    setSelectedNodeIds([id]);
    void refreshWorkspaceAssets(false);
  };

  const addGroup = (branch: QuickBranchState | null = null) => {
    const pos = computeBranchCoords(branch);
    const id = `grp-${Date.now().toString(36)}`;
    mutateDocument((doc) => ({
      ...doc,
      nodes: [
        {
          id,
          type: 'group',
          label: zh ? '分组' : 'Group',
          x: pos.x - 40,
          y: pos.y - 40,
          width: 420,
          height: 280,
          color: '1',
        },
        ...doc.nodes,
      ],
    }));
    setSelectedNodeIds([id]);
    setQuickBranch(null);
    setLeftPopover('none');
  };

  const handleInsertAssetRef = useCallback((
    asset: WorkspaceAssetView,
    pinMode: 'latest' | 'pinned',
    coords?: { x: number; y: number },
    branch?: QuickBranchState | null,
  ) => {
    const pos = coords ?? (branch ? computeBranchCoords(branch) : (() => {
      const c = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
      return { x: Math.round(c.x - 140 + Math.random() * 48), y: Math.round(c.y - 90 + Math.random() * 48) };
    })());
    const id = `ref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const edge = makeBranchEdge(id, branch ?? null);
    const mediaKind = classifyFileMediaKind(asset.path);
    mutateDocument((doc) => ({
      ...doc,
      nodes: [
        ...doc.nodes,
        {
          id,
          type: 'file',
          file: asset.path,
          x: Math.round(pos.x),
          y: Math.round(pos.y),
          width: mediaKind === 'audio' ? 280 : 290,
          height: mediaKind === 'audio' ? 68 : 200,
          'x-pi': {
            title: asset.title,
            role: 'asset-ref',
            assetId: asset.assetId,
            pinMode,
            ...(pinMode === 'pinned' ? { pinnedSha256: asset.sha256 } : {}),
            observedSha256: asset.sha256,
            ...(asset.proxyPosterUrl ? { poster: asset.proxyPosterUrl } : {}),
            locked: pinMode === 'pinned',
          },
        },
      ],
      edges: edge ? [...doc.edges, edge] : doc.edges,
    }));
    setSelectedNodeIds([id]);
    setQuickBranch(null);
  }, [mutateDocument, rf]);

  const importFilesAt = async (files: FileList | File[], clientX?: number, clientY?: number) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    const branch = pendingBranchLink ? { sourceNodeId: pendingBranchLink.sourceNodeId, side: pendingBranchLink.side, screenX: 0, screenY: 0 } : null;
    setPendingBranchLink(null);
    const basePos = branch
      ? computeBranchCoords(branch)
      : rf.screenToFlowPosition({
          x: clientX ?? window.innerWidth / 2,
          y: clientY ?? window.innerHeight / 2,
        });

    for (let i = 0; i < list.length; i += 1) {
      const file = list[i]!;
      const ext = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
      const isText = ['.md', '.markdown', '.pidoc', '.excalidraw', '.pisheet', '.csv', '.svg', '.pi3d', '.json'].includes(ext);
      try {
        let workspacePath = `canvases/${file.name}`;
        if (isHosted) {
          const payload = isText
            ? { fileName: file.name, text: await file.text() }
            : { fileName: file.name, base64: await fileToBase64(file) };
          const saved = await invokeAction<{ path: string }>('import_asset', payload);
          workspacePath = saved.path;
        }
        const mediaKind = classifyFileMediaKind(workspacePath);
        const id = `file-${Date.now().toString(36)}-${i}`;
        const edge = i === 0 ? makeBranchEdge(id, branch) : null;
        mutateDocument((doc) => ({
          ...doc,
          nodes: [
            ...doc.nodes,
            {
              id,
              type: 'file',
              file: workspacePath,
              x: Math.round(basePos.x + i * 36),
              y: Math.round(basePos.y + i * 28),
              width: mediaKind === 'audio' ? 280 : 300,
              height: mediaKind === 'audio' ? 68 : 210,
              'x-pi': {
                title: file.name,
                role: mediaKind === 'image' ? 'shot' : 'output',
                origin: 'human',
              },
            },
          ],
          edges: edge ? [...doc.edges, edge] : doc.edges,
        }));
        setSelectedNodeIds([id]);
        void refreshWorkspaceAssets(false);
      } catch (err) {
        void notifyHost(err instanceof Error ? err.message : String(err), 'error');
      }
    }
  };

  // ---------- Document Menu Actions ----------
  const openCanvasPickerModal = async () => {
    setShowDocMenu(false);
    setShowOpenModal(true);
    setWsCanvasFilter('');
    if (!isHosted) {
      setWsCanvasSupported(false);
      setWsCanvasFiles([]);
      return;
    }
    try {
      const res = await invokeAction<WorkspaceCanvasListResult>('list_workspace_files', { maxDepth: 4, maxEntries: 500 });
      setWsCanvasSupported(Boolean(res?.supported));
      setWsCanvasFiles((res?.entries ?? []).filter((e) => e.kind === 'file'));
    } catch {
      setWsCanvasSupported(false);
      setWsCanvasFiles([]);
    }
  };

  const handleOpenCanvasFile = async (rawPath: string) => {
    const targetPath = rawPath.trim();
    if (!targetPath || !isHosted) return;
    await flushSync();
    try {
      const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('open_file', { path: targetPath });
      dirtyDocRef.current = null;
      setDraft(res.canvas);
      setCanvases(res.canvases);
      setSelectedNodeIds([]);
      setShowOpenModal(false);
      setOpenPathInput('');
      requestAnimationFrame(() => rf.fitView({ padding: 0.26, duration: 220 }));
    } catch (err) {
      void notifyHost(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleRenameCanvas = async () => {
    const nextTitle = renameInput.trim();
    if (!nextTitle || !draft) return;
    await flushSync();
    if (!isHosted) {
      setDraft((prev) => (prev ? { ...prev, title: nextTitle } : prev));
      setShowRenameModal(false);
      return;
    }
    try {
      const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('rename', { canvasId: draft.id, title: nextTitle });
      setDraft(res.canvas);
      setCanvases(res.canvases);
      setShowRenameModal(false);
    } catch (err) {
      void notifyHost(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleNewCanvas = async (template: CanvasTemplateId = 'blank') => {
    setShowDocMenu(false);
    setLeftPopover('none');
    await flushSync();
    if (!isHosted) {
      const doc = createTemplateDocument(template);
      setDraft({
        id: `local-${Date.now().toString(36)}`,
        title: doc['x-pi']?.title || 'Untitled Canvas',
        revision: 1,
        nodeCount: doc.nodes.length,
        edgeCount: doc.edges.length,
        lockedCount: 0,
        proposalCount: 0,
        staleCount: 0,
        workspacePath: null,
        dirtyOnDisk: false,
        canRevert: false,
        document: doc,
        selection: [],
      });
      return;
    }
    const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('new', { template });
    setDraft(res.canvas);
    setCanvases(res.canvases);
    setSelectedNodeIds([]);
    requestAnimationFrame(() => rf.fitView({ padding: 0.26, duration: 220 }));
  };

  const handleAutoLayout = async () => {
    setShowDocMenu(false);
    if (!draft) return;
    await flushSync();
    if (!isHosted) return;
    const res = await invokeAction<{ canvas: ClientDraft }>('layout', { canvasId: draft.id, direction: 'LR', respectLocked: true });
    setDraft(res.canvas);
    requestAnimationFrame(() => rf.fitView({ padding: 0.26, duration: 240 }));
  };

  const handleSaveToWorkspace = async () => {
    setShowDocMenu(false);
    if (!draft) return;
    await flushSync();
    if (!isHosted) {
      await downloadBlob(new Blob([toJsonCanvasString(draft.document)], { type: 'application/json' }), `${draft.title}.canvas`);
      return;
    }
    const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[]; path: string }>('save_file', {
      canvasId: draft.id,
      document: draft.document,
    });
    setDraft(res.canvas);
    setCanvases(res.canvases);
    void notifyHost(zh ? `已保存：${res.path}` : `Saved: ${res.path}`);
  };

  const handleCreateSnapshot = useCallback(async (note: string) => {
    try {
      await invokeAction('assets_snapshot', { note });
      await refreshWorkspaceAssets(false);
      void notifyHost(zh ? `已保存快照：${note}` : `Saved snapshot: ${note}`);
    } catch (error) {
      void notifyHost(error instanceof Error ? error.message : String(error), 'error');
    }
  }, [refreshWorkspaceAssets, zh]);

  const handleRollbackSnapshot = useCallback(async (snapshotId: string) => {
    try {
      const lockedPaths = (draft?.document.nodes ?? [])
        .filter((n): n is Extract<CanvasNode, { type: 'file' }> => n.type === 'file' && Boolean(n['x-pi']?.locked) && Boolean(n.file))
        .map((n) => n.file);
      await invokeAction('assets_rollback', { snapshotId, preservePaths: lockedPaths });
      await refreshWorkspaceAssets(true);
      void notifyHost(zh ? '已回滚快照' : 'Restored snapshot');
    } catch (error) {
      void notifyHost(error instanceof Error ? error.message : String(error), 'error');
    }
  }, [draft, refreshWorkspaceAssets, zh]);

  if (isHosted && hostState.mount?.kind === 'controller') {
    return null;
  }

  const selectedNodes = draft ? draft.document.nodes.filter((n) => selectedNodeIds.includes(n.id)) : [];
  const allLocked = selectedNodes.length > 0 && selectedNodes.every((n) => n['x-pi']?.locked);
  const showMultiSelectBar = selectedNodeIds.length > 1 || (selectedNodeIds.length === 0 && selectedEdgeIds.length > 0);
  const filteredWsCanvasFiles = wsCanvasFiles.filter((f) => {
    const q = wsCanvasFilter.trim().toLowerCase();
    return !q || f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q);
  });

  const togglePopover = (kind: LeftPopoverKind) => {
    setQuickBranch(null);
    setShowDocMenu(false);
    setLeftPopover((prev) => {
      const next = prev === kind ? 'none' : kind;
      if (next === 'assets' || next === 'snapshots') void refreshWorkspaceAssets(true);
      return next;
    });
  };

  const renderNodeTypePalette = (branch: QuickBranchState | null) => (
    <div className="pc-palette-sections">
      <div className="pc-palette-group">
        <div className="pc-palette-label">{zh ? '基础节点' : 'Media & Text'}</div>
        <div className="pc-palette-grid">
          <button type="button" className="pc-palette-item" onClick={() => addTextCard(branch)}>
            <span className="pc-palette-name">{zh ? '文本 / Prompt' : 'Text / Prompt'}</span>
          </button>
          <button
            type="button"
            className="pc-palette-item"
            onClick={() => {
              if (branch?.sourceNodeId) setPendingBranchLink({ sourceNodeId: branch.sourceNodeId, side: branch.side });
              setQuickBranch(null);
              setLeftPopover('none');
              fileInputRef.current?.click();
            }}
          >
            <span className="pc-palette-name">{zh ? '图片 / 视频 / 音频' : 'Image / Video / Audio'}</span>
          </button>
          {!branch?.sourceNodeId && (
            <button type="button" className="pc-palette-item" onClick={() => addGroup(branch)}>
              <span className="pc-palette-name">{zh ? '分组区域' : 'Group Frame'}</span>
            </button>
          )}
        </div>
      </div>

      <div className="pc-palette-group">
        <div className="pc-palette-label">{zh ? '专业插件节点（画布直览）' : 'Plugin Nodes (Live Preview)'}</div>
        <div className="pc-palette-grid">
          <button type="button" className="pc-palette-item" onClick={() => void addPluginNode('doc', branch)}>
            <span className="pc-palette-name">{zh ? 'Docs 文档' : 'Docs (.md)'}</span>
          </button>
          <button type="button" className="pc-palette-item" onClick={() => void addPluginNode('excalidraw', branch)}>
            <span className="pc-palette-name">{zh ? 'Excalidraw 手绘' : 'Excalidraw'}</span>
          </button>
          <button type="button" className="pc-palette-item" onClick={() => void addPluginNode('scene3d', branch)}>
            <span className="pc-palette-name">{zh ? '3D 舞台' : '3D Stage'}</span>
          </button>
          <button type="button" className="pc-palette-item" onClick={() => void addPluginNode('sheet', branch)}>
            <span className="pc-palette-name">{zh ? 'Sheets 表格' : 'Sheets'}</span>
          </button>
        </div>
      </div>

      {branch && workspaceAssets.length > 0 && (
        <div className="pc-palette-group">
          <div className="pc-palette-label">{zh ? '工作区已有资产' : 'Workspace Assets'}</div>
          <div className="pc-palette-list">
            {workspaceAssets.slice(0, 5).map((asset) => (
              <button
                key={asset.assetId}
                type="button"
                className="pc-menu-item"
                onClick={() => handleInsertAssetRef(asset, 'latest', undefined, branch)}
              >
                {asset.title}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );

  return (
    <div className="pc-studio-root" data-testid="canvas-shell">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept=".png,.jpg,.jpeg,.webp,.svg,.mp4,.webm,.mp3,.wav,.md,.markdown,.pidoc,.excalidraw,.pisheet,.csv,.pi3d,.json"
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files) void importFilesAt(e.target.files);
          e.target.value = '';
        }}
      />

      <div
        className={`pc-canvas-stage ${dragOver ? 'is-dragover' : ''}`}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files') || e.dataTransfer.types.includes(ASSET_DRAG_MIME)) {
            e.preventDefault();
            setDragOver(true);
          }
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          const rawAsset = e.dataTransfer.getData(ASSET_DRAG_MIME);
          if (rawAsset) {
            try {
              const parsed = JSON.parse(rawAsset) as WorkspaceAssetView;
              const pos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
              handleInsertAssetRef(parsed, 'latest', pos);
            } catch {
              /* ignore */
            }
            return;
          }
          if (e.dataTransfer.files?.length) {
            void importFilesAt(e.dataTransfer.files, e.clientX, e.clientY);
          }
        }}
      >
        <ReactFlow<CanvasFlowNode, Edge>
          nodes={flowNodes}
          edges={flowEdges}
          nodeTypes={CANVAS_NODE_TYPES}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          onSelectionChange={onSelectionChange}
          onPaneClick={(e) => {
            setShowDocMenu(false);
            setQuickBranch(null);
            setLeftPopover((prev) => (prev === 'add' ? 'none' : prev));
            const now = Date.now();
            const prev = lastPaneClickRef.current;
            if (prev && now - prev.time < 320 && Math.hypot(e.clientX - prev.x, e.clientY - prev.y) < 12) {
              lastPaneClickRef.current = null;
              const flowPos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
              setQuickBranch({ sourceNodeId: null, side: 'right', screenX: e.clientX, screenY: e.clientY, flowPos });
            } else {
              lastPaneClickRef.current = { time: now, x: e.clientX, y: e.clientY };
            }
          }}
          connectionMode={ConnectionMode.Loose}
          selectionMode={SelectionMode.Partial}
          panOnScroll
          selectionOnDrag
          fitView
          fitViewOptions={{ padding: 0.26 }}
          minZoom={0.2}
          maxZoom={2.2}
          deleteKeyCode={['Backspace', 'Delete']}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={24} size={1.2} color="var(--pc-grid-dot)" />
          <ZoomPill locale={locale} />
        </ReactFlow>

        {/* Quiet Empty State */}
        {draft && draft.document.nodes.length === 0 && (
          <div className="pc-empty-hint" data-testid="canvas-empty-hint">
            <div className="pc-empty-title">{zh ? '双击画布添加节点，或直接拖入图片、视频与工作区文件' : 'Double-click to add a node, or drop media and workspace files'}</div>
            <div className="pc-empty-actions">
              <button type="button" className="pc-studio-btn is-primary" onClick={() => addTextCard()}>
                {zh ? '+ 文本' : '+ Text'}
              </button>
              <button type="button" className="pc-studio-btn" onClick={() => void addPluginNode('excalidraw')}>
                {zh ? '+ 手绘' : '+ Sketch'}
              </button>
              <button type="button" className="pc-studio-btn" onClick={() => void addPluginNode('scene3d')}>
                {zh ? '+ 3D 舞台' : '+ 3D Stage'}
              </button>
              <button type="button" className="pc-studio-btn" onClick={() => fileInputRef.current?.click()}>
                {zh ? '+ 图片 / 视频' : '+ Media'}
              </button>
            </div>
          </div>
        )}

        {/* Minimal Top-Left Document Pill (Silent Auto-Save, Zero Clutter) */}
        <div className="pc-doc-pill">
          <span
            className={`pc-doc-dot ${syncing ? 'is-syncing' : draft?.dirtyOnDisk && !draft?.workspacePath ? 'is-dirty' : 'is-clean'}`}
            title={syncing ? (zh ? '同步中…' : 'Syncing…') : (zh ? '已自动同步' : 'Synced')}
          />
          <select
            className="pc-doc-select"
            data-testid="canvas-select"
            value={draft?.id ?? ''}
            onChange={(e) => {
              const nextId = e.target.value;
              if (nextId) void flushSync().then(() => loadCanvas(nextId));
            }}
            aria-label={zh ? '切换画布' : 'Switch canvas'}
          >
            {(canvases.length ? canvases : draft ? [draft] : []).map((c) => (
              <option key={c.id} value={c.id}>
                {c.title}
              </option>
            ))}
          </select>

          <div className="pc-menu-wrap">
            <button
              type="button"
              className="pc-icon-btn"
              data-testid="doc-more-btn"
              onClick={() => setShowDocMenu((v) => !v)}
              title={zh ? '画布菜单' : 'Canvas menu'}
            >
              ⋯
            </button>
            {showDocMenu && (
              <div className="pc-studio-menu pc-doc-menu">
                <button type="button" className="pc-menu-item" onClick={() => void handleNewCanvas('blank')}>
                  {zh ? '新建空白画布' : 'New Blank Canvas'}
                </button>
                <button type="button" className="pc-menu-item" data-testid="open-canvas-btn" onClick={() => void openCanvasPickerModal()}>
                  {zh ? '打开 .canvas 文件…' : 'Open .canvas…'}
                </button>
                <button type="button" className="pc-menu-item" data-testid="save-canvas-btn" onClick={() => void handleSaveToWorkspace()}>
                  {zh ? '保存到工作区 .canvas' : 'Save to Workspace'}
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  data-testid="rename-canvas-btn"
                  disabled={!draft}
                  onClick={() => {
                    if (!draft) return;
                    setShowDocMenu(false);
                    setRenameInput(draft.title);
                    setShowRenameModal(true);
                  }}
                >
                  {zh ? '重命名…' : 'Rename…'}
                </button>
                <div className="pc-menu-sep" />
                <button type="button" className="pc-menu-item" onClick={() => void handleAutoLayout()}>
                  {zh ? '自动整理布局' : 'Auto Layout'}
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  onClick={() => {
                    setShowDocMenu(false);
                    togglePopover('snapshots');
                  }}
                >
                  {zh ? '历史快照与回滚…' : 'Snapshots & Restore…'}
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  onClick={() => {
                    setShowDocMenu(false);
                    setShowJson((v) => !v);
                  }}
                >
                  {showJson ? (zh ? '隐藏源码' : 'Hide JSON') : (zh ? '查看 .canvas 源码' : 'View .canvas JSON')}
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Multi-Selection Pill (Top-Center, Never Colliding With Bottom Composer) */}
        {showMultiSelectBar && (
          <div className="pc-top-center-pill" data-testid="selection-bar">
            <span className="pc-tc-count">
              {selectedNodeIds.length > 0
                ? (zh ? `已选 ${selectedNodeIds.length} 项` : `${selectedNodeIds.length} selected`)
                : (zh ? `已选 ${selectedEdgeIds.length} 条连线` : `${selectedEdgeIds.length} edge(s)`)}
            </span>
            {selectedNodeIds.length > 0 && (
              <>
                <span className="pc-pill-sep" />
                <button type="button" className="pc-nt-btn" onClick={() => handleToggleLockNodes(selectedNodeIds)}>
                  {allLocked ? (zh ? '解锁' : 'Unlock') : (zh ? '锁定' : 'Lock')}
                </button>
                <button type="button" className="pc-nt-btn pc-nt-primary" onClick={() => void handleAskNodesInComposer(selectedNodeIds)}>
                  {zh ? '带入对话' : 'Ask Agent'}
                </button>
              </>
            )}
            <span className="pc-pill-sep" />
            <button type="button" className="pc-nt-btn pc-nt-danger" onClick={() => handleDeleteNodesAndEdges(selectedNodeIds, selectedEdgeIds)}>
              {zh ? '删除' : 'Delete'}
            </button>
          </div>
        )}

        {/* Ultra-Clean 2-Icon Left Floating Rail (TapNow / Flora Style) */}
        <nav className="pc-studio-rail" aria-label={zh ? '画布工具' : 'Canvas tools'}>
          <button
            type="button"
            className={`pc-rail-btn ${leftPopover === 'add' ? 'is-active' : ''}`}
            data-testid="rail-add-btn"
            onClick={() => togglePopover('add')}
            title={zh ? '添加节点（媒体 / 文本 / 插件）' : 'Add node'}
          >
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <path d="M10 4.5V15.5M4.5 10H15.5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>

          <button
            type="button"
            className={`pc-rail-btn ${leftPopover === 'assets' ? 'is-active' : ''}`}
            data-testid="toggle-asset-drawer-btn"
            onClick={() => togglePopover('assets')}
            title={zh ? '工作区素材库' : 'Workspace Assets'}
          >
            <svg width="17" height="17" viewBox="0 0 20 20" fill="none" aria-hidden="true">
              <rect x="3" y="3" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
              <rect x="11" y="3" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
              <rect x="3" y="11" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
              <rect x="11" y="11" width="6" height="6" rx="1.5" stroke="currentColor" strokeWidth="1.5" />
            </svg>
          </button>
        </nav>

        {/* Left Popover: Typed Node Creation Palette */}
        {leftPopover === 'add' && (
          <div className="pc-float-panel pc-rail-popover">
            <div className="pc-float-head">
              <span className="pc-float-title">{zh ? '添加节点' : 'Add Node'}</span>
              <button type="button" className="pc-icon-btn" onClick={() => setLeftPopover('none')}>✕</button>
            </div>
            {renderNodeTypePalette(null)}
          </div>
        )}

        {/* Left Popover: Floating 2-Column Visual Asset Gallery */}
        {leftPopover === 'assets' && (
          <AssetDrawer
            assets={workspaceAssets}
            loading={assetsLoading}
            locale={locale}
            workspaceAssetBase={workspaceAssetBase}
            onRefresh={() => void refreshWorkspaceAssets(true)}
            onInsertAssetRef={(asset, pinMode) => handleInsertAssetRef(asset, pinMode)}
            onClose={() => setLeftPopover('none')}
          />
        )}

        {/* Snapshots Popover (accessible quietly via `⋯` menu) */}
        {leftPopover === 'snapshots' && (
          <SnapshotsPopover
            snapshots={assetSnapshots}
            locale={locale}
            onCreateSnapshot={(note) => void handleCreateSnapshot(note)}
            onRollbackSnapshot={(snapshotId) => void handleRollbackSnapshot(snapshotId)}
            onClose={() => setLeftPopover('none')}
          />
        )}

        {/* Quick-Branch / Double-Click Node Type Menu */}
        {quickBranch && (
          <div
            className="pc-quick-branch"
            data-testid="quick-branch-menu"
            style={{
              left: Math.max(68, Math.min(window.innerWidth - 260, quickBranch.screenX)),
              top: Math.max(58, Math.min(window.innerHeight - 320, quickBranch.screenY)),
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {renderNodeTypePalette(quickBranch)}
          </div>
        )}

        {/* Optional JSON Inspector */}
        {showJson && draft && (
          <aside className="pc-float-panel pc-json-panel">
            <div className="pc-float-head">
              <span className="pc-float-title">.canvas JSON</span>
              <div className="pc-float-head-actions">
                <button
                  type="button"
                  className="pc-studio-btn"
                  onClick={() => {
                    void downloadBlob(new Blob([toJsonCanvasString(draft.document)], { type: 'application/json' }), `${draft.title || 'canvas'}.canvas`);
                  }}
                >
                  {zh ? '导出' : 'Export'}
                </button>
                <button type="button" className="pc-icon-btn" onClick={() => setShowJson(false)}>✕</button>
              </div>
            </div>
            <pre className="pc-drawer-pre">{toJsonCanvasString(draft.document)}</pre>
          </aside>
        )}
      </div>

      {/* Open Workspace .canvas Modal */}
      {showOpenModal && (
        <div className="pc-modal-backdrop" data-testid="open-canvas-modal" onClick={() => setShowOpenModal(false)}>
          <div className="pc-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pc-modal-title">{zh ? '打开 .canvas 文件' : 'Open .canvas'}</div>
            {wsCanvasSupported && (
              <div className="pc-modal-list-wrap">
                <input
                  type="text"
                  className="pc-studio-input"
                  placeholder={zh ? '搜索画布…' : 'Filter .canvas…'}
                  value={wsCanvasFilter}
                  onChange={(e) => setWsCanvasFilter(e.target.value)}
                />
                <div className="pc-modal-file-list">
                  {filteredWsCanvasFiles.length === 0 ? (
                    <div className="pc-md-empty">{zh ? '暂无匹配的 .canvas 文件' : 'No matching .canvas files'}</div>
                  ) : (
                    filteredWsCanvasFiles.map((entry) => (
                      <button key={entry.path} type="button" className="pc-modal-file-row" onClick={() => void handleOpenCanvasFile(entry.path)}>
                        <span>{entry.name}</span>
                        <span className="pc-modal-file-path">{entry.path}</span>
                      </button>
                    ))
                  )}
                </div>
              </div>
            )}
            <div className="pc-modal-field">
              <input
                type="text"
                className="pc-studio-input"
                placeholder="canvases/story-pipeline-v2.canvas"
                value={openPathInput}
                onChange={(e) => setOpenPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleOpenCanvasFile(openPathInput);
                  if (e.key === 'Escape') setShowOpenModal(false);
                }}
              />
            </div>
            <div className="pc-modal-actions">
              <button type="button" className="pc-studio-btn" onClick={() => setShowOpenModal(false)}>{zh ? '取消' : 'Cancel'}</button>
              <button type="button" className="pc-studio-btn is-primary" disabled={!openPathInput.trim()} onClick={() => void handleOpenCanvasFile(openPathInput)}>
                {zh ? '打开' : 'Open'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Rename Modal */}
      {showRenameModal && draft && (
        <div className="pc-modal-backdrop" data-testid="rename-canvas-modal" onClick={() => setShowRenameModal(false)}>
          <div className="pc-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pc-modal-title">{zh ? '重命名画布' : 'Rename Canvas'}</div>
            <input
              type="text"
              className="pc-studio-input"
              autoFocus
              value={renameInput}
              onChange={(e) => setRenameInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRenameCanvas();
                if (e.key === 'Escape') setShowRenameModal(false);
              }}
            />
            <div className="pc-modal-actions">
              <button type="button" className="pc-studio-btn" onClick={() => setShowRenameModal(false)}>{zh ? '取消' : 'Cancel'}</button>
              <button type="button" className="pc-studio-btn is-primary" disabled={!renameInput.trim()} onClick={() => void handleRenameCanvas()}>
                {zh ? '确定' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export function App() {
  return (
    <ReactFlowProvider>
      <CanvasInner />
    </ReactFlowProvider>
  );
}
