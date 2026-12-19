/**
 * Graph operations for `@chengzhiyi/pi-canvas`:
 * - Upstream dependency traversal (for Agent rerun context)
 * - Downstream stale propagation
 * - Deterministic layered auto-layout (respecting human-locked coordinates)
 * - Ordered media sequence extraction (for `pi-video` handoff)
 */
import {
  computeChangeImpact,
  normalizeProductionManifest,
  type ProductionAudioLink,
  type ProductionChangeImpact,
  type ProductionLineLink,
  type ProductionManifest,
  type ProductionSceneLink,
  type ProductionShotLink,
} from '@chengzhiyi/pi-web-protocol';
import {
  classifyFileMediaKind,
  cloneDocument,
  nodeDisplayName,
  type CanvasDocument,
  type CanvasEdge,
  type CanvasNode,
  type MediaKind,
  type PiCanvasGate,
  type PiCanvasGateReviewStatus,
} from './types.ts';

export interface UpstreamItem {
  nodeId: string;
  depth: number;
  title: string;
  type: CanvasNode['type'];
  role?: string;
  locked: boolean;
  edgeLabel?: string;
  semantic?: string;
  text?: string;
  file?: string;
  mediaKind?: MediaKind;
  url?: string;
}

/**
 * BFS upstream traversal from `targetNodeId` following incoming edges (`toNode === current`).
 */
export function getUpstreamContext(doc: CanvasDocument, targetNodeId: string, maxDepth = 4): UpstreamItem[] {
  const nodeMap = new Map(doc.nodes.map((n) => [n.id, n]));
  if (!nodeMap.has(targetNodeId)) return [];

  const incoming = new Map<string, CanvasEdge[]>();
  for (const edge of doc.edges) {
    const list = incoming.get(edge.toNode) ?? [];
    list.push(edge);
    incoming.set(edge.toNode, list);
  }

  const visited = new Set<string>([targetNodeId]);
  const queue: Array<{ id: string; depth: number; edge?: CanvasEdge }> = [{ id: targetNodeId, depth: 0 }];
  const items: UpstreamItem[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    for (const edge of incoming.get(current.id) ?? []) {
      if (visited.has(edge.fromNode)) continue;
      visited.add(edge.fromNode);
      const source = nodeMap.get(edge.fromNode);
      if (!source || source.type === 'group') continue;
      items.push({
        nodeId: source.id,
        depth: current.depth + 1,
        title: nodeDisplayName(source),
        type: source.type,
        role: source['x-pi']?.role,
        locked: !!source['x-pi']?.locked,
        ...(edge.label ? { edgeLabel: edge.label } : {}),
        ...(edge['x-pi']?.semantic ? { semantic: edge['x-pi'].semantic } : {}),
        ...(source.type === 'text' ? { text: source.text } : {}),
        ...(source.type === 'file' ? { file: source.file, mediaKind: classifyFileMediaKind(source.file) } : {}),
        ...(source.type === 'link' ? { url: source.url } : {}),
      });
      queue.push({ id: source.id, depth: current.depth + 1, edge });
    }
  }
  return items;
}

/**
 * Mark direct & transitive downstream nodes of `changedNodeIds` as `runState: "stale"`,
 * excluding nodes that were themselves updated in the same operation or are groups.
 */
export function markDownstreamStale(doc: CanvasDocument, changedNodeIds: Iterable<string>): string[] {
  const changed = new Set(changedNodeIds);
  if (!changed.size) return [];

  const outgoing = new Map<string, CanvasEdge[]>();
  for (const edge of doc.edges) {
    const list = outgoing.get(edge.fromNode) ?? [];
    list.push(edge);
    outgoing.set(edge.fromNode, list);
  }

  const nodeMap = new Map(doc.nodes.map((n) => [n.id, n]));
  const visited = new Set<string>(changed);
  const queue = [...changed];
  const marked: string[] = [];

  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const edge of outgoing.get(cur) ?? []) {
      if (visited.has(edge.toNode)) continue;
      visited.add(edge.toNode);
      const target = nodeMap.get(edge.toNode);
      if (!target || target.type === 'group') continue;
      target['x-pi'] = { ...(target['x-pi'] ?? {}), runState: 'stale' };
      marked.push(target.id);
      queue.push(target.id);
    }
  }
  return marked;
}

export interface AutoLayoutOptions {
  direction?: 'LR' | 'TB';
  gapX?: number;
  gapY?: number;
  respectLocked?: boolean;
}

