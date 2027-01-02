import {
  hostedFileContentId,
  isHostedRevisionRestoreInput,
  normalizeRevisionEntityId,
  recordAiEditRevisions,
  recordRevisionBestEffort,
  type HostedBroker,
  type HostedRevisionRestoreResult,
  type RevisionPayload,
  type RevisionScope,
} from "@chengzhiyi/pi-web-protocol";
import {
  DiagramError,
  validateScene,
  type Candidate,
  type DiagramDraft,
  type DiagramScene,
} from "../contract/diagrams.ts";
import type { DiagramFiles } from "./files.ts";
import { hasSceneContentChanged } from "./store.ts";

export const EXCALIDRAW_REVISION_FORMAT = "excalidraw/v1" as const;

export function buildDiagramRevisionPayload(draft: Pick<DiagramDraft, "title" | "scene">): RevisionPayload {
  return {
    format: EXCALIDRAW_REVISION_FORMAT,
    encoding: "json",
    data: {
      title: draft.title,
      scene: draft.scene,
    },
  };
}

function summarizeCandidate(candidate: Candidate | null, title: string, isInitial: boolean): string {
  if (isInitial) return `Created "${title}"`;
  if (candidate?.patch) {
    const p = candidate.patch;
    const parts: string[] = [];
    if (p.addNodes?.length) parts.push(`+${p.addNodes.length} node${p.addNodes.length > 1 ? "s" : ""}`);
    if (p.addEdges?.length) parts.push(`+${p.addEdges.length} edge${p.addEdges.length > 1 ? "s" : ""}`);
    if (p.updateNodes?.length || p.updateElements?.length) {
      const n = (p.updateNodes?.length ?? 0) + (p.updateElements?.length ?? 0);
      parts.push(`updated ${n}`);
    }
    if (p.removeIds?.length) parts.push(`removed ${p.removeIds.length}`);
    return parts.length ? `Patched diagram (${parts.join(", ")})` : "Patched diagram";
  }
  if (candidate?.elements) return `Updated diagram (${candidate.elements.length} elements)`;
  if (candidate?.graph) return `Generated diagram (${candidate.graph.nodes.length} nodes)`;
  return `Updated "${title}"`;
}

function entityTargetsForDraft(draft: DiagramDraft): Array<{ entityId: string; scope: RevisionScope }> {
  const targets: Array<{ entityId: string; scope: RevisionScope }> = [
    { entityId: draft.id, scope: "session" },
  ];
  if (draft.path) {
    try {
      targets.push({ entityId: hostedFileContentId(draft.path), scope: "workspace" });
    } catch {
      /* ignore non-normalizable path */
    }
  }
  return targets;
}

export async function recordDiagramRevisionAfterAction(
  broker: HostedBroker,
  action: string,
  beforeDraft: DiagramDraft | undefined,
  afterDraft: DiagramDraft | undefined,
): Promise<void> {
  if (!afterDraft) return;
  const targets = entityTargetsForDraft(afterDraft);
  const afterPayload = buildDiagramRevisionPayload(afterDraft);

  if (action === "initialize") {
    const summary = summarizeCandidate(beforeDraft?.candidate ?? null, afterDraft.title, true);
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterDraft.title,
        actor: "agent",
        summary,
        sourceAction: beforeDraft?.candidate?.graph ? "diagram_create" : "excalidraw_create_view",
        pluginRev: afterDraft.revision,
        payload: afterPayload,
      });
    }
    return;
  }

  if (action === "accept") {
    const candidate = beforeDraft?.candidate ?? null;
    const summary = summarizeCandidate(candidate, afterDraft.title, false);
    const beforePayload = beforeDraft ? buildDiagramRevisionPayload(beforeDraft) : null;
    for (const target of targets) {
      await recordAiEditRevisions(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterDraft.title,
        sourceAction: candidate?.patch ? "diagram_patch" : "excalidraw_create_view",
        summary,
        beforePayload,
        beforePluginRev: beforeDraft?.revision,
        beforeTitle: beforeDraft?.title,
        afterPayload,
        afterPluginRev: afterDraft.revision,
      });
    }
    return;
  }

  if (action === "sync") {
    if (beforeDraft && !hasSceneContentChanged(beforeDraft.scene, afterDraft.scene)) return;
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterDraft.title,
        actor: "human",
        summary: "Manual canvas edit",
        sourceAction: "sync",
        pluginRev: afterDraft.revision,
        coalesceKey: `human:sync:${target.entityId}`,
        payload: afterPayload,
      });
    }
    return;
  }

  if (action === "save") {
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterDraft.title,
        actor: "human",
        summary: afterDraft.path ? `Saved ${afterDraft.path}` : "Saved diagram",
        sourceAction: "save",
        pluginRev: afterDraft.revision,
        payload: afterPayload,
      });
    }
    return;
  }

  if (action === "open" || action === "import" || action === "reloadDisk") {
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterDraft.title,
        actor: "import",
        summary:
          action === "reloadDisk"
            ? (afterDraft.path ? `Reloaded ${afterDraft.path}` : `Reloaded "${afterDraft.title}"`)
            : action === "open" && afterDraft.path
              ? `Opened ${afterDraft.path}`
              : `Imported "${afterDraft.title}"`,
        sourceAction: action,
        pluginRev: afterDraft.revision,
        payload: afterPayload,
      });
    }
    return;
  }

  if (action === "undo") {
    for (const target of targets) {
      await recordRevisionBestEffort(broker, {
        entityId: target.entityId,
        scope: target.scope,
        title: afterDraft.title,
        actor: "revert",
        summary: `Reverted "${afterDraft.title}"`,
        sourceAction: "undo",
        pluginRev: afterDraft.revision,
        payload: afterPayload,
      });
    }
  }
}

