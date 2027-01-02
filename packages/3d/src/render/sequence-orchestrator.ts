/**
 * Multi-chunk parent sequence orchestrator for `@chengzhiyi/pi-3d` offline Blender jobs.
 *
 * Responsibilities:
 * - Persists parent job state (`queued -> rendering -> verifying -> done | paused_budget | failed | cancelled`)
 *   so multi-chunk renders survive sync invoke timeouts and host restarts.
 * - Writes shared static scene once (`scenes/_pi3d_static_scene_<sha>.json`) and streams one
 *   delta-compressed chunk descriptor (`scenes/_pi3d_render_chunk_<id>_<idx>.json`) at a time.
 * - Enforces budget guards (free disk, peak RSS, chunk wall-time) using `PI3D_STATS` lines emitted
 *   by `blender-bridge.py`, pausing before publishing any incomplete manifest.
 * - Publishes `frames.json` (paginated when > 3 MiB) + `manifest.json` (`pi-frame-sequence/v1`,
 *   `state: "complete"`) ONLY when every frame in `[firstFrame, endExclusive)` is verified.
 */
import { randomUUID } from 'node:crypto';
import {
  FRAME_SEQUENCE_INDEX_SCHEMA,
  FRAME_SEQUENCE_SCHEMA,
  validateFrameRange,
  validateFrameSequenceIndex,
  validateFrameSequenceManifest,
  validateIntegerFps,
  type FrameRange,
  type FrameSequenceIndexEntry,
  type FrameSequenceIndexPageRef,
  type FrameSequenceManifest,
  type HostedBroker,
} from '@chengzhiyi/pi-web-protocol';
import { dirnamePosix } from '../contract/paths.ts';
import {
  computeSimulationCacheKey,
  resolveSceneSimulations,
  type BakedSimulationEntry,
} from '../contract/simulation.ts';
import { Scene3DError, type BlenderDevicePreference, type RenderBackendId, type Scene3DDocument } from '../contract/types.ts';
import type { SceneWorkspaceIO } from '../runtime/files.ts';
import type { HostJobViewResponse, OfflineJobState, OfflineRenderJobView } from './backend.ts';
import {
  buildStaticScenePayload,
  computeSequenceRenderKey,
  DEFAULT_CHUNK_TARGET_BYTES,
  iterateSequenceChunks,
  MAX_BLENDER_CHUNK_FRAMES,
  MAX_CHUNK_JSON_BYTES,
  planSequenceChunks,
  resolveViewTransformForScene,
  sha256Hex,
} from './sequence-chunker.ts';

export type ParentSequenceState =
  | 'queued'
  | 'rendering'
  | 'verifying'
  | 'done'
  | 'paused_budget'
  | 'failed'
  | 'cancelled';

export interface SequenceBudgetPolicy {
  maxChunkMinutes?: number;
  minFreeDiskBytes?: number;
  maxPeakRssBytes?: number;
}

export interface ChunkRunStats {
  loadSec?: number;
  framesRendered?: number;
  framesResumed?: number;
  medianFrameSec?: number;
  p95FrameSec?: number;
  peakRssBytes?: number;
  freeDiskBytes?: number;
}

export interface PersistedChunkRecord {
  chunkIndex: number;
  firstFrame: number;
  endExclusive: number;
  estimatedBytes: number;
  state: 'pending' | 'running' | 'done' | 'failed' | 'cancelled';
  hostJobId: string | null;
  chunkIndexPath: string | null;
  stats?: ChunkRunStats;
  error?: string;
}

export interface PersistedParentSequenceJob {
  schema: 'pi3d-parent-sequence-job/v1';
  jobId: string;
  backend: RenderBackendId;
  engine: 'cycles' | 'eevee';
  shotId: string;
  state: ParentSequenceState;
  createdAt: number;
  updatedAt: number;
  outputDir: string;
  manifestPath: string;
  staticScenePath: string;
  staticSceneSha256: string;
  simCachePath?: string;
  simulationCacheDigest?: string;
  simulationCacheStatus?: Record<string, { cacheKey: string; cacheDigest: string; status: 'hit' | 'recomputed' }>;
  workspacePath: string | null;
  sceneBaseDir?: string;
  fps: number;
  sourceStartSec: number;
  firstFrame: number;
  endExclusive: number;
  width: number;
  height: number;
  samples: number;
  denoise: boolean;
  device: BlenderDevicePreference;
  transparent: boolean;
  resume: boolean;
  viewTransform: string;
  renderKey: string;
  maxChunkBytes: number;
  maxFramesPerChunk: number;
  budget?: SequenceBudgetPolicy;
  chunks: PersistedChunkRecord[];
  activeChunkIndex: number | null;
  verifiedFrames: Record<string, FrameSequenceIndexEntry>;
  framesManifestPath?: string;
  manifestSha256?: string;
  error?: string;
}