/**
 * Deterministic topological layered layout for non-group nodes.
 * - Human-locked nodes keep their exact coordinates when `respectLocked !== false`.
 * - Disconnected nodes are neatly placed in columns without overlapping.
 * - Groups are softly resized if they already wrap member nodes.
 */
export function autoLayoutCanvas(doc: CanvasDocument, options: AutoLayoutOptions = {}): { document: CanvasDocument; movedIds: string[] } {
  const next = cloneDocument(doc);
  const direction = options.direction ?? 'LR';
  const gapX = options.gapX ?? 90;
  const gapY = options.gapY ?? 56;
  const respectLocked = options.respectLocked !== false;

  const contentNodes = next.nodes.filter((n) => n.type !== 'group');
  if (!contentNodes.length) return { document: next, movedIds: [] };

  const nodeMap = new Map(contentNodes.map((n) => [n.id, n]));
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of contentNodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
  }
  for (const e of next.edges) {
    if (!nodeMap.has(e.fromNode) || !nodeMap.has(e.toNode)) continue;
    outgoing.get(e.fromNode)!.push(e.toNode);
    inDegree.set(e.toNode, (inDegree.get(e.toNode) ?? 0) + 1);
  }

  // Assign topological rank (longest path from roots, cycle-safe)
  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const n of contentNodes) {
    if ((inDegree.get(n.id) ?? 0) === 0) {
      rank.set(n.id, 0);
      queue.push(n.id);
    }
  }
  // If all nodes are in cycles, seed deterministically
  if (queue.length === 0) {
    const first = contentNodes[0]!;
    rank.set(first.id, 0);
    queue.push(first.id);
  }

  const processed = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (processed.has(cur)) continue;
    processed.add(cur);
    const curRank = rank.get(cur) ?? 0;
    for (const target of outgoing.get(cur) ?? []) {
      const nextRank = Math.max(rank.get(target) ?? 0, curRank + 1);
      rank.set(target, Math.min(nextRank, 20));
      const deg = (inDegree.get(target) ?? 1) - 1;
      inDegree.set(target, deg);
      if (deg <= 0 && !processed.has(target)) queue.push(target);
    }
  }
  for (const n of contentNodes) {
    if (!rank.has(n.id)) rank.set(n.id, 0);
  }

  const layers = new Map<number, CanvasNode[]>();
  for (const n of contentNodes) {
    const r = rank.get(n.id) ?? 0;
    const bucket = layers.get(r) ?? [];
    bucket.push(n);
    layers.set(r, bucket);
  }

  const movedIds: string[] = [];
  const sortedRanks = [...layers.keys()].sort((a, b) => a - b);
  let primaryCursor = 60;

  for (const r of sortedRanks) {
    const bucket = layers.get(r)!;
    // Preserve relative order by original y/x so layout feels stable
    bucket.sort((a, b) => (direction === 'LR' ? a.y - b.y || a.x - b.x : a.x - b.x || a.y - b.y));
    let secondaryCursor = 60;
    let maxPrimary = 0;

    for (const node of bucket) {
      const locked = respectLocked && !!node['x-pi']?.locked;
      if (!locked) {
        const targetX = direction === 'LR' ? primaryCursor : secondaryCursor;
        const targetY = direction === 'LR' ? secondaryCursor : primaryCursor;
        if (node.x !== targetX || node.y !== targetY) {
          node.x = Math.round(targetX);
          node.y = Math.round(targetY);
          movedIds.push(node.id);
        }
      }
      if (direction === 'LR') {
        maxPrimary = Math.max(maxPrimary, node.width);
        secondaryCursor += node.height + gapY;
      } else {
        maxPrimary = Math.max(maxPrimary, node.height);
        secondaryCursor += node.width + gapX;
      }
    }
    primaryCursor += maxPrimary + (direction === 'LR' ? gapX : gapY);
  }

  // Re-normalize edge handle directions for cleaner flow
  for (const edge of next.edges) {
    const from = nodeMap.get(edge.fromNode);
    const to = nodeMap.get(edge.toNode);
    if (!from || !to) continue;
    const dx = to.x + to.width / 2 - (from.x + from.width / 2);
    const dy = to.y + to.height / 2 - (from.y + from.height / 2);
    if (Math.abs(dx) >= Math.abs(dy)) {
      edge.fromSide = dx >= 0 ? 'right' : 'left';
      edge.toSide = dx >= 0 ? 'left' : 'right';
    } else {
      edge.fromSide = dy >= 0 ? 'bottom' : 'top';
      edge.toSide = dy >= 0 ? 'top' : 'bottom';
    }
  }

  return { document: next, movedIds };
}

