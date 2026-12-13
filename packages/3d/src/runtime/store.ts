/**
 * Stateful 3D stage store for `@chengzhiyi/pi-3d`.
 * Manages drafts, revision CAS, human-lock protection, candidate resolution, and `pi-video` handoff metadata.
 */
import { randomUUID } from 'node:crypto';
import { applyScenePatch } from '../contract/merge.ts';
import { SCENE3D_GUIDE_TEXT } from '../contract/tools.ts';
import {
  createStarterScene,
  isRecord,
  normalizeGlbMeta,
  normalizeScene,
  normalizeVec3,
  Scene3DError,
  type Scene3DDocument,
  type Scene3DExportRecord,
  type Scene3DObject,
  type Scene3DPatchInput,
  type Scene3DRecord,
  type Scene3DSummary,
  type StarterPresetId,
} from '../contract/types.ts';
import { defaultExportPath, defaultImportedModelPath, defaultScenePath, type SceneWorkspaceIO } from './files.ts';

export interface StoreCheckpoint {
  focusedId: string | null;
  scenes: Scene3DRecord[];
}

function nowIso(): string {
  return new Date().toISOString();
}

function toSummary(record: Scene3DRecord): Scene3DSummary {
  return {
    sceneId: record.sceneId,
    title: record.title,
    revision: record.revision,
    workspacePath: record.workspacePath,
    objectCount: record.scene.objects.length,
    lockedCount: record.scene.humanEdits.lockedObjectIds.length,
    cameraLocked: record.scene.humanEdits.cameraLocked,
    hasPendingCandidate: record.pendingCandidate !== null,
    exportCount: record.exports.length,
    updatedAt: record.updatedAt,
  };
}

export function normalizeCheckpoint(raw: unknown): StoreCheckpoint {
  if (!isRecord(raw)) return { focusedId: null, scenes: [] };
  const scenes: Scene3DRecord[] = [];
  if (Array.isArray(raw.scenes)) {
    for (const item of raw.scenes) {
      if (!isRecord(item) || typeof item.sceneId !== 'string' || !item.sceneId.trim()) continue;
      const scene = normalizeScene(item.scene);
      const pending = isRecord(item.pendingCandidate) && isRecord(item.pendingCandidate.proposedScene)
        ? {
            createdAt: typeof item.pendingCandidate.createdAt === 'string' ? item.pendingCandidate.createdAt : nowIso(),
            note: typeof item.pendingCandidate.note === 'string' ? item.pendingCandidate.note : 'Agent proposal',
            conflicts: Array.isArray(item.pendingCandidate.conflicts) ? item.pendingCandidate.conflicts : [],
            appliedSummary: Array.isArray(item.pendingCandidate.appliedSummary) ? item.pendingCandidate.appliedSummary : [],
            proposedScene: normalizeScene(item.pendingCandidate.proposedScene),
          }
        : null;
      const exportsList: Scene3DExportRecord[] = Array.isArray(item.exports)
        ? item.exports.filter(
            (e): e is Scene3DExportRecord =>
              isRecord(e) &&
              typeof e.path === 'string' &&
              ['png', 'mp4', 'webm', 'glb'].includes(String(e.kind)),
          )
        : [];
      scenes.push({
        sceneId: item.sceneId,
        title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : scene.title,
        revision: typeof item.revision === 'number' && Number.isSafeInteger(item.revision) && item.revision >= 1 ? item.revision : 1,
        workspacePath: typeof item.workspacePath === 'string' ? item.workspacePath : null,
        fileHash: typeof item.fileHash === 'string' ? item.fileHash : null,
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : nowIso(),
        scene,
        pendingCandidate: pending as Scene3DRecord['pendingCandidate'],
        exports: exportsList.slice(-20),
      });
    }
  }
  const focusedId = typeof raw.focusedId === 'string' && scenes.some((s) => s.sceneId === raw.focusedId)
    ? raw.focusedId
    : scenes[0]?.sceneId ?? null;
  return { focusedId, scenes };
}

export class Scene3DStore {
  private focusedId: string | null = null;
  private scenes = new Map<string, Scene3DRecord>();
  private readonly io: SceneWorkspaceIO;

  constructor(io: SceneWorkspaceIO) {
    this.io = io;
  }