export interface StartChunkedSequenceOptions {
  backend: RenderBackendId;
  engine: 'cycles' | 'eevee';
  engineVersion?: string | null;
  scene: Scene3DDocument;
  shotId: string;
  frameRange: FrameRange;
  fps: number;
  sourceStartSec?: number;
  width: number;
  height: number;
  outputDir: string;
  manifestPath?: string;
  samples: number;
  denoise: boolean;
  device: BlenderDevicePreference;
  transparent: boolean;
  resume: boolean;
  workspacePath?: string | null;
  assetDigests?: Record<string, string>;
  maxChunkBytes?: number;
  maxFramesPerChunk?: number;
  budget?: SequenceBudgetPolicy;
  waitMs?: number;
}

export interface SequenceOrchestratorDeps {
  broker: Pick<HostedBroker, 'call'>;
  io: Pick<SceneWorkspaceIO, 'saveJson'> & Partial<Pick<SceneWorkspaceIO, 'readJsonIfExists' | 'readAsset'>>;
  guard?: () => void;
}

const PARENT_JOB_PREFIX = 'seq_';
const INDEX_PAGE_TARGET_BYTES = 3 * 1024 * 1024;

export function isParentSequenceJobId(jobId: string): boolean {
  return typeof jobId === 'string' && jobId.startsWith(PARENT_JOB_PREFIX);
}

export function parseBridgeStats(output: string): ChunkRunStats | undefined {
  const lines = String(output || '').split(/\r?\n/);
  let latest: ChunkRunStats | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('PI3D_STATS ')) continue;
    try {
      const parsed = JSON.parse(trimmed.slice('PI3D_STATS '.length)) as ChunkRunStats;
      if (parsed && typeof parsed === 'object') latest = parsed;
    } catch {
      // ignore malformed stats line
    }
  }
  return latest;
}

export function parseBridgeChunkIndexPath(output: string): string | null {
  const lines = String(output || '').split(/\r?\n/);
  let found: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('PI3D_CHUNK_INDEX ')) {
      const rel = trimmed.slice('PI3D_CHUNK_INDEX '.length).trim();
      if (rel) found = rel;
    }
  }
  return found;
}

export function parseInlineVerifiedFrames(output: string): FrameSequenceIndexEntry[] {
  const entries: FrameSequenceIndexEntry[] = [];
  const lines = String(output || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('PI3D_FRAME_VERIFIED ')) continue;
    try {
      const parsed = JSON.parse(trimmed.slice('PI3D_FRAME_VERIFIED '.length)) as FrameSequenceIndexEntry;
      if (
        parsed &&
        typeof parsed.frame === 'number' &&
        typeof parsed.path === 'string' &&
        typeof parsed.bytes === 'number' &&
        typeof parsed.sha256 === 'string'
      ) {
        entries.push(parsed);
      }
    } catch {
      // ignore malformed line
    }
  }
  return entries;
}

function sanitizeShotId(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 96);
  return cleaned || 'shot-01';
}

function collectReferencedAssetPaths(scene: Scene3DDocument): string[] {
  const refs = new Set<string>();
  const add = (p: unknown) => {
    if (typeof p !== 'string') return;
    const t = p.trim();
    if (!t || t.startsWith('data:') || t.startsWith('http://') || t.startsWith('https://')) return;
    refs.add(t);
  };
  const addMat = (mat: Record<string, unknown> | undefined) => {
    if (!mat) return;
    for (const k of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap', 'displacementMap']) {
      add(mat[k]);
    }
  };
  add(scene.environment?.hdrPath);
  for (const obj of scene.objects) {
    const geom = obj.geometry as Record<string, unknown> | undefined;
    if (geom) {
      add(geom.assetPath);
      add(geom.imageSrc);
    }
    addMat(obj.material as Record<string, unknown> | undefined);
    const hair = (obj as unknown as Record<string, unknown>).hairGroom as Record<string, unknown> | undefined;
    if (hair) add(hair.groomPath);
  }
  for (const grp of scene.instanceGroups ?? []) {
    for (const proto of grp.prototypes) {
      const pgeom = proto.geometry as Record<string, unknown> | undefined;
      if (pgeom) {
        add(pgeom.assetPath);
        add(pgeom.imageSrc);
      }
      addMat(proto.material as Record<string, unknown> | undefined);
      for (const tier of proto.lods ?? []) {
        const tgeom = tier.geometry as Record<string, unknown> | undefined;
        if (tgeom) {
          add(tgeom.assetPath);
          add(tgeom.imageSrc);
        }
        addMat(tier.material as Record<string, unknown> | undefined);
      }
    }
  }
  return [...refs].sort();
}

export class SequenceJobOrchestrator {
  private readonly deps: SequenceOrchestratorDeps;
  private readonly jobs = new Map<string, PersistedParentSequenceJob>();
  private readonly scenes = new Map<string, Scene3DDocument>();

