/**
 * Stateful store for `@chengzhiyi/pi-canvas`: manages canvas drafts, undo history,
 * agent tool execution, and human UI actions.
 */
import { randomUUID } from 'node:crypto';
import {
  normalizeProductionManifest,
  type AssetsListResult,
  type HostedBroker,
  type ProductionManifest,
  type WorkflowJobView,
} from '@chengzhiyi/pi-web-protocol';
import { autoLayoutCanvas, computeCanvasNodeChangeImpact, extractOrderedMediaForVideo, getUpstreamContext } from '../contract/graph.ts';
import { applyCanvasPatch, resolveNodeProposal, setNodesLocked } from '../contract/patch.ts';
import { reconcileCanvasAssetStates } from '../contract/stale.ts';
import { createTemplateDocument, type CanvasTemplateId } from '../contract/templates.ts';
import { canvasGuideText } from '../contract/tools.ts';
import {
  CanvasError,
  cloneDocument,
  isRecord,
  nodeDisplayName,
  normalizeCanvas,
  stripCanvasAliasPrefix,
  type CanvasCheckpoint,
  type CanvasDocument,
  type CanvasDraft,
  type CanvasHistoryEntry,
} from '../contract/types.ts';
import { defaultCanvasPath, defaultImportedAssetPath, type CanvasWorkspaceIO } from './files.ts';

const MAX_CANVASES = 32;
const MAX_HISTORY = 12;

export function normalizeCheckpoint(raw: unknown): CanvasCheckpoint {
  if (!isRecord(raw)) return { focusedId: null, canvases: [] };
  const canvases: CanvasDraft[] = [];
  const rawList = Array.isArray(raw.canvases) ? raw.canvases.slice(0, MAX_CANVASES) : [];
  const seen = new Set<string>();
  for (const item of rawList) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim() || seen.has(item.id)) continue;
    seen.add(item.id);
    const document = normalizeCanvas(item.document);
    const history: CanvasHistoryEntry[] = Array.isArray(item.history)
      ? item.history
          .filter(isRecord)
          .slice(-MAX_HISTORY)
          .map((h) => ({
            revision: typeof h.revision === 'number' && Number.isSafeInteger(h.revision) ? h.revision : 1,
            summary: typeof h.summary === 'string' ? h.summary.slice(0, 200) : 'Snapshot',
            timestamp: typeof h.timestamp === 'number' && Number.isFinite(h.timestamp) ? h.timestamp : Date.now(),
            document: normalizeCanvas(h.document),
          }))
      : [];
    canvases.push({
      id: item.id.trim().slice(0, 96),
      title: typeof item.title === 'string' && item.title.trim() ? item.title.trim().slice(0, 120) : 'Untitled Canvas',
      revision: typeof item.revision === 'number' && Number.isSafeInteger(item.revision) && item.revision >= 1 ? item.revision : 1,
      document,
      selection: Array.isArray(item.selection) ? item.selection.filter((s): s is string => typeof s === 'string').slice(0, 200) : [],
      workspacePath: typeof item.workspacePath === 'string' && item.workspacePath.trim() ? item.workspacePath.trim() : null,
      diskHash: typeof item.diskHash === 'string' && item.diskHash.trim() ? item.diskHash.trim() : null,
      savedRevision: typeof item.savedRevision === 'number' && Number.isSafeInteger(item.savedRevision) ? item.savedRevision : null,
      updatedAt: typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt) ? item.updatedAt : Date.now(),
      history,
    });
  }
  const focusedId = typeof raw.focusedId === 'string' && seen.has(raw.focusedId) ? raw.focusedId : canvases[0]?.id ?? null;
  return { focusedId, canvases };
}