export interface OrderedMediaAsset {
  nodeId: string;
  title: string;
  file: string;
  mediaKind: 'image' | 'video' | 'audio';
  prompt?: string;
  durationSec?: number;
  caption?: string;
  audioRef?: string;
  reviewStatus?: PiCanvasGateReviewStatus;
}

/**
 * Extract selected (or all) media file nodes ordered along `flow` edges, falling back to left-to-right reading order.
 */
export function extractOrderedMediaForVideo(doc: CanvasDocument, selectedIds?: readonly string[]): OrderedMediaAsset[] {
  const filter = selectedIds && selectedIds.length > 0 ? new Set(selectedIds) : null;
  const mediaNodes = doc.nodes.filter((n): n is Extract<CanvasNode, { type: 'file' }> => {
    if (n.type !== 'file' || !n.file) return false;
    if (filter && !filter.has(n.id)) return false;
    const kind = classifyFileMediaKind(n.file);
    return kind === 'image' || kind === 'video' || kind === 'audio';
  });

  if (mediaNodes.length === 0) return [];
  const ordered = sortNodesAlongFlow(mediaNodes, doc.edges);

  return ordered.map((n) => ({
    nodeId: n.id,
    title: nodeDisplayName(n),
    file: n.file,
    mediaKind: classifyFileMediaKind(n.file) as 'image' | 'video' | 'audio',
    ...(n['x-pi']?.prompt ? { prompt: n['x-pi'].prompt } : {}),
    ...(n['x-pi']?.gateReview?.durationSec !== undefined ? { durationSec: n['x-pi'].gateReview.durationSec } : {}),
    ...(n['x-pi']?.gateReview?.caption ? { caption: n['x-pi'].gateReview.caption } : {}),
    ...(n['x-pi']?.gateReview?.audioRef ? { audioRef: n['x-pi'].gateReview.audioRef } : {}),
    ...(n['x-pi']?.gateReview?.status ? { reviewStatus: n['x-pi'].gateReview.status } : {}),
  }));
}

/**
 * Topologically order a subset of nodes along `flow` edges (or any direct edge between members),
 * breaking ties deterministically by left-to-right, top-to-bottom spatial coordinates.
 */
export function sortNodesAlongFlow<T extends CanvasNode>(nodes: readonly T[], edges: readonly CanvasEdge[]): T[] {
  if (nodes.length <= 1) return [...nodes];
  const ids = new Set(nodes.map((n) => n.id));
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const inDeg = new Map<string, number>();
  const out = new Map<string, string[]>();
  for (const n of nodes) {
    inDeg.set(n.id, 0);
    out.set(n.id, []);
  }

  const flowEdges = edges.filter(
    (e) => ids.has(e.fromNode) && ids.has(e.toNode) && (!e['x-pi']?.semantic || e['x-pi'].semantic === 'flow'),
  );
  const activeEdges = flowEdges.length > 0 ? flowEdges : edges.filter((e) => ids.has(e.fromNode) && ids.has(e.toNode));

  for (const e of activeEdges) {
    out.get(e.fromNode)!.push(e.toNode);
    inDeg.set(e.toNode, (inDeg.get(e.toNode) ?? 0) + 1);
  }

  const ordered: T[] = [];
  const visited = new Set<string>();
  const ready = nodes.filter((n) => (inDeg.get(n.id) ?? 0) === 0).sort((a, b) => a.x - b.x || a.y - b.y);

  while (ready.length > 0) {
    const cur = ready.shift()!;
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    ordered.push(cur);
    for (const nextId of out.get(cur.id) ?? []) {
      const deg = (inDeg.get(nextId) ?? 1) - 1;
      inDeg.set(nextId, deg);
      if (deg <= 0 && !visited.has(nextId)) {
        const node = nodeMap.get(nextId);
        if (node) {
          ready.push(node);
          ready.sort((a, b) => a.x - b.x || a.y - b.y);
        }
      }
    }
  }
  for (const n of [...nodes].sort((a, b) => a.x - b.x || a.y - b.y)) {
    if (!visited.has(n.id)) ordered.push(n);
  }
  return ordered;
}

export const GATE1_LINE_BUDGET = 150;
export const GATE1_BYTE_BUDGET = 6 * 1024;

export interface Gate1BudgetStatus {
  lines: number;
  bytes: number;
  maxLines: number;
  maxBytes: number;
  exceeded: boolean;
  nodeIds: string[];
}

export interface GateBucketCounts {
  total: number;
  pass: number;
  revise: number;
  pending: number;
}

export interface FourGateSummary {
  hasStoryboardGates: boolean;
  gates: Record<PiCanvasGate, GateBucketCounts>;
  totalRevise: number;
  gate1Budget: Gate1BudgetStatus;
}

