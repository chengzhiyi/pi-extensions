/**
 * Mainstream Infinite Canvas node renderers (Flora / TapNow / Lovart inspired):
 * - Floating title sits cleanly OUTSIDE above each card (zero internal header/footer chrome)
 * - 100% frameless rounded Images & Videos
 * - Live in-canvas previews for Excalidraw (.excalidraw SVG), Sheets (.pisheet/.csv table),
 *   3D Stage (.pi3d poster or live isometric scene projection), Docs (.md/.pidoc paper), Audio waveform
 * - Hover `+` quick-branch orbs + floating `<NodeToolbar>` directly above selected node
 */
import React, { useEffect, useState } from 'react';
import { Handle, NodeResizer, NodeToolbar, Position, type Node, type NodeProps } from '@xyflow/react';
import type { PeerAdapterPeer, WorkflowJobView } from '@chengzhiyi/pi-web-protocol';
import {
  classifyFileMediaKind,
  nodeDisplayName,
  type CanvasFileNode,
  type CanvasGroupNode,
  type CanvasLinkNode,
  type CanvasNode,
  type CanvasTextNode,
  type MediaKind,
} from '../../contract/types.ts';
import { invokeAction, isHosted } from '../host.ts';
import { MiniMarkdown } from '../markdown.tsx';
import {
  AudioWavePlayer,
  DocLivePreview,
  ExcalidrawLivePreview,
  Scene3dLivePreview,
  SheetLivePreview,
  VideoLivePlayer,
} from './LivePreviews.tsx';

export interface CanvasNodeCallbacks {
  onUpdateNode: (nodeId: string, updater: (node: CanvasNode) => CanvasNode) => void;
  onResolveProposal: (nodeId: string, decision: 'accept' | 'reject' | 'fork') => void;
  onEditingChange: (editing: boolean) => void;
  onToggleSafeZone: (nodeId: string) => void;
  onOpenPanel?: (kind: 'workspace' | 'editor', contentId: string, title: string) => void;
  onOpenResource?: (node: CanvasFileNode) => void;
  onTogglePinMode?: (nodeId: string) => void;
  onQuickBranch?: (nodeId: string, side: 'left' | 'right', rect: DOMRect) => void;
  onRunNode?: (nodeId: string) => void;
  onAskNode?: (nodeId: string) => void;
  onToggleLockNode?: (nodeId: string) => void;
  onDeleteNode?: (nodeId: string) => void;
  onChangeTargetNode?: (nodeId: string, targetNode: string) => void;
}

export interface CanvasFlowNodeData extends Record<string, unknown> {
  canvasNode: CanvasNode;
  callbacks: CanvasNodeCallbacks;
  locale: 'zh' | 'en';
  workspaceAssetBase?: string;
  safeZoneActive?: boolean;
  singleSelected?: boolean;
  peers?: PeerAdapterPeer[];
  activeJob?: WorkflowJobView;
}

export type CanvasFlowNode = Node<CanvasFlowNodeData, CanvasNode['type']>;

const COLOR_VARS: Record<string, string> = {
  '1': 'var(--pc-c1)',
  '2': 'var(--pc-c2)',
  '3': 'var(--pc-c3)',
  '4': 'var(--pc-c4)',
  '5': 'var(--pc-c5)',
  '6': 'var(--pc-c6)',
};

function accentOf(color?: string): string {
  if (!color) return 'var(--pc-accent)';
  return COLOR_VARS[color] ?? color;
}

export type VisualNodeType = 'image' | 'video' | 'audio' | 'doc' | 'excalidraw' | 'scene3d' | 'sheet' | 'design' | 'file';

export function inferVisualNodeType(filePath: string, pluginHint?: string): VisualNodeType {
  const lower = filePath.toLowerCase();
  const kind = classifyFileMediaKind(lower);
  if (kind === 'image') return 'image';
  if (kind === 'video') return 'video';
  if (kind === 'audio') return 'audio';
  if (lower.endsWith('.excalidraw') || pluginHint?.includes('excalidraw')) return 'excalidraw';
  if (lower.endsWith('.pi3d') || lower.endsWith('.glb') || lower.endsWith('.gltf') || pluginHint?.includes('3d')) return 'scene3d';
  if (lower.endsWith('.pisheet') || lower.endsWith('.csv') || lower.endsWith('.xlsx') || pluginHint?.includes('sheets')) return 'sheet';
  if (lower.endsWith('.fig') || pluginHint?.includes('pencil')) return 'design';
  if (kind === 'markdown' || lower.endsWith('.pidoc') || pluginHint?.includes('docs')) return 'doc';
  return 'file';
}

