/**
 * Lovart / LibTV-Grade Spatial Creative Canvas (`@chengzhiyi/pi-canvas`):
 * - Architectural light-studio canvas with subtle gallery edges (on-demand illumination + toggle)
 * - Magnetic Smart Alignment Guides (Figma/Lovart snap feel) & Multi-select Align / Grid / Frame packing
 * - Lovart Touch Edit (`M`): click anywhere on visual cards to drop numbered pins & dispatch localized edits
 * - Self-contained Studio Generation Tray (`Tab`) with `@引用` chips + instant Shimmer Generating placeholder cards
 * - Interactive in-canvas micro-stages (orbit-draggable 3D, Excalidraw, Notion-grade Sheets, editorial Docs, Lightbox)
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
  MiniMap,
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
  type CanvasFileNode,
  type CanvasNode,
  type CanvasSide,
  type PiCanvasTouchPin,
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
  IconAlignCenter,
  IconAlignLeft,
  IconAlignTop,
  IconAssets,
  IconAudio,
  IconChat,
  IconChevronDown,
  IconClose,
  IconCopy,
  IconCube,
  IconCursor,
  IconDoc,
  IconDownload,
  IconEdges,
  IconExternal,
  IconFit,
  IconFrame,
  IconGridArrange,
  IconHand,
  IconImage,
  IconLayout,
  IconLock,
  IconMap,
  IconMore,
  IconPlus,
  IconSheet,
  IconSketch,
  IconSparkles,
  IconTarget,
  IconText,
  IconTrash,
  IconUnlock,
  IconVideo,
} from './icons.tsx';
import { computeSnapAlignment, SmartGuidesOverlay, type GuideLine } from './SmartGuides.tsx';
import {
  CANVAS_NODE_TYPES,
  inferVisualNodeType,
  revokeAllCachedAssets,
  type CanvasFlowNode,
  type CanvasNodeCallbacks,
  type StudioGenerateInput,
  type UpstreamChipRef,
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
type CanvasToolMode = 'select' | 'hand' | 'touch';

interface QuickBranchState {
  sourceNodeId: string | null;
  side: 'left' | 'right';
  screenX: number;
  screenY: number;
  flowPos?: { x: number; y: number };
  dropAnchored?: boolean;
}

function getClientPoint(event: MouseEvent | TouchEvent): { x: number; y: number } {
  if ('changedTouches' in event && event.changedTouches.length > 0) {
    const t = event.changedTouches[0]!;
    return { x: t.clientX, y: t.clientY };
  }
  if ('touches' in event && event.touches.length > 0) {
    const t = event.touches[0]!;
    return { x: t.clientX, y: t.clientY };
  }
  const m = event as MouseEvent;
  return { x: m.clientX, y: m.clientY };
}

interface ContextMenuState {
  x: number;
  y: number;
  flowPos: { x: number; y: number };
  nodeId: string | null;
}

interface LightboxState {
  title: string;
  url: string;
  kind: 'image' | 'video';
  fileName: string;
}

const FIT_VIEW_OPTS = { padding: 0.22, maxZoom: 1, duration: 220 } as const;

function computeMediaBox(naturalWidth: number, naturalHeight: number, targetMax = 380): { width: number; height: number } {
  if (!naturalWidth || !naturalHeight) return { width: 320, height: 220 };
  const ratio = naturalWidth / naturalHeight;
  if (ratio >= 1) {
    const width = Math.min(targetMax, Math.max(240, Math.round(Math.min(naturalWidth, targetMax))));
    const height = Math.max(110, Math.round(width / ratio));
    return { width, height };
  }
  const height = Math.min(targetMax, Math.max(220, Math.round(Math.min(naturalHeight, targetMax))));
  const width = Math.max(150, Math.round(height * ratio));
  return { width, height };
}

function probeImageFileDimensions(file: File): Promise<{ width: number; height: number } | null> {
  if (!file.type.startsWith('image/')) return Promise.resolve(null);
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      URL.revokeObjectURL(url);
      resolve(w > 0 && h > 0 ? { width: w, height: h } : null);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function toFlowNodes(
  doc: CanvasDocument,
  callbacks: CanvasNodeCallbacks,
  locale: 'zh' | 'en',
  selectedIds: Set<string>,
  safeZoneNodeIds: Set<string>,
  isDraggingNode: boolean,
  promptFocusTick: number,
  touchEditMode: boolean,
  peers: PeerAdapterPeer[],
  activeJobProgress: Record<string, WorkflowJobView>,
  workspaceAssetBase?: string,
): CanvasFlowNode[] {
  const ordered = [...doc.nodes].sort((a, b) => (a.type === 'group' ? -1 : 0) - (b.type === 'group' ? -1 : 0));
  const singleSelected = selectedIds.size === 1;
  const nodeMap = new Map(doc.nodes.map((n) => [n.id, n]));

  return ordered.map((node) => {
    const isSelected = selectedIds.has(node.id);
    const upstreamRefs: UpstreamChipRef[] = isSelected && singleSelected
      ? doc.edges
          .filter((e) => e.toNode === node.id)
          .map((e) => nodeMap.get(e.fromNode))
          .filter((n): n is CanvasNode => !!n)
          .map((n) => ({ id: n.id, title: nodeDisplayName(n) }))
      : [];

    return {
      id: node.id,
      type: node.type,
      position: { x: node.x, y: node.y },
      width: node.width,
      height: node.height,
      style: { width: node.width, height: node.height },
      zIndex: node.type === 'group' ? 0 : 10,
      selected: isSelected,
      data: {
        canvasNode: node,
        callbacks,
        locale,
        workspaceAssetBase,
        safeZoneActive: safeZoneNodeIds.has(node.id),
        singleSelected,
        isDraggingNode,
        promptFocusTick: isSelected ? promptFocusTick : 0,
        touchEditActive: touchEditMode,
        upstreamRefs,
        peers,
        activeJob: activeJobProgress[node.id],
      },
    };
  });
}

/**
 * Lovart / LibTV Quiet Gallery Edges:
 * - Soft silk bezier curves with low opacity at rest (no harsh flowchart arrow clutter)
 * - Gracefully illuminates when either connected node is selected
 * - Can be switched to "on-demand only" (hidden until selected) via bottom-right toggle
 */
function toFlowEdges(
  doc: CanvasDocument,
  selectedEdgeIds: Set<string>,
  selectedNodeIds: Set<string>,
  showQuietEdges: boolean,
): Edge[] {
  return doc.edges.map((e) => {
    const semantic = e['x-pi']?.semantic;
    const isSelected = selectedEdgeIds.has(e.id);
    const isAdjacent = selectedNodeIds.has(e.fromNode) || selectedNodeIds.has(e.toNode);
    const hidden = !showQuietEdges && !isSelected && !isAdjacent;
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
      label: isAdjacent || isSelected ? e.label : undefined,
      selected: isSelected,
      animated: isAdjacent,
      hidden,
      style: {
        stroke,
        strokeWidth: isSelected ? 2.2 : isAdjacent ? 1.85 : 1.45,
        strokeOpacity: isSelected || isAdjacent ? 0.94 : 0.48,
        ...(semantic === 'reference' || semantic === 'derived' ? { strokeDasharray: '4 4' } : {}),
      },
      labelStyle: { fontSize: 11, fontWeight: 500, fill: 'var(--pc-muted)' },
      labelBgStyle: { fill: 'var(--pc-bg)', fillOpacity: 0.92 },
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
      text: zh ? '# 新文档\n\n在这里记录想法、脚本或方案。双击进入 Docs 深度编辑。' : '# New Document\n\nWrite notes, scripts, or specs here. Double-click to open in Docs.',
      pluginHint: '@chengzhiyi/pi-docs',
      title: zh ? '新文档' : 'Document',
      width: 300,
      height: 220,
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
      width: 340,
      height: 220,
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
      width: 340,
      height: 220,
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
    width: 340,
    height: 210,
  };
}

function ViewportHud({
  locale,
  showMinimap,
  showQuietEdges,
  onToggleMinimap,
  onToggleEdges,
  rootRef,
}: {
  locale: 'zh' | 'en';
  showMinimap: boolean;
  showQuietEdges: boolean;
  onToggleMinimap: () => void;
  onToggleEdges: () => void;
  rootRef: React.RefObject<HTMLDivElement | null>;
}) {
  const rf = useReactFlow();
  const { zoom } = useViewport();
  const zh = locale === 'zh';

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const inv = Math.min(1.45, Math.max(0.42, 1 / Math.max(0.2, zoom)));
    el.style.setProperty('--pc-inv-zoom', inv.toFixed(4));
  }, [zoom, rootRef]);

  return (
    <div className="pc-zoom-pill" data-testid="canvas-zoom-pill">
      <button
        type="button"
        className={`pc-zoom-icon ${showQuietEdges ? 'is-active' : ''}`}
        onClick={onToggleEdges}
        title={showQuietEdges ? (zh ? '隐藏非选中连线（纯净画板）' : 'Hide unselected wires') : (zh ? '显示关系连线' : 'Show gentle wires')}
      >
        <IconEdges size={14} />
      </button>
      <button
        type="button"
        className={`pc-zoom-icon ${showMinimap ? 'is-active' : ''}`}
        onClick={onToggleMinimap}
        title={zh ? '导航缩略图' : 'Toggle minimap'}
      >
        <IconMap size={14} />
      </button>
      <span className="pc-zoom-sep" />
      <button type="button" className="pc-zoom-btn" onClick={() => void rf.zoomOut({ duration: 150 })} title={zh ? '缩小' : 'Zoom out'}>
        −
      </button>
      <button
        type="button"
        className="pc-zoom-pct"
        onClick={() => void rf.zoomTo(1, { duration: 180 })}
        title={zh ? '重置为 100%' : 'Reset to 100%'}
      >
        {Math.round(zoom * 100)}%
      </button>
      <button type="button" className="pc-zoom-btn" onClick={() => void rf.zoomIn({ duration: 150 })} title={zh ? '放大' : 'Zoom in'}>
        +
      </button>
      <span className="pc-zoom-sep" />
      <button
        type="button"
        className="pc-zoom-icon"
        onClick={() => void rf.fitView(FIT_VIEW_OPTS)}
        title={zh ? '适配画布 (Shift+1)' : 'Fit view (Shift+1)'}
      >
        <IconFit size={14} />
      </button>
    </div>
  );
}

