/**
 * Stateful 3D stage store for `@chengzhiyi/pi-3d`.
 * Manages drafts, revision CAS, human-lock protection, candidate resolution, and `pi-video` handoff metadata.
 */
import { randomUUID } from 'node:crypto';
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
import { SCENE3D_GUIDE_TEXT } from '../contract/tools.ts';
import {
  createStarterScene,
  isRecord,
  normalizeGlbMeta,
  normalizeScene,
  normalizeSceneWithDiagnostics,
  normalizeVec3,
  Scene3DError,
  type NormalizeSceneDiagnostics,
  type RenderQualityPreset,
  type Scene3DDocument,
  type Scene3DExportRecord,
  type Scene3DObject,
  type Scene3DPatchInput,
  type Scene3DRecord,
  type Scene3DSummary,
  type StarterPresetId,
} from '../contract/types.ts';
import { defaultExportPath, defaultImportedModelPath, defaultScenePath, type SceneWorkspaceIO } from './files.ts';

export interface Scene3DLookRenderRequest {
  scene: Scene3DDocument;
  times: number[];
  width: number;
  height: number;
  qualityPreset?: RenderQualityPreset;
  showSafeZone?: boolean;
}

export interface Scene3DLookRenderedFrame {
  time: number;
  data: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  width: number;
  height: number;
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
  options: { width?: number; height?: number; fps?: number; engineSrc?: string; qualityPreset?: RenderQualityPreset } = {},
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
    '    const doc = normalizeScene(raw);',
    '    async function loadAsset(assetPath) {',
    '      const normalized = String(assetPath || "").replace(/^\\/+/, "");',
    '      const candidates = ["./assets/" + normalized.split("/").pop(), "./" + normalized];',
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
      const warnings = Array.isArray(item.warnings)
        ? item.warnings.filter((w): w is string => typeof w === 'string').slice(0, 32)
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

  constructor(io: SceneWorkspaceIO, renderBridge?: Scene3DRenderBridge) {
    this.io = io;
    this.renderBridge = renderBridge;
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
  ): Scene3DRecord {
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
      ...(warnings.length > 0 ? { warnings } : {}),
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
        const preset = typeof input.preset === 'string' && ['blank', 'hero-stage', 'arch-layers', 'kinetic-showcase'].includes(input.preset)
          ? (input.preset as StarterPresetId)
          : 'blank';
        const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : undefined;
        let scene: Scene3DDocument;
        let warnings: string[] = [];
        if (isRecord(input.scene)) {
          const norm = normalizeSceneWithDiagnostics({ ...input.scene, ...(title ? { title } : {}) });
          scene = norm.doc;
          warnings = norm.warnings;
        } else {
          scene = createStarterScene(preset, title);
        }
        const rec = this.createDraft(scene, null, null, warnings);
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
        const outcome = applyScenePatch(rec.scene, patchInput);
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

        const referenced = collectReferencedWorkspaceAssets(resolved.scene);
        const missingAssets: ReferencedWorkspaceAsset[] = [];
        const existsCache = new Map<string, boolean>();
        for (const asset of referenced) {
          let exists = existsCache.get(asset.path);
          if (exists === undefined) {
            exists = await this.io.assetExists(asset.path);
            existsCache.set(asset.path, exists);
          }
          if (!exists) missingAssets.push(asset);
        }

        const report = buildWorldInspectionReport(resolved.scene, {
          times,
          contactPairs,
          safeZoneNodes,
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

        const inspection = buildWorldInspectionReport(resolved.scene, {
          times,
          diagnostics: resolved.diagnostics,
          warnings: resolved.warnings,
        });

        const content: HostedToolResult['content'] = [];
        let sceneDiff: SceneDiffSummary | null = null;
        let compareImagePath: string | null = null;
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
              compareBlocks.push({ type: 'image', data: img.base64, mimeType: img.mime });
            }
          }
        }

        const renderedFrames = this.renderBridge
          ? await this.renderBridge.renderFrames({
              scene: resolved.scene,
              times,
              width,
              height,
              qualityPreset,
              showSafeZone,
            })
          : [];

        const filmSceneHtml = buildOpenFilmSceneHtml(resolved.scene, {
          width,
          height,
          fps: resolved.scene.timeline.fps,
          qualityPreset,
          engineSrc: './assets/stage-engine.js',
        });

        const lines: string[] = [
          `3D Look "${resolved.scene.title}" (${width}x${height}, quality=${qualityPreset}, toneMapping=${resolved.scene.environment.toneMapping ?? 'aces'}, preset=${resolved.scene.environment.preset}):`,
          `- Objects: ${resolved.scene.objects.length} · Lights: ${resolved.scene.lights.length} · Times: [${times.join(', ')}]s`,
        ];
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

      default:
        throw new Scene3DError(`未知的工具动作：${action}`, 400, 'unknown_action');
    }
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
        const norm = normalizeSceneWithDiagnostics(input.scene);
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
          existing.warnings = loaded.warnings.length > 0 ? loaded.warnings : undefined;
          existing.revision += 1;
          existing.updatedAt = nowIso();
          this.focusedId = existing.sceneId;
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
        rec.fileHash = saved.hash;
        rec.updatedAt = nowIso();
        return rec;
      }

      case 'read_glb': {
        const loaded = await this.io.readBinary(input.path);
        return loaded;
      }

      case 'read_asset': {
        const loaded = await this.io.readAsset(input.path);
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