const READABLE_TEXT_EXTS = new Set(['.md', '.markdown', '.pidoc', '.excalidraw', '.pisheet', '.csv', '.pi3d', '.json', '.svg']);

function fileExt(filePath: string): string {
  const idx = filePath.lastIndexOf('.');
  return idx >= 0 ? filePath.slice(idx).toLowerCase() : '';
}

// ---------- Ref-counted Blob URL cache & same-origin streaming URL helper ----------
export interface LoadedAsset {
  url?: string;
  text?: string;
  mime: string;
  isBlobUrl?: boolean;
  isStreaming?: boolean;
  missing?: boolean;
  error?: string;
}

interface CachedAssetEntry {
  asset: LoadedAsset;
  refs: number;
  lastUsedAt: number;
}

const MAX_CACHED_ASSETS = 64;
const assetCache = new Map<string, CachedAssetEntry>();
const failedStreamingPaths = new Set<string>();

function revokeEntry(key: string, entry: CachedAssetEntry) {
  if (entry.asset.isBlobUrl && entry.asset.url) {
    try {
      URL.revokeObjectURL(entry.asset.url);
    } catch {
      // Ignore already-revoked URLs
    }
  }
  assetCache.delete(key);
}

function evictUnreferencedIfNeeded() {
  if (assetCache.size <= MAX_CACHED_ASSETS) return;
  const candidates = [...assetCache.entries()]
    .filter(([, e]) => e.refs <= 0)
    .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
  for (const [key, entry] of candidates) {
    revokeEntry(key, entry);
    if (assetCache.size <= MAX_CACHED_ASSETS) break;
  }
}

export function acquireCachedAsset(key: string): LoadedAsset | null {
  const entry = assetCache.get(key);
  if (!entry) return null;
  entry.refs += 1;
  entry.lastUsedAt = Date.now();
  return entry.asset;
}

export function storeAndAcquireAsset(key: string, asset: LoadedAsset): LoadedAsset {
  const existing = assetCache.get(key);
  if (existing) {
    if (existing.asset.isBlobUrl && existing.asset.url && existing.asset.url !== asset.url) {
      try {
        URL.revokeObjectURL(existing.asset.url);
      } catch {
        // Ignore
      }
    }
    existing.asset = asset;
    existing.refs += 1;
    existing.lastUsedAt = Date.now();
    return asset;
  }
  assetCache.set(key, { asset, refs: 1, lastUsedAt: Date.now() });
  evictUnreferencedIfNeeded();
  return asset;
}

export function releaseCachedAsset(key: string) {
  const entry = assetCache.get(key);
  if (!entry) return;
  entry.refs = Math.max(0, entry.refs - 1);
  if (entry.refs === 0 && entry.asset.isBlobUrl) {
    revokeEntry(key, entry);
  }
}

export function revokeAllCachedAssets() {
  for (const [key, entry] of [...assetCache.entries()]) {
    revokeEntry(key, entry);
  }
  failedStreamingPaths.clear();
}

export function getCachedAssetCount(): number {
  return assetCache.size;
}

export function buildWorkspaceAssetUrl(base: string | undefined, filePath: string): string | null {
  if (!base || !filePath) return null;
  const cleaned = filePath.trim().replaceAll('\\', '/').replace(/^\.?\/+/, '');
  if (!cleaned || cleaned.includes('..') || /[\x00-\x1f:]/.test(cleaned)) return null;
  try {
    const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1';
    const parsed = new URL(base, origin);
    if (typeof window !== 'undefined' && parsed.origin !== window.location.origin) {
      return null;
    }
    if (base.includes('?')) {
      if (/[?&](path|file)=$/.test(base)) {
        return `${parsed.toString()}${encodeURIComponent(cleaned)}`;
      }
      parsed.searchParams.set('path', cleaned);
      return parsed.toString();
    }
    const encodedSegments = cleaned.split('/').map(encodeURIComponent).join('/');
    parsed.pathname = parsed.pathname.endsWith('/')
      ? `${parsed.pathname}${encodedSegments}`
      : `${parsed.pathname}/${encodedSegments}`;
    return parsed.toString();
  } catch {
    return null;
  }
}