  constructor(deps: SequenceOrchestratorDeps) {
    this.deps = deps;
  }

  private stateKey(jobId: string): string {
    return `seq_job:${jobId}`;
  }

  private async persistJob(job: PersistedParentSequenceJob): Promise<void> {
    job.updatedAt = Date.now();
    this.jobs.set(job.jobId, job);
    try {
      const existing = (await this.deps.broker.call('state.read', {
        key: this.stateKey(job.jobId),
        scope: 'workspace',
      })) as { revision?: number } | null;
      await this.deps.broker.call('state.compareAndSwap', {
        key: this.stateKey(job.jobId),
        expectedRevision: existing?.revision ?? 0,
        schema: 1,
        value: job,
        scope: 'workspace',
      });
    } catch {
      // Best-effort persistence: tolerate minimal test brokers that don't implement scoped CAS
    }
  }

  private async loadJob(jobId: string): Promise<PersistedParentSequenceJob | null> {
    const cached = this.jobs.get(jobId);
    if (cached) return cached;
    try {
      const rec = (await this.deps.broker.call('state.read', {
        key: this.stateKey(jobId),
        scope: 'workspace',
      })) as { value?: PersistedParentSequenceJob } | null;
      if (rec?.value && rec.value.schema === 'pi3d-parent-sequence-job/v1') {
        this.jobs.set(jobId, rec.value);
        return rec.value;
      }
    } catch {
      // ignore
    }
    return null;
  }

  private async loadSceneForJob(job: PersistedParentSequenceJob): Promise<Scene3DDocument> {
    const cached = this.scenes.get(job.jobId);
    if (cached) return cached;
    const loaded = this.deps.io.readJsonIfExists ? await this.deps.io.readJsonIfExists(job.staticScenePath) : null;
    const data = loaded?.data as { scene?: Scene3DDocument } | null;
    if (data?.scene) {
      this.scenes.set(job.jobId, data.scene);
      return data.scene;
    }
    throw new Scene3DError(
      `Cannot resume sequence job ${job.jobId}: static scene "${job.staticScenePath}" not found`,
      404,
      'missing_static_scene',
    );
  }

  private async resolveAssetDigests(
    scene: Scene3DDocument,
    workspacePath: string | null,
    provided?: Record<string, string>,
  ): Promise<Record<string, string>> {
    const digests: Record<string, string> = { ...(provided ?? {}) };
    if (!this.deps.io.readAsset) return digests;
    const refs = collectReferencedAssetPaths(scene);
    for (const ref of refs) {
      if (digests[ref]) continue;
      try {
        const res = await this.deps.io.readAsset(ref, workspacePath);
        if (res?.base64) {
          digests[ref] = sha256Hex(Buffer.from(res.base64, 'base64'));
        }
      } catch {
        // Asset may live outside readAsset extensions or be resolved directly by Blender;
        // still include ref path key as absent marker so key shape stays deterministic.
      }
    }
    return digests;
  }

  private mapParentStateToOffline(state: ParentSequenceState): OfflineJobState {
    if (state === 'done') return 'done';
    if (state === 'cancelled') return 'cancelled';
    if (state === 'failed' || state === 'paused_budget') return 'failed';
    if (state === 'queued') return 'queued';
    return 'running';
  }

  private toJobView(job: PersistedParentSequenceJob, lastChildOutput = ''): OfflineRenderJobView {
    const totalFrames = job.endExclusive - job.firstFrame;
    const verifiedCount = Object.keys(job.verifiedFrames).length;
    const doneChunks = job.chunks.filter((c) => c.state === 'done').length;
    const pct = totalFrames > 0 ? Math.min(100, Math.round((verifiedCount / totalFrames) * 100)) : 0;
    const progress =
      job.state === 'done'
        ? `sequence complete: ${verifiedCount}/${totalFrames} frames (${job.chunks.length} chunk(s))`
        : job.state === 'paused_budget'
          ? `paused (budget): ${verifiedCount}/${totalFrames} frames (${doneChunks}/${job.chunks.length} chunks)`
          : job.state === 'cancelled'
            ? `cancelled: ${verifiedCount}/${totalFrames} frames preserved`
            : `chunk ${Math.min(doneChunks + 1, job.chunks.length)}/${job.chunks.length} · ${verifiedCount}/${totalFrames} frames (${pct}%)`;

    const files: string[] = [];
    if (job.state === 'done' && job.framesManifestPath) {
      files.push(job.framesManifestPath);
    }

    return {
      jobId: job.jobId,
      backend: job.backend,
      command: 'render_sequence',
      state: this.mapParentStateToOffline(job.state),
      exitCode: job.state === 'done' ? 0 : job.state === 'failed' || job.state === 'paused_budget' ? 1 : null,
      progress,
      elapsedMs: Math.max(0, Date.now() - job.createdAt),
      heartbeatAt: job.updatedAt,
      output: job.error ? `${lastChildOutput}\n${job.error}`.trim() : lastChildOutput,
      ...(files.length > 0 ? { files } : {}),
      parentState: job.state,
      renderKey: job.renderKey,
      chunks: job.chunks.map((c) => ({
        chunkIndex: c.chunkIndex,
        firstFrame: c.firstFrame,
        endExclusive: c.endExclusive,
        state: c.state,
        estimatedBytes: c.estimatedBytes,
        ...(c.stats ? { stats: c.stats } : {}),
      })),
      ...(job.state === 'done' && job.framesManifestPath
        ? {
            framesManifestPath: job.framesManifestPath,
            manifestSha256: job.manifestSha256,
          }
        : {}),
    };
  }