function draftSummary(draft: CanvasDraft) {
  const lockedCount = draft.document.nodes.filter((n) => n['x-pi']?.locked).length;
  const proposalCount = draft.document.nodes.filter((n) => !!n['x-pi']?.proposal).length;
  const staleCount = draft.document.nodes.filter((n) => n['x-pi']?.runState === 'stale').length;
  return {
    id: draft.id,
    title: draft.title,
    revision: draft.revision,
    nodeCount: draft.document.nodes.length,
    edgeCount: draft.document.edges.length,
    lockedCount,
    proposalCount,
    staleCount,
    workspacePath: draft.workspacePath,
    dirtyOnDisk: draft.savedRevision !== draft.revision,
    updatedAt: draft.updatedAt,
    canRevert: draft.history.length > 0,
  };
}

function serializeDraftForClient(draft: CanvasDraft) {
  return {
    ...draftSummary(draft),
    document: draft.document,
    selection: draft.selection,
    diskHash: draft.diskHash,
    savedRevision: draft.savedRevision,
    historyCount: draft.history.length,
    orderedMedia: extractOrderedMediaForVideo(draft.document, draft.selection.length ? draft.selection : undefined),
  };
}

export class CanvasStore {
  private focusedId: string | null = null;
  private canvases: CanvasDraft[] = [];
  private readonly io: CanvasWorkspaceIO;
  private readonly broker?: HostedBroker;

  constructor(io: CanvasWorkspaceIO, broker?: HostedBroker) {
    this.io = io;
    this.broker = broker;
  }

  restore(checkpoint: CanvasCheckpoint) {
    this.focusedId = checkpoint.focusedId;
    this.canvases = checkpoint.canvases;
  }

  checkpoint(): CanvasCheckpoint {
    return {
      focusedId: this.focusedId,
      canvases: this.canvases,
    };
  }

  private findDraft(id?: unknown): CanvasDraft {
    const cleaned = typeof id === 'string' ? stripCanvasAliasPrefix(id) : '';
    const targetId = cleaned || this.focusedId;
    const found = targetId ? this.canvases.find((c) => c.id === targetId) : this.canvases[0];
    if (!found) throw new CanvasError('当前还没有画布，请先创建一个画布', 404, 'not_found');
    return found;
  }

  private pushHistory(draft: CanvasDraft, summary: string) {
    draft.history.push({
      revision: draft.revision,
      summary: summary.slice(0, 200),
      timestamp: Date.now(),
      document: cloneDocument(draft.document),
    });
    if (draft.history.length > MAX_HISTORY) {
      draft.history.splice(0, draft.history.length - MAX_HISTORY);
    }
  }

  private addDraft(draft: CanvasDraft): CanvasDraft {
    if (this.canvases.length >= MAX_CANVASES) {
      this.canvases.shift();
    }
    this.canvases.push(draft);
    this.focusedId = draft.id;
    return draft;
  }

  private createNewDraft(options: { title?: string; template?: CanvasTemplateId; document?: CanvasDocument; workspacePath?: string | null; diskHash?: string | null; savedRevision?: number | null } = {}): CanvasDraft {
    const template = options.template ?? 'blank';
    const title =
      options.title?.trim() ||
      (template === 'research'
        ? 'Research & Architecture'
        : template === 'storyboard'
          ? 'Storyboard Studio'
          : template === 'generic-pipeline'
            ? 'Generic Workflow Pipeline'
            : template === 'story-excalidraw-3d-video'
              ? 'Story → Excalidraw → 3D → Video'
              : 'Untitled Canvas');
    const doc = options.document ? normalizeCanvas(options.document) : createTemplateDocument(template, title);
    const id = `c-${randomUUID().slice(0, 8)}`;
    return this.addDraft({
      id,
      title,
      revision: 1,
      document: doc,
      selection: [],
      workspacePath: options.workspacePath ?? null,
      diskHash: options.diskHash ?? null,
      savedRevision: options.savedRevision ?? null,
      updatedAt: Date.now(),
      history: [],
    });
  }

