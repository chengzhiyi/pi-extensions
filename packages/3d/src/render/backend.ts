/**
 * Pluggable 3D rendering backend abstraction (`RenderBackend`) for `@chengzhiyi/pi-3d`.
 *
 * - Default backend: `three-webgl2` (instant interactive viewport + headless Chromium/Three.js bridge).
 * - Optional offline backends: `blender-cycles` and `blender-eevee`, delegated strictly through
 *   the host's reviewed `jobs` broker (`toolchain.status` / `jobs.start` / `jobs.status` / `jobs.cancel`)
 *   so the plugin never spawns binaries directly or passes arbitrary script expressions.
 */
import { randomUUID } from 'node:crypto';
import type { FrameRange, HostedBroker } from '@chengzhiyi/pi-web-protocol';
import {
  evaluateClipTracksAt,
  evaluateGlbClipTime,
  evaluateSceneAt,
  type EvaluatedClipWeight,
  type EvaluatedSceneFrame,
} from '../contract/timeline.ts';
import {
  isRecord,
  Scene3DError,
  type BlenderDevicePreference,
  type RenderBackendId,
  type RenderQualityPreset,
  type Scene3DDocument,
} from '../contract/types.ts';
import { dirnamePosix } from '../contract/paths.ts';
import type { SceneWorkspaceIO } from '../runtime/files.ts';
import type { Scene3DLookRenderedFrame, Scene3DLookRenderRequest, Scene3DRenderBridge } from '../runtime/store.ts';
import {
  isParentSequenceJobId,
  SequenceJobOrchestrator,
  type ChunkRunStats,
  type ParentSequenceState,
  type SequenceBudgetPolicy,
} from './sequence-orchestrator.ts';
import {
  analyzeBlendExportCompatibility,
  type BlendExportCompatibilityReport,
} from './export-blend-report.ts';
import {
  buildStaticScenePayload,
  computeSequenceRenderKey,
  iterateSequenceChunks,
  MAX_CHUNK_JSON_BYTES,
} from './sequence-chunker.ts';
import { resolveSceneSimulations } from '../contract/simulation.ts';

export interface RenderBackendStatus {
  id: RenderBackendId;
  label: string;
  available: boolean;
  default?: boolean;
  version?: string | null;
  reason?: string | null;
  help?: string | null;
}

export interface RenderFrameRequest extends Scene3DLookRenderRequest {
  backend?: RenderBackendId;
  samples?: number;
  denoise?: boolean;
  device?: BlenderDevicePreference;
  outputPath?: string;
  waitMs?: number;
}

export interface RenderSequenceRequest {
  scene: Scene3DDocument;
  width: number;
  height: number;
  fps: number;
  startTime?: number;
  endTime?: number;
  /** Zero-based half-open frame range `[firstFrame, endExclusive)`; mutually exclusive with `startTime`/`endTime`. */
  frameRange?: FrameRange;
  /** `"frames"` skips intermediate MP4 muxing and emits a verified `pi-frame-sequence/v1` manifest. */
  outputMode?: 'mp4' | 'frames';
  shotId?: string;
  sourceStartSec?: number;
  manifestPath?: string;
  outputDir: string;
  mp4Output?: string;
  samples?: number;
  denoise?: boolean;
  device?: BlenderDevicePreference;
  resume?: boolean;
  transparent?: boolean;
  workspacePath?: string | null;
  assetDigests?: Record<string, string>;
  maxChunkBytes?: number;
  maxFramesPerChunk?: number;
  budget?: SequenceBudgetPolicy;
  waitMs?: number;
}

export interface ExportBlendRequest {
  scene: Scene3DDocument;
  time: number;
  outputPath: string;
  packResources?: boolean;
  bakeAnimation?: boolean;
  fps?: number;
  frameRange?: FrameRange;
  sourceStartSec?: number;
  width?: number;
  height?: number;
  overwrite?: boolean;
  reportOutput?: string;
  maxChunkBytes?: number;
  workspacePath?: string | null;
  waitMs?: number;
}

