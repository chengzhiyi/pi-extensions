/**
 * Pure `sha256`-driven stale propagation engine for `@chengzhiyi/pi-canvas`.
 * - Respects `pinMode: 'pinned'` on `asset-ref` cards (uses `pinnedSha256` instead of latest manifest hash).
 * - Respects `locked: true` on downstream nodes (keeps `runState: 'idle'` and sets `upstreamChangedWhileLocked: true`).
 * - Computes deterministic `upstreamDigest` from sorted incoming `flow`/`reference` edges.
 */
import type { WorkspaceAssetManifest } from '@chengzhiyi/pi-web-protocol';
import { cloneDocument, type CanvasDocument, type CanvasEdge, type CanvasNode } from './types.ts';

/** Pure synchronous FNV-1a + djb2 16-hex-char deterministic digest (works identically in browser & Node). */
function deterministicDigest(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x5381;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 = ((h2 << 5) + h2 + ch) | 0;
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export interface ReconcileAssetStatesResult {
  document: CanvasDocument;
  staleNodeIds: string[];
  lockedSkippedIds: string[];
  updatedNodes: boolean;
}

/**
 * Resolve the effective content digest of a single canvas node against `manifest`.
 * - For `asset-ref` with `pinMode === 'pinned'` and `pinnedSha256`, always returns `pinnedSha256`.
 * - For file nodes, matches manifest by `assetId` first, then `file` path.
 * - For text/link nodes, hashes their text/url directly so text edits also trigger downstream stale.
 */
export function resolveEffectiveNodeDigest(
  node: CanvasNode,
  byAssetId: ReadonlyMap<string, string>,
  byPath: ReadonlyMap<string, string>,
): string | null {
  const meta = node['x-pi'];
  if (meta?.role === 'asset-ref' && meta.pinMode === 'pinned' && meta.pinnedSha256) {
    return meta.pinnedSha256;
  }
  if (meta?.assetId) {
    const byId = byAssetId.get(meta.assetId);
    if (byId) return byId;
  }
  if (node.type === 'file' && node.file) {
    const byFile = byPath.get(node.file);
    if (byFile) return byFile;
    return meta?.observedSha256 ?? null;
  }
  if (node.type === 'text') {
    return `text:${deterministicDigest(node.text)}`;
  }
  if (node.type === 'link') {
    return `link:${deterministicDigest(node.url)}`;
  }
  return null;
}

/**
 * Reconcile a canvas document against the workspace's `assets/manifest.json` (`pi-assets/v1`).
 * Propagates `stale` along `flow`/`reference` edges whenever an upstream digest changes.
 */
export function reconcileCanvasAssetStates(
  doc: CanvasDocument,
  manifest: Pick<WorkspaceAssetManifest, 'assets'>,
): ReconcileAssetStatesResult {
  const next = cloneDocument(doc);
  const byAssetId = new Map<string, string>();
  const byPath = new Map<string, string>();
  const posterByPath = new Map<string, string>();

  for (const asset of manifest.assets) {
    byAssetId.set(asset.assetId, asset.sha256);
    byPath.set(asset.path, asset.sha256);
    if (asset.proxyPoster) {
      const ext = asset.proxyPoster.path.endsWith('.png') ? 'png' : 'webp';
      posterByPath.set(asset.path, `.posters/${asset.sha256}.${ext}`);
    }
  }

  const nodeById = new Map<string, CanvasNode>(next.nodes.map((n) => [n.id, n]));
  const incoming = new Map<string, CanvasEdge[]>();
  for (const edge of next.edges) {
    const sem = edge['x-pi']?.semantic;
    if (sem && sem !== 'flow' && sem !== 'reference') continue;
    const list = incoming.get(edge.toNode) ?? [];
    list.push(edge);
    incoming.set(edge.toNode, list);
  }

  // Topological sort (cycle-safe) so upstream digest updates flow cleanly before downstream checks.
  const inDeg = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  for (const n of next.nodes) {
    inDeg.set(n.id, 0);
    outgoing.set(n.id, []);
  }
  for (const [toId, edges] of incoming) {
    for (const e of edges) {
      if (!nodeById.has(e.fromNode)) continue;
      outgoing.get(e.fromNode)!.push(toId);
      inDeg.set(toId, (inDeg.get(toId) ?? 0) + 1);
    }
  }
  const order: CanvasNode[] = [];
  const queue = next.nodes.filter((n) => (inDeg.get(n.id) ?? 0) === 0).map((n) => n.id);
  const visited = new Set<string>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    const node = nodeById.get(id);
    if (node) order.push(node);
    for (const target of outgoing.get(id) ?? []) {
      const deg = (inDeg.get(target) ?? 1) - 1;
      inDeg.set(target, deg);
      if (deg <= 0 && !visited.has(target)) queue.push(target);
    }
  }
  for (const n of next.nodes) {
    if (!visited.has(n.id)) order.push(n);
  }

  const effectiveDigest = new Map<string, string>();
  const staleNodeIds: string[] = [];
  const lockedSkippedIds: string[] = [];
  let updatedNodes = false;

  for (const node of order) {
    if (node.type === 'group') continue;
    const meta = (node['x-pi'] ??= {});

    // Attach latest proxy poster path if manifest provides one and node doesn't override it.
    if (node.type === 'file' && node.file) {
      const poster = posterByPath.get(node.file);
      if (poster && meta.poster !== poster) {
        meta.poster = poster;
        updatedNodes = true;
      }
    }

    const ownDigest = resolveEffectiveNodeDigest(node, byAssetId, byPath);
    if (ownDigest && meta.observedSha256 !== ownDigest) {
      meta.observedSha256 = ownDigest;
      updatedNodes = true;
    }

    const inEdges = incoming.get(node.id) ?? [];
    if (inEdges.length > 0) {
      const parts = inEdges
        .map((e) => {
          const upstreamNode = nodeById.get(e.fromNode);
          if (!upstreamNode || upstreamNode.type === 'group') return null;
          const upDigest = effectiveDigest.get(e.fromNode) ?? resolveEffectiveNodeDigest(upstreamNode, byAssetId, byPath) ?? 'missing';
          const upStale = upstreamNode['x-pi']?.runState === 'stale' ? ':stale' : '';
          return `${e.fromNode}=${upDigest}${upStale}`;
        })
        .filter((s): s is string => s !== null)
        .sort();

      if (parts.length > 0) {
        const computedUpstream = deterministicDigest(parts.join('|'));
        if (!meta.upstreamDigest) {
          // Baseline initialization on first sync: record digest without false-positive stale.
          meta.upstreamDigest = computedUpstream;
          updatedNodes = true;
        } else if (meta.upstreamDigest !== computedUpstream) {
          if (meta.locked === true) {
            // Respect human lock: keep runState idle, show upstream-changed badge.
            if (meta.upstreamChangedWhileLocked !== true) {
              meta.upstreamChangedWhileLocked = true;
              updatedNodes = true;
            }
            if (meta.runState === 'stale') {
              meta.runState = 'idle';
              updatedNodes = true;
            }
            lockedSkippedIds.push(node.id);
          } else {
            meta.runState = 'stale';
            meta.upstreamChangedWhileLocked = false;
            updatedNodes = true;
            staleNodeIds.push(node.id);
          }
        } else if (meta.upstreamChangedWhileLocked) {
          meta.upstreamChangedWhileLocked = false;
          updatedNodes = true;
        }
      }
    }

    if (ownDigest) {
      effectiveDigest.set(node.id, ownDigest);
    }
  }

  return { document: next, staleNodeIds, lockedSkippedIds, updatedNodes };
}