function base64ToBlobUrl(base64: string, mime: string): string {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) bytes[i] = binary.charCodeAt(i);
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

function guessMediaMime(filePath: string, kind: MediaKind): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  return kind === 'markdown' ? 'text/markdown' : 'application/octet-stream';
}

export function useWorkspaceMediaAsset(
  filePath: string | undefined,
  mediaKind: MediaKind,
  workspaceAssetBase?: string,
): { asset: LoadedAsset | null; loading: boolean; onStreamError: () => void } {
  const [fallbackNonce, setFallbackNonce] = useState(0);
  const [asset, setAsset] = useState<LoadedAsset | null>(null);
  const [loading, setLoading] = useState(false);

  const ext = filePath ? fileExt(filePath) : '';
  const isReadableText = READABLE_TEXT_EXTS.has(ext);

  const canStream =
    !!filePath &&
    (mediaKind === 'image' || mediaKind === 'video' || mediaKind === 'audio') &&
    !failedStreamingPaths.has(filePath) &&
    !!buildWorkspaceAssetUrl(workspaceAssetBase, filePath);

  useEffect(() => {
    if (!filePath || (mediaKind === 'file' && !isReadableText)) {
      setAsset(null);
      setLoading(false);
      return;
    }

    if (canStream) {
      const streamUrl = buildWorkspaceAssetUrl(workspaceAssetBase, filePath);
      if (streamUrl) {
        setAsset({
          url: streamUrl,
          mime: guessMediaMime(filePath, mediaKind),
          isBlobUrl: false,
          isStreaming: true,
        });
        setLoading(false);
        return;
      }
    }

    if (!isHosted) {
      setAsset(null);
      setLoading(false);
      return;
    }

    const cached = acquireCachedAsset(filePath);
    if (cached) {
      setAsset(cached);
      setLoading(false);
      return () => {
        releaseCachedAsset(filePath);
      };
    }

    let alive = true;
    let acquired = false;
    setLoading(true);
    void invokeAction<{ mime: string; binary: boolean; text?: string; base64?: string }>('read_asset', { path: filePath })
      .then((res) => {
        if (!alive) return;
        let loaded: LoadedAsset;
        if (res.binary && res.base64) {
          loaded = { url: base64ToBlobUrl(res.base64, res.mime), mime: res.mime, isBlobUrl: true };
        } else if (res.mime === 'image/svg+xml' && res.text) {
          loaded = {
            url: URL.createObjectURL(new Blob([res.text], { type: 'image/svg+xml' })),
            mime: res.mime,
            isBlobUrl: true,
          };
        } else {
          loaded = { text: res.text ?? '', mime: res.mime, isBlobUrl: false };
        }
        storeAndAcquireAsset(filePath, loaded);
        acquired = true;
        setAsset(loaded);
      })
      .catch(() => {
        // Never leak raw backend/filesystem error strings into canvas cards
        if (!alive) return;
        setAsset({ mime: 'text/plain', missing: true });
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
      if (acquired) {
        releaseCachedAsset(filePath);
      }
    };
  }, [filePath, mediaKind, isReadableText, workspaceAssetBase, canStream, fallbackNonce]);

  const onStreamError = () => {
    if (!filePath || !asset?.isStreaming) return;
    failedStreamingPaths.add(filePath);
    setFallbackNonce((n) => n + 1);
  };

  return { asset, loading, onStreamError };
}

function FourSideHandles() {
  return (
    <>
      <Handle id="top" type="source" position={Position.Top} />
      <Handle id="right" type="source" position={Position.Right} />
      <Handle id="bottom" type="source" position={Position.Bottom} />
      <Handle id="left" type="source" position={Position.Left} />
    </>
  );
}

/** Hover `+` quick-branch orbs on left & right edges (TapNow / Flora pattern). */
function QuickBranchOrbs({ nodeId, callbacks, locale }: { nodeId: string; callbacks: CanvasNodeCallbacks; locale: 'zh' | 'en' }) {
  if (!callbacks.onQuickBranch) return null;
  const zh = locale === 'zh';
  const trigger = (side: 'left' | 'right') => (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    callbacks.onQuickBranch?.(nodeId, side, e.currentTarget.getBoundingClientRect());
  };
  return (
    <>
      <button
        type="button"
        className="pc-branch-orb pc-branch-orb-left nodrag nopan"
        title={zh ? '连接上游节点' : 'Add upstream'}
        aria-label={zh ? '连接上游节点' : 'Add upstream'}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={trigger('left')}
      >
        +
      </button>
      <button
        type="button"
        className="pc-branch-orb pc-branch-orb-right nodrag nopan"
        data-testid={`branch-right-${nodeId}`}
        title={zh ? '延展下一步' : 'Add next step'}
        aria-label={zh ? '延展下一步' : 'Add next step'}
        onMouseDown={(e) => e.stopPropagation()}
        onClick={trigger('right')}
      >
        +
      </button>
    </>
  );
}

/** Minimal floating label sitting OUTSIDE above the card (Flora / TapNow / Figma pattern). */
function ExternalLabel({ node, typeTag, locale }: { node: CanvasNode; typeTag?: string; locale: 'zh' | 'en' }) {
  const meta = node['x-pi'];
  const zh = locale === 'zh';
  return (
    <div className="pc-ext-label">
      {typeTag && <span className="pc-ext-kind">{typeTag}</span>}
      <span className="pc-ext-name">{nodeDisplayName(node)}</span>
      {meta?.runState === 'running' && <span className="pc-ext-dot is-running" title={zh ? '运行中' : 'Running'} />}
      {meta?.runState === 'stale' && <span className="pc-ext-stale">{zh ? '待更新' : 'Stale'}</span>}
      {meta?.pinMode === 'pinned' && <span className="pc-ext-flag" title={zh ? '已固定版本' : 'Pinned'}>📌</span>}
      {meta?.locked && <span className="pc-ext-flag" title={zh ? '已锁定' : 'Locked'}>🔒</span>}
    </div>
  );
}

/** Minimal floating contextual toolbar ABOVE the selected card (never colliding with host bottom bar). */
function FloatingNodeActions({ data, node, visible }: { data: CanvasFlowNodeData; node: CanvasNode; visible: boolean }) {
  const { callbacks, locale, peers, activeJob } = data;
  const zh = locale === 'zh';
  const meta = node['x-pi'];
  const isLocked = Boolean(meta?.locked);
  const isJob = meta?.runMode === 'job' && Boolean(meta?.jobSpec);
  const isRunning = meta?.runState === 'running' || activeJob?.state === 'running';
  const canOpenFile = node.type === 'file' && Boolean(node.file) && Boolean(callbacks.onOpenResource);

  return (
    <NodeToolbar isVisible={visible} position={Position.Top} offset={28} className="pc-node-toolbar nodrag nopan">
      {canOpenFile && (
        <button
          type="button"
          className="pc-nt-btn"
          data-testid="open-node-editor-btn"
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onOpenResource?.(node as CanvasFileNode);
          }}
        >
          <span>{zh ? '打开编辑 ↗' : 'Open ↗'}</span>
        </button>
      )}

      {isJob && peers && peers.length > 1 && callbacks.onChangeTargetNode && (
        <select
          className="pc-nt-select"
          data-testid="target-node-select"
          value={meta?.targetNode ?? 'local'}
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => callbacks.onChangeTargetNode?.(node.id, e.target.value)}
        >
          {peers.map((p) => (
            <option key={p.nodeId} value={p.nodeId}>
              {p.name}
            </option>
          ))}
        </select>
      )}

      {callbacks.onRunNode && (
        <button
          type="button"
          className="pc-nt-btn pc-nt-primary"
          disabled={isRunning}
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onRunNode?.(node.id);
          }}
        >
          <span>
            {isRunning
              ? (zh ? '运行中…' : 'Running…')
              : isJob
                ? (zh ? '⚡ 运行' : '⚡ Run')
                : (zh ? '▶ 生成' : '▶ Run')}
          </span>
        </button>
      )}

      {callbacks.onAskNode && (
        <button
          type="button"
          className="pc-nt-btn"
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onAskNode?.(node.id);
          }}
        >
          <span>{zh ? '对话' : 'Ask'}</span>
        </button>
      )}

      <span className="pc-nt-sep" />

      {callbacks.onToggleLockNode && (
        <button
          type="button"
          className={`pc-nt-icon ${isLocked ? 'is-active' : ''}`}
          title={isLocked ? (zh ? '解锁' : 'Unlock') : (zh ? '锁定' : 'Lock')}
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onToggleLockNode?.(node.id);
          }}
        >
          {isLocked ? '🔒' : '🔓'}
        </button>
      )}

      {meta?.role === 'asset-ref' && callbacks.onTogglePinMode && (
        <button
          type="button"
          className={`pc-nt-icon ${meta.pinMode === 'pinned' ? 'is-active' : ''}`}
          data-testid={`pin-mode-btn-${node.id}`}
          title={meta.pinMode === 'pinned' ? (zh ? '已固定版本' : 'Pinned') : (zh ? '跟随最新' : 'Latest')}
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onTogglePinMode?.(node.id);
          }}
        >
          {meta.pinMode === 'pinned' ? '📌' : '↻'}
        </button>
      )}

      {callbacks.onDeleteNode && (
        <button
          type="button"
          className="pc-nt-icon pc-nt-danger"
          title={zh ? '删除' : 'Delete'}
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onDeleteNode?.(node.id);
          }}
        >
          ✕
        </button>
      )}
    </NodeToolbar>
  );
}

