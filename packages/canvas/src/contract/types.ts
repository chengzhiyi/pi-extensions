/**
 * Core JSON Canvas 1.0 + `x-pi` extension types and normalization for `@chengzhiyi/pi-canvas`.
 */

export const MAX_CANVAS_BYTES = 8 * 1024 * 1024;
export const MAX_NODES = 600;
export const MAX_EDGES = 1200;

export type CanvasSide = 'top' | 'right' | 'bottom' | 'left';
export type CanvasEndStyle = 'none' | 'arrow';
export type CanvasNodeType = 'text' | 'file' | 'link' | 'group';
export type PiCanvasNodeRole = 'step' | 'note' | 'script' | 'asset-ref' | 'shot' | 'code' | 'output';
export type PiCanvasRunState = 'idle' | 'queued' | 'running' | 'stale';
export type PiCanvasRunMode = 'agent' | 'job';
export type PiCanvasPinMode = 'latest' | 'pinned';
export type PiCanvasEdgeSemantic = 'reference' | 'flow' | 'derived';

export interface PiCanvasJobSpec {
  pluginId: string;
  action: string;
  params?: Record<string, unknown>;
}
export type MediaKind = 'image' | 'video' | 'audio' | 'markdown' | 'file';
export type PiCanvasGate = 1 | 2 | 3 | 4;
export type PiCanvasGateReviewStatus = 'pending' | 'pass' | 'revise';

export interface PiCanvasGateReview {
  status: PiCanvasGateReviewStatus;
  note?: string;
  durationSec?: number;
  caption?: string;
  audioRef?: string;
}

/** Strip optional `canvas:` panelAlias prefix before calling runtime actions. */
export function stripCanvasAliasPrefix(raw: string): string {
  return raw.trim().replace(/^canvas:/, '');
}

export interface PiCanvasProposal {
  kind: 'create' | 'update' | 'delete';
  proposedAt: number;
  summary: string;
  nextText?: string;
  nextFile?: string;
  nextUrl?: string;
  nextLabel?: string;
  nextTitle?: string;
  nextColor?: string;
}

export interface PiCanvasTouchPin {
  id: string;
  xPct: number;
  yPct: number;
  note: string;
}

export interface PiCanvasNodeMeta {
  title?: string;
  role?: PiCanvasNodeRole;
  locked?: boolean;
  origin?: 'human' | 'agent';
  prompt?: string;
  runState?: PiCanvasRunState;
  poster?: string;
  proposal?: PiCanvasProposal;
  /** Lovart-style Touch Edit visual coordinate pins on media/visual nodes. */
  pins?: PiCanvasTouchPin[];
  /** Explicit media kind for empty/unpopulated Image/Video/Audio creation nodes. */
  mediaKind?: 'image' | 'video' | 'audio';
  /** Generic workflow & asset orchestration fields (v2). */
  pluginHint?: string;
  runMode?: PiCanvasRunMode;
  jobSpec?: PiCanvasJobSpec;
  targetNode?: string;
  activeJobId?: string;
  assetId?: string;
  pinMode?: PiCanvasPinMode;
  pinnedSha256?: string;
  observedSha256?: string;
  upstreamDigest?: string;
  upstreamChangedWhileLocked?: boolean;
  templateMeta?: Record<string, unknown>;
  gate?: PiCanvasGate;
  gateReview?: PiCanvasGateReview;
  /** Unified 4-plugin production link fields (pi-docs <-> pi-canvas <-> pi-3d <-> pi-video). */
  shotId?: string;
  sceneId?: string;
  scene3dPath?: string;
  docRef?: string;
  lineIds?: string[];
  cameraId?: string;
}

export interface PiCanvasEdgeMeta {
  semantic?: PiCanvasEdgeSemantic;
}

export interface CanvasNodeBase {
  id: string;
  type: CanvasNodeType;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  'x-pi'?: PiCanvasNodeMeta;
}

export interface CanvasTextNode extends CanvasNodeBase {
  type: 'text';
  text: string;
}

export interface CanvasFileNode extends CanvasNodeBase {
  type: 'file';
  file: string;
  subpath?: string;
}