export function inferNodeGate(node: CanvasNode): PiCanvasGate | null {
  if (node.type === 'group') return null;
  if (node['x-pi']?.gate) return node['x-pi'].gate;
  const role = node['x-pi']?.role;
  if (role === 'script' || role === 'asset-ref') return 1;
  if (role === 'shot') return 2;
  if (role === 'output') return 4;
  if (node.type === 'file' && node.file) {
    const kind = classifyFileMediaKind(node.file);
    if (kind === 'image' || kind === 'video') return 2;
    if (kind === 'audio') return 3;
  }
  if (node['x-pi']?.gateReview) return 2;
  return null;
}

export function computeGate1Budget(doc: CanvasDocument): Gate1BudgetStatus {
  const scriptNodes = doc.nodes.filter(
    (n): n is Extract<CanvasNode, { type: 'text' }> =>
      n.type === 'text' && (n['x-pi']?.role === 'script' || (n['x-pi']?.gate === 1 && n['x-pi']?.role !== 'asset-ref')),
  );
  const targets =
    scriptNodes.length > 0
      ? scriptNodes
      : doc.nodes.filter((n): n is Extract<CanvasNode, { type: 'text' }> => n.type === 'text' && n['x-pi']?.gate === 1);

  const encoder = new TextEncoder();
  let lines = 0;
  let bytes = 0;
  for (const node of targets) {
    const text = node.text || '';
    if (text.length > 0) {
      lines += text.split(/\r?\n/).length;
      bytes += encoder.encode(text).length;
    }
  }
  return {
    lines,
    bytes,
    maxLines: GATE1_LINE_BUDGET,
    maxBytes: GATE1_BYTE_BUDGET,
    exceeded: lines > GATE1_LINE_BUDGET || bytes > GATE1_BYTE_BUDGET,
    nodeIds: targets.map((n) => n.id),
  };
}

export function computeFourGateSummary(doc: CanvasDocument): FourGateSummary {
  const empty = (): GateBucketCounts => ({ total: 0, pass: 0, revise: 0, pending: 0 });
  const gates: Record<PiCanvasGate, GateBucketCounts> = {
    1: empty(),
    2: empty(),
    3: empty(),
    4: empty(),
  };

  let totalRevise = 0;
  let detectedGateNodes = 0;

  for (const node of doc.nodes) {
    const gate = inferNodeGate(node);
    if (!gate) continue;
    detectedGateNodes += 1;
    const bucket = gates[gate];
    bucket.total += 1;
    const status = node['x-pi']?.gateReview?.status ?? 'pending';
    bucket[status] += 1;
    if (status === 'revise') totalRevise += 1;
  }

  const hasStoryboardGates =
    doc['x-pi']?.template === 'storyboard' ||
    detectedGateNodes > 0;

  return {
    hasStoryboardGates,
    gates,
    totalRevise,
    gate1Budget: computeGate1Budget(doc),
  };
}

export interface AnimaticFrame {
  nodeId: string;
  index: number;
  title: string;
  type: CanvasNode['type'];
  durationSec: number;
  caption: string;
  file?: string;
  mediaKind?: MediaKind;
  text?: string;
  audioRef?: string;
  status: PiCanvasGateReviewStatus;
  note?: string;
}

function defaultCaptionFromNode(node: CanvasNode): string {
  if (node['x-pi']?.gateReview?.caption) return node['x-pi'].gateReview.caption;
  if (node.type === 'text') {
    const lines = node.text
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*]\s*/, '').trim())
      .filter(Boolean);
    return (lines[1] || lines[0] || nodeDisplayName(node)).slice(0, 220);
  }
  if (node['x-pi']?.prompt) return node['x-pi'].prompt.slice(0, 220);
  return nodeDisplayName(node);
}

/**
 * Extract ordered storyboard frames for Gate 3 Animatic playback along `flow` edges,
 * falling back to left-to-right spatial order.
 */