/** 9:16 safe-zone overlay (kept exported for existing unit tests). */
export function SafeZoneOverlay({ nodeId }: { nodeId: string }) {
  return (
    <div className="pc-safe-zone" data-testid={`safe-zone-overlay-${nodeId}`} aria-hidden="true">
      <div className="pc-safe-zone-wing pc-safe-zone-left" />
      <div className="pc-safe-zone-core">
        <span className="pc-safe-zone-tag">9:16</span>
      </div>
      <div className="pc-safe-zone-wing pc-safe-zone-right" />
    </div>
  );
}

function ProposalFooter({ node, callbacks, locale }: { node: CanvasNode; callbacks: CanvasNodeCallbacks; locale: 'zh' | 'en' }) {
  const proposal = node['x-pi']?.proposal;
  if (!proposal) return null;
  const zh = locale === 'zh';
  const isCreate = proposal.kind === 'create';
  return (
    <div className={`pc-proposal-bar nodrag ${isCreate ? 'is-create' : ''}`}>
      <span>{isCreate ? (zh ? 'AI 建议新增' : 'AI proposed') : (zh ? `AI 更新提议：${proposal.summary}` : `AI update: ${proposal.summary}`)}</span>
      <div className="pc-proposal-actions">
        <button className="pc-mini-btn" onClick={() => callbacks.onResolveProposal(node.id, 'reject')}>
          {zh ? '忽略' : 'Reject'}
        </button>
        <button className="pc-mini-btn pc-mini-btn-ok" onClick={() => callbacks.onResolveProposal(node.id, 'accept')}>
          {zh ? '采纳' : 'Accept'}
        </button>
      </div>
    </div>
  );
}

