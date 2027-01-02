/**
 * Stateful 3D stage store for `@chengzhiyi/pi-3d`.
 * Manages drafts, revision CAS, human-lock protection, candidate resolution, and `pi-video` handoff metadata.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { HostedToolResult } from '@chengzhiyi/pi-web-protocol';
import {
  buildWorldInspectionReport,
  collectReferencedWorkspaceAssets,
  diffSceneDocuments,
  type ContactPairInput,
  type ReferencedWorkspaceAsset,
  type SceneDiffSummary,
} from '../contract/inspect.ts';
import { applyScenePatch } from '../contract/merge.ts';
import {
  dirnamePosix,
  resolveRelativeInsideWorkspace,
  sanitizeWorkspaceDir,
  type WorkspaceAssetCategory,
  type WorkspaceAssetEntry,
} from '../contract/paths.ts';
import { SCENE3D_GUIDE_TEXT } from '../contract/tools.ts';
import {
  createGlbPreviewScene,
  createStarterScene,
  isRecord,
  normalizeCameraRules,
  normalizeGlbMeta,
  normalizeScene,
  normalizeSceneWithDiagnostics,
  normalizeVec3,
  Scene3DError,
  type BlenderDevicePreference,
  type NormalizeSceneDiagnostics,
  type RenderBackendId,
  type RenderQualityPreset,
  type Scene3DDocument,
  type Scene3DExportRecord,
  type Scene3DObject,
  type Scene3DPatchInput,
  type Scene3DRecord,
  type Scene3DSummary,
  type StarterPresetId,
} from '../contract/types.ts';
import { assertRelativePath, defaultExportPath, defaultImportedModelPath, defaultScenePath, type SceneWorkspaceIO } from './files.ts';
import { isBundledPresetId, isStarterPresetId, loadBundledPresetScene, readBundledGlbAsset } from './presets.ts';
import {
  RenderBackendRegistry,
  ThreeWebGL2Backend,
  type OfflineRenderJobView,
  type RenderBackendStatus,
} from '../render/backend.ts';
import {
  inspectCachedPack,
  listCuratedPackStatuses,
  resolvePacksRoot,
  syncAssetPack,
  type PbrMapSlot,
} from '../packs/cache.ts';
import { findCuratedPack, parsePackRef } from '../packs/registry.ts';
import {
  ARKIT_CORE_SHAPE_KEYS,
  GAME_ENGINE_TO_PI3D_BONE_MAP,
  normalizeCharacterForgeSpec,
} from '../forge/character-spec.ts';

export interface Scene3DLookRenderRequest {
  scene: Scene3DDocument;
  times: number[];
  width: number;
  height: number;
  qualityPreset?: RenderQualityPreset;
  showSafeZone?: boolean;
  grid?: boolean;
  cwd?: string | null;
  workspacePath?: string | null;
  compareImage?: { data: string; mimeType: string } | null;
  readWorkspaceAsset?: (relPath: string, scenePath?: string | null) => Promise<Buffer | null>;
}

export interface Scene3DLookRenderedFrame {
  time: number;
  data: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
  kind?: 'frame' | 'contact-sheet' | 'diff';
  label?: string;
  diffScore?: number;
}

export interface Scene3DRenderBridge {
  renderFrames(req: Scene3DLookRenderRequest): Promise<Scene3DLookRenderedFrame[]>;
}

export interface StoreCheckpoint {
  focusedId: string | null;
  scenes: Scene3DRecord[];
}

function safeJsonForHtml(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

export function buildOpenFilmSceneHtml(
  scene: Scene3DDocument,
  options: {
    width?: number;
    height?: number;
    fps?: number;
    engineSrc?: string;
    qualityPreset?: RenderQualityPreset;
    workspacePath?: string | null;
  } = {},
): string {
  const width = Math.max(160, Math.min(3840, Math.round(options.width ?? 1920)));
  const height = Math.max(120, Math.min(2160, Math.round(options.height ?? 1080)));
  const fps = Math.max(12, Math.min(60, Math.round(options.fps ?? scene.timeline.fps ?? 30)));
  const duration = Math.max(0.5, scene.timeline.duration || 6);
  const engineSrc = options.engineSrc ?? './assets/stage-engine.js';
  const sceneToEmbed: Scene3DDocument = options.qualityPreset
    ? { ...scene, render: { ...(scene.render ?? {}), qualityPreset: options.qualityPreset } }
    : scene;
  const embeddedJson = safeJsonForHtml(sceneToEmbed);
  const basePathJson = safeJsonForHtml(options.workspacePath ?? null);

  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '  <meta charset="utf-8">',
    `  <title>${scene.title.replace(/[<>&"]/g, '')}</title>`,
    '  <style>html,body,#stage{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:#000;}</style>',
    '</head>',
    '<body>',
    '  <div id="stage"></div>',
    `  <script id="pi3d-scene" type="application/json">${embeddedJson}</script>`,
    '  <script type="module">',
    `    import { Stage3DEngine, normalizeScene } from '${engineSrc}';`,
    '    const container = document.getElementById("stage");',
    '    const raw = JSON.parse(document.getElementById("pi3d-scene").textContent || "{}");',
    `    const doc = normalizeScene(raw, { basePath: ${basePathJson} });`,
    '    async function loadAsset(assetPath) {',
    '      const rawRef = String(assetPath || "").trim();',
    '      const normalized = rawRef.replace(/^\\.?\\/+/, "");',
    '      const candidates = ["./assets/" + normalized.split("/").pop(), rawRef.startsWith("./") || rawRef.startsWith("../") ? rawRef : "./" + normalized];',
    '      for (const url of candidates) {',
    '        const res = await fetch(url);',
    '        if (res.ok) return res.arrayBuffer();',
    '      }',
    '      throw new Error("Missing offline 3D asset: " + assetPath);',
    '    }',
    '    const engine = new Stage3DEngine(container, {',
    '      autoStartLoop: false,',
    '      loadWorkspaceGlb: loadAsset,',
    '      loadWorkspaceAsset: loadAsset,',
    '    });',
    `    engine.setSceneWorkspacePath(${basePathJson});`,
    '    engine.applyDocument(doc, false);',
    '    const ready = engine.waitReady().then(() => {',
    `      engine.renderDeterministicFrame(0, ${width}, ${height}, { hideGrid: true });`,
    '    });',
    '    window.film = {',
    `      width: ${width},`,
    `      height: ${height},`,
    `      fps: ${fps},`,
    `      duration: ${duration},`,
    '      ready,',
    '      frame(t) {',
    `        engine.renderDeterministicFrame(t, ${width}, ${height}, { hideGrid: true });`,
    '      },',
    '    };',
    '  </script>',
    '</body>',
    '</html>',
  ].join('\n');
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
      const wp = typeof item.workspacePath === 'string' ? item.workspacePath : null;
      const scene = normalizeScene(item.scene, { basePath: wp });
      const pending = isRecord(item.pendingCandidate) && isRecord(item.pendingCandidate.proposedScene)
        ? {
            createdAt: typeof item.pendingCandidate.createdAt === 'string' ? item.pendingCandidate.createdAt : nowIso(),
            note: typeof item.pendingCandidate.note === 'string' ? item.pendingCandidate.note : 'Agent proposal',
            conflicts: Array.isArray(item.pendingCandidate.conflicts) ? item.pendingCandidate.conflicts : [],
            appliedSummary: Array.isArray(item.pendingCandidate.appliedSummary) ? item.pendingCandidate.appliedSummary : [],
            proposedScene: normalizeScene(item.pendingCandidate.proposedScene, { basePath: wp }),
          }
        : null;
      const exportsList: Scene3DExportRecord[] = Array.isArray(item.exports)
        ? item.exports.filter(
            (e): e is Scene3DExportRecord =>
              isRecord(e) &&
              typeof e.path === 'string' &&
              ['png', 'mp4', 'webm', 'glb', 'blend'].includes(String(e.kind)),
          )
        : [];
      const warnings = Array.isArray(item.warnings)
        ? item.warnings.filter((w): w is string => typeof w === 'string').slice(0, 32)
        : [];
      const sourceModelPath = typeof item.sourceModelPath === 'string' && item.sourceModelPath.trim()
        ? item.sourceModelPath.trim()
        : null;
      scenes.push({
        sceneId: item.sceneId,
        title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : scene.title,
        revision: typeof item.revision === 'number' && Number.isSafeInteger(item.revision) && item.revision >= 1 ? item.revision : 1,
        workspacePath: typeof item.workspacePath === 'string' ? item.workspacePath : null,
        ...(sourceModelPath ? { sourceModelPath } : {}),
        fileHash: typeof item.fileHash === 'string' ? item.fileHash : null,
        updatedAt: typeof item.updatedAt === 'string' ? item.updatedAt : nowIso(),
        scene,
        pendingCandidate: pending as Scene3DRecord['pendingCandidate'],
        exports: exportsList.slice(-20),
        ...(warnings.length > 0 ? { warnings } : {}),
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
  private readonly renderBridge?: Scene3DRenderBridge;
  private readonly backends: RenderBackendRegistry;

  constructor(io: SceneWorkspaceIO, renderBridge?: Scene3DRenderBridge, backendRegistry?: RenderBackendRegistry) {
    this.io = io;
    this.renderBridge = renderBridge;
    this.backends = backendRegistry ?? new RenderBackendRegistry([new ThreeWebGL2Backend(renderBridge)]);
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

  private createDraft(
    scene: Scene3DDocument,
    workspacePath: string | null = null,
    fileHash: string | null = null,
    warnings: string[] = [],
    sourceModelPath: string | null = null,
  ): Scene3DRecord {
    const sceneId = `s3d-${randomUUID().slice(0, 8)}`;
    const record: Scene3DRecord = {
      sceneId,
      title: scene.title,
      revision: 1,
      workspacePath,
      ...(sourceModelPath ? { sourceModelPath } : {}),
      fileHash,
      updatedAt: nowIso(),
      scene,
      pendingCandidate: null,
      exports: [],
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    this.scenes.set(sceneId, record);
    this.focusedId = sceneId;
    return record;
  }

  async invokeTool(
    action: string,
    input: Record<string, unknown>,
    guard: () => void,
    execContext?: { cwd?: string | null },
  ): Promise<unknown> {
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
                warnings: loaded.warnings.length > 0 ? loaded.warnings : undefined,
              })
            : this.createDraft(loaded.scene, loaded.path, loaded.hash, loaded.warnings);
          this.focusedId = rec.sceneId;
          return this.toolReadPayload(rec);
        }
        const rec = this.resolveRecord(input.sceneId);
        return this.toolReadPayload(rec);
      }

      case 'create': {
        const preset = typeof input.preset === 'string' && isStarterPresetId(input.preset)
          ? (input.preset as StarterPresetId)
          : 'blank';
        const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined;
        let scene: Scene3DDocument;
        let warnings: string[] = [];
        const targetWorkspacePath = typeof input.workspacePath === 'string' && input.workspacePath.trim()
          ? input.workspacePath.trim()
          : null;
        if (isRecord(input.scene)) {
          const norm = normalizeSceneWithDiagnostics(
            { ...input.scene, ...(title ? { title } : {}) },
            { basePath: targetWorkspacePath },
          );
          scene = norm.doc;
          warnings = norm.warnings;
        } else if (isBundledPresetId(preset)) {
          scene = await loadBundledPresetScene(preset, title);
        } else {
          scene = createStarterScene(preset, title);
        }
        const rec = this.createDraft(scene, null, null, warnings);
        if (targetWorkspacePath) {
          const saved = await this.io.saveScene(targetWorkspacePath, rec.scene, null, guard);
          rec.workspacePath = saved.path;
          rec.fileHash = saved.hash;
        }
        return {
          text: [
            `Created 3D stage "${rec.title}" (sceneId: ${rec.sceneId}, revision: ${rec.revision}).`,
            `Objects: ${rec.scene.objects.length} · Lights: ${rec.scene.lights.length} · Timeline: ${rec.scene.timeline.duration}s @ ${rec.scene.timeline.fps}fps.`,
            rec.workspacePath ? `Saved to workspace: ${rec.workspacePath}` : 'Draft stored in session state (call scene3d_save to commit `.pi3d` to workspace).',
            ...(warnings.length > 0 ? [`Warnings:\n- ${warnings.join('\n- ')}`] : []),
          ].join('\n'),
          details: {
            sceneId: rec.sceneId,
            panelAlias: `scene3d:${rec.sceneId}`,
            revision: rec.revision,
            workspacePath: rec.workspacePath,
            summary: toSummary(rec),
            warnings,
          },
        };
      }

      case 'patch': {
        const rec = this.resolveRecord(input.sceneId);
        const patchInput = input as unknown as Scene3DPatchInput;
        const outcome = applyScenePatch(rec.scene, patchInput, rec.workspacePath);
        rec.scene = outcome.appliedScene;
        rec.title = outcome.appliedScene.title;
        rec.revision += 1;
        rec.updatedAt = nowIso();
        rec.warnings = outcome.warnings.length > 0 ? outcome.warnings : undefined;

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
        if (outcome.warnings.length > 0) {
          lines.push(`Warnings: ${outcome.warnings.join(' | ')}`);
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
            warnings: outcome.warnings,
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
        rec.sourceModelPath = null;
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

        const dur = primaryAsset?.duration ?? rec.scene.timeline.duration;
        const width = primaryAsset?.width ?? 1920;
        const height = primaryAsset?.height ?? 1080;
        const fps = primaryAsset?.fps ?? rec.scene.timeline.fps;
        const sceneSlug =
          rec.title
            .toLowerCase()
            .replace(/[^a-z0-9_-]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 36) || 'stage-3d';
        const pageFileName = `${sceneSlug}-3d.html`;
        const filmSceneHtml = buildOpenFilmSceneHtml(rec.scene, {
          width,
          height,
          fps,
          engineSrc: './assets/stage-engine.js',
          workspacePath: rec.workspacePath,
        });
        const directFilmHtml = [
          `<film width="${width}" height="${height}" fps="${fps}">`,
          `  <!-- Offline deterministic 3D page: copy @chengzhiyi/pi-3d/dist/stage-engine.js -> ${filmFolder}/assets/stage-engine.js -->`,
          `  <page src="${pageFileName}" at="0s" dur="${dur}s"></page>`,
          `</film>`,
        ].join('\n');

        if (!primaryAsset) {
          return {
            text: [
              `3D Stage "${rec.title}" (${rec.sceneId}) can be rendered directly in @chengzhiyi/pi-video (OpenFilm) without a manual browser Export click:`,
              `1. Copy \`@chengzhiyi/pi-3d/dist/stage-engine.js\` (and any referenced \`.glb\`/texture/\`.hdr\` files) into \`${filmFolder}/assets/\`.`,
              `2. Write \`details.filmSceneHtml\` to \`${filmFolder}/${pageFileName}\` (honors \`humanEdits\`, awaits \`waitReady()\`, and calls \`renderDeterministicFrame()\`).`,
              `3. Open \`${filmFolder}\` via \`video_open\`, include \`<page src="${pageFileName}" at="0s" dur="${dur}s"></page>\` in \`film.html\`, and run \`video_render\`.`,
              `(Alternatively, the user can still click "导出视频 (pi-video)" / "导出高清 PNG" in the 3D Stage panel to export directly into \`scenes/\`.)`,
            ].join('\n'),
            details: {
              sceneId: rec.sceneId,
              ready: false,
              headlessReady: true,
              exports: rec.exports,
              filmFolder,
              pageFileName,
              stageEngineEntry: './dist/stage-engine.js',
              filmHtml: directFilmHtml,
              filmSceneHtml,
            },
          };
        }

        const assetFileName = primaryAsset.path.split('/').pop()!;
        const clipTag = primaryAsset.kind === 'png'
          ? `  <img src="assets/${assetFileName}" at="0s" dur="${dur}s" style="left:0;top:0;width:100%;height:100%;object-fit:cover">`
          : `  <video src="assets/${assetFileName}" at="0s" dur="${dur}s" style="left:0;top:0;width:100%;height:100%;object-fit:cover"></video>`;
        const filmHtml = [
          `<film width="${width}" height="${height}" fps="${fps}">`,
          `  <!-- Copy ${primaryAsset.path} -> ${filmFolder}/assets/${assetFileName} -->`,
          clipTag,
          `</film>`,
        ].join('\n');

        return {
          text: [
            `3D Stage "${rec.title}" is ready for @chengzhiyi/pi-video (OpenFilm):`,
            `- Latest exported asset: \`${primaryAsset.path}\` (${primaryAsset.kind.toUpperCase()}, ${width}x${height}${primaryAsset.fps ? ` @ ${primaryAsset.fps}fps` : ''}, ${(primaryAsset.bytes / 1024).toFixed(1)} KiB)`,
            `- Copy \`${primaryAsset.path}\` into \`${filmFolder}/assets/${assetFileName}\`, open \`${filmFolder}\` via \`video_open\`, reference it in \`film.html\`, add titles/voiceover/captions, and run \`video_render\`.`,
            `- Offline deterministic \`window.film\` page template is also included in \`details.filmSceneHtml\` (uses \`stage-engine.js\`, honors \`humanEdits\`).`,
            '',
            '```html',
            filmHtml,
            '```',
          ].join('\n'),
          details: {
            sceneId: rec.sceneId,
            ready: true,
            headlessReady: true,
            filmFolder,
            pageFileName,
            stageEngineEntry: './dist/stage-engine.js',
            asset: primaryAsset,
            allExports: rec.exports,
            filmHtml,
            filmSceneHtml,
          },
        };
      }

      case 'inspect_world': {
        const resolved = await this.resolveSceneForInspection(input);
        const rawTimes = Array.isArray(input.times)
          ? input.times.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).slice(0, 16)
          : [0];
        const times = rawTimes.length > 0 ? rawTimes : [0];
        const contactPairs: ContactPairInput[] = Array.isArray(input.contactPairs)
          ? input.contactPairs
              .filter(
                (p): p is ContactPairInput =>
                  isRecord(p) && typeof p.source === 'string' && p.source.trim().length > 0 && typeof p.target === 'string' && p.target.trim().length > 0,
              )
              .map((p) => ({ source: p.source.trim(), target: p.target.trim() }))
              .slice(0, 64)
          : [];
        const safeZoneNodes = Array.isArray(input.safeZoneNodes)
          ? input.safeZoneNodes.filter((id): id is string => typeof id === 'string' && id.trim().length > 0).map((id) => id.trim()).slice(0, 64)
          : undefined;
        const cameraRules = normalizeCameraRules(input.cameraRules);

        const referenced = collectReferencedWorkspaceAssets(resolved.scene);
        const missingAssets: ReferencedWorkspaceAsset[] = [];
        const existsCache = new Map<string, boolean>();
        for (const asset of referenced) {
          let exists = existsCache.get(asset.path);
          if (exists === undefined) {
            exists = await this.io.assetExists(asset.path, resolved.workspacePath);
            existsCache.set(asset.path, exists);
          }
          if (!exists) missingAssets.push(asset);
        }

        const report = buildWorldInspectionReport(resolved.scene, {
          times,
          contactPairs,
          safeZoneNodes,
          cameraRules,
          diagnostics: resolved.diagnostics,
          warnings: resolved.warnings,
          missingAssets,
        });

        const summaryLines: string[] = [
          `World inspection for "${resolved.scene.title}" (${resolved.scene.objects.length} objects, ${report.frames.length} timestamp(s)):`,
        ];
        if (report.warnings.length > 0) {
          summaryLines.push(`- Normalization warnings (${report.warnings.length}): ${report.warnings.join(' | ')}`);
        }
        if (report.missingAssets.length > 0) {
          summaryLines.push(
            `- Missing workspace assets (${report.missingAssets.length}): ${report.missingAssets.map((a) => `${a.path} (${a.usedBy})`).join(', ')}`,
          );
        } else {
          summaryLines.push(`- Assets OK (${report.referencedAssets.length} referenced, 0 missing).`);
        }
        if (report.transparentDepthWriteHazards.length > 0) {
          summaryLines.push(
            `- Transparent depthWrite hazards (${report.transparentDepthWriteHazards.length}): ${report.transparentDepthWriteHazards.map((h) => h.id).join(', ')}`,
          );
        }
        if (report.issues.length > 0) {
          summaryLines.push(
            `- QA issues (${report.issues.length}): ${report.issues.slice(0, 8).map((iss) => `[${iss.severity}:${iss.code}] ${iss.message}`).join(' | ')}`,
          );
        }
        for (const f of report.frames) {
          const contactNotes = f.contacts.map((c) => `${c.source}->${c.target}:${c.status}${c.verticalGap !== undefined ? `(${c.verticalGap})` : ''}`);
          summaryLines.push(
            `- t=${f.time}s: cam=[${f.camera.position.join(',')}] -> [${f.camera.target.join(',')}] fov=${f.camera.fov}` +
              (contactNotes.length > 0 ? ` | contacts: ${contactNotes.join(', ')}` : '') +
              (f.safeZone.outOfFrame16x9.length > 0 ? ` | outOf16:9=[${f.safeZone.outOfFrame16x9.join(',')}]` : '') +
              (f.safeZone.clippedIn9x16.length > 0 ? ` | clipped9:16=[${f.safeZone.clippedIn9x16.join(',')}]` : ''),
          );
        }

        return {
          text: summaryLines.join('\n'),
          details: {
            sceneId: resolved.sceneId,
            workspacePath: resolved.workspacePath,
            ...report,
          },
        };
      }

      case 'look': {
        const resolved = await this.resolveSceneForInspection(input);
        const rawTimes = Array.isArray(input.times)
          ? input.times.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).slice(0, 8)
          : [0];
        const times = rawTimes.length > 0 ? rawTimes : [0];
        const width = typeof input.width === 'number' && Number.isFinite(input.width)
          ? Math.max(160, Math.min(3840, Math.round(input.width)))
          : 960;
        const height = typeof input.height === 'number' && Number.isFinite(input.height)
          ? Math.max(120, Math.min(2160, Math.round(input.height)))
          : 540;
        const qualityPreset =
          input.qualityPreset === 'draft' || input.qualityPreset === 'studio' || input.qualityPreset === 'cinema'
            ? input.qualityPreset
            : resolved.scene.render?.qualityPreset ?? 'draft';
        const showSafeZone = Boolean(input.showSafeZone);
        const grid = Boolean(input.grid);

        const inspection = buildWorldInspectionReport(resolved.scene, {
          times,
          diagnostics: resolved.diagnostics,
          warnings: resolved.warnings,
        });

        const content: HostedToolResult['content'] = [];
        let sceneDiff: SceneDiffSummary | null = null;
        let compareImagePath: string | null = null;
        let compareImagePayload: { data: string; mimeType: string } | null = null;
        const compareBlocks: Array<{ type: 'image'; data: string; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }> = [];

        if (typeof input.compareWithPath === 'string' && input.compareWithPath.trim()) {
          const cmpPath = input.compareWithPath.trim();
          if (cmpPath.toLowerCase().endsWith('.pi3d')) {
            const baseline = await this.io.readScene(cmpPath);
            sceneDiff = diffSceneDocuments(resolved.scene, baseline.scene);
          } else if (/\.(png|jpe?g|webp)$/i.test(cmpPath)) {
            const img = await this.io.readAsset(cmpPath);
            if (img.mime === 'image/png' || img.mime === 'image/jpeg' || img.mime === 'image/webp') {
              compareImagePath = img.path;
              compareImagePayload = { data: img.base64, mimeType: img.mime };
              compareBlocks.push({ type: 'image', data: img.base64, mimeType: img.mime });
            }
          }
        }

        const requestedBackend = this.parseBackendId(input.backend) ?? resolved.scene.render?.backend ?? 'three-webgl2';
        const samples =
          typeof input.samples === 'number' && Number.isFinite(input.samples)
            ? Math.max(1, Math.min(512, Math.round(input.samples)))
            : resolved.scene.render?.samples;
        const denoise = typeof input.denoise === 'boolean' ? input.denoise : resolved.scene.render?.denoise;
        const device = this.parseDevicePreference(input.device) ?? resolved.scene.render?.device;

        let activeBackendId: RenderBackendId = requestedBackend;
        let backendNotice: string | null = null;
        let renderedFrames: Scene3DLookRenderedFrame[] = [];

        if (requestedBackend !== 'three-webgl2') {
          if (this.backends.listIds().includes(requestedBackend)) {
            const backend = this.backends.get(requestedBackend);
            const status = await backend.detect();
            if (status.available) {
              renderedFrames = await backend.renderFrame({
                scene: resolved.scene,
                times,
                width,
                height,
                qualityPreset,
                samples,
                denoise,
                device,
                showSafeZone,
                grid,
                cwd: execContext?.cwd ?? null,
                workspacePath: resolved.workspacePath,
              });
            } else {
              activeBackendId = 'three-webgl2';
              backendNotice = `Backend "${requestedBackend}" unavailable (${status.reason ?? 'not installed'}); fell back to built-in three-webgl2.${status.help ? ` Install: ${status.help}` : ''}`;
            }
          } else {
            activeBackendId = 'three-webgl2';
            backendNotice = `Backend "${requestedBackend}" is not registered; fell back to built-in three-webgl2.`;
          }
        }

        if (activeBackendId === 'three-webgl2' && this.renderBridge) {
          renderedFrames = await this.renderBridge.renderFrames({
            scene: resolved.scene,
            times,
            width,
            height,
            qualityPreset,
            showSafeZone,
            grid,
            cwd: execContext?.cwd ?? null,
            workspacePath: resolved.workspacePath,
            compareImage: compareImagePayload,
            readWorkspaceAsset: async (relPath, scenePath) => {
              try {
                const res = await this.io.readAsset(relPath, scenePath);
                return Buffer.from(res.base64, 'base64');
              } catch {
                return null;
              }
            },
          });
        }

        const filmSceneHtml = buildOpenFilmSceneHtml(resolved.scene, {
          width,
          height,
          fps: resolved.scene.timeline.fps,
          qualityPreset,
          engineSrc: './assets/stage-engine.js',
          workspacePath: resolved.workspacePath,
        });

        const lines: string[] = [
          `3D Look "${resolved.scene.title}" (${width}x${height}, backend=${activeBackendId}, quality=${qualityPreset}, toneMapping=${resolved.scene.environment.toneMapping ?? 'aces'}, preset=${resolved.scene.environment.preset}):`,
          `- Objects: ${resolved.scene.objects.length} · Lights: ${resolved.scene.lights.length} · Times: [${times.join(', ')}]s`,
        ];
        if (backendNotice) {
          lines.push(`- Backend fallback: ${backendNotice}`);
        }
        if (renderedFrames.length > 0) {
          lines.push(`- Rendered ${renderedFrames.length} deterministic frame image(s) attached below.`);
        } else {
          lines.push(`- Headless deterministic render spec generated (stage-engine.js + filmSceneHtml ready for browser/OpenFilm rendering).`);
        }
        if (inspection.warnings.length > 0) {
          lines.push(`- Warnings: ${inspection.warnings.join(' | ')}`);
        }
        if (showSafeZone) {
          for (const f of inspection.frames) {
            lines.push(
              `- Safe-zone @ t=${f.time}s: outOf16:9=[${f.safeZone.outOfFrame16x9.join(', ') || 'none'}], clipped9:16=[${f.safeZone.clippedIn9x16.join(', ') || 'none'}]`,
            );
          }
        }
        if (sceneDiff) {
          lines.push(
            `- Diff vs ${input.compareWithPath}: +${sceneDiff.addedObjectIds.length} added, -${sceneDiff.removedObjectIds.length} removed, ~${sceneDiff.changedObjectIds.length} changed, cameraChanged=${sceneDiff.cameraChanged}, envChanged=${sceneDiff.environmentChanged}, renderChanged=${sceneDiff.renderChanged}.`,
          );
        }
        if (compareImagePath) {
          lines.push(`- Comparison image attached from \`${compareImagePath}\`.`);
        }

        content.push({ type: 'text', text: lines.join('\n') });
        for (const frame of renderedFrames) {
          content.push({ type: 'image', data: frame.data, mimeType: frame.mimeType });
        }
        for (const img of compareBlocks) {
          content.push(img);
        }

        const result: HostedToolResult = {
          $hosted: 'tool-result',
          content,
          details: {
            sceneId: resolved.sceneId,
            workspacePath: resolved.workspacePath,
            renderedFrameCount: renderedFrames.length,
            compareImagePath,
            sceneDiff,
            renderSpec: {
              backend: activeBackendId,
              requestedBackend,
              backendNotice,
              width,
              height,
              times,
              qualityPreset,
              showSafeZone,
              stageEngineEntry: './dist/stage-engine.js',
              filmSceneHtml,
            },
            inspection,
          },
        };
        return result;
      }

      case 'bundle': {
        const mode = input.mode;
        if (mode !== 'inspect' && mode !== 'export' && mode !== 'import') {
          throw new Scene3DError('bundle mode 必须为 inspect / export / import', 400, 'invalid_input');
        }
        return this.runBundle(mode, input, guard);
      }

      case 'render_offline': {
        return this.runRenderOfflineTool(input, execContext);
      }

      case 'material_pack': {
        return this.runMaterialPackTool(input, guard);
      }

      case 'character_forge': {
        return this.runCharacterForgeTool(input);
      }

      default:
        throw new Scene3DError(`未知的工具动作：${action}`, 400, 'unknown_action');
    }
  }

  private parseBackendId(raw: unknown): RenderBackendId | undefined {
    return raw === 'three-webgl2' || raw === 'blender-cycles' || raw === 'blender-eevee' ? raw : undefined;
  }

  private parseDevicePreference(raw: unknown): BlenderDevicePreference | undefined {
    return raw === 'auto' || raw === 'metal' || raw === 'cuda' || raw === 'optix' || raw === 'hip' || raw === 'cpu'
      ? raw
      : undefined;
  }

  private async detectBackendsPayload(): Promise<{
    defaultBackend: RenderBackendId;
    backends: RenderBackendStatus[];
  }> {
    const backends = await this.backends.detectAll();
    return {
      defaultBackend: 'three-webgl2',
      backends,
    };
  }

  private pickOfflineBackend(requested?: RenderBackendId): RenderBackendId {
    if (requested) return requested;
    const rec = this.focusedId ? this.scenes.get(this.focusedId) : null;
    const fromScene = rec?.scene.render?.backend;
    if (fromScene && fromScene !== 'three-webgl2') return fromScene;
    return 'blender-cycles';
  }

  private async runRenderOfflineTool(
    input: Record<string, unknown>,
    execContext?: { cwd?: string | null },
  ): Promise<HostedToolResult | { text: string; details: Record<string, unknown> }> {
    const mode = typeof input.mode === 'string' ? input.mode : 'status';

    if (mode === 'status') {
      const status = await this.detectBackendsPayload();
      const lines = [
        '3D Render Backends:',
        ...status.backends.map(
          (b) =>
            `- ${b.id}: ${b.available ? 'available' : 'unavailable'}${b.version ? ` (${b.version})` : ''}${b.reason ? ` — ${b.reason}` : ''}`,
        ),
      ];
      return {
        text: lines.join('\n'),
        details: status,
      };
    }

    if (mode === 'job_status' || mode === 'cancel') {
      const jobId = typeof input.jobId === 'string' && input.jobId.trim() ? input.jobId.trim() : '';
      if (!jobId) {
        throw new Scene3DError('job_status / cancel 模式必须提供 jobId', 400, 'invalid_input');
      }
      const backendId = this.parseBackendId(input.backend) ?? 'blender-cycles';
      const backend = this.backends.get(backendId);
      const waitMs = typeof input.waitMs === 'number' && Number.isFinite(input.waitMs)
        ? Math.max(0, Math.min(25_000, Math.round(input.waitMs)))
        : 0;
      const view: OfflineRenderJobView =
        mode === 'cancel'
          ? await backend.cancelJob!(jobId)
          : await backend.getJobStatus!(jobId, waitMs);
      return this.formatOfflineJobToolResult(view);
    }

    const resolved = await this.resolveSceneForInspection(input);
    const backendId = this.parseBackendId(input.backend) ?? this.pickOfflineBackend();
    const backend = this.backends.get(backendId);
    const detected = await backend.detect();
    if (!detected.available) {
      return {
        text: `Render backend "${backendId}" is unavailable: ${detected.reason ?? 'not installed'}.\n${detected.help ? `Install guide: ${detected.help}\n` : ''}Built-in Three.js WebGL2 remains available for realtime preview and export.`,
        details: {
          available: false,
          backend: backendId,
          status: detected,
        },
      };
    }

    const width = typeof input.width === 'number' && Number.isFinite(input.width)
      ? Math.max(160, Math.min(3840, Math.round(input.width)))
      : mode === 'sequence' ? 1920 : 1280;
    const height = typeof input.height === 'number' && Number.isFinite(input.height)
      ? Math.max(120, Math.min(2160, Math.round(input.height)))
      : mode === 'sequence' ? 1080 : 720;
    const samples = typeof input.samples === 'number' && Number.isFinite(input.samples)
      ? Math.max(1, Math.min(512, Math.round(input.samples)))
      : resolved.scene.render?.samples;
    const denoise = typeof input.denoise === 'boolean' ? input.denoise : resolved.scene.render?.denoise;
    const device = this.parseDevicePreference(input.device) ?? resolved.scene.render?.device;
    const waitMs = typeof input.waitMs === 'number' && Number.isFinite(input.waitMs)
      ? Math.max(0, Math.min(25_000, Math.round(input.waitMs)))
      : mode === 'frame' ? 25_000 : 5_000;

    if (mode === 'frame') {
      const time = typeof input.time === 'number' && Number.isFinite(input.time) ? Math.max(0, input.time) : 0;
      const outputPath = typeof input.outputPath === 'string' && input.outputPath.trim()
        ? input.outputPath.trim()
        : defaultExportPath(resolved.scene.title, 'png');
      if (backendId === 'three-webgl2') {
        const frames = await backend.renderFrame({
          scene: resolved.scene,
          times: [time],
          width,
          height,
          cwd: execContext?.cwd ?? null,
          workspacePath: resolved.workspacePath,
        });
        const content: HostedToolResult['content'] = [
          { type: 'text', text: `Rendered ${frames.length} frame(s) via three-webgl2 (${width}x${height} @ t=${time}s).` },
          ...frames.map((f) => ({ type: 'image' as const, data: f.data, mimeType: f.mimeType })),
        ];
        return {
          $hosted: 'tool-result',
          content,
          details: { backend: backendId, width, height, time, renderedFrameCount: frames.length },
        };
      }
      const view = await backend.startFrameJob!({
        scene: resolved.scene,
        times: [time],
        width,
        height,
        samples,
        denoise,
        device,
        outputPath,
        workspacePath: resolved.workspacePath,
        waitMs,
      });
      this.recordOfflineExportIfDone(resolved.sceneId, view, width, height);
      return this.formatOfflineJobToolResult(view);
    }

    if (mode === 'sequence') {
      if (!backend.startSequenceJob) {
        throw new Scene3DError(`Backend "${backendId}" does not support headless sequence jobs; choose blender-cycles or blender-eevee.`, 400, 'unsupported_backend');
      }
      const rawFps = input.fps !== undefined ? Number(input.fps) : (resolved.scene.timeline.fps || 24);
      if (!Number.isSafeInteger(rawFps) || rawFps < 1 || rawFps > 120) {
        throw new Scene3DError(`Invalid fps (${String(input.fps)}): must be an integer between 1 and 120`, 400, 'invalid_input');
      }
      const fps = rawFps;
      const hasFrameRange = input.frameRange !== undefined;
      const hasTimeRange = input.startTime !== undefined || input.endTime !== undefined;
      if (hasFrameRange && hasTimeRange) {
        throw new Scene3DError('Cannot specify both frameRange and startTime/endTime', 400, 'invalid_input');
      }
      const outputMode = input.outputMode === 'frames' ? 'frames' : input.outputMode === 'mp4' ? 'mp4' : undefined;
      if (outputMode === 'frames' && typeof input.mp4Output === 'string' && input.mp4Output.trim()) {
        throw new Scene3DError('mp4Output cannot be set when outputMode is "frames"', 400, 'invalid_input');
      }
      let frameRange: { firstFrame: number; endExclusive: number } | undefined;
      if (hasFrameRange) {
        const fr = input.frameRange as Record<string, unknown>;
        if (!fr || typeof fr !== 'object' || Array.isArray(fr)) {
          throw new Scene3DError('frameRange must be { firstFrame, endExclusive }', 400, 'invalid_input');
        }
        const firstFrame = Number(fr.firstFrame);
        const endExclusive = Number(fr.endExclusive);
        if (!Number.isSafeInteger(firstFrame) || firstFrame < 0 || !Number.isSafeInteger(endExclusive) || endExclusive <= firstFrame) {
          throw new Scene3DError(`Invalid frameRange [${String(fr.firstFrame)}, ${String(fr.endExclusive)})`, 400, 'invalid_input');
        }
        frameRange = { firstFrame, endExclusive };
      }
      const startTime = hasFrameRange
        ? undefined
        : typeof input.startTime === 'number' && Number.isFinite(input.startTime)
          ? Math.max(0, input.startTime)
          : 0;
      const endTime = hasFrameRange
        ? undefined
        : typeof input.endTime === 'number' && Number.isFinite(input.endTime)
          ? Math.max(startTime ?? 0, input.endTime)
          : Math.max(startTime ?? 0, resolved.scene.timeline.duration || 4);
      const slug = resolved.scene.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'stage-3d';
      const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
      const outputDir = typeof input.outputDir === 'string' && input.outputDir.trim()
        ? input.outputDir.trim()
        : `scenes/renders/${slug}-${stamp}`;
      const mp4Output = outputMode === 'frames' || hasFrameRange
        ? undefined
        : typeof input.mp4Output === 'string' && input.mp4Output.trim()
          ? input.mp4Output.trim()
          : defaultExportPath(resolved.scene.title, 'mp4');
      const view = await backend.startSequenceJob({
        scene: resolved.scene,
        width,
        height,
        fps,
        ...(frameRange ? { frameRange } : { startTime, endTime }),
        ...(outputMode ? { outputMode } : {}),
        ...(typeof input.shotId === 'string' && input.shotId.trim() ? { shotId: input.shotId.trim() } : {}),
        ...(typeof input.sourceStartSec === 'number' && Number.isFinite(input.sourceStartSec) ? { sourceStartSec: input.sourceStartSec } : {}),
        ...(typeof input.manifestPath === 'string' && input.manifestPath.trim() ? { manifestPath: input.manifestPath.trim() } : {}),
        ...(typeof input.maxFramesPerChunk === 'number' && Number.isSafeInteger(input.maxFramesPerChunk) ? { maxFramesPerChunk: input.maxFramesPerChunk } : {}),
        outputDir,
        ...(mp4Output ? { mp4Output } : {}),
        samples,
        denoise,
        device,
        resume: input.resume === true,
        transparent: typeof input.transparent === 'boolean' ? input.transparent : undefined,
        workspacePath: resolved.workspacePath,
        waitMs,
      });
      const dur = frameRange ? (frameRange.endExclusive - frameRange.firstFrame) / fps : (endTime ?? 0) - (startTime ?? 0);
      this.recordOfflineExportIfDone(resolved.sceneId, view, width, height, fps, dur);
      return this.formatOfflineJobToolResult(view);
    }

    if (mode === 'export_blend') {
      const exportBackend = backend.startExportBlendJob
        ? backend
        : this.backends.get('blender-cycles');
      if (!exportBackend.startExportBlendJob) {
        throw new Scene3DError('Blender backend is required for export_blend.', 400, 'unsupported_backend');
      }
      const time = typeof input.time === 'number' && Number.isFinite(input.time) ? Math.max(0, input.time) : 0;
      const rawOut = typeof input.outputPath === 'string' && input.outputPath.trim()
        ? input.outputPath.trim()
        : defaultExportPath(resolved.scene.title, 'blend');
      const outputPath = rawOut.toLowerCase().endsWith('.blend') ? rawOut : `${rawOut}.blend`;
      const packResources = input.packResources !== false;
      const bakeAnimation = input.bakeAnimation === true;
      const fps = typeof input.fps === 'number' && Number.isFinite(input.fps)
        ? Math.max(1, Math.min(120, Math.round(input.fps)))
        : Math.max(1, Math.min(120, Math.round(resolved.scene.timeline.fps || 24)));
      const rawFrameRange = isRecord(input.frameRange)
        ? {
            firstFrame: Number(input.frameRange.firstFrame),
            endExclusive: Number(input.frameRange.endExclusive),
          }
        : undefined;
      const sourceStartSec = typeof input.sourceStartSec === 'number' && Number.isFinite(input.sourceStartSec)
        ? Math.max(0, input.sourceStartSec)
        : undefined;
      const overwrite = typeof input.overwrite === 'boolean' ? input.overwrite : undefined;
      const reportOutput = typeof input.reportOutput === 'string' && input.reportOutput.trim()
        ? input.reportOutput.trim()
        : undefined;
      const view = await exportBackend.startExportBlendJob({
        scene: resolved.scene,
        time,
        outputPath,
        packResources,
        bakeAnimation,
        fps,
        ...(rawFrameRange ? { frameRange: rawFrameRange } : {}),
        ...(sourceStartSec !== undefined ? { sourceStartSec } : {}),
        width,
        height,
        ...(overwrite !== undefined ? { overwrite } : {}),
        ...(reportOutput ? { reportOutput } : {}),
        workspacePath: resolved.workspacePath,
        waitMs: typeof input.waitMs === 'number' && Number.isFinite(input.waitMs)
          ? Math.max(0, Math.min(25_000, Math.round(input.waitMs)))
          : 25_000,
      });
      this.recordOfflineExportIfDone(resolved.sceneId, view, width, height);
      return this.formatOfflineJobToolResult(view);
    }

    throw new Scene3DError(`不支持的 scene3d_render mode: ${mode}`, 400, 'invalid_input');
  }

  private async runMaterialPackTool(
    input: Record<string, unknown>,
    guard: () => void,
  ): Promise<{ text: string; details: Record<string, unknown> }> {
    const mode = typeof input.mode === 'string' ? input.mode : 'list';
    const packsRoot = resolvePacksRoot();

    if (mode === 'list') {
      const packs = await listCuratedPackStatuses(packsRoot);
      const lines = [
        `CC0 Asset & 4K PBR Pack Cache (${packsRoot}):`,
        ...packs.map(
          (p) =>
            `- ${p.id} [${p.kind}, ${p.license}, default=${p.defaultResolution}]: ${p.cached ? 'cached (offline-ready)' : 'not-cached'} — ${p.label}`,
        ),
      ];
      return {
        text: lines.join('\n'),
        details: { packsRoot, packs },
      };
    }

    const packRef = typeof input.packRef === 'string' ? input.packRef.trim() : '';
    if (!packRef) {
      throw new Scene3DError('material_pack status / sync 模式必须提供 packRef（例如 polyhaven:knitted_fleece@4k）', 400, 'invalid_input');
    }
    const resolution = typeof input.resolution === 'string' && input.resolution.trim() ? input.resolution.trim() : undefined;

    if (mode === 'status') {
      let status;
      try {
        status = await inspectCachedPack(packRef, { packsRoot, resolution });
      } catch (err) {
        throw new Scene3DError(err instanceof Error ? err.message : String(err), 400, 'invalid_input');
      }
      return {
        text: `Pack ${status.ref}: ${status.cached ? 'cached' : 'not-cached'} (${status.cacheDir})`,
        details: { ...status },
      };
    }

    if (mode === 'sync') {
      let status;
      try {
        status = await syncAssetPack(packRef, {
          packsRoot,
          resolution,
          offlineOnly: input.offlineOnly === true,
        });
      } catch (err) {
        throw new Scene3DError(err instanceof Error ? err.message : String(err), 400, 'pack_sync_failed');
      }

      const workspaceMaps: Record<string, string> = {};
      let materialSnippet: Record<string, unknown> | undefined;
      if (typeof input.copyToWorkspaceDir === 'string' && input.copyToWorkspaceDir.trim()) {
        const cleanDir = sanitizeWorkspaceDir(input.copyToWorkspaceDir.trim());
        const slotToMaterialField: Record<PbrMapSlot, string> = {
          color: 'map',
          normal: 'normalMap',
          roughness: 'roughnessMap',
          displacement: 'displacementMap',
          ao: 'aoMap',
        };
        const parsed = parsePackRef(packRef, resolution);
        const curated = findCuratedPack(parsed.source, parsed.assetId);
        materialSnippet = {
          ...(curated?.recommendedMaterial ?? {}),
          materialPackRef: status.ref,
        };
        for (const [slot, absFile] of Object.entries(status.maps) as Array<[PbrMapSlot, string]>) {
          const fname = basename(absFile);
          const relDest = `${cleanDir}/${fname}`;
          const bytes = await readFile(absFile);
          const existing = await this.io.readBinaryIfExists(relDest);
          await this.io.saveBinary(relDest, bytes.toString('base64'), existing?.hash ?? null, guard);
          workspaceMaps[slot] = relDest;
          materialSnippet[slotToMaterialField[slot]] = relDest;
        }
      }

      const lines = [
        `Synced CC0 pack ${status.ref} (${status.license}) -> ${status.cacheDir}`,
        ...(Object.keys(workspaceMaps).length > 0
          ? [`Copied PBR maps to workspace: ${Object.values(workspaceMaps).join(', ')}`]
          : []),
      ];
      return {
        text: lines.join('\n'),
        details: {
          ...status,
          ...(Object.keys(workspaceMaps).length > 0 ? { workspaceMaps, materialSnippet } : {}),
        },
      };
    }

    throw new Scene3DError(`不支持的 scene3d_material_pack mode: ${mode}`, 400, 'invalid_input');
  }

  private async runCharacterForgeTool(
    input: Record<string, unknown>,
  ): Promise<HostedToolResult | { text: string; details: Record<string, unknown> }> {
    const mode = typeof input.mode === 'string' ? input.mode : 'status';
    const backend = this.backends.get('blender-cycles');

    if (mode === 'status') {
      const blender = await backend.detect();
      const mpfb = await inspectCachedPack('mpfb:v2.0.18');
      const stylized = await inspectCachedPack('blender-studio:human-base-meshes');
      const snowRig = await inspectCachedPack('blender-studio:snow-v5');
      const rainRig = await inspectCachedPack('blender-studio:rain-v4');
      const ellieRig = await inspectCachedPack('blender-studio:ellie-v1');
      const lines = [
        '3D Character Forge Status:',
        `- Blender (>= 4.2): ${blender.available ? `ready (${blender.version ?? 'ok'})` : `unavailable — ${blender.reason ?? ''}`}`,
        '- Handcrafted Stop-Motion / Clay / Vinyl Engine (`archetype: "handcrafted"`): ready (built-in, zero external download; presets: `needle-felt`, `matte-clay`, `designer-vinyl`)',
        `- MPFB2 Parametric Engine (mpfb:v2.0.18): ${mpfb.cached ? 'cached' : 'not-cached (sync via scene3d_material_pack)'}`,
        `- Blender Studio CC0 Stylized Base Meshes: ${stylized.cached ? 'cached' : 'not-cached (optional, sync via scene3d_material_pack)'}`,
        `- Blender Studio CC-BY Rigs: snow-v5=${snowRig.cached ? 'cached' : 'not-cached'}, rain-v4=${rainRig.cached ? 'cached' : 'not-cached'}, ellie-v1=${ellieRig.cached ? 'cached' : 'not-cached'}`,
        `- Canonical Rig Standard: pi3d-biped-v1 (${Object.keys(GAME_ENGINE_TO_PI3D_BONE_MAP).length} mapped slots + 5-finger bones)`,
        `- Core Shape Keys: ${ARKIT_CORE_SHAPE_KEYS.length} ARKit blendshapes`,
      ];
      return {
        text: lines.join('\n'),
        details: {
          blender,
          handcraftedPresets: ['needle-felt', 'matte-clay', 'designer-vinyl'],
          packs: { mpfb, stylized, snowRig, rainRig, ellieRig },
          rigStandard: 'pi3d-biped-v1',
          boneMap: GAME_ENGINE_TO_PI3D_BONE_MAP,
          shapeKeys: ARKIT_CORE_SHAPE_KEYS,
        },
      };
    }

    if (mode === 'job_status' || mode === 'cancel') {
      const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : '';
      if (!jobId) {
        throw new Scene3DError('character_forge job_status / cancel 模式必须提供 jobId', 400, 'invalid_input');
      }
      const waitMs =
        typeof input.waitMs === 'number' && Number.isFinite(input.waitMs)
          ? Math.max(0, Math.min(25_000, Math.round(input.waitMs)))
          : 0;
      const view = mode === 'cancel' ? await backend.cancelJob!(jobId) : await backend.getJobStatus!(jobId, waitMs);
      return this.formatOfflineJobToolResult(view);
    }

    if (mode === 'forge') {
      const detected = await backend.detect();
      if (!detected.available) {
        return {
          text: `Blender (>= 4.2) is required to forge 3D characters: ${detected.reason ?? 'not installed'}.\n${detected.help ? `Install guide: ${detected.help}` : ''}`,
          details: { available: false, blender: detected },
        };
      }
      if (!backend.startForgeCharacterJob) {
        throw new Scene3DError('Blender backend does not expose forge_character command.', 501, 'unsupported_backend');
      }

      const spec = normalizeCharacterForgeSpec(input.spec);
      if (spec.customBasePath) {
        spec.customBasePath = assertRelativePath(spec.customBasePath, new Set(['.glb', '.gltf', '.blend']));
      }
      if (spec.customHeadPath) {
        spec.customHeadPath = assertRelativePath(spec.customHeadPath, new Set(['.glb', '.gltf', '.blend']));
      }
      const rawOut =
        typeof input.outputPath === 'string' && input.outputPath.trim()
          ? input.outputPath.trim()
          : `assets/characters/character-${randomUUID().slice(0, 6)}.glb`;
      const outputPath = assertRelativePath(
        rawOut.toLowerCase().endsWith('.glb') ? rawOut : `${rawOut}.glb`,
        new Set(['.glb']),
      );
      const groomOutputPath =
        typeof input.groomOutputPath === 'string' && input.groomOutputPath.trim()
          ? assertRelativePath(input.groomOutputPath.trim(), new Set(['.json']))
          : `${outputPath.slice(0, -4)}.groom.json`;

      const waitMs =
        typeof input.waitMs === 'number' && Number.isFinite(input.waitMs)
          ? Math.max(0, Math.min(25_000, Math.round(input.waitMs)))
          : 25_000;

      const view = await backend.startForgeCharacterJob({
        spec: spec as unknown as Record<string, unknown>,
        outputPath,
        groomOutputPath,
        waitMs,
      });

      const sceneObjectSnippet = {
        id: `char-${outputPath.split('/').pop()?.replace(/\.glb$/i, '') ?? 'hero'}`,
        type: 'glb' as const,
        geometry: { assetPath: outputPath },
        position: [0, 0, 0] as [number, number, number],
        rotation: [0, 0, 0] as [number, number, number],
        scale: [1, 1, 1] as [number, number, number],
        hairGroom: {
          ...spec.hair,
          groomPath: groomOutputPath,
        },
      };

      const formatted = this.formatOfflineJobToolResult(view);
      return {
        ...formatted,
        details: {
          ...(formatted.details as Record<string, unknown>),
          spec,
          outputPath,
          groomOutputPath,
          sceneObjectSnippet,
        },
      };
    }

    throw new Scene3DError(`不支持的 scene3d_character_forge mode: ${mode}`, 400, 'invalid_input');
  }

  private recordOfflineExportIfDone(
    sceneId: string | null,
    view: OfflineRenderJobView,
    width: number,
    height: number,
    fps?: number,
    duration?: number,
  ): void {
    if (!sceneId || view.state !== 'done') return;
    const rec = this.scenes.get(sceneId);
    if (!rec) return;
    const files = view.files ?? [];
    for (const filePath of files) {
      const lower = filePath.toLowerCase();
      const kind = lower.endsWith('.mp4')
        ? 'mp4'
        : lower.endsWith('.png')
          ? 'png'
          : lower.endsWith('.blend')
            ? 'blend'
            : null;
      if (!kind) continue;
      if (rec.exports.some((e) => e.path === filePath)) continue;
      rec.exports = [
        ...rec.exports.slice(-19),
        {
          kind,
          path: filePath,
          width,
          height,
          ...(fps !== undefined ? { fps } : {}),
          ...(duration !== undefined ? { duration } : {}),
          bytes: 0,
          exportedAt: nowIso(),
        },
      ];
      rec.updatedAt = nowIso();
    }
  }

  private formatOfflineJobToolResult(view: OfflineRenderJobView): HostedToolResult {
    const lines = [
      `Offline Render [${view.backend}] job=${view.jobId} state=${view.state} elapsed=${(view.elapsedMs / 1000).toFixed(1)}s`,
    ];
    if (view.progress) lines.push(`- Progress: ${view.progress}`);
    if (view.files && view.files.length > 0) lines.push(`- Output files: ${view.files.join(', ')}`);
    if (view.exportReport) {
      lines.push(
        `- Export report: bakedAnimation=${view.exportReport.bakedAnimation}, bakedFrames=${view.exportReport.bakedFrames}, completeExport=${view.exportReport.completeExport}, unsupportedItems=${view.exportReport.unsupportedItems.length}, missingAssets=${view.exportReport.missingAssets.length}`,
      );
    }
    if (view.state === 'failed' || view.state === 'timed_out') {
      lines.push(`- Tail log:\n${view.output.slice(-800)}`);
    }
    const content: HostedToolResult['content'] = [{ type: 'text', text: lines.join('\n') }];
    for (const img of view.images ?? []) {
      const mimeType = img.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
      content.push({ type: 'image', data: img.data, mimeType });
    }
    return {
      $hosted: 'tool-result',
      content,
      details: { ...view },
    };
  }

  private async resolveSceneForInspection(input: Record<string, unknown>): Promise<{
    sceneId: string | null;
    workspacePath: string | null;
    scene: Scene3DDocument;
    warnings: string[];
    diagnostics: Partial<NormalizeSceneDiagnostics>;
  }> {
    if (typeof input.path === 'string' && input.path.trim()) {
      const loaded = await this.io.readScene(input.path);
      return {
        sceneId: null,
        workspacePath: loaded.path,
        scene: loaded.scene,
        warnings: loaded.warnings,
        diagnostics: loaded.diagnostics,
      };
    }
    const rec = this.resolveRecord(input.sceneId);
    return {
      sceneId: rec.sceneId,
      workspacePath: rec.workspacePath,
      scene: rec.scene,
      warnings: rec.warnings ?? [],
      diagnostics: {},
    };
  }

  private toolReadPayload(rec: Scene3DRecord) {
    return {
      text: JSON.stringify(
        {
          sceneId: rec.sceneId,
          title: rec.title,
          revision: rec.revision,
          workspacePath: rec.workspacePath,
          warnings: rec.warnings ?? [],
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
        warnings: rec.warnings ?? [],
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
        const preset = typeof input.preset === 'string' && isStarterPresetId(input.preset)
          ? (input.preset as StarterPresetId)
          : 'blank';
        const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined;
        const scene = isBundledPresetId(preset)
          ? await loadBundledPresetScene(preset, title)
          : createStarterScene(preset, title);
        return this.createDraft(scene);
      }

      case 'sync': {
        const rec = this.resolveRecord(input.sceneId);
        const expectedRevision = typeof input.expectedRevision === 'number' ? input.expectedRevision : null;
        if (expectedRevision !== null && expectedRevision !== rec.revision) {
          throw new Scene3DError('场景在同步期间已被更新，请刷新最新状态', 409, 'revision_conflict');
        }
        const norm = normalizeSceneWithDiagnostics(input.scene, { basePath: rec.workspacePath });
        rec.scene = norm.doc;
        rec.title = norm.doc.title;
        rec.warnings = norm.warnings.length > 0 ? norm.warnings : undefined;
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
          rec.scene = normalizeScene(rec.pendingCandidate.proposedScene, { basePath: rec.workspacePath });
          rec.title = rec.scene.title;
          rec.revision += 1;
          rec.updatedAt = nowIso();
        }
        rec.pendingCandidate = null;
        return rec;
      }

      case 'open_file': {
        if (typeof input.path === 'string' && input.path.trim().toLowerCase().endsWith('.glb')) {
          const relPath = assertRelativePath(input.path, new Set(['.glb']));
          const loaded = await this.io.readBinary(relPath);
          const existing = [...this.scenes.values()].find(
            (r) => r.workspacePath === null && r.sourceModelPath === loaded.path,
          );
          if (existing) {
            this.focusedId = existing.sceneId;
            if (existing.fileHash === loaded.hash) {
              return existing;
            }
            existing.fileHash = loaded.hash;
            existing.revision += 1;
            existing.updatedAt = nowIso();
            return existing;
          }
          const previewScene = createGlbPreviewScene(loaded.path);
          return this.createDraft(previewScene, null, loaded.hash, [], loaded.path);
        }
        const loaded = await this.io.readScene(input.path);
        const existing = [...this.scenes.values()].find((r) => r.workspacePath === loaded.path);
        if (existing) {
          this.focusedId = existing.sceneId;
          // Preserve in-session edits when the file on disk has not changed since last open/save.
          if (existing.fileHash === loaded.hash) {
            return existing;
          }
          existing.scene = loaded.scene;
          existing.title = loaded.scene.title;
          existing.fileHash = loaded.hash;
          existing.warnings = loaded.warnings.length > 0 ? loaded.warnings : undefined;
          existing.revision += 1;
          existing.updatedAt = nowIso();
          return existing;
        }
        return this.createDraft(loaded.scene, loaded.path, loaded.hash, loaded.warnings);
      }

      case 'save_file': {
        const rec = this.resolveRecord(input.sceneId);
        const targetPath = typeof input.path === 'string' && input.path.trim()
          ? input.path.trim()
          : rec.workspacePath ?? defaultScenePath(rec.title);
        const expectedHash = targetPath === rec.workspacePath ? rec.fileHash : null;
        const saved = await this.io.saveScene(targetPath, rec.scene, expectedHash, guard);
        rec.workspacePath = saved.path;
        rec.sourceModelPath = null;
        rec.fileHash = saved.hash;
        rec.updatedAt = nowIso();
        return rec;
      }

      case 'read_glb': {
        if (typeof input.path === 'string' && input.path.startsWith('builtin:')) {
          return readBundledGlbAsset(input.path);
        }
        const scenePath =
          typeof input.scenePath === 'string' && input.scenePath.trim()
            ? input.scenePath.trim()
            : this.focusedId
              ? this.scenes.get(this.focusedId)?.workspacePath ?? null
              : null;
        const loaded = await this.io.readBinary(input.path, scenePath);
        return loaded;
      }

      case 'read_asset': {
        const scenePath =
          typeof input.scenePath === 'string' && input.scenePath.trim()
            ? input.scenePath.trim()
            : this.focusedId
              ? this.scenes.get(this.focusedId)?.workspacePath ?? null
              : null;
        const loaded = await this.io.readAsset(input.path, scenePath);
        return loaded;
      }

      case 'list_assets': {
        const listed = await this.io.listAssets();
        const grouped: Record<WorkspaceAssetCategory, WorkspaceAssetEntry[]> = {
          scenes: [],
          characters: [],
          environments: [],
          props: [],
          materials: [],
          motions: [],
          expressions: [],
          cameras: [],
          audio: [],
          other: [],
        };
        for (const entry of listed.entries) {
          grouped[entry.category].push(entry);
        }
        return {
          supported: listed.supported,
          entries: listed.entries,
          grouped,
        };
      }

      case 'export_bundle': {
        const res = await this.runBundle('export', input, guard);
        return res.details;
      }

      case 'import_bundle': {
        const res = await this.runBundle('import', input, guard);
        const rec = this.resolveRecord((res.details as { sceneId?: string }).sceneId);
        return {
          record: rec,
          ...(res.details as Record<string, unknown>),
        };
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
        rec.scene = normalizeScene(
          {
            ...rec.scene,
            objects: [...rec.scene.objects, addedObject],
          },
          { basePath: rec.workspacePath },
        );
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

      case 'render_status': {
        return this.detectBackendsPayload();
      }

      case 'render_frame': {
        const rec = this.resolveRecord(input.sceneId);
        const backendId = this.parseBackendId(input.backend) ?? this.pickOfflineBackend();
        const backend = this.backends.get(backendId);
        if (!backend.startFrameJob) {
          throw new Scene3DError(`Backend "${backendId}" does not run host offline jobs`, 400, 'unsupported_backend');
        }
        const status = await backend.detect();
        if (!status.available) {
          throw new Scene3DError(status.reason ?? `Backend ${backendId} unavailable`, 412, 'backend_unavailable');
        }
        const width = typeof input.width === 'number' && Number.isFinite(input.width) ? Math.max(160, Math.min(3840, Math.round(input.width))) : 1280;
        const height = typeof input.height === 'number' && Number.isFinite(input.height) ? Math.max(120, Math.min(2160, Math.round(input.height))) : 720;
        const time = typeof input.time === 'number' && Number.isFinite(input.time) ? Math.max(0, input.time) : 0;
        const outputPath = typeof input.outputPath === 'string' && input.outputPath.trim()
          ? input.outputPath.trim()
          : defaultExportPath(rec.title, 'png');
        const job = await backend.startFrameJob({
          scene: rec.scene,
          times: [time],
          width,
          height,
          samples: typeof input.samples === 'number' ? input.samples : rec.scene.render?.samples,
          denoise: typeof input.denoise === 'boolean' ? input.denoise : rec.scene.render?.denoise,
          device: this.parseDevicePreference(input.device) ?? rec.scene.render?.device,
          outputPath,
          workspacePath: rec.workspacePath,
          waitMs: 500,
        });
        this.recordOfflineExportIfDone(rec.sceneId, job, width, height);
        return { job, record: rec };
      }

      case 'render_sequence': {
        const rec = this.resolveRecord(input.sceneId);
        const backendId = this.parseBackendId(input.backend) ?? this.pickOfflineBackend();
        const backend = this.backends.get(backendId);
        if (!backend.startSequenceJob) {
          throw new Scene3DError(`Backend "${backendId}" does not run host offline sequence jobs`, 400, 'unsupported_backend');
        }
        const status = await backend.detect();
        if (!status.available) {
          throw new Scene3DError(status.reason ?? `Backend ${backendId} unavailable`, 412, 'backend_unavailable');
        }
        const width = typeof input.width === 'number' && Number.isFinite(input.width) ? Math.max(160, Math.min(3840, Math.round(input.width))) : 1920;
        const height = typeof input.height === 'number' && Number.isFinite(input.height) ? Math.max(120, Math.min(2160, Math.round(input.height))) : 1080;
        const fps = typeof input.fps === 'number' && Number.isFinite(input.fps) ? Math.max(1, Math.min(120, Math.round(input.fps))) : rec.scene.timeline.fps || 24;
        const startTime = typeof input.startTime === 'number' && Number.isFinite(input.startTime) ? Math.max(0, input.startTime) : 0;
        const endTime = typeof input.endTime === 'number' && Number.isFinite(input.endTime) ? Math.max(startTime, input.endTime) : Math.max(startTime, rec.scene.timeline.duration || 4);
        const slug = rec.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'stage-3d';
        const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
        const outputDir = typeof input.outputDir === 'string' && input.outputDir.trim() ? input.outputDir.trim() : `scenes/renders/${slug}-${stamp}`;
        const mp4Output = typeof input.mp4Output === 'string' && input.mp4Output.trim() ? input.mp4Output.trim() : defaultExportPath(rec.title, 'mp4');
        const job = await backend.startSequenceJob({
          scene: rec.scene,
          width,
          height,
          fps,
          startTime,
          endTime,
          outputDir,
          mp4Output,
          samples: typeof input.samples === 'number' ? input.samples : rec.scene.render?.samples,
          denoise: typeof input.denoise === 'boolean' ? input.denoise : rec.scene.render?.denoise,
          device: this.parseDevicePreference(input.device) ?? rec.scene.render?.device,
          resume: input.resume === true,
          transparent: typeof input.transparent === 'boolean' ? input.transparent : undefined,
          workspacePath: rec.workspacePath,
          waitMs: 500,
        });
        this.recordOfflineExportIfDone(rec.sceneId, job, width, height, fps, endTime - startTime);
        return { job, record: rec };
      }

      case 'render_export_blend': {
        const rec = this.resolveRecord(input.sceneId);
        const backendId = this.parseBackendId(input.backend) ?? this.pickOfflineBackend();
        const candidate = this.backends.get(backendId);
        const backend = candidate.startExportBlendJob ? candidate : this.backends.get('blender-cycles');
        if (!backend.startExportBlendJob) {
          throw new Scene3DError(`Backend "${backend.id}" does not support .blend export`, 400, 'unsupported_backend');
        }
        const status = await backend.detect();
        if (!status.available) {
          throw new Scene3DError(status.reason ?? `Backend ${backend.id} unavailable`, 412, 'backend_unavailable');
        }
        const time = typeof input.time === 'number' && Number.isFinite(input.time) ? Math.max(0, input.time) : 0;
        const rawOut = typeof input.outputPath === 'string' && input.outputPath.trim()
          ? input.outputPath.trim()
          : defaultExportPath(rec.title, 'blend');
        const outputPath = rawOut.toLowerCase().endsWith('.blend') ? rawOut : `${rawOut}.blend`;
        const packResources = input.packResources !== false;
        const job = await backend.startExportBlendJob({
          scene: rec.scene,
          time,
          outputPath,
          packResources,
          workspacePath: rec.workspacePath,
          waitMs: 15_000,
        });
        this.recordOfflineExportIfDone(rec.sceneId, job, 1920, 1080);
        return { job, record: rec };
      }

      case 'render_job_status': {
        const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : '';
        if (!jobId) throw new Scene3DError('缺少 jobId', 400, 'invalid_input');
        const backendId = this.parseBackendId(input.backend) ?? 'blender-cycles';
        const backend = this.backends.get(backendId);
        if (!backend.getJobStatus) throw new Scene3DError('该后端不支持任务轮询', 400, 'unsupported_backend');
        const job = await backend.getJobStatus(jobId, 0);
        const rec = this.focusedId ? this.scenes.get(this.focusedId) : null;
        if (rec && job.state === 'done') {
          this.recordOfflineExportIfDone(rec.sceneId, job, 1920, 1080);
        }
        return { job, ...(rec ? { record: rec } : {}) };
      }

      case 'render_cancel': {
        const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : '';
        if (!jobId) throw new Scene3DError('缺少 jobId', 400, 'invalid_input');
        const backendId = this.parseBackendId(input.backend) ?? 'blender-cycles';
        const backend = this.backends.get(backendId);
        if (!backend.cancelJob) throw new Scene3DError('该后端不支持取消任务', 400, 'unsupported_backend');
        const job = await backend.cancelJob(jobId);
        return { job };
      }

      default:
        throw new Scene3DError(`未知的 UI 动作：${action}`, 400, 'unknown_action');
    }
  }

  private async runBundle(
    mode: 'inspect' | 'export' | 'import',
    input: Record<string, unknown>,
    guard: () => void,
  ): Promise<{ text: string; details: Record<string, unknown> }> {
    const provenance = isRecord(input.provenance)
      ? {
          ...(typeof input.provenance.license === 'string' ? { license: input.provenance.license.trim().slice(0, 120) } : {}),
          ...(typeof input.provenance.author === 'string' ? { author: input.provenance.author.trim().slice(0, 120) } : {}),
          ...(typeof input.provenance.source === 'string' ? { source: input.provenance.source.trim().slice(0, 240) } : {}),
          ...(typeof input.provenance.notes === 'string' ? { notes: input.provenance.notes.trim().slice(0, 400) } : {}),
        }
      : undefined;

    if (mode === 'import') {
      const rawPath = typeof input.path === 'string' ? input.path.trim() : '';
      if (!rawPath) {
        throw new Scene3DError('import 模式需要指定 bundle 目录或 bundle-manifest.json 路径', 400, 'invalid_input');
      }
      const manifestPath = rawPath.toLowerCase().endsWith('.json')
        ? rawPath
        : `${rawPath.replace(/\/+$/, '')}/bundle-manifest.json`;
      const manifestLoaded = await this.io.readJson(manifestPath);
      const manifest = manifestLoaded.data;
      if (!isRecord(manifest) || manifest.schema !== 'pi3d-bundle/v1' || typeof manifest.sceneFile !== 'string') {
        throw new Scene3DError(`无效的便携场景包清单：${manifestPath}`, 400, 'invalid_bundle');
      }
      const sourceDir = dirnamePosix(manifestLoaded.path);
      const sourceScenePath = resolveRelativeInsideWorkspace(manifest.sceneFile, sourceDir);
      if (!sourceScenePath || !sourceScenePath.toLowerCase().endsWith('.pi3d')) {
        throw new Scene3DError('bundle-manifest.json 中的 sceneFile 路径非法', 400, 'invalid_bundle');
      }
      const loadedScene = await this.io.readScene(sourceScenePath);

      const rawAssets = Array.isArray(manifest.assets) ? manifest.assets : [];
      const verifiedAssets: Array<{
        bundlePath: string;
        resolvedPath: string;
        sha256: string;
        bytes: number;
        kind: string;
        base64: string;
      }> = [];
      for (const item of rawAssets) {
        if (!isRecord(item) || typeof item.bundlePath !== 'string' || typeof item.sha256 !== 'string') continue;
        const assetData = await this.io.readAsset(item.bundlePath, sourceScenePath);
        const actualHash = createHash('sha256').update(Buffer.from(assetData.base64, 'base64')).digest('hex');
        if (actualHash !== item.sha256) {
          throw new Scene3DError(
            `资产 SHA-256 校验失败：${item.bundlePath} (expected ${item.sha256.slice(0, 12)}, got ${actualHash.slice(0, 12)})`,
            400,
            'checksum_mismatch',
          );
        }
        verifiedAssets.push({
          bundlePath: item.bundlePath,
          resolvedPath: assetData.path,
          sha256: actualHash,
          bytes: assetData.bytes,
          kind: typeof item.kind === 'string' ? item.kind : 'other',
          base64: assetData.base64,
        });
      }

      const targetDir = typeof input.targetDir === 'string' && input.targetDir.trim()
        ? sanitizeWorkspaceDir(input.targetDir)
        : null;
      if (typeof input.targetDir === 'string' && input.targetDir.trim() && !targetDir) {
        throw new Scene3DError('targetDir 包含非法字符或越界路径', 400, 'invalid_path');
      }

      const effectiveDir = targetDir ?? sourceDir;
      let effectiveScenePath = sourceScenePath;
      let effectiveHash = loadedScene.hash;

      if (targetDir && targetDir !== sourceDir) {
        for (const asset of verifiedAssets) {
          const destAssetPath = resolveRelativeInsideWorkspace(asset.bundlePath, targetDir);
          if (!destAssetPath) {
            throw new Scene3DError(`目标资产路径非法：${asset.bundlePath}`, 400, 'invalid_path');
          }
          const existingBin = await this.io.readBinaryIfExists(destAssetPath);
          await this.io.saveBinary(destAssetPath, asset.base64, existingBin?.hash ?? null, guard);
        }
        const destScenePath = `${targetDir}/scene.pi3d`;
        const existingScene = await this.io.readSceneIfExists(destScenePath);
        const savedScene = await this.io.saveScene(destScenePath, loadedScene.scene, existingScene?.hash ?? null, guard);
        effectiveScenePath = savedScene.path;
        effectiveHash = savedScene.hash;

        const destManifestPath = `${targetDir}/bundle-manifest.json`;
        const existingManifest = await this.io.readJsonIfExists(destManifestPath);
        await this.io.saveJson(destManifestPath, manifest, existingManifest?.hash ?? null, guard);

        const srcAssetsManifestPath = sourceDir ? `${sourceDir}/assets/manifest.json` : 'assets/manifest.json';
        const srcAssetsManifest = await this.io.readJsonIfExists(srcAssetsManifestPath);
        if (srcAssetsManifest?.data) {
          const destAssetsManifestPath = `${targetDir}/assets/manifest.json`;
          const existingAm = await this.io.readJsonIfExists(destAssetsManifestPath);
          await this.io.saveJson(destAssetsManifestPath, srcAssetsManifest.data, existingAm?.hash ?? null, guard);
        }
      }

      const existingRec = [...this.scenes.values()].find((r) => r.workspacePath === effectiveScenePath);
      const rec = existingRec
        ? Object.assign(existingRec, {
            scene: loadedScene.scene,
            title: loadedScene.scene.title,
            fileHash: effectiveHash,
            revision: existingRec.revision + 1,
            updatedAt: nowIso(),
          })
        : this.createDraft(loadedScene.scene, effectiveScenePath, effectiveHash, loadedScene.warnings);
      this.focusedId = rec.sceneId;

      const summaryAssets = verifiedAssets.map(({ base64: _b, ...rest }) => rest);
      return {
        text: [
          `Imported portable 3D bundle "${rec.title}" -> ${effectiveScenePath} (sceneId: ${rec.sceneId}).`,
          `Verified ${summaryAssets.length} bundled asset(s) with matching SHA-256 checksums.`,
        ].join('\n'),
        details: {
          mode: 'import',
          sceneId: rec.sceneId,
          workspacePath: effectiveScenePath,
          bundleDir: effectiveDir,
          verifiedAssets: summaryAssets,
          provenance: manifest.provenance ?? provenance ?? null,
        },
      };
    }

    // `inspect` and `export` modes
    const resolved = await this.resolveSceneForInspection(input);
    const referenced = collectReferencedWorkspaceAssets(resolved.scene);

    const uniqueRefs = new Map<
      string,
      {
        originalPath: string;
        kind: ReferencedWorkspaceAsset['kind'];
        usedBy: string[];
      }
    >();
    for (const ref of referenced) {
      const existing = uniqueRefs.get(ref.path);
      if (existing) {
        if (!existing.usedBy.includes(ref.usedBy)) existing.usedBy.push(ref.usedBy);
      } else {
        uniqueRefs.set(ref.path, { originalPath: ref.path, kind: ref.kind, usedBy: [ref.usedBy] });
      }
    }

    const usedFileNames = new Set<string>();
    const allocateBundleFileName = (rawRef: string): string => {
      const base = (rawRef.split('/').pop() || 'asset.bin').replace(/[^A-Za-z0-9._-]+/g, '_');
      if (!usedFileNames.has(base)) {
        usedFileNames.add(base);
        return base;
      }
      const dot = base.lastIndexOf('.');
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : '';
      let n = 2;
      while (usedFileNames.has(`${stem}-${n}${ext}`)) n += 1;
      const candidate = `${stem}-${n}${ext}`;
      usedFileNames.add(candidate);
      return candidate;
    };

    const collectedAssets: Array<{
      originalPath: string;
      resolvedWorkspacePath: string;
      bundlePath: string;
      kind: ReferencedWorkspaceAsset['kind'];
      usedBy: string[];
      sha256: string;
      bytes: number;
      mime: string;
      base64: string;
    }> = [];
    const missingAssets: Array<{ path: string; kind: ReferencedWorkspaceAsset['kind']; usedBy: string[] }> = [];
    const rewriteMap = new Map<string, string>();

    for (const entry of uniqueRefs.values()) {
      try {
        const loaded = await this.io.readAsset(entry.originalPath, resolved.workspacePath);
        const sha256 = createHash('sha256').update(Buffer.from(loaded.base64, 'base64')).digest('hex');
        const fileName = allocateBundleFileName(loaded.path);
        const bundlePath = `./assets/${fileName}`;
        rewriteMap.set(entry.originalPath, bundlePath);
        collectedAssets.push({
          originalPath: entry.originalPath,
          resolvedWorkspacePath: loaded.path,
          bundlePath,
          kind: entry.kind,
          usedBy: entry.usedBy,
          sha256,
          bytes: loaded.bytes,
          mime: loaded.mime,
          base64: loaded.base64,
        });
      } catch {
        missingAssets.push({ path: entry.originalPath, kind: entry.kind, usedBy: entry.usedBy });
      }
    }

    const totalBytes = collectedAssets.reduce((sum, a) => sum + a.bytes, 0);
    const assetSummaries = collectedAssets.map(({ base64: _b, ...rest }) => rest);

    if (mode === 'inspect') {
      return {
        text: [
          `Bundle inspect for "${resolved.scene.title}": ${assetSummaries.length} resolved asset(s) (${(totalBytes / 1024).toFixed(1)} KiB), ${missingAssets.length} missing.`,
          ...(missingAssets.length > 0 ? [`Missing: ${missingAssets.map((m) => m.path).join(', ')}`] : []),
        ].join('\n'),
        details: {
          mode: 'inspect',
          sceneId: resolved.sceneId,
          sourcePath: resolved.workspacePath,
          totalAssets: assetSummaries.length,
          totalBytes,
          assets: assetSummaries,
          missingAssets,
        },
      };
    }

    // Export mode
    const slug =
      resolved.scene.title
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 36) || 'stage-3d';
    const rawTargetDir = typeof input.targetDir === 'string' && input.targetDir.trim()
      ? input.targetDir.trim()
      : `scenes/bundles/${slug}`;
    const targetDir = sanitizeWorkspaceDir(rawTargetDir);
    if (!targetDir) {
      throw new Scene3DError('targetDir 包含非法字符或越界路径', 400, 'invalid_path');
    }

    // Rewrite all referenced asset paths in a cloned scene to portable `./assets/<file>`
    const bundledScene = JSON.parse(JSON.stringify(resolved.scene)) as Scene3DDocument;
    if (bundledScene.environment.hdrPath && rewriteMap.has(bundledScene.environment.hdrPath)) {
      bundledScene.environment.hdrPath = rewriteMap.get(bundledScene.environment.hdrPath)!;
    }
    if (bundledScene.timeline.audioRef?.path && rewriteMap.has(bundledScene.timeline.audioRef.path)) {
      bundledScene.timeline.audioRef = {
        ...bundledScene.timeline.audioRef,
        path: rewriteMap.get(bundledScene.timeline.audioRef.path)!,
      };
    }
    for (const obj of bundledScene.objects) {
      if (obj.type === 'glb' && obj.geometry?.assetPath && rewriteMap.has(obj.geometry.assetPath)) {
        obj.geometry.assetPath = rewriteMap.get(obj.geometry.assetPath)!;
      }
      if (obj.type === 'photoPlate' && obj.geometry?.imageSrc && rewriteMap.has(obj.geometry.imageSrc)) {
        obj.geometry.imageSrc = rewriteMap.get(obj.geometry.imageSrc)!;
      }
      if (obj.material) {
        for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'displacementMap'] as const) {
          const val = obj.material[slot];
          if (val && rewriteMap.has(val)) {
            obj.material[slot] = rewriteMap.get(val)!;
          }
        }
      }
      if (obj.hairGroom?.groomPath && rewriteMap.has(obj.hairGroom.groomPath)) {
        obj.hairGroom.groomPath = rewriteMap.get(obj.hairGroom.groomPath)!;
      }
    }

    for (const asset of collectedAssets) {
      const destPath = `${targetDir}/${asset.bundlePath.slice(2)}`;
      const existing = await this.io.readBinaryIfExists(destPath);
      await this.io.saveBinary(destPath, asset.base64, existing?.hash ?? null, guard);
    }

    const scenePath = `${targetDir}/scene.pi3d`;
    const existingScene = await this.io.readSceneIfExists(scenePath);
    const savedScene = await this.io.saveScene(scenePath, bundledScene, existingScene?.hash ?? null, guard);

    const exportedAt = nowIso();
    const bundleManifest = {
      schema: 'pi3d-bundle/v1',
      exportedAt,
      title: bundledScene.title,
      sourcePath: resolved.workspacePath,
      sceneFile: './scene.pi3d',
      sceneSha256: savedScene.hash,
      totalBytes,
      assets: assetSummaries,
      missingAssets,
      ...(provenance ? { provenance } : {}),
    };
    const manifestPath = `${targetDir}/bundle-manifest.json`;
    const existingManifest = await this.io.readJsonIfExists(manifestPath);
    await this.io.saveJson(manifestPath, bundleManifest, existingManifest?.hash ?? null, guard);

    const assetsManifest = {
      schema: 'pi3d-assets-manifest/v1',
      updatedAt: exportedAt,
      ...(provenance ? { provenance } : {}),
      entries: assetSummaries.map((a) => ({
        file: a.bundlePath.replace(/^\.\/assets\//, ''),
        kind: a.kind,
        sha256: a.sha256,
        bytes: a.bytes,
        mime: a.mime,
        originalPath: a.originalPath,
        ...(provenance ? { provenance } : {}),
      })),
    };
    const assetsManifestPath = `${targetDir}/assets/manifest.json`;
    const existingAm = await this.io.readJsonIfExists(assetsManifestPath);
    await this.io.saveJson(assetsManifestPath, assetsManifest, existingAm?.hash ?? null, guard);

    return {
      text: [
        `Exported portable 3D bundle "${bundledScene.title}" to ${targetDir}/`,
        `- Scene: ${scenePath} (all referenced paths rewritten to \`./assets/\`)`,
        `- Manifest: ${manifestPath} (${assetSummaries.length} asset(s), ${(totalBytes / 1024).toFixed(1)} KiB, SHA-256 recorded)`,
        `- Assets provenance: ${assetsManifestPath}`,
        ...(missingAssets.length > 0 ? [`- Warning: ${missingAssets.length} missing asset(s) skipped: ${missingAssets.map((m) => m.path).join(', ')}`] : []),
      ].join('\n'),
      details: {
        mode: 'export',
        bundleDir: targetDir,
        scenePath,
        manifestPath,
        assetsManifestPath,
        totalBytes,
        assets: assetSummaries,
        missingAssets,
        provenance: provenance ?? null,
      },
    };
  }
}