  async invokeTool(action: string, input: Record<string, unknown>, guard: () => void): Promise<unknown> {
    switch (action) {
      case 'guide':
        return { guide: canvasGuideText() };

      case 'read': {
        if (typeof input.path === 'string' && input.path.trim()) {
          const opened = await this.io.readCanvas(input.path);
          const existing = this.canvases.find((c) => c.workspacePath === opened.path);
          const draft = existing
            ? (() => {
                existing.document = opened.document;
                existing.diskHash = opened.hash;
                existing.savedRevision = existing.revision;
                existing.updatedAt = Date.now();
                this.focusedId = existing.id;
                return existing;
              })()
            : this.createNewDraft({
                title: opened.document['x-pi']?.title || opened.path.split('/').pop()?.replace(/\.canvas$/i, '') || 'Canvas',
                document: opened.document,
                workspacePath: opened.path,
                diskHash: opened.hash,
                savedRevision: 1,
              });
          return this.buildToolReadPayload(draft, input);
        }
        if (this.canvases.length === 0) {
          return {
            empty: true,
            message: 'No active canvas yet. Call `canvas_create` to start one.',
          };
        }
        const draft = this.findDraft(input.canvasId);
        return this.buildToolReadPayload(draft, input);
      }

      case 'create': {
        const template: CanvasTemplateId =
          input.template === 'research' ||
          input.template === 'storyboard' ||
          input.template === 'generic-pipeline' ||
          input.template === 'story-excalidraw-3d-video'
            ? input.template
            : 'blank';
        const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined;
        let doc =
          Array.isArray(input.nodes) || Array.isArray(input.edges)
            ? normalizeCanvas({
                nodes: Array.isArray(input.nodes) ? input.nodes : [],
                edges: Array.isArray(input.edges) ? input.edges : [],
                'x-pi': { version: 1, ...(title ? { title } : {}), template },
              })
            : createTemplateDocument(template, title);

        if (input.autoLayout === true && doc.nodes.length > 0) {
          doc = autoLayoutCanvas(doc, { direction: 'LR', respectLocked: true }).document;
        }

        const draft = this.createNewDraft({ title, template, document: doc });

        if (typeof input.workspacePath === 'string' && input.workspacePath.trim()) {
          const saved = await this.io.saveCanvas(input.workspacePath, draft.document, null, guard);
          draft.workspacePath = saved.path;
          draft.diskHash = saved.hash;
          draft.savedRevision = draft.revision;
        }

        return {
          canvasId: draft.id,
          panel: `canvas:${draft.id}`,
          title: draft.title,
          revision: draft.revision,
          nodeCount: draft.document.nodes.length,
          edgeCount: draft.document.edges.length,
          workspacePath: draft.workspacePath,
          summary: `Created canvas "${draft.title}" (${draft.document.nodes.length} nodes, ${draft.document.edges.length} edges). Open: canvas:${draft.id}`,
        };
      }

      case 'patch': {
        const draft = this.canvases.length === 0 ? this.createNewDraft() : this.findDraft(input.canvasId);
        this.focusedId = draft.id;
        this.pushHistory(draft, typeof input.note === 'string' && input.note.trim() ? input.note : 'Before AI patch');

        const result = applyCanvasPatch(
          draft.document,
          {
            note: typeof input.note === 'string' ? input.note : undefined,
            upsertNodes: Array.isArray(input.upsertNodes) ? input.upsertNodes : undefined,
            removeNodeIds: Array.isArray(input.removeNodeIds) ? input.removeNodeIds.filter((s): s is string => typeof s === 'string') : undefined,
            upsertEdges: Array.isArray(input.upsertEdges) ? input.upsertEdges : undefined,
            removeEdgeIds: Array.isArray(input.removeEdgeIds) ? input.removeEdgeIds.filter((s): s is string => typeof s === 'string') : undefined,
            asProposal: input.asProposal === true,
          },
          'agent',
        );

        let nextDoc = result.document;
        if (input.autoLayout === true) {
          nextDoc = autoLayoutCanvas(nextDoc, { direction: 'LR', respectLocked: true }).document;
        }

        if (typeof input.title === 'string' && input.title.trim()) {
          draft.title = input.title.trim().slice(0, 120);
          nextDoc['x-pi'] = { version: 1, ...(nextDoc['x-pi'] ?? {}), title: draft.title };
        }

        draft.document = nextDoc;
        draft.revision += 1;
        draft.updatedAt = Date.now();

        return {
          canvasId: draft.id,
          panel: `canvas:${draft.id}`,
          revision: draft.revision,
          addedNodes: result.addedNodes,
          updatedNodes: result.updatedNodes,
          removedNodes: result.removedNodes,
          conflictedLockedNodes: result.conflictedLockedNodes,
          staleDownstreamNodes: result.staleDownstreamNodes,
          addedEdges: result.addedEdges,
          removedEdges: result.removedEdges,
          ...(result.productionImpact ? { productionImpact: result.productionImpact } : {}),
          note:
            result.conflictedLockedNodes.length > 0
              ? `Locked nodes (${result.conflictedLockedNodes.join(', ')}) were preserved; reviewable proposals were attached for the user.`
              : undefined,
        };
      }

      case 'layout': {
        const draft = this.findDraft(input.canvasId);
        this.focusedId = draft.id;
        const direction = input.direction === 'TB' ? 'TB' : 'LR';
        const respectLocked = input.respectLocked !== false;
        this.pushHistory(draft, `Before auto-layout (${direction})`);
        const laid = autoLayoutCanvas(draft.document, { direction, respectLocked });
        draft.document = laid.document;
        draft.revision += 1;
        draft.updatedAt = Date.now();
        return {
          canvasId: draft.id,
          panel: `canvas:${draft.id}`,
          revision: draft.revision,
          direction,
          movedNodes: laid.movedIds,
        };
      }

      case 'save': {
        const draft = this.findDraft(input.canvasId);
        const targetPath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : draft.workspacePath || defaultCanvasPath(draft.title);
        const expectedHash = draft.workspacePath === targetPath ? draft.diskHash : null;
        const saved = await this.io.saveCanvas(targetPath, draft.document, expectedHash, guard);
        draft.workspacePath = saved.path;
        draft.diskHash = saved.hash;
        draft.savedRevision = draft.revision;
        draft.updatedAt = Date.now();
        return {
          canvasId: draft.id,
          path: saved.path,
          hash: saved.hash,
          revision: draft.revision,
        };
      }

      default:
        throw new CanvasError(`Unknown tool action: ${action}`, 400, 'invalid_action');
    }
  }