export function extractAnimaticFrames(doc: CanvasDocument): AnimaticFrame[] {
  const candidates = doc.nodes.filter((n) => {
    if (n.type === 'group') return false;
    const meta = n['x-pi'];
    if (meta?.role === 'shot') return true;
    if (meta?.gate === 2 || meta?.gate === 3) return true;
    if (meta?.gateReview?.durationSec !== undefined || meta?.gateReview?.caption) return true;
    if (n.type === 'file' && n.file && meta?.role !== 'asset-ref') {
      const kind = classifyFileMediaKind(n.file);
      return kind === 'image' || kind === 'video';
    }
    return false;
  });

  const ordered = sortNodesAlongFlow(candidates, doc.edges);
  return ordered.map((n, index) => {
    const file = n.type === 'file' ? n.file : n['x-pi']?.poster;
    const mediaKind = file ? classifyFileMediaKind(file) : undefined;
    return {
      nodeId: n.id,
      index,
      title: nodeDisplayName(n),
      type: n.type,
      durationSec: n['x-pi']?.gateReview?.durationSec ?? 3,
      caption: defaultCaptionFromNode(n),
      ...(file ? { file, mediaKind } : {}),
      ...(n.type === 'text' ? { text: n.text } : {}),
      ...(n['x-pi']?.gateReview?.audioRef ? { audioRef: n['x-pi'].gateReview.audioRef } : {}),
      status: n['x-pi']?.gateReview?.status ?? 'pending',
      ...(n['x-pi']?.gateReview?.note ? { note: n['x-pi'].gateReview.note } : {}),
    };
  });
}

export interface ReviseNoteItem {
  nodeId: string;
  title: string;
  gate: PiCanvasGate | null;
  note: string;
  file?: string;
  upstreamIds: string[];
  upstreamTitles: string[];
}

export function collectReviseNotes(doc: CanvasDocument): ReviseNoteItem[] {
  const items: ReviseNoteItem[] = [];
  for (const node of doc.nodes) {
    if (node.type === 'group') continue;
    if (node['x-pi']?.gateReview?.status !== 'revise') continue;
    const upstream = getUpstreamContext(doc, node.id);
    items.push({
      nodeId: node.id,
      title: nodeDisplayName(node),
      gate: inferNodeGate(node),
      note: node['x-pi']?.gateReview?.note?.trim() || '',
      ...(node.type === 'file' && node.file ? { file: node.file } : {}),
      upstreamIds: upstream.map((u) => u.nodeId),
      upstreamTitles: upstream.map((u) => u.title),
    });
  }
  return items;
}

export function formatReviseNotesPrompt(
  canvasTitle: string,
  canvasId: string,
  items: readonly ReviseNoteItem[],
  locale: 'zh' | 'en' = 'zh',
): string {
  const zh = locale === 'zh';
  const header = zh
    ? `请根据画布「${canvasTitle}」(canvasId: \`${canvasId}\`) 的审片意见，依次修改以下 ${items.length} 张标记为 Revise 的卡片，并通过 \`canvas_patch\` 回填（请先调用 \`canvas_read(canvasId="${canvasId}", nodeId=..., includeUpstream=true)\` 读取上游锁定参考，切勿覆盖锁定节点）：`
    : `Please revise the following ${items.length} card(s) marked Revise in canvas "${canvasTitle}" (canvasId: \`${canvasId}\`) and write updates back via \`canvas_patch\` (call \`canvas_read(canvasId="${canvasId}", nodeId=..., includeUpstream=true)\` first and do not overwrite locked nodes):`;

  const lines = items.map((item, idx) => {
    const gateLabel = item.gate ? `Gate ${item.gate}` : 'Card';
    const noteText = item.note || (zh ? '（未填写具体修改说明，请结合上游依赖优化）' : '(no explicit note; refine against upstream context)');
    const upstreamPart =
      item.upstreamIds.length > 0
        ? zh
          ? ` | 上游依赖: ${item.upstreamIds.map((id) => `\`${id}\``).join(', ')}`
          : ` | Upstream: ${item.upstreamIds.map((id) => `\`${id}\``).join(', ')}`
        : '';
    const filePart = item.file ? ` | file: \`${item.file}\`` : '';
    return `${idx + 1}. [${gateLabel}] **${item.title}** (\`nodeId: ${item.nodeId}\`${filePart}${upstreamPart})\n   - ${zh ? '修改意见' : 'Revision note'}: ${noteText}`;
  });

  return `${header}\n\n${lines.join('\n')}`;
}

export interface VideoHandoffShot {
  order: number;
  nodeId: string;
  title: string;
  file: string | null;
  mediaKind: MediaKind | 'text';
  durationSec: number;
  caption: string;
  audioRef: string | null;
  reviewStatus: PiCanvasGateReviewStatus;
  safeZoneChecked: boolean;
  shotId?: string;
  sceneId?: string;
  scene3dPath?: string;
  docRef?: string;
  lineIds?: string[];
  cameraId?: string;
}