export interface ForgeCharacterRequest {
  spec: Record<string, unknown>;
  outputPath: string;
  groomOutputPath?: string;
  previewOutputPath?: string;
  waitMs?: number;
}

export type OfflineJobState = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'timed_out';

export interface OfflineRenderJobView {
  jobId: string;
  backend: RenderBackendId;
  command: string;
  state: OfflineJobState;
  exitCode: number | null;
  progress: string | null;
  elapsedMs: number;
  heartbeatAt?: number;
  output: string;
  images?: Array<{ path: string; mimeType: string; data: string }>;
  files?: string[];
  parentState?: ParentSequenceState;
  renderKey?: string;
  framesManifestPath?: string;
  manifestSha256?: string;
  exportReport?: BlendExportCompatibilityReport;
  chunks?: Array<{
    chunkIndex: number;
    firstFrame: number;
    endExclusive: number;
    state: string;
    estimatedBytes: number;
    stats?: ChunkRunStats;
  }>;
}

export interface RenderBackend {
  readonly id: RenderBackendId;
  readonly label: string;
  detect(): Promise<RenderBackendStatus>;
  renderFrame(req: RenderFrameRequest): Promise<Scene3DLookRenderedFrame[]>;
  startFrameJob?(req: RenderFrameRequest): Promise<OfflineRenderJobView>;
  startSequenceJob?(req: RenderSequenceRequest): Promise<OfflineRenderJobView>;
  startExportBlendJob?(req: ExportBlendRequest): Promise<OfflineRenderJobView>;
  startForgeCharacterJob?(req: ForgeCharacterRequest): Promise<OfflineRenderJobView>;
  getJobStatus?(jobId: string, waitMs?: number): Promise<OfflineRenderJobView>;
  cancelJob?(jobId: string): Promise<OfflineRenderJobView>;
}

export interface HostToolchainStatusResponse {
  toolchain: string;
  state: 'missing' | 'installing' | 'ready' | 'error';
  missing?: string[];
  version?: string | null;
  help?: string;
  error?: { code?: string; message?: string } | null;
}

export interface HostJobViewResponse {
  jobId: string;
  command: string;
  state: OfflineJobState;
  exitCode: number | null;
  output: string;
  progress: string | null;
  elapsedMs: number;
  heartbeatAt?: number;
  folder?: string;
  images?: Array<{ path: string; mimeType: string; data: string }>;
  files?: string[];
}

export interface BlenderEvaluatedClipState {
  objectId: string;
  clip: string;
  clipTime: number;
  weight: number;
  loop: boolean;
}

export interface BlenderEvaluatedFramePayload {
  time: number;
  frame: EvaluatedSceneFrame;
  glbClips: BlenderEvaluatedClipState[];
}

export interface BlenderRenderPayload {
  schema: 'pi3d-blender-render/v1';
  workspacePath: string | null;
  scene: Scene3DDocument;
  evaluatedFrames: BlenderEvaluatedFramePayload[];
}

const DEFAULT_BLENDER_HELP =
  'macOS: brew install --cask blender · Linux: install Blender 4.2+ via package manager or blender.org · Windows: winget install BlenderFoundation.Blender';

/**
 * Parses the latest `PI3D_EXPORT_REPORT <json>` marker emitted by `blender-bridge.py` so callers
 * always see runtime missing-asset audits and packed-image counts rather than stale pre-flight estimates.
 */
export function parseBridgeExportReport(output: string): BlendExportCompatibilityReport | undefined {
  const lines = String(output || '').split(/\r?\n/);
  let latest: BlendExportCompatibilityReport | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('PI3D_EXPORT_REPORT ')) continue;
    try {
      const parsed = JSON.parse(trimmed.slice('PI3D_EXPORT_REPORT '.length)) as BlendExportCompatibilityReport;
      if (parsed && parsed.schema === 'pi3d-blend-export-report/v1') {
        latest = parsed;
      }
    } catch {
      // ignore malformed report line
    }
  }
  return latest;
}

/**
 * Evaluate exact deterministic `.pi3d` timeline/constraint/acting/clip states for each requested
 * timestamp so Blender renders match the Three.js stage evaluator 1:1.
 */
