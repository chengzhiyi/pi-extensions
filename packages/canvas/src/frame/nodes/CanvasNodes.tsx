/**
 * Custom React Flow node renderers for JSON Canvas node types:
 * `text` (Markdown), `file` (Code / Markdown / Image / Video / Audio), `link`, and `group`.
 * Includes ref-counted Blob URL cleanup, optional same-origin `workspaceAssetBase` streaming
 * with automatic `read_asset` fallback, `9:16` safe-zone overlay, and Four-Gate review controls.
 */
import React, { useEffect, useState } from 'react';
import { Handle, NodeResizer, Position, type Node, type NodeProps } from '@xyflow/react';
import { getNodePanelJumpTargets, inferNodeGate } from '../../contract/graph.ts';
import {
  classifyFileMediaKind,
  nodeDisplayName,
  type CanvasFileNode,
  type CanvasGroupNode,
  type CanvasLinkNode,
  type CanvasNode,
  type CanvasTextNode,
  type MediaKind,
  type PiCanvasGateReviewStatus,
} from '../../contract/types.ts';
import { invokeAction, isHosted } from '../host.ts';
import { MiniMarkdown } from '../markdown.tsx';

export interface CanvasNodeCallbacks {
  onUpdateNode: (nodeId: string, updater: (node: CanvasNode) => CanvasNode) => void;
  onResolveProposal: (nodeId: string, decision: 'accept' | 'reject' | 'fork') => void;
  onEditingChange: (editing: boolean) => void;
  onToggleSafeZone: (nodeId: string) => void;
  onOpenPanel?: (kind: 'workspace' | 'editor', contentId: string, title: string) => void;
  onOpenResource?: (node: CanvasFileNode) => void;
  onTogglePinMode?: (nodeId: string) => void;
}

export interface CanvasFlowNodeData extends Record<string, unknown> {
  canvasNode: CanvasNode;
  callbacks: CanvasNodeCallbacks;
  locale: 'zh' | 'en';
  workspaceAssetBase?: string;
  safeZoneActive?: boolean;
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

// ---------- Ref-counted Blob URL cache & optional same-origin streaming URL helper ----------
export interface LoadedAsset {
  url?: string;
  text?: string;
  mime: string;
  isBlobUrl?: boolean;
  isStreaming?: boolean;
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

/**
 * Build a same-origin streaming URL from optional `mount.workspaceAssetBase`.
 * Returns `null` if the base URL is absent, cross-origin (strict CSP safety), or path is unsafe.
 */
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
    if (parsed.pathname.endsWith('/')) {
      parsed.pathname = `${parsed.pathname}${encodedSegments}`;
    } else {
      parsed.pathname = `${parsed.pathname}/${encodedSegments}`;
    }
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

  const canStream =
    !!filePath &&
    (mediaKind === 'image' || mediaKind === 'video' || mediaKind === 'audio') &&
    !failedStreamingPaths.has(filePath) &&
    !!buildWorkspaceAssetUrl(workspaceAssetBase, filePath);

