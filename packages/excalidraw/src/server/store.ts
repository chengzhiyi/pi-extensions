import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { DiagramError, emptyScene, identifier, label, MAX_HISTORY, record, validateDrawing, validateGraph, validatePatch, validateScene, type DiagramDraft, type DiagramHistoryEntry, type DiagramScene, type DiagramSummary, type SceneElement } from "../contract/diagrams.ts";
import type { DiagramFiles } from "./files.ts";
import { diagramReference } from "../contract/reference.ts";

const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
const VOLATILE_ELEMENT_KEYS = new Set(["index", "version", "versionNonce", "updated", "seed"]);
const NULLABLE_DEFAULT_KEYS = new Set(["frameId", "containerId", "startBinding", "endBinding", "lastCommittedPoint", "link", "roundness"]);

function canonicalElement(element: SceneElement): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(element).sort()) {
    if (VOLATILE_ELEMENT_KEYS.has(key)) continue;
    const value = element[key];
    if (value === undefined) continue;
    if (key === "isDeleted" && value === false) continue;
    if (key === "locked" && value === false) continue;
    if (key === "boundElements" && (value === null || (Array.isArray(value) && value.length === 0))) continue;
    if (key === "groupIds" && Array.isArray(value) && value.length === 0) continue;
    if (NULLABLE_DEFAULT_KEYS.has(key) && value === null) continue;
    out[key] = value;
  }
  return out;
}

export function hasSceneContentChanged(prev: DiagramScene, next: DiagramScene): boolean {
  if (prev.appState.viewBackgroundColor !== next.appState.viewBackgroundColor) return true;
  if (prev.elements.length !== next.elements.length) return true;
  for (let i = 0; i < prev.elements.length; i++) {
    if (JSON.stringify(canonicalElement(prev.elements[i]!)) !== JSON.stringify(canonicalElement(next.elements[i]!))) return true;
  }
  return false;
}

