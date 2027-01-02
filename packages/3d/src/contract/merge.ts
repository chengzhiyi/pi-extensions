/**
 * Human-priority merge & lock-protection engine for `@chengzhiyi/pi-3d`.
 * Guarantees: Agent patches NEVER silently overwrite human-locked or human-modified
 * camera poses or object transforms; conflicts are surfaced as a reviewable candidate.
 */
import { normalizeActingConfig, normalizeCharacterProfile } from './acting.ts';
import { normalizeAnimationSpec } from './animation.ts';
import {
  normalizeAssetManifestEntry,
  normalizeInstanceGroup,
  normalizePartition,
} from './instancing.ts';
import { normalizeSimulation } from './simulation.ts';
import {
  normalizeAmbientMotion,
  normalizeAudioRef,
  normalizeBeat,
  normalizeCamera,
  normalizeCameraRules,
  normalizeClipTrack,
  normalizeConstraint,
  normalizeInteraction,
  normalizeLight,
  normalizeObject,
  normalizePreset,
  normalizeScene,
  normalizeSceneWithDiagnostics,
  normalizeTimelineEvent,
  normalizeTrack,
  type Scene3DConflict,
  type Scene3DDocument,
  type Scene3DObject,
  type Scene3DPatchInput,
} from './types.ts';

export interface ScenePatchOutcome {
  appliedScene: Scene3DDocument;
  proposedScene: Scene3DDocument;
  conflicts: Scene3DConflict[];
  appliedSummary: string[];
  warnings: string[];
}

function cloneScene(scene: Scene3DDocument): Scene3DDocument {
  return JSON.parse(JSON.stringify(scene)) as Scene3DDocument;
}

function isObjectProtected(scene: Scene3DDocument, objectId: string): 'locked' | 'human_modified' | null {
  const existing = scene.objects.find((o) => o.id === objectId);
  if (existing?.locked || scene.humanEdits.lockedObjectIds.includes(objectId)) return 'locked';
  if (scene.humanEdits.modifiedObjectIds.includes(objectId)) return 'human_modified';
  return null;
}

function isCameraProtected(scene: Scene3DDocument): 'locked' | 'human_modified' | null {
  if (scene.camera.locked || scene.humanEdits.cameraLocked) return 'locked';
  if (scene.humanEdits.modifiedCamera) return 'human_modified';
  return null;
}

function mergeObject(
  existing: Scene3DObject,
  patch: Partial<Scene3DObject> & { id: string },
  index: number,
  basePath?: string | null,
): Scene3DObject {
  let mergedSubNodes = existing.subNodeOverrides;
  if (patch.subNodeOverrides) {
    const nextMap: Record<string, unknown> = { ...(existing.subNodeOverrides ?? {}) };
    for (const [k, v] of Object.entries(patch.subNodeOverrides)) {
      if (v === null) {
        delete nextMap[k];
      } else {
        nextMap[k] = {
          ...(existing.subNodeOverrides?.[k] ?? {}),
          ...v,
        };
      }
    }
    mergedSubNodes = nextMap as Scene3DObject['subNodeOverrides'];
  }

  let mergedMorphs = existing.morphOverrides;
  if (patch.morphOverrides) {
    const nextMorphs: Record<string, number> = { ...(existing.morphOverrides ?? {}) };
    for (const [k, v] of Object.entries(patch.morphOverrides)) {
      if (v === null || v === undefined) {
        delete nextMorphs[k];
      } else if (typeof v === 'number' && Number.isFinite(v)) {
        nextMorphs[k] = v;
      }
    }
    mergedMorphs = Object.keys(nextMorphs).length > 0 ? nextMorphs : undefined;
  }

  return normalizeObject(
    {
      ...existing,
      ...patch,
      geometry: patch.geometry ? { ...(existing.geometry ?? {}), ...patch.geometry } : existing.geometry,
      material: patch.material ? { ...(existing.material ?? {}), ...patch.material } : existing.material,
      glbAnimation: patch.glbAnimation ? { ...(existing.glbAnimation ?? {}), ...patch.glbAnimation } : existing.glbAnimation,
      subNodeOverrides: mergedSubNodes,
      morphOverrides: mergedMorphs,
      glbMeta: patch.glbMeta ?? existing.glbMeta,
      displaySurface: patch.displaySurface
        ? { ...(existing.displaySurface ?? {}), ...patch.displaySurface }
        : existing.displaySurface,
      displaySpace: patch.displaySpace === null
        ? undefined
        : patch.displaySpace
          ? { ...(existing.displaySpace ?? {}), ...patch.displaySpace }
          : existing.displaySpace,
      // Agent patches cannot silently unlock a human-locked object
      locked: existing.locked,
    },
    index,
    undefined,
    basePath,
  );
}