  restore(checkpoint: StoreCheckpoint): void {
    this.scenes.clear();
    for (const rec of checkpoint.scenes) {
      this.scenes.set(rec.sceneId, rec);
    }
    this.focusedId = checkpoint.focusedId && this.scenes.has(checkpoint.focusedId)
      ? checkpoint.focusedId
      : checkpoint.scenes[0]?.sceneId ?? null;
  }

  checkpoint(): StoreCheckpoint {
    return {
      focusedId: this.focusedId,
      scenes: [...this.scenes.values()],
    };
  }

  private resolveRecord(sceneId?: unknown): Scene3DRecord {
    const id = typeof sceneId === 'string' && sceneId.trim() ? sceneId.trim() : this.focusedId;
    if (!id) throw new Scene3DError('当前没有活动的 3D 舞台，请先创建或打开场景', 404, 'scene_unavailable');
    const record = this.scenes.get(id);
    if (!record) throw new Scene3DError(`找不到 3D 舞台：${id}`, 404, 'scene_unavailable');
    return record;
  }

  private createDraft(scene: Scene3DDocument, workspacePath: string | null = null, fileHash: string | null = null): Scene3DRecord {
    const sceneId = `s3d-${randomUUID().slice(0, 8)}`;
    const record: Scene3DRecord = {
      sceneId,
      title: scene.title,
      revision: 1,
      workspacePath,
      fileHash,
      updatedAt: nowIso(),
      scene,
      pendingCandidate: null,
      exports: [],
    };
    this.scenes.set(sceneId, record);
    this.focusedId = sceneId;
    return record;
  }

