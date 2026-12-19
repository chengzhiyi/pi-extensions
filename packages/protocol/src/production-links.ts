/**
 * Generic, style-neutral 4-plugin production manifest & incremental change-impact contract
 * connecting `pi-docs` <-> `pi-canvas` <-> `pi-3d` <-> `pi-video`.
 * Pure TypeScript with zero Node-only imports so it runs identically in host workers and browser iframes.
 */

export const PRODUCTION_MANIFEST_SCHEMA = "pi-production/v1" as const;

export type ProductionDocRole = "story" | "script" | "character" | "director-notes";

export interface ProductionDocLink {
  docId: string;
  path: string;
  role: ProductionDocRole;
  title?: string;
}

export interface ProductionCharacterLink {
  characterId: string;
  name: string;
  docRef?: string;
  rigAssetPath?: string;
  voiceProfileId?: string;
  lockedByHuman?: boolean;
}

export interface ProductionSceneLink {
  sceneId: string;
  title: string;
  scene3dPath?: string;
  canvasNodeId?: string;
  cameraIds: string[];
  lockedByHuman?: boolean;
}

export interface ProductionShotLink {
  shotId: string;
  sceneId: string;
  canvasNodeId?: string;
  cameraId?: string;
  startSec: number;
  endSec: number;
  lineIds: string[];
  lockedByHuman: boolean;
  revision: number;
  title?: string;
  docRef?: string;
}

export interface ProductionLineLink {
  lineId: string;
  characterId: string;
  shotId: string;
  text: string;
  textHash: string;
  selectedTakeId?: string;
  audioId?: string;
  lockedByHuman: boolean;
}

export interface ProductionAudioLink {
  audioId: string;
  lineId: string;
  path: string;
  sha256: string;
  durationSec: number;
}

export interface ProductionManifestState {
  docs: ProductionDocLink[];
  characters: ProductionCharacterLink[];
  scenes: ProductionSceneLink[];
  shots: ProductionShotLink[];
  lines: ProductionLineLink[];
  audio: ProductionAudioLink[];
}

export interface ProductionManifestSnapshot {
  snapshotId: string;
  createdAt: number;
  note: string;
  state: ProductionManifestState;
}

export interface ProductionManifest extends ProductionManifestState {
  schema: typeof PRODUCTION_MANIFEST_SCHEMA;
  projectId?: string;
  title?: string;
  updatedAt?: number;
  snapshots: ProductionManifestSnapshot[];
}

export interface ProductionChangeInput {
  changedLineIds?: readonly string[];
  changedShotIds?: readonly string[];
  changedCharacterIds?: readonly string[];
  changedSceneIds?: readonly string[];
  /** When true, locked items are included in affected sets rather than skipped. Defaults to false. */
  includeLocked?: boolean;
}

export interface ProductionLockedSkip {
  kind: "character" | "scene" | "shot" | "line";
  id: string;
  reason: string;
}

export type ProductionRecommendedActionKind =
  | "regenerate-tts"
  | "retime-shot"
  | "rerender-scene"
  | "review-storyboard"
  | "recompose-video";

export interface ProductionRecommendedAction {
  plugin: "docs" | "canvas" | "3d" | "video";
  action: ProductionRecommendedActionKind;
  targetIds: string[];
  reason: string;
}

export interface ProductionChangeImpact {
  affectedLineIds: string[];
  affectedAudioIds: string[];
  affectedShotIds: string[];
  affectedSceneIds: string[];
  humanLockedSkipped: ProductionLockedSkip[];
  recommendedActions: ProductionRecommendedAction[];
}

const VALID_DOC_ROLES = new Set<ProductionDocRole>(["story", "script", "character", "director-notes"]);
const MAX_SNAPSHOTS = 50;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function cleanId(value: unknown, max = 120): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

function cleanOptionalString(value: unknown, max = 512): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function cleanRelativePath(value: unknown, max = 1024): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim().replace(/\\/g, "/").replace(/^\.?\/+/, "");
  if (!cleaned || cleaned.length > max || cleaned.includes("..") || /[\x00-\x1f]/.test(cleaned)) return undefined;
  return cleaned;
}