/** Quiet, graceful empty-slot state when a file node isn't created yet (never raw FS error strings!). */
function EmptySlotCover({ visualType, locale }: { visualType: VisualNodeType; locale: 'zh' | 'en' }) {
  const zh = locale === 'zh';
  const labels: Record<VisualNodeType, [string, string]> = {
    image: ['图片节点', 'Image'],
    video: ['视频节点', 'Video'],
    audio: ['音频节点', 'Audio'],
    doc: ['文档 · 双击创建', 'Doc · Double-click'],
    excalidraw: ['Excalidraw · 双击绘制', 'Excalidraw · Double-click'],
    scene3d: ['3D 舞台 · 双击进入', '3D Stage · Double-click'],
    sheet: ['表格 · 双击编辑', 'Sheet · Double-click'],
    design: ['设计稿 · 双击编辑', 'Design · Double-click'],
    file: ['文件 · 双击打开', 'File · Double-click'],
  };
  return (
    <div className={`pc-slot-empty is-${visualType}`}>
      <span className="pc-slot-label">{zh ? labels[visualType][0] : labels[visualType][1]}</span>
    </div>
  );
}

function cardClassName(node: CanvasNode, selected?: boolean, extra?: string): string {
  const meta = node['x-pi'];
  const classes = ['pc-node-card'];
  if (extra) classes.push(extra);
  if (selected) classes.push('is-selected');
  if (meta?.proposal?.kind === 'create') classes.push('is-proposal');
  else if (meta?.proposal) classes.push('is-conflict');
  return classes.join(' ');
}