export function buildVideoHandoffSummary(
  doc: CanvasDocument,
  options: {
    title: string;
    canvasId: string;
    selectedIds?: readonly string[];
    safeZoneCheckedIds?: ReadonlySet<string>;
    locale?: 'zh' | 'en';
  },
): { shots: VideoHandoffShot[]; totalDurationSec: number; prompt: string } {
  const filter = options.selectedIds && options.selectedIds.length > 0 ? new Set(options.selectedIds) : null;
  const nodeById = new Map(doc.nodes.map((n) => [n.id, n]));
  const metaLinksOf = (nodeId: string) => {
    const meta = nodeById.get(nodeId)?.['x-pi'];
    return {
      ...(meta?.shotId ? { shotId: meta.shotId } : {}),
      ...(meta?.sceneId ? { sceneId: meta.sceneId } : {}),
      ...(meta?.scene3dPath ? { scene3dPath: meta.scene3dPath } : {}),
      ...(meta?.docRef ? { docRef: meta.docRef } : {}),
      ...(meta?.lineIds?.length ? { lineIds: meta.lineIds } : {}),
      ...(meta?.cameraId ? { cameraId: meta.cameraId } : {}),
    };
  };
  const mediaAssets = extractOrderedMediaForVideo(doc, options.selectedIds);
  const animaticFrames = extractAnimaticFrames(doc).filter((f) => !filter || filter.has(f.nodeId));

  let shots: VideoHandoffShot[];
  if (mediaAssets.length > 0) {
    const frameById = new Map(animaticFrames.map((f) => [f.nodeId, f]));
    shots = mediaAssets.map((m, idx) => {
      const frame = frameById.get(m.nodeId);
      return {
        order: idx + 1,
        nodeId: m.nodeId,
        title: m.title,
        file: m.file,
        mediaKind: m.mediaKind,
        durationSec: m.durationSec ?? frame?.durationSec ?? 3,
        caption: m.caption ?? frame?.caption ?? m.title,
        audioRef: m.audioRef ?? frame?.audioRef ?? null,
        reviewStatus: m.reviewStatus ?? frame?.status ?? 'pending',
        safeZoneChecked: Boolean(options.safeZoneCheckedIds?.has(m.nodeId)),
        ...metaLinksOf(m.nodeId),
      };
    });
  } else {
    shots = animaticFrames.map((f, idx) => ({
      order: idx + 1,
      nodeId: f.nodeId,
      title: f.title,
      file: f.file ?? null,
      mediaKind: f.mediaKind ?? 'text',
      durationSec: f.durationSec,
      caption: f.caption,
      audioRef: f.audioRef ?? null,
      reviewStatus: f.status,
      safeZoneChecked: Boolean(options.safeZoneCheckedIds?.has(f.nodeId)),
      ...metaLinksOf(f.nodeId),
    }));
  }

  const totalDurationSec = Math.round(shots.reduce((sum, s) => sum + s.durationSec, 0) * 10) / 10;
  const zh = (options.locale ?? 'zh') === 'zh';
  const manifest = {
    canvasId: options.canvasId,
    title: options.title,
    totalDurationSec,
    shotCount: shots.length,
    shots,
  };

  const mdRows = shots
    .map(
      (s) =>
        `${s.order}. **${s.title}** (\`${s.nodeId}\`) · ${s.durationSec}s · ${s.mediaKind}${s.file ? ` · \`${s.file}\`` : ''}${s.audioRef ? ` · audio: \`${s.audioRef}\`` : ''} · status: \`${s.reviewStatus}\`${s.safeZoneChecked ? ' · 9:16 ✓' : ''}\n   - Caption: ${s.caption}`,
    )
    .join('\n');

  const intro = zh
    ? `请根据画布「${options.title}」(canvasId: \`${options.canvasId}\`) 的 Gate 4 结构化移交清单（共 ${shots.length} 镜，总计 ${totalDurationSec}s），使用 \`pi-video\` 装配成片：`
    : `Please assemble the final video in \`pi-video\` from this Gate 4 structured handoff for canvas "${options.title}" (canvasId: \`${options.canvasId}\`, ${shots.length} shots, ${totalDurationSec}s total):`;

  const prompt = `${intro}\n\n${mdRows}\n\n\`\`\`json\n${JSON.stringify(manifest, null, 2)}\n\`\`\``;
  return { shots, totalDurationSec, prompt };
}

export interface CanvasPanelJumpTarget {
  plugin: 'docs' | '3d' | 'video';
  kind: 'editor' | 'workspace';
  contentId: string;
  title: string;
}

/**
 * Derive direct cross-plugin panel jump targets (`scene3d:...`, `doc:...`, `video:...`) from a canvas node.
 */