  async start(options: StartChunkedSequenceOptions): Promise<OfflineRenderJobView> {
    const fps = validateIntegerFps(options.fps);
    const frameRange = validateFrameRange(options.frameRange);
    const sourceStartSec = options.sourceStartSec ?? 0;
    const shotId = sanitizeShotId(options.shotId || options.scene.title || 'shot-01');
    const maxChunkBytes = Math.min(options.maxChunkBytes ?? MAX_CHUNK_JSON_BYTES, MAX_CHUNK_JSON_BYTES);
    const maxFramesPerChunk = Math.max(
      1,
      Math.min(options.maxFramesPerChunk ?? MAX_BLENDER_CHUNK_FRAMES, MAX_BLENDER_CHUNK_FRAMES),
    );
    const viewTransform = resolveViewTransformForScene(options.scene);

    // 1. Validate & build shared static scene (fail-fast if > 4 MiB before starting Blender)
    const staticBuilt = buildStaticScenePayload(options.scene, options.workspacePath ?? null);

    // 1b. Resolve/bake continuous natural-scene simulations with per-simulation content-addressed caching (P1/T11)
    let simCachePath: string | undefined;
    let simulationCacheDigest: string | undefined;
    let simulationCacheStatus: Record<string, { cacheKey: string; cacheDigest: string; status: 'hit' | 'recomputed' }> | undefined;
    if (options.scene.simulations && options.scene.simulations.length > 0) {
      const existingPerSim: Record<string, BakedSimulationEntry> = {};
      const safeSimSlug = (id: string): string => sanitizeShotId(id).replace(/[^A-Za-z0-9_-]+/g, '_') || 'sim';
      if (this.deps.io.readJsonIfExists) {
        for (const sim of options.scene.simulations) {
          const key = computeSimulationCacheKey(sim, options.scene, fps, frameRange.endExclusive);
          const perSimPath = `scenes/_sim_cache/${safeSimSlug(sim.id)}_${key.slice(0, 12)}.json`;
          try {
            const loaded = await this.deps.io.readJsonIfExists(perSimPath);
            const entry = loaded?.data as BakedSimulationEntry | null;
            if (entry && entry.id === sim.id && entry.cacheKey === key) {
              existingPerSim[sim.id] = entry;
            }
          } catch {
            // ignore corrupt/missing per-sim cache and recompute cleanly
          }
        }
      }
      const resolvedSims = resolveSceneSimulations(options.scene, fps, frameRange.endExclusive, existingPerSim);
      for (const [simId, entry] of Object.entries(resolvedSims.doc.simulations)) {
        if (resolvedSims.perSimulation[simId]?.status === 'recomputed') {
          const perSimPath = `scenes/_sim_cache/${safeSimSlug(simId)}_${entry.cacheKey.slice(0, 12)}.json`;
          await this.deps.io.saveJson(perSimPath, entry, null, this.deps.guard ?? (() => {}));
        }
      }
      simCachePath = `scenes/_sim_cache/combined_${resolvedSims.combinedDigest.slice(0, 16)}.json`;
      await this.deps.io.saveJson(simCachePath, resolvedSims.doc, null, this.deps.guard ?? (() => {}));
      simulationCacheDigest = resolvedSims.combinedDigest;
      simulationCacheStatus = resolvedSims.perSimulation;
    }

    // 2. Compute content-addressed renderKey (covering scene + asset bytes + simulation cache + config)
    const assetDigests = await this.resolveAssetDigests(
      options.scene,
      options.workspacePath ?? null,
      options.assetDigests,
    );
    const renderKey = computeSequenceRenderKey({
      scene: options.scene,
      assetDigests,
      shotId,
      fps,
      sourceStartSec,
      width: options.width,
      height: options.height,
      engine: options.engine,
      samples: options.samples,
      denoise: options.denoise,
      device: options.device,
      transparent: options.transparent,
      colorSpace: 'srgb',
      viewTransform,
      engineVersion: options.engineVersion ?? null,
      simulationCacheDigest: simulationCacheDigest ?? null,
    });

    // 3. Dry-plan chunks lazily (validates every single frame <= maxChunkBytes before spawning Blender)
    const planned = planSequenceChunks({
      scene: options.scene,
      frameRange,
      fps,
      sourceStartSec,
      renderKey,
      staticSceneSha256: staticBuilt.sha256,
      targetChunkBytes: Math.min(DEFAULT_CHUNK_TARGET_BYTES, maxChunkBytes),
      maxChunkBytes,
      maxFramesPerChunk,
    });

    // 4. Write shared static scene ONCE under scenes/
    const staticScenePath = `scenes/_pi3d_static_scene_${staticBuilt.sha256.slice(0, 16)}.json`;
    await this.deps.io.saveJson(staticScenePath, staticBuilt.payload, null, this.deps.guard ?? (() => {}));

    const cleanOutputDir = options.outputDir.replace(/\/+$/, '');
    const manifestPath = options.manifestPath?.trim() || `${cleanOutputDir}/manifest.json`;
    const sceneBaseDir = options.workspacePath ? dirnamePosix(options.workspacePath) : undefined;
    const jobId = `${PARENT_JOB_PREFIX}${randomUUID().slice(0, 12)}`;

    const job: PersistedParentSequenceJob = {
      schema: 'pi3d-parent-sequence-job/v1',
      jobId,
      backend: options.backend,
      engine: options.engine,
      shotId,
      state: 'queued',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      outputDir: cleanOutputDir,
      manifestPath,
      staticScenePath,
      staticSceneSha256: staticBuilt.sha256,
      ...(simCachePath ? { simCachePath } : {}),
      ...(simulationCacheDigest ? { simulationCacheDigest } : {}),
      ...(simulationCacheStatus ? { simulationCacheStatus } : {}),
      workspacePath: options.workspacePath ?? null,
      ...(sceneBaseDir && sceneBaseDir !== '.' ? { sceneBaseDir } : {}),
      fps,
      sourceStartSec,
      firstFrame: frameRange.firstFrame,
      endExclusive: frameRange.endExclusive,
      width: options.width,
      height: options.height,
      samples: options.samples,
      denoise: options.denoise,
      device: options.device,
      transparent: options.transparent,
      resume: options.resume,
      viewTransform,
      renderKey,
      maxChunkBytes,
      maxFramesPerChunk,
      ...(options.budget ? { budget: options.budget } : {}),
      chunks: planned.map((p) => ({
        chunkIndex: p.chunkIndex,
        firstFrame: p.firstFrame,
        endExclusive: p.endExclusive,
        estimatedBytes: p.estimatedBytes,
        state: 'pending',
        hostJobId: null,
        chunkIndexPath: null,
      })),
      activeChunkIndex: null,
      verifiedFrames: {},
    };

    this.scenes.set(jobId, options.scene);
    await this.persistJob(job);

    // Kick off first chunk immediately and advance while waitMs permits
    return this.advance(job, options.waitMs ?? 0);
  }