export interface CanvasLinkNode extends CanvasNodeBase {
  type: 'link';
  url: string;
}

export interface CanvasGroupNode extends CanvasNodeBase {
  type: 'group';
  label?: string;
  background?: string;
  backgroundStyle?: 'cover' | 'ratio' | 'repeat';
}

export type CanvasNode = CanvasTextNode | CanvasFileNode | CanvasLinkNode | CanvasGroupNode;

export interface CanvasEdge {
  id: string;
  fromNode: string;
  fromSide?: CanvasSide;
  fromEnd?: CanvasEndStyle;
  toNode: string;
  toSide?: CanvasSide;
  toEnd?: CanvasEndStyle;
  color?: string;
  label?: string;
  'x-pi'?: PiCanvasEdgeMeta;
}

export type PiCanvasTemplateName =
  | 'blank'
  | 'generic-pipeline'
  | 'story-excalidraw-3d-video'
  | 'research'
  | 'storyboard';

export interface CanvasDocument {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  'x-pi'?: {
    version: 1 | 2;
    title?: string;
    template?: PiCanvasTemplateName;
    requireConfirmNew?: boolean;
    assetManifestPath?: string;
    productionManifestPath?: string;
  };
}

export interface CanvasHistoryEntry {
  revision: number;
  summary: string;
  timestamp: number;
  document: CanvasDocument;
}

export interface CanvasDraft {
  id: string;
  title: string;
  revision: number;
  document: CanvasDocument;
  selection: string[];
  workspacePath: string | null;
  diskHash: string | null;
  savedRevision: number | null;
  updatedAt: number;
  history: CanvasHistoryEntry[];
}

export interface CanvasCheckpoint {
  focusedId: string | null;
  canvases: CanvasDraft[];
}

export class CanvasError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status = 400, code = 'canvas_error') {
    super(message);
    this.name = 'CanvasError';
    this.status = status;
    this.code = code;
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function finiteNumber(value: unknown, fallback: number, min = -100_000, max = 100_000): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.round(Math.min(max, Math.max(min, value)));
}

const VALID_SIDES = new Set<CanvasSide>(['top', 'right', 'bottom', 'left']);
const VALID_ENDS = new Set<CanvasEndStyle>(['none', 'arrow']);
const VALID_ROLES = new Set<PiCanvasNodeRole>(['step', 'note', 'script', 'asset-ref', 'shot', 'code', 'output']);
const VALID_RUN_STATES = new Set<PiCanvasRunState>(['idle', 'queued', 'running', 'stale']);
const VALID_RUN_MODES = new Set<PiCanvasRunMode>(['agent', 'job']);
const VALID_PIN_MODES = new Set<PiCanvasPinMode>(['latest', 'pinned']);
const VALID_TEMPLATES = new Set<PiCanvasTemplateName>(['blank', 'generic-pipeline', 'story-excalidraw-3d-video', 'research', 'storyboard']);
const VALID_SEMANTICS = new Set<PiCanvasEdgeSemantic>(['reference', 'flow', 'derived']);
const VALID_GATES = new Set<PiCanvasGate>([1, 2, 3, 4]);
const VALID_GATE_STATUSES = new Set<PiCanvasGateReviewStatus>(['pending', 'pass', 'revise']);

function normalizeAudioRef(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replaceAll('\\', '/').replace(/^\.?\/+/, '');
  if (!trimmed || trimmed.length > 1024 || trimmed.includes('..') || /[\x00-\x1f:]/.test(trimmed)) return undefined;
  return trimmed;
}