export function buildBlenderRenderPayload(
  scene: Scene3DDocument,
  times: readonly number[],
  workspacePath: string | null = null,
): BlenderRenderPayload {
  const uniqueTimes = times.length > 0 ? [...times] : [0];
  const evaluatedFrames: BlenderEvaluatedFramePayload[] = uniqueTimes.map((time) => {
    const frame = evaluateSceneAt(scene, time);
    const glbClips: BlenderEvaluatedClipState[] = [];
    for (const obj of scene.objects) {
      if (obj.type !== 'glb') continue;
      const clipDurations: Record<string, number> = {};
      for (const a of obj.glbMeta?.animations ?? []) {
        clipDurations[a.name] = a.duration;
      }
      const trackWeights: EvaluatedClipWeight[] = evaluateClipTracksAt(
        scene.timeline.clipTracks,
        obj.id,
        time,
        clipDurations,
      );
      if (trackWeights.length > 0) {
        for (const tw of trackWeights) {
          glbClips.push({
            objectId: obj.id,
            clip: tw.clip,
            clipTime: tw.clipTime,
            weight: tw.weight,
            loop: tw.loop,
          });
        }
      } else if (obj.glbAnimation?.clip && obj.glbAnimation.enabled !== false) {
        const metaClip =
          obj.glbAnimation.clip === '*'
            ? obj.glbMeta?.animations?.[0]
            : obj.glbMeta?.animations?.find((a) => a.name === obj.glbAnimation?.clip);
        const clipTime = evaluateGlbClipTime(
          time,
          metaClip?.duration ?? 0,
          obj.glbAnimation.speed ?? 1,
          obj.glbAnimation.startOffset ?? 0,
          obj.glbAnimation.loop !== false,
        );
        glbClips.push({
          objectId: obj.id,
          clip: metaClip?.name ?? obj.glbAnimation.clip,
          clipTime,
          weight: 1,
          loop: obj.glbAnimation.loop !== false,
        });
      }
    }
    return { time, frame, glbClips };
  });

  return {
    schema: 'pi3d-blender-render/v1',
    workspacePath,
    scene,
    evaluatedFrames,
  };
}

export function buildSequenceSampleTimes(startTime: number, endTime: number, fps: number): number[] {
  const safeFps = Math.max(1, Math.min(120, Math.round(fps)));
  const start = Math.max(0, startTime);
  const end = Math.max(start, endTime);
  const totalFrames = Math.max(1, Math.floor((end - start) * safeFps + 1e-6) + 1);
  const capped = Math.min(totalFrames, 7200);
  const times: number[] = [];
  for (let i = 0; i < capped; i++) {
    times.push(Number((start + i / safeFps).toFixed(6)));
  }
  return times;
}

export class ThreeWebGL2Backend implements RenderBackend {
  readonly id: RenderBackendId = 'three-webgl2';
  readonly label = 'Three.js WebGL2 (Built-in)';
  private readonly bridge?: Scene3DRenderBridge;

  constructor(bridge?: Scene3DRenderBridge) {
    this.bridge = bridge;
  }

  async detect(): Promise<RenderBackendStatus> {
    return {
      id: this.id,
      label: this.label,
      available: true,
      default: true,
      version: 'WebGL2',
      reason: this.bridge
        ? 'Built-in realtime Three.js viewport & headless look bridge.'
        : 'Built-in realtime Three.js viewport (headless browser bridge disabled).',
    };
  }

  async renderFrame(req: RenderFrameRequest): Promise<Scene3DLookRenderedFrame[]> {
    if (!this.bridge) return [];
    return this.bridge.renderFrames(req);
  }
}

export interface BlenderBackendDeps {
  broker: Pick<HostedBroker, 'call'>;
  io: Pick<SceneWorkspaceIO, 'saveJson'> & Partial<Pick<SceneWorkspaceIO, 'readJsonIfExists' | 'readAsset'>>;
  guard?: () => void;
  orchestrator?: SequenceJobOrchestrator;
}

