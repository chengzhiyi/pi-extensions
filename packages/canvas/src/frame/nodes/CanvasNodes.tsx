/**
 * Lovart / LibTV / TapNow Spatial Studio Node Renderers (`@chengzhiyi/pi-canvas`):
 * - Zero-crop natural aspect-ratio Images & Videos with Lightbox & Touch Edit visual pin markup
 * - Live interactive micro-stages for 3D (orbit-draggable), Excalidraw, Sheets (status pills), Docs (editorial paper)
 * - Real-time Shimmer Generating Placeholder cards when Agent is creating new outputs
 * - Self-contained Studio Generation Tray beneath selected card (`@引用` upstream chips + Mode + Ratio + Prompt)
 * - Architectural Artboard Frames (`group`) and refined zoom-invariant external labels
 */
import React, { useEffect, useRef, useState } from 'react';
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
  type PiCanvasTouchPin,
} from '../../contract/types.ts';
import { invokeAction, isHosted } from '../host.ts';
import {
  IconAudio,
  IconChat,
  IconCopy,
  IconCube,
  IconDoc,
  IconDownload,
  IconExternal,
  IconImage,
  IconLink,
  IconLock,
  IconMaximize,
  IconPin,
  IconPlus,
  IconSend,
  IconSheet,
  IconSketch,
  IconSparkles,
  IconTarget,
  IconText,
  IconTrash,
  IconUnlock,
  IconVideo,
} from '../icons.tsx';
import { MiniMarkdown } from '../markdown.tsx';
import {
  AudioWavePlayer,
  DocLivePreview,
  ExcalidrawLivePreview,
  GeneratingShimmerCard,
  Scene3dLivePreview,
  SheetLivePreview,
  VideoLivePlayer,
} from './LivePreviews.tsx';
import { TouchPinsOverlay } from './TouchPins.tsx';

export interface StudioGenerateInput {
  prompt: string;
  mode: string;
  ratio?: string;
  resolution?: string;
  extra?: string;
}

export interface UpstreamChipRef {
  id: string;
  title: string;
}