export function applyScenePatch(
  base: Scene3DDocument,
  patch: Scene3DPatchInput,
  basePath?: string | null,
): ScenePatchOutcome {
  const applied = cloneScene(base);
  const proposed = cloneScene(base);
  const conflicts: Scene3DConflict[] = [];
  const appliedSummary: string[] = [];

  if (typeof patch.title === 'string' && patch.title.trim()) {
    applied.title = patch.title.trim().slice(0, 120);
    proposed.title = applied.title;
    appliedSummary.push(`title -> "${applied.title}"`);
  }

  if (typeof patch.background === 'string' && patch.background.trim()) {
    applied.background = patch.background.trim();
    proposed.background = applied.background;
    appliedSummary.push(`background -> ${applied.background}`);
  }

  if (patch.updateEnvironment) {
    const mergeEnv = (target: Scene3DDocument) => {
      target.environment = {
        ...target.environment,
        ...patch.updateEnvironment,
        floor: patch.updateEnvironment?.floor
          ? { ...target.environment.floor, ...patch.updateEnvironment.floor }
          : target.environment.floor,
        fog: patch.updateEnvironment?.fog !== undefined ? patch.updateEnvironment.fog : target.environment.fog,
      };
    };
    mergeEnv(applied);
    mergeEnv(proposed);
    appliedSummary.push('updated environment');
  }

  if (patch.updateRender) {
    const mergeRender = (target: Scene3DDocument) => {
      const prev = target.render ?? {};
      const next = patch.updateRender!;
      target.render = {
        ...prev,
        ...next,
        ...(next.dof !== undefined ? { dof: { ...(prev.dof ?? {}), ...next.dof } } : {}),
        ...(next.ao !== undefined ? { ao: { ...(prev.ao ?? {}), ...next.ao } } : {}),
        ...(next.bloom !== undefined ? { bloom: { ...(prev.bloom ?? {}), ...next.bloom } } : {}),
        ...(next.grade !== undefined ? { grade: { ...(prev.grade ?? {}), ...next.grade } } : {}),
      };
    };
    mergeRender(applied);
    mergeRender(proposed);
    appliedSummary.push('updated render settings');
  }

  if (patch.upsertCameras) {
    for (const [name, camPatch] of Object.entries(patch.upsertCameras)) {
      const nextCam = normalizeCamera({ ...(applied.cameras[name] ?? applied.camera), ...camPatch }, applied.camera);
      applied.cameras[name] = nextCam;
      proposed.cameras[name] = { ...nextCam };
    }
    appliedSummary.push(`updated camera presets (${Object.keys(patch.upsertCameras).join(', ')})`);
  }

  if (Array.isArray(patch.removeCameraIds)) {
    for (const id of patch.removeCameraIds) {
      delete applied.cameras[id];
      delete proposed.cameras[id];
    }
    appliedSummary.push(`removed cameras (${patch.removeCameraIds.join(', ')})`);
  }

  if (patch.upsertPresets) {
    const upsertP = (target: Scene3DDocument) => {
      const map = { ...(target.presets ?? {}) };
      for (const [k, v] of Object.entries(patch.upsertPresets!)) {
        if (v === null) {
          delete map[k];
        } else {
          const norm = normalizePreset(v);
          if (norm) map[k] = JSON.parse(JSON.stringify(norm));
        }
      }
      target.presets = Object.keys(map).length > 0 ? map : undefined;
    };
    upsertP(applied);
    upsertP(proposed);
    appliedSummary.push(`updated presets (${Object.keys(patch.upsertPresets).join(', ')})`);
  }

  if (Array.isArray(patch.removePresetIds)) {
    for (const id of patch.removePresetIds) {
      if (applied.presets) delete applied.presets[id];
      if (proposed.presets) delete proposed.presets[id];
    }
    appliedSummary.push(`removed presets (${patch.removePresetIds.join(', ')})`);
  }

  if (Array.isArray(patch.upsertConstraints)) {
    for (let i = 0; i < patch.upsertConstraints.length; i++) {
      const norm = normalizeConstraint(patch.upsertConstraints[i], (applied.constraints?.length ?? 0) + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const list = [...(target.constraints ?? [])];
        const idx = list.findIndex((c) => c.id === norm.id);
        if (idx >= 0) list[idx] = JSON.parse(JSON.stringify(norm));
        else list.push(JSON.parse(JSON.stringify(norm)));
        target.constraints = list;
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted constraint ${norm.id}`);
    }
  }

  if (Array.isArray(patch.removeConstraintIds)) {
    const set = new Set(patch.removeConstraintIds);
    if (applied.constraints) applied.constraints = applied.constraints.filter((c) => !set.has(c.id));
    if (proposed.constraints) proposed.constraints = proposed.constraints.filter((c) => !set.has(c.id));
    appliedSummary.push(`removed constraints (${patch.removeConstraintIds.join(', ')})`);
  }

  if (Array.isArray(patch.upsertCharacters)) {
    for (let i = 0; i < patch.upsertCharacters.length; i++) {
      const norm = normalizeCharacterProfile(patch.upsertCharacters[i], (applied.characters?.length ?? 0) + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const list = [...(target.characters ?? [])];
        const idx = list.findIndex((c) => c.id === norm.id);
        if (idx >= 0) list[idx] = JSON.parse(JSON.stringify(norm));
        else list.push(JSON.parse(JSON.stringify(norm)));
        target.characters = list;
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted character ${norm.id}`);
    }
  }

  if (Array.isArray(patch.removeCharacterIds)) {
    const set = new Set(patch.removeCharacterIds);
    if (applied.characters) applied.characters = applied.characters.filter((c) => !set.has(c.id));
    if (proposed.characters) proposed.characters = proposed.characters.filter((c) => !set.has(c.id));
    appliedSummary.push(`removed characters (${patch.removeCharacterIds.join(', ')})`);
  }

  if (patch.updateActing !== undefined) {
    const mergeActing = (target: Scene3DDocument) => {
      if (patch.updateActing === null) {
        target.acting = undefined;
      } else {
        target.acting = normalizeActingConfig({
          ...(target.acting ?? {}),
          ...patch.updateActing,
        });
      }
    };
    mergeActing(applied);
    mergeActing(proposed);
    appliedSummary.push('updated acting config');
  }

  if (patch.updateAnimation !== undefined) {
    const mergeAnimation = (target: Scene3DDocument) => {
      if (patch.updateAnimation === null) {
        target.animation = undefined;
      } else {
        target.animation = normalizeAnimationSpec(patch.updateAnimation);
      }
    };
    mergeAnimation(applied);
    mergeAnimation(proposed);
    appliedSummary.push('updated animation contract');
  }

  if (patch.updateCameraRules !== undefined) {
    const mergeRules = (target: Scene3DDocument) => {
      if (patch.updateCameraRules === null) {
        target.cameraRules = undefined;
      } else {
        target.cameraRules = normalizeCameraRules({
          ...(target.cameraRules ?? {}),
          ...patch.updateCameraRules,
        });
      }
    };
    mergeRules(applied);
    mergeRules(proposed);
    appliedSummary.push('updated camera rules');
  }

  if (patch.updateCamera) {
    const nextCamera = normalizeCamera({ ...base.camera, ...patch.updateCamera, locked: base.camera.locked }, base.camera);
    proposed.camera = nextCamera;
    const reason = isCameraProtected(base);
    if (reason) {
      conflicts.push({
        kind: 'camera',
        targetId: '__camera__',
        reason,
        summary: reason === 'locked'
          ? '主相机已被你锁定（保留当前机位）'
          : '主相机已被你手动调整（保留当前机位）',
      });
    } else {
      applied.camera = nextCamera;
      appliedSummary.push('updated camera');
    }
  }

  if (Array.isArray(patch.upsertLights)) {
    for (let i = 0; i < patch.upsertLights.length; i++) {
      const item = patch.upsertLights[i]!;
      const idx = applied.lights.findIndex((l) => l.id === item.id);
      if (idx >= 0) {
        const existing = applied.lights[idx]!;
        const merged = normalizeLight({ ...existing, ...item, locked: existing.locked }, idx);
        proposed.lights[idx] = merged;
        if (existing.locked) {
          conflicts.push({
            kind: 'light',
            targetId: existing.id,
            reason: 'locked',
            summary: `灯光 "${existing.id}" 已锁定`,
          });
        } else {
          applied.lights[idx] = merged;
          appliedSummary.push(`updated light ${existing.id}`);
        }
      } else {
        const created = normalizeLight(item, applied.lights.length);
        applied.lights.push(created);
        proposed.lights.push({ ...created });
        appliedSummary.push(`added light ${created.id}`);
      }
    }
  }

  if (Array.isArray(patch.removeLightIds)) {
    for (const id of patch.removeLightIds) {
      const existing = applied.lights.find((l) => l.id === id);
      if (!existing) continue;
      proposed.lights = proposed.lights.filter((l) => l.id !== id);
      if (existing.locked) {
        conflicts.push({ kind: 'light', targetId: id, reason: 'locked', summary: `灯光 "${id}" 已锁定，拒绝删除` });
      } else {
        applied.lights = applied.lights.filter((l) => l.id !== id);
        appliedSummary.push(`removed light ${id}`);
      }
    }
  }

  if (Array.isArray(patch.upsertObjects)) {
    for (let i = 0; i < patch.upsertObjects.length; i++) {
      const item = patch.upsertObjects[i]!;
      const existingIdx = applied.objects.findIndex((o) => o.id === item.id);
      if (existingIdx >= 0) {
        const existing = applied.objects[existingIdx]!;
        const merged = mergeObject(existing, item, existingIdx, basePath);
        const propIdx = proposed.objects.findIndex((o) => o.id === item.id);
        if (propIdx >= 0) proposed.objects[propIdx] = merged;

        const reason = isObjectProtected(base, existing.id);
        if (reason) {
          conflicts.push({
            kind: 'object',
            targetId: existing.id,
            reason,
            summary: reason === 'locked'
              ? `物体 "${existing.name || existing.id}" 已被你锁定`
              : `物体 "${existing.name || existing.id}" 已被你手动调整摆位`,
          });
        } else {
          applied.objects[existingIdx] = merged;
          appliedSummary.push(`updated object ${existing.id}`);
        }
      } else {
        const created = normalizeObject(item, applied.objects.length, undefined, basePath);
        applied.objects.push(created);
        proposed.objects.push(JSON.parse(JSON.stringify(created)) as Scene3DObject);
        appliedSummary.push(`added object ${created.id}`);
      }
    }
  }

  if (Array.isArray(patch.removeObjectIds)) {
    for (const id of patch.removeObjectIds) {
      const existing = applied.objects.find((o) => o.id === id);
      if (!existing) continue;
      proposed.objects = proposed.objects.filter((o) => o.id !== id);
      const reason = isObjectProtected(base, id);
      if (reason) {
        conflicts.push({
          kind: 'object',
          targetId: id,
          reason,
          summary: reason === 'locked'
            ? `物体 "${existing.name || id}" 已锁定，拒绝删除`
            : `物体 "${existing.name || id}" 已被手动调整，拒绝直接删除`,
        });
      } else {
        applied.objects = applied.objects.filter((o) => o.id !== id);
        appliedSummary.push(`removed object ${id}`);
      }
    }
  }

  if (patch.setTimeline) {
    const mergeTl = (target: Scene3DDocument) => {
      if (typeof patch.setTimeline?.duration === 'number') target.timeline.duration = patch.setTimeline.duration;
      if (typeof patch.setTimeline?.fps === 'number') target.timeline.fps = patch.setTimeline.fps;
      if (typeof patch.setTimeline?.loop === 'boolean') target.timeline.loop = patch.setTimeline.loop;
      if (patch.setTimeline?.cameraPathMode === 'linear' || patch.setTimeline?.cameraPathMode === 'catmullRom') {
        target.timeline.cameraPathMode = patch.setTimeline.cameraPathMode;
      }
      if (patch.setTimeline?.audioRef !== undefined) {
        target.timeline.audioRef = normalizeAudioRef(patch.setTimeline.audioRef, basePath) ?? null;
      }
    };
    mergeTl(applied);
    mergeTl(proposed);
    appliedSummary.push('updated timeline settings');
  }

  if (Array.isArray(patch.upsertTracks)) {
    for (let i = 0; i < patch.upsertTracks.length; i++) {
      const norm = normalizeTrack(patch.upsertTracks[i], applied.timeline.tracks.length + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const idx = target.timeline.tracks.findIndex((t) => t.id === norm.id);
        if (idx >= 0) target.timeline.tracks[idx] = JSON.parse(JSON.stringify(norm));
        else target.timeline.tracks.push(JSON.parse(JSON.stringify(norm)));
      };
      upsertInto(proposed);
      if (norm.targetId === '__camera__' && isCameraProtected(base)) {
        conflicts.push({
          kind: 'camera',
          targetId: '__camera__',
          reason: isCameraProtected(base)!,
          summary: `相机运镜轨道 "${norm.id}" 与已锁定/手调机位冲突`,
        });
      } else {
        upsertInto(applied);
        appliedSummary.push(`upserted track ${norm.id}`);
      }
    }
  }

  if (Array.isArray(patch.removeTrackIds)) {
    const set = new Set(patch.removeTrackIds);
    applied.timeline.tracks = applied.timeline.tracks.filter((t) => !set.has(t.id));
    proposed.timeline.tracks = proposed.timeline.tracks.filter((t) => !set.has(t.id));
    appliedSummary.push(`removed tracks (${patch.removeTrackIds.join(', ')})`);
  }

  if (Array.isArray(patch.upsertClipTracks)) {
    for (let i = 0; i < patch.upsertClipTracks.length; i++) {
      const norm = normalizeClipTrack(patch.upsertClipTracks[i], (applied.timeline.clipTracks?.length ?? 0) + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const list = [...(target.timeline.clipTracks ?? [])];
        const idx = list.findIndex((c) => c.id === norm.id);
        if (idx >= 0) list[idx] = { ...norm };
        else list.push({ ...norm });
        target.timeline.clipTracks = list;
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted clipTrack ${norm.id}`);
    }
  }

  if (Array.isArray(patch.removeClipTrackIds)) {
    const set = new Set(patch.removeClipTrackIds);
    if (applied.timeline.clipTracks) applied.timeline.clipTracks = applied.timeline.clipTracks.filter((c) => !set.has(c.id));
    if (proposed.timeline.clipTracks) proposed.timeline.clipTracks = proposed.timeline.clipTracks.filter((c) => !set.has(c.id));
    appliedSummary.push(`removed clipTracks (${patch.removeClipTrackIds.join(', ')})`);
  }

  if (Array.isArray(patch.upsertEvents)) {
    for (let i = 0; i < patch.upsertEvents.length; i++) {
      const norm = normalizeTimelineEvent(patch.upsertEvents[i], (applied.timeline.events?.length ?? 0) + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const list = [...(target.timeline.events ?? [])];
        const idx = list.findIndex((e) => e.id === norm.id);
        if (idx >= 0) list[idx] = JSON.parse(JSON.stringify(norm));
        else list.push(JSON.parse(JSON.stringify(norm)));
        target.timeline.events = list;
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted event ${norm.id}`);
    }
  }

  if (Array.isArray(patch.removeEventIds)) {
    const set = new Set(patch.removeEventIds);
    if (applied.timeline.events) applied.timeline.events = applied.timeline.events.filter((e) => !set.has(e.id));
    if (proposed.timeline.events) proposed.timeline.events = proposed.timeline.events.filter((e) => !set.has(e.id));
    appliedSummary.push(`removed events (${patch.removeEventIds.join(', ')})`);
  }

  if (Array.isArray(patch.upsertBeats)) {
    for (let i = 0; i < patch.upsertBeats.length; i++) {
      const norm = normalizeBeat(patch.upsertBeats[i], (applied.timeline.beats?.length ?? 0) + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const list = [...(target.timeline.beats ?? [])];
        const idx = list.findIndex((b) => b.id === norm.id);
        if (idx >= 0) list[idx] = { ...norm };
        else list.push({ ...norm });
        target.timeline.beats = list;
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted beat ${norm.id}`);
    }
  }

  if (Array.isArray(patch.removeBeatIds)) {
    const set = new Set(patch.removeBeatIds);
    if (applied.timeline.beats) applied.timeline.beats = applied.timeline.beats.filter((b) => !set.has(b.id));
    if (proposed.timeline.beats) proposed.timeline.beats = proposed.timeline.beats.filter((b) => !set.has(b.id));
    appliedSummary.push(`removed beats (${patch.removeBeatIds.join(', ')})`);
  }

  if (Array.isArray(patch.upsertAmbientMotions)) {
    for (let i = 0; i < patch.upsertAmbientMotions.length; i++) {
      const norm = normalizeAmbientMotion(patch.upsertAmbientMotions[i], applied.timeline.ambientMotions.length + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const idx = target.timeline.ambientMotions.findIndex((m) => m.id === norm.id);
        if (idx >= 0) target.timeline.ambientMotions[idx] = { ...norm };
        else target.timeline.ambientMotions.push({ ...norm });
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted ambient motion ${norm.id}`);
    }
  }

  if (Array.isArray(patch.removeAmbientMotionIds)) {
    const set = new Set(patch.removeAmbientMotionIds);
    applied.timeline.ambientMotions = applied.timeline.ambientMotions.filter((m) => !set.has(m.id));
    proposed.timeline.ambientMotions = proposed.timeline.ambientMotions.filter((m) => !set.has(m.id));
    appliedSummary.push(`removed ambient motions (${patch.removeAmbientMotionIds.join(', ')})`);
  }

  if (Array.isArray(patch.upsertInteractions)) {
    for (let i = 0; i < patch.upsertInteractions.length; i++) {
      const norm = normalizeInteraction(patch.upsertInteractions[i], applied.interactions.length + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const idx = target.interactions.findIndex((it) => it.id === norm.id);
        if (idx >= 0) target.interactions[idx] = JSON.parse(JSON.stringify(norm));
        else target.interactions.push(JSON.parse(JSON.stringify(norm)));
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted interaction ${norm.id}`);
    }
  }

  if (Array.isArray(patch.removeInteractionIds)) {
    const set = new Set(patch.removeInteractionIds);
    applied.interactions = applied.interactions.filter((it) => !set.has(it.id));
    proposed.interactions = proposed.interactions.filter((it) => !set.has(it.id));
    appliedSummary.push(`removed interactions (${patch.removeInteractionIds.join(', ')})`);
  }

  if (Array.isArray(patch.upsertInstanceGroups)) {
    for (let i = 0; i < patch.upsertInstanceGroups.length; i++) {
      const norm = normalizeInstanceGroup(patch.upsertInstanceGroups[i], (applied.instanceGroups?.length ?? 0) + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const list = [...(target.instanceGroups ?? [])];
        const idx = list.findIndex((g) => g.id === norm.id);
        if (idx >= 0) list[idx] = JSON.parse(JSON.stringify(norm));
        else list.push(JSON.parse(JSON.stringify(norm)));
        target.instanceGroups = list;
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted instanceGroup ${norm.id}`);
    }
  }

  if (Array.isArray(patch.removeInstanceGroupIds)) {
    const set = new Set(patch.removeInstanceGroupIds);
    if (applied.instanceGroups) applied.instanceGroups = applied.instanceGroups.filter((g) => !set.has(g.id));
    if (proposed.instanceGroups) proposed.instanceGroups = proposed.instanceGroups.filter((g) => !set.has(g.id));
    appliedSummary.push(`removed instanceGroups (${patch.removeInstanceGroupIds.join(', ')})`);
  }

  if (Array.isArray(patch.upsertPartitions)) {
    for (let i = 0; i < patch.upsertPartitions.length; i++) {
      const norm = normalizePartition(patch.upsertPartitions[i], (applied.partitions?.length ?? 0) + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const list = [...(target.partitions ?? [])];
        const idx = list.findIndex((p) => p.id === norm.id);
        if (idx >= 0) list[idx] = JSON.parse(JSON.stringify(norm));
        else list.push(JSON.parse(JSON.stringify(norm)));
        target.partitions = list;
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted partition ${norm.id}`);
    }
  }

  if (Array.isArray(patch.removePartitionIds)) {
    const set = new Set(patch.removePartitionIds);
    if (applied.partitions) applied.partitions = applied.partitions.filter((p) => !set.has(p.id));
    if (proposed.partitions) proposed.partitions = proposed.partitions.filter((p) => !set.has(p.id));
    appliedSummary.push(`removed partitions (${patch.removePartitionIds.join(', ')})`);
  }

  if (Array.isArray(patch.upsertAssetManifest)) {
    for (const raw of patch.upsertAssetManifest) {
      const norm = normalizeAssetManifestEntry(raw, basePath);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const list = [...(target.assetManifest ?? [])];
        const idx = list.findIndex((e) => e.assetPath === norm.assetPath);
        if (idx >= 0) list[idx] = { ...norm };
        else list.push({ ...norm });
        target.assetManifest = list;
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted assetManifest ${norm.assetPath}`);
    }
  }

  if (Array.isArray(patch.upsertSimulations)) {
    for (let i = 0; i < patch.upsertSimulations.length; i++) {
      const norm = normalizeSimulation(patch.upsertSimulations[i], (applied.simulations?.length ?? 0) + i);
      if (!norm) continue;
      const upsertInto = (target: Scene3DDocument) => {
        const list = [...(target.simulations ?? [])];
        const idx = list.findIndex((s) => s.id === norm.id);
        if (idx >= 0) list[idx] = JSON.parse(JSON.stringify(norm));
        else list.push(JSON.parse(JSON.stringify(norm)));
        target.simulations = list;
      };
      upsertInto(applied);
      upsertInto(proposed);
      appliedSummary.push(`upserted simulation ${norm.id}`);
    }
  }

  if (Array.isArray(patch.removeSimulationIds)) {
    const set = new Set(patch.removeSimulationIds);
    if (applied.simulations) applied.simulations = applied.simulations.filter((s) => !set.has(s.id));
    if (proposed.simulations) proposed.simulations = proposed.simulations.filter((s) => !set.has(s.id));
    appliedSummary.push(`removed simulations (${patch.removeSimulationIds.join(', ')})`);
  }

  const appliedRes = normalizeSceneWithDiagnostics(applied, { basePath });
  const proposedRes = normalizeSceneWithDiagnostics(proposed, { basePath });
  return {
    appliedScene: appliedRes.doc,
    proposedScene: proposedRes.doc,
    conflicts,
    appliedSummary,
    warnings: appliedRes.warnings,
  };
}

export function setCameraLock(scene: Scene3DDocument, locked: boolean, basePath?: string | null): Scene3DDocument {
  const next = cloneScene(scene);
  next.camera.locked = locked;
  next.humanEdits.cameraLocked = locked;
  if (!locked) next.humanEdits.modifiedCamera = false;
  return normalizeScene(next, { basePath });
}

export function setObjectLock(scene: Scene3DDocument, objectId: string, locked: boolean, basePath?: string | null): Scene3DDocument {
  const next = cloneScene(scene);
  const obj = next.objects.find((o) => o.id === objectId);
  if (obj) obj.locked = locked;
  const set = new Set(next.humanEdits.lockedObjectIds);
  if (locked) set.add(objectId);
  else {
    set.delete(objectId);
    next.humanEdits.modifiedObjectIds = next.humanEdits.modifiedObjectIds.filter((id) => id !== objectId);
  }
  next.humanEdits.lockedObjectIds = Array.from(set);
  return normalizeScene(next, { basePath });
}