export async function restoreDiagramRevision(
  broker: HostedBroker,
  files: DiagramFiles,
  drafts: DiagramDraft[],
  rawInput: unknown,
  guard: () => void,
): Promise<{ draft: DiagramDraft; result: HostedRevisionRestoreResult }> {
  if (!isHostedRevisionRestoreInput(rawInput)) {
    throw new DiagramError("无效的版本恢复请求", 400, "invalid_input");
  }
  const entityId = normalizeRevisionEntityId(rawInput.entityId, "diagram:");
  if (!entityId) throw new DiagramError("无效的画布实体标识", 400, "invalid_input");

  const draft = entityId.startsWith("file:")
    ? drafts.find((d) => d.path === entityId.slice("file:".length))
    : drafts.find((d) => d.id === entityId);
  if (!draft) {
    throw new DiagramError("找不到对应的画布实体，无法恢复版本", 404, "diagram_unavailable");
  }

  const preferredScope: RevisionScope = rawInput.scope ?? (entityId.startsWith("file:") ? "workspace" : "session");
  let snapshot = await broker.call("revisions.get", {
    entityId,
    scope: preferredScope,
    revId: rawInput.targetRevId,
  });
  if (!snapshot && !rawInput.scope) {
    const altScope: RevisionScope = preferredScope === "workspace" ? "session" : "workspace";
    snapshot = await broker.call("revisions.get", {
      entityId,
      scope: altScope,
      revId: rawInput.targetRevId,
    });
  }
  if (!snapshot) {
    throw new DiagramError(`未找到历史版本 ${rawInput.targetRevId}`, 404, "rev_not_found");
  }
  if (snapshot.payload.format !== EXCALIDRAW_REVISION_FORMAT || snapshot.payload.encoding !== "json") {
    throw new DiagramError(`不兼容的快照格式: ${snapshot.payload.format}`, 409, "incompatible_snapshot");
  }
  const rawData = snapshot.payload.data as { title?: unknown; scene?: unknown } | null;
  if (!rawData || typeof rawData !== "object") {
    throw new DiagramError("快照数据损坏", 409, "invalid_snapshot");
  }
  const restoredScene: DiagramScene = validateScene(rawData.scene);
  const restoredTitle = typeof rawData.title === "string" && rawData.title.trim() ? rawData.title.trim() : draft.title;

  draft.scene = restoredScene;
  draft.title = restoredTitle;
  draft.candidate = null;
  draft.revision += 1;
  delete draft.history;

  let diskSync: "synced" | "dirty" | "none" = "none";
  if (draft.path) {
    try {
      const currentDisk = await files.read(draft.path).catch(() => null);
      if (currentDisk && draft.diskHash && currentDisk.hash === draft.diskHash) {
        const nextHash = await files.save(draft.path, draft.scene, draft.diskHash, guard);
        draft.diskHash = nextHash;
        draft.savedRevision = draft.revision;
        diskSync = "synced";
      } else {
        diskSync = "dirty";
      }
    } catch {
      diskSync = "dirty";
    }
  }

  const nextPayload = buildDiagramRevisionPayload(draft);
  const summary = `Reverted to v${snapshot.seq}`;
  const recorded = await broker.call("revisions.record", {
    entityId,
    scope: snapshot.scope,
    title: draft.title,
    actor: "revert",
    summary,
    sourceAction: "revision_restore",
    pluginRev: draft.revision,
    revertedFromRevId: snapshot.revId,
    payload: nextPayload,
  });

  const aliasEntityIds: string[] = [];
  // Keep secondary alias (draft.id <-> file:<path>) in sync if both exist
  for (const target of entityTargetsForDraft(draft)) {
    if (target.entityId === entityId && target.scope === snapshot.scope) continue;
    if (target.entityId !== entityId && !aliasEntityIds.includes(target.entityId)) {
      aliasEntityIds.push(target.entityId);
    }
    await recordRevisionBestEffort(broker, {
      entityId: target.entityId,
      scope: target.scope,
      title: draft.title,
      actor: "revert",
      summary,
      sourceAction: "revision_restore",
      pluginRev: draft.revision,
      revertedFromRevId: snapshot.revId,
      payload: nextPayload,
    });
  }

  return {
    draft,
    result: {
      entityId,
      ...(aliasEntityIds.length > 0 ? { aliasEntityIds } : {}),
      restoredToRevId: snapshot.revId,
      restoredToSeq: snapshot.seq,
      newRevId: recorded.meta.revId,
      newSeq: recorded.meta.seq,
      pluginRev: draft.revision,
      title: draft.title,
      diskSync,
    },
  };
}