export const TextCardNode: React.FC<NodeProps<CanvasFlowNode>> = ({ data, selected }) => {
  const node = data.canvasNode as CanvasTextNode;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(node.text);

  useEffect(() => {
    if (!editing) setDraft(node.text);
  }, [node.text, editing]);

  const finishEdit = () => {
    setEditing(false);
    data.callbacks.onEditingChange(false);
    if (draft !== node.text) {
      data.callbacks.onUpdateNode(node.id, (prev) => (prev.type === 'text' ? { ...prev, text: draft } : prev));
    }
  };

  return (
    <div className={cardClassName(node, selected, 'is-text-node')} data-node-id={node.id}>
      <ExternalLabel node={node} typeTag={data.locale === 'zh' ? '文本' : 'Text'} locale={data.locale} />
      <FloatingNodeActions data={data} node={node} visible={Boolean(selected && data.singleSelected && !editing)} />
      <NodeResizer isVisible={selected} minWidth={180} minHeight={96} color="var(--pc-accent)" />
      <FourSideHandles />
      <QuickBranchOrbs nodeId={node.id} callbacks={data.callbacks} locale={data.locale} />
      <div className="pc-node-surface">
        {editing ? (
          <textarea
            className="pc-card-editor nodrag nowheel"
            value={draft}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onBlur={finishEdit}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') finishEdit();
              if (e.key === 'Escape') {
                setDraft(node.text);
                setEditing(false);
                data.callbacks.onEditingChange(false);
              }
            }}
          />
        ) : (
          <div
            className="pc-card-body nowheel"
            onDoubleClick={(e) => {
              e.stopPropagation();
              setEditing(true);
              data.callbacks.onEditingChange(true);
            }}
          >
            <MiniMarkdown text={node.text} />
          </div>
        )}
        <ProposalFooter node={node} callbacks={data.callbacks} locale={data.locale} />
      </div>
    </div>
  );
};

export const FileCardNode: React.FC<NodeProps<CanvasFlowNode>> = ({ data, selected }) => {
  const node = data.canvasNode as CanvasFileNode;
  const filePath = node.file || '';
  const mediaKind = classifyFileMediaKind(filePath);
  const visualType = inferVisualNodeType(filePath, node['x-pi']?.pluginHint);
  const { asset, loading, onStreamError } = useWorkspaceMediaAsset(
    filePath,
    mediaKind,
    data.workspaceAssetBase,
  );

  const posterUrl = node['x-pi']?.poster ? buildWorkspaceAssetUrl(data.workspaceAssetBase, node['x-pi'].poster) : null;
  const zh = data.locale === 'zh';

  const typeTags: Record<VisualNodeType, string> = {
    image: zh ? '图片' : 'Image',
    video: zh ? '视频' : 'Video',
    audio: zh ? '音频' : 'Audio',
    doc: 'Docs',
    excalidraw: 'Excalidraw',
    scene3d: '3D',
    sheet: 'Sheets',
    design: 'Design',
    file: zh ? '文件' : 'File',
  };

  const isFrameless = visualType === 'image' || visualType === 'video' || visualType === 'audio';

  const renderContent = () => {
    if (visualType === 'image' && (asset?.url || posterUrl)) {
      return (
        <img
          src={asset?.url || posterUrl!}
          alt={nodeDisplayName(node)}
          className="pc-media-bleed-el"
          draggable={false}
          onError={onStreamError}
        />
      );
    }

    if (visualType === 'video' && asset?.url && !asset.missing) {
      return <VideoLivePlayer url={asset.url} posterUrl={posterUrl} onError={onStreamError} />;
    }

    if (visualType === 'audio' && asset?.url && !asset.missing) {
      return <AudioWavePlayer url={asset.url} onError={onStreamError} />;
    }

    // Poster image takes priority for 3D / Design / Video if available
    if (posterUrl && (visualType === 'scene3d' || visualType === 'design' || visualType === 'video')) {
      return <img src={posterUrl} alt={nodeDisplayName(node)} className="pc-media-bleed-el" draggable={false} />;
    }

    if (asset?.text !== undefined && !asset.missing) {
      if (visualType === 'excalidraw') return <ExcalidrawLivePreview text={asset.text} locale={data.locale} />;
      if (visualType === 'sheet') return <SheetLivePreview text={asset.text} isCsv={filePath.toLowerCase().endsWith('.csv')} locale={data.locale} />;
      if (visualType === 'scene3d') return <Scene3dLivePreview text={asset.text} locale={data.locale} />;
      if (visualType === 'doc') return <DocLivePreview text={asset.text} isPidoc={filePath.toLowerCase().endsWith('.pidoc')} />;
    }

    if (loading) {
      return <div className="pc-live-empty">{zh ? '加载中…' : 'Loading…'}</div>;
    }

    return <EmptySlotCover visualType={visualType} locale={data.locale} />;
  };

  return (
    <div
      className={cardClassName(node, selected, isFrameless ? `is-frameless is-kind-${visualType}` : `is-plugin-card is-kind-${visualType}`)}
      data-node-id={node.id}
      onDoubleClick={(e) => {
        if (!filePath || !data.callbacks.onOpenResource) return;
        e.stopPropagation();
        data.callbacks.onOpenResource(node);
      }}
    >
      <ExternalLabel node={node} typeTag={typeTags[visualType]} locale={data.locale} />
      <FloatingNodeActions data={data} node={node} visible={Boolean(selected && data.singleSelected)} />
      <NodeResizer isVisible={selected} minWidth={visualType === 'audio' ? 220 : 160} minHeight={visualType === 'audio' ? 56 : 110} color="var(--pc-accent)" />
      <FourSideHandles />
      <QuickBranchOrbs nodeId={node.id} callbacks={data.callbacks} locale={data.locale} />
      <div className="pc-node-surface nowheel">
        {renderContent()}
        {data.safeZoneActive && (visualType === 'image' || visualType === 'video') && <SafeZoneOverlay nodeId={node.id} />}
        <ProposalFooter node={node} callbacks={data.callbacks} locale={data.locale} />
      </div>
    </div>
  );
};

