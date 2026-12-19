/**
 * Patch application, human-lock conflict protection, and proposal resolution for `@chengzhiyi/pi-canvas`.
 */
import type { ProductionChangeImpact } from '@chengzhiyi/pi-web-protocol';
import { computeCanvasNodeChangeImpact, markDownstreamStale } from './graph.ts';
import {
  CanvasError,
  cloneDocument,
  MAX_EDGES,
  MAX_NODES,
  normalizeColor,
  normalizeEdge,
  normalizeNode,
  normalizeNodeMeta,
  type CanvasDocument,
  type CanvasNode,
  type PiCanvasProposal,
} from './types.ts';

export interface CanvasPatchInput {
  note?: string;
  upsertNodes?: unknown[];
  removeNodeIds?: string[];
  upsertEdges?: unknown[];
  removeEdgeIds?: string[];
  /** When true, newly created agent nodes are marked with a reviewable proposal badge. */
  asProposal?: boolean;
}

export interface CanvasPatchResult {
  document: CanvasDocument;
  addedNodes: string[];
  updatedNodes: string[];
  removedNodes: string[];
  conflictedLockedNodes: string[];
  staleDownstreamNodes: string[];
  addedEdges: string[];
  removedEdges: string[];
  productionImpact?: ProductionChangeImpact;
}