  useEffect(() => {
    if (!filePath) {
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
      .catch((err) => {
        if (!alive) return;
        setAsset({ mime: 'text/plain', error: err instanceof Error ? err.message : String(err) });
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
  }, [filePath, mediaKind, workspaceAssetBase, canStream, fallbackNonce]);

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

/**
 * 9:16 central vertical safe-zone grid overlay (x in [34.17%, 65.83%], matching 656..1264 / 1920).
 */
export function SafeZoneOverlay({ nodeId }: { nodeId: string }) {
  return (
    <div className="pc-safe-zone" data-testid={`safe-zone-overlay-${nodeId}`} aria-hidden="true">
      <div className="pc-safe-zone-wing pc-safe-zone-left" />
      <div className="pc-safe-zone-core">
        <span className="pc-safe-zone-tag">9:16 SAFE</span>
        <div className="pc-safe-zone-v1" />
        <div className="pc-safe-zone-v2" />
        <div className="pc-safe-zone-h1" />
        <div className="pc-safe-zone-h2" />
      </div>
      <div className="pc-safe-zone-wing pc-safe-zone-right" />
    </div>
  );
}

function supportsSafeZone(node: CanvasNode): boolean {
  if (node.type === 'file' && node.file) {
    const kind = classifyFileMediaKind(node.file);
    return kind === 'image' || kind === 'video';
  }
  const meta = node['x-pi'];
  return meta?.role === 'shot' || meta?.gate === 2 || meta?.gate === 3;
}

function isReviewableCard(node: CanvasNode): boolean {
  if (node.type === 'group') return false;
  if (supportsSafeZone(node)) return true;
  const meta = node['x-pi'];
  return !!meta?.gate || !!meta?.gateReview || meta?.role === 'script' || meta?.role === 'output';
}

function ProductionLinksRow({
  node,
  callbacks,
  locale,
}: {
  node: CanvasNode;
  callbacks: CanvasNodeCallbacks;
  locale: 'zh' | 'en';
}) {
  const meta = node['x-pi'];
  const jumps = getNodePanelJumpTargets(node);
  const hasMeta = Boolean(meta?.shotId || meta?.cameraId || meta?.lineIds?.length);
  if (!hasMeta && jumps.length === 0) return null;
  const zh = locale === 'zh';

  return (
    <div className="pc-prod-row nodrag" onMouseDown={(e) => e.stopPropagation()}>
      <div className="pc-prod-meta">
        {meta?.shotId && <span className="pc-pill pc-pill-shot">{meta.shotId}</span>}
        {meta?.cameraId && <span className="pc-pill">{meta.cameraId}</span>}
        {meta?.lineIds && meta.lineIds.length > 0 && (
          <span className="pc-pill" title={meta.lineIds.join(', ')}>
            {zh ? `${meta.lineIds.length} 台词` : `${meta.lineIds.length}L`}
          </span>
        )}
      </div>
      {jumps.length > 0 && callbacks.onOpenPanel && (
        <div className="pc-prod-jumps">
          {jumps.map((target) => (
            <button
              key={target.contentId}
              type="button"
              className="pc-pill pc-pill-btn pc-pill-jump"
              data-testid={`node-jump-${target.plugin}-${node.id}`}
              title={target.contentId}
              onClick={(e) => {
                e.stopPropagation();
                callbacks.onOpenPanel?.(target.kind, target.contentId, target.title);
              }}
            >
              {target.plugin === '3d' ? '3D ↗' : target.plugin === 'docs' ? (zh ? '文档 ↗' : 'Docs ↗') : 'Video ↗'}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function GateReviewFooter({
  node,
  callbacks,
  locale,
}: {
  node: CanvasNode;
  callbacks: CanvasNodeCallbacks;
  locale: 'zh' | 'en';
}) {
  const review = node['x-pi']?.gateReview;
  const status: PiCanvasGateReviewStatus = review?.status ?? 'pending';
  const [noteDraft, setNoteDraft] = useState(review?.note ?? '');
  const zh = locale === 'zh';

  useEffect(() => {
    setNoteDraft(review?.note ?? '');
  }, [review?.note]);

  if (!isReviewableCard(node)) return null;

  const setStatus = (target: 'pass' | 'revise') => {
    const nextStatus: PiCanvasGateReviewStatus = status === target ? 'pending' : target;
    callbacks.onUpdateNode(node.id, (prev) => ({
      ...prev,
      'x-pi': {
        ...(prev['x-pi'] ?? {}),
        gateReview: {
          ...(prev['x-pi']?.gateReview ?? {}),
          status: nextStatus,
        },
      },
    }));
  };

  const commitNote = (value: string) => {
    const trimmed = value.trim();
    callbacks.onUpdateNode(node.id, (prev) => {
      const cur = prev['x-pi']?.gateReview ?? { status: 'revise' as const };
      const nextReview = { ...cur };
      if (trimmed) nextReview.note = trimmed.slice(0, 1000);
      else delete nextReview.note;
      return {
        ...prev,
        'x-pi': {
          ...(prev['x-pi'] ?? {}),
          gateReview: nextReview,
        },
      };
    });
  };

  return (
    <div className="pc-gate-footer nodrag" onMouseDown={(e) => e.stopPropagation()}>
      <div className="pc-gate-actions">
        <button
          type="button"
          className={`pc-gate-pill ${status === 'pass' ? 'is-pass' : ''}`}
          data-testid={`gate-pass-${node.id}`}
          onClick={() => setStatus('pass')}
        >
          ✓ {zh ? '通过' : 'Pass'}
        </button>
        <button
          type="button"
          className={`pc-gate-pill ${status === 'revise' ? 'is-revise' : ''}`}
          data-testid={`gate-revise-${node.id}`}
          onClick={() => setStatus('revise')}
        >
          ✎ {zh ? '需修改' : 'Revise'}
        </button>
        {review?.durationSec !== undefined && (
          <span className="pc-gate-dur">{review.durationSec}s</span>
        )}
      </div>
      {(status === 'revise' || !!review?.note) && (
        <input
          type="text"
          className="pc-gate-note-input nodrag nowheel"
          data-testid={`gate-note-input-${node.id}`}
          placeholder={zh ? '输入修改意见（自动写入 .canvas）…' : 'Revision note (saved to .canvas)…'}
          value={noteDraft}
          onFocus={() => callbacks.onEditingChange(true)}
          onChange={(e) => {
            const val = e.target.value;
            setNoteDraft(val);
            if (val.trim() !== (review?.note ?? '').trim()) {
              commitNote(val);
            }
          }}
          onBlur={() => {
            callbacks.onEditingChange(false);
            if (noteDraft.trim() !== (review?.note ?? '').trim()) {
              commitNote(noteDraft);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === 'Escape') {
              (e.target as HTMLInputElement).blur();
            }
          }}
        />
      )}
    </div>
  );
}

function ProposalFooter({ node, callbacks, locale }: { node: CanvasNode; callbacks: CanvasNodeCallbacks; locale: 'zh' | 'en' }) {
  const proposal = node['x-pi']?.proposal;
  if (!proposal) return null;
  const zh = locale === 'zh';
  const isCreate = proposal.kind === 'create';
  const label = isCreate
    ? zh ? 'AI 建议新增此卡片' : 'AI proposed new card'
    : proposal.kind === 'delete'
      ? zh ? '🔒 已锁定：AI 建议删除此卡片' : '🔒 Locked: AI proposed deleting this card'
      : zh ? `🔒 已锁定：AI 提议更新（${proposal.summary}）` : `🔒 Locked: AI update proposal (${proposal.summary})`;

  return (
    <div className={`pc-proposal-bar nodrag ${isCreate ? 'is-create' : ''}`}>
      <div>{label}</div>
      {proposal.nextText && (
        <div style={{ color: 'var(--pc-muted)', maxHeight: 42, overflow: 'hidden' }}>
          {proposal.nextText.slice(0, 140)}
        </div>
      )}
      <div className="pc-proposal-actions">
        <button className="pc-mini-btn" onClick={() => callbacks.onResolveProposal(node.id, 'reject')}>
          {isCreate ? (zh ? '拒绝' : 'Reject') : (zh ? '保留我的' : 'Keep mine')}
        </button>
        {proposal.kind === 'update' && (
          <button className="pc-mini-btn" onClick={() => callbacks.onResolveProposal(node.id, 'fork')}>
            {zh ? '另存对比' : 'Fork side-by-side'}
          </button>
        )}
        <button className="pc-mini-btn pc-mini-btn-ok" onClick={() => callbacks.onResolveProposal(node.id, 'accept')}>
          {zh ? '采纳' : 'Accept'}
        </button>
      </div>
    </div>
  );
}

function CardHeader({
  node,
  locale,
  safeZoneActive,
  onToggleSafeZone,
  onTogglePinMode,
}: {
  node: CanvasNode;
  locale: 'zh' | 'en';
  safeZoneActive?: boolean;
  onToggleSafeZone?: () => void;
  onTogglePinMode?: () => void;
}) {
  const zh = locale === 'zh';
  const meta = node['x-pi'];
  const accent = accentOf(node.color);
  const gate = inferNodeGate(node);
  const showSafeZoneBtn = supportsSafeZone(node) && !!onToggleSafeZone;
  const pluginTag = meta?.pluginHint ? meta.pluginHint.split('/').at(-1)?.replace(/^pi-/, '') : null;

  return (
    <div className="pc-card-header">
      <div className="pc-card-title-wrap">
        <span className="pc-dot" style={{ background: accent }} />
        <span className="pc-card-title">{nodeDisplayName(node)}</span>
      </div>
      <div className="pc-card-badges">
        {pluginTag && <span className="pc-pill" title={meta?.pluginHint}>{pluginTag}</span>}
        {meta?.role === 'asset-ref' && onTogglePinMode && (
          <button
            type="button"
            className={`pc-pill pc-pill-btn nodrag ${meta.pinMode === 'pinned' ? 'is-active' : ''}`}
            data-testid={`pin-mode-btn-${node.id}`}
            title={meta.pinMode === 'pinned' ? (zh ? '已锁定到指定 sha256（点击切回跟随最新）' : 'Pinned sha256 (click for latest)') : (zh ? '跟随最新版（点击锁定当前 sha256）' : 'Following latest (click to pin)')}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onTogglePinMode();
            }}
          >
            {meta.pinMode === 'pinned' ? '📌' : '↻'}
          </button>
        )}
        {meta?.targetNode && meta.targetNode !== 'local' && (
          <span className="pc-pill" title={meta.targetNode}>{meta.targetNode}</span>
        )}
        {gate && (
          <span className="pc-pill pc-pill-gate" title={`Gate ${gate}`}>
            G{gate}
          </span>
        )}
        {showSafeZoneBtn && (
          <button
            type="button"
            className={`pc-pill pc-pill-btn nodrag ${safeZoneActive ? 'is-active' : ''}`}
            data-testid={`safe-zone-btn-${node.id}`}
            title={zh ? '切换 9:16 竖屏中央安全区网格' : 'Toggle 9:16 central safe-zone grid'}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              onToggleSafeZone();
            }}
          >
            9:16
          </button>
        )}
        {meta?.runState === 'running' && (
          <span className="pc-pill pc-pill-proposal">{zh ? '运行中…' : 'Running…'}</span>
        )}
        {meta?.runState === 'stale' && (
          <span className="pc-pill pc-pill-stale" title={zh ? '上游依赖已变更，建议重跑' : 'Upstream changed; rerun suggested'}>
            {zh ? '待更新' : 'Stale'}
          </span>
        )}
        {meta?.upstreamChangedWhileLocked && meta.locked && (
          <span className="pc-pill pc-pill-stale" title={zh ? '上游已变（已锁定跳过）' : 'Upstream changed (locked, skipped)'}>
            {zh ? '上游已变(锁)' : 'Changed(locked)'}
          </span>
        )}
        {meta?.proposal?.kind === 'create' && (
          <span className="pc-pill pc-pill-proposal">{zh ? 'AI 提案' : 'Proposal'}</span>
        )}
        {meta?.locked && (
          <span className="pc-pill pc-pill-lock" title={zh ? '已锁定：Agent 不会覆盖' : 'Locked against silent AI overwrite'}>
            🔒
          </span>
        )}
      </div>
    </div>
  );
}

function cardClassName(node: CanvasNode, selected: boolean): string {
  const proposal = node['x-pi']?.proposal;
  const reviewStatus = node['x-pi']?.gateReview?.status;
  const classes = ['pc-card'];
  if (selected) classes.push('is-selected');
  if (proposal?.kind === 'create') classes.push('is-proposal');
  else if (proposal) classes.push('is-conflict');
  if (reviewStatus === 'pass') classes.push('is-gate-pass');
  else if (reviewStatus === 'revise') classes.push('is-gate-revise');
  return classes.join(' ');
}

export const TextCardNode: React.FC<NodeProps<CanvasFlowNode>> = ({ data, selected }) => {
  const node = data.canvasNode as CanvasTextNode;
  const [editing, setEditing] = useState(false);
  const [draftText, setDraftText] = useState(node.text);

  useEffect(() => {
    if (!editing) setDraftText(node.text);
  }, [node.text, editing]);

  const startEdit = () => {
    setDraftText(node.text);
    setEditing(true);
    data.callbacks.onEditingChange(true);
  };

  const commitEdit = () => {
    setEditing(false);
    data.callbacks.onEditingChange(false);
    if (draftText !== node.text) {
      data.callbacks.onUpdateNode(node.id, (prev) => ({
        ...(prev as CanvasTextNode),
        text: draftText,
        'x-pi': { ...(prev['x-pi'] ?? {}), origin: 'human' },
      }));
    }
  };

  return (
    <div className={cardClassName(node, selected)} data-node-id={node.id}>
      <NodeResizer isVisible={selected} minWidth={180} minHeight={96} color="var(--pc-accent)" />
      <FourSideHandles />
      <CardHeader
        node={node}
        locale={data.locale}
        safeZoneActive={data.safeZoneActive}
        onToggleSafeZone={() => data.callbacks.onToggleSafeZone(node.id)}
      />
      <div className="pc-card-body-wrap">
        {editing ? (
          <textarea
            className="pc-card-editor nodrag nowheel"
            value={draftText}
            autoFocus
            onChange={(e) => setDraftText(e.target.value)}
            onBlur={commitEdit}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') commitEdit();
              if (e.key === 'Escape') {
                setDraftText(node.text);
                setEditing(false);
                data.callbacks.onEditingChange(false);
              }
            }}
          />
        ) : (
          <div className="pc-card-body nowheel" onDoubleClick={startEdit}>
            <MiniMarkdown text={node.text} />
          </div>
        )}
        {data.safeZoneActive && !editing && <SafeZoneOverlay nodeId={node.id} />}
      </div>
      <ProductionLinksRow node={node} callbacks={data.callbacks} locale={data.locale} />
      <GateReviewFooter node={node} callbacks={data.callbacks} locale={data.locale} />
      <ProposalFooter node={node} callbacks={data.callbacks} locale={data.locale} />
    </div>
  );
};

export const FileCardNode: React.FC<NodeProps<CanvasFlowNode>> = ({ data, selected }) => {
  const node = data.canvasNode as CanvasFileNode;
  const mediaKind = classifyFileMediaKind(node.file || '');
  const { asset, loading, onStreamError } = useWorkspaceMediaAsset(
    node.file,
    mediaKind,
    data.workspaceAssetBase,
  );

  const posterUrl = node['x-pi']?.poster ? buildWorkspaceAssetUrl(data.workspaceAssetBase, node['x-pi'].poster) : null;

  return (
    <div
      className={cardClassName(node, selected)}
      data-node-id={node.id}
      onDoubleClick={(e) => {
        if (!node.file || !data.callbacks.onOpenResource) return;
        e.stopPropagation();
        data.callbacks.onOpenResource(node);
      }}
    >
      <NodeResizer isVisible={selected} minWidth={200} minHeight={120} color="var(--pc-accent)" />
      <FourSideHandles />
      <CardHeader
        node={node}
        locale={data.locale}
        safeZoneActive={data.safeZoneActive}
        onToggleSafeZone={() => data.callbacks.onToggleSafeZone(node.id)}
        onTogglePinMode={data.callbacks.onTogglePinMode ? () => data.callbacks.onTogglePinMode!(node.id) : undefined}
      />
      <div className="pc-media-wrap nowheel">
        <div className="pc-media-stage">
          {mediaKind === 'file' && posterUrl && (
            <img src={posterUrl} alt={nodeDisplayName(node)} className="pc-media-img" draggable={false} />
          )}
          {mediaKind === 'image' && asset?.url && (
            <img
              src={asset.url}
              alt={nodeDisplayName(node)}
              className="pc-media-img"
              draggable={false}
              onError={onStreamError}
            />
          )}
          {mediaKind === 'video' && asset?.url && (
            <video
              src={asset.url}
              controls
              playsInline
              muted
              className="pc-media-video nodrag"
              onError={onStreamError}
            />
          )}
          {mediaKind === 'audio' && asset?.url && (
            <audio src={asset.url} controls className="pc-media-audio nodrag" onError={onStreamError} />
          )}
          {mediaKind === 'markdown' && asset?.text !== undefined && (
            <div style={{ flex: 1, minHeight: 0, overflow: 'auto', width: '100%' }}>
              <MiniMarkdown text={asset.text.slice(0, 6000)} />
            </div>
          )}
          {!asset && loading && <div className="pc-md-empty">{data.locale === 'zh' ? '加载工作区资产…' : 'Loading workspace asset…'}</div>}
          {asset?.error && <div className="pc-md-empty">{asset.error}</div>}
          {!isHosted && !asset && (
            <div className="pc-md-empty">
              {mediaKind.toUpperCase()} {data.locale === 'zh' ? '资产预览（接入宿主工作区后自动加载）' : 'asset preview (loads when hosted)'}
            </div>
          )}
          {data.safeZoneActive && (mediaKind === 'image' || mediaKind === 'video') && (
            <SafeZoneOverlay nodeId={node.id} />
          )}
        </div>
        <div className="pc-media-path" title={node.file}>
          {node.file || (data.locale === 'zh' ? '(未关联文件)' : '(no file linked)')}
        </div>
      </div>
      <ProductionLinksRow node={node} callbacks={data.callbacks} locale={data.locale} />
      <GateReviewFooter node={node} callbacks={data.callbacks} locale={data.locale} />
      <ProposalFooter node={node} callbacks={data.callbacks} locale={data.locale} />
    </div>
  );
};

export const LinkCardNode: React.FC<NodeProps<CanvasFlowNode>> = ({ data, selected }) => {
  const node = data.canvasNode as CanvasLinkNode;
  return (
    <div className={cardClassName(node, selected)} data-node-id={node.id}>
      <NodeResizer isVisible={selected} minWidth={180} minHeight={84} color="var(--pc-accent)" />
      <FourSideHandles />
      <CardHeader node={node} locale={data.locale} />
      <div className="pc-card-body">
        <div style={{ fontSize: 12, color: 'var(--pc-accent)', wordBreak: 'break-all' }}>{node.url}</div>
      </div>
      <GateReviewFooter node={node} callbacks={data.callbacks} locale={data.locale} />
      <ProposalFooter node={node} callbacks={data.callbacks} locale={data.locale} />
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
      className="pc-group"
      style={{
        background: `color-mix(in srgb, ${accent} 6%, transparent)`,
        borderColor: selected ? 'var(--pc-accent)' : `color-mix(in srgb, ${accent} 32%, var(--pc-border))`,
      }}
    >
      <NodeResizer isVisible={selected} minWidth={220} minHeight={140} color={accent} />
      <FourSideHandles />
      <div className="pc-group-header" style={{ color: accent }}>
        <input
          className="pc-group-input nodrag"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onBlur={() => {
            if (label !== node.label) {
              data.callbacks.onUpdateNode(node.id, (prev) => ({ ...(prev as CanvasGroupNode), label }));
            }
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