export class BlenderHostedBackend implements RenderBackend {
  readonly id: 'blender-cycles' | 'blender-eevee';
  readonly label: string;
  private readonly engine: 'cycles' | 'eevee';
  private readonly deps: BlenderBackendDeps;
  private readonly orchestrator: SequenceJobOrchestrator;

  constructor(engine: 'cycles' | 'eevee', deps: BlenderBackendDeps) {
    this.engine = engine;
    this.id = engine === 'cycles' ? 'blender-cycles' : 'blender-eevee';
    this.label = engine === 'cycles' ? 'Blender Cycles (Offline Path Tracing)' : 'Blender EEVEE (Offline Raster/GI)';
    this.deps = deps;
    this.orchestrator = deps.orchestrator ?? new SequenceJobOrchestrator(deps);
  }

  async detect(): Promise<RenderBackendStatus> {
    try {
      const status = (await this.deps.broker.call('toolchain.status', {})) as HostToolchainStatusResponse | null;
      if (!status || !isRecord(status)) {
        return {
          id: this.id,
          label: this.label,
          available: false,
          version: null,
          reason: 'Host offline render toolchain is unavailable; continuing with built-in Three.js.',
          help: DEFAULT_BLENDER_HELP,
        };
      }
      if (status.state === 'ready') {
        return {
          id: this.id,
          label: this.label,
          available: true,
          version: status.version ?? null,
          reason: status.version ? `Local Blender ${status.version} ready.` : 'Local Blender ready.',
          help: status.help ?? DEFAULT_BLENDER_HELP,
        };
      }
      if (status.state === 'error' && status.error?.message) {
        return {
          id: this.id,
          label: this.label,
          available: false,
          version: status.version ?? null,
          reason: status.error.message,
          help: status.help ?? DEFAULT_BLENDER_HELP,
        };
      }
      return {
        id: this.id,
        label: this.label,
        available: false,
        version: status.version ?? null,
        reason: 'Local Blender (>= 4.2) not detected. Using built-in Three.js WebGL2; install Blender to unlock offline Cycles/EEVEE rendering.',
        help: status.help ?? DEFAULT_BLENDER_HELP,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        id: this.id,
        label: this.label,
        available: false,
        version: null,
        reason: `Blender backend unavailable (${msg}). Using built-in Three.js WebGL2.`,
        help: DEFAULT_BLENDER_HELP,
      };
    }
  }

  private async writeJobPayload(scene: Scene3DDocument, times: readonly number[], workspacePath: string | null): Promise<string> {
    const payload = buildBlenderRenderPayload(scene, times, workspacePath);
    const payloadPath = `scenes/_pi3d_render_job_${randomUUID().slice(0, 8)}.json`;
    const saved = await this.deps.io.saveJson(payloadPath, payload, null, this.deps.guard ?? (() => {}));
    return saved.path;
  }

  private mapJobView(view: HostJobViewResponse): OfflineRenderJobView {
    const runtimeExportReport = view.command === 'export_blend' ? parseBridgeExportReport(view.output) : undefined;
    return {
      jobId: view.jobId,
      backend: this.id,
      command: view.command,
      state: view.state,
      exitCode: view.exitCode,
      progress: view.progress,
      elapsedMs: view.elapsedMs,
      heartbeatAt: view.heartbeatAt,
      output: view.output,
      ...(view.images ? { images: view.images } : {}),
      ...(view.files ? { files: view.files } : {}),
      ...(runtimeExportReport ? { exportReport: runtimeExportReport } : {}),
    };
  }

  private defaultSamples(qualityPreset?: RenderQualityPreset, explicit?: number): number {
    if (typeof explicit === 'number' && Number.isFinite(explicit)) {
      return Math.max(1, Math.min(512, Math.round(explicit)));
    }
    if (this.engine === 'eevee') {
      return qualityPreset === 'cinema' ? 64 : qualityPreset === 'studio' ? 32 : 16;
    }
    return qualityPreset === 'cinema' ? 96 : qualityPreset === 'studio' ? 48 : 24;
  }