export const LinkCardNode: React.FC<NodeProps<CanvasFlowNode>> = ({ data, selected }) => {
  const node = data.canvasNode as CanvasLinkNode;
  return (
    <div className={cardClassName(node, selected, 'is-text-node')} data-node-id={node.id}>
      <ExternalLabel node={node} typeTag="Link" locale={data.locale} />
      <FloatingNodeActions data={data} node={node} visible={Boolean(selected && data.singleSelected)} />
      <NodeResizer isVisible={selected} minWidth={180} minHeight={72} color="var(--pc-accent)" />
      <FourSideHandles />
      <QuickBranchOrbs nodeId={node.id} callbacks={data.callbacks} locale={data.locale} />
      <div className="pc-node-surface">
        <div className="pc-card-body">
          <div style={{ fontSize: 12.5, color: 'var(--pc-accent)', wordBreak: 'break-all' }}>{node.url}</div>
        </div>
      </div>
    </div>
  );
};

export const GroupCardNode: React.FC<NodeProps<CanvasFlowNode>> = ({ data, selected }) => {
  const node = data.canvasNode as CanvasGroupNode;
  const accent = accentOf(node.color);
  const [label, setLabel] = useState(node.label ?? 'Group');

  useEffect(() => {
    setLabel(node.label ?? 'Group');
  }, [node.label]);

  return (
    <div
      className={`pc-group ${selected ? 'is-selected' : ''}`}
      data-node-id={node.id}
      style={{
        borderColor: selected ? accent : 'var(--pc-border-strong)',
        background: `color-mix(in srgb, ${accent} 3.5%, transparent)`,
      }}
    >
      <NodeResizer isVisible={selected} minWidth={200} minHeight={140} color={accent} />
      <FourSideHandles />
      <div className="pc-group-header">
        <input
          className="pc-group-input nodrag"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onBlur={() => {
            if (label !== node.label) {
              data.callbacks.onUpdateNode(node.id, (prev) => (prev.type === 'group' ? { ...prev, label } : prev));
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
          }}
        />
      </div>
    </div>
  );
};

export const CANVAS_NODE_TYPES = {
  text: TextCardNode,
  file: FileCardNode,
  link: LinkCardNode,
  group: GroupCardNode,
};