export function applyCanvasPatch(doc: CanvasDocument, patch: CanvasPatchInput, origin: 'agent' | 'human' = 'agent'): CanvasPatchResult {
  const next = cloneDocument(doc);
  const now = Date.now();
  const summary = typeof patch.note === 'string' && patch.note.trim() ? patch.note.trim().slice(0, 200) : 'Agent canvas update';
  const requireConfirmNew = origin === 'agent' && (patch.asProposal === true || next['x-pi']?.requireConfirmNew === true);

  const addedNodes: string[] = [];
  const updatedNodes: string[] = [];
  const removedNodes: string[] = [];
  const conflictedLockedNodes: string[] = [];
  const changedForStale = new Set<string>();
  const addedEdges: string[] = [];
  const removedEdges: string[] = [];

  const nodeIndex = new Map<string, number>();
  next.nodes.forEach((n, idx) => nodeIndex.set(n.id, idx));

  // 1. Upsert nodes (respecting human locks on agent writes)
  for (const raw of patch.upsertNodes ?? []) {
    const incoming = normalizeNode(raw, next.nodes.length);
    const existingIdx = nodeIndex.get(incoming.id);
    if (existingIdx === undefined) {
      if (next.nodes.length >= MAX_NODES) {
        throw new CanvasError(`Canvas node limit (${MAX_NODES}) exceeded`, 400, 'limit_exceeded');
      }
      const meta = {
        ...(incoming['x-pi'] ?? {}),
        origin,
        ...(requireConfirmNew
          ? {
              proposal: {
                kind: 'create' as const,
                proposedAt: now,
                summary,
              },
            }
          : {}),
      };
      incoming['x-pi'] = meta;
      nodeIndex.set(incoming.id, next.nodes.length);
      next.nodes.push(incoming);
      addedNodes.push(incoming.id);
      changedForStale.add(incoming.id);
      continue;
    }

    const existing = next.nodes[existingIdx]!;
    const isLocked = origin === 'agent' && !!existing['x-pi']?.locked;
    if (isLocked) {
      const proposal: PiCanvasProposal = {
        kind: 'update',
        proposedAt: now,
        summary,
        ...(incoming.type === 'text' ? { nextText: incoming.text } : {}),
        ...(incoming.type === 'file' ? { nextFile: incoming.file } : {}),
        ...(incoming.type === 'link' ? { nextUrl: incoming.url } : {}),
        ...(incoming.type === 'group' && incoming.label !== undefined ? { nextLabel: incoming.label } : {}),
        ...(incoming['x-pi']?.title ? { nextTitle: incoming['x-pi'].title } : {}),
        ...(incoming.color ? { nextColor: incoming.color } : {}),
      };
      existing['x-pi'] = { ...(existing['x-pi'] ?? {}), proposal };
      conflictedLockedNodes.push(existing.id);
      continue;
    }

    // Merge updates cleanly while preserving fields omitted in partial update
    const rawObj = raw as Record<string, unknown>;
    const incomingMeta = normalizeNodeMeta(rawObj['x-pi']);
    const mergedGateReview =
      existing['x-pi']?.gateReview || incomingMeta?.gateReview
        ? {
            status: 'pending' as const,
            ...(existing['x-pi']?.gateReview ?? {}),
            ...(incomingMeta?.gateReview ?? {}),
          }
        : undefined;
    const mergedMeta = {
      ...(existing['x-pi'] ?? {}),
      ...(incomingMeta ?? {}),
      ...(mergedGateReview ? { gateReview: mergedGateReview } : {}),
      runState: 'idle' as const,
    };
    delete mergedMeta.proposal;

    const merged: CanvasNode =
      existing.type === 'text' && incoming.type === 'text'
        ? {
            ...existing,
            ...(rawObj.x !== undefined ? { x: incoming.x } : {}),
            ...(rawObj.y !== undefined ? { y: incoming.y } : {}),
            ...(rawObj.width !== undefined ? { width: incoming.width } : {}),
            ...(rawObj.height !== undefined ? { height: incoming.height } : {}),
            ...(rawObj.color !== undefined ? { color: normalizeColor(rawObj.color) } : {}),
            ...(rawObj.text !== undefined ? { text: incoming.text } : {}),
            'x-pi': mergedMeta,
          }
        : existing.type === 'file' && incoming.type === 'file'
          ? {
              ...existing,
              ...(rawObj.x !== undefined ? { x: incoming.x } : {}),
              ...(rawObj.y !== undefined ? { y: incoming.y } : {}),
              ...(rawObj.width !== undefined ? { width: incoming.width } : {}),
              ...(rawObj.height !== undefined ? { height: incoming.height } : {}),
              ...(rawObj.color !== undefined ? { color: normalizeColor(rawObj.color) } : {}),
              ...(rawObj.file !== undefined ? { file: incoming.file } : {}),
              ...(rawObj.subpath !== undefined ? { subpath: incoming.subpath } : {}),
              'x-pi': mergedMeta,
            }
          : {
              ...incoming,
              ...(rawObj.x === undefined ? { x: existing.x } : {}),
              ...(rawObj.y === undefined ? { y: existing.y } : {}),
              ...(rawObj.width === undefined ? { width: existing.width } : {}),
              ...(rawObj.height === undefined ? { height: existing.height } : {}),
              'x-pi': mergedMeta,
            };

    next.nodes[existingIdx] = merged;
    updatedNodes.push(existing.id);
    changedForStale.add(existing.id);
  }

  // 2. Remove nodes (locked nodes become delete proposals instead of silently disappearing)
  const removeSet = new Set<string>();
  for (const id of patch.removeNodeIds ?? []) {
    const idx = nodeIndex.get(id);
    if (idx === undefined) continue;
    const existing = next.nodes[idx]!;
    if (origin === 'agent' && existing['x-pi']?.locked) {
      existing['x-pi'] = {
        ...(existing['x-pi'] ?? {}),
        proposal: { kind: 'delete', proposedAt: now, summary },
      };
      conflictedLockedNodes.push(id);
      continue;
    }
    removeSet.add(id);
    removedNodes.push(id);
  }
  if (removeSet.size > 0) {
    next.nodes = next.nodes.filter((n) => !removeSet.has(n.id));
    next.edges = next.edges.filter((e) => !removeSet.has(e.fromNode) && !removeSet.has(e.toNode));
  }

  // 3. Remove edges
  if (patch.removeEdgeIds?.length) {
    const dropEdges = new Set(patch.removeEdgeIds);
    const beforeCount = next.edges.length;
    next.edges = next.edges.filter((e) => {
      if (dropEdges.has(e.id)) {
        removedEdges.push(e.id);
        return false;
      }
      return true;
    });
    if (beforeCount !== next.edges.length) {
      // no-op, already recorded
    }
  }

  // 4. Upsert edges
  const validNodeIds = new Set(next.nodes.map((n) => n.id));
  const edgeIndex = new Map<string, number>();
  next.edges.forEach((e, idx) => edgeIndex.set(e.id, idx));

  for (const raw of patch.upsertEdges ?? []) {
    const edge = normalizeEdge(raw, validNodeIds, next.edges.length);
    if (!edge) continue;
    const idx = edgeIndex.get(edge.id);
    if (idx === undefined) {
      if (next.edges.length >= MAX_EDGES) {
        throw new CanvasError(`Canvas edge limit (${MAX_EDGES}) exceeded`, 400, 'limit_exceeded');
      }
      edgeIndex.set(edge.id, next.edges.length);
      next.edges.push(edge);
      addedEdges.push(edge.id);
    } else {
      next.edges[idx] = edge;
    }
  }

  // 5. Mark downstream dependents of updated nodes as stale
  const staleDownstreamNodes = markDownstreamStale(next, changedForStale);

  // 6. Compute cross-plugin production change impact when production-linked nodes changed
  const rawImpact = changedForStale.size > 0 ? computeCanvasNodeChangeImpact(next, [...changedForStale]) : null;
  const hasImpact =
    rawImpact &&
    (rawImpact.affectedLineIds.length > 0 ||
      rawImpact.affectedAudioIds.length > 0 ||
      rawImpact.affectedShotIds.length > 0 ||
      rawImpact.affectedSceneIds.length > 0 ||
      rawImpact.humanLockedSkipped.length > 0);

  return {
    document: next,
    addedNodes,
    updatedNodes,
    removedNodes,
    conflictedLockedNodes,
    staleDownstreamNodes,
    addedEdges,
    removedEdges,
    ...(hasImpact ? { productionImpact: rawImpact } : {}),
  };
}