export interface CanvasNodeCallbacks {
  onUpdateNode: (nodeId: string, updater: (node: CanvasNode) => CanvasNode) => void;
  onResolveProposal: (nodeId: string, decision: 'accept' | 'reject' | 'fork') => void;
  onEditingChange: (editing: boolean) => void;
  onToggleSafeZone: (nodeId: string) => void;
  onOpenPanel?: (kind: 'workspace' | 'editor', contentId: string, title: string) => void;
  onOpenResource?: (node: CanvasFileNode) => void;
  onPreviewMedia?: (node: CanvasFileNode, url: string, kind: 'image' | 'video') => void;
  onAutoFitMediaSize?: (nodeId: string, naturalWidth: number, naturalHeight: number) => void;
  onUploadIntoNode?: (nodeId: string, accept: string) => void;
  onDownloadMedia?: (node: CanvasFileNode, url: string) => void;
  onDuplicateNode?: (nodeId: string) => void;
  onTogglePinMode?: (nodeId: string) => void;
  onRunNode?: (nodeId: string, input?: StudioGenerateInput) => void;
  onSendTouchPin?: (nodeId: string, pin: PiCanvasTouchPin) => void;
  onToggleTouchEdit?: (nodeId?: string) => void;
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
  isDraggingNode?: boolean;
  promptFocusTick?: number;
  touchEditActive?: boolean;
  upstreamRefs?: UpstreamChipRef[];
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

export function inferVisualNodeType(
  filePath: string,
  pluginHint?: string,
  mediaKindHint?: 'image' | 'video' | 'audio',
): VisualNodeType {
  const lower = filePath.toLowerCase();
  if (lower) {
    const kind = classifyFileMediaKind(lower);
    if (kind === 'image') return 'image';
    if (kind === 'video') return 'video';
    if (kind === 'audio') return 'audio';
    if (lower.endsWith('.excalidraw')) return 'excalidraw';
    if (lower.endsWith('.pi3d') || lower.endsWith('.glb') || lower.endsWith('.gltf')) return 'scene3d';
    if (lower.endsWith('.pisheet') || lower.endsWith('.csv') || lower.endsWith('.xlsx')) return 'sheet';
    if (lower.endsWith('.fig')) return 'design';
    if (kind === 'markdown' || lower.endsWith('.pidoc')) return 'doc';
  }
  if (mediaKindHint === 'image') return 'image';
  if (mediaKindHint === 'video') return 'video';
  if (mediaKindHint === 'audio') return 'audio';
  if (pluginHint?.includes('excalidraw')) return 'excalidraw';
  if (pluginHint?.includes('3d')) return 'scene3d';
  if (pluginHint?.includes('sheets')) return 'sheet';
  if (pluginHint?.includes('pencil')) return 'design';
  if (pluginHint?.includes('docs')) return 'doc';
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

/**
 * Unified TapNow / Lovart / Flora `+` Port Handles:
 * - Drag from left/right `+` orb to draw a live wire to another node's handle, ANY part of another node, or empty canvas (opens Quick-Add menu at drop point)
 * - Click the `+` orb directly to open the Quick-Add connected node menu beside the handle
 * - Top/bottom remain invisible ghost anchors for legacy vertical JSON Canvas edges
 */
function NodePorts({
  nodeId,
  locale,
  showOrbs = true,
}: {
  nodeId: string;
  locale: 'zh' | 'en';
  showOrbs?: boolean;
}) {
  const zh = locale === 'zh';
  return (
    <>
      <Handle id="top" type="source" position={Position.Top} className="pc-handle-ghost" />
      <Handle id="bottom" type="source" position={Position.Bottom} className="pc-handle-ghost" />
      <Handle
        id="left"
        type="source"
        position={Position.Left}
        className={showOrbs ? 'pc-port-orb pc-port-orb-left' : 'pc-handle-ghost'}
        data-testid={showOrbs ? `branch-left-${nodeId}` : undefined}
        title={showOrbs ? (zh ? '拖拽连线到上游节点，或点击添加上游' : 'Drag to connect upstream, or click to add') : undefined}
      >
        {showOrbs && <IconPlus size={12} className="pc-port-orb-icon" />}
      </Handle>
      <Handle
        id="right"
        type="source"
        position={Position.Right}
        className={showOrbs ? 'pc-port-orb pc-port-orb-right' : 'pc-handle-ghost'}
        data-testid={showOrbs ? `branch-right-${nodeId}` : undefined}
        title={showOrbs ? (zh ? '拖拽连线到下一节点 / 拖到空白处新建 / 点击延展' : 'Drag to connect, drop on canvas to create, or click') : undefined}
      >
        {showOrbs && <IconPlus size={12} className="pc-port-orb-icon" />}
      </Handle>
    </>
  );
}

function NodeTypeIcon({ kind }: { kind: VisualNodeType | 'text' | 'link' }) {
  switch (kind) {
    case 'image': return <IconImage size={12} />;
    case 'video': return <IconVideo size={12} />;
    case 'audio': return <IconAudio size={12} />;
    case 'doc': return <IconDoc size={12} />;
    case 'excalidraw': return <IconSketch size={12} />;
    case 'scene3d': return <IconCube size={12} />;
    case 'sheet': return <IconSheet size={12} />;
    case 'link': return <IconLink size={12} />;
    default: return <IconText size={12} />;
  }
}

/** Zoom-invariant minimal floating label cleanly above top-left of card. */
function ExternalLabel({
  node,
  iconKind,
  metaTag,
  locale,
}: {
  node: CanvasNode;
  iconKind: VisualNodeType | 'text' | 'link';
  metaTag?: string;
  locale: 'zh' | 'en';
}) {
  const meta = node['x-pi'];
  const zh = locale === 'zh';
  const pinCount = meta?.pins?.length ?? 0;
  return (
    <div className="pc-ext-label">
      <span className={`pc-ext-icon is-${iconKind}`}>
        <NodeTypeIcon kind={iconKind} />
      </span>
      <span className="pc-ext-name">{nodeDisplayName(node)}</span>
      {metaTag && <span className="pc-ext-meta">{metaTag}</span>}
      {pinCount > 0 && <span className="pc-ext-pin-badge">{pinCount}</span>}
      {meta?.runState === 'running' && <span className="pc-ext-dot is-running" title={zh ? '创作中' : 'Creating'} />}
      {meta?.runState === 'stale' && <span className="pc-ext-stale">{zh ? '待更新' : 'Stale'}</span>}
      {meta?.pinMode === 'pinned' && (
        <span className="pc-ext-flag" title={zh ? '已固定版本' : 'Pinned'}>
          <IconPin size={11} />
        </span>
      )}
      {meta?.locked && (
        <span className="pc-ext-flag" title={zh ? '已锁定' : 'Locked'}>
          <IconLock size={11} />
        </span>
      )}
    </div>
  );
}

interface NodeParamSpec {
  placeholder: string;
  submitLabel: string;
  modes?: Array<{ id: string; label: string }>;
  ratios?: string[];
  resolutions?: string[];
  extras?: { label: string; options: string[] };
}

/**
 * Strict Commercial Node-Type = Output-Type Specification (TapNow / LibTV / Flora):
 * Every node's bottom parameter dock ONLY controls what THAT node itself produces.
 * To produce an Image from Text, wire Text -> Image node; to produce Video from Image, wire Image -> Video node.
 */
function getNodeParamSpec(kind: VisualNodeType | 'text' | 'link', hasExistingAsset: boolean, zh: boolean): NodeParamSpec {
  switch (kind) {
    case 'image':
      return {
        placeholder: zh ? '描述画面主体、构图、光影与风格…' : 'Describe subject, composition, lighting, and style…',
        submitLabel: zh ? '生成' : 'Generate',
        ratios: hasExistingAsset
          ? (zh ? ['原比例', '16:9', '9:16', '1:1', '3:4', '4:3'] : ['Auto', '16:9', '9:16', '1:1', '3:4', '4:3'])
          : ['16:9', '9:16', '1:1', '3:4', '4:3'],
        resolutions: ['1K', '2K', '4K'],
        extras: {
          label: zh ? '生成张数' : 'Count',
          options: zh ? ['1 张', '2 张', '4 张'] : ['1x', '2x', '4x'],
        },
      };
    case 'video':
      return {
        placeholder: zh ? '描述运镜轨迹、主体动作与节奏氛围…' : 'Describe camera motion, subject action, and pacing…',
        submitLabel: zh ? '生成' : 'Generate',
        ratios: ['16:9', '9:16', '1:1'],
        resolutions: ['720p', '1080p'],
        extras: {
          label: zh ? '时长' : 'Duration',
          options: ['5s', '10s'],
        },
      };
    case 'audio':
      return {
        placeholder: zh ? '描述配音台词情绪、配乐风格或音效细节…' : 'Describe voiceover tone, music style, or SFX details…',
        submitLabel: zh ? '生成' : 'Generate',
        modes: zh
          ? [
              { id: 'voice', label: '配音' },
              { id: 'bgm', label: '配乐' },
              { id: 'sfx', label: '音效' },
            ]
          : [
              { id: 'voice', label: 'Voice' },
              { id: 'bgm', label: 'Music' },
              { id: 'sfx', label: 'SFX' },
            ],
        extras: {
          label: zh ? '时长' : 'Duration',
          options: ['10s', '30s', '60s'],
        },
      };
    case 'scene3d':
      return {
        placeholder: zh ? '描述当前 3D 舞台的灯光、机位、材质或新增物体…' : 'Describe lighting, camera, materials, or objects for this 3D stage…',
        submitLabel: zh ? '更新舞台' : 'Update 3D',
        modes: zh
          ? [
              { id: 'staging', label: '调光布景' },
              { id: 'camera', label: '调整机位' },
              { id: 'props', label: '增补模型' },
            ]
          : [
              { id: 'staging', label: 'Lighting' },
              { id: 'camera', label: 'Camera' },
              { id: 'props', label: 'Add Props' },
            ],
      };
    case 'excalidraw':
      return {
        placeholder: zh ? '描述要在当前手绘板补充的图形、分镜或结构…' : 'Describe shapes, frames, or flows to draw in this whiteboard…',
        submitLabel: zh ? '绘制' : 'Draw',
        modes: zh
          ? [
              { id: 'append', label: '补充草图' },
              { id: 'flow', label: '梳理流程' },
              { id: 'tidy', label: '优化排版' },
            ]
          : [
              { id: 'append', label: 'Add Sketch' },
              { id: 'flow', label: 'Diagram Flow' },
              { id: 'tidy', label: 'Clean Layout' },
            ],
      };
    case 'doc':
      return {
        placeholder: zh ? '描述当前文档的改写、续写或结构整理要求…' : 'Describe edits, continuation, or structure changes for this doc…',
        submitLabel: zh ? '编辑文档' : 'Edit Doc',
        modes: zh
          ? [
              { id: 'polish', label: '润色改写' },
              { id: 'expand', label: '扩写续写' },
              { id: 'outline', label: '整理大纲' },
            ]
          : [
              { id: 'polish', label: 'Polish' },
              { id: 'expand', label: 'Expand' },
              { id: 'outline', label: 'Outline' },
            ],
      };
    case 'sheet':
      return {
        placeholder: zh ? '描述要填充、计算或整理的表格数据规则…' : 'Describe rows to fill, formulas, or table organization rules…',
        submitLabel: zh ? '更新表格' : 'Update Sheet',
        modes: zh
          ? [
              { id: 'fill', label: '智能填充' },
              { id: 'calc', label: '公式汇总' },
              { id: 'schema', label: '整理列结构' },
            ]
          : [
              { id: 'fill', label: 'Smart Fill' },
              { id: 'calc', label: 'Formulas' },
              { id: 'schema', label: 'Restructure' },
            ],
      };
    default:
      // Text & Link nodes: strictly text-domain operations only
      return {
        placeholder: zh ? '让 Agent 撰写、润色或提炼这段文本…' : 'Ask Agent to write, polish, or refine this text…',
        submitLabel: zh ? '写入' : 'Write',
        modes: zh
          ? [
              { id: 'polish', label: '润色改写' },
              { id: 'expand', label: '扩写细化' },
              { id: 'prompt', label: '提炼提示词' },
              { id: 'translate', label: '中英翻译' },
            ]
          : [
              { id: 'polish', label: 'Polish' },
              { id: 'expand', label: 'Expand' },
              { id: 'prompt', label: 'Refine Prompt' },
              { id: 'translate', label: 'Translate' },
            ],
      };
  }
}

interface NodeDraftState {
  prompt: string;
  mode: string;
  ratio: string;
  resolution: string;
  extra: string;
}

const nodeParamDrafts = new Map<string, NodeDraftState>();

/**
 * Commercial-Grade LibTV / TapNow Selection-Activated Bottom Parameter Dock:
 * - Appears IMMEDIATELY when a single node is selected (zero extra clicks)
 * - Strictly scoped to THIS node's output type (Text -> text ops, Image -> ratio/res/count, Video -> ratio/duration/res, etc.)
 * - Upstream `@` row ONLY appears when actual upstream nodes are wired in (never lists `@self`!)
 * - Never steals keyboard focus on select; hides cleanly during node drag or inline editing
 */
function NodeParamDock({
  node,
  kind,
  data,
  visible,
}: {
  node: CanvasNode;
  kind: VisualNodeType | 'text' | 'link';
  data: CanvasFlowNodeData;
  visible: boolean;
}) {
  const zh = data.locale === 'zh';
  const meta = node['x-pi'];
  const isJob = meta?.runMode === 'job' && Boolean(meta?.jobSpec);
  const isRunning = meta?.runState === 'running' || data.activeJob?.state === 'running';
  const hasExistingAsset = node.type === 'file' ? Boolean(node.file) : node.type === 'text' ? Boolean(node.text.trim()) : true;
  const spec = getNodeParamSpec(kind, hasExistingAsset, zh);

  const saved = nodeParamDrafts.get(node.id);
  const [text, setText] = useState(saved?.prompt ?? '');
  const [mode, setMode] = useState(saved?.mode ?? spec.modes?.[0]?.id ?? kind);
  const [ratio, setRatio] = useState(saved?.ratio ?? spec.ratios?.[0] ?? '');
  const [resolution, setResolution] = useState(saved?.resolution ?? spec.resolutions?.[0] ?? '');
  const [extra, setExtra] = useState(saved?.extra ?? spec.extras?.options[0] ?? '');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const lastFocusTickRef = useRef(data.promptFocusTick ?? 0);

  useEffect(() => {
    nodeParamDrafts.set(node.id, { prompt: text, mode, ratio, resolution, extra });
  }, [node.id, text, mode, ratio, resolution, extra]);

  useEffect(() => {
    const tick = data.promptFocusTick ?? 0;
    if (visible && tick > 0 && tick !== lastFocusTickRef.current) {
      lastFocusTickRef.current = tick;
      setTimeout(() => inputRef.current?.focus(), 16);
    }
  }, [visible, data.promptFocusTick]);

  const activeModeLabel = spec.modes?.find((m) => m.id === mode)?.label ?? spec.modes?.[0]?.label ?? spec.submitLabel;
  const effectiveRatio = spec.ratios ? (spec.ratios.includes(ratio) ? ratio : spec.ratios[0]!) : undefined;
  const effectiveRes = spec.resolutions ? (spec.resolutions.includes(resolution) ? resolution : spec.resolutions[0]!) : undefined;
  const effectiveExtra = spec.extras ? (spec.extras.options.includes(extra) ? extra : spec.extras.options[0]!) : undefined;

  const submit = () => {
    if (isRunning) return;
    if (isJob && !text.trim()) {
      data.callbacks.onRunNode?.(node.id);
      return;
    }
    const clean = text.trim() || activeModeLabel;
    data.callbacks.onRunNode?.(node.id, {
      prompt: clean,
      mode: activeModeLabel,
      ...(effectiveRatio ? { ratio: effectiveRatio } : {}),
      ...(effectiveRes ? { resolution: effectiveRes } : {}),
      ...(effectiveExtra ? { extra: effectiveExtra } : {}),
    });
  };

  // ONLY real wired upstream references and Touch Edit pins (never list `@self`!)
  const upstreamRefs = (data.upstreamRefs ?? []).filter((r) => r.id !== node.id);
  const pins = meta?.pins ?? [];
  const hasContextChips = upstreamRefs.length > 0 || pins.length > 0;

  return (
    <NodeToolbar
      isVisible={visible}
      position={Position.Bottom}
      offset={10}
      className="pc-param-dock nodrag nopan"
      data-testid={`node-param-dock-${node.id}`}
    >
      {hasContextChips && (
        <div className="pc-dock-refs">
          {upstreamRefs.slice(0, 4).map((r) => (
            <span key={r.id} className="pc-ref-chip" title={zh ? '来自上游连线输入' : 'Wired upstream input'}>
              <span className="pc-ref-at">@</span>
              <span>{r.title}</span>
            </span>
          ))}
          {pins.slice(0, 2).map((p, idx) => (
            <span key={p.id} className="pc-ref-chip is-pin">
              #{idx + 1} ({Math.round(p.xPct)}%, {Math.round(p.yPct)}%)
            </span>
          ))}
        </div>
      )}

      <textarea
        ref={inputRef}
        rows={2}
        className="pc-dock-textarea"
        value={text}
        placeholder={spec.placeholder}
        onChange={(e) => setText(e.target.value)}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
          if (e.key === 'Escape') {
            (e.currentTarget as HTMLTextAreaElement).blur();
          }
        }}
      />

      <div className="pc-dock-footer">
        <div className="pc-dock-params">
          {spec.modes && (
            <select
              className="pc-param-select is-mode"
              value={spec.modes.some((m) => m.id === mode) ? mode : spec.modes[0]!.id}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setMode(e.target.value)}
            >
              {spec.modes.map((m) => (
                <option key={m.id} value={m.id}>{m.label}</option>
              ))}
            </select>
          )}