function CanvasInner() {
  const rf = useReactFlow<CanvasFlowNode, Edge>();
  const rootRef = useRef<HTMLDivElement>(null);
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
  const [toolMode, setToolMode] = useState<CanvasToolMode>('select');
  const [spacePanning, setSpacePanning] = useState(false);
  const [showMinimap, setShowMinimap] = useState(false);
  const [showQuietEdges, setShowQuietEdges] = useState(true);
  const [snapGuides, setSnapGuides] = useState<GuideLine[]>([]);
  const [leftPopover, setLeftPopover] = useState<LeftPopoverKind>('none');
  const [showDocSwitcher, setShowDocSwitcher] = useState(false);
  const [showDocMenu, setShowDocMenu] = useState(false);
  const [inlineRenamingDoc, setInlineRenamingDoc] = useState(false);
  const [inlineDocTitle, setInlineDocTitle] = useState('');
  const [showJson, setShowJson] = useState(false);
  const [quickBranch, setQuickBranch] = useState<QuickBranchState | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [isDraggingNode, setIsDraggingNode] = useState(false);
  const [promptFocusTick, setPromptFocusTick] = useState(0);
  const [lightbox, setLightbox] = useState<LightboxState | null>(null);
  const [isConnecting, setIsConnecting] = useState(false);
  const [pendingBranchLink, setPendingBranchLink] = useState<QuickBranchState | null>(null);
  const [pendingUploadNodeId, setPendingUploadNodeId] = useState<string | null>(null);
  const connectDragRef = useRef<{
    nodeId: string;
    handleId: 'left' | 'right';
    startX: number;
    startY: number;
    connected: boolean;
  } | null>(null);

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

  useEffect(() => {
    if (!mountFocusNodeId || !draft) return;
    const node = draft.document.nodes.find((n) => n.id === mountFocusNodeId);
    if (!node) return;
    setSelectedNodeIds([node.id]);
    try {
      void rf.setCenter(node.x + node.width / 2, node.y + node.height / 2, { zoom: 1, duration: 240 });
    } catch {
      /* ignore */
    }
  }, [mountFocusNodeId, draft?.id, rf]);

  const closeAllMenus = useCallback(() => {
    setShowDocMenu(false);
    setShowDocSwitcher(false);
    setQuickBranch(null);
    setContextMenu(null);
  }, []);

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
      /* degrade silently */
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
      if (latestCanvas.workspacePath) {
        try {
          const saved = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('save_file', {
            canvasId: latestCanvas.id,
            document: latestCanvas.document,
          });
          latestCanvas = saved.canvas;
          latestCanvases = saved.canvases;
        } catch {
          /* keep synced state */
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
      requestAnimationFrame(() => rf.fitView(FIT_VIEW_OPTS));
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
      requestAnimationFrame(() => rf.fitView(FIT_VIEW_OPTS));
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

  /**
   * Node-Type-Aware Generation / Execution:
   * - Empty Image / Video / Audio node -> enters Shimmer generating state IN-PLACE so Agent fills this exact node!
   * - Text or Plugin Stage (Docs / Excalidraw / 3D / Sheets) -> updates THIS node in-place (or forks if locked)!
   * - Populated Image / Video / Audio -> spawns a same-type media node downstream wired to the source!
   */
  const handleRunSpecificNode = useCallback(async (nodeId: string, studioInput?: StudioGenerateInput) => {
    const current = draftRef.current;
    if (!current) return;
    const target = current.document.nodes.find((n) => n.id === nodeId);
    if (!target) return;
    if (!studioInput && target['x-pi']?.runMode === 'job' && target['x-pi']?.jobSpec) {
      await handleDispatchNodeJob(target);
      return;
    }

    const visualType = target.type === 'file'
      ? inferVisualNodeType(target.file || '', target['x-pi']?.pluginHint, target['x-pi']?.mediaKind)
      : target.type;
    const isMediaType = visualType === 'image' || visualType === 'video' || visualType === 'audio';
    const isEmptyMedia = target.type === 'file' && !target.file && isMediaType;
    const isInPlaceEdit =
      isEmptyMedia ||
      target.type === 'text' ||
      (target.type === 'file' && !isMediaType);

    const specParts = [
      studioInput?.mode,
      studioInput?.ratio,
      studioInput?.resolution,
      studioInput?.extra,
    ].filter(Boolean);
    const promptSummary = studioInput?.prompt || specParts.join(' · ') || nodeDisplayName(target);
    let targetOutputNodeId = target.id;

    if (isInPlaceEdit && !target['x-pi']?.locked) {
      // Update / generate directly inside this node (LibTV / TapNow in-place fill!)
      mutateDocument((doc) => ({
        ...doc,
        nodes: doc.nodes.map((n) =>
          n.id === target.id
            ? {
                ...n,
                'x-pi': {
                  ...(n['x-pi'] ?? {}),
                  runState: 'running',
                  prompt: promptSummary,
                },
              }
            : n,
        ),
      }));
    } else {
      // Locked or already-populated media node -> spawn a SAME-TYPE downstream node!
      const nextId = `${visualType}-${Date.now().toString(36)}`;
      targetOutputNodeId = nextId;
      const ratioBox = studioInput?.ratio === '9:16'
        ? { width: 210, height: 340 }
        : studioInput?.ratio === '1:1'
          ? { width: 280, height: 280 }
          : studioInput?.ratio === '3:4'
            ? { width: 240, height: 320 }
            : studioInput?.ratio === '4:3'
              ? { width: 320, height: 240 }
              : visualType === 'audio'
                ? { width: 290, height: 64 }
                : { width: Math.min(340, Math.max(260, target.width)), height: Math.min(240, Math.max(180, target.height)) };

      const newNode: CanvasNode = isMediaType
        ? {
            id: nextId,
            type: 'file',
            file: '',
            x: Math.round(target.x + target.width + 72),
            y: Math.round(target.y),
            width: ratioBox.width,
            height: ratioBox.height,
            'x-pi': {
              title: visualType === 'image' ? (zh ? '生成图片' : 'Generated Image') : visualType === 'video' ? (zh ? '生成视频' : 'Generated Video') : (zh ? '生成音频' : 'Generated Audio'),
              mediaKind: visualType,
              role: 'output',
              origin: 'agent',
              runState: 'running',
              prompt: promptSummary,
            },
          }
        : {
            id: nextId,
            type: 'text',
            x: Math.round(target.x + target.width + 72),
            y: Math.round(target.y),
            width: ratioBox.width,
            height: ratioBox.height,
            text: '',
            'x-pi': {
              title: studioInput?.mode || (zh ? '文本版本' : 'Text Output'),
              role: 'output',
              origin: 'agent',
              runState: 'running',
              prompt: promptSummary,
            },
          };

      mutateDocument((doc) => ({
        ...doc,
        nodes: [...doc.nodes, newNode],
        edges: [
          ...doc.edges,
          {
            id: `e-${Date.now().toString(36)}`,
            fromNode: target.id,
            fromSide: 'right',
            toNode: nextId,
            toSide: 'left',
            'x-pi': { semantic: 'derived' },
          },
        ],
      }));
      setSelectedNodeIds([nextId]);
    }

    await flushSync();
    const upstream = getUpstreamContext(current.document, nodeId);
    const upstreamDesc =
      upstream.length > 0
        ? upstream.map((u) => `- [${u.locked ? '锁定参考' : u.type}] ${u.title}${u.file ? ` (${u.file})` : ''}`).join('\n')
        : zh ? '（无上游连线）' : '(no upstream links)';
    const paramsLine = specParts.length ? (zh ? `参数规格：${specParts.join(' · ')}\n` : `Parameters: ${specParts.join(' · ')}\n`) : '';
    const prompt = zh
      ? `请处理画布「${current.title}」(canvasId: ${current.id}) 中的「${visualType}」类型节点「${nodeDisplayName(target)}」(sourceNodeId: ${target.id})。\n${paramsLine}用户指令：${promptSummary}\n请先调用 canvas_read(canvasId="${current.id}", nodeId="${target.id}", includeUpstream=true) 读取当前节点与全部上游连线内容，完成后严格按「${visualType}」类型产物要求通过 canvas_patch 回填到 nodeId="${targetOutputNodeId}"（并将 runState 置为 "idle"）：\n${upstreamDesc}`
      : `Process "${visualType}" node "${nodeDisplayName(target)}" (sourceNodeId: ${target.id}) in canvas "${current.title}" (canvasId: ${current.id}).\n${paramsLine}Instruction: ${promptSummary}\nCall canvas_read(canvasId="${current.id}", nodeId="${target.id}", includeUpstream=true) first, then canvas_patch the "${visualType}" output into nodeId="${targetOutputNodeId}" with runState="idle":\n${upstreamDesc}`;
    await sendHostMessage(prompt);
    void notifyHost(zh ? '已发送指令给 Agent' : 'Dispatched to Agent');
  }, [flushSync, handleDispatchNodeJob, mutateDocument, zh]);

  /** Lovart Touch Edit localized coordinate pin dispatch. */
  const handleSendTouchPin = useCallback(async (nodeId: string, pin: PiCanvasTouchPin) => {
    const current = draftRef.current;
    if (!current) return;
    const target = current.document.nodes.find((n) => n.id === nodeId);
    if (!target) return;
    await flushSync();
    const fileInfo = target.type === 'file' ? `（文件：${target.file}）` : '';
    const prompt = zh
      ? `请对画布「${current.title}」(canvasId: ${current.id}) 中节点「${nodeDisplayName(target)}」(nodeId: ${target.id})${fileInfo} 的指定位置执行局部修改（Touch Edit）：\n- 标注坐标：(${pin.xPct}%, ${pin.yPct}%)\n- 修改要求：${pin.note}\n先调用 canvas_read(canvasId="${current.id}", nodeId="${target.id}", includeUpstream=true) 读取资产与上下文，修改后用 canvas_patch 生成新版本卡片连在右侧（不要覆盖已锁定原图）。`
      : `Apply localized Touch Edit on node "${nodeDisplayName(target)}" (nodeId: ${target.id}) in canvas "${current.title}" (canvasId: ${current.id}) at coordinates (${pin.xPct}%, ${pin.yPct}%): "${pin.note}". Call canvas_read first, then attach the updated result via canvas_patch.`;
    await sendHostMessage(prompt);
    void notifyHost(zh ? `已发送点选局部修改 (${Math.round(pin.xPct)}%, ${Math.round(pin.yPct)}%)` : 'Sent Touch Edit to Agent');
  }, [flushSync, zh]);

  const handleAskNodesInComposer = useCallback(async (nodeIds: string[]) => {
    const current = draftRef.current;
    if (!current || nodeIds.length === 0) return;
    await flushSync();
    const names = nodeIds
      .map((id) => current.document.nodes.find((n) => n.id === id))
      .filter((n): n is CanvasNode => !!n)
      .map((n) => `@${nodeDisplayName(n)}`)
      .join(' ');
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

  const handleDuplicateNodes = useCallback((nodeIds: string[]) => {
    const current = draftRef.current;
    if (!current || nodeIds.length === 0) return;
    const newIds: string[] = [];
    mutateDocument((doc) => {
      const clones: CanvasNode[] = [];
      for (const id of nodeIds) {
        const src = doc.nodes.find((n) => n.id === id);
        if (!src) continue;
        const copyId = `${src.type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
        newIds.push(copyId);
        clones.push({
          ...structuredClone(src),
          id: copyId,
          x: src.x + 36,
          y: src.y + 36,
        });
      }
      return { ...doc, nodes: [...doc.nodes, ...clones] };
    });
    if (newIds.length) setSelectedNodeIds(newIds);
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

  // Multi-select Alignment & Artboard Frame Packing (Figma / Lovart signature!)
  const handleAlignSelected = useCallback((mode: 'left' | 'centerX' | 'top' | 'grid') => {
    const current = draftRef.current;
    if (!current || selectedRef.current.length < 2) return;
    const ids = new Set(selectedRef.current);
    const picked = current.document.nodes.filter((n) => ids.has(n.id));
    if (picked.length < 2) return;

    mutateDocument((doc) => {
      if (mode === 'left') {
        const minX = Math.min(...picked.map((n) => n.x));
        return { ...doc, nodes: doc.nodes.map((n) => (ids.has(n.id) ? { ...n, x: minX } : n)) };
      }
      if (mode === 'top') {
        const minY = Math.min(...picked.map((n) => n.y));
        return { ...doc, nodes: doc.nodes.map((n) => (ids.has(n.id) ? { ...n, y: minY } : n)) };
      }
      if (mode === 'centerX') {
        const avgCenter = Math.round(picked.reduce((s, n) => s + n.x + n.width / 2, 0) / picked.length);
        return { ...doc, nodes: doc.nodes.map((n) => (ids.has(n.id) ? { ...n, x: Math.round(avgCenter - n.width / 2) } : n)) };
      }
      // Grid tidy arrangement
      const sorted = [...picked].sort((a, b) => (a.y - b.y) || (a.x - b.x));
      const cols = Math.min(3, Math.ceil(Math.sqrt(sorted.length)));
      const startX = Math.min(...sorted.map((n) => n.x));
      const startY = Math.min(...sorted.map((n) => n.y));
      const colW = Math.max(...sorted.map((n) => n.width)) + 44;
      const rowH = Math.max(...sorted.map((n) => n.height)) + 52;
      const posMap = new Map<string, { x: number; y: number }>();
      sorted.forEach((n, idx) => {
        posMap.set(n.id, {
          x: Math.round(startX + (idx % cols) * colW),
          y: Math.round(startY + Math.floor(idx / cols) * rowH),
        });
      });
      return {
        ...doc,
        nodes: doc.nodes.map((n) => (posMap.has(n.id) ? { ...n, ...posMap.get(n.id)! } : n)),
      };
    });
  }, [mutateDocument]);

  const handleWrapInArtboard = useCallback(() => {
    const current = draftRef.current;
    if (!current || selectedRef.current.length === 0) return;
    const ids = new Set(selectedRef.current);
    const picked = current.document.nodes.filter((n) => ids.has(n.id) && n.type !== 'group');
    if (picked.length === 0) return;
    const padX = 44;
    const padTop = 58;
    const padBottom = 40;
    const minX = Math.min(...picked.map((n) => n.x)) - padX;
    const minY = Math.min(...picked.map((n) => n.y)) - padTop;
    const maxX = Math.max(...picked.map((n) => n.x + n.width)) + padX;
    const maxY = Math.max(...picked.map((n) => n.y + n.height)) + padBottom;
    const frameId = `frame-${Date.now().toString(36)}`;
    mutateDocument((doc) => ({
      ...doc,
      nodes: [
        {
          id: frameId,
          type: 'group',
          label: zh ? '画板' : 'Artboard',
          x: Math.round(minX),
          y: Math.round(minY),
          width: Math.max(280, Math.round(maxX - minX)),
          height: Math.max(200, Math.round(maxY - minY)),
        },
        ...doc.nodes,
      ],
    }));
    setSelectedNodeIds([frameId]);
  }, [mutateDocument, zh]);

  const handleAutoFitMediaSize = useCallback((nodeId: string, naturalWidth: number, naturalHeight: number) => {
    if (!naturalWidth || !naturalHeight) return;
    mutateDocument((doc) => ({
      ...doc,
      nodes: doc.nodes.map((n) => {
        if (n.id !== nodeId) return n;
        const ratio = naturalWidth / naturalHeight;
        const nextWidth = Math.max(200, Math.min(440, n.width));
        const nextHeight = Math.max(100, Math.min(480, Math.round(nextWidth / ratio)));
        if (Math.abs(n.width - nextWidth) < 3 && Math.abs(n.height - nextHeight) < 3) return n;
        return { ...n, width: nextWidth, height: nextHeight };
      }),
    }));
  }, [mutateDocument]);

  const handleDownloadMedia = useCallback(async (node: CanvasFileNode, url: string) => {
    try {
      const resp = await fetch(url);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const blob = await resp.blob();
      const name = node.file.split('/').pop() || `${nodeDisplayName(node)}.png`;
      await downloadBlob(blob, name);
    } catch (err) {
      void notifyHost(err instanceof Error ? err.message : String(err), 'error');
    }
  }, []);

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
      onPreviewMedia: (node, url, kind) => {
        setLightbox({
          title: nodeDisplayName(node),
          url,
          kind,
          fileName: node.file.split('/').pop() || `${nodeDisplayName(node)}.png`,
        });
      },
      onAutoFitMediaSize: handleAutoFitMediaSize,
      onUploadIntoNode: (nodeId, accept) => {
        setPendingUploadNodeId(nodeId);
        const el = fileInputRef.current;
        if (!el) return;
        el.accept = accept;
        el.click();
      },
      onDownloadMedia: (node, url) => void handleDownloadMedia(node, url),
      onDuplicateNode: (nodeId) => handleDuplicateNodes([nodeId]),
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
      onRunNode: (nodeId, input) => void handleRunSpecificNode(nodeId, input),
      onSendTouchPin: (nodeId, pin) => void handleSendTouchPin(nodeId, pin),
      onToggleTouchEdit: () => setToolMode((prev) => (prev === 'touch' ? 'select' : 'touch')),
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
      closeAllMenus,
      flushSync,
      handleAskNodesInComposer,
      handleAutoFitMediaSize,
      handleDeleteNodesAndEdges,
      handleDownloadMedia,
      handleDuplicateNodes,
      handleResolveProposal,
      handleRunSpecificNode,
      handleSendTouchPin,
      handleToggleLockNodes,
      handleToggleSafeZone,
      mutateDocument,
      workspaceAssets,
    ],
  );

  // ---------- Node Creation ----------
  const computeBranchCoords = useCallback((branch: QuickBranchState | null, box = { width: 300, height: 190 }): { x: number; y: number } => {
    if (branch?.flowPos) {
      if (branch.dropAnchored && branch.sourceNodeId) {
        return {
          x: Math.round(branch.side === 'right' ? branch.flowPos.x : branch.flowPos.x - box.width),
          y: Math.round(branch.flowPos.y - box.height / 2),
        };
      }
      return { x: Math.round(branch.flowPos.x - box.width / 2), y: Math.round(branch.flowPos.y - box.height / 2) };
    }
    if (branch?.sourceNodeId && draftRef.current) {
      const src = draftRef.current.document.nodes.find((n) => n.id === branch.sourceNodeId);
      if (src) {
        const offsetX = branch.side === 'right' ? src.width + 76 : -(box.width + 76);
        return { x: Math.round(src.x + offsetX), y: Math.round(src.y) };
      }
    }
    const center = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    return { x: Math.round(center.x - box.width / 2), y: Math.round(center.y - box.height / 2) };
  }, [rf]);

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

  const addTextCard = useCallback((branch: QuickBranchState | null = null, initialText = '') => {
    const pos = computeBranchCoords(branch, { width: 280, height: 156 });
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
          width: 280,
          height: 156,
          text: initialText,
          'x-pi': { title: zh ? '文本' : 'Text', role: 'note', origin: 'human' },
        },
      ],
      edges: edge ? [...doc.edges, edge] : doc.edges,
    }));
    setSelectedNodeIds([id]);
    closeAllMenus();
    setLeftPopover('none');
  }, [closeAllMenus, computeBranchCoords, mutateDocument, zh]);

  const addMediaNode = useCallback((mediaKind: 'image' | 'video' | 'audio', branch: QuickBranchState | null = null) => {
    const box = mediaKind === 'audio'
      ? { width: 290, height: 64 }
      : mediaKind === 'video'
        ? { width: 340, height: 196 }
        : { width: 320, height: 220 };
    const pos = computeBranchCoords(branch, box);
    const id = `${mediaKind}-${Date.now().toString(36)}`;
    const edge = makeBranchEdge(id, branch);
    const title = mediaKind === 'image' ? (zh ? '图片' : 'Image') : mediaKind === 'video' ? (zh ? '视频' : 'Video') : (zh ? '音频' : 'Audio');
    mutateDocument((doc) => ({
      ...doc,
      nodes: [
        ...doc.nodes,
        {
          id,
          type: 'file',
          file: '',
          x: pos.x,
          y: pos.y,
          width: box.width,
          height: box.height,
          'x-pi': {
            title,
            mediaKind,
            role: mediaKind === 'image' ? 'shot' : 'output',
            origin: 'human',
          },
        },
      ],
      edges: edge ? [...doc.edges, edge] : doc.edges,
    }));
    setSelectedNodeIds([id]);
    closeAllMenus();
    setLeftPopover('none');
  }, [closeAllMenus, computeBranchCoords, mutateDocument, zh]);

  const addPluginNode = useCallback(async (kind: PluginNodePreset, branch: QuickBranchState | null = null) => {
    const seed = pluginPresetSeed(kind, zh);
    const pos = computeBranchCoords(branch, { width: seed.width, height: seed.height });
    closeAllMenus();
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
  }, [closeAllMenus, computeBranchCoords, mutateDocument, refreshWorkspaceAssets, zh]);

  const addArtboardFrame = useCallback((branch: QuickBranchState | null = null) => {
    const pos = computeBranchCoords(branch);
    const id = `frame-${Date.now().toString(36)}`;
    mutateDocument((doc) => ({
      ...doc,
      nodes: [
        {
          id,
          type: 'group',
          label: zh ? '画板 01' : 'Artboard 01',
          x: pos.x - 100,
          y: pos.y - 80,
          width: 640,
          height: 380,
        },
        ...doc.nodes,
      ],
    }));
    setSelectedNodeIds([id]);
    closeAllMenus();
    setLeftPopover('none');
  }, [closeAllMenus, computeBranchCoords, mutateDocument, zh]);

  const handleInsertAssetRef = useCallback((
    asset: WorkspaceAssetView,
    pinMode: 'latest' | 'pinned',
    coords?: { x: number; y: number },
    branch?: QuickBranchState | null,
  ) => {
    const pos = coords ?? (branch ? computeBranchCoords(branch) : (() => {
      const c = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
      return { x: Math.round(c.x - 150 + Math.random() * 44), y: Math.round(c.y - 95 + Math.random() * 44) };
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
          width: mediaKind === 'audio' ? 280 : 320,
          height: mediaKind === 'audio' ? 66 : 210,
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
    closeAllMenus();
  }, [closeAllMenus, computeBranchCoords, mutateDocument, rf]);

  const importFilesAt = useCallback(async (files: FileList | File[], clientX?: number, clientY?: number) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    const fillNodeId = pendingUploadNodeId;
    setPendingUploadNodeId(null);
    const branch = pendingBranchLink;
    setPendingBranchLink(null);
    const basePos = branch
      ? computeBranchCoords(branch, { width: 320, height: 210 })
      : rf.screenToFlowPosition({
          x: clientX ?? window.innerWidth / 2,
          y: clientY ?? window.innerHeight / 2,
        });

    for (let i = 0; i < list.length; i += 1) {
      const file = list[i]!;
      const fallbackName = file.name || `pasted-${Date.now().toString(36)}.png`;
      const dotIdx = fallbackName.lastIndexOf('.');
      const ext = dotIdx >= 0 ? fallbackName.slice(dotIdx).toLowerCase() : '.png';
      const isText = ['.md', '.markdown', '.pidoc', '.excalidraw', '.pisheet', '.csv', '.svg', '.pi3d', '.json'].includes(ext);
      try {
        const natural = await probeImageFileDimensions(file);
        let workspacePath = `canvases/${fallbackName}`;
        if (isHosted) {
          const payload = isText
            ? { fileName: fallbackName, text: await file.text() }
            : { fileName: fallbackName, base64: await fileToBase64(file) };
          const saved = await invokeAction<{ path: string }>('import_asset', payload);
          workspacePath = saved.path;
        }
        const mediaKind = classifyFileMediaKind(workspacePath);
        const dims = mediaKind === 'audio'
          ? { width: 290, height: 64 }
          : natural
            ? computeMediaBox(natural.width, natural.height, 380)
            : { width: 320, height: 210 };

        // If triggered from an empty Image/Video/Audio node's "Upload" button, populate THAT exact node in-place!
        if (i === 0 && fillNodeId) {
          mutateDocument((doc) => ({
            ...doc,
            nodes: doc.nodes.map((n) =>
              n.id === fillNodeId && n.type === 'file'
                ? {
                    ...n,
                    file: workspacePath,
                    width: dims.width,
                    height: dims.height,
                    'x-pi': {
                      ...(n['x-pi'] ?? {}),
                      title: fallbackName,
                      runState: 'idle',
                    },
                  }
                : n,
            ),
          }));
          setSelectedNodeIds([fillNodeId]);
          void refreshWorkspaceAssets(false);
          continue;
        }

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
              x: Math.round(basePos.x - (branch ? 0 : dims.width / 2) + i * 36),
              y: Math.round(basePos.y - (branch ? 0 : dims.height / 2) + i * 28),
              width: dims.width,
              height: dims.height,
              'x-pi': {
                title: fallbackName,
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
  }, [computeBranchCoords, mutateDocument, pendingBranchLink, pendingUploadNodeId, refreshWorkspaceAssets, rf]);

  // Global keyboard shortcuts & clipboard paste (Figma / Lovart / LibTV)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightbox(null);
        setToolMode('select');
        closeAllMenus();
        setLeftPopover('none');
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'j' && isHosted) {
        e.preventDefault();
        void toggleHostComposer();
        return;
      }
      if (isEditableElement(e.target)) return;

      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault();
        setSpacePanning(true);
        return;
      }
      if (e.key === 'Tab' && selectedRef.current.length === 1) {
        e.preventDefault();
        setPromptFocusTick((t) => t + 1);
        return;
      }
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        const lower = e.key.toLowerCase();
        if (lower === 'v') setToolMode('select');
        else if (lower === 'h') setToolMode('hand');
        else if (lower === 'm') setToolMode((prev) => (prev === 'touch' ? 'select' : 'touch'));
        else if (lower === 'f') addArtboardFrame();
        else if (e.shiftKey && (e.key === '1' || e.code === 'Digit1')) {
          e.preventDefault();
          void rf.fitView(FIT_VIEW_OPTS);
        }
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'd' && selectedRef.current.length > 0) {
        e.preventDefault();
        handleDuplicateNodes(selectedRef.current);
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePanning(false);
    };

    const onPaste = (e: ClipboardEvent) => {
      if (isEditableElement(e.target)) return;
      const dt = e.clipboardData;
      if (!dt) return;
      const files: File[] = [];
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        void importFilesAt(files);
        return;
      }
      const text = dt.getData('text/plain')?.trim();
      if (text) {
        e.preventDefault();
        addTextCard(null, text);
      }
    };

    const onClick = () => {
      if (isHosted) void reportHostPointerActivity();
    };

    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('paste', onPaste);
    window.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('paste', onPaste);
      window.removeEventListener('click', onClick, true);
    };
  }, [addArtboardFrame, addTextCard, closeAllMenus, handleDuplicateNodes, importFilesAt, rf]);

  const selectedNodeSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);
  const selectedEdgeSet = useMemo(() => new Set(selectedEdgeIds), [selectedEdgeIds]);

  const flowNodes = useMemo(
    () =>
      draft
        ? toFlowNodes(
            draft.document,
            callbacks,
            locale,
            selectedNodeSet,
            safeZoneNodeIds,
            isDraggingNode,
            promptFocusTick,
            toolMode === 'touch',
            peers,
            activeJobProgress,
            workspaceAssetBase,
          )
        : [],
    [draft, callbacks, locale, selectedNodeSet, safeZoneNodeIds, isDraggingNode, promptFocusTick, toolMode, peers, activeJobProgress, workspaceAssetBase],
  );

  const flowEdges = useMemo(
    () => (draft ? toFlowEdges(draft.document, selectedEdgeSet, selectedNodeSet, showQuietEdges) : []),
    [draft, selectedEdgeSet, selectedNodeSet, showQuietEdges],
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
        const nextArr = [...nextSelection];
        setSelectedNodeIds(nextArr);
      }
      if (!mutated) return;

      const curNodes = draftRef.current?.document.nodes ?? [];
      let nextGuides: GuideLine[] = [];
      let didDragMove = false;

      mutateDocument((doc) => {
        let nodes = [...doc.nodes];
        let edges = [...doc.edges];
        for (const ch of changes) {
          if (ch.type === 'position' && ch.position) {
            const target = curNodes.find((n) => n.id === ch.id);
            if (ch.dragging && target && target.type !== 'group') {
              didDragMove = true;
              const snap = computeSnapAlignment(ch.id, ch.position, { width: target.width, height: target.height }, curNodes);
              nextGuides = snap.guides;
              nodes = nodes.map((n) => (n.id === ch.id ? { ...n, x: Math.round(snap.x), y: Math.round(snap.y) } : n));
            } else {
              nodes = nodes.map((n) => (n.id === ch.id ? { ...n, x: Math.round(ch.position!.x), y: Math.round(ch.position!.y) } : n));
            }
          } else if (ch.type === 'dimensions' && ch.dimensions && ch.resizing !== undefined) {
            nodes = nodes.map((n) =>
              n.id === ch.id
                ? {
                    ...n,
                    width: Math.max(120, Math.round(ch.dimensions!.width)),
                    height: Math.max(54, Math.round(ch.dimensions!.height)),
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

      if (didDragMove) setSnapGuides(nextGuides);
      else if (changes.some((ch) => ch.type === 'position' && ch.dragging === false)) setSnapGuides([]);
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
      if (connectDragRef.current) {
        connectDragRef.current.connected = true;
      }
      const rawFrom = (connection.sourceHandle as CanvasSide | null) ?? 'right';
      const rawTo = (connection.targetHandle as CanvasSide | null) ?? 'left';
      // Normalize left->right drags so upstream flow direction stays left-to-right for `@ref` context
      const flip = rawFrom === 'left' && rawTo === 'right';
      const fromNode = flip ? connection.target : connection.source;
      const toNode = flip ? connection.source : connection.target;
      const fromSide: CanvasSide = flip ? 'right' : rawFrom;
      const toSide: CanvasSide = flip ? 'left' : rawTo;

      setShowQuietEdges(true);
      mutateDocument((doc) => {
        if (doc.edges.some((e) => e.fromNode === fromNode && e.toNode === toNode)) return doc;
        const sourceNode = doc.nodes.find((n) => n.id === fromNode);
        const semantic = sourceNode?.['x-pi']?.locked || sourceNode?.['x-pi']?.role === 'asset-ref' ? 'reference' : 'flow';
        const edge: CanvasEdge = {
          id: `e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
          fromNode,
          fromSide,
          toNode,
          toSide,
          'x-pi': { semantic },
        };
        return { ...doc, edges: [...doc.edges, edge] };
      });
    },
    [mutateDocument],
  );

  const onConnectStart = useCallback(
    (event: MouseEvent | TouchEvent, params: { nodeId: string | null; handleId: string | null }) => {
      if (!params.nodeId) return;
      const pt = getClientPoint(event);
      const side: 'left' | 'right' = params.handleId === 'left' ? 'left' : 'right';
      connectDragRef.current = {
        nodeId: params.nodeId,
        handleId: side,
        startX: pt.x,
        startY: pt.y,
        connected: false,
      };
      setIsConnecting(true);
      closeAllMenus();
    },
    [closeAllMenus],
  );

  const onConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, connectionState?: { isValid?: boolean | null }) => {
      const drag = connectDragRef.current;
      connectDragRef.current = null;
      setIsConnecting(false);
      if (!drag || drag.connected || connectionState?.isValid) return;

      const pt = getClientPoint(event);
      const dist = Math.hypot(pt.x - drag.startX, pt.y - drag.startY);

      // 1) Pure click on the `+` orb (< 6px movement): open Quick-Add menu right beside the orb
      if (dist < 6) {
        setLeftPopover('none');
        setQuickBranch({
          sourceNodeId: drag.nodeId,
          side: drag.handleId,
          screenX: drag.handleId === 'right' ? pt.x + 14 : pt.x - 292,
          screenY: pt.y - 32,
        });
        return;
      }

      // 2) Dragged & dropped onto ANY part of another node card: snap-connect directly!
      const hitNodeEl =
        (event.target instanceof Element ? event.target.closest('.react-flow__node') : null) ??
        document.elementFromPoint(pt.x, pt.y)?.closest('.react-flow__node');
      const targetNodeId = hitNodeEl?.getAttribute('data-id');
      if (targetNodeId && targetNodeId !== drag.nodeId) {
        const targetNode = draftRef.current?.document.nodes.find((n) => n.id === targetNodeId);
        if (targetNode && targetNode.type !== 'group') {
          const isFromLeft = drag.handleId === 'left';
          onConnect({
            source: isFromLeft ? targetNodeId : drag.nodeId,
            sourceHandle: 'right',
            target: isFromLeft ? drag.nodeId : targetNodeId,
            targetHandle: 'left',
          });
          return;
        }
      }

      // 3) Dragged & dropped onto empty canvas: open Quick-Add connected node menu right at drop point!
      const flowPos = rf.screenToFlowPosition({ x: pt.x, y: pt.y });
      setLeftPopover('none');
      setQuickBranch({
        sourceNodeId: drag.nodeId,
        side: drag.handleId,
        screenX: pt.x + 12,
        screenY: pt.y - 24,
        flowPos,
        dropAnchored: true,
      });
    },
    [onConnect, rf],
  );

  const onSelectionChange = useCallback((params: OnSelectionChangeParams) => {
    setSelectedNodeIds(params.nodes.map((n) => n.id));
    setSelectedEdgeIds(params.edges.map((e) => e.id));
  }, []);

  // ---------- Document Menu Actions ----------
  const openCanvasPickerModal = async () => {
    closeAllMenus();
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
      requestAnimationFrame(() => rf.fitView(FIT_VIEW_OPTS));
    } catch (err) {
      void notifyHost(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const commitRenameTitle = async (rawTitle: string) => {
    const nextTitle = rawTitle.trim();
    if (!nextTitle || !draft || nextTitle === draft.title) return;
    await flushSync();
    if (!isHosted) {
      setDraft((prev) => (prev ? { ...prev, title: nextTitle } : prev));
      return;
    }
    try {
      const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('rename', { canvasId: draft.id, title: nextTitle });
      setDraft(res.canvas);
      setCanvases(res.canvases);
    } catch (err) {
      void notifyHost(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const handleRenameCanvas = async () => {
    await commitRenameTitle(renameInput);
    setShowRenameModal(false);
  };

  const handleNewCanvas = async (template: CanvasTemplateId = 'blank') => {
    closeAllMenus();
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
    requestAnimationFrame(() => rf.fitView(FIT_VIEW_OPTS));
  };

  const handleAutoLayout = async () => {
    closeAllMenus();
    if (!draft) return;
    await flushSync();
    if (!isHosted) return;
    const res = await invokeAction<{ canvas: ClientDraft }>('layout', { canvasId: draft.id, direction: 'LR', respectLocked: true });
    setDraft(res.canvas);
    requestAnimationFrame(() => rf.fitView(FIT_VIEW_OPTS));
  };

  const handleSaveToWorkspace = async () => {
    closeAllMenus();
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

  const effectiveHandMode = toolMode === 'hand' || spacePanning;
  const isTouchMode = toolMode === 'touch';
  const selectedNodes = draft ? draft.document.nodes.filter((n) => selectedNodeIds.includes(n.id)) : [];
  const allLocked = selectedNodes.length > 0 && selectedNodes.every((n) => n['x-pi']?.locked);
  const showMultiSelectBar = selectedNodeIds.length > 1 || (selectedNodeIds.length === 0 && selectedEdgeIds.length > 0);
  const filteredWsCanvasFiles = wsCanvasFiles.filter((f) => {
    const q = wsCanvasFilter.trim().toLowerCase();
    return !q || f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q);
  });

  const togglePopover = (kind: LeftPopoverKind) => {
    closeAllMenus();
    setLeftPopover((prev) => {
      const next = prev === kind ? 'none' : kind;
      if (next === 'assets' || next === 'snapshots') void refreshWorkspaceAssets(true);
      return next;
    });
  };

  const triggerMediaUpload = (accept: string, branch: QuickBranchState | null = null) => {
    if (branch?.sourceNodeId) setPendingBranchLink(branch);
    closeAllMenus();
    setLeftPopover('none');
    const el = fileInputRef.current;
    if (!el) return;
    el.accept = accept;
    el.click();
  };

  const renderNodeTypePalette = (branch: QuickBranchState | null) => (
    <div className="pc-palette-sections">
      <div className="pc-palette-group">
        <div className="pc-palette-label">{zh ? '基础创作节点' : 'Core Nodes'}</div>
        <div className="pc-palette-grid">
          <button type="button" className="pc-palette-item" onClick={() => addTextCard(branch)}>
            <span className="pc-palette-badge is-text"><IconText size={14} /></span>
            <span className="pc-palette-name">{zh ? '文本' : 'Text'}</span>
          </button>
          <button type="button" className="pc-palette-item" onClick={() => addMediaNode('image', branch)}>
            <span className="pc-palette-badge is-image"><IconImage size={14} /></span>
            <span className="pc-palette-name">{zh ? '图片' : 'Image'}</span>
          </button>
          <button type="button" className="pc-palette-item" onClick={() => addMediaNode('video', branch)}>
            <span className="pc-palette-badge is-video"><IconVideo size={14} /></span>
            <span className="pc-palette-name">{zh ? '视频' : 'Video'}</span>
          </button>
          <button type="button" className="pc-palette-item" onClick={() => addMediaNode('audio', branch)}>
            <span className="pc-palette-badge is-audio"><IconAudio size={14} /></span>
            <span className="pc-palette-name">{zh ? '音频' : 'Audio'}</span>
          </button>
          {!branch?.sourceNodeId && (
            <button type="button" className="pc-palette-item" onClick={() => addArtboardFrame(branch)}>
              <span className="pc-palette-badge is-group"><IconFrame size={14} /></span>
              <span className="pc-palette-name">{zh ? '画板容器' : 'Artboard'}</span>
            </button>
          )}
        </div>
      </div>

      <div className="pc-palette-group">
        <div className="pc-palette-label">{zh ? '专业插件微舞台' : 'Plugin Micro-Stages'}</div>
        <div className="pc-palette-grid">
          <button type="button" className="pc-palette-item" onClick={() => void addPluginNode('doc', branch)}>
            <span className="pc-palette-badge is-doc"><IconDoc size={14} /></span>
            <span className="pc-palette-name">{zh ? 'Docs 文档' : 'Docs'}</span>
          </button>
          <button type="button" className="pc-palette-item" onClick={() => void addPluginNode('excalidraw', branch)}>
            <span className="pc-palette-badge is-excalidraw"><IconSketch size={14} /></span>
            <span className="pc-palette-name">{zh ? 'Excalidraw' : 'Excalidraw'}</span>
          </button>
          <button type="button" className="pc-palette-item" onClick={() => void addPluginNode('scene3d', branch)}>
            <span className="pc-palette-badge is-scene3d"><IconCube size={14} /></span>
            <span className="pc-palette-name">{zh ? '3D 舞台' : '3D Stage'}</span>
          </button>
          <button type="button" className="pc-palette-item" onClick={() => void addPluginNode('sheet', branch)}>
            <span className="pc-palette-badge is-sheet"><IconSheet size={14} /></span>
            <span className="pc-palette-name">{zh ? 'Sheets 表格' : 'Sheets'}</span>
          </button>
        </div>
      </div>

      {branch && workspaceAssets.length > 0 && (
        <div className="pc-palette-group">
          <div className="pc-palette-label">{zh ? '引用工作区资产' : 'Workspace Assets'}</div>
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

  const ctxNode = contextMenu?.nodeId ? draft?.document.nodes.find((n) => n.id === contextMenu.nodeId) ?? null : null;

  return (
    <div
      ref={rootRef}
      className={`pc-studio-root ${effectiveHandMode ? 'is-hand-mode' : ''} ${isTouchMode ? 'is-touch-mode' : ''} ${isConnecting ? 'is-connecting' : ''}`}
      data-testid="canvas-shell"
    >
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
          onConnectStart={onConnectStart}
          onConnectEnd={onConnectEnd}
          onSelectionChange={onSelectionChange}
          connectOnClick={false}
          connectionRadius={44}
          connectionLineStyle={{ stroke: 'var(--pc-accent)', strokeWidth: 2, strokeDasharray: '5 4' }}
          elevateEdgesOnSelect
          onNodeDragStart={() => setIsDraggingNode(true)}
          onNodeDragStop={() => {
            setIsDraggingNode(false);
            setSnapGuides([]);
          }}
          onPaneClick={(e) => {
            closeAllMenus();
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
          onPaneContextMenu={(e) => {
            e.preventDefault();
            closeAllMenus();
            setLeftPopover('none');
            const flowPos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
            setContextMenu({ x: e.clientX, y: e.clientY, flowPos, nodeId: null });
          }}
          onNodeContextMenu={(e, node) => {
            e.preventDefault();
            closeAllMenus();
            setLeftPopover('none');
            if (!selectedRef.current.includes(node.id)) {
              setSelectedNodeIds([node.id]);
            }
            const flowPos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
            setContextMenu({ x: e.clientX, y: e.clientY, flowPos, nodeId: node.id });
          }}
          connectionMode={ConnectionMode.Loose}
          selectionMode={SelectionMode.Partial}
          panOnScroll
          zoomOnPinch
          panOnDrag={effectiveHandMode ? true : [1, 2]}
          selectionOnDrag={!effectiveHandMode && !isTouchMode}
          fitView
          fitViewOptions={FIT_VIEW_OPTS}
          minZoom={0.2}
          maxZoom={2.5}
          deleteKeyCode={['Backspace', 'Delete']}
          proOptions={{ hideAttribution: true }}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1.1} color="var(--pc-grid-dot)" />
          <SmartGuidesOverlay guides={snapGuides} />
          {showMinimap && (
            <MiniMap
              className="pc-minimap"
              pannable
              zoomable
              nodeColor="var(--pc-accent)"
              maskColor="rgba(15, 23, 42, 0.06)"
            />
          )}
          <ViewportHud
            locale={locale}
            showMinimap={showMinimap}
            showQuietEdges={showQuietEdges}
            onToggleMinimap={() => setShowMinimap((v) => !v)}
            onToggleEdges={() => setShowQuietEdges((v) => !v)}
            rootRef={rootRef}
          />
        </ReactFlow>

        {/* Quiet Touch Edit Mode Banner */}
        {isTouchMode && (
          <div className="pc-mode-banner">
            <IconTarget size={13} />
            <span>{zh ? '点选改图模式 · 点击任意图片 / 3D / 手绘上的位置打标修改' : 'Touch Edit · Click anywhere on visual cards to mark'}</span>
            <button type="button" className="pc-mode-exit" onClick={() => setToolMode('select')}>
              {zh ? '完成 (Esc)' : 'Done'}
            </button>
          </div>
        )}

        {/* Quiet Empty State */}
        {draft && draft.document.nodes.length === 0 && (
          <div className="pc-empty-hint" data-testid="canvas-empty-hint">
            <div className="pc-empty-title">
              {zh ? '双击或右键开始创作 · 直接拖入或 ⌘V 粘贴图片与素材' : 'Double-click or right-click to create · Drop or ⌘V paste media'}
            </div>
            <div className="pc-empty-actions">
              <button type="button" className="pc-studio-btn is-primary" onClick={() => addTextCard()}>
                <IconText size={13} />
                <span>{zh ? '文本' : 'Text'}</span>
              </button>
              <button type="button" className="pc-studio-btn" onClick={() => addMediaNode('image')}>
                <IconImage size={13} />
                <span>{zh ? '图片' : 'Image'}</span>
              </button>
              <button type="button" className="pc-studio-btn" onClick={() => addMediaNode('video')}>
                <IconVideo size={13} />
                <span>{zh ? '视频' : 'Video'}</span>
              </button>
              <button type="button" className="pc-studio-btn" onClick={() => void addPluginNode('excalidraw')}>
                <IconSketch size={13} />
                <span>{zh ? '手绘' : 'Sketch'}</span>
              </button>
              <button type="button" className="pc-studio-btn" onClick={() => void addPluginNode('scene3d')}>
                <IconCube size={13} />
                <span>{zh ? '3D 舞台' : '3D Stage'}</span>
              </button>
            </div>
          </div>
        )}

        {/* Architectural Top-Left Document Pill */}
        <div className="pc-doc-pill">
          <span
            className={`pc-doc-dot ${syncing ? 'is-syncing' : draft?.dirtyOnDisk && !draft?.workspacePath ? 'is-dirty' : 'is-clean'}`}
            title={syncing ? (zh ? '同步中…' : 'Syncing…') : (zh ? '已自动同步' : 'Synced')}
          />

          {inlineRenamingDoc ? (
            <input
              type="text"
              className="pc-doc-inline-input"
              autoFocus
              value={inlineDocTitle}
              onChange={(e) => setInlineDocTitle(e.target.value)}
              onBlur={() => {
                setInlineRenamingDoc(false);
                void commitRenameTitle(inlineDocTitle);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setInlineRenamingDoc(false);
                  void commitRenameTitle(inlineDocTitle);
                }
                if (e.key === 'Escape') setInlineRenamingDoc(false);
              }}
            />
          ) : (
            <div className="pc-menu-wrap">
              <button
                type="button"
                className="pc-doc-trigger"
                data-testid="canvas-select"
                onClick={() => {
                  setShowDocMenu(false);
                  setShowDocSwitcher((v) => !v);
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  if (!draft) return;
                  setShowDocSwitcher(false);
                  setInlineDocTitle(draft.title);
                  setInlineRenamingDoc(true);
                }}
                title={zh ? '点击切换画布，双击原地重命名' : 'Switch canvas or double-click to rename'}
              >
                <span className="pc-doc-title-text">{draft?.title || 'Untitled Canvas'}</span>
                <IconChevronDown size={13} className="pc-doc-chevron" />
              </button>

              {showDocSwitcher && (
                <div className="pc-studio-menu pc-doc-menu">
                  {(canvases.length ? canvases : draft ? [draft] : []).map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className={`pc-menu-item ${c.id === draft?.id ? 'is-current' : ''}`}
                      onClick={() => {
                        setShowDocSwitcher(false);
                        if (c.id !== draft?.id) void flushSync().then(() => loadCanvas(c.id));
                      }}
                    >
                      <span className="pc-menu-item-label">{c.title}</span>
                      {c.id === draft?.id && <span className="pc-menu-check">✓</span>}
                    </button>
                  ))}
                  <div className="pc-menu-sep" />
                  <button type="button" className="pc-menu-item" onClick={() => void handleNewCanvas('blank')}>
                    <IconPlus size={13} />
                    <span>{zh ? '新建空白画布' : 'New Blank Canvas'}</span>
                  </button>
                  <button type="button" className="pc-menu-item" onClick={() => void openCanvasPickerModal()}>
                    <IconDoc size={13} />
                    <span>{zh ? '打开 .canvas 文件…' : 'Open .canvas…'}</span>
                  </button>
                </div>
              )}
            </div>
          )}

          <div className="pc-menu-wrap">
            <button
              type="button"
              className="pc-icon-btn"
              data-testid="doc-more-btn"
              onClick={() => {
                setShowDocSwitcher(false);
                setShowDocMenu((v) => !v);
              }}
              title={zh ? '画布菜单' : 'Canvas menu'}
            >
              <IconMore size={15} />
            </button>
            {showDocMenu && (
              <div className="pc-studio-menu pc-doc-menu">
                <button type="button" className="pc-menu-item" onClick={() => void handleNewCanvas('blank')}>
                  <IconPlus size={13} />
                  <span>{zh ? '新建空白画布' : 'New Blank Canvas'}</span>
                </button>
                <button type="button" className="pc-menu-item" data-testid="open-canvas-btn" onClick={() => void openCanvasPickerModal()}>
                  <IconDoc size={13} />
                  <span>{zh ? '打开 .canvas 文件…' : 'Open .canvas…'}</span>
                </button>
                <button type="button" className="pc-menu-item" data-testid="save-canvas-btn" onClick={() => void handleSaveToWorkspace()}>
                  <IconDownload size={13} />
                  <span>{zh ? '保存到工作区 .canvas' : 'Save to Workspace'}</span>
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
                  <IconSketch size={13} />
                  <span>{zh ? '重命名…' : 'Rename…'}</span>
                </button>
                <div className="pc-menu-sep" />
                <button type="button" className="pc-menu-item" onClick={() => void handleAutoLayout()}>
                  <IconLayout size={13} />
                  <span>{zh ? '自动整理布局' : 'Auto Layout'}</span>
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  onClick={() => {
                    setShowDocMenu(false);
                    togglePopover('snapshots');
                  }}
                >
                  <span>{zh ? '历史快照与回滚…' : 'Snapshots & Restore…'}</span>
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  onClick={() => {
                    setShowDocMenu(false);
                    setShowJson((v) => !v);
                  }}
                >
                  <span>{showJson ? (zh ? '隐藏源码' : 'Hide JSON') : (zh ? '查看 .canvas 源码' : 'View .canvas JSON')}</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Multi-Selection Alignment, Artboard Packing & Agent Bar (Top-Center) */}
        {showMultiSelectBar && (
          <div className="pc-top-center-pill" data-testid="selection-bar">
            <span className="pc-tc-count">
              {selectedNodeIds.length > 0
                ? (zh ? `已选 ${selectedNodeIds.length} 项` : `${selectedNodeIds.length} selected`)
                : (zh ? `已选 ${selectedEdgeIds.length} 条连线` : `${selectedEdgeIds.length} edge(s)`)}
            </span>
            {selectedNodeIds.length > 1 && (
              <>
                <span className="pc-pill-sep" />
                <button type="button" className="pc-nt-icon" title={zh ? '左对齐' : 'Align left'} onClick={() => handleAlignSelected('left')}>
                  <IconAlignLeft size={14} />
                </button>
                <button type="button" className="pc-nt-icon" title={zh ? '水平居中对齐' : 'Align center'} onClick={() => handleAlignSelected('centerX')}>
                  <IconAlignCenter size={14} />
                </button>
                <button type="button" className="pc-nt-icon" title={zh ? '顶部对齐' : 'Align top'} onClick={() => handleAlignSelected('top')}>
                  <IconAlignTop size={14} />
                </button>
                <button type="button" className="pc-nt-icon" title={zh ? '网格整齐排列' : 'Tidy grid'} onClick={() => handleAlignSelected('grid')}>
                  <IconGridArrange size={14} />
                </button>
                <button type="button" className="pc-nt-btn" title={zh ? '打包为画板容器' : 'Wrap in Artboard'} onClick={handleWrapInArtboard}>
                  <IconFrame size={13} />
                  <span>{zh ? '成组画板' : 'Frame'}</span>
                </button>
              </>
            )}
            {selectedNodeIds.length > 0 && (
              <>
                <span className="pc-pill-sep" />
                <button type="button" className="pc-nt-icon" title={allLocked ? (zh ? '解锁' : 'Unlock') : (zh ? '锁定' : 'Lock')} onClick={() => handleToggleLockNodes(selectedNodeIds)}>
                  {allLocked ? <IconUnlock size={14} /> : <IconLock size={14} />}
                </button>
                <button type="button" className="pc-nt-btn pc-nt-ink" onClick={() => void handleAskNodesInComposer(selectedNodeIds)}>
                  <IconChat size={13} />
                  <span>{zh ? '带入对话' : 'Ask Agent'}</span>
                </button>
              </>
            )}
            <span className="pc-pill-sep" />
            <button type="button" className="pc-nt-icon pc-nt-danger" title={zh ? '删除' : 'Delete'} onClick={() => handleDeleteNodesAndEdges(selectedNodeIds, selectedEdgeIds)}>
              <IconTrash size={14} />
            </button>
          </div>
        )}

        {/* Lovart / Figma Canonical Left Studio Tool Dock */}
        <nav className="pc-studio-rail" aria-label={zh ? '画布工具' : 'Canvas tools'}>
          <button
            type="button"
            className={`pc-rail-btn ${!effectiveHandMode && !isTouchMode ? 'is-active' : ''}`}
            onClick={() => setToolMode('select')}
            title={zh ? '选择与框选 (V)' : 'Select (V)'}
          >
            <IconCursor size={16} />
          </button>
          <button
            type="button"
            className={`pc-rail-btn ${effectiveHandMode ? 'is-active' : ''}`}
            onClick={() => setToolMode('hand')}
            title={zh ? '抓手平移 (H / Space)' : 'Hand (H / Space)'}
          >
            <IconHand size={16} />
          </button>
          <button
            type="button"
            className={`pc-rail-btn ${isTouchMode ? 'is-active' : ''}`}
            onClick={() => setToolMode((prev) => (prev === 'touch' ? 'select' : 'touch'))}
            title={zh ? '点选改图打标 (M)' : 'Touch Edit Markup (M)'}
          >
            <IconTarget size={16} />
          </button>
          <span className="pc-rail-sep" />
          <button
            type="button"
            className={`pc-rail-btn ${leftPopover === 'add' ? 'is-active' : ''}`}
            data-testid="rail-add-btn"
            onClick={() => togglePopover('add')}
            title={zh ? '添加节点（媒体 / 文本 / 插件）' : 'Add node'}
          >
            <IconPlus size={17} />
          </button>
          <button
            type="button"
            className="pc-rail-btn"
            onClick={() => addArtboardFrame()}
            title={zh ? '新建画板容器 (F)' : 'New Artboard Frame (F)'}
          >
            <IconFrame size={16} />
          </button>
          <button
            type="button"
            className="pc-rail-btn"
            onClick={() => triggerMediaUpload('.png,.jpg,.jpeg,.webp,.svg,.mp4,.webm,.mp3,.wav')}
            title={zh ? '上传图片 / 视频 / 音频' : 'Upload media'}
          >
            <IconImage size={16} />
          </button>
          <button
            type="button"
            className={`pc-rail-btn ${leftPopover === 'assets' ? 'is-active' : ''}`}
            data-testid="toggle-asset-drawer-btn"
            onClick={() => togglePopover('assets')}
            title={zh ? '工作区素材库' : 'Workspace Assets'}
          >
            <IconAssets size={16} />
          </button>
        </nav>

        {/* Left Popover: Visual Typed Node Palette */}
        {leftPopover === 'add' && (
          <div className="pc-float-panel pc-rail-popover">
            <div className="pc-float-head">
              <span className="pc-float-title">{zh ? '添加节点' : 'Add Node'}</span>
              <button type="button" className="pc-icon-btn" onClick={() => setLeftPopover('none')}><IconClose size={14} /></button>
            </div>
            {renderNodeTypePalette(null)}
          </div>
        )}

        {/* Left Popover: Visual Asset Gallery */}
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

        {/* Snapshots Popover */}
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
              left: Math.max(68, Math.min(window.innerWidth - 294, quickBranch.screenX)),
              top: Math.max(58, Math.min(window.innerHeight - 450, quickBranch.screenY)),
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {renderNodeTypePalette(quickBranch)}
          </div>
        )}

        {/* Right-Click Native-Grade Context Menu */}
        {contextMenu && (
          <div
            className="pc-studio-menu pc-context-menu"
            style={{
              left: Math.max(12, Math.min(window.innerWidth - 228, contextMenu.x)),
              top: Math.max(12, Math.min(window.innerHeight - 300, contextMenu.y)),
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {ctxNode ? (
              <>
                {ctxNode.type === 'file' && ctxNode.file && !['image', 'video', 'audio'].includes(inferVisualNodeType(ctxNode.file, ctxNode['x-pi']?.pluginHint)) && (
                  <button
                    type="button"
                    className="pc-menu-item"
                    onClick={() => {
                      closeAllMenus();
                      callbacks.onOpenResource?.(ctxNode);
                    }}
                  >
                    <IconExternal size={13} />
                    <span>{zh ? '在专业插件中打开' : 'Open in Plugin'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="pc-menu-item"
                  onClick={() => {
                    closeAllMenus();
                    setSelectedNodeIds([ctxNode.id]);
                    setPromptFocusTick((t) => t + 1);
                  }}
                >
                  <IconSparkles size={13} />
                  <span>{zh ? '聚焦底部参数面板' : 'Focus Parameter Panel'}</span>
                  <span className="pc-menu-kbd">Tab</span>
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  onClick={() => {
                    closeAllMenus();
                    setToolMode('touch');
                  }}
                >
                  <IconTarget size={13} />
                  <span>{zh ? '点选改图打标' : 'Touch Edit'}</span>
                  <span className="pc-menu-kbd">M</span>
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  onClick={() => {
                    closeAllMenus();
                    void handleAskNodesInComposer([ctxNode.id]);
                  }}
                >
                  <IconChat size={13} />
                  <span>{zh ? '带入对话' : 'Ask Agent'}</span>
                </button>
                <div className="pc-menu-sep" />
                <button
                  type="button"
                  className="pc-menu-item"
                  onClick={() => {
                    closeAllMenus();
                    handleDuplicateNodes([ctxNode.id]);
                  }}
                >
                  <IconCopy size={13} />
                  <span>{zh ? '创建副本' : 'Duplicate'}</span>
                  <span className="pc-menu-kbd">⌘D</span>
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  onClick={() => {
                    closeAllMenus();
                    handleToggleLockNodes([ctxNode.id]);
                  }}
                >
                  {ctxNode['x-pi']?.locked ? <IconUnlock size={13} /> : <IconLock size={13} />}
                  <span>{ctxNode['x-pi']?.locked ? (zh ? '解锁节点' : 'Unlock') : (zh ? '锁定节点' : 'Lock')}</span>
                </button>
                <div className="pc-menu-sep" />
                <button
                  type="button"
                  className="pc-menu-item is-danger"
                  onClick={() => {
                    closeAllMenus();
                    handleDeleteNodesAndEdges([ctxNode.id]);
                  }}
                >
                  <IconTrash size={13} />
                  <span>{zh ? '删除节点' : 'Delete'}</span>
                  <span className="pc-menu-kbd">⌫</span>
                </button>
              </>
            ) : (
              <>
                <button type="button" className="pc-menu-item" onClick={() => addTextCard({ sourceNodeId: null, side: 'right', screenX: 0, screenY: 0, flowPos: contextMenu.flowPos })}>
                  <IconText size={13} />
                  <span>{zh ? '新建文本节点' : 'Add Text'}</span>
                </button>
                <button type="button" className="pc-menu-item" onClick={() => addMediaNode('image', { sourceNodeId: null, side: 'right', screenX: 0, screenY: 0, flowPos: contextMenu.flowPos })}>
                  <IconImage size={13} />
                  <span>{zh ? '新建图片节点' : 'Add Image'}</span>
                </button>
                <button type="button" className="pc-menu-item" onClick={() => addMediaNode('video', { sourceNodeId: null, side: 'right', screenX: 0, screenY: 0, flowPos: contextMenu.flowPos })}>
                  <IconVideo size={13} />
                  <span>{zh ? '新建视频节点' : 'Add Video'}</span>
                </button>
                <button type="button" className="pc-menu-item" onClick={() => addMediaNode('audio', { sourceNodeId: null, side: 'right', screenX: 0, screenY: 0, flowPos: contextMenu.flowPos })}>
                  <IconAudio size={13} />
                  <span>{zh ? '新建音频节点' : 'Add Audio'}</span>
                </button>
                <button type="button" className="pc-menu-item" onClick={() => addArtboardFrame({ sourceNodeId: null, side: 'right', screenX: 0, screenY: 0, flowPos: contextMenu.flowPos })}>
                  <IconFrame size={13} />
                  <span>{zh ? '新建画板容器' : 'Add Artboard'}</span>
                  <span className="pc-menu-kbd">F</span>
                </button>
                <div className="pc-menu-sep" />
                <button type="button" className="pc-menu-item" onClick={() => void addPluginNode('doc', { sourceNodeId: null, side: 'right', screenX: 0, screenY: 0, flowPos: contextMenu.flowPos })}>
                  <IconDoc size={13} />
                  <span>{zh ? '新建 Docs 文档' : 'Add Docs'}</span>
                </button>
                <button type="button" className="pc-menu-item" onClick={() => void addPluginNode('excalidraw', { sourceNodeId: null, side: 'right', screenX: 0, screenY: 0, flowPos: contextMenu.flowPos })}>
                  <IconSketch size={13} />
                  <span>{zh ? '新建 Excalidraw 手绘' : 'Add Excalidraw'}</span>
                </button>
                <button type="button" className="pc-menu-item" onClick={() => void addPluginNode('scene3d', { sourceNodeId: null, side: 'right', screenX: 0, screenY: 0, flowPos: contextMenu.flowPos })}>
                  <IconCube size={13} />
                  <span>{zh ? '新建 3D 舞台' : 'Add 3D Stage'}</span>
                </button>
                <button type="button" className="pc-menu-item" onClick={() => void addPluginNode('sheet', { sourceNodeId: null, side: 'right', screenX: 0, screenY: 0, flowPos: contextMenu.flowPos })}>
                  <IconSheet size={13} />
                  <span>{zh ? '新建 Sheets 表格' : 'Add Sheets'}</span>
                </button>
                <div className="pc-menu-sep" />
                <button type="button" className="pc-menu-item" onClick={() => { closeAllMenus(); void rf.fitView(FIT_VIEW_OPTS); }}>
                  <IconFit size={13} />
                  <span>{zh ? '适配全画布' : 'Fit View'}</span>
                  <span className="pc-menu-kbd">⇧1</span>
                </button>
                <button type="button" className="pc-menu-item" onClick={() => void handleAutoLayout()}>
                  <IconLayout size={13} />
                  <span>{zh ? '自动整理布局' : 'Auto Layout'}</span>
                </button>
              </>
            )}
          </div>
        )}

        {/* Full-Screen Frosted Media Lightbox */}
        {lightbox && (
          <div className="pc-lightbox" onClick={() => setLightbox(null)}>
            <div className="pc-lightbox-bar" onClick={(e) => e.stopPropagation()}>
              <span className="pc-lightbox-title">{lightbox.title}</span>
              <div className="pc-lightbox-actions">
                <button
                  type="button"
                  className="pc-lightbox-btn"
                  onClick={() => {
                    void fetch(lightbox.url)
                      .then((r) => r.blob())
                      .then((blob) => downloadBlob(blob, lightbox.fileName))
                      .catch(() => undefined);
                  }}
                >
                  <IconDownload size={14} />
                  <span>{zh ? '下载' : 'Download'}</span>
                </button>
                <button type="button" className="pc-lightbox-btn is-icon" onClick={() => setLightbox(null)} title={zh ? '关闭 (Esc)' : 'Close'}>
                  <IconClose size={15} />
                </button>
              </div>
            </div>
            <div className="pc-lightbox-stage" onClick={(e) => e.stopPropagation()}>
              {lightbox.kind === 'video' ? (
                <video src={lightbox.url} controls autoPlay className="pc-lightbox-media" />
              ) : (
                <img src={lightbox.url} alt={lightbox.title} className="pc-lightbox-media" />
              )}
            </div>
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
                <button type="button" className="pc-icon-btn" onClick={() => setShowJson(false)}><IconClose size={14} /></button>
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
                      <button
                        key={entry.path}
                        type="button"
                        className="pc-modal-file-row"
                        data-testid="ws-canvas-file-item"
                        data-path={entry.path}
                        onClick={() => void handleOpenCanvasFile(entry.path)}
                      >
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
                placeholder="canvases/studio-showcase.canvas"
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
              data-testid="rename-canvas-input"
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
              <button type="button" className="pc-studio-btn is-primary" data-testid="confirm-rename-canvas-btn" disabled={!renameInput.trim()} onClick={() => void handleRenameCanvas()}>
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