function cleanStringList(value: unknown, maxItems = 500): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxItems) break;
    const id = cleanId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function nonNegativeSec(value: unknown, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return Math.round(value * 1000) / 1000;
}

/** Deterministic, browser- and Node-safe text fingerprint (64-bit dual FNV-1a hex). */
export function hashProductionText(text: string): string {
  const normalized = text.replace(/\r\n?/g, "\n").trim();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function normalizeState(raw: Record<string, unknown>): ProductionManifestState {
  const docs: ProductionDocLink[] = [];
  const seenDocs = new Set<string>();
  for (const entry of Array.isArray(raw.docs) ? raw.docs : []) {
    if (!isRecord(entry)) continue;
    const docId = cleanId(entry.docId);
    const path = cleanRelativePath(entry.path) ?? "";
    const role = typeof entry.role === "string" && VALID_DOC_ROLES.has(entry.role as ProductionDocRole)
      ? (entry.role as ProductionDocRole)
      : "script";
    if (!docId || seenDocs.has(docId)) continue;
    seenDocs.add(docId);
    const title = cleanOptionalString(entry.title, 200);
    docs.push({ docId, path, role, ...(title ? { title } : {}) });
  }

  const characters: ProductionCharacterLink[] = [];
  const seenChars = new Set<string>();
  for (const entry of Array.isArray(raw.characters) ? raw.characters : []) {
    if (!isRecord(entry)) continue;
    const characterId = cleanId(entry.characterId);
    const name = cleanOptionalString(entry.name, 160) ?? characterId;
    if (!characterId || seenChars.has(characterId)) continue;
    seenChars.add(characterId);
    const docRef = cleanOptionalString(entry.docRef, 256);
    const rigAssetPath = cleanRelativePath(entry.rigAssetPath);
    const voiceProfileId = cleanOptionalString(entry.voiceProfileId, 160);
    characters.push({
      characterId,
      name,
      ...(docRef ? { docRef } : {}),
      ...(rigAssetPath ? { rigAssetPath } : {}),
      ...(voiceProfileId ? { voiceProfileId } : {}),
      ...(typeof entry.lockedByHuman === "boolean" ? { lockedByHuman: entry.lockedByHuman } : {}),
    });
  }

  const scenes: ProductionSceneLink[] = [];
  const seenScenes = new Set<string>();
  for (const entry of Array.isArray(raw.scenes) ? raw.scenes : []) {
    if (!isRecord(entry)) continue;
    const sceneId = cleanId(entry.sceneId);
    if (!sceneId || seenScenes.has(sceneId)) continue;
    seenScenes.add(sceneId);
    const title = cleanOptionalString(entry.title, 200) ?? sceneId;
    const scene3dPath = cleanRelativePath(entry.scene3dPath);
    const canvasNodeId = cleanOptionalString(entry.canvasNodeId, 120);
    scenes.push({
      sceneId,
      title,
      ...(scene3dPath ? { scene3dPath } : {}),
      ...(canvasNodeId ? { canvasNodeId } : {}),
      cameraIds: cleanStringList(entry.cameraIds, 128),
      ...(typeof entry.lockedByHuman === "boolean" ? { lockedByHuman: entry.lockedByHuman } : {}),
    });
  }

  const shots: ProductionShotLink[] = [];
  const seenShots = new Set<string>();
  for (const entry of Array.isArray(raw.shots) ? raw.shots : []) {
    if (!isRecord(entry)) continue;
    const shotId = cleanId(entry.shotId);
    if (!shotId || seenShots.has(shotId)) continue;
    seenShots.add(shotId);
    const sceneId = cleanId(entry.sceneId);
    const startSec = nonNegativeSec(entry.startSec, 0);
    const rawEnd = nonNegativeSec(entry.endSec, startSec);
    const endSec = rawEnd >= startSec ? rawEnd : startSec;
    const revision = typeof entry.revision === "number" && Number.isSafeInteger(entry.revision) && entry.revision >= 1
      ? entry.revision
      : 1;
    const canvasNodeId = cleanOptionalString(entry.canvasNodeId, 120);
    const cameraId = cleanOptionalString(entry.cameraId, 120);
    const title = cleanOptionalString(entry.title, 200);
    const docRef = cleanOptionalString(entry.docRef, 256);
    shots.push({
      shotId,
      sceneId,
      ...(canvasNodeId ? { canvasNodeId } : {}),
      ...(cameraId ? { cameraId } : {}),
      startSec,
      endSec,
      lineIds: cleanStringList(entry.lineIds, 500),
      lockedByHuman: entry.lockedByHuman === true,
      revision,
      ...(title ? { title } : {}),
      ...(docRef ? { docRef } : {}),
    });
  }

  const lines: ProductionLineLink[] = [];
  const seenLines = new Set<string>();
  for (const entry of Array.isArray(raw.lines) ? raw.lines : []) {
    if (!isRecord(entry)) continue;
    const lineId = cleanId(entry.lineId);
    if (!lineId || seenLines.has(lineId)) continue;
    seenLines.add(lineId);
    const text = typeof entry.text === "string" ? entry.text.slice(0, 16_000) : "";
    const textHash = cleanOptionalString(entry.textHash, 128) ?? hashProductionText(text);
    const selectedTakeId = cleanOptionalString(entry.selectedTakeId, 120);
    const audioId = cleanOptionalString(entry.audioId, 120);
    lines.push({
      lineId,
      characterId: cleanId(entry.characterId),
      shotId: cleanId(entry.shotId),
      text,
      textHash,
      ...(selectedTakeId ? { selectedTakeId } : {}),
      ...(audioId ? { audioId } : {}),
      lockedByHuman: entry.lockedByHuman === true,
    });
  }

  const audio: ProductionAudioLink[] = [];
  const seenAudio = new Set<string>();
  for (const entry of Array.isArray(raw.audio) ? raw.audio : []) {
    if (!isRecord(entry)) continue;
    const audioId = cleanId(entry.audioId);
    if (!audioId || seenAudio.has(audioId)) continue;
    seenAudio.add(audioId);
    audio.push({
      audioId,
      lineId: cleanId(entry.lineId),
      path: cleanRelativePath(entry.path) ?? "",
      sha256: cleanOptionalString(entry.sha256, 128) ?? "",
      durationSec: nonNegativeSec(entry.durationSec, 0),
    });
  }

  return { docs, characters, scenes, shots, lines, audio };
}

function cloneState(state: ProductionManifestState): ProductionManifestState {
  return JSON.parse(JSON.stringify({
    docs: state.docs,
    characters: state.characters,
    scenes: state.scenes,
    shots: state.shots,
    lines: state.lines,
    audio: state.audio,
  })) as ProductionManifestState;
}

export function isProductionManifest(value: unknown): value is ProductionManifest {
  if (!isRecord(value)) return false;
  return (
    value.schema === PRODUCTION_MANIFEST_SCHEMA &&
    Array.isArray(value.docs) &&
    Array.isArray(value.characters) &&
    Array.isArray(value.scenes) &&
    Array.isArray(value.shots) &&
    Array.isArray(value.lines) &&
    Array.isArray(value.audio) &&
    Array.isArray(value.snapshots)
  );
}

/** Normalize raw JSON into a clean, style-neutral `pi-production/v1` manifest. */
export function normalizeProductionManifest(raw: unknown): ProductionManifest {
  const obj = isRecord(raw) ? raw : {};
  const state = normalizeState(obj);
  const snapshots: ProductionManifestSnapshot[] = [];
  const seenSnapshots = new Set<string>();
  for (const snap of Array.isArray(obj.snapshots) ? obj.snapshots.slice(-MAX_SNAPSHOTS) : []) {
    if (!isRecord(snap)) continue;
    const snapshotId = cleanId(snap.snapshotId);
    if (!snapshotId || seenSnapshots.has(snapshotId)) continue;
    seenSnapshots.add(snapshotId);
    const createdAt = typeof snap.createdAt === "number" && Number.isFinite(snap.createdAt) ? snap.createdAt : 0;
    const note = cleanOptionalString(snap.note, 300) ?? "";
    const snapState = isRecord(snap.state) ? normalizeState(snap.state) : normalizeState(snap);
    snapshots.push({ snapshotId, createdAt, note, state: snapState });
  }

  const projectId = cleanOptionalString(obj.projectId, 120);
  const title = cleanOptionalString(obj.title, 200);
  const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : undefined;

  return {
    schema: PRODUCTION_MANIFEST_SCHEMA,
    ...(projectId ? { projectId } : {}),
    ...(title ? { title } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...state,
    snapshots,
  };
}

/**
 * Compute exact incremental downstream impact across docs, storyboard shots, 3D scenes, and TTS audio
 * so editing 1 line or 1 shot pinpoints only what must be updated while respecting `lockedByHuman`.
 */
export function computeChangeImpact(
  manifest: ProductionManifest,
  input: ProductionChangeInput = {},
): ProductionChangeImpact {
  const normalized = normalizeProductionManifest(manifest);
  const includeLocked = input.includeLocked === true;

  const charById = new Map(normalized.characters.map(c => [c.characterId, c]));
  const sceneById = new Map(normalized.scenes.map(s => [s.sceneId, s]));
  const shotById = new Map(normalized.shots.map(s => [s.shotId, s]));
  const lineById = new Map(normalized.lines.map(l => [l.lineId, l]));

  const affectedLines = new Set<string>();
  const affectedAudio = new Set<string>();
  const affectedShots = new Set<string>();
  const affectedScenes = new Set<string>();
  const lockedSkipMap = new Map<string, ProductionLockedSkip>();

  const recordLockedSkip = (kind: ProductionLockedSkip["kind"], id: string, reason: string) => {
    const key = `${kind}:${id}`;
    if (!lockedSkipMap.has(key)) {
      lockedSkipMap.set(key, { kind, id, reason });
    }
  };

  // 1. Character changes -> lines spoken by those characters
  const changedCharacters = new Set(cleanStringList(input.changedCharacterIds));
  for (const charId of changedCharacters) {
    const character = charById.get(charId);
    if (character?.lockedByHuman && !includeLocked) {
      recordLockedSkip("character", charId, "Character is locked by human");
      continue;
    }
    for (const line of normalized.lines) {
      if (line.characterId !== charId) continue;
      if (line.lockedByHuman && !includeLocked) {
        recordLockedSkip("line", line.lineId, `Line is locked by human (character ${charId} changed)`);
      } else {
        affectedLines.add(line.lineId);
      }
    }
  }

  // 2. Direct line changes
  for (const lineId of cleanStringList(input.changedLineIds)) {
    const line = lineById.get(lineId);
    if (line?.lockedByHuman && !includeLocked) {
      recordLockedSkip("line", lineId, "Line is locked by human");
      continue;
    }
    affectedLines.add(lineId);
  }

  // 3. Affected lines -> audio tracks & owning shots
  for (const lineId of affectedLines) {
    const line = lineById.get(lineId);
    for (const audioItem of normalized.audio) {
      if (audioItem.lineId === lineId || (line?.audioId && audioItem.audioId === line.audioId)) {
        affectedAudio.add(audioItem.audioId);
      }
    }
    if (line?.audioId) {
      affectedAudio.add(line.audioId);
    }

    const linkedShots = new Set<string>();
    if (line?.shotId) linkedShots.add(line.shotId);
    for (const shot of normalized.shots) {
      if (shot.lineIds.includes(lineId)) linkedShots.add(shot.shotId);
    }
    for (const shotId of linkedShots) {
      const shot = shotById.get(shotId);
      if (shot?.lockedByHuman && !includeLocked) {
        recordLockedSkip("shot", shotId, `Shot is locked by human (line ${lineId} changed)`);
      } else {
        affectedShots.add(shotId);
      }
    }
  }

  // 4. Direct shot changes (camera / framing / timing edits do not invalidate untouched lines/TTS)
  for (const shotId of cleanStringList(input.changedShotIds)) {
    const shot = shotById.get(shotId);
    if (shot?.lockedByHuman && !includeLocked) {
      recordLockedSkip("shot", shotId, "Shot is locked by human");
      continue;
    }
    affectedShots.add(shotId);
  }

  // 5. Direct scene changes -> shots belonging to that scene
  for (const sceneId of cleanStringList(input.changedSceneIds)) {
    const scene = sceneById.get(sceneId);
    if (scene?.lockedByHuman && !includeLocked) {
      recordLockedSkip("scene", sceneId, "Scene is locked by human");
      continue;
    }
    affectedScenes.add(sceneId);
    for (const shot of normalized.shots) {
      if (shot.sceneId !== sceneId) continue;
      if (shot.lockedByHuman && !includeLocked) {
        recordLockedSkip("shot", shot.shotId, `Shot is locked by human (scene ${sceneId} changed)`);
      } else {
        affectedShots.add(shot.shotId);
      }
    }
  }

  // 6. Affected shots -> owning scenes
  for (const shotId of affectedShots) {
    const shot = shotById.get(shotId);
    if (!shot?.sceneId) continue;
    const scene = sceneById.get(shot.sceneId);
    if (scene?.lockedByHuman && !includeLocked) {
      recordLockedSkip("scene", shot.sceneId, `Scene is locked by human (shot ${shotId} changed)`);
    } else {
      affectedScenes.add(shot.sceneId);
    }
  }

  const affectedLineIds = [...affectedLines].sort();
  const affectedAudioIds = [...affectedAudio].sort();
  const affectedShotIds = [...affectedShots].sort();
  const affectedSceneIds = [...affectedScenes].sort();
  const humanLockedSkipped = [...lockedSkipMap.values()];

  const recommendedActions: ProductionRecommendedAction[] = [];
  if (affectedLineIds.length > 0) {
    recommendedActions.push({
      plugin: "video",
      action: "regenerate-tts",
      targetIds: affectedLineIds,
      reason: `Regenerate voiceover audio for ${affectedLineIds.length} modified line(s)`,
    });
  }
  if (affectedShotIds.length > 0) {
    recommendedActions.push({
      plugin: "canvas",
      action: "review-storyboard",
      targetIds: affectedShotIds,
      reason: `Review and retime ${affectedShotIds.length} affected storyboard shot(s)`,
    });
  }
  if (affectedSceneIds.length > 0) {
    recommendedActions.push({
      plugin: "3d",
      action: "rerender-scene",
      targetIds: affectedSceneIds,
      reason: `Update/re-render ${affectedSceneIds.length} affected 3D scene(s)`,
    });
  }
  if (affectedShotIds.length > 0 || affectedAudioIds.length > 0) {
    recommendedActions.push({
      plugin: "video",
      action: "recompose-video",
      targetIds: affectedShotIds.length > 0 ? affectedShotIds : affectedAudioIds,
      reason: "Incrementally recompose affected clips in final video timeline",
    });
  }

  return {
    affectedLineIds,
    affectedAudioIds,
    affectedShotIds,
    affectedSceneIds,
    humanLockedSkipped,
    recommendedActions,
  };
}

/** Create an immutable revision snapshot in `manifest.snapshots` for safe local rollback. */
export function createManifestSnapshot(
  manifest: ProductionManifest,
  note: string,
  options: { snapshotId?: string; createdAt?: number } = {},
): ProductionManifest {
  const normalized = normalizeProductionManifest(manifest);
  const createdAt = typeof options.createdAt === "number" && Number.isFinite(options.createdAt)
    ? options.createdAt
    : Date.now();
  const snapshotId = cleanOptionalString(options.snapshotId, 120)
    ?? `snap-${normalized.snapshots.length + 1}-${hashProductionText(`${createdAt}:${note}:${normalized.shots.length}:${normalized.lines.length}`).slice(0, 8)}`;

  const snapshot: ProductionManifestSnapshot = {
    snapshotId,
    createdAt,
    note: note.trim().slice(0, 300),
    state: cloneState(normalized),
  };

  return {
    ...normalized,
    updatedAt: createdAt,
    snapshots: [...normalized.snapshots.filter(s => s.snapshotId !== snapshotId), snapshot].slice(-MAX_SNAPSHOTS),
  };
}

function mergeWithLockedPreserved<T extends { lockedByHuman?: boolean }>(
  snapshotItems: readonly T[],
  currentItems: readonly T[],
  idOf: (item: T) => string,
  preserveLocked: boolean,
): T[] {
  if (!preserveLocked) {
    return JSON.parse(JSON.stringify(snapshotItems)) as T[];
  }
  const lockedCurrentById = new Map<string, T>();
  for (const item of currentItems) {
    if (item.lockedByHuman === true) {
      lockedCurrentById.set(idOf(item), JSON.parse(JSON.stringify(item)) as T);
    }
  }
  const out: T[] = [];
  const emitted = new Set<string>();
  for (const item of snapshotItems) {
    const id = idOf(item);
    if (lockedCurrentById.has(id)) {
      out.push(lockedCurrentById.get(id)!);
    } else {
      out.push(JSON.parse(JSON.stringify(item)) as T);
    }
    emitted.add(id);
  }
  // Keep any current human-locked items even if they were created after the snapshot
  for (const [id, lockedItem] of lockedCurrentById) {
    if (!emitted.has(id)) {
      out.push(lockedItem);
    }
  }
  return out;
}

/**
 * Roll back the manifest to a prior snapshot while preserving `lockedByHuman` entities by default.
 */
export function rollbackManifestSnapshot(
  manifest: ProductionManifest,
  snapshotId: string,
  options: { preserveLocked?: boolean } = {},
): ProductionManifest {
  const normalized = normalizeProductionManifest(manifest);
  const target = normalized.snapshots.find(s => s.snapshotId === snapshotId);
  if (!target) {
    throw new Error(`Production manifest snapshot not found: ${snapshotId}`);
  }
  const preserveLocked = options.preserveLocked !== false;

  const nextLines = mergeWithLockedPreserved(target.state.lines, normalized.lines, l => l.lineId, preserveLocked);
  const lockedLineIds = new Set(nextLines.filter(l => l.lockedByHuman).map(l => l.lineId));

  // Preserve current audio linked to locked lines so locked lines never lose their verified audio
  const currentAudioForLocked = new Map<string, ProductionAudioLink>();
  if (preserveLocked) {
    for (const audioItem of normalized.audio) {
      if (lockedLineIds.has(audioItem.lineId)) {
        currentAudioForLocked.set(audioItem.audioId, JSON.parse(JSON.stringify(audioItem)) as ProductionAudioLink);
      }
    }
  }
  const nextAudio: ProductionAudioLink[] = [];
  const emittedAudio = new Set<string>();
  for (const audioItem of target.state.audio) {
    if (preserveLocked && lockedLineIds.has(audioItem.lineId)) {
      const replacement = currentAudioForLocked.get(audioItem.audioId);
      if (replacement) {
        nextAudio.push(replacement);
        emittedAudio.add(replacement.audioId);
      }
      continue;
    }
    nextAudio.push(JSON.parse(JSON.stringify(audioItem)) as ProductionAudioLink);
    emittedAudio.add(audioItem.audioId);
  }
  for (const [id, item] of currentAudioForLocked) {
    if (!emittedAudio.has(id)) nextAudio.push(item);
  }

  return normalizeProductionManifest({
    ...normalized,
    updatedAt: Date.now(),
    docs: JSON.parse(JSON.stringify(target.state.docs)),
    characters: mergeWithLockedPreserved(target.state.characters, normalized.characters, c => c.characterId, preserveLocked),
    scenes: mergeWithLockedPreserved(target.state.scenes, normalized.scenes, s => s.sceneId, preserveLocked),
    shots: mergeWithLockedPreserved(target.state.shots, normalized.shots, s => s.shotId, preserveLocked),
    lines: nextLines,
    audio: nextAudio,
    snapshots: normalized.snapshots,
  });
}