/**
 * Human-only proposal resolution:
 * - `accept`: commit the proposed creation/update/deletion
 * - `reject`: discard proposal (removes node if proposal was `create`, keeps original if `update`/`delete`)
 * - `fork`: keep the locked original untouched and spawn a sibling comparison card next to it
 */
export function resolveNodeProposal(
  doc: CanvasDocument,
  nodeId: string,
  decision: 'accept' | 'reject' | 'fork',
): { document: CanvasDocument; forkedNodeId?: string } {
  const next = cloneDocument(doc);
  const idx = next.nodes.findIndex((n) => n.id === nodeId);
  if (idx < 0) throw new CanvasError(`Node not found: ${nodeId}`, 404, 'not_found');
  const node = next.nodes[idx]!;
  const proposal = node['x-pi']?.proposal;
  if (!proposal) return { document: next };

  if (proposal.kind === 'create') {
    if (decision === 'reject') {
      next.nodes.splice(idx, 1);
      next.edges = next.edges.filter((e) => e.fromNode !== nodeId && e.toNode !== nodeId);
    } else {
      delete node['x-pi']!.proposal;
    }
    return { document: next };
  }

  if (proposal.kind === 'delete') {
    if (decision === 'accept') {
      next.nodes.splice(idx, 1);
      next.edges = next.edges.filter((e) => e.fromNode !== nodeId && e.toNode !== nodeId);
    } else {
      delete node['x-pi']!.proposal;
    }
    return { document: next };
  }

  // proposal.kind === 'update'
  if (decision === 'reject') {
    delete node['x-pi']!.proposal;
    return { document: next };
  }

  if (decision === 'fork') {
    delete node['x-pi']!.proposal;
    const forked = JSON.parse(JSON.stringify(node)) as CanvasNode;
    forked.id = `${node.id}-alt-${Math.random().toString(36).slice(2, 6)}`;
    forked.x = node.x + node.width + 44;
    forked.y = node.y + 20;
    if (forked.type === 'text' && proposal.nextText !== undefined) forked.text = proposal.nextText;
    if (forked.type === 'file' && proposal.nextFile !== undefined) forked.file = proposal.nextFile;
    if (forked.type === 'link' && proposal.nextUrl !== undefined) forked.url = proposal.nextUrl;
    if (forked.type === 'group' && proposal.nextLabel !== undefined) forked.label = proposal.nextLabel;
    forked['x-pi'] = {
      ...(forked['x-pi'] ?? {}),
      title: proposal.nextTitle || `${node['x-pi']?.title || node.id} (AI 对比版)`,
      locked: false,
      origin: 'agent',
    };
    delete forked['x-pi'].proposal;
    next.nodes.push(forked);
    next.edges.push({
      id: `derived-${Math.random().toString(36).slice(2, 8)}`,
      fromNode: node.id,
      fromSide: 'right',
      toNode: forked.id,
      toSide: 'left',
      label: 'AI 对比版',
      'x-pi': { semantic: 'derived' },
    });
    return { document: next, forkedNodeId: forked.id };
  }

  // decision === 'accept' on update
  if (node.type === 'text' && proposal.nextText !== undefined) node.text = proposal.nextText;
  if (node.type === 'file' && proposal.nextFile !== undefined) node.file = proposal.nextFile;
  if (node.type === 'link' && proposal.nextUrl !== undefined) node.url = proposal.nextUrl;
  if (node.type === 'group' && proposal.nextLabel !== undefined) node.label = proposal.nextLabel;
  if (proposal.nextTitle) node['x-pi']!.title = proposal.nextTitle;
  if (proposal.nextColor) node.color = proposal.nextColor;
  delete node['x-pi']!.proposal;
  markDownstreamStale(next, [node.id]);
  return { document: next };
}

export function setNodesLocked(doc: CanvasDocument, nodeIds: readonly string[], locked: boolean): CanvasDocument {
  const next = cloneDocument(doc);
  const targets = new Set(nodeIds);
  for (const node of next.nodes) {
    if (!targets.has(node.id)) continue;
    node['x-pi'] = { ...(node['x-pi'] ?? {}), locked };
  }
  return next;
}
