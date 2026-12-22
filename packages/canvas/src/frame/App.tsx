/**
 * Main interactive infinite canvas & Four-Gate Storyboard Review Studio for `@chengzhiyi/pi-canvas`.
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
  Controls,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  SelectionMode,
  useReactFlow,
  type Connection,
  type Edge,
  type EdgeChange,
  type NodeChange,
  type OnSelectionChangeParams,
} from '@xyflow/react';
import type { ProductionChangeImpact } from '@chengzhiyi/pi-web-protocol';
import {
  buildVideoHandoffSummary,
  collectReviseNotes,
  computeCanvasNodeChangeImpact,
  computeFourGateSummary,
  extractAnimaticFrames,
  extractOrderedMediaForVideo,
  formatReviseNotesPrompt,
  getUpstreamContext,
} from '../contract/graph.ts';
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
  type PiCanvasGateReviewStatus,
} from '../contract/types.ts';
import type { WorkspaceCanvasEntry, WorkspaceCanvasListResult } from '../runtime/files.ts';
import { AnimaticPlayer } from './AnimaticPlayer.tsx';
import { ASSET_DRAG_MIME, AssetDrawer } from './AssetDrawer.tsx';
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

function toFlowNodes(
  doc: CanvasDocument,
  callbacks: CanvasNodeCallbacks,
  locale: 'zh' | 'en',
  selectedIds: Set<string>,
  safeZoneNodeIds: Set<string>,
  workspaceAssetBase?: string,
): CanvasFlowNode[] {
  // Groups must render behind regular cards
  const ordered = [...doc.nodes].sort((a, b) => (a.type === 'group' ? -1 : 0) - (b.type === 'group' ? -1 : 0));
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
    },
  }));
}

function toFlowEdges(doc: CanvasDocument, selectedEdgeIds: Set<string>): Edge[] {
  return doc.edges.map((e) => {
    const semantic = e['x-pi']?.semantic;
    const isSelected = selectedEdgeIds.has(e.id);
    const stroke = isSelected
      ? 'var(--pc-accent)'
      : semantic === 'reference'
        ? 'var(--pc-c3)'
        : semantic === 'derived'
          ? 'var(--pc-c4)'
          : 'var(--pc-muted)';
    return {
      id: e.id,
      source: e.fromNode,
      target: e.toNode,
      sourceHandle: e.fromSide ?? 'right',
      targetHandle: e.toSide ?? 'left',
      label: e.label,
      selected: isSelected,
      animated: semantic === 'derived',
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: stroke },
      style: {
        stroke,
        strokeWidth: isSelected ? 2.2 : 1.6,
        ...(semantic === 'reference' ? { strokeDasharray: '5 3' } : {}),
      },
      labelStyle: { fontSize: 11, fill: 'var(--pc-text)' },
      labelBgStyle: { fill: 'var(--pc-surface)', fillOpacity: 0.92 },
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
  const [showJson, setShowJson] = useState(false);
  const [showAssetDrawer, setShowAssetDrawer] = useState(false);
  const [workspaceAssets, setWorkspaceAssets] = useState<WorkspaceAssetView[]>([]);
  const [assetSnapshots, setAssetSnapshots] = useState<WorkspaceAssetSnapshot[]>([]);
  const [assetsLoading, setAssetsLoading] = useState(false);
  const [peers, setPeers] = useState<PeerAdapterPeer[]>([{ nodeId: 'local', name: 'Local', online: true, local: true, tags: ['local'], linkType: 'local', rttMs: 0 }]);
  const [activeJobProgress, setActiveJobProgress] = useState<Record<string, WorkflowJobView>>({});
  const [showNewMenu, setShowNewMenu] = useState(false);
  const [showFourGateBar, setShowFourGateBar] = useState<boolean | null>(null);
  const [showAnimatic, setShowAnimatic] = useState(false);
  const [lastImpact, setLastImpact] = useState<{ nodeId: string; impact: ProductionChangeImpact } | null>(null);

  // Open .canvas modal state
  const [showOpenModal, setShowOpenModal] = useState(false);
  const [openPathInput, setOpenPathInput] = useState('');
  const [wsCanvasFiles, setWsCanvasFiles] = useState<WorkspaceCanvasEntry[]>([]);
  const [wsCanvasSupported, setWsCanvasSupported] = useState(false);
  const [wsCanvasFilter, setWsCanvasFilter] = useState('');

  // Rename canvas modal state
  const [showRenameModal, setShowRenameModal] = useState(false);
  const [renameInput, setRenameInput] = useState('');

  const [dragOver, setDragOver] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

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

  // Refresh workspace asset index & peers when hosted canvas becomes active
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
      /* Host without workspace.assets degrades silently */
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

  // Forward Mod+J to host composer toggle and canvas clicks to pointerActivity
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

  const persistLocalBackup = useCallback((current: ClientDraft) => {
    try {
      const session = hostState.mount?.sessionId || 'local';
      localStorage.setItem(`pi-canvas:${session}:${current.id}`, toJsonCanvasString(current.document));
    } catch {
      // Ignore storage quota issues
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
      setDraft(res.canvas);
      setCanvases(res.canvases);
      persistLocalBackup(res.canvas);
      await setHostFlags({ dirty: false, busy: false });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('revision') || msg.includes('版本已更新')) {
        const fresh = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('get', { canvasId: current.id });
        dirtyDocRef.current = null;
        setDraft(fresh.canvas);
        setCanvases(fresh.canvases);
        await setHostFlags({ dirty: false, busy: false });
        void notifyHost(zh ? '检测到 Agent 更新，已刷新到最新画布版本' : 'Canvas updated by Agent; refreshed to latest revision');
      } else {
        await setHostFlags({ busy: false });
        throw error;
      }
    } finally {
      setSyncing(false);
    }
  }, [persistLocalBackup, zh]);

  const scheduleSync = useCallback(
    (nextDoc: CanvasDocument) => {
      dirtyDocRef.current = nextDoc;
      if (draftRef.current) persistLocalBackup({ ...draftRef.current, document: nextDoc });
      if (!isHosted) return;
      void setHostFlags({ dirty: true });
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
      syncTimerRef.current = setTimeout(() => {
        void flushSync().catch((err) => notifyHost(String(err), 'error'));
      }, 450);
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
      requestAnimationFrame(() => rf.fitView({ padding: 0.16, duration: 220 }));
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
      requestAnimationFrame(() => rf.fitView({ padding: 0.16, duration: 220 }));
    },
    [rf],
  );

  // Register hosted lifecycle hooks & initial load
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

  // Gentle background refresh to reflect Agent `canvas_patch` updates while idle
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

  // Report current canvas & selection to pi-webapp's floating composer badge
  useEffect(() => {
    if (!isHosted || !draft) return;
    if (selectedNodeIds.length === 0) {
      void reportHostContext({
        detail: `${draft.title} (${draft.document.nodes.length} nodes)`,
        reference: `Canvas "${draft.title}" (canvasId: ${draft.id}, panel: canvas:${draft.id}). Use canvas_read to inspect.`,
      });
      return;
    }
    const nodes = selectedNodeIds
      .map((id) => draft.document.nodes.find((n) => n.id === id))
      .filter((n): n is CanvasNode => !!n);
    const names = nodes.map((n) => nodeDisplayName(n)).slice(0, 3).join(', ');
    const detail = nodes.length === 1 ? `${draft.title} · ${names}` : `${draft.title} · ${nodes.length} cards (${names})`;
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

  const handleOpenPanel = useCallback(
    async (kind: 'workspace' | 'editor', contentId: string, title: string) => {
      await flushSync();
      try {
        await openHostPanel(kind, contentId, title);
      } catch (err) {
        void notifyHost(err instanceof Error ? err.message : String(err), 'error');
      }
    },
    [flushSync],
  );

  const callbacks = useMemo<CanvasNodeCallbacks>(
    () => ({
      onUpdateNode: (nodeId, updater) => {
        mutateDocument((doc) => {
          const nextDoc: CanvasDocument = {
            ...doc,
            nodes: doc.nodes.map((n) => (n.id === nodeId ? updater(n) : n)),
          };
          const impact = computeCanvasNodeChangeImpact(nextDoc, [nodeId]);
          const hasImpact =
            impact.affectedLineIds.length > 0 ||
            impact.affectedShotIds.length > 0 ||
            impact.affectedSceneIds.length > 0 ||
            impact.humanLockedSkipped.length > 0;
          if (hasImpact) {
            setLastImpact({ nodeId, impact });
          }
          return nextDoc;
        });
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
        void handleOpenPanel(kind, contentId, title);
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
    }),
    [handleOpenPanel, handleResolveProposal, handleToggleSafeZone, mutateDocument, workspaceAssets],
  );

  const selectedNodeSet = useMemo(() => new Set(selectedNodeIds), [selectedNodeIds]);
  const selectedEdgeSet = useMemo(() => new Set(selectedEdgeIds), [selectedEdgeIds]);

  const flowNodes = useMemo(
    () =>
      draft
        ? toFlowNodes(draft.document, callbacks, locale, selectedNodeSet, safeZoneNodeIds, workspaceAssetBase)
        : [],
    [draft, callbacks, locale, selectedNodeSet, safeZoneNodeIds, workspaceAssetBase],
  );

  const flowEdges = useMemo(
    () => (draft ? toFlowEdges(draft.document, selectedEdgeSet) : []),
    [draft, selectedEdgeSet],
  );

  const fourGateSummary = useMemo(
    () => (draft ? computeFourGateSummary(draft.document) : null),
    [draft],
  );
  const animaticFrames = useMemo(
    () => (draft ? extractAnimaticFrames(draft.document) : []),
    [draft],
  );
  const reviseItems = useMemo(
    () => (draft ? collectReviseNotes(draft.document) : []),
    [draft],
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
                    height: Math.max(72, Math.round(ch.dimensions!.height)),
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
    const nIds = params.nodes.map((n) => n.id);
    const eIds = params.edges.map((e) => e.id);
    setSelectedNodeIds(nIds);
    setSelectedEdgeIds(eIds);
  }, []);

  // ---------- Toolbar & Modal Actions ----------
  const openCanvasPickerModal = async () => {
    setShowOpenModal(true);
    setWsCanvasFilter('');
    if (!isHosted) {
      setWsCanvasSupported(false);
      setWsCanvasFiles([]);
      return;
    }
    try {
      const res = await invokeAction<WorkspaceCanvasListResult>('list_workspace_files', {
        maxDepth: 4,
        maxEntries: 500,
      });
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
      const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('open_file', {
        path: targetPath,
      });
      dirtyDocRef.current = null;
      setDraft(res.canvas);
      setCanvases(res.canvases);
      setSelectedNodeIds([]);
      setShowOpenModal(false);
      setOpenPathInput('');
      void notifyHost(zh ? `已打开画布：${targetPath}` : `Opened canvas: ${targetPath}`);
      requestAnimationFrame(() => rf.fitView({ padding: 0.16, duration: 220 }));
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
      const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('rename', {
        canvasId: draft.id,
        title: nextTitle,
      });
      setDraft(res.canvas);
      setCanvases(res.canvases);
      setShowRenameModal(false);
      void notifyHost(zh ? `已重命名为：${nextTitle}` : `Renamed canvas to: ${nextTitle}`);
    } catch (err) {
      void notifyHost(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const addTextCard = () => {
    const center = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    const id = `card-${Date.now().toString(36)}`;
    mutateDocument((doc) => ({
      ...doc,
      nodes: [
        ...doc.nodes,
        {
          id,
          type: 'text',
          x: Math.round(center.x - 140),
          y: Math.round(center.y - 80),
          width: 280,
          height: 160,
          color: String(1 + (doc.nodes.length % 5)),
          text: zh ? '### 新卡片\n双击直接编辑 Markdown 内容。' : '### New Card\nDouble-click to edit Markdown.',
          'x-pi': { title: zh ? '新卡片' : 'New Card', origin: 'human' },
        },
      ],
    }));
    setSelectedNodeIds([id]);
  };

  const addGroup = () => {
    const center = rf.screenToFlowPosition({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
    const id = `grp-${Date.now().toString(36)}`;
    mutateDocument((doc) => ({
      ...doc,
      nodes: [
        {
          id,
          type: 'group',
          label: zh ? '新分组' : 'New Group',
          x: Math.round(center.x - 200),
          y: Math.round(center.y - 140),
          width: 400,
          height: 280,
          color: '4',
        },
        ...doc.nodes,
      ],
    }));
    setSelectedNodeIds([id]);
  };

  const importFilesAt = async (files: FileList | File[], clientX?: number, clientY?: number) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    const basePos = rf.screenToFlowPosition({
      x: clientX ?? window.innerWidth / 2,
      y: clientY ?? window.innerHeight / 2,
    });

    for (let i = 0; i < list.length; i += 1) {
      const file = list[i]!;
      const ext = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
      const isText = ext === '.md' || ext === '.svg' || ext === '.pi3d' || ext === '.json';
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
        mutateDocument((doc) => ({
          ...doc,
          nodes: [
            ...doc.nodes,
            {
              id,
              type: 'file',
              file: workspacePath,
              x: Math.round(basePos.x - 140 + i * 36),
              y: Math.round(basePos.y - 100 + i * 28),
              width: mediaKind === 'audio' ? 280 : 300,
              height: mediaKind === 'audio' ? 140 : 240,
              color: mediaKind === 'image' ? '3' : mediaKind === 'video' ? '5' : '2',
              'x-pi': {
                title: file.name,
                role: mediaKind === 'image' ? 'shot' : 'output',
                origin: 'human',
                ...(mediaKind === 'image' || mediaKind === 'video'
                  ? { gate: 2 as const, gateReview: { status: 'pending' as const, durationSec: 3 } }
                  : {}),
              },
            },
          ],
        }));
        setSelectedNodeIds([id]);
        void notifyHost(zh ? `已导入资产：${workspacePath}` : `Imported asset: ${workspacePath}`);
      } catch (err) {
        void notifyHost(err instanceof Error ? err.message : String(err), 'error');
      }
    }
  };

  const handleNewCanvas = async (template: CanvasTemplateId) => {
    setShowNewMenu(false);
    await flushSync();
    if (!isHosted) {
      const doc = createTemplateDocument(template);
      setDraft({
        id: `local-${Date.now().toString(36)}`,
        title: doc['x-pi']?.title || 'Untitled Canvas',
        revision: 1,
        nodeCount: doc.nodes.length,
        edgeCount: doc.edges.length,
        lockedCount: doc.nodes.filter((n) => n['x-pi']?.locked).length,
        proposalCount: 0,
        staleCount: 0,
        workspacePath: null,
        dirtyOnDisk: true,
        canRevert: false,
        document: doc,
        selection: [],
      });
      requestAnimationFrame(() => rf.fitView({ padding: 0.16, duration: 220 }));
      return;
    }
    const res = await invokeAction<{ canvas: ClientDraft; canvases: DraftSummary[] }>('new', { template });
    setDraft(res.canvas);
    setCanvases(res.canvases);
    setSelectedNodeIds([]);
    requestAnimationFrame(() => rf.fitView({ padding: 0.16, duration: 220 }));
  };

  const handleAutoLayout = async () => {
    if (!draft) return;
    await flushSync();
    if (!isHosted) return;
    const res = await invokeAction<{ canvas: ClientDraft }>('layout', { canvasId: draft.id, direction: 'LR', respectLocked: true });
    setDraft(res.canvas);
    requestAnimationFrame(() => rf.fitView({ padding: 0.16, duration: 260 }));
  };

  const handleRevert = async () => {
    if (!draft || !isHosted) return;
    await flushSync();
    const res = await invokeAction<{ canvas: ClientDraft; revertedSummary: string }>('revert', { canvasId: draft.id });
    setDraft(res.canvas);
    void notifyHost(zh ? `已回退版本：${res.revertedSummary}` : `Reverted: ${res.revertedSummary}`);
  };

  const handleSaveToWorkspace = async () => {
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
    void notifyHost(zh ? `已保存到工作区：${res.path}` : `Saved to workspace: ${res.path}`);
  };

  const handleToggleLock = async () => {
    if (!draft || selectedNodeIds.length === 0) return;
    const selectedNodes = draft.document.nodes.filter((n) => selectedNodeIds.includes(n.id));
    const nextLocked = !selectedNodes.every((n) => n['x-pi']?.locked);
    mutateDocument((doc) => ({
      ...doc,
      nodes: doc.nodes.map((n) =>
        selectedNodeIds.includes(n.id) ? { ...n, 'x-pi': { ...(n['x-pi'] ?? {}), locked: nextLocked } } : n,
      ),
    }));
  };

  const handleInsertAssetRef = useCallback((asset: WorkspaceAssetView, pinMode: 'latest' | 'pinned', coords?: { x: number; y: number }) => {
    const pos = coords ?? { x: 120 + Math.round(Math.random() * 80), y: 120 + Math.round(Math.random() * 80) };
    const id = `ref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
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
          width: 280,
          height: 185,
          color: '3',
          'x-pi': {
            title: asset.title,
            role: 'asset-ref',
            assetId: asset.assetId,
            pinMode,
            ...(pinMode === 'pinned' ? { pinnedSha256: asset.sha256 } : {}),
            observedSha256: asset.sha256,
            ...(asset.proxyPosterUrl ? { poster: asset.proxyPosterUrl } : {}),
            locked: true,
          },
        },
      ],
    }));
    setSelectedNodeIds([id]);
  }, [mutateDocument]);

  const handleDispatchNodeJob = useCallback(async (node: CanvasNode) => {
    if (!draft || !isHosted) return;
    await flushSync();
    try {
      const res = await invokeAction<{ job: WorkflowJobView; canvas?: ClientDraft }>('workflow_dispatch_job', {
        canvasId: draft.id,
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
            canvasId: draft.id,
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
  }, [draft, flushSync, refreshWorkspaceAssets, zh]);

  const handleCreateSnapshot = useCallback(async (note: string) => {
    try {
      await invokeAction('assets_snapshot', { note });
      await refreshWorkspaceAssets(false);
      void notifyHost(zh ? `已创建工作区快照：${note}` : `Created snapshot: ${note}`);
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
      void notifyHost(zh ? '已从本地 CAS 回滚快照（已锁定节点受保护）' : 'Rolled back snapshot from local CAS (locked nodes preserved)');
    } catch (error) {
      void notifyHost(error instanceof Error ? error.message : String(error), 'error');
    }
  }, [draft, refreshWorkspaceAssets, zh]);

  const handleAgentRerunSelected = async () => {
    if (!draft || selectedNodeIds.length === 0) return;
    await flushSync();
    const targetId = selectedNodeIds[0]!;
    const target = draft.document.nodes.find((n) => n.id === targetId);
    if (!target) return;
    if (target['x-pi']?.runMode === 'job' && target['x-pi']?.jobSpec) {
      await handleDispatchNodeJob(target);
      return;
    }
    const upstream = getUpstreamContext(draft.document, targetId);
    const upstreamDesc =
      upstream.length > 0
        ? upstream.map((u) => `- [${u.locked ? '锁定参考' : u.type}] ${u.title}${u.file ? ` (${u.file})` : ''}`).join('\n')
        : zh ? '（无显式上游连线）' : '(no explicit upstream links)';
    const prompt = zh
      ? `请针对画布「${draft.title}」(canvasId: ${draft.id}) 中的节点「${nodeDisplayName(target)}」(nodeId: ${target.id}) 进行生成/更新。\n先调用 canvas_read(canvasId="${draft.id}", nodeId="${target.id}", includeUpstream=true) 读取完整上游依赖，再结合以下关联参考执行并调用 canvas_patch 回填结果（切勿覆盖已锁定节点）：\n${upstreamDesc}`
      : `Please generate/update node "${nodeDisplayName(target)}" (nodeId: ${target.id}) in canvas "${draft.title}" (canvasId: ${draft.id}). Call canvas_read(canvasId="${draft.id}", nodeId="${target.id}", includeUpstream=true) first, honor all upstream references, and write back via canvas_patch:\n${upstreamDesc}`;
    await sendHostMessage(prompt);
    void notifyHost(zh ? '已将目标节点与上游依赖发给 Agent 执行' : 'Sent target node & upstream context to Agent');
  };

  const handleAskInComposer = async () => {
    if (!draft || selectedNodeIds.length === 0) return;
    await flushSync();
    const names = selectedNodeIds
      .map((id) => draft.document.nodes.find((n) => n.id === id))
      .filter((n): n is CanvasNode => !!n)
      .map((n) => `「${nodeDisplayName(n)}」`)
      .join('、');
    const text = zh
      ? `结合画布「${draft.title}」(canvasId: ${draft.id}) 中选中的 ${names}（nodeIds: ${selectedNodeIds.join(', ')}），帮我：`
      : `Based on selected cards ${names} in canvas "${draft.title}" (canvasId: ${draft.id}), please: `;
    await fillHostComposer(text);
  };

  const handleSendReviseNotes = async () => {
    if (!draft || reviseItems.length === 0) return;
    await flushSync();
    const prompt = formatReviseNotesPrompt(draft.title, draft.id, reviseItems, locale);
    await fillHostComposer(prompt);
    void notifyHost(
      zh ? `已整理 ${reviseItems.length} 条待修改意见并填入对话输入框` : `Prepared ${reviseItems.length} revision note(s) in composer`,
    );
  };

  const handleHandoffToVideo = async (useSelection = false) => {
    if (!draft) return;
    await flushSync();
    const summary = buildVideoHandoffSummary(draft.document, {
      title: draft.title,
      canvasId: draft.id,
      selectedIds: useSelection && selectedNodeIds.length ? selectedNodeIds : undefined,
      safeZoneCheckedIds: safeZoneNodeIds,
      locale,
    });
    if (summary.shots.length === 0) return;
    await fillHostComposer(summary.prompt);
    void notifyHost(
      zh
        ? `已生成 Gate 4 结构化移交清单（${summary.shots.length} 镜，${summary.totalDurationSec}s）并填入输入框`
        : `Prepared structured Gate 4 handoff (${summary.shots.length} shots, ${summary.totalDurationSec}s) in composer`,
    );
  };

  const handleSetNodeGateStatus = (nodeId: string, target: 'pass' | 'revise') => {
    mutateDocument((doc) => ({
      ...doc,
      nodes: doc.nodes.map((n) => {
        if (n.id !== nodeId) return n;
        const curStatus: PiCanvasGateReviewStatus = n['x-pi']?.gateReview?.status ?? 'pending';
        const nextStatus: PiCanvasGateReviewStatus = curStatus === target ? 'pending' : target;
        return {
          ...n,
          'x-pi': {
            ...(n['x-pi'] ?? {}),
            gateReview: {
              ...(n['x-pi']?.gateReview ?? {}),
              status: nextStatus,
            },
          },
        };
      }),
    }));
  };

  const handleDeleteSelected = () => {
    if (selectedNodeIds.length === 0 && selectedEdgeIds.length === 0) return;
    const dropNodes = new Set(selectedNodeIds);
    const dropEdges = new Set(selectedEdgeIds);
    mutateDocument((doc) => ({
      ...doc,
      nodes: doc.nodes.filter((n) => !dropNodes.has(n.id)),
      edges: doc.edges.filter((e) => !dropEdges.has(e.id) && !dropNodes.has(e.fromNode) && !dropNodes.has(e.toNode)),
    }));
    setSelectedNodeIds([]);
    setSelectedEdgeIds([]);
  };

  // Controller frame stays invisible
  if (isHosted && hostState.mount?.kind === 'controller') {
    return null;
  }

  const selectedNodes = draft ? draft.document.nodes.filter((n) => selectedNodeIds.includes(n.id)) : [];
  const allLocked = selectedNodes.length > 0 && selectedNodes.every((n) => n['x-pi']?.locked);
  const selectedMediaCount = draft ? extractOrderedMediaForVideo(draft.document, selectedNodeIds).length : 0;
  const gateBarVisible = showFourGateBar ?? Boolean(fourGateSummary?.hasStoryboardGates);

  const filteredWsCanvasFiles = wsCanvasFiles.filter((f) => {
    const q = wsCanvasFilter.trim().toLowerCase();
    return !q || f.path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q);
  });

  return (
    <div className="pc-shell" data-testid="canvas-shell">
      <header className="pc-topbar">
        <div className="pc-topbar-left">
          <select
            className="pc-select"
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

          <button
            type="button"
            className="pc-btn pc-btn-subtle"
            data-testid="rename-canvas-btn"
            disabled={!draft}
            title={zh ? '重命名当前画布' : 'Rename canvas'}
            onClick={() => {
              if (!draft) return;
              setRenameInput(draft.title);
              setShowRenameModal(true);
            }}
          >
            {zh ? '重命名' : 'Rename'}
          </button>

          <button
            type="button"
            className="pc-btn pc-btn-subtle"
            data-testid="open-canvas-btn"
            title={zh ? '从工作区打开 .canvas 文件' : 'Open workspace .canvas file'}
            onClick={() => void openCanvasPickerModal()}
          >
            {zh ? '打开 .canvas' : 'Open .canvas'}
          </button>

          <div className="pc-menu-wrap">
            <button
              type="button"
              className="pc-btn pc-btn-subtle"
              data-testid="new-canvas-menu-btn"
              onClick={() => setShowNewMenu((v) => !v)}
            >
              {zh ? '＋ 新建' : '+ New'}
            </button>
            {showNewMenu && (
              <div className="pc-menu">
                <button
                  type="button"
                  className="pc-menu-item"
                  data-testid="new-tpl-blank"
                  onClick={() => void handleNewCanvas('blank')}
                >
                  {zh ? '空白画布' : 'Blank Canvas'}
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  data-testid="new-tpl-generic"
                  onClick={() => void handleNewCanvas('generic-pipeline')}
                >
                  {zh ? '通用多插件工作流模板' : 'Generic Workflow Pipeline'}
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  data-testid="new-tpl-story-video"
                  onClick={() => void handleNewCanvas('story-excalidraw-3d-video')}
                >
                  {zh ? '故事 → 分镜 → 3D → 视频模板' : 'Story → Excalidraw → 3D → Video'}
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  data-testid="new-tpl-research"
                  onClick={() => void handleNewCanvas('research')}
                >
                  {zh ? '研究与架构画布' : 'Research & Architecture'}
                </button>
                <button
                  type="button"
                  className="pc-menu-item"
                  data-testid="new-tpl-storyboard"
                  onClick={() => void handleNewCanvas('storyboard')}
                >
                  {zh ? '四闸门故事板审片台' : 'Four-Gate Storyboard Studio'}
                </button>
              </div>
            )}
          </div>

          {draft && (
            <span className={`pc-badge ${draft.proposalCount > 0 ? 'pc-badge-warn' : draft.dirtyOnDisk ? '' : 'pc-badge-ok'}`}>
              {syncing
                ? zh ? '同步中…' : 'Syncing…'
                : draft.proposalCount > 0
                  ? zh ? `${draft.proposalCount} 待审提案` : `${draft.proposalCount} proposals`
                  : `rev ${draft.revision}`}
            </span>
          )}
        </div>

        <div className="pc-topbar-right">
          <button
            type="button"
            className={`pc-btn ${showAssetDrawer ? 'pc-btn-subtle is-active-btn' : ''}`}
            data-testid="toggle-asset-drawer-btn"
            onClick={() => {
              const next = !showAssetDrawer;
              setShowAssetDrawer(next);
              if (next) void refreshWorkspaceAssets(true);
            }}
            title={zh ? '打开左侧工作区资产库与无 Git 快照' : 'Toggle Workspace Assets & Snapshots drawer'}
          >
            {zh ? '资产库' : 'Assets'}
          </button>
          <button
            type="button"
            className={`pc-btn ${gateBarVisible ? 'pc-btn-subtle is-active-btn' : ''}`}
            data-testid="toggle-four-gate-btn"
            onClick={() => setShowFourGateBar((v) => !(v ?? Boolean(fourGateSummary?.hasStoryboardGates)))}
            title={zh ? '切换四闸门故事板审片进度条' : 'Toggle Four-Gate review bar'}
          >
            {zh ? '四闸门' : '4-Gate'}
          </button>
          <button type="button" className="pc-btn" onClick={addTextCard} title={zh ? '新增 Markdown 卡片' : 'Add Markdown card'}>
            {zh ? '＋ 卡片' : '+ Card'}
          </button>
          <button type="button" className="pc-btn" onClick={addGroup} title={zh ? '新增分组框' : 'Add group'}>
            {zh ? '＋ 分组' : '+ Group'}
          </button>
          <button
            type="button"
            className="pc-btn"
            onClick={() => fileInputRef.current?.click()}
            title={zh ? '导入本地图片/视频/音频/Markdown' : 'Import image/video/audio/Markdown'}
          >
            {zh ? '＋ 媒体' : '+ Media'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept=".png,.jpg,.jpeg,.webp,.svg,.mp4,.webm,.mp3,.wav,.md,.pi3d,.json"
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files) void importFilesAt(e.target.files);
              e.target.value = '';
            }}
          />
          <button type="button" className="pc-btn" onClick={() => void handleAutoLayout()} title={zh ? '按依赖层级自动整齐排版（保持锁定卡片位置）' : 'Auto layout unlocked cards'}>
            {zh ? '自动排版' : 'Layout'}
          </button>
          {draft?.canRevert && (
            <button type="button" className="pc-btn" onClick={() => void handleRevert()} title={zh ? '撤销到上一个快照' : 'Revert to previous snapshot'}>
              {zh ? '撤销' : 'Revert'}
            </button>
          )}
          <button type="button" className="pc-btn pc-btn-primary" data-testid="save-canvas-btn" onClick={() => void handleSaveToWorkspace()}>
            {zh ? '保存 .canvas' : 'Save'}
          </button>
          <button type="button" className="pc-btn pc-btn-subtle" onClick={() => setShowJson((v) => !v)} title="JSON Canvas 1.0">
            .canvas
          </button>
        </div>
      </header>

      {/* Four-Gate Storyboard Review Progress Bar */}
      {gateBarVisible && draft && fourGateSummary && (
        <div className="pc-gate-bar" data-testid="four-gate-bar">
          <div className="pc-gate-steps">
            <div className="pc-gate-chip" data-testid="gate1-summary">
              <span className="pc-gate-num">G1</span>
              <span className="pc-gate-label">{zh ? '故事节拍' : 'Story Beat'}</span>
              <span className="pc-gate-counts">
                {fourGateSummary.gates[1].pass}/{fourGateSummary.gates[1].total}
              </span>
              {fourGateSummary.gate1Budget.nodeIds.length > 0 && (
                <span
                  className={`pc-budget-pill ${fourGateSummary.gate1Budget.exceeded ? 'is-over-budget' : ''}`}
                  data-testid="gate1-budget"
                  data-over-budget={fourGateSummary.gate1Budget.exceeded ? 'true' : 'false'}
                  title={
                    fourGateSummary.gate1Budget.exceeded
                      ? zh
                        ? 'Gate 1 节拍卡超过 150 行或 6 KB 参考预算，建议先收拢骨架再批量出图（非阻塞）'
                        : 'Gate 1 beat sheet exceeds 150 lines or 6 KB reference budget (non-blocking)'
                      : zh
                        ? 'Gate 1 节拍预算：参考 <= 150 行 / 6 KB'
                        : 'Gate 1 beat budget: target <= 150 lines / 6 KB'
                  }
                >
                  {fourGateSummary.gate1Budget.exceeded ? '⚠ ' : ''}
                  {fourGateSummary.gate1Budget.lines}L · {(fourGateSummary.gate1Budget.bytes / 1024).toFixed(1)}KB
                </span>
              )}
            </div>

            <span className="pc-gate-arrow">→</span>

            <div className="pc-gate-chip" data-testid="gate2-summary">
              <span className="pc-gate-num">G2</span>
              <span className="pc-gate-label">{zh ? '分镜审片' : 'Storyboard'}</span>
              <span className="pc-gate-counts" data-testid="gate2-counts">
                <span className="pc-cnt-pass">{fourGateSummary.gates[2].pass}✓</span>
                <span className="pc-cnt-revise">{fourGateSummary.gates[2].revise}✎</span>
                <span className="pc-cnt-pending">{fourGateSummary.gates[2].pending}○</span>
              </span>
            </div>

            <span className="pc-gate-arrow">→</span>

            <div className="pc-gate-chip">
              <span className="pc-gate-num">G3</span>
              <button
                type="button"
                className="pc-gate-action-btn"
                data-testid="open-animatic-btn"
                disabled={animaticFrames.length === 0}
                onClick={() => setShowAnimatic(true)}
              >
                ▶ {zh ? `Animatic 预演 (${animaticFrames.length})` : `Animatic (${animaticFrames.length})`}
              </button>
            </div>

            <span className="pc-gate-arrow">→</span>

            <div className="pc-gate-chip">
              <span className="pc-gate-num">G4</span>
              <button
                type="button"
                className="pc-gate-action-btn"
                data-testid="gate4-handoff-btn"
                disabled={animaticFrames.length === 0 && extractOrderedMediaForVideo(draft.document).length === 0}
                onClick={() => void handleHandoffToVideo()}
              >
                {zh ? '交接 Video ↗' : 'Send to Video ↗'}
              </button>
            </div>
          </div>

          <div className="pc-gate-bar-right">
            {reviseItems.length > 0 && (
              <button
                type="button"
                className="pc-btn pc-btn-warn"
                data-testid="send-revise-notes-btn"
                onClick={() => void handleSendReviseNotes()}
              >
                {zh ? `汇总 ${reviseItems.length} 条修改意见给 Agent ↗` : `Send Revise Notes to Agent (${reviseItems.length})`}
              </button>
            )}
          </div>
        </div>
      )}

      {lastImpact && (
        <div className="pc-impact-bar" data-testid="canvas-impact-bar">
          <span>
            {zh
              ? `联动影响：${lastImpact.impact.affectedLineIds.length} 台词 · ${lastImpact.impact.affectedShotIds.length} 镜 · ${lastImpact.impact.affectedSceneIds.length} 场景`
              : `Impact: ${lastImpact.impact.affectedLineIds.length} line(s) · ${lastImpact.impact.affectedShotIds.length} shot(s) · ${lastImpact.impact.affectedSceneIds.length} scene(s)`}
            {lastImpact.impact.humanLockedSkipped.length > 0 &&
              (zh
                ? ` · 🔒 已保护 ${lastImpact.impact.humanLockedSkipped.length} 锁定项`
                : ` · 🔒 ${lastImpact.impact.humanLockedSkipped.length} locked protected`)}
          </span>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
            <button
              type="button"
              className="pc-btn pc-btn-subtle"
              onClick={() => {
                const imp = lastImpact.impact;
                const text = zh
                  ? `画布节点 ${lastImpact.nodeId} 已变更，请按影响范围增量更新（不要重做整片，切勿覆盖已锁定项）：shots=${imp.affectedShotIds.join(',') || 'none'} lines=${imp.affectedLineIds.join(',') || 'none'} scenes=${imp.affectedSceneIds.join(',') || 'none'}`
                  : `Canvas node ${lastImpact.nodeId} changed. Please apply incremental updates only (preserve locked items): shots=${imp.affectedShotIds.join(',') || 'none'} lines=${imp.affectedLineIds.join(',') || 'none'} scenes=${imp.affectedSceneIds.join(',') || 'none'}`;
                void fillHostComposer(text);
              }}
            >
              {zh ? '发给 Agent 增量更新 ↗' : 'Send Impact to Agent ↗'}
            </button>
            <button type="button" className="pc-btn" onClick={() => setLastImpact(null)}>
              ✕
            </button>
          </div>
        </div>
      )}

      <div className="pc-main">
        {showAssetDrawer && (
          <AssetDrawer
            assets={workspaceAssets}
            snapshots={assetSnapshots}
            loading={assetsLoading}
            locale={locale}
            workspaceAssetBase={workspaceAssetBase}
            onRefresh={() => void refreshWorkspaceAssets(true)}
            onInsertAssetRef={(asset, pinMode) => handleInsertAssetRef(asset, pinMode)}
            onCreateSnapshot={(note) => void handleCreateSnapshot(note)}
            onRollbackSnapshot={(snapshotId) => void handleRollbackSnapshot(snapshotId)}
            onClose={() => setShowAssetDrawer(false)}
          />
        )}
        <div
          className={`pc-canvas-wrap ${dragOver ? 'is-dragover' : ''}`}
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
                /* ignore malformed drag payload */
              }
              return;
            }
            if (e.dataTransfer.files?.length) {
              void importFilesAt(e.dataTransfer.files, e.clientX, e.clientY);
            }
          }}
        >
          {draft && draft.document.nodes.length === 0 && (
            <div className="pc-empty-hint" data-testid="canvas-empty-hint">
              <div>{zh ? '空白无限画布：拖入图片/视频/Markdown，或选择模板快速开始' : 'Blank infinite canvas: drop media/Markdown or pick a starter template'}</div>
              <div className="pc-empty-actions">
                <button type="button" className="pc-btn pc-btn-subtle" onClick={addTextCard}>
                  {zh ? '＋ 新建卡片' : '+ New Card'}
                </button>
                <button type="button" className="pc-btn pc-btn-subtle" data-testid="empty-load-research" onClick={() => void handleNewCanvas('research')}>
                  {zh ? '研究与架构模板' : 'Research Template'}
                </button>
                <button type="button" className="pc-btn pc-btn-subtle" data-testid="empty-load-storyboard" onClick={() => void handleNewCanvas('storyboard')}>
                  {zh ? '四闸门故事板模板' : 'Storyboard Template'}
                </button>
              </div>
            </div>
          )}

          <ReactFlow<CanvasFlowNode, Edge>
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={CANVAS_NODE_TYPES}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onSelectionChange={onSelectionChange}
            connectionMode={ConnectionMode.Loose}
            selectionMode={SelectionMode.Partial}
            panOnScroll
            selectionOnDrag
            fitView
            fitViewOptions={{ padding: 0.16 }}
            minZoom={0.2}
            maxZoom={2.2}
            deleteKeyCode={['Backspace', 'Delete']}
            proOptions={{ hideAttribution: true }}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="var(--pc-border)" />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable nodeColor={(n) => (n.type === 'group' ? 'transparent' : 'var(--pc-muted)')} />
          </ReactFlow>

          {(selectedNodeIds.length > 0 || selectedEdgeIds.length > 0) && (
            <div className="pc-selection-bar" data-testid="selection-bar">
              <span style={{ fontSize: 12, fontWeight: 500, whiteSpace: 'nowrap' }}>
                {selectedNodeIds.length > 0
                  ? zh ? `已选 ${selectedNodeIds.length} 张` : `${selectedNodeIds.length} selected`
                  : zh ? `已选 ${selectedEdgeIds.length} 条连线` : `${selectedEdgeIds.length} edge(s)`}
              </span>
              {selectedNodeIds.length > 0 && (
                <>
                  <span className="pc-sep" />
                  <button type="button" className="pc-btn" onClick={() => void handleToggleLock()}>
                    {allLocked ? (zh ? '🔓 解锁' : 'Unlock') : (zh ? '🔒 锁定防覆盖' : 'Lock')}
                  </button>
                  {selectedNodes.length === 1 && selectedNodes[0]?.type === 'file' && selectedNodes[0].file && (
                    <button
                      type="button"
                      className="pc-btn"
                      data-testid="open-node-editor-btn"
                      onClick={() => callbacks.onOpenResource?.(selectedNodes[0] as Extract<CanvasNode, { type: 'file' }>)}
                    >
                      {zh ? '进入编辑 ↗' : 'Edit ↗'}
                    </button>
                  )}
                  {selectedNodes.length === 1 && peers.length > 1 && selectedNodes[0]?.['x-pi']?.runMode === 'job' && (
                    <select
                      className="pc-select"
                      data-testid="target-node-select"
                      value={selectedNodes[0]['x-pi']?.targetNode ?? 'local'}
                      onChange={(e) => {
                        const nextTarget = e.target.value;
                        const id = selectedNodes[0]!.id;
                        mutateDocument((doc) => ({
                          ...doc,
                          nodes: doc.nodes.map((n) => (n.id === id ? { ...n, 'x-pi': { ...(n['x-pi'] ?? {}), targetNode: nextTarget } } : n)),
                        }));
                      }}
                    >
                      {peers.map((p) => (
                        <option key={p.nodeId} value={p.nodeId}>
                          {p.name}{p.linkType && p.linkType !== 'local' ? ` (${p.linkType}${p.rttMs != null ? ` ${p.rttMs}ms` : ''})` : ''}
                        </option>
                      ))}
                    </select>
                  )}
                  <button type="button" className="pc-btn pc-btn-primary" onClick={() => void handleAgentRerunSelected()}>
                    {selectedNodes.length === 1 && selectedNodes[0]?.['x-pi']?.runMode === 'job'
                      ? (activeJobProgress[selectedNodes[0].id]?.state === 'running'
                        ? (zh ? '⏳ 后台运行中…' : '⏳ Running…')
                        : (zh ? '⚡ 运行后台 Job' : '⚡ Run Job'))
                      : (zh ? '▶ 让 Agent 生成 / 重跑' : '▶ Agent Generate')}
                  </button>
                  <button type="button" className="pc-btn" onClick={() => void handleAskInComposer()}>
                    {zh ? '带入对话 ↗' : 'Ask in Chat ↗'}
                  </button>
                  {(selectedMediaCount > 0 || animaticFrames.some((f) => selectedNodeIds.includes(f.nodeId))) && (
                    <button type="button" className="pc-btn" onClick={() => void handleHandoffToVideo(true)}>
                      {zh ? '交接 Video ↗' : 'Send to Video ↗'}
                    </button>
                  )}
                </>
              )}
              <span className="pc-sep" />
              <button type="button" className="pc-btn pc-btn-danger" onClick={handleDeleteSelected}>
                {zh ? '删除' : 'Delete'}
              </button>
            </div>
          )}
        </div>

        {showJson && draft && (
          <aside className="pc-drawer">
            <div className="pc-drawer-head">
              <span>JSON Canvas 1.0</span>
              <div style={{ display: 'flex', gap: 4 }}>
                <button
                  type="button"
                  className="pc-btn"
                  onClick={() => {
                    void downloadBlob(
                      new Blob([toJsonCanvasString(draft.document)], { type: 'application/json' }),
                      `${draft.title || 'canvas'}.canvas`,
                    );
                  }}
                >
                  {zh ? '导出' : 'Export'}
                </button>
                <button type="button" className="pc-btn" onClick={() => setShowJson(false)}>
                  ✕
                </button>
              </div>
            </div>
            <pre className="pc-drawer-pre">{toJsonCanvasString(draft.document)}</pre>
          </aside>
        )}
      </div>

      {/* Gate 3 Animatic Overlay Player */}
      {showAnimatic && draft && (
        <AnimaticPlayer
          frames={animaticFrames}
          workspaceAssetBase={workspaceAssetBase}
          locale={locale}
          onClose={() => setShowAnimatic(false)}
          onSetStatus={handleSetNodeGateStatus}
        />
      )}

      {/* Open Workspace .canvas Modal */}
      {showOpenModal && (
        <div className="pc-modal-backdrop" data-testid="open-canvas-modal" onClick={() => setShowOpenModal(false)}>
          <div className="pc-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pc-modal-title">{zh ? '打开工作区 .canvas 文件' : 'Open Workspace .canvas'}</div>
            {wsCanvasSupported && (
              <div className="pc-modal-list-wrap">
                <input
                  type="text"
                  className="pc-input"
                  data-testid="open-canvas-filter"
                  placeholder={zh ? '搜索工作区 .canvas…' : 'Filter workspace .canvas files…'}
                  value={wsCanvasFilter}
                  onChange={(e) => setWsCanvasFilter(e.target.value)}
                />
                <div className="pc-modal-file-list" data-testid="open-canvas-file-list">
                  {filteredWsCanvasFiles.length === 0 ? (
                    <div className="pc-md-empty">
                      {zh ? '工作区暂无匹配的 .canvas 文件' : 'No matching .canvas files found'}
                    </div>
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
              <label className="pc-modal-label">{zh ? '相对路径' : 'Workspace relative path'}</label>
              <input
                type="text"
                className="pc-input"
                data-testid="open-canvas-path-input"
                placeholder="canvases/storyboard.canvas"
                value={openPathInput}
                onChange={(e) => setOpenPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleOpenCanvasFile(openPathInput);
                  if (e.key === 'Escape') setShowOpenModal(false);
                }}
              />
            </div>
            <div className="pc-modal-actions">
              <button type="button" className="pc-btn" onClick={() => setShowOpenModal(false)}>
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                className="pc-btn pc-btn-primary"
                data-testid="confirm-open-canvas-btn"
                disabled={!openPathInput.trim()}
                onClick={() => void handleOpenCanvasFile(openPathInput)}
              >
                {zh ? '打开' : 'Open'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Rename Canvas Modal */}
      {showRenameModal && draft && (
        <div className="pc-modal-backdrop" data-testid="rename-canvas-modal" onClick={() => setShowRenameModal(false)}>
          <div className="pc-modal" onClick={(e) => e.stopPropagation()}>
            <div className="pc-modal-title">{zh ? '重命名画布' : 'Rename Canvas'}</div>
            <input
              type="text"
              className="pc-input"
              autoFocus
              data-testid="rename-canvas-input"
              value={renameInput}
              onChange={(e) => setRenameInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRenameCanvas();
                if (e.key === 'Escape') setShowRenameModal(false);
              }}
            />
            <div className="pc-modal-actions">
              <button type="button" className="pc-btn" onClick={() => setShowRenameModal(false)}>
                {zh ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                className="pc-btn pc-btn-primary"
                data-testid="confirm-rename-canvas-btn"
                disabled={!renameInput.trim()}
                onClick={() => void handleRenameCanvas()}
              >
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