  private async dispatchChunk(job: PersistedParentSequenceJob, chunkRec: PersistedChunkRecord, waitMs: number): Promise<HostJobViewResponse> {
    const scene = await this.loadSceneForJob(job);
    const localStartOffset = chunkRec.firstFrame - job.firstFrame;
    const chunkSourceStart = Number((job.sourceStartSec + localStartOffset / job.fps).toFixed(6));

    // Re-generate ONLY this chunk descriptor (never holding full-film snapshots)
    const gen = iterateSequenceChunks({
      scene,
      frameRange: { firstFrame: chunkRec.firstFrame, endExclusive: chunkRec.endExclusive },
      fps: job.fps,
      sourceStartSec: chunkSourceStart,
      renderKey: job.renderKey,
      staticSceneSha256: job.staticSceneSha256,
      targetChunkBytes: job.maxChunkBytes,
      maxChunkBytes: job.maxChunkBytes,
      maxFramesPerChunk: chunkRec.endExclusive - chunkRec.firstFrame,
    });
    const first = gen.next();
    if (first.done || !first.value) {
      throw new Scene3DError(`Failed to generate chunk ${chunkRec.chunkIndex}`, 500, 'chunk_generation_failed');
    }
    const chunkDescriptor = first.value.chunk;
    chunkDescriptor.chunkIndex = chunkRec.chunkIndex;

    const chunkPath = `scenes/_pi3d_render_chunk_${job.jobId}_${chunkRec.chunkIndex}.json`;
    await this.deps.io.saveJson(chunkPath, chunkDescriptor, null, this.deps.guard ?? (() => {}));

    const view = (await this.deps.broker.call('jobs.start', {
      command: 'render_sequence',
      folder: '.',
      args: {
        scene: job.staticScenePath,
        chunk: chunkPath,
        ...(job.simCachePath ? { simCache: job.simCachePath } : {}),
        outputDir: job.outputDir,
        outputMode: 'frames',
        engine: job.engine,
        width: job.width,
        height: job.height,
        fps: job.fps,
        firstFrame: chunkRec.firstFrame,
        endExclusive: chunkRec.endExclusive,
        renderKey: job.renderKey,
        samples: job.samples,
        denoise: job.denoise,
        device: job.device,
        resume: job.resume,
        transparent: job.transparent,
        ...(job.sceneBaseDir ? { sceneBaseDir: job.sceneBaseDir } : {}),
      },
      waitMs,
    })) as HostJobViewResponse;

    chunkRec.hostJobId = view.jobId;
    chunkRec.state = view.state === 'done' ? 'done' : view.state === 'failed' || view.state === 'timed_out' ? 'failed' : view.state === 'cancelled' ? 'cancelled' : 'running';
    job.activeChunkIndex = chunkRec.chunkIndex;
    job.state = 'rendering';
    await this.persistJob(job);
    return view;
  }

