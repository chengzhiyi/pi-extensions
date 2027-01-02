/**
 * Deterministic frame-sequence chunking, field-level delta compression, and content-addressed
 * renderKey computation for `@chengzhiyi/pi-3d` offline Blender sequence jobs.
 *
 * Keeps TS-side `evaluateSceneAt` as the single source of truth (matching Three.js preview
 * interpolation 1:1) while splitting static scene data from per-chunk dynamic frame deltas so
 * every workspace JSON payload stays strictly within the 4 MiB broker ceiling.
 */
import { createHash } from 'node:crypto';
import {
  computeSourceTimeForFrame,
  validateFrameRange,
  validateIntegerFps,
  type FrameRange,
} from '@chengzhiyi/pi-web-protocol';
import {
  evaluateClipTracksAt,
  evaluateGlbClipTime,
  evaluateSceneAt,
  type EvaluatedClipWeight,
  type EvaluatedObjectTransform,
  type EvaluatedSceneFrame,
} from '../contract/timeline.ts';
import { Scene3DError, type Scene3DDocument } from '../contract/types.ts';
import type { BlenderEvaluatedClipState, BlenderEvaluatedFramePayload } from './backend.ts';

export const BLENDER_STATIC_SCENE_SCHEMA = 'pi3d-blender-static/v1' as const;
export const BLENDER_CHUNK_SCHEMA = 'pi3d-blender-chunk/v1' as const;
export const BLENDER_BRIDGE_CONTRACT_VERSION = '2027-01-02-p0-v1';

export const DEFAULT_CHUNK_TARGET_BYTES = 3 * 1024 * 1024; // 3 MiB soft target
export const MAX_CHUNK_JSON_BYTES = 4 * 1024 * 1024; // 4 MiB hard host ceiling
export const MAX_BLENDER_CHUNK_FRAMES = 7200;

export interface BlenderStaticScenePayload {
  schema: typeof BLENDER_STATIC_SCENE_SCHEMA;
  version: 1;
  workspacePath: string | null;
  scene: Scene3DDocument;
}

export interface BlenderObjectDelta {
  position?: [number, number, number];
  rotation?: [number, number, number];
  scale?: [number, number, number];
  opacity?: number;
}

export interface BlenderFrameDelta {
  frame: number;
  time: number;
  frameTime?: number;
  camera?: EvaluatedSceneFrame['camera'];
  objects?: Record<string, BlenderObjectDelta>;
  subNodes?: Record<string, EvaluatedObjectTransform | null>;
  morphWeights?: Record<string, number | null>;
  visibilityOverrides?: Record<string, boolean | null>;
  lightIntensities?: Record<string, number | null>;
  glbClips?: BlenderEvaluatedClipState[];
}

export interface BlenderChunkDescriptor {
  schema: typeof BLENDER_CHUNK_SCHEMA;
  version: 1;
  chunkIndex: number;
  firstFrame: number;
  endExclusive: number;
  fps: number;
  sourceStartSec: number;
  renderKey: string;
  staticSceneSha256: string;
  baseFrame: BlenderEvaluatedFramePayload;
  deltas: BlenderFrameDelta[];
}

export interface PlannedChunkSummary {
  chunkIndex: number;
  firstFrame: number;
  endExclusive: number;
  frameCount: number;
  estimatedBytes: number;
}