          {spec.ratios && effectiveRatio && (
            <select
              className="pc-param-select"
              value={effectiveRatio}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setRatio(e.target.value)}
              title={zh ? '画面比例' : 'Aspect ratio'}
            >
              {spec.ratios.map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
          )}

          {spec.resolutions && effectiveRes && (
            <select
              className="pc-param-select"
              value={effectiveRes}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setResolution(e.target.value)}
              title={zh ? '分辨率' : 'Resolution'}
            >
              {spec.resolutions.map((res) => (
                <option key={res} value={res}>{res}</option>
              ))}
            </select>
          )}

          {spec.extras && effectiveExtra && (
            <select
              className="pc-param-select"
              value={effectiveExtra}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setExtra(e.target.value)}
              title={spec.extras.label}
            >
              {spec.extras.options.map((opt) => (
                <option key={opt} value={opt}>{opt}</option>
              ))}
            </select>
          )}

          {isJob && data.peers && data.peers.length > 1 && data.callbacks.onChangeTargetNode && (
            <select
              className="pc-param-select"
              data-testid="target-node-select"
              value={meta?.targetNode ?? 'local'}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => data.callbacks.onChangeTargetNode?.(node.id, e.target.value)}
              title={zh ? '执行节点' : 'Target peer'}
            >
              {data.peers.map((p) => (
                <option key={p.nodeId} value={p.nodeId}>{p.name}</option>
              ))}
            </select>
          )}
        </div>

        <button
          type="button"
          className="pc-dock-submit"
          disabled={isRunning}
          onClick={(e) => {
            e.stopPropagation();
            submit();
          }}
        >
          <IconSparkles size={12} />
          <span>{isRunning ? (zh ? '生成中…' : 'Running…') : isJob ? (zh ? '运行' : 'Run') : spec.submitLabel}</span>
          <IconSend size={11} />
        </button>
      </div>
    </NodeToolbar>
  );
}