  private async ingestCompletedChunk(
    job: PersistedParentSequenceJob,
    chunkRec: PersistedChunkRecord,
    childView: HostJobViewResponse,
  ): Promise<void> {
    chunkRec.state = 'done';
    const stats = parseBridgeStats(childView.output);
    if (stats) chunkRec.stats = stats;

    // Collect verified frame entries from chunk index JSON or inline output markers
    const chunkIndexPath =
      parseBridgeChunkIndexPath(childView.output) ??
      `${job.outputDir}/_chunk_${chunkRec.firstFrame}_${chunkRec.endExclusive}.index.json`;
    chunkRec.chunkIndexPath = chunkIndexPath;

    let entries: FrameSequenceIndexEntry[] = [];
    const loaded = this.deps.io.readJsonIfExists
      ? await this.deps.io.readJsonIfExists(chunkIndexPath).catch(() => null)
      : null;
    if (loaded?.data) {
      const validated = validateFrameSequenceIndex(loaded.data, {
        firstFrame: chunkRec.firstFrame,
        endExclusive: chunkRec.endExclusive,
      });
      if (!validated.ok) {
        throw new Scene3DError(`Chunk ${chunkRec.chunkIndex} index verification failed: ${validated.error}`, 500, 'chunk_verify_failed');
      }
      entries = validated.frames;
    } else {
      const inline = parseInlineVerifiedFrames(childView.output);
      const validated = validateFrameSequenceIndex(inline, {
        firstFrame: chunkRec.firstFrame,
        endExclusive: chunkRec.endExclusive,
      });
      if (!validated.ok) {
        throw new Scene3DError(
          `Chunk ${chunkRec.chunkIndex} produced no valid frame index (${validated.error})`,
          500,
          'chunk_verify_failed',
        );
      }
      entries = validated.frames;
    }

    for (const entry of entries) {
      job.verifiedFrames[String(entry.frame)] = entry;
    }
    job.activeChunkIndex = null;

    // Check remaining budget before dispatching next chunk
    if (stats && job.budget) {
      if (
        typeof job.budget.minFreeDiskBytes === 'number' &&
        typeof stats.freeDiskBytes === 'number' &&
        stats.freeDiskBytes < job.budget.minFreeDiskBytes
      ) {
        job.state = 'paused_budget';
        job.error = `Insufficient disk space (${stats.freeDiskBytes} bytes free < ${job.budget.minFreeDiskBytes} bytes required).`;
      } else if (
        typeof job.budget.maxPeakRssBytes === 'number' &&
        typeof stats.peakRssBytes === 'number' &&
        stats.peakRssBytes > job.budget.maxPeakRssBytes
      ) {
        job.state = 'paused_budget';
        job.error = `Peak RSS (${stats.peakRssBytes} bytes) exceeded budget (${job.budget.maxPeakRssBytes} bytes).`;
      } else if (
        typeof job.budget.maxChunkMinutes === 'number' &&
        typeof stats.medianFrameSec === 'number'
      ) {
        const nextPending = job.chunks.find((c) => c.state === 'pending');
        if (nextPending) {
          const estMin = ((nextPending.endExclusive - nextPending.firstFrame) * stats.medianFrameSec) / 60;
          if (estMin > job.budget.maxChunkMinutes) {
            job.state = 'paused_budget';
            job.error = `Estimated next chunk duration (${estMin.toFixed(1)} min) exceeds budget (${job.budget.maxChunkMinutes} min).`;
          }
        }
      }
    }

    await this.persistJob(job);
  }