export interface SequenceRenderKeyInput {
  scene: Scene3DDocument;
  assetDigests?: Record<string, string>;
  shotId: string;
  fps: number;
  sourceStartSec: number;
  width: number;
  height: number;
  engine: 'cycles' | 'eevee';
  samples: number;
  denoise: boolean;
  device: string;
  transparent: boolean;
  colorSpace?: 'srgb' | 'bt709';
  viewTransform?: string;
  engineVersion?: string | null;
  bridgeVersion?: string;
  seed?: number;
  simulationCacheDigest?: string | null;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys
    .filter((k) => rec[k] !== undefined)
    .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`)
    .join(',')}}`;
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function resolveViewTransformForScene(scene: Scene3DDocument): string {
  const tm = (scene.environment?.toneMapping ?? 'aces').toLowerCase();
  if (tm === 'none') return 'Standard';
  if (tm === 'neutral') return 'Khronos PBR Neutral';
  return 'AgX';
}

export function computeSequenceRenderKey(input: SequenceRenderKeyInput): string {
  const sortedAssets: Record<string, string> = {};
  if (input.assetDigests) {
    for (const k of Object.keys(input.assetDigests).sort()) {
      sortedAssets[k] = input.assetDigests[k]!;
    }
  }
  const canonical = stableStringify({
    v: 1,
    scene: input.scene,
    assetDigests: sortedAssets,
    shotId: input.shotId,
    fps: validateIntegerFps(input.fps),
    sourceStartSec: Number(input.sourceStartSec.toFixed(6)),
    width: input.width,
    height: input.height,
    engine: input.engine,
    samples: input.samples,
    denoise: input.denoise,
    device: input.device,
    transparent: input.transparent,
    colorSpace: input.colorSpace ?? 'srgb',
    viewTransform: input.viewTransform ?? resolveViewTransformForScene(input.scene),
    engineVersion: input.engineVersion ?? null,
    bridgeVersion: input.bridgeVersion ?? BLENDER_BRIDGE_CONTRACT_VERSION,
    seed: input.seed ?? input.scene.render?.stopMotion?.seed ?? 0,
    simulationCacheDigest: input.simulationCacheDigest ?? null,
  });
  return sha256Hex(canonical);
}

export function computeFrameKey(renderKey: string, globalFrame: number): string {
  return sha256Hex(`${renderKey}:frame:${globalFrame}`);
}

export function buildStaticScenePayload(
  scene: Scene3DDocument,
  workspacePath: string | null = null,
): { payload: BlenderStaticScenePayload; jsonText: string; bytes: number; sha256: string } {
  const payload: BlenderStaticScenePayload = {
    schema: BLENDER_STATIC_SCENE_SCHEMA,
    version: 1,
    workspacePath,
    scene,
  };
  const jsonText = `${JSON.stringify(payload)}\n`;
  const bytes = Buffer.byteLength(jsonText, 'utf8');
  if (bytes > MAX_CHUNK_JSON_BYTES) {
    throw new Scene3DError(
      `Static scene payload (${bytes} bytes) exceeds 4 MiB (${MAX_CHUNK_JSON_BYTES} bytes) host limit` +
        `${workspacePath ? ` for "${workspacePath}"` : ''}. ` +
        `Move inline data URIs or heavy mesh geometry into external .glb/texture workspace assets and retry.`,
      413,
      'too_large',
    );
  }
  return { payload, jsonText, bytes, sha256: sha256Hex(jsonText) };
}

export function evaluateBlenderFrameAt(scene: Scene3DDocument, time: number): BlenderEvaluatedFramePayload {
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
}

function vec3Equal(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2];
}

function shallowEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

export function diffEvaluatedFrames(
  prev: BlenderEvaluatedFramePayload,
  curr: BlenderEvaluatedFramePayload,
  globalFrame: number,
): BlenderFrameDelta {
  const delta: BlenderFrameDelta = {
    frame: globalFrame,
    time: curr.time,
    ...(curr.frame.time !== curr.time ? { frameTime: curr.frame.time } : {}),
  };

  if (!shallowEqualJson(prev.frame.camera, curr.frame.camera)) {
    delta.camera = curr.frame.camera;
  }

  // Object transforms / opacity
  const objDiff: Record<string, BlenderObjectDelta> = {};
  let hasObjDiff = false;
  for (const [oid, cObj] of Object.entries(curr.frame.objects)) {
    const pObj = prev.frame.objects[oid];
    if (!pObj) {
      objDiff[oid] = {
        position: cObj.position,
        rotation: cObj.rotation,
        scale: cObj.scale,
        ...(cObj.opacity !== undefined ? { opacity: cObj.opacity } : {}),
      };
      hasObjDiff = true;
      continue;
    }
    const d: BlenderObjectDelta = {};
    let changed = false;
    if (!vec3Equal(pObj.position, cObj.position)) {
      d.position = cObj.position;
      changed = true;
    }
    if (!vec3Equal(pObj.rotation, cObj.rotation)) {
      d.rotation = cObj.rotation;
      changed = true;
    }
    if (!vec3Equal(pObj.scale, cObj.scale)) {
      d.scale = cObj.scale;
      changed = true;
    }
    if (pObj.opacity !== cObj.opacity) {
      d.opacity = cObj.opacity;
      changed = true;
    }
    if (changed) {
      objDiff[oid] = d;
      hasObjDiff = true;
    }
  }
  if (hasObjDiff) delta.objects = objDiff;

  // Sub-nodes (flat map keyed by "<objectId>::<subNodeName>")
  const prevSub = prev.frame.subNodes ?? {};
  const currSub = curr.frame.subNodes ?? {};
  if (!shallowEqualJson(prevSub, currSub)) {
    const subDiff: Record<string, EvaluatedObjectTransform | null> = {};
    for (const key of new Set([...Object.keys(prevSub), ...Object.keys(currSub)])) {
      if (!(key in currSub)) {
        subDiff[key] = null;
      } else if (!shallowEqualJson(prevSub[key], currSub[key])) {
        subDiff[key] = currSub[key]!;
      }
    }
    if (Object.keys(subDiff).length > 0) delta.subNodes = subDiff;
  }

  // Morph weights
  const prevMorph = prev.frame.morphWeights ?? {};
  const currMorph = curr.frame.morphWeights ?? {};
  if (!shallowEqualJson(prevMorph, currMorph)) {
    const mDiff: Record<string, number | null> = {};
    for (const k of new Set([...Object.keys(prevMorph), ...Object.keys(currMorph)])) {
      if (!(k in currMorph)) mDiff[k] = null;
      else if (prevMorph[k] !== currMorph[k]) mDiff[k] = currMorph[k]!;
    }
    if (Object.keys(mDiff).length > 0) delta.morphWeights = mDiff;
  }

  // Visibility overrides
  const prevVis = prev.frame.visibilityOverrides ?? {};
  const currVis = curr.frame.visibilityOverrides ?? {};
  if (!shallowEqualJson(prevVis, currVis)) {
    const vDiff: Record<string, boolean | null> = {};
    for (const k of new Set([...Object.keys(prevVis), ...Object.keys(currVis)])) {
      if (!(k in currVis)) vDiff[k] = null;
      else if (prevVis[k] !== currVis[k]) vDiff[k] = currVis[k]!;
    }
    if (Object.keys(vDiff).length > 0) delta.visibilityOverrides = vDiff;
  }

  // Light intensities
  const prevLights = prev.frame.lightIntensities ?? {};
  const currLights = curr.frame.lightIntensities ?? {};
  if (!shallowEqualJson(prevLights, currLights)) {
    const lDiff: Record<string, number | null> = {};
    for (const k of new Set([...Object.keys(prevLights), ...Object.keys(currLights)])) {
      if (!(k in currLights)) lDiff[k] = null;
      else if (prevLights[k] !== currLights[k]) lDiff[k] = currLights[k]!;
    }
    if (Object.keys(lDiff).length > 0) delta.lightIntensities = lDiff;
  }

  // GLB clip states
  if (!shallowEqualJson(prev.glbClips, curr.glbClips)) {
    delta.glbClips = curr.glbClips;
  }

  return delta;
}

