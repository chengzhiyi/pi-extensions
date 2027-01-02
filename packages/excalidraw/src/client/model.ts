import { validateScene, type DiagramDraft, type DiagramScene } from "../contract/diagrams.ts";
import { HttpError } from "./api.ts";
import { diagramAction } from "./api.ts";
import { canvasBusy } from "./interaction.ts";
const backupKey = (session: string, id: string) => `pi-diagram:${session}:${id}`;
export interface DiagramState { draft: DiagramDraft | null; scene: DiagramScene | null; unsynced: boolean; busy: boolean; error: string; recovered: DiagramScene | null; unavailable: boolean; diskChanged: boolean; autoApplyFailedId: string | null }
function unavailable(error: unknown) {
  return error instanceof HttpError && error.status === 404 && (error.reason === "diagram_unavailable" || (!error.reason && error.message === "图稿不属于当前会话或服务已重启，请重新打开已保存文件"));
}
/** Native scene is authoritative. Sync is serialized; old responses never replace newer hand edits. */
export class DiagramModel {
  private state: DiagramState = { draft: null, scene: null, unsynced: false, busy: false, error: "", recovered: null, unavailable: false, diskChanged: false, autoApplyFailedId: null };
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  private queue: Promise<unknown> = Promise.resolve();
  private version = 0;
  private fingerprint = "";
  private applying = false;
  private failedCandidateIds = new Set<string>();
  private dismissedDiskHash: string | null = null;
  readonly sessionId: string;
  readonly id: string;
  constructor(sessionId: string, id: string) { this.sessionId = sessionId; this.id = id; }
  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  private set(update: Partial<DiagramState>) { this.state = { ...this.state, ...update }; for (const l of this.listeners) l(); }
  private backup(scene: DiagramScene) {
    try { localStorage.setItem(backupKey(this.sessionId, this.id), JSON.stringify(scene)); }
    catch { this.set({ error: "浏览器草稿备份失败，请尽快保存或下载源文件。" }); }
  }
  /** Recovery is explicit and always imports into a new ID; never overwrite the unavailable draft. */
  recoveryScene(): DiagramScene | null {
    if (this.state.scene) return this.state.scene;
    try { const raw = localStorage.getItem(backupKey(this.sessionId, this.id)); return raw ? validateScene(JSON.parse(raw)) : null; }
    catch { return null; }
  }
  private failure(error: unknown) {
    this.set({ error: error instanceof Error ? error.message : String(error), ...(unavailable(error) ? { unavailable: true } : {}) });
  }
  async refresh(signal?: AbortSignal, opts?: { checkDisk?: boolean }) {
    if (this.state.unavailable) return;
    const version = this.version;
    try {
      const draft = await diagramAction<DiagramDraft>(this.sessionId, "get", { id: this.id, ...(opts?.checkDisk ? { checkDisk: true } : {}) }, signal);
      if (signal?.aborted || version !== this.version || this.state.busy || this.state.unsynced) return;
      const diskChanged = !!draft.externalDiskHash && draft.externalDiskHash !== this.dismissedDiskHash;
      if (!this.state.draft) {
        let recovered: DiagramScene | null = null;
        try { const raw = localStorage.getItem(backupKey(this.sessionId, this.id)); if (raw) { const backup = validateScene(JSON.parse(raw)); if (JSON.stringify(backup) !== JSON.stringify(draft.scene)) recovered = backup; } } catch { /* Invalid backup is never applied. */ }
        this.fingerprint = JSON.stringify(draft.scene);
        this.set({ draft, scene: draft.scene, recovered, error: "", diskChanged });
      } else if (draft.revision !== this.state.draft.revision) {
        // Tool previews and editors are different realms. A clean observer must follow the
        // authoritative checkpoint, not treat every edit from its sibling as a conflict.
        // The version/busy/unsynced checks above protect local work; sync still uses CAS.
        if (draft.revision === draft.savedRevision) localStorage.removeItem(backupKey(this.sessionId, this.id));
        this.fingerprint = JSON.stringify(draft.scene);
        this.set({ draft, scene: draft.scene, error: "", diskChanged });
      } else this.set({ draft, diskChanged });
    } catch (error) { if (!signal?.aborted) this.failure(error); }
  }
  change(scene: DiagramScene) {
    try {
      const valid = validateScene(scene), fingerprint = JSON.stringify(valid);
      if (fingerprint === this.fingerprint) return;
      this.fingerprint = fingerprint; this.version++;
      this.set({ scene: valid, unsynced: true }); this.backup(valid);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { void this.flush().catch(() => {}); }, 350);
    } catch (error) { this.set({ error: error instanceof Error ? error.message : String(error) }); }
  }
  async reload() {
    await this.queue.catch(() => {});
    const draft = await diagramAction<DiagramDraft>(this.sessionId, "get", { id: this.id, checkDisk: true });
    this.version++; this.fingerprint = JSON.stringify(draft.scene);
    const diskChanged = !!draft.externalDiskHash && draft.externalDiskHash !== this.dismissedDiskHash;
    this.set({ draft, scene: draft.scene, unsynced: false, error: "", recovered: null, unavailable: false, diskChanged });
  }
  /** Authoritative reload triggered by host revisionChanged (restore/undo/agent edit): cancels pending debounce saves first. */
  async forceReloadFromHost() {
    clearTimeout(this.timer);
    localStorage.removeItem(backupKey(this.sessionId, this.id));
    await this.serial(async () => {
      const draft = await diagramAction<DiagramDraft>(this.sessionId, "get", { id: this.id, checkDisk: true });
      this.version++; this.fingerprint = JSON.stringify(draft.scene);
      const diskChanged = !!draft.externalDiskHash && draft.externalDiskHash !== this.dismissedDiskHash;
      this.set({ draft, scene: draft.scene, unsynced: false, error: "", recovered: null, unavailable: false, diskChanged, autoApplyFailedId: null });
    });
  }
  async reloadFromDisk() {
    clearTimeout(this.timer);
    return this.serial(async () => {
      const current = this.state.draft;
      if (!current) return;
      this.set({ busy: true, error: "" });
      try {
        const next = await diagramAction<DiagramDraft>(this.sessionId, "reloadDisk", { id: this.id, revision: current.revision });
        localStorage.removeItem(backupKey(this.sessionId, this.id));
        this.dismissedDiskHash = null;
        this.version++; this.fingerprint = JSON.stringify(next.scene);
        this.set({ draft: next, scene: next.scene, unsynced: false, error: "", recovered: null, unavailable: false, diskChanged: false });
      } catch (error) { this.failure(error); throw error; }
      finally { this.set({ busy: false }); }
    });
  }
  dismissDiskChange() {
    this.dismissedDiskHash = this.state.draft?.externalDiskHash ?? null;
    this.set({ diskChanged: false });
  }
  restore() { if (this.state.recovered) { const scene = this.state.recovered; this.set({ recovered: null }); this.change(scene); } }
  dismissRecovery() { this.set({ recovered: null }); }
  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.queue.catch(() => {}).then(operation);
    this.queue = work; return work;
  }
  private async sync() {
    while (this.state.unsynced) {
      const { draft, scene } = this.state;
      if (!draft || !scene) throw new Error("图稿未加载");
      const version = this.version;
      const next = await diagramAction<DiagramDraft>(this.sessionId, "sync", { id: this.id, revision: draft.revision, scene });
      this.set({ draft: next, unsynced: this.version !== version });
    }
  }
  flush() { clearTimeout(this.timer); return this.serial(async () => { try { await this.sync(); } catch (e) { this.failure(e); throw e; } }); }
  async initialize(materialize: (scene: DiagramScene, candidate: NonNullable<DiagramDraft["candidate"]>) => DiagramScene) {
    const { draft } = this.state;
    if (!draft?.candidate || draft.revision !== 0 || draft.scene.elements.length || draft.candidate.patch) return;
    return this.applyCandidate(materialize);
  }
  async applyCandidate(materialize: (scene: DiagramScene, candidate: NonNullable<DiagramDraft["candidate"]>) => DiagramScene) {
    const { draft, recovered, unsynced, busy } = this.state;
    const candidate = draft?.candidate;
    if (this.state.unavailable || this.applying || !draft || !candidate || recovered || unsynced || busy || canvasBusy()) return;
    if (candidate.baseRevision !== draft.revision || this.failedCandidateIds.has(candidate.id)) return;
    const initial = draft.revision === 0 && !draft.scene.elements.length && !candidate.patch;
    this.applying = true;
    try {
      const scene = materialize(draft.scene, candidate);
      await this.mutate(initial ? "initialize" : "accept", { scene });
    } catch (error) {
      // Another iframe may have applied the same candidate, or a concurrent hand edit may have
      // advanced revision. Reload cleanly when this realm has no unsynced local work.
      if (error instanceof HttpError && error.status === 409 && !this.state.unsynced && !this.state.recovered) {
        await this.reload();
      } else {
        this.failedCandidateIds.add(candidate.id);
        this.set({ autoApplyFailedId: candidate.id, error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    } finally {
      this.applying = false;
    }
  }
  async undo(candidateId?: string) {
    return this.mutate("undo", candidateId ? { candidateId } : {});
  }
  async mutate(action: "save" | "accept" | "reject" | "initialize" | "undo", extra: object = {}) {
    return this.serial(async () => {
      this.set({ busy: true, error: "" });
      try {
        await this.sync();
        const draft = this.state.draft!;
        const version = this.version;
        const payload = action === "undo"
          ? { id: this.id, revision: draft.revision, ...extra }
          : { id: this.id, revision: draft.revision, candidateId: draft.candidate?.id, ...extra };
        const next = await diagramAction<DiagramDraft>(this.sessionId, action, payload);
        if (this.version === version) { this.fingerprint = JSON.stringify(next.scene); this.set({ scene: next.scene, unsynced: false }); }
        if (draft.candidate && !next.candidate) this.failedCandidateIds.delete(draft.candidate.id);
        this.set({ draft: next, autoApplyFailedId: next.candidate ? this.state.autoApplyFailedId : null });
        if ((action === "accept" || action === "initialize" || action === "undo") && this.state.scene) {
          if (next.revision === next.savedRevision) localStorage.removeItem(backupKey(this.sessionId, this.id));
          else this.backup(this.state.scene);
        }
        if (action === "save" && !this.state.unsynced) localStorage.removeItem(backupKey(this.sessionId, this.id));
      } catch (error) { this.failure(error); throw error; }
      finally { this.set({ busy: false }); }
    });
  }
  dispose() { clearTimeout(this.timer); this.listeners.clear(); }
  /** Keep the data model after tab close; its small native snapshot is also backed up locally. */
  suspend() { clearTimeout(this.timer); if (this.state.unsynced && !this.state.unavailable) void this.flush().catch(() => {}); }
}
/** Flush live hand edits before sending. Unavailable drafts retain their backup for explicit recovery. */
export async function flushDiagramModels(sessionId: string) {
  await Promise.all([...models.values()].filter(m => m.sessionId === sessionId && m.getSnapshot().unsynced && !m.getSnapshot().unavailable).map(m => m.flush()));
}
export async function forceReloadDiagramModels(sessionId: string, entityId?: string) {
  const filePath = entityId && entityId.startsWith("file:") ? entityId.slice("file:".length) : null;
  const matched = [...models.values()].filter(m => {
    if (m.sessionId !== sessionId) return false;
    if (!entityId) return true;
    if (m.id === entityId) return true;
    return filePath !== null && m.getSnapshot().draft?.path === filePath;
  });
  await Promise.all(matched.map(m => m.forceReloadFromHost()));
}
const models = new Map<string, DiagramModel>();
export function modelStatus() { return {dirty: [...models.values()].some(m => m.getSnapshot().unsynced), busy: [...models.values()].some(m => m.getSnapshot().busy)}; }
export function disposeModels() { for (const m of models.values()) m.dispose(); models.clear(); }
export function diagramModel(session: string, id: string) {
  const key = JSON.stringify([session, id]);
  let model = models.get(key); if (!model) { model = new DiagramModel(session, id); models.set(key, model); }
  return model;
}