  async startFrameJob(req: RenderFrameRequest): Promise<OfflineRenderJobView> {
    const time = req.times[0] ?? 0;
    const payloadPath = await this.writeJobPayload(req.scene, [time], req.workspacePath ?? null);
    const outputPath = req.outputPath ?? `scenes/blender_${this.engine}_${randomUUID().slice(0, 6)}.png`;
    const sceneBaseDir = req.workspacePath ? dirnamePosix(req.workspacePath) : undefined;
    const samples = this.defaultSamples(req.qualityPreset ?? req.scene.render?.qualityPreset, req.samples ?? req.scene.render?.samples);
    const denoise = req.denoise ?? req.scene.render?.denoise ?? true;
    const device = req.device ?? req.scene.render?.device ?? 'auto';
    const transparent = req.scene.background === 'transparent';

    let simCachePath: string | undefined;
    if (req.scene.simulations && req.scene.simulations.length > 0) {
      const fps = Math.max(1, Math.min(120, Math.round(req.scene.timeline.fps || 24)));
      const neededFrames = Math.max(1, Math.round(time * fps) + 1);
      const resolvedSims = resolveSceneSimulations(req.scene, fps, neededFrames);
      simCachePath = `scenes/_sim_cache/combined_${resolvedSims.combinedDigest.slice(0, 16)}.json`;
      await this.deps.io.saveJson(simCachePath, resolvedSims.doc, null, this.deps.guard ?? (() => {}));
    }

    const view = (await this.deps.broker.call('jobs.start', {
      command: 'render_frame',
      folder: '.',
      args: {
        scene: payloadPath,
        output: outputPath,
        engine: this.engine,
        width: req.width,
        height: req.height,
        time,
        samples,
        denoise,
        device,
        transparent,
        showSafeZone: Boolean(req.showSafeZone),
        ...(simCachePath ? { simCache: simCachePath } : {}),
        ...(sceneBaseDir && sceneBaseDir !== '.' ? { sceneBaseDir } : {}),
      },
      waitMs: req.waitMs ?? 0,
    })) as HostJobViewResponse;
    return this.mapJobView(view);
  }

  async renderFrame(req: RenderFrameRequest): Promise<Scene3DLookRenderedFrame[]> {
    const times = req.times.length > 0 ? req.times : [0];
    const frames: Scene3DLookRenderedFrame[] = [];
    for (let i = 0; i < times.length; i++) {
      const t = times[i]!;
      const outputPath =
        req.outputPath && times.length === 1
          ? req.outputPath
          : `scenes/_pi3d_look_${this.engine}_${randomUUID().slice(0, 6)}_${i}.png`;
      let view = await this.startFrameJob({
        ...req,
        times: [t],
        outputPath,
        waitMs: 25_000,
      });
      const deadline = Date.now() + 180_000;
      while (view.state === 'running' || view.state === 'queued') {
        if (Date.now() > deadline) {
          await this.cancelJob(view.jobId).catch(() => undefined);
          throw new Scene3DError(`Blender ${this.engine} frame render timed out`, 504, 'render_timeout');
        }
        view = await this.getJobStatus(view.jobId, 20_000);
      }
      if (view.state !== 'done') {
        throw new Scene3DError(
          `Blender ${this.engine} render failed (${view.state}): ${view.output.slice(-600)}`,
          500,
          'render_failed',
        );
      }
      const img = view.images?.[0];
      if (img) {
        frames.push({
          time: t,
          data: img.data,
          mimeType: img.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png',
          width: req.width,
          height: req.height,
          kind: 'frame',
          label: `${this.id} @ t=${t.toFixed(2)}s`,
        });
      }
    }
    return frames;
  }