  private buildToolReadPayload(draft: CanvasDraft, input: Record<string, unknown>) {
    const nodeId = typeof input.nodeId === 'string' && input.nodeId.trim() ? input.nodeId.trim() : undefined;
    const includeUpstream = input.includeUpstream !== false;
    const targetNode = nodeId ? draft.document.nodes.find((n) => n.id === nodeId) ?? null : null;
    const upstream = nodeId && includeUpstream ? getUpstreamContext(draft.document, nodeId) : undefined;
    const selectedDetails = draft.selection
      .map((id) => draft.document.nodes.find((n) => n.id === id))
      .filter((n): n is NonNullable<typeof n> => !!n)
      .map((n) => ({
        id: n.id,
        type: n.type,
        title: nodeDisplayName(n),
        locked: !!n['x-pi']?.locked,
        ...(n.type === 'text' ? { text: n.text } : {}),
        ...(n.type === 'file' ? { file: n.file } : {}),
      }));

    return {
      canvasId: draft.id,
      panel: `canvas:${draft.id}`,
      title: draft.title,
      revision: draft.revision,
      workspacePath: draft.workspacePath,
      selection: selectedDetails,
      ...(nodeId ? { targetNode, upstream } : {}),
      document: draft.document,
      orderedMedia: extractOrderedMediaForVideo(draft.document, draft.selection.length ? draft.selection : undefined),
    };
  }