export function getNodePanelJumpTargets(node: CanvasNode): CanvasPanelJumpTarget[] {
  const targets: CanvasPanelJumpTarget[] = [];
  const seen = new Set<string>();
  const meta = node['x-pi'];

  const pushTarget = (target: CanvasPanelJumpTarget) => {
    if (seen.has(target.contentId)) return;
    seen.add(target.contentId);
    targets.push(target);
  };

  const scene3dRaw = meta?.scene3dPath || (node.type === 'file' && /\.pi3d$/i.test(node.file) ? node.file : undefined);
  if (scene3dRaw) {
    const contentId = scene3dRaw.startsWith('scene3d:') ? scene3dRaw : `scene3d:${scene3dRaw}`;
    pushTarget({ plugin: '3d', kind: 'editor', contentId, title: meta?.sceneId || nodeDisplayName(node) });
  }

  const docRaw = meta?.docRef || (node.type === 'file' && /\.(md|markdown|pidoc)$/i.test(node.file) ? node.file : undefined);
  if (docRaw) {
    const contentId = docRaw.startsWith('doc:') ? docRaw : `doc:${docRaw}`;
    pushTarget({ plugin: 'docs', kind: 'editor', contentId, title: nodeDisplayName(node) });
  }

  const isVideoTarget =
    meta?.role === 'output' ||
    meta?.gate === 4 ||
    (node.type === 'file' && classifyFileMediaKind(node.file) === 'video') ||
    Boolean(meta?.shotId && meta?.scene3dPath);
  if (isVideoTarget) {
    const videoId = meta?.shotId || node.id;
    pushTarget({
      plugin: 'video',
      kind: 'workspace',
      contentId: videoId.startsWith('video:') ? videoId : `video:${videoId}`,
      title: nodeDisplayName(node),
    });
  }

  return targets;
}

/**
 * Build or enrich a `ProductionManifest` from a canvas document's `x-pi` production link metadata.
 */
export function buildProductionManifestFromCanvas(
  doc: CanvasDocument,
  existingManifest?: ProductionManifest | null,
): ProductionManifest {
  const base = existingManifest ? normalizeProductionManifest(existingManifest) : normalizeProductionManifest({});
  const scenesById = new Map<string, ProductionSceneLink>(base.scenes.map((s) => [s.sceneId, { ...s, cameraIds: [...s.cameraIds] }]));
  const shotsById = new Map<string, ProductionShotLink>(base.shots.map((s) => [s.shotId, { ...s, lineIds: [...s.lineIds] }]));
  const linesById = new Map<string, ProductionLineLink>(base.lines.map((l) => [l.lineId, { ...l }]));
  const audioById = new Map<string, ProductionAudioLink>(base.audio.map((a) => [a.audioId, { ...a }]));

  let cursorSec = 0;
  for (const node of sortNodesAlongFlow(doc.nodes.filter((n) => n.type !== 'group'), doc.edges)) {
    const meta = node['x-pi'];
    if (!meta) continue;
    const hasProd = Boolean(meta.shotId || meta.sceneId || meta.scene3dPath || meta.lineIds?.length || meta.cameraId);
    if (!hasProd) continue;

    const sceneId = meta.sceneId || (meta.scene3dPath ? `scene-${meta.scene3dPath.replace(/[^\w-]+/g, '-')}` : '');
    if (sceneId) {
      const existingScene = scenesById.get(sceneId);
      const cameras = new Set(existingScene?.cameraIds ?? []);
      if (meta.cameraId) cameras.add(meta.cameraId);
      scenesById.set(sceneId, {
        sceneId,
        title: existingScene?.title ?? meta.title ?? sceneId,
        ...(meta.scene3dPath || existingScene?.scene3dPath ? { scene3dPath: meta.scene3dPath ?? existingScene?.scene3dPath } : {}),
        ...(existingScene?.canvasNodeId ? { canvasNodeId: existingScene.canvasNodeId } : { canvasNodeId: node.id }),
        cameraIds: [...cameras],
        ...(existingScene?.lockedByHuman !== undefined ? { lockedByHuman: existingScene.lockedByHuman } : {}),
      });
    }

    if (meta.shotId) {
      const existingShot = shotsById.get(meta.shotId);
      const dur = meta.gateReview?.durationSec ?? (existingShot ? Math.max(0.5, existingShot.endSec - existingShot.startSec) : 3);
      const startSec = existingShot?.startSec ?? cursorSec;
      const endSec = existingShot?.endSec ?? Math.round((startSec + dur) * 1000) / 1000;
      cursorSec = Math.max(cursorSec, endSec);
      const lineSet = new Set([...(existingShot?.lineIds ?? []), ...(meta.lineIds ?? [])]);
      shotsById.set(meta.shotId, {
        shotId: meta.shotId,
        sceneId: sceneId || existingShot?.sceneId || '',
        canvasNodeId: node.id,
        ...(meta.cameraId || existingShot?.cameraId ? { cameraId: meta.cameraId ?? existingShot?.cameraId } : {}),
        startSec,
        endSec,
        lineIds: [...lineSet],
        lockedByHuman: Boolean(meta.locked ?? existingShot?.lockedByHuman),
        revision: existingShot?.revision ?? 1,
        ...(meta.title || existingShot?.title ? { title: meta.title ?? existingShot?.title } : {}),
        ...(meta.docRef || existingShot?.docRef ? { docRef: meta.docRef ?? existingShot?.docRef } : {}),
      });
    }

    for (const lineId of meta.lineIds ?? []) {
      const existingLine = linesById.get(lineId);
      const audioId = existingLine?.audioId ?? (meta.gateReview?.audioRef ? `audio-${lineId}` : undefined);
      linesById.set(lineId, {
        lineId,
        characterId: existingLine?.characterId ?? '',
        shotId: meta.shotId ?? existingLine?.shotId ?? '',
        text: existingLine?.text ?? (node.type === 'text' ? node.text : meta.gateReview?.caption ?? ''),
        textHash: existingLine?.textHash ?? '',
        ...(existingLine?.selectedTakeId ? { selectedTakeId: existingLine.selectedTakeId } : {}),
        ...(audioId ? { audioId } : {}),
        lockedByHuman: Boolean(existingLine?.lockedByHuman || (meta.role === 'script' && meta.locked)),
      });
      if (meta.gateReview?.audioRef && audioId && !audioById.has(audioId)) {
        audioById.set(audioId, {
          audioId,
          lineId,
          path: meta.gateReview.audioRef,
          sha256: '',
          durationSec: meta.gateReview.durationSec ?? 0,
        });
      }
    }
  }

  return normalizeProductionManifest({
    ...base,
    scenes: [...scenesById.values()],
    shots: [...shotsById.values()],
    lines: [...linesById.values()],
    audio: [...audioById.values()],
  });
}