  async startSequenceJob(req: RenderSequenceRequest): Promise<OfflineRenderJobView> {
    const hasFrameRange = req.frameRange !== undefined;
    const hasTimeRange = req.startTime !== undefined || req.endTime !== undefined;
    if (hasFrameRange && hasTimeRange) {
      throw new Scene3DError(
        'Cannot specify both frameRange ({ firstFrame, endExclusive }) and legacy startTime/endTime.',
        400,
        'invalid_input',
      );
    }

    const samples = this.defaultSamples(req.scene.render?.qualityPreset, req.samples ?? req.scene.render?.samples);
    const denoise = req.denoise ?? req.scene.render?.denoise ?? true;
    const device = req.device ?? req.scene.render?.device ?? 'auto';
    const transparent = req.transparent ?? req.scene.background === 'transparent';

    if (hasFrameRange || req.outputMode === 'frames') {
      if (req.mp4Output && req.outputMode === 'frames') {
        throw new Scene3DError('mp4Output cannot be set when outputMode is "frames".', 400, 'invalid_input');
      }
      const range: FrameRange = hasFrameRange
        ? req.frameRange!
        : (() => {
            const s = Math.max(0, req.startTime ?? 0);
            const e = Math.max(s, req.endTime ?? (req.scene.timeline.duration || 4));
            const first = Math.round(s * req.fps);
            const end = Math.round(e * req.fps);
            if (end <= first) {
              throw new Scene3DError(`Empty frame range [${first}, ${end}) for [${s}s, ${e}s) @ ${req.fps} fps`, 400, 'invalid_input');
            }
            return { firstFrame: first, endExclusive: end };
          })();
      const detected = await this.detect().catch(() => null);
      return this.orchestrator.start({
        backend: this.id,
        engine: this.engine,
        engineVersion: detected?.version ?? null,
        scene: req.scene,
        shotId: req.shotId ?? req.scene.title ?? 'shot-01',
        frameRange: range,
        fps: req.fps,
        sourceStartSec: req.sourceStartSec ?? (hasFrameRange ? 0 : req.startTime ?? 0),
        width: req.width,
        height: req.height,
        outputDir: req.outputDir,
        manifestPath: req.manifestPath,
        samples,
        denoise,
        device,
        transparent,
        resume: Boolean(req.resume),
        workspacePath: req.workspacePath ?? null,
        assetDigests: req.assetDigests,
        maxChunkBytes: req.maxChunkBytes,
        maxFramesPerChunk: req.maxFramesPerChunk,
        budget: req.budget,
        waitMs: req.waitMs ?? 0,
      });
    }

    const startTime = req.startTime ?? 0;
    const endTime = req.endTime ?? (req.scene.timeline.duration || 4);
    const sampleTimes = buildSequenceSampleTimes(startTime, endTime, req.fps);
    const payloadPath = await this.writeJobPayload(req.scene, sampleTimes, req.workspacePath ?? null);
    const sceneBaseDir = req.workspacePath ? dirnamePosix(req.workspacePath) : undefined;

    const view = (await this.deps.broker.call('jobs.start', {
      command: 'render_sequence',
      folder: '.',
      args: {
        scene: payloadPath,
        outputDir: req.outputDir,
        ...(req.mp4Output ? { mp4Output: req.mp4Output } : {}),
        engine: this.engine,
        width: req.width,
        height: req.height,
        fps: req.fps,
        startTime,
        endTime,
        samples,
        denoise,
        device,
        resume: Boolean(req.resume),
        transparent,
        ...(sceneBaseDir && sceneBaseDir !== '.' ? { sceneBaseDir } : {}),
      },
      waitMs: req.waitMs ?? 0,
    })) as HostJobViewResponse;
    return this.mapJobView(view);
  }