/** Compact direct-action floating `<NodeToolbar>` above selected node (no redundant AI toggle). */
function FloatingNodeActions({
  data,
  node,
  visible,
  visualType,
  mediaUrl,
}: {
  data: CanvasFlowNodeData;
  node: CanvasNode;
  visible: boolean;
  visualType?: VisualNodeType;
  mediaUrl?: string | null;
}) {
  const { callbacks, locale } = data;
  const zh = locale === 'zh';
  const meta = node['x-pi'];
  const isLocked = Boolean(meta?.locked);

  const hasFile = node.type === 'file' && Boolean(node.file);
  const isMedia = hasFile && (visualType === 'image' || visualType === 'video');
  const supportsTouchEdit = hasFile && (visualType === 'image' || visualType === 'video' || visualType === 'excalidraw' || visualType === 'scene3d');
  const isPluginDoc = hasFile && (visualType === 'doc' || visualType === 'excalidraw' || visualType === 'scene3d' || visualType === 'sheet' || visualType === 'design');

  const openLabel = () => {
    if (visualType === 'excalidraw') return zh ? '打开手绘板' : 'Excalidraw';
    if (visualType === 'scene3d') return zh ? '进入 3D 舞台' : '3D Stage';
    if (visualType === 'sheet') return zh ? '打开表格' : 'Sheets';
    if (visualType === 'doc') return zh ? '打开文档' : 'Docs';
    return zh ? '打开' : 'Open';
  };

  return (
    <NodeToolbar isVisible={visible} position={Position.Top} offset={28} className="pc-node-toolbar nodrag nopan">
      {isPluginDoc && node.type === 'file' && node.file && callbacks.onOpenResource && (
        <button
          type="button"
          className="pc-nt-btn pc-nt-ink"
          data-testid="open-node-editor-btn"
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onOpenResource?.(node);
          }}
        >
          <IconExternal size={13} />
          <span>{openLabel()}</span>
        </button>
      )}

      {supportsTouchEdit && callbacks.onToggleTouchEdit && (
        <button
          type="button"
          className={`pc-nt-btn ${data.touchEditActive ? 'is-active' : ''}`}
          title={zh ? '点图打标局部修改 (M)' : 'Touch Edit Markup (M)'}
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onToggleTouchEdit?.(node.id);
          }}
        >
          <IconTarget size={13} />
          <span>{zh ? '点选改图' : 'Touch Edit'}</span>
        </button>
      )}

      {isMedia && mediaUrl && node.type === 'file' && callbacks.onPreviewMedia && (
        <button
          type="button"
          className="pc-nt-icon"
          title={zh ? '放大预览' : 'Preview'}
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onPreviewMedia?.(node, mediaUrl, visualType);
          }}
        >
          <IconMaximize size={14} />
        </button>
      )}

      {isMedia && mediaUrl && node.type === 'file' && callbacks.onDownloadMedia && (
        <button
          type="button"
          className="pc-nt-icon"
          title={zh ? '下载原文件' : 'Download'}
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onDownloadMedia?.(node, mediaUrl);
          }}
        >
          <IconDownload size={14} />
        </button>
      )}

      {(isPluginDoc || supportsTouchEdit || isMedia) && <span className="pc-nt-sep" />}

      {callbacks.onAskNode && (
        <button
          type="button"
          className="pc-nt-icon"
          title={zh ? '带入全局对话' : 'Send to Chat'}
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onAskNode?.(node.id);
          }}
        >
          <IconChat size={14} />
        </button>
      )}

      {callbacks.onDuplicateNode && (
        <button
          type="button"
          className="pc-nt-icon"
          title={zh ? '复制节点 (⌘D)' : 'Duplicate (⌘D)'}
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onDuplicateNode?.(node.id);
          }}
        >
          <IconCopy size={14} />
        </button>
      )}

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
          {isLocked ? <IconLock size={14} /> : <IconUnlock size={14} />}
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
          <IconPin size={14} />
        </button>
      )}

      {callbacks.onDeleteNode && (
        <button
          type="button"
          className="pc-nt-icon pc-nt-danger"
          title={zh ? '删除 (⌫)' : 'Delete (⌫)'}
          onClick={(e) => {
            e.stopPropagation();
            callbacks.onDeleteNode?.(node.id);
          }}
        >
          <IconTrash size={14} />
        </button>
      )}
    </NodeToolbar>
  );
}