export function expandChunkFrames(chunk: BlenderChunkDescriptor): BlenderEvaluatedFramePayload[] {
  const frames: BlenderEvaluatedFramePayload[] = [];
  let current: BlenderEvaluatedFramePayload = structuredClone(chunk.baseFrame);
  frames.push(structuredClone(current));

  for (const delta of chunk.deltas) {
    const clonedFrame: EvaluatedSceneFrame = structuredClone(current.frame);
    clonedFrame.time = delta.frameTime ?? delta.time;
    if (delta.camera) {
      clonedFrame.camera = structuredClone(delta.camera);
    }
    const next: BlenderEvaluatedFramePayload = {
      time: delta.time,
      frame: clonedFrame,
      glbClips: delta.glbClips ? structuredClone(delta.glbClips) : structuredClone(current.glbClips),
    };

    if (delta.objects) {
      for (const [oid, od] of Object.entries(delta.objects)) {
        const curObj = next.frame.objects[oid] ?? {
          position: [0, 0, 0] as [number, number, number],
          rotation: [0, 0, 0] as [number, number, number],
          scale: [1, 1, 1] as [number, number, number],
          opacity: 1,
        };
        next.frame.objects[oid] = {
          position: od.position ? ([...od.position] as [number, number, number]) : curObj.position,
          rotation: od.rotation ? ([...od.rotation] as [number, number, number]) : curObj.rotation,
          scale: od.scale ? ([...od.scale] as [number, number, number]) : curObj.scale,
          opacity: od.opacity !== undefined ? od.opacity : curObj.opacity,
        };
      }
    }

    if (delta.subNodes) {
      for (const [key, val] of Object.entries(delta.subNodes)) {
        if (val === null) delete next.frame.subNodes[key];
        else next.frame.subNodes[key] = structuredClone(val);
      }
    }

    if (delta.morphWeights) {
      for (const [k, v] of Object.entries(delta.morphWeights)) {
        if (v === null) delete next.frame.morphWeights[k];
        else next.frame.morphWeights[k] = v;
      }
    }

    if (delta.visibilityOverrides) {
      for (const [k, v] of Object.entries(delta.visibilityOverrides)) {
        if (v === null) delete next.frame.visibilityOverrides[k];
        else next.frame.visibilityOverrides[k] = v;
      }
    }

    if (delta.lightIntensities) {
      for (const [k, v] of Object.entries(delta.lightIntensities)) {
        if (v === null) delete next.frame.lightIntensities[k];
        else next.frame.lightIntensities[k] = v;
      }
    }

    frames.push(next);
    current = next;
  }

  return frames;
}