  async startExportBlendJob(req: ExportBlendRequest): Promise<OfflineRenderJobView> {
    const time = Number.isFinite(req.time) ? Math.max(0, req.time) : 0;
    const bakeAnimation = req.bakeAnimation === true;
    const fps = Math.max(1, Math.min(120, Math.round(req.fps ?? req.scene.timeline.fps ?? 24)));
    const width = Math.max(160, Math.min(3840, Math.round(req.width ?? 1920)));
    const height = Math.max(120, Math.min(2160, Math.round(req.height ?? 1080)));
    const sceneBaseDir = req.workspacePath ? dirnamePosix(req.workspacePath) : undefined;

    if (!bakeAnimation) {
      const payloadPath = await this.writeJobPayload(req.scene, [time], req.workspacePath ?? null);
      const exportReport = analyzeBlendExportCompatibility(req.scene, {
        bakedAnimation: false,
        fps,
        firstFrame: 0,
        endExclusive: 1,
      });
      const view = (await this.deps.broker.call('jobs.start', {
        command: 'export_blend',
        folder: '.',
        args: {
          scene: payloadPath,
          output: req.outputPath,
          time,
          packResources: req.packResources !== false,
          ...(req.overwrite !== undefined ? { overwrite: req.overwrite } : {}),
          ...(req.reportOutput ? { reportOutput: req.reportOutput } : {}),
          ...(sceneBaseDir && sceneBaseDir !== '.' ? { sceneBaseDir } : {}),
        },
        waitMs: req.waitMs ?? 15_000,
      })) as HostJobViewResponse;
      const mapped = this.mapJobView(view);
      return { ...mapped, exportReport: mapped.exportReport ?? exportReport };
    }

    // P1 Animation baking: use static scene + delta-compressed chunk(s) so every JSON stays strictly <= 4 MiB
    const range: FrameRange = req.frameRange ?? {
      firstFrame: 0,
      endExclusive: Math.max(1, Math.round((req.scene.timeline.duration || 4) * fps)),
    };
    const sourceStartSec = req.sourceStartSec ?? 0;
    const staticBuilt = buildStaticScenePayload(req.scene, req.workspacePath ?? null);
    const staticScenePath = `scenes/_pi3d_static_scene_${staticBuilt.sha256.slice(0, 16)}.json`;
    await this.deps.io.saveJson(staticScenePath, staticBuilt.payload, null, this.deps.guard ?? (() => {}));

    let simCachePath: string | undefined;
    let simDigest: string | null = null;
    if (req.scene.simulations && req.scene.simulations.length > 0) {
      const resolvedSims = resolveSceneSimulations(req.scene, fps, range.endExclusive);
      simDigest = resolvedSims.combinedDigest;
      simCachePath = `scenes/_sim_cache/combined_${resolvedSims.combinedDigest.slice(0, 16)}.json`;
      await this.deps.io.saveJson(simCachePath, resolvedSims.doc, null, this.deps.guard ?? (() => {}));
    }

    const renderKey = computeSequenceRenderKey({
      scene: req.scene,
      shotId: req.scene.title || 'export-blend',
      fps,
      sourceStartSec,
      width,
      height,
      engine: this.engine,
      samples: 1,
      denoise: false,
      device: 'cpu',
      transparent: req.scene.background === 'transparent',
      simulationCacheDigest: simDigest,
    });

    const chunkLimitBytes = Math.min(req.maxChunkBytes ?? MAX_CHUNK_JSON_BYTES, MAX_CHUNK_JSON_BYTES);
    const bakeId = randomUUID().slice(0, 8);
    const chunkPaths: string[] = [];
    for (const item of iterateSequenceChunks({
      scene: req.scene,
      frameRange: range,
      fps,
      sourceStartSec,
      renderKey,
      staticSceneSha256: staticBuilt.sha256,
      targetChunkBytes: chunkLimitBytes,
      maxChunkBytes: chunkLimitBytes,
      maxFramesPerChunk: range.endExclusive - range.firstFrame,
    })) {
      if (chunkPaths.length >= 64) {
        throw new Scene3DError(
          `export_blend animation exceeds maximum 64 chunks for frameRange [${range.firstFrame}, ${range.endExclusive}); split into shorter frameRange exports.`,
          400,
          'export_too_many_chunks',
        );
      }
      const chunkPath = `scenes/_pi3d_render_chunk_bake_${bakeId}_${item.chunk.chunkIndex}.json`;
      await this.deps.io.saveJson(chunkPath, item.chunk, null, this.deps.guard ?? (() => {}));
      chunkPaths.push(chunkPath);
    }
    if (chunkPaths.length === 0) {
      throw new Scene3DError('Failed to build animation bake chunk for export_blend', 500, 'export_chunk_failed');
    }

    const exportReport = analyzeBlendExportCompatibility(req.scene, {
      bakedAnimation: true,
      fps,
      firstFrame: range.firstFrame,
      endExclusive: range.endExclusive,
    });

    const reportOutput = req.reportOutput ?? `${req.outputPath}.report.json`;
    const view = (await this.deps.broker.call('jobs.start', {
      command: 'export_blend',
      folder: '.',
      args: {
        scene: staticScenePath,
        ...(chunkPaths.length === 1 ? { chunk: chunkPaths[0] } : { chunks: chunkPaths }),
        ...(simCachePath ? { simCache: simCachePath } : {}),
        output: req.outputPath,
        reportOutput,
        time,
        bakeAnimation: true,
        fps,
        firstFrame: range.firstFrame,
        endExclusive: range.endExclusive,
        width,
        height,
        packResources: req.packResources !== false,
        overwrite: req.overwrite === true,
        ...(sceneBaseDir && sceneBaseDir !== '.' ? { sceneBaseDir } : {}),
      },
      waitMs: req.waitMs ?? 25_000,
    })) as HostJobViewResponse;
    const mapped = this.mapJobView(view);
    return { ...mapped, exportReport: mapped.exportReport ?? exportReport };
  }