/** 9:16 safe-zone overlay (kept exported for unit tests). */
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

/** Commercial-grade empty stage for unpopulated Image / Video / Audio / Plugin creation nodes. */
function EmptySlotCover({
  visualType,
  locale,
  onUpload,
}: {
  visualType: VisualNodeType;
  locale: 'zh' | 'en';
  onUpload?: () => void;
}) {
  const zh = locale === 'zh';
  if (visualType === 'audio') {
    return (
      <div className="pc-slot-empty is-audio-pill">
        <span className="pc-slot-icon-sm"><NodeTypeIcon kind="audio" /></span>
        <span className="pc-slot-label">{zh ? '音频节点' : 'Audio'}</span>
        {onUpload && (
          <button
            type="button"
            className="pc-slot-upload-btn nodrag nopan"
            onClick={(e) => {
              e.stopPropagation();
              onUpload();
            }}
          >
            {zh ? '上传' : 'Upload'}
          </button>
        )}
      </div>
    );
  }
  const labels: Record<VisualNodeType, [string, string, string, string]> = {
    image: ['图片', 'Image', '拖入本地图片，或在下方输入提示词生成', 'Drop image or generate below'],
    video: ['视频', 'Video', '连入首帧图 / 脚本，在下方设置时长生成', 'Wire keyframe or generate below'],
    audio: ['音频', 'Audio', '上传音频或在下方生成', 'Upload or generate below'],
    doc: ['Docs 文档', 'Docs', '双击进入全屏文档编辑', 'Double-click to open Docs'],
    excalidraw: ['Excalidraw', 'Excalidraw', '双击进入手绘白板', 'Double-click to open Excalidraw'],
    scene3d: ['3D 舞台', '3D Stage', '双击进入 3D 场景编辑', 'Double-click to open 3D Stage'],
    sheet: ['Sheets 表格', 'Sheets', '双击进入电子表格', 'Double-click to open Sheets'],
    design: ['设计稿', 'Design', '双击打开编辑', 'Double-click to edit'],
    file: ['文件', 'File', '双击打开', 'Double-click to open'],
  };
  const info = labels[visualType];
  return (
    <div className={`pc-slot-empty is-${visualType}`}>
      <span className="pc-slot-icon"><NodeTypeIcon kind={visualType} /></span>
      <span className="pc-slot-title">{zh ? info[0] : info[1]}</span>
      <span className="pc-slot-sub">{zh ? info[2] : info[3]}</span>
      {onUpload && (visualType === 'image' || visualType === 'video') && (
        <button
          type="button"
          className="pc-slot-upload-btn nodrag nopan"
          onClick={(e) => {
            e.stopPropagation();
            onUpload();
          }}
        >
          {visualType === 'image' ? (zh ? '上传本地图片' : 'Upload Image') : (zh ? '上传本地视频' : 'Upload Video')}
        </button>
      )}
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

const RESIZER_LINE_STYLE: React.CSSProperties = {
  borderColor: 'transparent',
  borderWidth: 6,
};

const RESIZER_HANDLE_STYLE: React.CSSProperties = {
  width: 9,
  height: 9,
  borderRadius: 999,
  background: '#ffffff',
  border: '2px solid var(--pc-accent)',
  boxShadow: '0 1px 4px rgba(15, 23, 42, 0.20)',
};

export const TextCardNode: React.FC<NodeProps<CanvasFlowNode>> = ({ data, selected }) => {
  const node = data.canvasNode as CanvasTextNode;
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(node.text);
  const isGenerating = Boolean(
    node['x-pi']?.runState === 'running' && (!node.text.trim() || node['x-pi']?.origin === 'agent'),
  );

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
    <div className={cardClassName(node, selected, isGenerating ? 'is-generating-node' : 'is-text-node')} data-node-id={node.id}>
      <ExternalLabel node={node} iconKind="text" locale={data.locale} />
      {!isGenerating && (
        <>
          <FloatingNodeActions data={data} node={node} visible={Boolean(selected && data.singleSelected && !data.isDraggingNode && !editing)} />
          <NodeParamDock node={node} kind="text" data={data} visible={Boolean(selected && data.singleSelected && !data.isDraggingNode && !editing)} />
        </>
      )}
      <NodeResizer isVisible={selected} minWidth={180} minHeight={96} lineStyle={RESIZER_LINE_STYLE} handleStyle={RESIZER_HANDLE_STYLE} />
      <NodePorts nodeId={node.id} locale={data.locale} showOrbs={!isGenerating} />
      <div className="pc-node-surface">
        {isGenerating ? (
          <GeneratingShimmerCard
            prompt={node['x-pi']?.prompt || node.text}
            locale={data.locale}
            onCancel={() => {
              if (node['x-pi']?.origin === 'agent') data.callbacks.onDeleteNode?.(node.id);
              else {
                data.callbacks.onUpdateNode(node.id, (prev) => ({
                  ...prev,
                  'x-pi': { ...(prev['x-pi'] ?? {}), runState: 'idle' },
                }));
              }
            }}
          />
        ) : editing ? (
          <textarea
            className="pc-card-editor nodrag nowheel"
            value={draft}
            placeholder={data.locale === 'zh' ? '输入文本、脚本、想法或提示词…' : 'Write text, script, idea, or prompt…'}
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
            {node.text.trim() ? (
              <MiniMarkdown text={node.text} />
            ) : (
              <div className="pc-text-placeholder">
                {data.locale === 'zh' ? '双击输入文本、脚本或提示词…' : 'Double-click to write text or prompt…'}
              </div>
            )}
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
  const mediaKind = filePath ? classifyFileMediaKind(filePath) : (node['x-pi']?.mediaKind ?? 'file');
  const visualType = inferVisualNodeType(filePath, node['x-pi']?.pluginHint, node['x-pi']?.mediaKind);
  const isGenerating = node['x-pi']?.runState === 'running' && !filePath;
  const { asset, loading, onStreamError } = useWorkspaceMediaAsset(
    filePath,
    mediaKind,
    data.workspaceAssetBase,
  );

  const [naturalDims, setNaturalDims] = useState<{ w: number; h: number } | null>(null);
  const autoFittedRef = useRef<string | null>(null);

  const posterUrl = node['x-pi']?.poster ? buildWorkspaceAssetUrl(data.workspaceAssetBase, node['x-pi'].poster) : null;
  const resolvedMediaUrl = asset?.url || posterUrl || null;
  const zh = data.locale === 'zh';

  const isFrameless = Boolean(filePath) && (visualType === 'image' || visualType === 'video' || visualType === 'audio');
  const keepRatio = Boolean(filePath) && (visualType === 'image' || visualType === 'video');
  const isPluginStage = visualType === 'doc' || visualType === 'excalidraw' || visualType === 'scene3d' || visualType === 'sheet';
  const supportsTouchEdit = Boolean(filePath) && (visualType === 'image' || visualType === 'video' || visualType === 'excalidraw' || visualType === 'scene3d');
  const pins = node['x-pi']?.pins ?? [];

  const handleNaturalDimensions = (nw: number, nh: number) => {
    if (!nw || !nh) return;
    setNaturalDims({ w: nw, h: nh });
    const fitKey = `${node.id}:${filePath}`;
    if (autoFittedRef.current === fitKey) return;
    autoFittedRef.current = fitKey;
    const nodeRatio = node.width / Math.max(1, node.height);
    const natRatio = nw / nh;
    if (Math.abs(nodeRatio - natRatio) / natRatio > 0.14) {
      data.callbacks.onAutoFitMediaSize?.(node.id, nw, nh);
    }
  };

  const uploadAccept = visualType === 'image'
    ? '.png,.jpg,.jpeg,.webp,.svg'
    : visualType === 'video'
      ? '.mp4,.webm'
      : visualType === 'audio'
        ? '.mp3,.wav'
        : undefined;

  const renderContent = () => {
    if (isGenerating) {
      return (
        <GeneratingShimmerCard
          prompt={node['x-pi']?.prompt}
          locale={data.locale}
          onCancel={() =>
            data.callbacks.onUpdateNode(node.id, (prev) => ({
              ...prev,
              'x-pi': { ...(prev['x-pi'] ?? {}), runState: 'idle' },
            }))
          }
        />
      );
    }

    if (visualType === 'image' && resolvedMediaUrl) {
      return (
        <img
          src={resolvedMediaUrl}
          alt={nodeDisplayName(node)}
          className="pc-media-bleed-el pc-media-img"
          draggable={false}
          onLoad={(e) => handleNaturalDimensions(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)}
          onError={onStreamError}
        />
      );
    }

    if (visualType === 'video' && asset?.url && !asset.missing) {
      return (
        <VideoLivePlayer
          url={asset.url}
          posterUrl={posterUrl}
          onLoadedDimensions={handleNaturalDimensions}
          onError={onStreamError}
        />
      );
    }

    if (visualType === 'audio' && asset?.url && !asset.missing) {
      return <AudioWavePlayer url={asset.url} onError={onStreamError} />;
    }

    if (posterUrl && (visualType === 'scene3d' || visualType === 'design' || visualType === 'video')) {
      return <img src={posterUrl} alt={nodeDisplayName(node)} className="pc-media-bleed-el pc-media-img" draggable={false} />;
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

    return (
      <EmptySlotCover
        visualType={visualType}
        locale={data.locale}
        onUpload={uploadAccept && data.callbacks.onUploadIntoNode ? () => data.callbacks.onUploadIntoNode?.(node.id, uploadAccept) : undefined}
      />
    );
  };

  const metaTag = naturalDims ? `${naturalDims.w}×${naturalDims.h}` : undefined;
  const pluginOpenChipLabel = visualType === 'excalidraw'
    ? (zh ? '打开手绘板' : 'Open Excalidraw')
    : visualType === 'scene3d'
      ? (zh ? '进入 3D 舞台' : 'Open 3D Stage')
      : visualType === 'sheet'
        ? (zh ? '打开表格' : 'Open Sheets')
        : (zh ? '打开 Docs' : 'Open Docs');

  return (
    <div
      className={cardClassName(node, selected, isFrameless ? `is-frameless is-kind-${visualType}` : `is-plugin-card is-kind-${visualType}`)}
      data-node-id={node.id}
      onDoubleClick={(e) => {
        if (data.touchEditActive) return;
        e.stopPropagation();
        if ((visualType === 'image' || visualType === 'video') && resolvedMediaUrl && data.callbacks.onPreviewMedia) {
          data.callbacks.onPreviewMedia(node, resolvedMediaUrl, visualType);
          return;
        }
        if (filePath && data.callbacks.onOpenResource) {
          data.callbacks.onOpenResource(node);
        }
      }}
    >
      <ExternalLabel node={node} iconKind={visualType} metaTag={metaTag} locale={data.locale} />
      <FloatingNodeActions
        data={data}
        node={node}
        visible={Boolean(selected && data.singleSelected && !data.isDraggingNode)}
        visualType={visualType}
        mediaUrl={resolvedMediaUrl}
      />
      <NodeParamDock
        node={node}
        kind={visualType}
        data={data}
        visible={Boolean(selected && data.singleSelected && !data.isDraggingNode && !isGenerating)}
      />
      <NodeResizer
        isVisible={selected}
        keepAspectRatio={keepRatio}
        minWidth={visualType === 'audio' ? 220 : isPluginStage ? 220 : 160}
        minHeight={visualType === 'audio' ? 54 : isPluginStage ? 130 : 100}
        lineStyle={RESIZER_LINE_STYLE}
        handleStyle={RESIZER_HANDLE_STYLE}
      />
      <NodePorts nodeId={node.id} locale={data.locale} />
      <div className="pc-node-surface nowheel">
        {renderContent()}

        {isPluginStage && !selected && node.width >= 240 && node.height >= 150 && filePath && data.callbacks.onOpenResource && !data.touchEditActive && (
          <button
            type="button"
            className="pc-stage-enter-pill nodrag nopan"
            onClick={(e) => {
              e.stopPropagation();
              data.callbacks.onOpenResource?.(node);
            }}
          >
            <span>{pluginOpenChipLabel}</span>
            <IconExternal size={11} />
          </button>
        )}

        {data.safeZoneActive && (visualType === 'image' || visualType === 'video') && <SafeZoneOverlay nodeId={node.id} />}
        <ProposalFooter node={node} callbacks={data.callbacks} locale={data.locale} />
      </div>

      {supportsTouchEdit && (
        <TouchPinsOverlay
          nodeId={node.id}
          pins={pins}
          active={Boolean(data.touchEditActive)}
          locale={data.locale}
          onAddPin={(xPct, yPct) => {
            const id = `pin-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 4)}`;
            data.callbacks.onUpdateNode(node.id, (prev) => ({
              ...prev,
              'x-pi': {
                ...(prev['x-pi'] ?? {}),
                pins: [...(prev['x-pi']?.pins ?? []), { id, xPct, yPct, note: '' }],
              },
            }));
            return id;
          }}
          onUpdatePinNote={(pinId, note) => {
            data.callbacks.onUpdateNode(node.id, (prev) => ({
              ...prev,
              'x-pi': {
                ...(prev['x-pi'] ?? {}),
                pins: (prev['x-pi']?.pins ?? []).map((p) => (p.id === pinId ? { ...p, note } : p)),
              },
            }));
          }}
          onDeletePin={(pinId) => {
            data.callbacks.onUpdateNode(node.id, (prev) => ({
              ...prev,
              'x-pi': {
                ...(prev['x-pi'] ?? {}),
                pins: (prev['x-pi']?.pins ?? []).filter((p) => p.id !== pinId),
              },
            }));
          }}
          onSendPinToAgent={(pin) => data.callbacks.onSendTouchPin?.(node.id, pin)}
        />
      )}
    </div>
  );
};

export const LinkCardNode: React.FC<NodeProps<CanvasFlowNode>> = ({ data, selected }) => {
  const node = data.canvasNode as CanvasLinkNode;
  return (
    <div className={cardClassName(node, selected, 'is-text-node')} data-node-id={node.id}>
      <ExternalLabel node={node} iconKind="link" locale={data.locale} />
      <FloatingNodeActions data={data} node={node} visible={Boolean(selected && data.singleSelected && !data.isDraggingNode)} />
      <NodeParamDock node={node} kind="link" data={data} visible={Boolean(selected && data.singleSelected && !data.isDraggingNode)} />
      <NodeResizer isVisible={selected} minWidth={180} minHeight={72} lineStyle={RESIZER_LINE_STYLE} handleStyle={RESIZER_HANDLE_STYLE} />
      <NodePorts nodeId={node.id} locale={data.locale} />
      <div className="pc-node-surface">
        <div className="pc-card-body">
          <div style={{ fontSize: 12.5, color: 'var(--pc-accent)', wordBreak: 'break-all' }}>{node.url}</div>
        </div>
      </div>
    </div>
  );
};

/** Lovart / Figma Architectural Artboard Frame (`group` node). */
export const GroupCardNode: React.FC<NodeProps<CanvasFlowNode>> = ({ data, selected }) => {
  const node = data.canvasNode as CanvasGroupNode;
  const accent = accentOf(node.color);
  const [label, setLabel] = useState(node.label ?? 'Artboard');

  useEffect(() => {
    setLabel(node.label ?? 'Artboard');
  }, [node.label]);

  return (
    <div
      className={`pc-artboard ${selected ? 'is-selected' : ''}`}
      data-node-id={node.id}
      style={selected ? { borderColor: accent } : undefined}
    >
      <NodeResizer isVisible={selected} minWidth={240} minHeight={160} lineStyle={RESIZER_LINE_STYLE} handleStyle={RESIZER_HANDLE_STYLE} />
      <NodePorts nodeId={node.id} locale={data.locale} showOrbs={false} />
      <div className="pc-artboard-label">
        <input
          className="pc-artboard-input nodrag"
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
        <span className="pc-artboard-size">{node.width} × {node.height}</span>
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