  async invokeTool(action: string, input: Record<string, unknown>, guard: () => void): Promise<unknown> {
    switch (action) {
      case 'guide':
        return {
          text: SCENE3D_GUIDE_TEXT,
          details: { schema: 'pi3d/v1' },
        };

      case 'read': {
        if (typeof input.path === 'string' && input.path.trim()) {
          const loaded = await this.io.readScene(input.path);
          const existing = [...this.scenes.values()].find((r) => r.workspacePath === loaded.path);
          const rec = existing
            ? Object.assign(existing, {
                scene: loaded.scene,
                title: loaded.scene.title,
                fileHash: loaded.hash,
                revision: existing.revision + 1,
                updatedAt: nowIso(),
              })
            : this.createDraft(loaded.scene, loaded.path, loaded.hash);
          this.focusedId = rec.sceneId;
          return this.toolReadPayload(rec);
        }
        const rec = this.resolveRecord(input.sceneId);
        return this.toolReadPayload(rec);
      }

      case 'create': {
        const preset = typeof input.preset === 'string' && ['blank', 'hero-stage', 'arch-layers', 'kinetic-showcase'].includes(input.preset)
          ? (input.preset as StarterPresetId)
          : 'blank';
        const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined;
        const scene = isRecord(input.scene)
          ? normalizeScene({ ...input.scene, ...(title ? { title } : {}) })
          : createStarterScene(preset, title);
        const rec = this.createDraft(scene);
        if (typeof input.workspacePath === 'string' && input.workspacePath.trim()) {
          const saved = await this.io.saveScene(input.workspacePath, rec.scene, null, guard);
          rec.workspacePath = saved.path;
          rec.fileHash = saved.hash;
        }
        return {
          text: [
            `Created 3D stage "${rec.title}" (sceneId: ${rec.sceneId}, revision: ${rec.revision}).`,
            `Objects: ${rec.scene.objects.length} · Lights: ${rec.scene.lights.length} · Timeline: ${rec.scene.timeline.duration}s @ ${rec.scene.timeline.fps}fps.`,
            rec.workspacePath ? `Saved to workspace: ${rec.workspacePath}` : 'Draft stored in session state (call scene3d_save to commit `.pi3d` to workspace).',
          ].join('\n'),
          details: {
            sceneId: rec.sceneId,
            panelAlias: `scene3d:${rec.sceneId}`,
            revision: rec.revision,
            workspacePath: rec.workspacePath,
            summary: toSummary(rec),
          },
        };
      }

      case 'patch': {
        const rec = this.resolveRecord(input.sceneId);
        const patchInput = input as unknown as Scene3DPatchInput;
        const outcome = applyScenePatch(rec.scene, patchInput);
        rec.scene = outcome.appliedScene;
        rec.title = outcome.appliedScene.title;
        rec.revision += 1;
        rec.updatedAt = nowIso();

        if (outcome.conflicts.length > 0) {
          rec.pendingCandidate = {
            createdAt: nowIso(),
            note: typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 200) : 'Agent 场景更新建议',
            conflicts: outcome.conflicts,
            appliedSummary: outcome.appliedSummary,
            proposedScene: outcome.proposedScene,
          };
        } else {
          rec.pendingCandidate = null;
        }

        const lines: string[] = [
          `Patched 3D stage "${rec.title}" (sceneId: ${rec.sceneId}, revision: ${rec.revision}).`,
        ];
        if (outcome.appliedSummary.length > 0) {
          lines.push(`Applied safely: ${outcome.appliedSummary.join('; ')}.`);
        }
        if (outcome.conflicts.length > 0) {
          lines.push(
            `Protected human edits (NOT overwritten — queued as reviewable candidate in 3D Stage UI): ${outcome.conflicts
              .map((c) => `${c.targetId} [${c.reason}]`)
              .join(', ')}.`,
          );
        }
        return {
          text: lines.join('\n'),
          details: {
            sceneId: rec.sceneId,
            panelAlias: `scene3d:${rec.sceneId}`,
            revision: rec.revision,
            appliedSummary: outcome.appliedSummary,
            protectedConflicts: outcome.conflicts,
            hasPendingCandidate: rec.pendingCandidate !== null,
          },
        };
      }

      case 'save': {
        const rec = this.resolveRecord(input.sceneId);
        const targetPath = typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : rec.workspacePath ?? defaultScenePath(rec.title);
        const expectedHash = targetPath === rec.workspacePath ? rec.fileHash : null;
        const saved = await this.io.saveScene(targetPath, rec.scene, expectedHash, guard);
        rec.workspacePath = saved.path;
        rec.fileHash = saved.hash;
        rec.updatedAt = nowIso();
        return {
          text: `Saved 3D stage "${rec.title}" to ${saved.path} (sha256: ${saved.hash.slice(0, 12)}).`,
          details: { sceneId: rec.sceneId, workspacePath: saved.path, fileHash: saved.hash },
        };
      }

      case 'video_handoff': {
        const rec = this.resolveRecord(input.sceneId);
        const filmFolder = typeof input.filmFolder === 'string' && input.filmFolder.trim()
          ? input.filmFolder.trim()
          : 'videos/stage-3d';
        const videoExport = [...rec.exports].reverse().find((e) => e.kind === 'mp4' || e.kind === 'webm');
        const pngExport = [...rec.exports].reverse().find((e) => e.kind === 'png');
        const primaryAsset = videoExport ?? pngExport ?? null;

        if (!primaryAsset) {
          return {
            text: [
              `No exported video or PNG asset found yet for "${rec.title}" (${rec.sceneId}).`,
              `Next step: Ask the user to click "导出视频 (pi-video)" or "导出高清 PNG" in the 3D Stage panel.`,
              `Exports commit directly into workspace \`scenes/\`, and then \`scene3d_video_handoff\` will return the exact OpenFilm \`film.html\` clip snippet.`,
            ].join('\n'),
            details: { sceneId: rec.sceneId, ready: false, exports: rec.exports, filmFolder },
          };
        }

        const assetFileName = primaryAsset.path.split('/').pop()!;
        const dur = primaryAsset.duration ?? rec.scene.timeline.duration;
        const clipTag = primaryAsset.kind === 'png'
          ? `  <img src="assets/${assetFileName}" at="0s" dur="${dur}s" style="left:0;top:0;width:100%;height:100%;object-fit:cover">`
          : `  <video src="assets/${assetFileName}" at="0s" dur="${dur}s" style="left:0;top:0;width:100%;height:100%;object-fit:cover"></video>`;
        const filmHtml = [
          `<film width="${primaryAsset.width ?? 1920}" height="${primaryAsset.height ?? 1080}" fps="${primaryAsset.fps ?? rec.scene.timeline.fps}">`,
          `  <!-- Copy ${primaryAsset.path} -> ${filmFolder}/assets/${assetFileName} -->`,
          clipTag,
          `</film>`,
        ].join('\n');

        return {
          text: [
            `3D Stage "${rec.title}" is ready for @chengzhiyi/pi-video (OpenFilm):`,
            `- Latest exported asset: \`${primaryAsset.path}\` (${primaryAsset.kind.toUpperCase()}, ${primaryAsset.width ?? 1920}x${primaryAsset.height ?? 1080}${primaryAsset.fps ? ` @ ${primaryAsset.fps}fps` : ''}, ${(primaryAsset.bytes / 1024).toFixed(1)} KiB)`,
            `- Copy \`${primaryAsset.path}\` into \`${filmFolder}/assets/${assetFileName}\`, open \`${filmFolder}\` via \`video_open\`, reference it in \`film.html\`, add titles/voiceover/captions, and run \`video_render\`.`,
            '',
            '```html',
            filmHtml,
            '```',
          ].join('\n'),
          details: {
            sceneId: rec.sceneId,
            ready: true,
            filmFolder,
            asset: primaryAsset,
            allExports: rec.exports,
            filmHtml,
          },
        };
      }

      default:
        throw new Scene3DError(`未知的工具动作：${action}`, 400, 'unknown_action');
    }
  }

  private toolReadPayload(rec: Scene3DRecord) {
    return {
      text: JSON.stringify(
        {
          sceneId: rec.sceneId,
          title: rec.title,
          revision: rec.revision,
          workspacePath: rec.workspacePath,
          humanLocks: {
            cameraLocked: rec.scene.humanEdits.cameraLocked,
            modifiedCamera: rec.scene.humanEdits.modifiedCamera,
            lockedObjectIds: rec.scene.humanEdits.lockedObjectIds,
            modifiedObjectIds: rec.scene.humanEdits.modifiedObjectIds,
          },
          hasPendingCandidate: rec.pendingCandidate !== null,
          exports: rec.exports,
          scene: rec.scene,
        },
        null,
        2,
      ),
      details: {
        sceneId: rec.sceneId,
        revision: rec.revision,
        summary: toSummary(rec),
      },
    };
  }

  async invokeAction(action: string, input: Record<string, unknown>, guard: () => void): Promise<unknown> {
    switch (action) {
      case 'list':
        return {
          focusedId: this.focusedId,
          scenes: [...this.scenes.values()].map(toSummary),
        };

      case 'get': {
        const rec = this.resolveRecord(input.sceneId);
        this.focusedId = rec.sceneId;
        return rec;
      }

      case 'new': {
        const preset = typeof input.preset === 'string' && ['blank', 'hero-stage', 'arch-layers', 'kinetic-showcase'].includes(input.preset)
          ? (input.preset as StarterPresetId)
          : 'blank';
        const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined;
        const scene = createStarterScene(preset, title);
        return this.createDraft(scene);
      }

      case 'sync': {
        const rec = this.resolveRecord(input.sceneId);
        const expectedRevision = typeof input.expectedRevision === 'number' ? input.expectedRevision : null;
        if (expectedRevision !== null && expectedRevision !== rec.revision) {
          throw new Scene3DError('场景在同步期间已被更新，请刷新最新状态', 409, 'revision_conflict');
        }
        const nextScene = normalizeScene(input.scene);
        rec.scene = nextScene;
        rec.title = nextScene.title;
        rec.revision += 1;
        rec.updatedAt = nowIso();
        this.focusedId = rec.sceneId;
        return rec;
      }

      case 'resolve_candidate': {
        const rec = this.resolveRecord(input.sceneId);
        if (!rec.pendingCandidate) return rec;
        const mode = input.mode === 'accept' ? 'accept' : 'keep_human';
        if (mode === 'accept') {
          rec.scene = normalizeScene(rec.pendingCandidate.proposedScene);
          rec.title = rec.scene.title;
          rec.revision += 1;
          rec.updatedAt = nowIso();
        }
        rec.pendingCandidate = null;
        return rec;
      }

      case 'open_file': {
        const loaded = await this.io.readScene(input.path);
        const existing = [...this.scenes.values()].find((r) => r.workspacePath === loaded.path);
        if (existing) {
          existing.scene = loaded.scene;
          existing.title = loaded.scene.title;
          existing.fileHash = loaded.hash;
          existing.revision += 1;
          existing.updatedAt = nowIso();
          this.focusedId = existing.sceneId;
          return existing;
        }
        return this.createDraft(loaded.scene, loaded.path, loaded.hash);
      }

      case 'save_file': {
        const rec = this.resolveRecord(input.sceneId);
        const targetPath = typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : rec.workspacePath ?? defaultScenePath(rec.title);
        const expectedHash = targetPath === rec.workspacePath ? rec.fileHash : null;
        const saved = await this.io.saveScene(targetPath, rec.scene, expectedHash, guard);
        rec.workspacePath = saved.path;
        rec.fileHash = saved.hash;
        rec.updatedAt = nowIso();
        return rec;
      }

      case 'read_glb': {
        const loaded = await this.io.readBinary(input.path);
        return loaded;
      }

      case 'import_glb': {
        const rec = this.resolveRecord(input.sceneId);
        if (typeof input.base64 !== 'string' || !input.base64) {
          throw new Scene3DError('缺少 3D 模型二进制内容', 400, 'invalid_input');
        }
        const rawFileName = typeof input.fileName === 'string' && input.fileName.trim() ? input.fileName.trim() : 'model.glb';
        const targetPath = typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : defaultImportedModelPath(rawFileName);
        const saved = await this.io.saveBinary(targetPath, input.base64, null, guard);

        const displayName = (typeof input.name === 'string' && input.name.trim()
          ? input.name.trim()
          : rawFileName.replace(/\.[^.]+$/, '') || 'Imported Model').slice(0, 80);
        const idSlug = displayName
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 24) || 'model';
        const objId = `${idSlug}-${randomUUID().slice(0, 6)}`;
        const position = normalizeVec3(input.position, [0, 0, 0]);
        const rotation = normalizeVec3(input.rotation, [0, 0, 0]);
        const scale = normalizeVec3(input.scale, [1, 1, 1]);
        const glbMeta = normalizeGlbMeta(input.glbMeta);
        const defaultClip = glbMeta?.animations?.[0]?.name;

        const addedObject: Scene3DObject = {
          id: objId,
          name: displayName,
          type: 'glb',
          parentId: null,
          geometry: { assetPath: saved.path },
          position,
          rotation,
          scale,
          ...(defaultClip ? { glbAnimation: { clip: defaultClip, speed: 1, loop: true, startOffset: 0, enabled: true } } : {}),
          ...(glbMeta ? { glbMeta } : {}),
          castShadow: true,
          receiveShadow: true,
          visible: true,
          locked: false,
        };
        rec.scene = normalizeScene({
          ...rec.scene,
          objects: [...rec.scene.objects, addedObject],
        });
        rec.revision += 1;
        rec.updatedAt = nowIso();
        return {
          record: rec,
          object: addedObject,
          path: saved.path,
          bytes: saved.bytes,
        };
      }

      case 'commit_export': {
        const rec = this.resolveRecord(input.sceneId);
        const kind = input.kind;
        if (kind !== 'png' && kind !== 'mp4' && kind !== 'webm' && kind !== 'glb') {
          throw new Scene3DError('不支持的导出格式', 400, 'invalid_input');
        }
        if (typeof input.base64 !== 'string' || !input.base64) {
          throw new Scene3DError('缺少导出数据', 400, 'invalid_input');
        }
        const targetPath = typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : defaultExportPath(rec.title, kind);
        const saved = await this.io.saveBinary(targetPath, input.base64, null, guard);
        const exportRec: Scene3DExportRecord = {
          kind,
          path: saved.path,
          ...(typeof input.width === 'number' ? { width: input.width } : {}),
          ...(typeof input.height === 'number' ? { height: input.height } : {}),
          ...(typeof input.fps === 'number' ? { fps: input.fps } : {}),
          ...(typeof input.duration === 'number' ? { duration: input.duration } : {}),
          bytes: saved.bytes,
          exportedAt: nowIso(),
        };
        rec.exports = [...rec.exports.slice(-19), exportRec];
        rec.updatedAt = nowIso();
        return {
          record: rec,
          export: exportRec,
        };
      }

      default:
        throw new Scene3DError(`未知的 UI 动作：${action}`, 400, 'unknown_action');
    }
  }
}