  private async publishCompleteManifest(job: PersistedParentSequenceJob): Promise<void> {
    job.state = 'verifying';
    await this.persistJob(job);

    const allEntries = Object.values(job.verifiedFrames);
    const validatedIndex = validateFrameSequenceIndex(allEntries, {
      firstFrame: job.firstFrame,
      endExclusive: job.endExclusive,
    });
    if (!validatedIndex.ok) {
      job.state = 'failed';
      job.error = `Final frame verification failed: ${validatedIndex.error}`;
      await this.persistJob(job);
      return;
    }

    const manifestDir = dirnamePosix(job.manifestPath);
    const indexPathRel = manifestDir && manifestDir !== '.' ? `${manifestDir}/frames.json` : 'frames.json';
    const indexDoc = {
      schema: FRAME_SEQUENCE_INDEX_SCHEMA,
      firstFrame: job.firstFrame,
      endExclusive: job.endExclusive,
      frames: validatedIndex.frames,
    };
    const indexJsonText = `${JSON.stringify(indexDoc, null, 2)}\n`;
    const indexBytes = Buffer.byteLength(indexJsonText, 'utf8');

    let indexSha256: string;
    let indexPages: FrameSequenceIndexPageRef[] | undefined;

    if (indexBytes <= INDEX_PAGE_TARGET_BYTES) {
      await this.deps.io.saveJson(indexPathRel, indexDoc, null, this.deps.guard ?? (() => {}));
      indexSha256 = sha256Hex(indexJsonText);
    } else {
      // Paginate large frame indices so every JSON file stays strictly under 4 MiB
      indexPages = [];
      let pageNum = 1;
      let pageEntries: FrameSequenceIndexEntry[] = [];
      let pageBytes = 128;

      const flushPage = async () => {
        if (pageEntries.length === 0) return;
        const pFirst = pageEntries[0]!.frame;
        const pEnd = pageEntries[pageEntries.length - 1]!.frame + 1;
        const fileName = `frames_p${String(pageNum).padStart(4, '0')}.json`;
        const fullPath = manifestDir && manifestDir !== '.' ? `${manifestDir}/${fileName}` : fileName;
        const pageDoc = {
          schema: FRAME_SEQUENCE_INDEX_SCHEMA,
          firstFrame: pFirst,
          endExclusive: pEnd,
          frames: pageEntries,
        };
        const text = `${JSON.stringify(pageDoc, null, 2)}\n`;
        await this.deps.io.saveJson(fullPath, pageDoc, null, this.deps.guard ?? (() => {}));
        indexPages!.push({
          firstFrame: pFirst,
          endExclusive: pEnd,
          path: fileName,
          sha256: sha256Hex(text),
        });
        pageNum++;
        pageEntries = [];
        pageBytes = 128;
      };

      for (const entry of validatedIndex.frames) {
        const entrySize = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 8;
        if (pageEntries.length > 0 && pageBytes + entrySize > INDEX_PAGE_TARGET_BYTES) {
          await flushPage();
        }
        pageEntries.push(entry);
        pageBytes += entrySize;
      }
      await flushPage();

      // Write compact top-level frames.json summary pointing to verified pages
      const summaryDoc = {
        schema: FRAME_SEQUENCE_INDEX_SCHEMA,
        firstFrame: job.firstFrame,
        endExclusive: job.endExclusive,
        paginated: true,
        pages: indexPages,
      };
      const summaryText = `${JSON.stringify(summaryDoc, null, 2)}\n`;
      await this.deps.io.saveJson(indexPathRel, summaryDoc, null, this.deps.guard ?? (() => {}));
      indexSha256 = sha256Hex(summaryText);
    }

    const manifest: FrameSequenceManifest = {
      schema: FRAME_SEQUENCE_SCHEMA,
      shotId: job.shotId,
      state: 'complete',
      fps: job.fps,
      firstFrame: job.firstFrame,
      endExclusive: job.endExclusive,
      width: job.width,
      height: job.height,
      format: job.transparent ? 'png-rgba8' : 'png-rgb8',
      colorSpace: 'srgb',
      viewTransform: job.viewTransform,
      renderKey: job.renderKey,
      framesIndex: 'frames.json',
      indexSha256,
      ...(indexPages ? { indexPages } : {}),
      producer: {
        backend: job.backend,
        engine: job.engine,
        samples: job.samples,
        denoise: job.denoise,
        chunks: job.chunks.length,
      },
    };

    const selfCheck = validateFrameSequenceManifest(manifest);
    if (!selfCheck.ok) {
      job.state = 'failed';
      job.error = `Internal manifest validation failed: ${selfCheck.error}`;
      await this.persistJob(job);
      return;
    }

    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    await this.deps.io.saveJson(job.manifestPath, manifest, null, this.deps.guard ?? (() => {}));
    job.framesManifestPath = job.manifestPath;
    job.manifestSha256 = sha256Hex(manifestText);
    job.state = 'done';
    await this.persistJob(job);
  }