  async startForgeCharacterJob(req: ForgeCharacterRequest): Promise<OfflineRenderJobView> {
    const specPath = `scenes/_pi3d_forge_spec_${randomUUID().slice(0, 8)}.json`;
    const saved = await this.deps.io.saveJson(specPath, req.spec, null, this.deps.guard ?? (() => {}));
    const view = (await this.deps.broker.call('jobs.start', {
      command: 'forge_character',
      folder: '.',
      args: {
        spec: saved.path,
        output: req.outputPath,
        ...(req.groomOutputPath ? { groomOutput: req.groomOutputPath } : {}),
        ...(req.previewOutputPath ? { previewOutput: req.previewOutputPath } : {}),
      },
      waitMs: req.waitMs ?? 25_000,
    })) as HostJobViewResponse;
    return this.mapJobView(view);
  }

  async getJobStatus(jobId: string, waitMs = 0): Promise<OfflineRenderJobView> {
    if (isParentSequenceJobId(jobId)) {
      return this.orchestrator.getStatus(jobId, waitMs);
    }
    const view = (await this.deps.broker.call('jobs.status', { jobId, waitMs })) as HostJobViewResponse;
    return this.mapJobView(view);
  }

  async cancelJob(jobId: string): Promise<OfflineRenderJobView> {
    if (isParentSequenceJobId(jobId)) {
      return this.orchestrator.cancel(jobId);
    }
    const view = (await this.deps.broker.call('jobs.cancel', { jobId })) as HostJobViewResponse;
    return this.mapJobView(view);
  }
}

export class RenderBackendRegistry {
  private readonly backends = new Map<RenderBackendId, RenderBackend>();

  constructor(backends: readonly RenderBackend[]) {
    for (const b of backends) {
      this.backends.set(b.id, b);
    }
  }

  get(id: RenderBackendId): RenderBackend {
    const found = this.backends.get(id);
    if (!found) {
      throw new Scene3DError(`Unknown render backend: ${id}`, 400, 'unknown_backend');
    }
    return found;
  }

  listIds(): RenderBackendId[] {
    return [...this.backends.keys()];
  }

  async detectAll(): Promise<RenderBackendStatus[]> {
    const results: RenderBackendStatus[] = [];
    for (const backend of this.backends.values()) {
      results.push(await backend.detect());
    }
    return results;
  }
}

export function createDefaultRenderBackendRegistry(options: {
  threeBridge?: Scene3DRenderBridge;
  blender?: BlenderBackendDeps;
}): RenderBackendRegistry {
  const list: RenderBackend[] = [new ThreeWebGL2Backend(options.threeBridge)];
  if (options.blender) {
    const sharedDeps: BlenderBackendDeps = {
      ...options.blender,
      orchestrator: options.blender.orchestrator ?? new SequenceJobOrchestrator(options.blender),
    };
    list.push(new BlenderHostedBackend('cycles', sharedDeps));
    list.push(new BlenderHostedBackend('eevee', sharedDeps));
  }
  return new RenderBackendRegistry(list);
}