function extractInlineProductionIds(node: CanvasNode): { lineIds: string[]; shotIds: string[] } {
  const lineIds = new Set<string>(node['x-pi']?.lineIds ?? []);
  const shotIds = new Set<string>(node['x-pi']?.shotId ? [node['x-pi'].shotId] : []);
  if (node.type === 'text' && node.text) {
    for (const m of node.text.matchAll(/\[line:([a-zA-Z0-9._-]+)\]/g)) {
      lineIds.add(m[1]!);
    }
    for (const m of node.text.matchAll(/(?:^|[\s([`'"*])#(shot-[a-zA-Z0-9_-]+)/g)) {
      shotIds.add(m[1]!);
    }
  }
  return { lineIds: [...lineIds], shotIds: [...shotIds] };
}

/**
 * Compute unified 4-plugin `ProductionChangeImpact` when one or more storyboard/script/scene cards change.
 */
export function computeCanvasNodeChangeImpact(
  doc: CanvasDocument,
  changedNodeIds: readonly string[],
  existingManifest?: ProductionManifest | null,
): ProductionChangeImpact {
  const manifest = buildProductionManifestFromCanvas(doc, existingManifest);
  const nodeMap = new Map(doc.nodes.map((n) => [n.id, n]));
  const changedLineIds = new Set<string>();
  const changedShotIds = new Set<string>();
  const changedSceneIds = new Set<string>();

  for (const id of changedNodeIds) {
    const node = nodeMap.get(id);
    if (!node) continue;
    const meta = node['x-pi'];
    const inline = extractInlineProductionIds(node);
    const isScriptNode = meta?.role === 'script';

    if (isScriptNode || (inline.lineIds.length > 0 && !meta?.shotId)) {
      for (const lineId of inline.lineIds) changedLineIds.add(lineId);
    }
    if (meta?.shotId) {
      changedShotIds.add(meta.shotId);
    } else if (inline.shotIds.length > 0 && !isScriptNode) {
      for (const shotId of inline.shotIds) changedShotIds.add(shotId);
    }
    if (meta?.sceneId && !meta?.shotId && !isScriptNode) {
      changedSceneIds.add(meta.sceneId);
    }
  }

  return computeChangeImpact(manifest, {
    changedLineIds: [...changedLineIds],
    changedShotIds: [...changedShotIds],
    changedSceneIds: [...changedSceneIds],
  });
}