  async invokeAction(action: string, input: Record<string, unknown>, guard: () => void): Promise<unknown> {
    switch (action) {
      case 'list':
        return {
          focusedId: this.focusedId,
          canvases: this.canvases.map(draftSummary),
        };

      case 'get': {
        if (this.canvases.length === 0) {
          const initial = this.createNewDraft({ template: 'blank', title: 'Untitled Canvas' });
          return {
            focusedId: this.focusedId,
            canvases: this.canvases.map(draftSummary),
            canvas: serializeDraftForClient(initial),
          };
        }
        const draft = this.findDraft(input.canvasId);
        this.focusedId = draft.id;
        return {
          focusedId: this.focusedId,
          canvases: this.canvases.map(draftSummary),
          canvas: serializeDraftForClient(draft),
        };
      }

      case 'list_workspace_files':
        return this.io.listCanvases({
          prefix: typeof input.prefix === 'string' ? input.prefix : undefined,
          maxDepth: typeof input.maxDepth === 'number' ? input.maxDepth : undefined,
          maxEntries: typeof input.maxEntries === 'number' ? input.maxEntries : undefined,
        });

      case 'new': {
        const template: CanvasTemplateId =
          input.template === 'research' ||
          input.template === 'storyboard' ||
          input.template === 'generic-pipeline' ||
          input.template === 'story-excalidraw-3d-video'
            ? input.template
            : 'blank';
        const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined;
        const draft = this.createNewDraft({ template, title });
        return {
          focusedId: this.focusedId,
          canvases: this.canvases.map(draftSummary),
          canvas: serializeDraftForClient(draft),
        };
      }

      case 'rename': {
        const draft = this.findDraft(input.canvasId);
        const nextTitle = typeof input.title === 'string' ? input.title.trim().slice(0, 120) : '';
        if (!nextTitle) throw new CanvasError('画布名称不能为空', 400, 'invalid_input');
        draft.title = nextTitle;
        draft.document['x-pi'] = { version: 1, ...(draft.document['x-pi'] ?? {}), title: nextTitle };
        draft.revision += 1;
        draft.updatedAt = Date.now();
        return { canvas: serializeDraftForClient(draft), canvases: this.canvases.map(draftSummary) };
      }

      case 'sync': {
        const draft = this.findDraft(input.canvasId);
        const expectedRevision = typeof input.expectedRevision === 'number' ? input.expectedRevision : null;
        if (expectedRevision !== null && expectedRevision !== draft.revision) {
          throw new CanvasError(
            `画布版本已更新（当前 rev ${draft.revision}，客户端 rev ${expectedRevision}），请先刷新`,
            409,
            'revision_conflict',
          );
        }
        const incoming = normalizeCanvas(input.document);
        if (Array.isArray(input.selection)) {
          draft.selection = input.selection.filter((s): s is string => typeof s === 'string').slice(0, 200);
        }
        if (JSON.stringify(incoming) !== JSON.stringify(draft.document)) {
          draft.document = incoming;
          draft.revision += 1;
          draft.updatedAt = Date.now();
        }
        return { canvas: serializeDraftForClient(draft), canvases: this.canvases.map(draftSummary) };
      }

      case 'selection': {
        const draft = this.findDraft(input.canvasId);
        draft.selection = Array.isArray(input.selection)
          ? input.selection.filter((s): s is string => typeof s === 'string').slice(0, 200)
          : [];
        return { selection: draft.selection };
      }

      case 'lock_nodes': {
        const draft = this.findDraft(input.canvasId);
        const nodeIds = Array.isArray(input.nodeIds) ? input.nodeIds.filter((s): s is string => typeof s === 'string') : [];
        const locked = input.locked !== false;
        draft.document = setNodesLocked(draft.document, nodeIds, locked);
        draft.revision += 1;
        draft.updatedAt = Date.now();
        return { canvas: serializeDraftForClient(draft) };
      }

      case 'resolve_proposal': {
        const draft = this.findDraft(input.canvasId);
        const nodeId = typeof input.nodeId === 'string' ? input.nodeId : '';
        const decision = input.decision === 'accept' || input.decision === 'reject' || input.decision === 'fork' ? input.decision : null;
        if (!nodeId || !decision) throw new CanvasError('Invalid proposal decision', 400, 'invalid_input');
        this.pushHistory(draft, `Before resolving proposal on ${nodeId}`);
        const resolved = resolveNodeProposal(draft.document, nodeId, decision);
        draft.document = resolved.document;
        draft.revision += 1;
        draft.updatedAt = Date.now();
        return { canvas: serializeDraftForClient(draft), forkedNodeId: resolved.forkedNodeId };
      }

      case 'revert': {
        const draft = this.findDraft(input.canvasId);
        const prev = draft.history.pop();
        if (!prev) throw new CanvasError('没有可撤销的历史版本', 400, 'no_history');
        draft.document = prev.document;
        draft.revision += 1;
        draft.updatedAt = Date.now();
        return { canvas: serializeDraftForClient(draft), revertedSummary: prev.summary };
      }

      case 'layout': {
        const draft = this.findDraft(input.canvasId);
        const direction = input.direction === 'TB' ? 'TB' : 'LR';
        this.pushHistory(draft, `Before layout (${direction})`);
        const laid = autoLayoutCanvas(draft.document, { direction, respectLocked: input.respectLocked !== false });
        draft.document = laid.document;
        draft.revision += 1;
        draft.updatedAt = Date.now();
        return { canvas: serializeDraftForClient(draft), movedNodes: laid.movedIds };
      }

      case 'open_file': {
        const opened = await this.io.readCanvas(input.path);
        const existing = this.canvases.find((c) => c.workspacePath === opened.path);
        const draft = existing
          ? (() => {
              this.focusedId = existing.id;
              // Preserve unsaved edits or unchanged clean drafts instead of overwriting.
              if (existing.revision !== existing.savedRevision || existing.diskHash === opened.hash) {
                return existing;
              }
              this.pushHistory(existing, `Before reloading ${opened.path}`);
              existing.document = opened.document;
              existing.diskHash = opened.hash;
              existing.revision += 1;
              existing.savedRevision = existing.revision;
              existing.updatedAt = Date.now();
              return existing;
            })()
          : this.createNewDraft({
              title: opened.document['x-pi']?.title || opened.path.split('/').pop()?.replace(/\.canvas$/i, '') || 'Canvas',
              document: opened.document,
              workspacePath: opened.path,
              diskHash: opened.hash,
              savedRevision: 1,
            });
        return { focusedId: this.focusedId, canvases: this.canvases.map(draftSummary), canvas: serializeDraftForClient(draft) };
      }

      case 'save_file': {
        const draft = this.findDraft(input.canvasId);
        if (input.document !== undefined) {
          draft.document = normalizeCanvas(input.document);
        }
        const targetPath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : draft.workspacePath || defaultCanvasPath(draft.title);
        const expectedHash = draft.workspacePath === targetPath ? draft.diskHash : null;
        const saved = await this.io.saveCanvas(targetPath, draft.document, expectedHash, guard);
        draft.workspacePath = saved.path;
        draft.diskHash = saved.hash;
        draft.savedRevision = draft.revision;
        draft.updatedAt = Date.now();
        return { canvas: serializeDraftForClient(draft), canvases: this.canvases.map(draftSummary), path: saved.path, hash: saved.hash };
      }

      case 'read_asset':
        return this.io.readAsset(input.path);

      case 'production_impact': {
        const draft = this.findDraft(input.canvasId);
        const changedNodeIds = Array.isArray(input.changedNodeIds)
          ? input.changedNodeIds.filter((s): s is string => typeof s === 'string')
          : [];
        const manifestPath =
          typeof input.manifestPath === 'string' && input.manifestPath.trim()
            ? input.manifestPath.trim()
            : draft.document['x-pi']?.productionManifestPath ?? 'production.json';
        let manifest: ProductionManifest | null = null;
        try {
          const asset = await this.io.readAsset(manifestPath);
          if (asset.text) {
            manifest = normalizeProductionManifest(JSON.parse(asset.text));
          }
        } catch {
          // Optional manifest file
        }
        return {
          manifestLoaded: Boolean(manifest),
          manifestPath: manifest ? manifestPath : null,
          impact: computeCanvasNodeChangeImpact(draft.document, changedNodeIds, manifest),
        };
      }

      case 'import_asset': {
        const fileName = typeof input.fileName === 'string' && input.fileName.trim() ? input.fileName.trim() : '';
        if (!fileName) throw new CanvasError('缺少导入文件名', 400, 'invalid_input');
        const targetPath = typeof input.path === 'string' && input.path.trim() ? input.path.trim() : defaultImportedAssetPath(fileName);
        return this.io.saveAsset(
          targetPath,
          {
            ...(typeof input.base64 === 'string' ? { base64: input.base64 } : {}),
            ...(typeof input.text === 'string' ? { text: input.text } : {}),
          },
          null,
          guard,
        );
      }

      case 'assets_list': {
        if (!this.broker) throw new CanvasError('资产索引服务不可用', 503, 'assets_unavailable');
        return this.broker.call('assets.list', {
          ...(typeof input.category === 'string' ? { category: input.category } : {}),
          ...(typeof input.query === 'string' ? { query: input.query } : {}),
        });
      }

      case 'assets_snapshot': {
        if (!this.broker) throw new CanvasError('资产快照服务不可用', 503, 'assets_unavailable');
        const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim() : 'Canvas snapshot';
        const paths = Array.isArray(input.paths) ? input.paths.filter((s): s is string => typeof s === 'string') : undefined;
        const snapshot = await this.broker.call('assets.snapshot', { note, ...(paths?.length ? { paths } : {}) });
        return { snapshot };
      }

      case 'assets_rollback': {
        if (!this.broker) throw new CanvasError('资产回滚服务不可用', 503, 'assets_unavailable');
        const snapshotId = typeof input.snapshotId === 'string' ? input.snapshotId.trim() : '';
        if (!snapshotId) throw new CanvasError('缺少 snapshotId', 400, 'invalid_input');
        const preservePaths = Array.isArray(input.preservePaths) ? input.preservePaths.filter((s): s is string => typeof s === 'string') : undefined;
        const result = await this.broker.call('assets.rollback', { snapshotId, ...(preservePaths?.length ? { preservePaths } : {}) });
        return { result };
      }

      case 'assets_sync_stale': {
        if (!this.broker) throw new CanvasError('资产索引服务不可用', 503, 'assets_unavailable');
        const draft = this.findDraft(input.canvasId);
        const manifest = (await this.broker.call('assets.list', {})) as AssetsListResult;
        const reconciled = reconcileCanvasAssetStates(draft.document, manifest);
        if (reconciled.updatedNodes) {
          draft.document = reconciled.document;
          draft.revision += 1;
          draft.updatedAt = Date.now();
        }
        return {
          canvas: serializeDraftForClient(draft),
          staleNodeIds: reconciled.staleNodeIds,
          lockedSkippedIds: reconciled.lockedSkippedIds,
          manifest,
        };
      }

      case 'workflow_list_peers': {
        if (!this.broker) return { peers: [{ nodeId: 'local', name: 'This Machine', online: true, local: true, tags: ['local'], linkType: 'local', rttMs: 0 }] };
        return this.broker.call('peers.list', {});
      }

      case 'workflow_dispatch_job': {
        if (!this.broker) throw new CanvasError('工作流调度服务不可用', 503, 'jobs_unavailable');
        const draft = this.findDraft(input.canvasId);
        const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : '';
        const node = draft.document.nodes.find((n) => n.id === nodeId);
        if (!node) throw new CanvasError(`未找到节点: ${nodeId}`, 404, 'not_found');
        const meta = node['x-pi'] ?? {};
        const spec = meta.jobSpec;
        const pluginId = typeof input.pluginId === 'string' && input.pluginId.trim() ? input.pluginId.trim() : spec?.pluginId;
        const jobAction = typeof input.action === 'string' && input.action.trim() ? input.action.trim() : spec?.action;
        if (!pluginId || !jobAction) {
          throw new CanvasError('节点未配置 jobSpec (pluginId + action)', 400, 'invalid_input');
        }
        const params = isRecord(input.params) ? input.params : (spec?.params ?? {});
        const targetNode = typeof input.targetNode === 'string' && input.targetNode.trim() ? input.targetNode.trim() : (meta.targetNode || 'local');

        // Collect upstream file inputs with pinned/observed sha256
        const upstream = getUpstreamContext(draft.document, node.id, 2);
        const inputs: Array<{ path: string; sha256: string }> = [];
        for (const item of upstream) {
          if (!item.file) continue;
          const upNode = draft.document.nodes.find((n) => n.id === item.nodeId);
          const upMeta = upNode?.['x-pi'];
          const hash = (upMeta?.role === 'asset-ref' && upMeta.pinMode === 'pinned' && upMeta.pinnedSha256)
            ? upMeta.pinnedSha256
            : upMeta?.observedSha256;
          if (hash && /^[a-f0-9]{64}$/.test(hash)) {
            inputs.push({ path: item.file, sha256: hash });
          }
        }

        const job = (await this.broker.call('jobs.dispatch', {
          pluginId,
          action: jobAction,
          params,
          inputs,
          targetNode,
        })) as WorkflowJobView;

        node['x-pi'] = {
          ...meta,
          runState: 'running',
          targetNode,
          activeJobId: job.jobId,
        };
        draft.revision += 1;
        draft.updatedAt = Date.now();
        return { job, canvas: serializeDraftForClient(draft) };
      }

      case 'workflow_job_status': {
        if (!this.broker) throw new CanvasError('工作流调度服务不可用', 503, 'jobs_unavailable');
        const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : '';
        if (!jobId) throw new CanvasError('缺少 jobId', 400, 'invalid_input');
        const job = (await this.broker.call('jobs.status', { jobId })) as unknown as WorkflowJobView;
        const draft = this.canvases.length ? this.findDraft(input.canvasId) : null;
        const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : '';
        if (draft && nodeId) {
          const node = draft.document.nodes.find((n) => n.id === nodeId);
          if (node) {
            const meta = (node['x-pi'] ??= {});
            if (job.state === 'done') {
              meta.runState = 'idle';
              meta.activeJobId = undefined;
              const matchedOut = node.type === 'file'
                ? job.outputAssets?.find((a) => a.path === node.file) ?? job.outputAssets?.[0]
                : job.outputAssets?.[0];
              if (matchedOut?.sha256) meta.observedSha256 = matchedOut.sha256;
              draft.revision += 1;
              draft.updatedAt = Date.now();
            } else if (job.state === 'failed' || job.state === 'cancelled') {
              meta.runState = 'stale';
              meta.activeJobId = undefined;
              draft.revision += 1;
              draft.updatedAt = Date.now();
            }
          }
        }
        return { job, ...(draft ? { canvas: serializeDraftForClient(draft) } : {}) };
      }

      case 'workflow_cancel_job': {
        if (!this.broker) throw new CanvasError('工作流调度服务不可用', 503, 'jobs_unavailable');
        const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : '';
        if (!jobId) throw new CanvasError('缺少 jobId', 400, 'invalid_input');
        const job = (await this.broker.call('jobs.cancel', { jobId })) as unknown as WorkflowJobView;
        const draft = this.canvases.length ? this.findDraft(input.canvasId) : null;
        const nodeId = typeof input.nodeId === 'string' ? input.nodeId.trim() : '';
        if (draft && nodeId) {
          const node = draft.document.nodes.find((n) => n.id === nodeId);
          if (node) {
            node['x-pi'] = { ...(node['x-pi'] ?? {}), runState: 'idle', activeJobId: undefined };
            draft.revision += 1;
            draft.updatedAt = Date.now();
          }
        }
        return { job, ...(draft ? { canvas: serializeDraftForClient(draft) } : {}) };
      }

      default:
        throw new CanvasError(`Unknown UI action: ${action}`, 400, 'invalid_action');
    }
  }
}