/** Session-owned domain model. The plugin persists checkpoints around each operation. */
export class DiagramStore {
  constructor(private readonly files: DiagramFiles) {}
  private readonly scopes = new Map<string, Map<string, DiagramDraft>>();
  private readonly saving = new Set<string>();
  private readonly focused = new Map<string, string>();
  checkpoint(cwd: string, sessionId: string) {
    return structuredClone({ drafts: [...this.scope(cwd, sessionId).values()], focused: this.focused.get(this.scopeKey(cwd, sessionId)) ?? null });
  }
  restoreCheckpoint(cwd: string, sessionId: string, state: { drafts: DiagramDraft[]; focused: string | null }) {
    this.scopes.set(this.scopeKey(cwd, sessionId), new Map(state.drafts.map(draft => [draft.id, draft])));
    if (state.focused) this.focused.set(this.scopeKey(cwd, sessionId), state.focused);
  }
  private scopeKey(cwd: string, sessionId: string) { return JSON.stringify([cwd, sessionId]); }
  private scope(cwd: string, sessionId: string) {
    const key = JSON.stringify([cwd, sessionId]);
    let map = this.scopes.get(key); if (!map) { map = new Map(); this.scopes.set(key, map); }
    return map;
  }
  private draft(cwd: string, sessionId: string, id: unknown) {
    const draft = this.scope(cwd, sessionId).get(identifier(id));
    if (!draft) throw new DiagramError("图稿不属于当前会话或服务已重启，请重新打开已保存文件", 404, "diagram_unavailable");
    return draft;
  }
  private expected(draft: DiagramDraft, revision: unknown) {
    if (revision !== draft.revision || this.saving.has(draft.id)) throw new DiagramError("图稿修订已变化或正在保存，请刷新后重试；本地草稿仍可下载", 409);
  }
  list(cwd: string, sessionId: string): DiagramSummary[] { return [...this.scope(cwd, sessionId).values()].map(d => ({ id: d.id, title: d.title, revision: d.revision, path: d.path, savedRevision: d.savedRevision, pending: !!d.candidate })); }
  private add(cwd: string, sessionId: string, title: string) {
    const map = this.scope(cwd, sessionId);
    if (map.size >= 100) throw new DiagramError("当前会话图稿已达 100 份上限");
    const draft: DiagramDraft = { id: randomUUID(), title, revision: 0, scene: emptyScene(), path: null, diskHash: null, savedRevision: null, candidate: null };
    map.set(draft.id, draft); this.focused.set(this.scopeKey(cwd, sessionId), draft.id); return draft;
  }
  tool(cwd: string, sessionId: string, action: string, input: unknown) {
    if (!record(input)) throw new DiagramError("绘图工具输入无效");
    if (action === "reference") return structuredClone(diagramReference);
    if (action === "create") {
      const graph = validateGraph(input.graph), title = label(input.title);
      const draft = this.add(cwd, sessionId, title);
      const candidateId = randomUUID();
      draft.candidate = { id: candidateId, baseRevision: draft.revision, graph };
      return { id: draft.id, title, revision: draft.revision, candidateId, status: "pending_canvas_acceptance", message: "结构已建立，图稿将在对话中自动呈现并可直接编辑，无需用户接受首次创建。尚未保存文件或生成 PNG。" };
    }
    if (action === "view") {
      const elements = validateDrawing(input.elements);
      const title = input.title === undefined ? "Excalidraw" : label(input.title);
      const draft = input.id === undefined ? this.add(cwd, sessionId, title) : this.draft(cwd, sessionId, input.id);
      if (input.id !== undefined) {
        this.expected(draft, input.baseRevision);
        if (draft.candidate) throw new DiagramError("请先等待或处理上一条待应用修改", 409);
      }
      const candidateId = randomUUID();
      draft.candidate = { id: candidateId, baseRevision: draft.revision, elements };
      return { id: draft.id, title: draft.title, revision: draft.revision, candidateId, status: input.id === undefined ? "pending_canvas" : "applied_on_canvas", message: input.id === undefined ? "图稿将在对话中自动呈现并可直接编辑，无需用户接受首次创建。尚未写入工作区或导出图片。" : "修改将自动应用到画布，用户可随时撤回。若期间有手动编辑则自动保留原图并提示冲突。尚未写入工作区或导出图片。" };
    }
    const draft = this.draft(cwd, sessionId, input.id ?? (action === "read" ? this.focused.get(this.scopeKey(cwd, sessionId)) : undefined));
    if (action === "read") {
      const selected = input.elementIds === undefined ? null : Array.isArray(input.elementIds) && input.elementIds.length <= 100 ? new Set(input.elementIds.map(identifier)) : (() => { throw new DiagramError("元素读取范围无效"); })();
      const all = draft.scene.elements.filter(e => !e.isDeleted);
      const live = selected ? all.filter(e => selected.has(e.id) || (e.containerId && selected.has(e.containerId))) : all.slice(0, 100);
      return { totalElements: all.length, truncated: !selected && all.length > live.length, id: draft.id, title: draft.title, revision: draft.revision, saved: draft.revision === draft.savedRevision, pending: !!draft.candidate,
        elements: live.map(e => ({ id: e.id, type: e.type, x: e.x, y: e.y, width: e.width, height: e.height, ...(e.text === undefined ? {} : { text: e.text }), ...(e.containerId ? { containerId: e.containerId } : {}), ...(e.startBinding ? { startBinding: e.startBinding } : {}), ...(e.endBinding ? { endBinding: e.endBinding } : {}), ...Object.fromEntries(["strokeColor", "backgroundColor", "strokeStyle", "fontSize", "groupIds", "customData"].filter(k => e[k] !== undefined).map(k => [k, e[k]])) })) };
    }
    if (action !== "patch") throw new DiagramError("未知绘图工具");
    this.expected(draft, input.baseRevision);
    if (draft.candidate) throw new DiagramError("请先等待或处理上一条待应用修改", 409);
    const patch = validatePatch(input.patch, draft.scene);
    const candidateId = randomUUID();
    draft.candidate = { id: candidateId, baseRevision: draft.revision, patch };
    return { id: draft.id, title: draft.title, revision: draft.revision, candidateId, status: "applied_on_canvas", message: "修改将自动应用到画布，用户可随时撤回。若期间有手动编辑则自动保留原图并提示冲突。" };
  }
  private async reconcileDisk(draft: DiagramDraft, guard: () => void): Promise<string | null> {
    if (!draft.path || this.saving.has(draft.id) || draft.candidate) return null;
    let loaded: { scene: DiagramScene; hash: string };
    try { loaded = await this.files.read(draft.path); } catch { return null; }
    guard();
    if (loaded.hash === draft.diskHash) return null;
    if (draft.revision === draft.savedRevision) {
      draft.scene = loaded.scene;
      draft.diskHash = loaded.hash;
      draft.revision++;
      draft.savedRevision = draft.revision;
      return null;
    }
    return loaded.hash;
  }
  async action(cwd: string, sessionId: string, action: string, input: Record<string, unknown>, guard: () => void) {
    guard();
    if (action === "list") return this.list(cwd, sessionId);
    if (action === "new") return structuredClone(this.add(cwd, sessionId, "未命名图稿"));
    if (action === "open") {
      const prior = [...this.scope(cwd, sessionId).values()].find(d => d.path === input.path);
      // Reopening a file with unsaved edits focuses and preserves the existing draft rather than failing or overwriting.
      if (prior && prior.revision !== prior.savedRevision) {
        const externalDiskHash = await this.reconcileDisk(prior, guard);
        this.focused.set(this.scopeKey(cwd, sessionId), prior.id);
        return { ...structuredClone(prior), ...(externalDiskHash ? { externalDiskHash } : {}) };
      }
      const loaded = await this.files.read(input.path); guard();
      const latestPrior = [...this.scope(cwd, sessionId).values()].find(d => d.path === input.path);
      if (latestPrior) {
        if (latestPrior.revision !== latestPrior.savedRevision) {
          this.focused.set(this.scopeKey(cwd, sessionId), latestPrior.id);
          return { ...structuredClone(latestPrior), ...(loaded.hash !== latestPrior.diskHash ? { externalDiskHash: loaded.hash } : {}) };
        }
        if (latestPrior.diskHash !== loaded.hash) {
          latestPrior.scene = loaded.scene;
          latestPrior.diskHash = loaded.hash;
          latestPrior.revision++;
          latestPrior.savedRevision = latestPrior.revision;
        }
        this.focused.set(this.scopeKey(cwd, sessionId), latestPrior.id);
        return structuredClone(latestPrior);
      }
      const draft = this.add(cwd, sessionId, basename(input.path as string, ".excalidraw"));
      draft.scene = loaded.scene; draft.path = input.path as string; draft.diskHash = loaded.hash; draft.savedRevision = 0;
      return structuredClone(draft);
    }
    if (action === "import") {
      const scene = validateScene(input.scene);
      const draft = this.add(cwd, sessionId, typeof input.title === "string" ? label(input.title) : "导入图稿");
      draft.scene = scene; return structuredClone(draft);
    }
    const draft = this.draft(cwd, sessionId, input.id);
    if (action === "get") {
      if (input.checkDisk === true) {
        const externalDiskHash = await this.reconcileDisk(draft, guard);
        return { ...structuredClone(draft), ...(externalDiskHash ? { externalDiskHash } : {}) };
      }
      return structuredClone(draft);
    }
    if (action === "focus") { this.focused.set(this.scopeKey(cwd, sessionId), draft.id); return { id: draft.id }; }
    this.expected(draft, input.revision);
    if (action === "sync") {
      const nextScene = validateScene(input.scene);
      const contentChanged = hasSceneContentChanged(draft.scene, nextScene);
      const keepClean = draft.path !== null && draft.revision === draft.savedRevision && !contentChanged;
      draft.scene = nextScene;
      draft.revision++;
      if (keepClean) draft.savedRevision = draft.revision;
      if (!contentChanged && draft.history?.length) {
        const last = draft.history[draft.history.length - 1]!;
        if (last.afterRevision === draft.revision - 1) last.afterRevision = draft.revision;
      }
      return structuredClone(draft);
    }
    if (action === "reloadDisk") {
      if (draft.candidate) throw new DiagramError("请先接受或拒绝修改候选");
      if (!draft.path) throw new DiagramError("当前图稿尚未关联工作区文件");
      const loaded = await this.files.read(draft.path); guard();
      draft.scene = loaded.scene;
      draft.diskHash = loaded.hash;
      draft.revision++;
      draft.savedRevision = draft.revision;
      delete draft.history;
      return structuredClone(draft);
    }
    if (action === "initialize" || action === "accept" || action === "reject") {
      const candidate = draft.candidate;
      if (!candidate || candidate.id !== input.candidateId) throw new DiagramError("候选已变化", 409);
      if (action === "initialize" && (draft.revision !== 0 || draft.scene.elements.length || candidate.patch)) throw new DiagramError("只能自动呈现尚未编辑的新图稿", 409);
      if (action === "accept" || action === "initialize") {
        if (candidate.baseRevision !== draft.revision) throw new DiagramError("候选基于旧图稿，不能覆盖最新手改；请拒绝后重新生成", 409);
        const nextScene = validateScene(input.scene);
        if (action === "accept" && (draft.revision > 0 || draft.scene.elements.length > 0 || !!candidate.patch)) {
          const history: DiagramHistoryEntry[] = draft.history ? [...draft.history] : [];
          history.push({ id: candidate.id, candidateId: candidate.id, beforeRevision: draft.revision, afterRevision: draft.revision + 1, scene: structuredClone(draft.scene) });
          while (history.length > MAX_HISTORY || (history.length > 1 && new TextEncoder().encode(JSON.stringify(history)).length > MAX_HISTORY_BYTES)) history.shift();
          draft.history = history;
        }
        draft.scene = nextScene; draft.revision++;
      }
      draft.candidate = null; return structuredClone(draft);
    }
    if (action === "undo") {
      if (draft.candidate) throw new DiagramError("请先处理待确认的修改候选", 409);
      if (!draft.history?.length) throw new DiagramError("没有可撤回的 AI 修改", 400, "no_history");
      const idx = input.candidateId === undefined ? draft.history.length - 1 : draft.history.findIndex(entry => entry.candidateId === identifier(input.candidateId));
      if (idx === -1) throw new DiagramError("该 AI 修改已撤回或超出可撤回历史", 409, "history_not_found");
      const entry = draft.history[idx]!;
      draft.scene = structuredClone(entry.scene);
      draft.revision++;
      if (draft.path !== null && draft.savedRevision === entry.beforeRevision) draft.savedRevision = draft.revision;
      const remaining = draft.history.slice(0, idx);
      if (remaining.length > 0) draft.history = remaining;
      else delete draft.history;
      return structuredClone(draft);
    }
    if (action === "save") {
      if (draft.candidate) throw new DiagramError("请先接受或拒绝修改候选");
      const revision = draft.revision;
      const expected = input.path === draft.path ? draft.diskHash : null;
      this.saving.add(draft.id);
      try {
        const hash = await this.files.save(input.path, draft.scene, expected, () => { guard(); if (draft.revision !== revision) throw new DiagramError("保存期间图稿已修改", 409); });
        draft.path = input.path as string; draft.diskHash = hash; draft.savedRevision = revision;
        return structuredClone(draft);
      } finally { this.saving.delete(draft.id); }
    }
    throw new DiagramError("未知图稿操作");
  }
}