export function normalizeGateReview(raw: unknown): PiCanvasGateReview | undefined {
  if (!isRecord(raw)) return undefined;
  const status: PiCanvasGateReviewStatus =
    typeof raw.status === 'string' && VALID_GATE_STATUSES.has(raw.status as PiCanvasGateReviewStatus)
      ? (raw.status as PiCanvasGateReviewStatus)
      : 'pending';
  const note = typeof raw.note === 'string' && raw.note.trim() ? raw.note.trim().slice(0, 1000) : undefined;
  const durationSec =
    typeof raw.durationSec === 'number' && Number.isFinite(raw.durationSec) && raw.durationSec > 0
      ? Math.round(Math.min(600, Math.max(0.5, raw.durationSec)) * 10) / 10
      : undefined;
  const caption = typeof raw.caption === 'string' && raw.caption.trim() ? raw.caption.trim().slice(0, 2000) : undefined;
  const audioRef = normalizeAudioRef(raw.audioRef);

  const hasExplicitStatus = typeof raw.status === 'string' && VALID_GATE_STATUSES.has(raw.status as PiCanvasGateReviewStatus);
  if (!hasExplicitStatus && !note && durationSec === undefined && !caption && !audioRef) return undefined;

  return {
    status,
    ...(note ? { note } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(caption ? { caption } : {}),
    ...(audioRef ? { audioRef } : {}),
  };
}

export function classifyFileMediaKind(filePath: string): MediaKind {
  const lower = filePath.toLowerCase();
  if (/\.(png|jpg|jpeg|webp|svg)$/.test(lower)) return 'image';
  if (/\.(mp4|webm)$/.test(lower)) return 'video';
  if (/\.(mp3|wav)$/.test(lower)) return 'audio';
  if (/\.md$/.test(lower)) return 'markdown';
  return 'file';
}

export function sanitizeId(raw: unknown, fallbackPrefix = 'n'): string {
  if (typeof raw === 'string') {
    const cleaned = raw.trim().slice(0, 96);
    if (cleaned && /^[\w.:-]+$/.test(cleaned)) return cleaned;
  }
  return `${fallbackPrefix}-${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizeColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (/^[1-6]$/.test(trimmed)) return trimmed;
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
  return undefined;
}

function normalizeProposal(raw: unknown): PiCanvasProposal | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = raw.kind === 'create' || raw.kind === 'update' || raw.kind === 'delete' ? raw.kind : null;
  if (!kind) return undefined;
  return {
    kind,
    proposedAt: typeof raw.proposedAt === 'number' && Number.isFinite(raw.proposedAt) ? raw.proposedAt : Date.now(),
    summary: typeof raw.summary === 'string' ? raw.summary.slice(0, 400) : 'AI proposal',
    ...(typeof raw.nextText === 'string' ? { nextText: raw.nextText.slice(0, 64_000) } : {}),
    ...(typeof raw.nextFile === 'string' ? { nextFile: raw.nextFile.slice(0, 1024) } : {}),
    ...(typeof raw.nextUrl === 'string' ? { nextUrl: raw.nextUrl.slice(0, 2048) } : {}),
    ...(typeof raw.nextLabel === 'string' ? { nextLabel: raw.nextLabel.slice(0, 200) } : {}),
    ...(typeof raw.nextTitle === 'string' ? { nextTitle: raw.nextTitle.slice(0, 160) } : {}),
    ...(normalizeColor(raw.nextColor) ? { nextColor: normalizeColor(raw.nextColor) } : {}),
  };
}

function normalizeRelativeLinkPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replaceAll('\\', '/').replace(/^\.?\/+/, '');
  if (!trimmed || trimmed.length > 1024 || trimmed.includes('..') || /[\x00-\x1f]/.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeIdList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().slice(0, 120);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= 200) break;
  }
  return out.length ? out : undefined;
}

export function normalizeNodeMeta(raw: unknown): PiCanvasNodeMeta | undefined {
  if (!isRecord(raw)) return undefined;
  const meta: PiCanvasNodeMeta = {};
  if (typeof raw.title === 'string' && raw.title.trim()) meta.title = raw.title.trim().slice(0, 160);
  if (typeof raw.role === 'string' && VALID_ROLES.has(raw.role as PiCanvasNodeRole)) meta.role = raw.role as PiCanvasNodeRole;
  if (typeof raw.locked === 'boolean') meta.locked = raw.locked;
  if (raw.origin === 'human' || raw.origin === 'agent') meta.origin = raw.origin;
  if (typeof raw.prompt === 'string' && raw.prompt.trim()) meta.prompt = raw.prompt.slice(0, 4000);
  if (typeof raw.runState === 'string' && VALID_RUN_STATES.has(raw.runState as PiCanvasRunState)) meta.runState = raw.runState as PiCanvasRunState;
  if (typeof raw.poster === 'string' && raw.poster.trim()) meta.poster = raw.poster.trim().slice(0, 1024);
  if (raw.mediaKind === 'image' || raw.mediaKind === 'video' || raw.mediaKind === 'audio') meta.mediaKind = raw.mediaKind;
  if (typeof raw.pluginHint === 'string' && raw.pluginHint.trim()) meta.pluginHint = raw.pluginHint.trim().slice(0, 160);
  if (typeof raw.runMode === 'string' && VALID_RUN_MODES.has(raw.runMode as PiCanvasRunMode)) meta.runMode = raw.runMode as PiCanvasRunMode;
  if (isRecord(raw.jobSpec) && typeof raw.jobSpec.pluginId === 'string' && raw.jobSpec.pluginId.trim() && typeof raw.jobSpec.action === 'string' && raw.jobSpec.action.trim()) {
    meta.jobSpec = {
      pluginId: raw.jobSpec.pluginId.trim().slice(0, 160),
      action: raw.jobSpec.action.trim().slice(0, 80),
      ...(isRecord(raw.jobSpec.params) ? { params: raw.jobSpec.params } : {}),
    };
  }
  if (typeof raw.targetNode === 'string' && raw.targetNode.trim()) meta.targetNode = raw.targetNode.trim().slice(0, 128);
  if (typeof raw.activeJobId === 'string' && raw.activeJobId.trim()) meta.activeJobId = raw.activeJobId.trim().slice(0, 128);
  if (typeof raw.assetId === 'string' && raw.assetId.trim()) meta.assetId = raw.assetId.trim().slice(0, 160);
  if (typeof raw.pinMode === 'string' && VALID_PIN_MODES.has(raw.pinMode as PiCanvasPinMode)) meta.pinMode = raw.pinMode as PiCanvasPinMode;
  if (typeof raw.pinnedSha256 === 'string' && /^[a-f0-9]{64}$/.test(raw.pinnedSha256.trim())) meta.pinnedSha256 = raw.pinnedSha256.trim();
  if (typeof raw.observedSha256 === 'string' && raw.observedSha256.trim()) meta.observedSha256 = raw.observedSha256.trim().slice(0, 128);
  if (typeof raw.upstreamDigest === 'string' && raw.upstreamDigest.trim()) meta.upstreamDigest = raw.upstreamDigest.trim().slice(0, 128);
  if (typeof raw.upstreamChangedWhileLocked === 'boolean') meta.upstreamChangedWhileLocked = raw.upstreamChangedWhileLocked;
  if (isRecord(raw.templateMeta)) meta.templateMeta = raw.templateMeta;
  const proposal = normalizeProposal(raw.proposal);
  if (proposal) meta.proposal = proposal;
  if (Array.isArray(raw.pins)) {
    const pins: PiCanvasTouchPin[] = [];
    for (const item of raw.pins) {
      if (!isRecord(item)) continue;
      const xPct = typeof item.xPct === 'number' && Number.isFinite(item.xPct) ? Math.min(99, Math.max(1, Math.round(item.xPct * 10) / 10)) : null;
      const yPct = typeof item.yPct === 'number' && Number.isFinite(item.yPct) ? Math.min(99, Math.max(1, Math.round(item.yPct * 10) / 10)) : null;
      if (xPct === null || yPct === null) continue;
      pins.push({
        id: sanitizeId(item.id, 'pin'),
        xPct,
        yPct,
        note: typeof item.note === 'string' ? item.note.trim().slice(0, 600) : '',
      });
      if (pins.length >= 24) break;
    }
    if (pins.length) meta.pins = pins;
  }
  if (typeof raw.gate === 'number' && VALID_GATES.has(raw.gate as PiCanvasGate)) meta.gate = raw.gate as PiCanvasGate;
  const gateReview = normalizeGateReview(raw.gateReview);
  if (gateReview) meta.gateReview = gateReview;
  if (typeof raw.shotId === 'string' && raw.shotId.trim()) meta.shotId = raw.shotId.trim().slice(0, 120);
  if (typeof raw.sceneId === 'string' && raw.sceneId.trim()) meta.sceneId = raw.sceneId.trim().slice(0, 120);
  const scene3dPath = normalizeRelativeLinkPath(raw.scene3dPath);
  if (scene3dPath) meta.scene3dPath = scene3dPath;
  if (typeof raw.docRef === 'string' && raw.docRef.trim()) meta.docRef = raw.docRef.trim().slice(0, 256);
  const lineIds = normalizeIdList(raw.lineIds);
  if (lineIds) meta.lineIds = lineIds;
  if (typeof raw.cameraId === 'string' && raw.cameraId.trim()) meta.cameraId = raw.cameraId.trim().slice(0, 120);
  return Object.keys(meta).length ? meta : undefined;
}

export function normalizeNode(raw: unknown, fallbackIndex = 0): CanvasNode {
  if (!isRecord(raw)) throw new CanvasError(`Node at index ${fallbackIndex} must be an object`, 400, 'invalid_canvas');
  const id = sanitizeId(raw.id, `node-${fallbackIndex + 1}`);
  const type = raw.type === 'text' || raw.type === 'file' || raw.type === 'link' || raw.type === 'group' ? raw.type : 'text';
  const defaultW = type === 'group' ? 420 : 280;
  const defaultH = type === 'group' ? 320 : 170;
  const base: CanvasNodeBase = {
    id,
    type,
    x: finiteNumber(raw.x, fallbackIndex * 40),
    y: finiteNumber(raw.y, fallbackIndex * 40),
    width: finiteNumber(raw.width, defaultW, 140, 4000),
    height: finiteNumber(raw.height, defaultH, 54, 4000),
    ...(normalizeColor(raw.color) ? { color: normalizeColor(raw.color) } : {}),
  };
  const meta = normalizeNodeMeta(raw['x-pi']);
  if (meta) base['x-pi'] = meta;

  if (type === 'file') {
    const file = typeof raw.file === 'string' ? raw.file.trim().slice(0, 1024) : '';
    return {
      ...base,
      type: 'file',
      file,
      ...(typeof raw.subpath === 'string' && raw.subpath.trim() ? { subpath: raw.subpath.trim().slice(0, 256) } : {}),
    };
  }
  if (type === 'link') {
    const url = typeof raw.url === 'string' ? raw.url.trim().slice(0, 2048) : '';
    return { ...base, type: 'link', url };
  }
  if (type === 'group') {
    const bgStyle = raw.backgroundStyle === 'cover' || raw.backgroundStyle === 'ratio' || raw.backgroundStyle === 'repeat'
      ? raw.backgroundStyle
      : undefined;
    return {
      ...base,
      type: 'group',
      ...(typeof raw.label === 'string' ? { label: raw.label.slice(0, 160) } : {}),
      ...(typeof raw.background === 'string' && raw.background.trim() ? { background: raw.background.trim().slice(0, 1024) } : {}),
      ...(bgStyle ? { backgroundStyle: bgStyle } : {}),
    };
  }
  return {
    ...base,
    type: 'text',
    text: typeof raw.text === 'string' ? raw.text.slice(0, 64_000) : '',
  };
}

export function normalizeEdge(raw: unknown, nodeIds: Set<string>, fallbackIndex = 0): CanvasEdge | null {
  if (!isRecord(raw)) return null;
  const fromNode = typeof raw.fromNode === 'string' ? raw.fromNode.trim() : '';
  const toNode = typeof raw.toNode === 'string' ? raw.toNode.trim() : '';
  if (!fromNode || !toNode || fromNode === toNode || !nodeIds.has(fromNode) || !nodeIds.has(toNode)) return null;
  const edge: CanvasEdge = {
    id: sanitizeId(raw.id, `edge-${fallbackIndex + 1}`),
    fromNode,
    toNode,
  };
  if (typeof raw.fromSide === 'string' && VALID_SIDES.has(raw.fromSide as CanvasSide)) edge.fromSide = raw.fromSide as CanvasSide;
  if (typeof raw.toSide === 'string' && VALID_SIDES.has(raw.toSide as CanvasSide)) edge.toSide = raw.toSide as CanvasSide;
  if (typeof raw.fromEnd === 'string' && VALID_ENDS.has(raw.fromEnd as CanvasEndStyle)) edge.fromEnd = raw.fromEnd as CanvasEndStyle;
  if (typeof raw.toEnd === 'string' && VALID_ENDS.has(raw.toEnd as CanvasEndStyle)) edge.toEnd = raw.toEnd as CanvasEndStyle;
  const color = normalizeColor(raw.color);
  if (color) edge.color = color;
  if (typeof raw.label === 'string' && raw.label.trim()) edge.label = raw.label.trim().slice(0, 120);
  if (isRecord(raw['x-pi']) && typeof raw['x-pi'].semantic === 'string' && VALID_SEMANTICS.has(raw['x-pi'].semantic as PiCanvasEdgeSemantic)) {
    edge['x-pi'] = { semantic: raw['x-pi'].semantic as PiCanvasEdgeSemantic };
  }
  return edge;
}

export function normalizeCanvas(raw: unknown): CanvasDocument {
  if (!isRecord(raw)) return { nodes: [], edges: [] };
  const rawNodes = Array.isArray(raw.nodes) ? raw.nodes.slice(0, MAX_NODES) : [];
  const seenNodes = new Set<string>();
  const nodes: CanvasNode[] = [];
  for (let i = 0; i < rawNodes.length; i += 1) {
    const node = normalizeNode(rawNodes[i], i);
    if (seenNodes.has(node.id)) continue;
    seenNodes.add(node.id);
    nodes.push(node);
  }
  const rawEdges = Array.isArray(raw.edges) ? raw.edges.slice(0, MAX_EDGES) : [];
  const seenEdges = new Set<string>();
  const edges: CanvasEdge[] = [];
  for (let i = 0; i < rawEdges.length; i += 1) {
    const edge = normalizeEdge(rawEdges[i], seenNodes, i);
    if (!edge || seenEdges.has(edge.id)) continue;
    seenEdges.add(edge.id);
    edges.push(edge);
  }
  const doc: CanvasDocument = { nodes, edges };
  if (isRecord(raw['x-pi'])) {
    const rawTpl = typeof raw['x-pi'].template === 'string' && VALID_TEMPLATES.has(raw['x-pi'].template as PiCanvasTemplateName)
      ? (raw['x-pi'].template as PiCanvasTemplateName)
      : undefined;
    const version = raw['x-pi'].version === 2 ? 2 : 1;
    const assetManifestPath = normalizeRelativeLinkPath(raw['x-pi'].assetManifestPath);
    const productionManifestPath = normalizeRelativeLinkPath(raw['x-pi'].productionManifestPath);
    doc['x-pi'] = {
      version,
      ...(typeof raw['x-pi'].title === 'string' && raw['x-pi'].title.trim() ? { title: raw['x-pi'].title.trim().slice(0, 160) } : {}),
      ...(rawTpl ? { template: rawTpl } : {}),
      ...(typeof raw['x-pi'].requireConfirmNew === 'boolean' ? { requireConfirmNew: raw['x-pi'].requireConfirmNew } : {}),
      ...(assetManifestPath ? { assetManifestPath } : {}),
      ...(productionManifestPath ? { productionManifestPath } : {}),
    };
  }
  return doc;
}

/**
 * Serialize as clean JSON Canvas 1.0 JSON (preserves `x-pi` extensions while remaining 100% readable by Obsidian).
 */
export function toJsonCanvasString(doc: CanvasDocument): string {
  return `${JSON.stringify(normalizeCanvas(doc), null, 2)}\n`;
}

export function nodeDisplayName(node: CanvasNode): string {
  const title = node['x-pi']?.title;
  if (title) return title;
  if (node.type === 'group') return node.label || 'Group';
  if (node.type === 'file') return node.file.split('/').pop() || node.file || 'File';
  if (node.type === 'link') return node.url || 'Link';
  const firstLine = node.text.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean);
  return (firstLine || node.id).slice(0, 48);
}

export function cloneDocument(doc: CanvasDocument): CanvasDocument {
  return JSON.parse(JSON.stringify(doc)) as CanvasDocument;
}