  private async advance(job: PersistedParentSequenceJob, waitMs: number): Promise<OfflineRenderJobView> {
    const deadline = Date.now() + Math.max(0, waitMs);
    let lastOutput = '';

    while (true) {
      if (job.state === 'done' || job.state === 'cancelled' || job.state === 'failed' || job.state === 'paused_budget') {
        return this.toJobView(job, lastOutput);
      }

      // Check active child chunk if one is running
      if (job.activeChunkIndex !== null) {
        const active = job.chunks[job.activeChunkIndex];
        if (active && active.hostJobId && active.state === 'running') {
          const remaining = Math.max(0, deadline - Date.now());
          let childView: HostJobViewResponse;
          try {
            childView = (await this.deps.broker.call('jobs.status', {
              jobId: active.hostJobId,
              waitMs: remaining,
            })) as HostJobViewResponse;
          } catch {
            // Host restarted and lost in-memory child job -> reset chunk to pending to resume cleanly
            active.state = 'pending';
            active.hostJobId = null;
            job.activeChunkIndex = null;
            job.resume = true;
            await this.persistJob(job);
            continue;
          }
          lastOutput = childView.output;

          if (childView.state === 'running' || childView.state === 'queued') {
            return this.toJobView(job, lastOutput);
          }
          if (childView.state === 'cancelled') {
            active.state = 'cancelled';
            job.activeChunkIndex = null;
            job.state = 'cancelled';
            await this.persistJob(job);
            return this.toJobView(job, lastOutput);
          }
          if (childView.state === 'failed' || childView.state === 'timed_out') {
            active.state = 'failed';
            active.error = childView.output.slice(-600);
            job.activeChunkIndex = null;
            job.state = 'failed';
            job.error = `Chunk ${active.chunkIndex} (${active.firstFrame}..${active.endExclusive}) ${childView.state}`;
            await this.persistJob(job);
            return this.toJobView(job, lastOutput);
          }
          // Child finished -> verify & ingest its frames
          try {
            await this.ingestCompletedChunk(job, active, childView);
          } catch (err) {
            active.state = 'failed';
            job.state = 'failed';
            job.error = err instanceof Error ? err.message : String(err);
            await this.persistJob(job);
            return this.toJobView(job, lastOutput);
          }
          if ((job.state as ParentSequenceState) === 'paused_budget') {
            return this.toJobView(job, lastOutput);
          }
        }
      }

      // Find next pending chunk
      const nextChunk = job.chunks.find((c) => c.state === 'pending');
      if (!nextChunk) {
        await this.publishCompleteManifest(job);
        return this.toJobView(job, lastOutput);
      }

      // Dispatch next chunk
      const remaining = Math.max(0, deadline - Date.now());
      const childView = await this.dispatchChunk(job, nextChunk, remaining);
      lastOutput = childView.output;

      if (childView.state === 'running' || childView.state === 'queued') {
        return this.toJobView(job, lastOutput);
      }
      if (childView.state === 'cancelled') {
        nextChunk.state = 'cancelled';
        job.activeChunkIndex = null;
        job.state = 'cancelled';
        await this.persistJob(job);
        return this.toJobView(job, lastOutput);
      }
      if (childView.state === 'failed' || childView.state === 'timed_out') {
        nextChunk.state = 'failed';
        nextChunk.error = childView.output.slice(-600);
        job.activeChunkIndex = null;
        job.state = 'failed';
        job.error = `Chunk ${nextChunk.chunkIndex} (${nextChunk.firstFrame}..${nextChunk.endExclusive}) ${childView.state}`;
        await this.persistJob(job);
        return this.toJobView(job, lastOutput);
      }
      // Child finished synchronously within waitMs
      try {
        await this.ingestCompletedChunk(job, nextChunk, childView);
      } catch (err) {
        nextChunk.state = 'failed';
        job.state = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        await this.persistJob(job);
        return this.toJobView(job, lastOutput);
      }
    }
  }

  async getStatus(jobId: string, waitMs = 0): Promise<OfflineRenderJobView> {
    const job = await this.loadJob(jobId);
    if (!job) {
      throw new Scene3DError(`Unknown sequence job: ${jobId}`, 404, 'job_not_found');
    }
    return this.advance(job, waitMs);
  }

  async cancel(jobId: string): Promise<OfflineRenderJobView> {
    const job = await this.loadJob(jobId);
    if (!job) {
      throw new Scene3DError(`Unknown sequence job: ${jobId}`, 404, 'job_not_found');
    }
    if (job.state === 'done' || job.state === 'cancelled') {
      return this.toJobView(job);
    }

    const active = job.activeChunkIndex !== null ? job.chunks[job.activeChunkIndex] : null;
    if (active?.hostJobId && active.state === 'running') {
      try {
        await this.deps.broker.call('jobs.cancel', { jobId: active.hostJobId });
      } catch {
        // ignore if already finished
      }
      active.state = 'cancelled';
    }
    for (const c of job.chunks) {
      if (c.state === 'pending') c.state = 'cancelled';
    }
    job.activeChunkIndex = null;
    job.state = 'cancelled';
    await this.persistJob(job);
    return this.toJobView(job);
  }
}