export interface BuildChunkStreamOptions {
  scene: Scene3DDocument;
  frameRange: FrameRange;
  fps: number;
  sourceStartSec?: number;
  renderKey: string;
  staticSceneSha256: string;
  targetChunkBytes?: number;
  maxChunkBytes?: number;
  maxFramesPerChunk?: number;
}

/**
 * Lazily generate chunk descriptors one-by-one without ever materializing a full-film
 * evaluated-frame snapshot array in memory.
 */
export function* iterateSequenceChunks(options: BuildChunkStreamOptions): Generator<{
  chunk: BlenderChunkDescriptor;
  jsonText: string;
  bytes: number;
}> {
  const safeFps = validateIntegerFps(options.fps);
  const range = validateFrameRange(options.frameRange);
  const sourceStartSec = options.sourceStartSec ?? 0;
  const maxBytes = Math.min(options.maxChunkBytes ?? MAX_CHUNK_JSON_BYTES, MAX_CHUNK_JSON_BYTES);
  const targetBytes = Math.min(options.targetChunkBytes ?? DEFAULT_CHUNK_TARGET_BYTES, maxBytes);
  const maxFrames = Math.max(1, Math.min(options.maxFramesPerChunk ?? MAX_BLENDER_CHUNK_FRAMES, MAX_BLENDER_CHUNK_FRAMES));

  let cursor = range.firstFrame;
  let chunkIndex = 0;

  while (cursor < range.endExclusive) {
    const chunkFirst = cursor;
    const baseTime = computeSourceTimeForFrame(sourceStartSec, chunkFirst - range.firstFrame, safeFps);
    const baseFrame = evaluateBlenderFrameAt(options.scene, baseTime);

    const chunk: BlenderChunkDescriptor = {
      schema: BLENDER_CHUNK_SCHEMA,
      version: 1,
      chunkIndex,
      firstFrame: chunkFirst,
      endExclusive: chunkFirst + 1,
      fps: safeFps,
      sourceStartSec,
      renderKey: options.renderKey,
      staticSceneSha256: options.staticSceneSha256,
      baseFrame,
      deltas: [],
    };

    const baseJson = `${JSON.stringify(chunk)}\n`;
    const baseBytes = Buffer.byteLength(baseJson, 'utf8');
    if (baseBytes > maxBytes) {
      throw new Scene3DError(
        `Single frame ${chunkFirst} payload (${baseBytes} bytes) exceeds 4 MiB (${maxBytes} bytes) limit. ` +
          `Reduce per-frame object/subNode/morph count or split the scene into smaller shots/layers.`,
        413,
        'too_large',
      );
    }

    let runningBytes = baseBytes;
    let prevFrame = baseFrame;
    cursor = chunkFirst + 1;

    while (cursor < range.endExclusive && cursor - chunkFirst < maxFrames) {
      const nextTime = computeSourceTimeForFrame(sourceStartSec, cursor - range.firstFrame, safeFps);
      const nextEval = evaluateBlenderFrameAt(options.scene, nextTime);
      const delta = diffEvaluatedFrames(prevFrame, nextEval, cursor);
      const deltaBytes = Buffer.byteLength(JSON.stringify(delta), 'utf8') + 1; // +1 for comma

      if (runningBytes + deltaBytes > targetBytes) {
        break;
      }

      chunk.deltas.push(delta);
      chunk.endExclusive = cursor + 1;
      runningBytes += deltaBytes;
      prevFrame = nextEval;
      cursor++;
    }

    let jsonText = `${JSON.stringify(chunk)}\n`;
    let bytes = Buffer.byteLength(jsonText, 'utf8');
    // Safety trim if exact serialization slightly exceeded maxBytes
    while (bytes > maxBytes && chunk.deltas.length > 0) {
      chunk.deltas.pop();
      chunk.endExclusive--;
      cursor--;
      jsonText = `${JSON.stringify(chunk)}\n`;
      bytes = Buffer.byteLength(jsonText, 'utf8');
    }
    if (bytes > maxBytes) {
      throw new Scene3DError(
        `Single frame ${chunkFirst} payload (${bytes} bytes) exceeds 4 MiB (${maxBytes} bytes) limit. ` +
          `Reduce per-frame animated properties or split the scene into smaller layers.`,
        413,
        'too_large',
      );
    }

    yield { chunk, jsonText, bytes };
    chunkIndex++;
  }
}

export function planSequenceChunks(options: BuildChunkStreamOptions): PlannedChunkSummary[] {
  const summaries: PlannedChunkSummary[] = [];
  for (const item of iterateSequenceChunks(options)) {
    summaries.push({
      chunkIndex: item.chunk.chunkIndex,
      firstFrame: item.chunk.firstFrame,
      endExclusive: item.chunk.endExclusive,
      frameCount: item.chunk.endExclusive - item.chunk.firstFrame,
      estimatedBytes: item.bytes,
    });
  }
  return summaries;
}
