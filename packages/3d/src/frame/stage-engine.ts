/**
 * Three.js interactive 3D stage engine for `@chengzhiyi/pi-3d`.
 * - 100% offline (procedural RoomEnvironment PBR reflections + canvas-textured 3D badges + local GLB parsing)
 * - OrbitControls for mouse camera positioning & TransformControls Gizmo for direct object manipulation
 * - Deterministic frame rendering for 2K/4K PNG export & WebCodecs MP4/WebM export for `@chengzhiyi/pi-video`
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { RGBELoader } from 'three/examples/jsm/loaders/RGBELoader.js';
import { Muxer as Mp4Muxer, ArrayBufferTarget as Mp4ArrayBufferTarget } from 'mp4-muxer';
import { Muxer as WebmMuxer, ArrayBufferTarget as WebmArrayBufferTarget } from 'webm-muxer';
import { encodeWorkspaceAssetUrl, resolveSceneAssetCandidates } from '../contract/paths.ts';
import {
  evaluatePartitionVisibility,
  expandInstanceGroup,
} from '../contract/instancing.ts';
import {
  applyWorldDeltaQuatToLocalEuler,
  computeConstraintWeight,
  getOrComputeSpringTrajectory,
  sampleSpringTrajectory,
  solveLookAtEuler,
  solveTwoBoneIk,
  vec3Add,
  type Quat,
  type SpringSampleInput,
} from '../contract/rig.ts';
import {
  applyEasing,
  evaluateClipTracksAt,
  evaluateGlbClipTime,
  evaluateSceneAt,
  evaluateSceneBaseAt,
  type EvaluatedSceneFrame,
} from '../contract/timeline.ts';
import type {
  EnvironmentPreset,
  RenderQualityPreset,
  RenderSupersample,
  Scene3DDocument,
  Scene3DGlbMeta,
  Scene3DGlbMorphTargetInfo,
  Scene3DGlbSubNodeInfo,
  Scene3DInteraction,
  Scene3DLight,
  Scene3DObject,
  ToneMappingMode,
  Vec3,
} from '../contract/types.ts';
import {
  DisplaySurfaceRuntime,
  screenPixelToDisplayLocal,
  type AttachedDisplayActor,
} from './display-surface.ts';
import {
  applyMascotActingState,
  createMacFolderNode,
  createMacWindowNode,
  createMascotNode,
} from './narrative-primitives.ts';

export type GizmoMode = 'translate' | 'rotate' | 'scale';
export type CameraViewPreset = 'front' | 'top' | 'right' | 'iso' | 'reset';

export interface CameraAxesProjection {
  x: Vec3;
  y: Vec3;
  z: Vec3;
}

export interface AssetLoadStatus {
  path: string;
  kind: 'glb' | 'texture' | 'hdr';
  status: 'loading' | 'ready' | 'error';
  error?: string;
  objectId?: string;
}

export interface InstanceGroupRenderStat {
  groupId: string;
  prototypeId: string;
  partitionId?: string;
  instanceCount: number;
  visible: boolean;
  isInstancedMesh: boolean;
  transparent: boolean;
  opacity: number;
  depthWrite: boolean;
  renderOrder: number;
}

export interface PreparedLocalModel {
  blob: Blob;
  arrayBuffer: ArrayBuffer;
  fileName: string;
  name: string;
  position: Vec3;
  scale: Vec3;
  glbMeta?: Scene3DGlbMeta;
}

export interface StageEngineCallbacks {
  onSelectObject?: (targetId: string | null) => void;
  onCameraCommit?: (position: Vec3, target: Vec3, fov: number) => void;
  onCameraAxesChange?: (axes: CameraAxesProjection) => void;
  onObjectTransformCommit?: (objectId: string, position: Vec3, rotation: Vec3, scale: Vec3) => void;
  onSubNodeTransformCommit?: (objectId: string, subNodeName: string, position: Vec3, rotation: Vec3, scale: Vec3) => void;
  onGlbLoaded?: (objectId: string, meta: Scene3DGlbMeta) => void;
  onInteractionToggle?: (interactionId: string, active: boolean) => void;
  onHoverInteraction?: (interaction: { id: string; label: string; active: boolean } | null, clientX: number, clientY: number) => void;
  onDragStateChange?: (dragging: boolean) => void;
  onAssetStatusChange?: (statuses: AssetLoadStatus[]) => void;
  loadWorkspaceGlb?: (assetPath: string, sceneWorkspacePath?: string | null) => Promise<ArrayBuffer>;
  loadWorkspaceAsset?: (assetPath: string, sceneWorkspacePath?: string | null) => Promise<ArrayBuffer>;
  /** Optional same-origin URL prefix for streaming workspace assets directly. */
  workspaceAssetBase?: string | null;
  /** Optional workspace path of the opened `.pi3d` scene for relative `./` and `../` resolution. */
  sceneWorkspacePath?: string | null;
  /** Set `false` for headless deterministic frame-by-frame callers to skip the live RAF loop. */
  autoStartLoop?: boolean;
}

export interface DeterministicRenderOptions {
  hideGrid?: boolean;
  transparent?: boolean;
  qualityPreset?: RenderQualityPreset;
  supersample?: RenderSupersample;
}

export interface VideoExportOptions {
  width: number;
  height: number;
  fps: number;
  duration: number;
  hideGrid?: boolean;
}

export interface VideoExportResult {
  blob: Blob;
  ext: 'mp4' | 'webm';
  width: number;
  height: number;
  fps: number;
  duration: number;
}

const ENV_EXPOSURE: Record<string, number> = {
  studio: 1.08,
  sunset: 1.15,
  night: 0.86,
  minimal: 1.02,
  dawn: 1.12,
};

function resolveToneMapping(mode?: ToneMappingMode): THREE.ToneMapping {
  switch (mode) {
    case 'agx':
      return THREE.AgXToneMapping;
    case 'neutral':
      return THREE.NeutralToneMapping;
    case 'none':
      return THREE.NoToneMapping;
    case 'aces':
    default:
      return THREE.ACESFilmicToneMapping;
  }
}

function toneMappingIndex(mode?: ToneMappingMode): number {
  switch (mode) {
    case 'none':
      return 0;
    case 'agx':
      return 2;
    case 'neutral':
      return 3;
    case 'aces':
    default:
      return 1;
  }
}

function inferImageMime(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/png';
}

/**
 * Lightweight 100% offline procedural IBL light-box generator tailored per mood preset.
 * Produces distinct PMREM reflections & ambient light color temperature for each preset.
 */
function createMoodEnvironment(preset: EnvironmentPreset): THREE.Scene {
  const envScene = new THREE.Scene();

  const makeBox = (
    w: number,
    h: number,
    d: number,
    pos: Vec3,
    color: string,
    intensity = 1,
    backSide = false,
  ) => {
    const geo = new THREE.BoxGeometry(w, h, d);
    const col = new THREE.Color(color).multiplyScalar(intensity);
    const mat = new THREE.MeshBasicMaterial({
      color: col,
      side: backSide ? THREE.BackSide : THREE.FrontSide,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(...pos);
    envScene.add(mesh);
  };

  if (preset === 'night') {
    makeBox(30, 20, 30, [0, 5, 0], '#0b1228', 0.8, true);
    makeBox(14, 0.4, 14, [0, 11, 0], '#94a3b8', 1.2);
    makeBox(0.4, 7, 10, [-10, 4.5, 3], '#22d3ee', 2.8);
    makeBox(0.4, 6, 9, [10, 3.8, -3], '#8b5cf6', 2.4);
    makeBox(8, 3.5, 0.4, [0, 2.5, -11], '#38bdf8', 1.6);
    makeBox(26, 0.4, 26, [0, -4.5, 0], '#090e1c', 0.6);
  } else if (preset === 'sunset') {
    makeBox(30, 20, 30, [0, 5, 0], '#312042', 1.0, true);
    makeBox(12, 0.4, 12, [0, 12, 0], '#4338ca', 1.1);
    makeBox(0.4, 6.5, 12, [-10.5, 3.2, 4], '#fde68a', 4.2);
    makeBox(12, 4.5, 0.4, [2, 2.2, -10.5], '#fb923c', 3.4);
    makeBox(0.4, 5.5, 10, [10.5, 3.0, 2], '#f43f5e', 2.3);
    makeBox(26, 0.4, 26, [0, -4.5, 0], '#3d222a', 0.85);
  } else if (preset === 'dawn') {
    makeBox(30, 20, 30, [0, 5, 0], '#7c93b8', 1.05, true);
    makeBox(16, 0.4, 16, [0, 12, 0], '#bae6fd', 2.1);
    makeBox(0.4, 6, 12, [-10.5, 3.0, 3], '#fed7aa', 3.1);
    makeBox(11, 4.5, 0.4, [-2, 2.6, -10.5], '#fda4af', 2.5);
    makeBox(0.4, 5.5, 10, [10.5, 4.5, -2], '#e0f2fe', 1.9);
    makeBox(26, 0.4, 26, [0, -4.5, 0], '#cbd5e1', 0.9);
  } else if (preset === 'minimal') {
    makeBox(30, 20, 30, [0, 5, 0], '#f1f5f9', 1.15, true);
    makeBox(18, 0.4, 18, [0, 12, 0], '#ffffff', 1.9);
    makeBox(0.4, 8, 12, [-11, 4, 2], '#ffffff', 1.6);
    makeBox(0.4, 8, 12, [11, 4, -2], '#f8fafc', 1.4);
    makeBox(26, 0.4, 26, [0, -4.5, 0], '#e2e8f0', 1.0);
  } else {
    // studio: crisp neutral softboxes with subtle warm/cool rim contrast
    makeBox(30, 20, 30, [0, 5, 0], '#2c3340', 1.0, true);
    makeBox(14, 0.4, 14, [0, 11.5, 0], '#ffffff', 2.6);
    makeBox(0.4, 7.5, 11, [-10.5, 4.8, 3.5], '#e6f0ff', 2.4);
    makeBox(0.4, 6.5, 10, [10.5, 4.0, -2.5], '#fff4e6', 1.9);
    makeBox(9, 4.5, 0.4, [0, 5.5, 10.5], '#f8fafc', 1.5);
    makeBox(26, 0.4, 26, [0, -4.5, 0], '#1e2430', 0.75);
  }

  return envScene;
}

function disposeSceneMeshes(scene: THREE.Scene) {
  scene.traverse((child) => {
    if ((child as THREE.Mesh).isMesh) {
      const m = child as THREE.Mesh;
      m.geometry?.dispose();
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      for (const mat of mats) mat?.dispose();
    }
  });
}

const DEPTH_PACK_VERT = /* glsl */ `
#include <common>
#include <morphtarget_pars_vertex>
#include <skinning_pars_vertex>
varying float vViewZ;
void main() {
  #include <begin_vertex>
  #include <morphtarget_vertex>
  #include <skinbase_vertex>
  #include <skinning_vertex>
  #include <project_vertex>
  vViewZ = -mvPosition.z;
}
`;

const DEPTH_PACK_FRAG = /* glsl */ `
uniform float uNear;
uniform float uFar;
varying float vViewZ;
void main() {
  float d = clamp((vViewZ - uNear) / max(0.001, uFar - uNear), 0.0, 1.0);
  float scaled = floor(d * 65535.0 + 0.5);
  float hi = floor(scaled / 256.0);
  float lo = scaled - hi * 256.0;
  gl_FragColor = vec4(hi / 255.0, lo / 255.0, 1.0, 1.0);
}
`;

const POST_COMPOSITE_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const POST_COMPOSITE_FRAG = /* glsl */ `
precision highp float;
uniform sampler2D tColor;
uniform sampler2D tDepth;
uniform vec2 uResolution;
uniform float uNear;
uniform float uFar;
uniform float uAoEnabled;
uniform float uAoIntensity;
uniform float uAoRadius;
uniform float uDofEnabled;
uniform float uFocusDistance;
uniform float uAperture;
uniform float uBloomEnabled;
uniform float uBloomThreshold;
uniform float uBloomStrength;
uniform float uBloomRadius;
uniform float uVignette;
uniform float uExposure;
uniform float uSubtitleScrim;
uniform float uDither;
uniform int uToneMapping;
varying vec2 vUv;

vec2 readDepth(vec2 uv) {
  vec4 raw = texture2D(tDepth, clamp(uv, vec2(0.001), vec2(0.999)));
  float dNorm = (raw.r * 255.0 * 256.0 + raw.g * 255.0) / 65535.0;
  float viewDepth = uNear + dNorm * (uFar - uNear);
  return vec2(viewDepth, raw.b > 0.5 ? 1.0 : 0.0);
}

float ign(vec2 px) {
  return fract(52.9829189 * fract(dot(px, vec2(0.06711056, 0.00583715))));
}

vec3 toneMapACES(vec3 x) {
  x *= 0.6;
  const float a = 2.51;
  const float b = 0.03;
  const float c = 2.43;
  const float d = 0.59;
  const float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

vec3 toneMapNeutral(vec3 color) {
  const float startCompression = 0.8 - 0.04;
  const float desaturation = 0.15;
  float x = min(color.r, min(color.g, color.b));
  float offset = x < 0.08 ? x - 6.25 * x * x : 0.04;
  color -= offset;
  float peak = max(color.r, max(color.g, color.b));
  if (peak < startCompression) return clamp(color, 0.0, 1.0);
  const float d = 1.0 - startCompression;
  float newPeak = 1.0 - d * d / (peak + d - startCompression);
  color *= newPeak / peak;
  float g = 1.0 - 1.0 / (desaturation * (peak - newPeak) + 1.0);
  return clamp(mix(color, vec3(newPeak), g), 0.0, 1.0);
}

vec3 toneMapAgX(vec3 col) {
  mat3 agxMat = mat3(
    0.84247906, 0.04232824, 0.04237565,
    0.07843360, 0.87846864, 0.07843360,
    0.07922375, 0.07916613, 0.87914297
  );
  mat3 agxInv = mat3(
    1.19687900, -0.05289685, -0.05297163,
    -0.09802088, 1.15190313, -0.09804345,
    -0.09902975, -0.09896118, 1.15107367
  );
  vec3 v = max(agxMat * max(col, vec3(0.0)), vec3(1e-6));
  v = clamp((log2(v) + 12.47393) / 16.5, 0.0, 1.0);
  vec3 v2 = v * v;
  vec3 v4 = v2 * v2;
  v = 15.5 * v4 * v2 - 40.14 * v4 * v + 31.96 * v4 - 6.868 * v2 * v + 0.4298 * v2 + 0.1191 * v - 0.00232;
  v = clamp(agxInv * v, 0.0, 1.0);
  return pow(max(v, vec3(0.0)), vec3(2.2));
}

vec3 linearToSRGB(vec3 lin) {
  vec3 clamped = clamp(lin, 0.0, 1.0);
  vec3 lo = clamped * 12.92;
  vec3 hi = 1.055 * pow(clamped, vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), clamped));
}

void main() {
  vec4 centerSample = texture2D(tColor, vUv);
  vec3 color = centerSample.rgb;
  float alpha = centerSample.a;
  vec2 depthInfo = readDepth(vUv);
  float centerDepth = depthInfo.x;
  float isGeo = depthInfo.y;
  vec2 invRes = 1.0 / max(uResolution, vec2(1.0));
  float baseAngle = ign(gl_FragCoord.xy) * 6.2831853;

  // 1. Bilateral golden-angle Depth of Field
  if (uDofEnabled > 0.5 && uAperture > 0.0001) {
    float centerCoc = clamp(abs(centerDepth - uFocusDistance) * uAperture * 8.0 / max(centerDepth, 0.25), 0.0, 1.0);
    if (centerCoc > 0.01) {
      float maxRadiusPx = centerCoc * 14.0;
      vec3 accum = color;
      float weightSum = 1.0;
      for (int i = 0; i < 16; i++) {
        float fi = float(i);
        float r = sqrt((fi + 0.5) / 16.0) * maxRadiusPx;
        float ang = fi * 2.39996323 + baseAngle;
        vec2 suv = clamp(vUv + vec2(cos(ang), sin(ang)) * r * invRes, vec2(0.001), vec2(0.999));
        vec2 sd = readDepth(suv);
        float tapCoc = clamp(abs(sd.x - uFocusDistance) * uAperture * 8.0 / max(sd.x, 0.25), 0.0, 1.0);
        float depthWeight = 1.0 / (1.0 + abs(sd.x - centerDepth) * 1.4);
        float fgGuard = (sd.x < centerDepth - 0.15) ? tapCoc : 1.0;
        float w = mix(0.25, 1.0, depthWeight) * clamp(fgGuard, 0.15, 1.0);
        accum += texture2D(tColor, suv).rgb * w;
        weightSum += w;
      }
      color = accum / max(weightSum, 0.001);
    }
  }

  // 2. 16-pair slope-canceling Contact AO (geometry pixels only; sky/background untouched)
  if (uAoEnabled > 0.5 && uAoIntensity > 0.001 && isGeo > 0.5) {
    float radPx = clamp((uAoRadius * 160.0) / max(centerDepth, 0.35), 2.0, 34.0);
    float occ = 0.0;
    for (int i = 0; i < 16; i++) {
      float fi = float(i);
      float r = sqrt((fi + 0.5) / 16.0) * radPx;
      float ang = fi * 2.39996323 + baseAngle;
      vec2 off = vec2(cos(ang), sin(ang)) * r * invRes;
      vec2 d1 = readDepth(vUv + off);
      vec2 d2 = readDepth(vUv - off);
      float diff1 = centerDepth - d1.x;
      float diff2 = centerDepth - d2.x;
      float w1 = d1.y * smoothstep(uAoRadius * 2.0, 0.0, abs(diff1));
      float w2 = d2.y * smoothstep(uAoRadius * 2.0, 0.0, abs(diff2));
      // Opposite-side sum cancels linear surface slope while preserving concave corners & contacts
      float concavity = max(0.0, (diff1 * w1 + diff2 * w2) - 0.015 * uAoRadius);
      occ += clamp(concavity / max(0.05, uAoRadius * 0.6), 0.0, 1.0);
    }
    float ao = 1.0 - clamp((occ / 16.0) * uAoIntensity, 0.0, 0.82);
    color *= ao;
  }

  // 3. Threshold Bloom
  if (uBloomEnabled > 0.5 && uBloomStrength > 0.001) {
    float bRadPx = clamp(uBloomRadius * 24.0, 2.0, 48.0);
    vec3 bloomAccum = vec3(0.0);
    float bWeightSum = 0.0;
    for (int i = 0; i < 12; i++) {
      float fi = float(i);
      float ring = (i < 6) ? 0.45 : 1.0;
      float ang = (fi * 1.04719755) + baseAngle * 0.5 + (i >= 6 ? 0.5235987 : 0.0);
      vec2 suv = clamp(vUv + vec2(cos(ang), sin(ang)) * (bRadPx * ring) * invRes, vec2(0.001), vec2(0.999));
      vec3 tap = texture2D(tColor, suv).rgb;
      float luma = dot(tap, vec3(0.2126, 0.7152, 0.0722));
      float contrib = max(0.0, luma - uBloomThreshold) / max(luma, 0.001);
      float w = (i < 6) ? 1.0 : 0.55;
      bloomAccum += tap * contrib * w;
      bWeightSum += w;
    }
    color += (bloomAccum / max(bWeightSum, 0.001)) * uBloomStrength;
  }

  // 4. Exposure, Vignette, Tone Mapping & sRGB encoding
  if (uToneMapping != 0 || isGeo > 0.5) {
    color *= uExposure;
  }
  if (uVignette > 0.001 && alpha > 0.001) {
    float dist = length((vUv - 0.5) * 2.0);
    float vig = 1.0 - uVignette * smoothstep(0.4, 1.25, dist);
    color *= vig;
  }

  if (uToneMapping == 1) {
    color = toneMapACES(color);
  } else if (uToneMapping == 2) {
    color = toneMapAgX(color);
  } else if (uToneMapping == 3) {
    color = toneMapNeutral(color);
  } else {
    color = clamp(color, 0.0, 1.0);
  }

  vec3 srgb = linearToSRGB(color);

  // Optional bottom subtitle legibility scrim
  if (uSubtitleScrim > 0.001 && alpha > 0.001) {
    float scrimMask = smoothstep(0.28, 0.0, vUv.y);
    srgb *= (1.0 - uSubtitleScrim * 0.72 * scrimMask);
  }

  // Subtle deterministic triangular-PDF de-banding dither (disabled when toneMapping == none)
  if (uDither > 0.5 && uToneMapping != 0 && alpha > 0.001) {
    float n1 = ign(gl_FragCoord.xy);
    float n2 = ign(gl_FragCoord.xy + vec2(17.0, 31.0));
    srgb = clamp(srgb + (n1 + n2 - 1.0) / 255.0, 0.0, 1.0);
  }

  gl_FragColor = vec4(srgb, alpha);
}
`;

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

interface SubNodeRest {
  node: THREE.Object3D;
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  visible: boolean;
}

interface GlbRuntime {
  objectId: string;
  root: THREE.Object3D;
  mixer: THREE.AnimationMixer | null;
  clips: THREE.AnimationClip[];
  clipDurations: Record<string, number>;
  clipActions: Map<string, THREE.AnimationAction>;
  activeClipName: string | null;
  activeAction: THREE.AnimationAction | null;
  subNodes: Map<string, SubNodeRest>;
  morphMeshes: Map<string, THREE.Mesh>;
  meta: Scene3DGlbMeta;
}

interface CameraTransition {
  startPos: THREE.Vector3;
  startTarget: THREE.Vector3;
  startFov: number;
  endPos: THREE.Vector3;
  endTarget: THREE.Vector3;
  endFov: number;
  elapsed: number;
  duration: number;
}

function splitTargetId(targetId: string): { objectId: string; subNodeName: string | null } {
  const idx = targetId.indexOf('::');
  if (idx <= 0) return { objectId: targetId, subNodeName: null };
  return { objectId: targetId.slice(0, idx), subNodeName: targetId.slice(idx + 2) || null };
}

function indexGlbNodes(
  root: THREE.Object3D,
  clips: THREE.AnimationClip[],
  objectId?: string,
): { subNodes: Map<string, SubNodeRest>; morphMeshes: Map<string, THREE.Mesh>; meta: Scene3DGlbMeta } {
  const subNodes = new Map<string, SubNodeRest>();
  const morphMeshes = new Map<string, THREE.Mesh>();
  const subNodeInfos: Scene3DGlbSubNodeInfo[] = [];
  const morphTargets: Scene3DGlbMorphTargetInfo[] = [];
  const usedNames = new Map<string, number>();
  const assignedNameByObj = new WeakMap<THREE.Object3D, string>();

  const allocateName = (raw: string): string => {
    const base = raw.trim().slice(0, 100);
    const prev = usedNames.get(base) ?? 0;
    usedNames.set(base, prev + 1);
    return prev === 0 ? base : `${base}#${prev + 1}`;
  };

  root.traverse((child) => {
    if (objectId) {
      child.userData.sceneObjectId = objectId;
    }
    if (child === root) return;
    const isMesh = Boolean((child as THREE.Mesh).isMesh);
    const isBone = Boolean((child as THREE.Bone).isBone);
    const rawName = (child.name || '').trim();
    if (!rawName && !isMesh && !isBone) return;
    const uniqueName = allocateName(
      rawName || (isBone ? `Bone_${subNodeInfos.length + 1}` : `Mesh_${subNodeInfos.length + 1}`),
    );
    assignedNameByObj.set(child, uniqueName);
    let parentName: string | null = null;
    let p = child.parent;
    while (p && p !== root) {
      const pn = assignedNameByObj.get(p);
      if (pn) {
        parentName = pn;
        break;
      }
      p = p.parent;
    }

    if (objectId) {
      child.userData.subNodeName = uniqueName;
      child.userData.subNodePath = `${objectId}::${uniqueName}`;
    }

    if (subNodeInfos.length < 300) {
      subNodeInfos.push({
        name: uniqueName,
        parentName,
        isMesh,
        ...(isBone ? { isBone: true } : {}),
      });
    }
    subNodes.set(uniqueName, {
      node: child,
      position: [child.position.x, child.position.y, child.position.z],
      rotation: [child.rotation.x, child.rotation.y, child.rotation.z],
      scale: [child.scale.x, child.scale.y, child.scale.z],
      visible: child.visible,
    });

    if (isMesh) {
      const mesh = child as THREE.Mesh;
      const dict = mesh.morphTargetDictionary;
      if (dict && mesh.morphTargetInfluences && Object.keys(dict).length > 0) {
        const names = Object.entries(dict)
          .sort((a, b) => a[1] - b[1])
          .map(([k]) => k)
          .slice(0, 128);
        if (names.length > 0) {
          morphMeshes.set(uniqueName, mesh);
          if (morphTargets.length < 64) {
            morphTargets.push({ meshName: uniqueName, names });
          }
        }
      }
    }
  });

  const animations = clips.slice(0, 64).map((clip, i) => ({
    name: (clip.name || '').trim() || `Animation_${i + 1}`,
    duration: round3(Math.max(0, clip.duration || 0)),
  }));

  return {
    subNodes,
    morphMeshes,
    meta: {
      animations,
      subNodes: subNodeInfos,
      ...(morphTargets.length > 0 ? { morphTargets } : {}),
    },
  };
}

function createBadgeTexture(spec: Scene3DObject['geometry']): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 1024;
  canvas.height = 512;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const bg = spec?.bgColor || '#0f172a';
    const accent = spec?.accentColor || '#38bdf8';
    const textColor = spec?.textColor || '#f8fafc';
    const title = spec?.text || '3D Stage';
    const subtext = spec?.subtext || '';

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Subtle diagonal sheen
    const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
    grad.addColorStop(0, `${accent}33`);
    grad.addColorStop(0.55, 'rgba(15, 23, 42, 0)');
    grad.addColorStop(1, `${accent}22`);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Crisp outer frame & top accent bar
    ctx.strokeStyle = `${accent}aa`;
    ctx.lineWidth = 8;
    ctx.strokeRect(18, 18, canvas.width - 36, canvas.height - 36);

    ctx.fillStyle = accent;
    ctx.fillRect(64, 72, 120, 12);

    // Title
    ctx.fillStyle = textColor;
    ctx.font = '700 66px system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif';
    ctx.textBaseline = 'top';
    ctx.fillText(title.slice(0, 42), 64, 124, canvas.width - 128);

    // Subtext
    if (subtext) {
      ctx.fillStyle = `${textColor}b8`;
      ctx.font = '400 34px system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif';
      ctx.fillText(subtext.slice(0, 72), 64, 240, canvas.width - 128);
    }

    // Bottom badge chip
    ctx.fillStyle = `${accent}28`;
    ctx.fillRect(64, 378, 280, 56);
    ctx.fillStyle = accent;
    ctx.font = '600 26px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText('PI-3D STAGE', 92, 393);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

function buildGeometry(obj: Scene3DObject): THREE.BufferGeometry {
  const g = obj.geometry ?? {};
  switch (obj.type) {
    case 'roundedBox': {
      const w = g.width ?? 1;
      const h = g.height ?? 1;
      const d = g.depth ?? 1;
      const maxR = Math.min(w, h, d) * 0.48;
      return new RoundedBoxGeometry(
        w,
        h,
        d,
        Math.min(8, Math.max(1, Math.round(g.segments ?? 4))),
        Math.min(maxR, Math.max(0.004, g.radius ?? 0.08)),
      );
    }
    case 'sphere':
      return new THREE.SphereGeometry(g.radius ?? 0.5, g.segments ?? 36, g.segments ?? 24);
    case 'cylinder':
      return new THREE.CylinderGeometry(g.radiusTop ?? g.radius ?? 0.5, g.radiusBottom ?? g.radius ?? 0.5, g.height ?? 1, g.segments ?? 32);
    case 'cone':
      return new THREE.ConeGeometry(g.radius ?? 0.5, g.height ?? 1, g.segments ?? 32);
    case 'torus':
      return new THREE.TorusGeometry(g.radius ?? 0.5, g.tube ?? 0.16, 24, g.segments ?? 64);
    case 'torusKnot':
      return new THREE.TorusKnotGeometry(g.radius ?? 0.5, g.tube ?? 0.16, 120, 24);
    case 'plane':
    case 'photoPlate':
      return new THREE.PlaneGeometry(g.width ?? 1, g.height ?? 1);
    case 'capsule':
      return new THREE.CapsuleGeometry(g.radius ?? 0.3, g.length ?? 0.4, 12, 24);
    case 'ring':
      return new THREE.RingGeometry(g.innerRadius ?? 0.3, g.outerRadius ?? 0.5, g.segments ?? 48);
    case 'icosahedron':
      return new THREE.IcosahedronGeometry(g.radius ?? 0.5, 0);
    case 'extrude': {
      const rawPts = g.points && g.points.length >= 3 ? g.points : [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]];
      const shape = new THREE.Shape();
      shape.moveTo(rawPts[0]![0], rawPts[0]![1]);
      if (g.smoothCurve) {
        const rest = rawPts.slice(1).map((p) => new THREE.Vector2(p[0], p[1]));
        rest.push(new THREE.Vector2(rawPts[0]![0], rawPts[0]![1]));
        shape.splineThru(rest);
      } else {
        for (let i = 1; i < rawPts.length; i++) {
          shape.lineTo(rawPts[i]![0], rawPts[i]![1]);
        }
        shape.closePath();
      }
      if (Array.isArray(g.holes)) {
        for (const holePts of g.holes) {
          if (holePts.length < 3) continue;
          const hole = new THREE.Path();
          hole.moveTo(holePts[0]![0], holePts[0]![1]);
          if (g.smoothCurve) {
            const hRest = holePts.slice(1).map((p) => new THREE.Vector2(p[0], p[1]));
            hRest.push(new THREE.Vector2(holePts[0]![0], holePts[0]![1]));
            hole.splineThru(hRest);
          } else {
            for (let i = 1; i < holePts.length; i++) hole.lineTo(holePts[i]![0], holePts[i]![1]);
            hole.closePath();
          }
          shape.holes.push(hole);
        }
      }
      const depth = g.depth ?? 0.5;
      const bevelSize = g.bevelSize ?? 0;
      const bevelThickness = g.bevelThickness ?? bevelSize;
      const geo = new THREE.ExtrudeGeometry(shape, {
        depth,
        bevelEnabled: bevelSize > 0 || bevelThickness > 0,
        bevelSize,
        bevelThickness,
        bevelSegments: Math.min(8, Math.max(1, Math.round(g.bevelSegments ?? 4))),
        curveSegments: Math.min(64, Math.max(8, Math.round(g.segments ?? 24))),
      });
      geo.translate(0, 0, -depth / 2);
      geo.computeVertexNormals();
      return geo;
    }
    case 'lathe': {
      const rawPts = g.points && g.points.length >= 2 ? g.points : [[0.01, -0.5], [0.5, 0], [0.01, 0.5]];
      const vec2s = rawPts.map((p) => new THREE.Vector2(Math.max(0, p[0]), p[1]));
      const geo = new THREE.LatheGeometry(
        vec2s,
        Math.min(96, Math.max(12, Math.round(g.segments ?? 48))),
        g.phiStart ?? 0,
        g.phiLength ?? Math.PI * 2,
      );
      geo.computeVertexNormals();
      return geo;
    }
    case 'tube': {
      const rawPath = g.path && g.path.length >= 2 ? g.path : [[-0.5, 0, 0], [0, 0.25, 0], [0.5, 0, 0]];
      const vec3s = rawPath.map((p) => new THREE.Vector3(p[0], p[1], p[2]));
      const curve = new THREE.CatmullRomCurve3(vec3s, Boolean(g.closed));
      return new THREE.TubeGeometry(
        curve,
        Math.min(128, Math.max(8, Math.round(g.segments ?? 48))),
        Math.min(500, Math.max(0.001, g.radius ?? 0.03)),
        16,
        Boolean(g.closed),
      );
    }
    case 'badge':
      return new THREE.BoxGeometry(g.width ?? 3.2, g.height ?? 1.6, g.depth ?? 0.08);
    case 'box':
    default:
      return new THREE.BoxGeometry(g.width ?? 1, g.height ?? 1, g.depth ?? 1);
  }
}

export class Stage3DEngine {
  private readonly container: HTMLElement;
  private readonly callbacks: StageEngineCallbacks;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly orbit: OrbitControls;
  private readonly transform: TransformControls;
  private readonly transformHelper: THREE.Object3D;
  private readonly pmrem: THREE.PMREMGenerator;
  private envRT: THREE.WebGLRenderTarget;
  private currentIblKey = '';
  private hdrLoadSeq = 0;
  private readonly rgbeLoader = new RGBELoader();
  private readonly contentGroup = new THREE.Group();
  private readonly lightsGroup = new THREE.Group();
  private readonly lightMap = new Map<string, { light: THREE.Light; spec: Scene3DLight }>();
  private readonly helpersGroup = new THREE.Group();
  private readonly objectMap = new Map<string, THREE.Object3D>();
  private instanceGroupMeshes: Array<{ groupId: string; partitionId?: string; visible: boolean; mesh: THREE.InstancedMesh }> = [];
  private readonly glbRuntimes = new Map<string, GlbRuntime>();
  private readonly displaySurfaces = new Map<string, DisplaySurfaceRuntime>();
  private readonly crossingClipPlanes = new Map<string, THREE.Plane>();
  private lastEvaluatedFrame: EvaluatedSceneFrame | null = null;
  private readonly interactionProgress = new Map<string, number>();
  private readonly interactionTargets = new Map<string, number>();
  private readonly gltfLoader = new GLTFLoader();
  private readonly glbCache = new Map<string, ArrayBuffer>();
  private readonly assetBufferCache = new Map<string, ArrayBuffer>();
  private readonly textureCache = new Map<string, { texture: THREE.Texture; blobUrl: string | null }>();
  private readonly pendingAssetLoads = new Set<Promise<void>>();
  private readonly assetStatuses = new Map<string, AssetLoadStatus>();
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointerDownPos = new THREE.Vector2();
  private readonly tempColorA = new THREE.Color();
  private readonly tempColorB = new THREE.Color();
  private readonly tempVecA = new THREE.Vector3();
  private readonly tempVecB = new THREE.Vector3();
  private readonly tempVecC = new THREE.Vector3();
  private readonly tempQuatA = new THREE.Quaternion();
  private readonly tempQuatB = new THREE.Quaternion();
  private workspaceAssetBase: string | null = null;
  private sceneWorkspacePath: string | null = null;
  private activeCameraId = '__main__';

  // Unified WebGL2 post-processing composer (zero external deps, strict CSP)
  private readonly depthPackMaterial: THREE.ShaderMaterial;
  private readonly postScene: THREE.Scene;
  private readonly postCamera: THREE.OrthographicCamera;
  private readonly postQuadGeo: THREE.PlaneGeometry;
  private readonly postMaterial: THREE.ShaderMaterial;
  private postColorRT: THREE.WebGLRenderTarget | null = null;
  private postDepthRT: THREE.WebGLRenderTarget | null = null;
  private postRtWidth = 0;
  private postRtHeight = 0;
  private readonly supportsHalfFloatRT: boolean;
  private cinemaSettled = true;
  private cinemaSettleTimer: ReturnType<typeof setTimeout> | null = null;
  private evaluatedFocusDistance: number | undefined = undefined;
  private evaluatedAperture: number | undefined = undefined;

  private gridHelper: THREE.Object3D | null = null;
  private floorMesh: THREE.Mesh | null = null;
  private currentDoc: Scene3DDocument | null = null;
  private lastEnvKey = '';
  private lastLightsKey = '';
  private lastStructureKey = '';
  private selectedId: string | null = null;
  private gizmoMode: GizmoMode = 'translate';
  private interactMode = false;
  private hoveredInteractionId: string | null = null;
  private lastHoverCheckMs = 0;
  private lastClickMs = 0;
  private lastClickPos = new THREE.Vector2();
  private cameraTransition: CameraTransition | null = null;
  private playing = true;
  private currentTime = 0;
  private lastTickMs = 0;
  private rafId = 0;
  private disposed = false;
  private isDraggingGizmo = false;
  private isOrbiting = false;
  private exporting = false;
  private resizeObserver: ResizeObserver;
  private onTimeUpdate?: (t: number) => void;
  private lastTimeEmitMs = 0;
  private lastAxesKey = '';
  private hostTheme: 'light' | 'dark' = 'dark';

  constructor(container: HTMLElement, callbacks: StageEngineCallbacks = {}) {
    this.container = container;
    this.callbacks = callbacks;
    this.workspaceAssetBase = callbacks.workspaceAssetBase ?? null;
    this.sceneWorkspacePath = callbacks.sceneWorkspacePath ?? null;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.domElement.style.display = 'block';
    this.renderer.domElement.style.width = '100%';
    this.renderer.domElement.style.height = '100%';
    container.appendChild(this.renderer.domElement);

    const gl = this.renderer.getContext();
    this.supportsHalfFloatRT = Boolean(
      this.renderer.capabilities.isWebGL2 &&
        (gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float')),
    );

    this.scene = new THREE.Scene();
    this.scene.add(this.helpersGroup);
    this.scene.add(this.lightsGroup);
    this.scene.add(this.contentGroup);

    // Offline multi-mood procedural IBL reflections (zero CDN requests)
    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.pmrem.compileEquirectangularShader();
    this.envRT = this.bakeMoodEnvironment('studio');
    this.currentIblKey = 'preset:studio';
    this.scene.environment = this.envRT.texture;

    // Self-contained post-processing composer resources
    this.depthPackMaterial = new THREE.ShaderMaterial({
      uniforms: {
        uNear: { value: 0.12 },
        uFar: { value: 300 },
      },
      vertexShader: DEPTH_PACK_VERT,
      fragmentShader: DEPTH_PACK_FRAG,
      side: THREE.DoubleSide,
    });
    this.postScene = new THREE.Scene();
    this.postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.postQuadGeo = new THREE.PlaneGeometry(2, 2);
    this.postMaterial = new THREE.ShaderMaterial({
      uniforms: {
        tColor: { value: null },
        tDepth: { value: null },
        uResolution: { value: new THREE.Vector2(1, 1) },
        uNear: { value: 0.12 },
        uFar: { value: 300 },
        uAoEnabled: { value: 0 },
        uAoIntensity: { value: 0.45 },
        uAoRadius: { value: 0.5 },
        uDofEnabled: { value: 0 },
        uFocusDistance: { value: 6 },
        uAperture: { value: 0.02 },
        uBloomEnabled: { value: 0 },
        uBloomThreshold: { value: 0.85 },
        uBloomStrength: { value: 0.35 },
        uBloomRadius: { value: 0.5 },
        uVignette: { value: 0 },
        uExposure: { value: 1 },
        uSubtitleScrim: { value: 0 },
        uDither: { value: 1 },
        uToneMapping: { value: 1 },
      },
      vertexShader: POST_COMPOSITE_VERT,
      fragmentShader: POST_COMPOSITE_FRAG,
      depthTest: false,
      depthWrite: false,
      transparent: true,
    });
    const postQuad = new THREE.Mesh(this.postQuadGeo, this.postMaterial);
    postQuad.frustumCulled = false;
    this.postScene.add(postQuad);

    // Under strict HOSTED_FRAME_CSP (`connect-src 'self'; img-src 'self' data: blob:`),
    // Three.js ImageBitmapLoader's `fetch(blob:...)` is blocked by `connect-src`.
    // Swap to TextureLoader (`<img>`) so embedded GLB textures load cleanly via `img-src`.
    this.gltfLoader.register((parser) => {
      const p = parser as unknown as {
        textureLoader: THREE.TextureLoader | THREE.ImageBitmapLoader;
        options: { manager: THREE.LoadingManager; crossOrigin: string; requestHeader: Record<string, string> };
      };
      const loader = new THREE.TextureLoader(p.options.manager);
      loader.setCrossOrigin(p.options.crossOrigin);
      loader.setRequestHeader(p.options.requestHeader);
      p.textureLoader = loader;
      return { name: 'PI3D_CSP_TEXTURE_LOADER' };
    });

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(42, width / height, 0.12, 300);
    this.camera.position.set(5.2, 3.4, 6.4);

    this.orbit = new OrbitControls(this.camera, this.renderer.domElement);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.08;
    this.orbit.maxDistance = 120;
    this.orbit.minDistance = 0.4;
    this.orbit.addEventListener('start', () => {
      this.isOrbiting = true;
      this.cameraTransition = null;
      this.markCinemaInteractive();
      this.callbacks.onDragStateChange?.(true);
    });
    this.orbit.addEventListener('change', () => {
      if (this.currentDoc) {
        this.updateInstanceGroupPartitions(this.currentDoc);
      }
    });
    this.orbit.addEventListener('end', () => {
      this.isOrbiting = false;
      this.scheduleCinemaSettle();
      this.callbacks.onDragStateChange?.(this.isDraggingGizmo);
      if (!this.exporting) {
        this.callbacks.onCameraCommit?.(
          [round3(this.camera.position.x), round3(this.camera.position.y), round3(this.camera.position.z)],
          [round3(this.orbit.target.x), round3(this.orbit.target.y), round3(this.orbit.target.z)],
          round3(this.camera.fov),
        );
      }
    });

    this.transform = new TransformControls(this.camera, this.renderer.domElement);
    this.transform.setMode(this.gizmoMode);
    this.transformHelper = this.transform.getHelper();
    this.scene.add(this.transformHelper);

    this.transform.addEventListener('dragging-changed', (event) => {
      const dragging = Boolean((event as { value?: unknown }).value);
      this.isDraggingGizmo = dragging;
      this.orbit.enabled = !dragging;
      if (dragging) this.markCinemaInteractive();
      else this.scheduleCinemaSettle();
      this.callbacks.onDragStateChange?.(dragging || this.isOrbiting);
      if (!dragging && this.selectedId) {
        const { objectId, subNodeName } = splitTargetId(this.selectedId);
        if (subNodeName) {
          const rest = this.glbRuntimes.get(objectId)?.subNodes.get(subNodeName);
          if (rest) {
            const node = rest.node;
            const posDelta: Vec3 = [
              round3(node.position.x - rest.position[0]),
              round3(node.position.y - rest.position[1]),
              round3(node.position.z - rest.position[2]),
            ];
            const rotDelta: Vec3 = [
              round3(node.rotation.x - rest.rotation[0]),
              round3(node.rotation.y - rest.rotation[1]),
              round3(node.rotation.z - rest.rotation[2]),
            ];
            const scaleMult: Vec3 = [
              round3(Math.abs(rest.scale[0]) > 1e-5 ? node.scale.x / rest.scale[0] : 1),
              round3(Math.abs(rest.scale[1]) > 1e-5 ? node.scale.y / rest.scale[1] : 1),
              round3(Math.abs(rest.scale[2]) > 1e-5 ? node.scale.z / rest.scale[2] : 1),
            ];
            this.callbacks.onSubNodeTransformCommit?.(objectId, subNodeName, posDelta, rotDelta, scaleMult);
          }
        } else {
          const obj3d = this.objectMap.get(objectId);
          if (obj3d) {
            this.callbacks.onObjectTransformCommit?.(
              objectId,
              [round3(obj3d.position.x), round3(obj3d.position.y), round3(obj3d.position.z)],
              [round3(obj3d.rotation.x), round3(obj3d.rotation.y), round3(obj3d.rotation.z)],
              [round3(obj3d.scale.x), round3(obj3d.scale.y), round3(obj3d.scale.z)],
            );
          }
        }
      }
    });

    this.renderer.domElement.addEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.addEventListener('pointermove', this.handlePointerMove);

    this.resize();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);

    this.lastTickMs = performance.now();
    if (callbacks.autoStartLoop !== false) {
      this.loop(this.lastTickMs);
    }
  }

  private bakeMoodEnvironment(preset: EnvironmentPreset): THREE.WebGLRenderTarget {
    const moodScene = createMoodEnvironment(preset);
    const rt = this.pmrem.fromScene(moodScene, 0.04);
    disposeSceneMeshes(moodScene);
    return rt;
  }

  private markCinemaInteractive() {
    this.cinemaSettled = false;
    if (this.cinemaSettleTimer !== null) {
      clearTimeout(this.cinemaSettleTimer);
      this.cinemaSettleTimer = null;
    }
  }

  private scheduleCinemaSettle() {
    if (this.cinemaSettleTimer !== null) {
      clearTimeout(this.cinemaSettleTimer);
    }
    this.cinemaSettleTimer = setTimeout(() => {
      this.cinemaSettleTimer = null;
      this.cinemaSettled = true;
      if (!this.disposed && !this.exporting) {
        this.renderCurrentFrame();
      }
    }, 200);
  }

  private trackAssetPromise(promise: Promise<void>) {
    this.pendingAssetLoads.add(promise);
    void promise.finally(() => {
      this.pendingAssetLoads.delete(promise);
    });
  }

  private setAssetStatus(key: string, status: AssetLoadStatus) {
    this.assetStatuses.set(key, status);
    this.callbacks.onAssetStatusChange?.(this.getAssetStatuses());
  }

  getAssetStatuses(): AssetLoadStatus[] {
    return [...this.assetStatuses.values()];
  }

  getFailedAssets(): AssetLoadStatus[] {
    return [...this.assetStatuses.values()].filter((s) => s.status === 'error');
  }

  /** Wait until all in-flight GLB, texture, and HDR asset loads have settled. */
  async waitReady(): Promise<void> {
    while (this.pendingAssetLoads.size > 0) {
      await Promise.allSettled([...this.pendingAssetLoads]);
    }
  }

  setOnTimeUpdate(fn: (t: number) => void) {
    this.onTimeUpdate = fn;
  }

  setPlaying(playing: boolean) {
    this.playing = playing;
    this.lastTickMs = performance.now();
  }

  setTime(seconds: number, allowCameraTrack = false) {
    this.currentTime = Math.max(0, seconds);
    this.applyFrame(this.currentTime, allowCameraTrack);
    if (!this.exporting) {
      this.renderCurrentFrame();
    }
    this.onTimeUpdate?.(this.currentTime);
  }

  setGizmoMode(mode: GizmoMode) {
    this.gizmoMode = mode;
    this.transform.setMode(mode);
  }

  setInteractMode(enabled: boolean) {
    this.interactMode = enabled;
    if (enabled) {
      this.transform.detach();
    } else {
      this.renderer.domElement.style.cursor = '';
      if (this.hoveredInteractionId) {
        this.hoveredInteractionId = null;
        this.callbacks.onHoverInteraction?.(null, 0, 0);
      }
      if (this.selectedId) {
        const target = this.resolveTargetObject3D(this.selectedId);
        if (target) this.transform.attach(target);
      }
    }
  }

  private resolveTargetObject3D(targetId: string | null): THREE.Object3D | null {
    if (!targetId) return null;
    const { objectId, subNodeName } = splitTargetId(targetId);
    if (subNodeName) {
      return this.glbRuntimes.get(objectId)?.subNodes.get(subNodeName)?.node ?? null;
    }
    return this.objectMap.get(objectId) ?? null;
  }

  selectObject(targetId: string | null) {
    this.selectedId = targetId;
    if (this.interactMode) {
      this.transform.detach();
      return;
    }
    const target = this.resolveTargetObject3D(targetId);
    if (target) {
      this.transform.attach(target);
    } else {
      this.transform.detach();
    }
  }

  triggerInteraction(interactionId: string, forceActive?: boolean) {
    const doc = this.currentDoc;
    if (!doc) return;
    const interaction = doc.interactions.find((it) => it.id === interactionId);
    if (!interaction) return;
    const currentTarget = this.interactionTargets.get(interactionId) ?? (interaction.active ? 1 : 0);
    const nextActive = typeof forceActive === 'boolean' ? forceActive : currentTarget < 0.5;
    this.interactionTargets.set(interactionId, nextActive ? 1 : 0);
    if (!this.interactionProgress.has(interactionId)) {
      this.interactionProgress.set(interactionId, currentTarget);
    }

    if (nextActive && interaction.focusCamera && !doc.camera.locked && !doc.humanEdits.cameraLocked) {
      this.cameraTransition = {
        startPos: this.camera.position.clone(),
        startTarget: this.orbit.target.clone(),
        startFov: this.camera.fov,
        endPos: new THREE.Vector3(...interaction.focusCamera.position),
        endTarget: new THREE.Vector3(...interaction.focusCamera.target),
        endFov: interaction.focusCamera.fov ?? this.camera.fov,
        elapsed: 0,
        duration: Math.max(0.3, Math.min(1.5, interaction.duration ?? 0.6)),
      };
    }

    this.callbacks.onInteractionToggle?.(interactionId, nextActive);
  }

  getGlbMeta(objectId: string): Scene3DGlbMeta | null {
    return this.glbRuntimes.get(objectId)?.meta ?? null;
  }

  getCameraPose(): { position: Vec3; target: Vec3; fov: number } {
    return {
      position: [round3(this.camera.position.x), round3(this.camera.position.y), round3(this.camera.position.z)],
      target: [round3(this.orbit.target.x), round3(this.orbit.target.y), round3(this.orbit.target.z)],
      fov: round3(this.camera.fov),
    };
  }

  /** Read live Three.js `InstancedMesh` render & partition-culling stats for mounted `instanceGroups`. */
  getInstanceGroupStats(): InstanceGroupRenderStat[] {
    return this.instanceGroupMeshes.map((entry) => {
      const mat = (
        Array.isArray(entry.mesh.material) ? entry.mesh.material[0] : entry.mesh.material
      ) as THREE.MeshStandardMaterial | undefined;
      return {
        groupId: entry.groupId,
        prototypeId: String(entry.mesh.userData.prototypeId ?? ''),
        ...(entry.partitionId ? { partitionId: entry.partitionId } : {}),
        instanceCount: entry.mesh.count,
        visible: entry.mesh.visible,
        isInstancedMesh: Boolean(entry.mesh.isInstancedMesh),
        transparent: Boolean(mat?.transparent),
        opacity: mat?.opacity ?? 1,
        depthWrite: Boolean(mat?.depthWrite),
        renderOrder: entry.mesh.renderOrder,
      };
    });
  }

  /** Read live Three.js world-space positions for scene objects (used for preview/headless parity verification). */
  getObjectWorldPositions(objectIds?: readonly string[]): Record<string, Vec3> {
    this.contentGroup.updateMatrixWorld(true);
    const ids = objectIds && objectIds.length > 0 ? objectIds : [...this.objectMap.keys()];
    const out: Record<string, Vec3> = {};
    const v = new THREE.Vector3();
    for (const id of ids) {
      const node = this.objectMap.get(id);
      if (!node) continue;
      node.getWorldPosition(v);
      out[id] = [v.x, v.y, v.z];
    }
    return out;
  }

  setSceneWorkspacePath(path: string | null) {
    this.sceneWorkspacePath = path && path.trim() ? path.trim() : null;
  }

  setWorkspaceAssetBase(base: string | null) {
    this.workspaceAssetBase = base && base.trim() ? base.trim().replace(/\/+$/, '') : null;
  }

  setActivePreviewCamera(cameraId: string, animate = false) {
    const doc = this.currentDoc;
    if (!doc) return;
    const cam = cameraId === '__main__' || cameraId === 'main' ? doc.camera : doc.cameras[cameraId] ?? doc.camera;
    this.activeCameraId = cameraId === 'main' ? '__main__' : cameraId;
    if (animate) {
      this.cameraTransition = {
        startPos: this.camera.position.clone(),
        startTarget: this.orbit.target.clone(),
        startFov: this.camera.fov,
        endPos: new THREE.Vector3(...cam.position),
        endTarget: new THREE.Vector3(...cam.target),
        endFov: cam.fov,
        elapsed: 0,
        duration: 0.45,
      };
      return;
    }
    this.cameraTransition = null;
    this.camera.up.set(0, 1, 0);
    this.camera.position.set(...cam.position);
    this.orbit.target.set(...cam.target);
    this.camera.fov = cam.fov;
    this.camera.updateProjectionMatrix();
    this.orbit.update();
    this.emitCameraAxes(true);
    if (!this.exporting) this.renderCurrentFrame();
  }

  getActiveCameraId(): string {
    return this.activeCameraId;
  }

  /** Public asset loader (streaming workspace URL first, then relative-to-scene & broker fallback). */
  async loadWorkspaceBuffer(assetPath: string, preferGlbCallback = false): Promise<ArrayBuffer> {
    return this.readWorkspaceBuffer(assetPath, preferGlbCallback);
  }

  primeGlbCache(assetPath: string, buffer: ArrayBuffer) {
    this.glbCache.set(assetPath, buffer.slice(0));
  }

  invalidateGlbCache(assetPath: string) {
    this.glbCache.delete(assetPath);
    this.assetBufferCache.delete(assetPath);
    const suffix = `::${assetPath}`;
    for (const key of [...this.glbCache.keys()]) {
      if (key.endsWith(suffix)) this.glbCache.delete(key);
    }
    for (const key of [...this.assetBufferCache.keys()]) {
      if (key.endsWith(suffix)) this.assetBufferCache.delete(key);
    }
    // Force next `applyDocument` to rebuild GLB holders cleanly from fresh disk bytes.
    this.lastStructureKey = '';
  }

  setCameraView(preset: CameraViewPreset) {
    const target = this.orbit.target.clone();
    const dist = Math.max(3.5, this.camera.position.distanceTo(target));
    if (preset === 'reset') {
      this.camera.position.set(5.2, 3.6, 6.6);
      this.orbit.target.set(0, 0.8, 0);
    } else if (preset === 'front') {
      this.camera.position.set(target.x, target.y + 0.001, target.z + dist);
    } else if (preset === 'right') {
      this.camera.position.set(target.x + dist, target.y + 0.001, target.z);
    } else if (preset === 'top') {
      this.camera.position.set(target.x, target.y + dist, target.z + 0.001);
    } else {
      const k = dist / Math.sqrt(3);
      this.camera.position.set(target.x + k, target.y + k * 0.82, target.z + k);
    }
    this.camera.updateProjectionMatrix();
    this.orbit.update();
    this.emitCameraAxes(true);
    if (!this.exporting) this.renderCurrentFrame();
    this.callbacks.onCameraCommit?.(
      [round3(this.camera.position.x), round3(this.camera.position.y), round3(this.camera.position.z)],
      [round3(this.orbit.target.x), round3(this.orbit.target.y), round3(this.orbit.target.z)],
      round3(this.camera.fov),
    );
  }

  focusObject(targetId: string | null, options: { commit?: boolean } = {}) {
    const targetObj = targetId ? this.resolveTargetObject3D(targetId) : this.contentGroup;
    const box = new THREE.Box3();
    if (targetObj) {
      targetObj.updateMatrixWorld(true);
      box.setFromObject(targetObj);
    }
    if (box.isEmpty()) {
      this.setCameraView('reset');
      return;
    }
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    const maxDim = Math.max(0.05, size.x, size.y, size.z);
    const radius = Math.max(0.025, sphere.radius);
    const dir = this.camera.position.clone().sub(this.orbit.target);
    if (dir.lengthSq() < 0.001) dir.set(1, 0.65, 1.2);
    dir.normalize();
    const halfFovRad = THREE.MathUtils.degToRad(Math.max(10, Math.min(120, this.camera.fov)) * 0.5);
    const fovDist = (radius / Math.sin(halfFovRad)) * 1.18;
    const fitDist = Math.max(0.3, fovDist, maxDim * 1.5);
    this.camera.near = Math.min(0.1, Math.max(0.002, fitDist * 0.008));
    this.camera.far = Math.max(200, fitDist * 40);
    this.camera.updateProjectionMatrix();
    this.orbit.target.copy(center);
    this.camera.position.copy(center).addScaledVector(dir, fitDist);
    this.orbit.update();
    this.emitCameraAxes(true);
    if (!this.exporting) this.renderCurrentFrame();
    if (options.commit !== false) {
      this.callbacks.onCameraCommit?.(
        [round3(this.camera.position.x), round3(this.camera.position.y), round3(this.camera.position.z)],
        [round3(this.orbit.target.x), round3(this.orbit.target.y), round3(this.orbit.target.z)],
        round3(this.camera.fov),
      );
    }
  }

  async prepareLocalModel(file: File): Promise<PreparedLocalModel> {
    const rawName = file.name || 'model.glb';
    const lower = rawName.toLowerCase();
    const cleanName = rawName.replace(/\.[^.]+$/, '').slice(0, 60) || 'Imported Model';
    const rawBuffer = await file.arrayBuffer();

    const computePlacement = (root: THREE.Object3D): { position: Vec3; scale: Vec3 } => {
      root.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(root);
      if (box.isEmpty()) return { position: [0, 0, 0], scale: [1, 1, 1] };
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z);
      const s = maxDim > 0.0001 ? round3(2.4 / maxDim) : 1;
      return {
        position: [round3(-center.x * s), round3(-box.min.y * s), round3(-center.z * s)],
        scale: [s, s, s],
      };
    };

    if (lower.endsWith('.glb')) {
      const gltf = await new Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }>((resolve, reject) => {
        this.gltfLoader.parse(rawBuffer.slice(0), '', resolve, reject);
      });
      const placement = computePlacement(gltf.scene);
      const { meta } = indexGlbNodes(gltf.scene, gltf.animations ?? []);
      return {
        blob: new Blob([rawBuffer], { type: 'model/gltf-binary' }),
        arrayBuffer: rawBuffer,
        fileName: rawName,
        name: cleanName,
        position: placement.position,
        scale: placement.scale,
        glbMeta:
          meta.animations.length > 0 || meta.subNodes.length > 0 || (meta.morphTargets?.length ?? 0) > 0
            ? meta
            : undefined,
      };
    }

    let rootToExport: THREE.Object3D;
    let importedAnimations: THREE.AnimationClip[] = [];
    if (lower.endsWith('.gltf')) {
      const text = new TextDecoder().decode(rawBuffer);
      const gltf = await new Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }>((resolve, reject) => {
        this.gltfLoader.parse(text, '', resolve, reject);
      });
      rootToExport = gltf.scene;
      importedAnimations = gltf.animations ?? [];
    } else if (lower.endsWith('.obj')) {
      const text = new TextDecoder().decode(rawBuffer);
      const obj = new OBJLoader().parse(text);
      obj.traverse((child) => {
        if ((child as THREE.Mesh).isMesh) {
          const mesh = child as THREE.Mesh;
          if (!mesh.material || (Array.isArray(mesh.material) && mesh.material.length === 0)) {
            mesh.material = new THREE.MeshStandardMaterial({ color: '#cbd5e1', metalness: 0.2, roughness: 0.45 });
          }
        }
      });
      rootToExport = obj;
    } else if (lower.endsWith('.stl')) {
      const geo = new STLLoader().parse(rawBuffer);
      if (!geo.attributes.normal) geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({ color: '#cbd5e1', metalness: 0.25, roughness: 0.4 });
      rootToExport = new THREE.Mesh(geo, mat);
    } else {
      throw new Error('仅支持导入 .glb / .gltf / .obj / .stl 3D 模型');
    }

    // Center and normalize geometry into a clean `.glb` so it sits neatly on y=0
    rootToExport.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(rootToExport);
    const wrapper = new THREE.Group();
    if (!box.isEmpty()) {
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z);
      const s = maxDim > 0.0001 ? 2.4 / maxDim : 1;
      rootToExport.scale.multiplyScalar(s);
      rootToExport.position.set(-center.x * s, -box.min.y * s, -center.z * s);
    }
    wrapper.add(rootToExport);

    const exporter = new GLTFExporter();
    const glbBuffer = await exporter.parseAsync(wrapper, {
      binary: true,
      ...(importedAnimations.length > 0 ? { animations: importedAnimations } : {}),
    });
    if (!(glbBuffer instanceof ArrayBuffer)) {
      throw new Error('转换模型为 .glb 失败');
    }
    const { meta } = indexGlbNodes(wrapper, importedAnimations);
    return {
      blob: new Blob([glbBuffer], { type: 'model/gltf-binary' }),
      arrayBuffer: glbBuffer,
      fileName: `${cleanName}.glb`,
      name: cleanName,
      position: [0, 0, 0],
      scale: [1, 1, 1],
      glbMeta: meta.animations.length > 0 || meta.subNodes.length > 0 ? meta : undefined,
    };
  }

  private emitCameraAxes(force = false) {
    if (!this.callbacks.onCameraAxesChange) return;
    const invQuat = this.camera.quaternion.clone().invert();
    const vx = new THREE.Vector3(1, 0, 0).applyQuaternion(invQuat);
    const vy = new THREE.Vector3(0, 1, 0).applyQuaternion(invQuat);
    const vz = new THREE.Vector3(0, 0, 1).applyQuaternion(invQuat);
    const key = `${Math.round(vx.x * 50)},${Math.round(vx.y * 50)},${Math.round(vy.y * 50)},${Math.round(vz.x * 50)}`;
    if (!force && key === this.lastAxesKey) return;
    this.lastAxesKey = key;
    this.callbacks.onCameraAxesChange({
      x: [round3(vx.x), round3(vx.y), round3(vx.z)],
      y: [round3(vy.x), round3(vy.y), round3(vy.z)],
      z: [round3(vz.x), round3(vz.y), round3(vz.z)],
    });
  }

  setHostTheme(theme: 'light' | 'dark') {
    if (this.hostTheme === theme) return;
    this.hostTheme = theme;
    if (this.currentDoc && this.currentDoc.background === 'auto') {
      this.applyBackgroundAndHelpers(this.currentDoc);
    }
  }

  private resolveEffectiveBackground(doc: Scene3DDocument): string {
    if (doc.background === 'auto') {
      return this.hostTheme === 'light' ? '#f9fafb' : '#151517';
    }
    return doc.background;
  }

  private async readWorkspaceBuffer(assetPath: string, preferGlbCallback = false): Promise<ArrayBuffer> {
    const cacheKey = this.sceneWorkspacePath ? `${this.sceneWorkspacePath}::${assetPath}` : assetPath;
    if (preferGlbCallback) {
      const cachedDirect = this.glbCache.get(assetPath);
      if (cachedDirect) return cachedDirect;
      const cachedScoped = this.glbCache.get(cacheKey);
      if (cachedScoped) return cachedScoped;
    }
    const cached = this.assetBufferCache.get(cacheKey) ?? this.assetBufferCache.get(assetPath);
    if (cached) return cached;

    const candidates = resolveSceneAssetCandidates(assetPath, this.sceneWorkspacePath);
    let buf: ArrayBuffer | null = null;

    // 1. Prefer same-origin streaming workspace asset URL when host provides `workspaceAssetBase`
    if (this.workspaceAssetBase && candidates.length > 0) {
      for (const candidate of candidates) {
        try {
          const res = await fetch(encodeWorkspaceAssetUrl(this.workspaceAssetBase, candidate));
          if (res.ok) {
            buf = await res.arrayBuffer();
            break;
          }
        } catch {
          // Fall through cleanly to next candidate or broker fallback
        }
      }
    }

    // 2. Fallback to broker actions / custom callbacks / standalone relative fetch
    if (!buf) {
      if (preferGlbCallback && this.callbacks.loadWorkspaceGlb) {
        buf = await this.callbacks.loadWorkspaceGlb(assetPath, this.sceneWorkspacePath);
      } else if (this.callbacks.loadWorkspaceAsset) {
        buf = await this.callbacks.loadWorkspaceAsset(assetPath, this.sceneWorkspacePath);
      } else if (!assetPath.includes('://')) {
        const fetchList = candidates.length > 0 ? candidates : [assetPath];
        let lastStatus = 0;
        for (const candidate of fetchList) {
          const res = await fetch(candidate);
          if (res.ok) {
            buf = await res.arrayBuffer();
            break;
          }
          lastStatus = res.status;
        }
        if (!buf) throw new Error(`HTTP ${lastStatus || 404} loading ${assetPath}`);
      } else {
        throw new Error(`No workspace loader available for ${assetPath}`);
      }
    }

    if (preferGlbCallback) this.glbCache.set(cacheKey, buf);
    else this.assetBufferCache.set(cacheKey, buf);
    return buf;
  }

  private updateEnvironmentIbl(doc: Scene3DDocument) {
    const hdrPath = doc.environment.hdrPath || null;
    const desiredKey = hdrPath ? `hdr:${hdrPath}` : `preset:${doc.environment.preset}`;
    if (desiredKey === this.currentIblKey) return;

    if (!hdrPath) {
      this.currentIblKey = desiredKey;
      const nextRT = this.bakeMoodEnvironment(doc.environment.preset);
      const prevRT = this.envRT;
      this.envRT = nextRT;
      this.scene.environment = nextRT.texture;
      prevRT.dispose();
      // Clear any previous HDR status entries
      let removed = false;
      for (const k of [...this.assetStatuses.keys()]) {
        if (k.startsWith('hdr:')) {
          this.assetStatuses.delete(k);
          removed = true;
        }
      }
      if (removed) this.callbacks.onAssetStatusChange?.(this.getAssetStatuses());
      return;
    }

    // Bake matching procedural mood immediately as fallback while HDR loads
    const fallbackRT = this.bakeMoodEnvironment(doc.environment.preset);
    const oldRT = this.envRT;
    this.envRT = fallbackRT;
    this.scene.environment = fallbackRT.texture;
    oldRT.dispose();

    this.currentIblKey = desiredKey;
    const seq = ++this.hdrLoadSeq;
    const statusKey = `hdr:env:${hdrPath}`;
    this.setAssetStatus(statusKey, { path: hdrPath, kind: 'hdr', status: 'loading' });

    const task = (async () => {
      try {
        const buffer = await this.readWorkspaceBuffer(hdrPath, false);
        if (this.disposed || seq !== this.hdrLoadSeq) return;
        this.rgbeLoader.setDataType(this.supportsHalfFloatRT ? THREE.HalfFloatType : THREE.FloatType);
        const parsed = this.rgbeLoader.parse(buffer.slice(0));
        const tex = new THREE.DataTexture(
          parsed.data,
          parsed.width,
          parsed.height,
          THREE.RGBAFormat,
          parsed.type,
        );
        tex.mapping = THREE.EquirectangularReflectionMapping;
        tex.minFilter = THREE.LinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.flipY = true;
        tex.needsUpdate = true;
        const nextRT = this.pmrem.fromEquirectangular(tex);
        tex.dispose();
        if (this.disposed || seq !== this.hdrLoadSeq) {
          nextRT.dispose();
          return;
        }
        const prev = this.envRT;
        this.envRT = nextRT;
        this.scene.environment = nextRT.texture;
        prev.dispose();
        this.setAssetStatus(statusKey, { path: hdrPath, kind: 'hdr', status: 'ready' });
        if (!this.exporting) this.renderCurrentFrame();
      } catch (err) {
        if (this.disposed || seq !== this.hdrLoadSeq) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.setAssetStatus(statusKey, { path: hdrPath, kind: 'hdr', status: 'error', error: msg });
      }
    })();
    this.trackAssetPromise(task);
  }

  private resolveEffectiveExposure(doc: Scene3DDocument): number {
    const gradeExp = doc.render?.grade?.exposure ?? 1.0;
    if (doc.environment.toneMapping === 'none') {
      return gradeExp;
    }
    return (ENV_EXPOSURE[doc.environment.preset] ?? 1.0) * (doc.environment.envIntensity || 0.85) * gradeExp;
  }

  private applyBackgroundAndHelpers(doc: Scene3DDocument) {
    const effectiveBg = this.resolveEffectiveBackground(doc);
    if (effectiveBg === 'transparent') {
      this.scene.background = null;
      this.renderer.setClearColor(0x000000, 0);
    } else {
      this.scene.background = new THREE.Color(effectiveBg);
      this.renderer.setClearColor(effectiveBg, 1);
    }

    this.renderer.toneMapping = resolveToneMapping(doc.environment.toneMapping);
    this.renderer.toneMappingExposure = this.resolveEffectiveExposure(doc);
    this.updateEnvironmentIbl(doc);

    if (effectiveBg === 'transparent') {
      this.scene.fog = null;
    } else if (doc.environment.fog) {
      const fogColor = doc.background === 'auto' ? effectiveBg : doc.environment.fog.color;
      this.scene.fog = new THREE.Fog(fogColor, doc.environment.fog.near, doc.environment.fog.far);
    } else if (doc.background === 'auto') {
      this.scene.fog = new THREE.Fog(effectiveBg, 22, 64);
    } else {
      this.scene.fog = null;
    }

    // Floor & Grid helpers
    this.clearGroup(this.helpersGroup);
    this.gridHelper = null;
    this.floorMesh = null;

    if (doc.environment.floor.enabled) {
      const floorGeo = new THREE.PlaneGeometry(80, 80);
      const floorMat = new THREE.MeshStandardMaterial({
        color: doc.environment.floor.color,
        roughness: doc.environment.floor.roughness,
        metalness: 0.15,
        polygonOffset: true,
        polygonOffsetFactor: 2,
        polygonOffsetUnits: 2,
      });
      this.floorMesh = new THREE.Mesh(floorGeo, floorMat);
      this.floorMesh.rotation.x = -Math.PI / 2;
      this.floorMesh.position.y = doc.environment.floor.y;
      this.floorMesh.receiveShadow = true;
      this.helpersGroup.add(this.floorMesh);
    }

    if (doc.environment.grid) {
      const bgLum = effectiveBg !== 'transparent' ? new THREE.Color(effectiveBg).getHSL({ h: 0, s: 0, l: 0 }).l : 0.1;
      const isLightBg = bgLum > 0.55;
      const gridGroup = new THREE.Group();
      const gridY = doc.environment.floor.y + (doc.environment.floor.enabled ? 0.001 : 0);
      const majorGrid = new THREE.GridHelper(32, 32, isLightBg ? 0x94a3b8 : 0x334155, isLightBg ? 0xdbe2ec : 0x1e2530);
      majorGrid.position.y = gridY;
      const mats = Array.isArray(majorGrid.material) ? majorGrid.material : [majorGrid.material];
      for (const m of mats) {
        m.transparent = true;
        m.depthWrite = false;
        m.opacity = isLightBg ? 0.65 : 0.42;
      }
      gridGroup.add(majorGrid);

      // Subtle studio origin X (red) and Z (blue) reference lines like Blender/Spline
      const axisY = gridY + 0.001;
      const xGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(-16, axisY, 0),
        new THREE.Vector3(16, axisY, 0),
      ]);
      const zGeo = new THREE.BufferGeometry().setFromPoints([
        new THREE.Vector3(0, axisY, -16),
        new THREE.Vector3(0, axisY, 16),
      ]);
      gridGroup.add(
        new THREE.Line(xGeo, new THREE.LineBasicMaterial({ color: 0xf43f5e, transparent: true, depthWrite: false, opacity: isLightBg ? 0.55 : 0.45 })),
        new THREE.Line(zGeo, new THREE.LineBasicMaterial({ color: 0x3b82f6, transparent: true, depthWrite: false, opacity: isLightBg ? 0.55 : 0.45 })),
      );
      this.gridHelper = gridGroup;
      this.helpersGroup.add(gridGroup);
    }
  }

  applyDocument(doc: Scene3DDocument, preserveCamera = false) {
    this.currentDoc = doc;

    // Sync interaction targets without resetting in-flight smooth transition progress
    const activeInteractionIds = new Set<string>();
    for (const it of doc.interactions) {
      activeInteractionIds.add(it.id);
      const target = it.active ? 1 : 0;
      if (!this.interactionProgress.has(it.id)) {
        this.interactionProgress.set(it.id, target);
      }
      this.interactionTargets.set(it.id, target);
    }
    for (const id of [...this.interactionProgress.keys()]) {
      if (!activeInteractionIds.has(id)) {
        this.interactionProgress.delete(id);
        this.interactionTargets.delete(id);
      }
    }

    const envKey = JSON.stringify({
      bg: doc.background,
      env: doc.environment,
      gradeExp: doc.render?.grade?.exposure ?? 1,
      theme: this.hostTheme,
    });
    if (envKey !== this.lastEnvKey) {
      this.lastEnvKey = envKey;
      this.applyBackgroundAndHelpers(doc);
    }

    const lightsKey = JSON.stringify(doc.lights);
    if (lightsKey !== this.lastLightsKey) {
      this.lastLightsKey = lightsKey;
      this.clearGroup(this.lightsGroup);
      this.lightMap.clear();
      for (const lightSpec of doc.lights) {
        let light: THREE.Light;
        if (lightSpec.type === 'ambient') {
          light = new THREE.AmbientLight(lightSpec.color, lightSpec.intensity);
        } else if (lightSpec.type === 'hemisphere') {
          light = new THREE.HemisphereLight(lightSpec.color, lightSpec.groundColor || '#1e293b', lightSpec.intensity);
        } else if (lightSpec.type === 'point') {
          const pl = new THREE.PointLight(lightSpec.color, lightSpec.intensity * 10, 40, 1.5);
          if (lightSpec.position) pl.position.set(...lightSpec.position);
          pl.castShadow = Boolean(lightSpec.castShadow);
          if (pl.castShadow) {
            pl.shadow.bias = lightSpec.shadowBias ?? -0.0005;
            pl.shadow.normalBias = 0.02;
          }
          light = pl;
        } else if (lightSpec.type === 'spot') {
          const sl = new THREE.SpotLight(lightSpec.color, lightSpec.intensity * 12, 50, Math.PI / 5, 0.35);
          if (lightSpec.position) sl.position.set(...lightSpec.position);
          const spotTarget = lightSpec.target ?? [0, 0, 0];
          sl.target.position.set(...spotTarget);
          this.lightsGroup.add(sl.target);
          sl.castShadow = Boolean(lightSpec.castShadow);
          if (sl.castShadow) {
            sl.shadow.bias = lightSpec.shadowBias ?? -0.0005;
            sl.shadow.normalBias = 0.02;
          }
          light = sl;
        } else {
          const dl = new THREE.DirectionalLight(lightSpec.color, lightSpec.intensity);
          if (lightSpec.position) dl.position.set(...lightSpec.position);
          if (lightSpec.target) {
            dl.target.position.set(...lightSpec.target);
            this.lightsGroup.add(dl.target);
          }
          dl.castShadow = Boolean(lightSpec.castShadow);
          if (dl.castShadow) {
            const extent = lightSpec.shadowExtent ?? 16;
            dl.shadow.mapSize.set(2048, 2048);
            dl.shadow.camera.near = 0.5;
            dl.shadow.camera.far = Math.max(60, extent * 3.5);
            dl.shadow.camera.left = -extent;
            dl.shadow.camera.right = extent;
            dl.shadow.camera.top = extent;
            dl.shadow.camera.bottom = -extent;
            dl.shadow.bias = lightSpec.shadowBias ?? -0.0003;
            dl.shadow.normalBias = 0.025;
          }
          light = dl;
        }
        this.lightsGroup.add(light);
        this.lightMap.set(lightSpec.id, { light, spec: lightSpec });
      }
    }

    const structureKey = JSON.stringify({
      objects: doc.objects.map((o) => ({
        id: o.id,
        type: o.type,
        parentId: o.parentId ?? null,
        geometry: o.geometry ?? null,
        material: o.material ?? null,
        displaySurfaceStructural: o.displaySurface
          ? {
              resolution: o.displaySurface.resolution ?? null,
              cameraMode: o.displaySurface.cameraMode ?? null,
              fov: o.displaySurface.fov ?? null,
              stageDepth: o.displaySurface.stageDepth ?? null,
              bezelColor: o.displaySurface.bezelColor ?? null,
              bezelThickness: o.displaySurface.bezelThickness ?? null,
            }
          : null,
        castShadow: o.castShadow ?? null,
        receiveShadow: o.receiveShadow ?? null,
      })),
      instanceGroups: doc.instanceGroups ?? null,
      partitions: doc.partitions ?? null,
    });
    const rebuiltObjects = structureKey !== this.lastStructureKey;

    if (rebuiltObjects) {
      this.lastStructureKey = structureKey;
      this.transform.detach();
      for (const ds of this.displaySurfaces.values()) {
        ds.dispose();
      }
      this.displaySurfaces.clear();
      this.crossingClipPlanes.clear();
      this.clearGroup(this.contentGroup);
      this.objectMap.clear();
      this.instanceGroupMeshes = [];
      for (const rt of this.glbRuntimes.values()) {
        rt.mixer?.stopAllAction();
      }
      this.glbRuntimes.clear();
      // Reset object-scoped asset statuses before rebuilding
      let statusChanged = false;
      for (const k of [...this.assetStatuses.keys()]) {
        if (!k.startsWith('hdr:')) {
          this.assetStatuses.delete(k);
          statusChanged = true;
        }
      }
      if (statusChanged) this.callbacks.onAssetStatusChange?.(this.getAssetStatuses());

      for (const objSpec of doc.objects) {
        const node = this.createObjectNode(objSpec);
        node.userData.sceneObjectId = objSpec.id;
        node.visible = objSpec.visible !== false;
        this.objectMap.set(objSpec.id, node);
      }

      for (const objSpec of doc.objects) {
        const node = this.objectMap.get(objSpec.id)!;
        if (objSpec.parentId && this.objectMap.has(objSpec.parentId)) {
          this.objectMap.get(objSpec.parentId)!.add(node);
        } else {
          this.contentGroup.add(node);
        }
      }

      // Mount declarative shared-mesh instanceGroups via THREE.InstancedMesh (P1/T10)
      if (doc.instanceGroups && doc.instanceGroups.length > 0) {
        const dummy = new THREE.Object3D();
        for (const groupSpec of doc.instanceGroups) {
          const expanded = expandInstanceGroup(groupSpec);
          if (expanded.length === 0) continue;
          const byProto = new Map<number, typeof expanded>();
          for (const rec of expanded) {
            const list = byProto.get(rec.prototypeIndex) ?? [];
            list.push(rec);
            byProto.set(rec.prototypeIndex, list);
          }
          for (const [protoIdx, list] of byProto.entries()) {
            const proto = groupSpec.prototypes[protoIdx];
            if (!proto || list.length === 0) continue;
            const proxySpec: Scene3DObject = {
              id: `${groupSpec.id}__${proto.id}`,
              name: proto.id,
              type: proto.type === 'glb' || proto.type === 'group' ? 'box' : proto.type,
              position: [0, 0, 0],
              rotation: [0, 0, 0],
              scale: [1, 1, 1],
              geometry: proto.geometry,
              material: proto.material,
              visible: true,
              locked: false,
            };
            const geo = buildGeometry(proxySpec);
            const matSpec = proto.material ?? {};
            const opacity = matSpec.opacity ?? 1;
            const transmission = matSpec.transmission ?? 0;
            const clearcoat = matSpec.clearcoat ?? 0;
            const sheen = matSpec.sheen ?? 0;
            const isTransparent = opacity < 1 || transmission > 0;
            const depthWrite = typeof matSpec.depthWrite === 'boolean' ? matSpec.depthWrite : !isTransparent;
            const needsPhysical = transmission > 0 || clearcoat > 0 || sheen > 0;
            const sharedMatParams = {
              color: matSpec.color ?? '#94a3b8',
              roughness: matSpec.roughness ?? 0.65,
              metalness: matSpec.metalness ?? 0.1,
              ...(matSpec.emissive ? { emissive: matSpec.emissive } : {}),
              ...(matSpec.emissiveIntensity !== undefined ? { emissiveIntensity: matSpec.emissiveIntensity } : {}),
              envMapIntensity: matSpec.envMapIntensity ?? 1,
              opacity,
              transparent: isTransparent,
              depthWrite,
              alphaTest: matSpec.alphaTest ?? 0,
              blending: matSpec.blending === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending,
              wireframe: Boolean(matSpec.wireframe),
              side: proxySpec.type === 'plane' || proxySpec.type === 'ring' ? THREE.DoubleSide : THREE.FrontSide,
            };
            const mat = needsPhysical
              ? new THREE.MeshPhysicalMaterial({
                  ...sharedMatParams,
                  clearcoat,
                  clearcoatRoughness: matSpec.clearcoatRoughness ?? 0.1,
                  sheen,
                  sheenRoughness: matSpec.sheenRoughness ?? 1,
                  sheenColor: new THREE.Color(matSpec.sheenColor ?? '#ffffff'),
                  transmission,
                  ior: matSpec.ior ?? 1.5,
                  thickness: matSpec.thickness ?? 0,
                })
              : new THREE.MeshStandardMaterial(sharedMatParams);
            const imesh = new THREE.InstancedMesh(geo, mat, list.length);
            imesh.castShadow = proxySpec.type !== 'plane' && proxySpec.type !== 'ring';
            imesh.receiveShadow = true;
            imesh.renderOrder = matSpec.renderOrder ?? (isTransparent ? 1 : 0);
            imesh.userData.instanceGroupId = groupSpec.id;
            imesh.userData.prototypeId = proto.id;
            for (let k = 0; k < list.length; k++) {
              const rec = list[k]!;
              dummy.position.set(...rec.position);
              dummy.rotation.set(...rec.rotation);
              dummy.scale.set(...rec.scale);
              dummy.updateMatrix();
              imesh.setMatrixAt(k, dummy.matrix);
            }
            imesh.instanceMatrix.needsUpdate = true;
            imesh.computeBoundingBox();
            imesh.computeBoundingSphere();
            this.contentGroup.add(imesh);
            this.instanceGroupMeshes.push({
              groupId: groupSpec.id,
              partitionId: groupSpec.partitionId,
              visible: groupSpec.visible !== false,
              mesh: imesh,
            });
          }
        }
      }
      this.updateInstanceGroupPartitions(doc);
    } else {
      for (const objSpec of doc.objects) {
        const node = this.objectMap.get(objSpec.id);
        if (node) node.visible = objSpec.visible !== false;
      }
    }

    if (!preserveCamera) {
      this.cameraTransition = null;
      this.camera.position.set(...doc.camera.position);
      this.orbit.target.set(...doc.camera.target);
      this.camera.fov = doc.camera.fov;
      this.camera.updateProjectionMatrix();
      this.orbit.update();
    }

    if (this.selectedId) {
      const target = this.resolveTargetObject3D(this.selectedId);
      if (target) {
        if (!this.interactMode) this.transform.attach(target);
      } else if (!this.selectedId.includes('::')) {
        this.selectedId = null;
        this.transform.detach();
      }
    }

    this.applyFrame(this.currentTime, false);
    if (rebuiltObjects) {
      this.resolveCoplanarDepthOffsets(doc);
    }
    if (!this.exporting) {
      this.renderCurrentFrame();
    }
  }

  /**
   * Automatically assign hardware `polygonOffset` layers to coplanar or thin overlapping
   * surfaces (e.g. crosswalks/road markings on roads, windows on walls, rugs on floors)
   * so depth-buffer Z-fighting flickering is eliminated without altering scene geometry.
   */
  private resolveCoplanarDepthOffsets(doc: Scene3DDocument) {
    this.contentGroup.updateMatrixWorld(true);
    interface MeshEntry {
      index: number;
      mesh: THREE.Mesh;
      box: THREE.Box3;
      surfaceArea: number;
      minDim: number;
      isPlanar: boolean;
    }

    const entries: MeshEntry[] = [];
    const size = new THREE.Vector3();
    for (let i = 0; i < doc.objects.length; i++) {
      const spec = doc.objects[i]!;
      if (spec.visible === false || spec.type === 'group' || spec.type === 'glb') continue;
      const node = this.objectMap.get(spec.id);
      if (!node || !(node as THREE.Mesh).isMesh) continue;
      const mesh = node as THREE.Mesh;
      const box = new THREE.Box3().setFromObject(mesh);
      if (box.isEmpty()) continue;
      box.getSize(size);
      const surfaceArea = 2 * (size.x * size.y + size.y * size.z + size.z * size.x);
      const localScale = mesh.scale;
      const geoBox = mesh.geometry.boundingBox ?? (mesh.geometry.computeBoundingBox(), mesh.geometry.boundingBox);
      const gx = geoBox ? (geoBox.max.x - geoBox.min.x) * Math.abs(localScale.x) : size.x;
      const gy = geoBox ? (geoBox.max.y - geoBox.min.y) * Math.abs(localScale.y) : size.y;
      const gz = geoBox ? (geoBox.max.z - geoBox.min.z) * Math.abs(localScale.z) : size.z;
      const minDim = Math.min(gx, gy, gz);
      const isPlanar =
        spec.type === 'plane' ||
        spec.type === 'photoPlate' ||
        spec.type === 'ring' ||
        spec.type === 'badge' ||
        minDim < 0.08;
      entries.push({ index: i, mesh, box, surfaceArea, minDim, isPlanar });
    }

    if (entries.length < 2 || entries.length > 500) return;

    // Sort largest surface first, then earlier document order first
    entries.sort((a, b) => {
      if (Math.abs(b.surfaceArea - a.surfaceArea) > 1e-3) return b.surfaceArea - a.surfaceArea;
      return a.index - b.index;
    });

    const eps = 0.015;
    const layers = new Int32Array(entries.length);
    const hasChildConflict = new Uint8Array(entries.length);

    for (let i = 0; i < entries.length; i++) {
      const small = entries[i]!;
      let bestLayer = 0;
      for (let j = 0; j < i; j++) {
        const big = entries[j]!;
        // Quick AABB overlap test with small tolerance
        if (
          small.box.min.x > big.box.max.x + eps ||
          small.box.max.x < big.box.min.x - eps ||
          small.box.min.y > big.box.max.y + eps ||
          small.box.max.y < big.box.min.y - eps ||
          small.box.min.z > big.box.max.z + eps ||
          small.box.max.z < big.box.min.z - eps
        ) {
          continue;
        }

        const ox = Math.max(0, Math.min(small.box.max.x, big.box.max.x) - Math.max(small.box.min.x, big.box.min.x));
        const oy = Math.max(0, Math.min(small.box.max.y, big.box.max.y) - Math.max(small.box.min.y, big.box.min.y));
        const oz = Math.max(0, Math.min(small.box.max.z, big.box.max.z) - Math.max(small.box.min.z, big.box.min.z));

        const coplanarY =
          ox * oz > 1e-4 &&
          (Math.abs(small.box.max.y - big.box.max.y) < eps ||
            Math.abs(small.box.min.y - big.box.min.y) < eps ||
            Math.abs(small.box.min.y - big.box.max.y) < eps ||
            Math.abs(small.box.max.y - big.box.min.y) < eps);
        const coplanarX =
          oy * oz > 1e-4 &&
          (Math.abs(small.box.max.x - big.box.max.x) < eps ||
            Math.abs(small.box.min.x - big.box.min.x) < eps ||
            Math.abs(small.box.min.x - big.box.max.x) < eps ||
            Math.abs(small.box.max.x - big.box.min.x) < eps);
        const coplanarZ =
          ox * oy > 1e-4 &&
          (Math.abs(small.box.max.z - big.box.max.z) < eps ||
            Math.abs(small.box.min.z - big.box.min.z) < eps ||
            Math.abs(small.box.min.z - big.box.max.z) < eps ||
            Math.abs(small.box.max.z - big.box.min.z) < eps);

        // Also catch rotated thin overlays (e.g., crosswalks on an angled road, windows on an angled wall)
        const thinOverlay = small.isPlanar && big.surfaceArea > small.surfaceArea * 1.4;

        if (coplanarY || coplanarX || coplanarZ || thinOverlay) {
          hasChildConflict[j] = 1;
          bestLayer = Math.max(bestLayer, layers[j]! + 1);
        }
      }
      layers[i] = Math.min(4, bestLayer);
    }

    for (let i = 0; i < entries.length; i++) {
      const layer = layers[i]!;
      const isBase = layer === 0 && hasChildConflict[i] === 1;
      if (layer === 0 && !isBase) continue;
      const mesh = entries[i]!.mesh;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of mats) {
        if (!mat) continue;
        mat.polygonOffset = true;
        if (isBase) {
          mat.polygonOffsetFactor = 1;
          mat.polygonOffsetUnits = 2;
        } else {
          mat.polygonOffsetFactor = -layer;
          mat.polygonOffsetUnits = -layer * 2;
        }
        mat.needsUpdate = true;
      }
    }
  }

  private loadImageElement(src: string): Promise<HTMLImageElement> {
    return new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error(`Failed to decode texture image: ${src.slice(0, 120)}`));
      img.src = src;
    });
  }

  private async resolveTexture(
    source: string,
    isColorMap: boolean,
    uvRepeat?: [number, number],
    uvOffset?: [number, number],
    clampToEdge = false,
  ): Promise<THREE.Texture> {
    const cacheKey = `${source}|${isColorMap ? 'srgb' : 'lin'}|${clampToEdge ? 'clamp' : 'rep'}|${uvRepeat?.join(',') ?? ''}|${uvOffset?.join(',') ?? ''}`;
    const existing = this.textureCache.get(cacheKey);
    if (existing) return existing.texture;

    let blobUrl: string | null = null;
    let img: HTMLImageElement;
    if (source.startsWith('data:image/')) {
      img = await this.loadImageElement(source);
    } else {
      const buffer = await this.readWorkspaceBuffer(source, false);
      const blob = new Blob([buffer], { type: inferImageMime(source) });
      blobUrl = URL.createObjectURL(blob);
      try {
        img = await this.loadImageElement(blobUrl);
      } catch (err) {
        URL.revokeObjectURL(blobUrl);
        throw err;
      }
    }

    const texture = new THREE.Texture(img);
    texture.colorSpace = isColorMap ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    const wrap = clampToEdge && !uvRepeat && !uvOffset ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
    texture.wrapS = wrap;
    texture.wrapT = wrap;
    if (uvRepeat) texture.repeat.set(uvRepeat[0], uvRepeat[1]);
    if (uvOffset) texture.offset.set(uvOffset[0], uvOffset[1]);
    texture.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    texture.needsUpdate = true;
    texture.userData.pi3dCachedTexture = true;

    this.textureCache.set(cacheKey, { texture, blobUrl });
    return texture;
  }

  private attachMaterialTexture(
    material: THREE.MeshPhysicalMaterial | THREE.MeshBasicMaterial,
    slot: 'map' | 'normalMap' | 'roughnessMap' | 'metalnessMap' | 'aoMap' | 'emissiveMap',
    source: string,
    uvRepeat: [number, number] | undefined,
    uvOffset: [number, number] | undefined,
    objectId: string,
    clampToEdge = false,
  ) {
    const isColorMap = slot === 'map' || slot === 'emissiveMap';
    const statusKey = `texture:${objectId}:${slot}:${source}`;
    this.setAssetStatus(statusKey, {
      path: source.startsWith('data:') ? `${objectId}.${slot}` : source,
      kind: 'texture',
      status: 'loading',
      objectId,
    });
    const task = (async () => {
      try {
        const tex = await this.resolveTexture(source, isColorMap, uvRepeat, uvOffset, clampToEdge);
        if (this.disposed) return;
        if (slot === 'map') {
          material.map = tex;
        } else if ('normalMap' in material) {
          material[slot] = tex;
        }
        material.needsUpdate = true;
        this.setAssetStatus(statusKey, {
          path: source.startsWith('data:') ? `${objectId}.${slot}` : source,
          kind: 'texture',
          status: 'ready',
          objectId,
        });
        if (!this.exporting) this.renderCurrentFrame();
      } catch (err) {
        if (this.disposed) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.setAssetStatus(statusKey, {
          path: source.startsWith('data:') ? `${objectId}.${slot}` : source,
          kind: 'texture',
          status: 'error',
          error: msg,
          objectId,
        });
      }
    })();
    this.trackAssetPromise(task);
  }

  private createObjectNode(spec: Scene3DObject): THREE.Object3D {
    if (spec.type === 'group') {
      const group = new THREE.Group();
      group.position.set(...spec.position);
      group.rotation.set(...spec.rotation);
      group.scale.set(...spec.scale);
      return group;
    }

    if (spec.type === 'displaySurface') {
      const width = spec.geometry?.width ?? 3.2;
      const height = spec.geometry?.height ?? 1.8;
      const depth = spec.geometry?.depth ?? 0.08;
      const dsSpec = spec.displaySurface;
      const bezelThickness = dsSpec?.bezelThickness ?? 0.06;
      const bezelColor = dsSpec?.bezelColor ?? '#18181b';

      const holder = new THREE.Group();
      holder.position.set(...spec.position);
      holder.rotation.set(...spec.rotation);
      holder.scale.set(...spec.scale);

      const rt = new DisplaySurfaceRuntime(spec.id, width, height, dsSpec);
      this.displaySurfaces.set(spec.id, rt);

      if (bezelThickness > 0.001) {
        const bezelGeo = new RoundedBoxGeometry(
          width + bezelThickness * 2,
          height + bezelThickness * 2,
          depth,
          4,
          Math.min(0.05, depth * 0.45),
        );
        const bezelMat = new THREE.MeshPhysicalMaterial({
          color: bezelColor,
          metalness: 0.55,
          roughness: 0.25,
          clearcoat: 0.35,
        });
        const bezel = new THREE.Mesh(bezelGeo, bezelMat);
        bezel.castShadow = spec.castShadow ?? true;
        bezel.receiveShadow = spec.receiveShadow ?? true;
        holder.add(bezel);
      }

      const screenGeo = new THREE.PlaneGeometry(width, height);
      const screenMat = new THREE.MeshBasicMaterial({
        map: rt.outputTexture,
        toneMapped: false,
      });
      const screenMesh = new THREE.Mesh(screenGeo, screenMat);
      screenMesh.name = 'display_face';
      screenMesh.position.z = depth * 0.5 + 0.003;
      holder.add(screenMesh);
      return holder;
    }

    if (spec.type === 'macWindow') {
      return createMacWindowNode(spec);
    }

    if (spec.type === 'macFolder') {
      return createMacFolderNode(spec);
    }

    if (spec.type === 'mascot') {
      return createMascotNode(spec);
    }

    if (spec.type === 'glb') {
      const holder = new THREE.Group();
      holder.position.set(...spec.position);
      holder.rotation.set(...spec.rotation);
      holder.scale.set(...spec.scale);
      const placeholder = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshStandardMaterial({ color: '#38bdf8', wireframe: true }),
      );
      holder.add(placeholder);
      const assetPath = spec.geometry?.assetPath;
      if (assetPath) {
        this.trackAssetPromise(this.mountGlbIntoHolder(holder, placeholder, assetPath, spec.id));
      } else {
        this.setAssetStatus(`glb:${spec.id}:missing`, {
          path: '(missing assetPath)',
          kind: 'glb',
          status: 'error',
          error: 'GLB object is missing geometry.assetPath',
          objectId: spec.id,
        });
      }
      return holder;
    }

    const geometry = buildGeometry(spec);
    if (!geometry.attributes.uv1 && geometry.attributes.uv) {
      geometry.setAttribute('uv1', geometry.attributes.uv);
    }

    let material: THREE.Material | THREE.Material[];
    const matSpec = spec.material ?? {};
    const opacity = matSpec.opacity ?? 1;
    const isTransparent = opacity < 1 || (matSpec.transmission ?? 0) > 0;
    const depthWrite = typeof matSpec.depthWrite === 'boolean' ? matSpec.depthWrite : !isTransparent;

    if (spec.type === 'badge') {
      const tex = createBadgeTexture(spec.geometry);
      const sideMat = new THREE.MeshStandardMaterial({
        color: spec.geometry?.accentColor || '#38bdf8',
        metalness: 0.65,
        roughness: 0.25,
      });
      const faceMat = new THREE.MeshStandardMaterial({
        map: tex,
        roughness: 0.28,
        metalness: 0.1,
        transparent: opacity < 1,
        opacity,
        depthWrite,
      });
      material = [sideMat, sideMat, sideMat, sideMat, faceMat, faceMat];
    } else if (spec.type === 'photoPlate') {
      const unlit = spec.geometry?.unlit !== false;
      const plateSrc = spec.geometry?.imageSrc || matSpec.map;
      if (unlit) {
        const basicMat = new THREE.MeshBasicMaterial({
          color: matSpec.color ?? '#ffffff',
          transparent: isTransparent,
          opacity,
          depthWrite,
          alphaTest: matSpec.alphaTest ?? 0,
          blending: matSpec.blending === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending,
          wireframe: Boolean(matSpec.wireframe),
          side: THREE.DoubleSide,
          toneMapped: false,
          fog: false,
        });
        basicMat.visible = opacity > 0.0001;
        if (plateSrc) {
          this.attachMaterialTexture(basicMat, 'map', plateSrc, matSpec.uvRepeat, matSpec.uvOffset, spec.id, true);
        }
        material = basicMat;
      } else {
        const physMat = new THREE.MeshPhysicalMaterial({
          color: matSpec.color ?? '#ffffff',
          metalness: matSpec.metalness ?? 0,
          roughness: matSpec.roughness ?? 0.85,
          clearcoat: matSpec.clearcoat ?? 0,
          clearcoatRoughness: matSpec.clearcoatRoughness ?? 0.1,
          emissive: matSpec.emissive ?? '#000000',
          emissiveIntensity: matSpec.emissiveIntensity ?? 0,
          envMapIntensity: matSpec.envMapIntensity ?? 1,
          transparent: isTransparent,
          opacity,
          depthWrite,
          alphaTest: matSpec.alphaTest ?? 0,
          blending: matSpec.blending === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending,
          wireframe: Boolean(matSpec.wireframe),
          side: THREE.DoubleSide,
        });
        physMat.visible = opacity > 0.0001;
        if (plateSrc) {
          this.attachMaterialTexture(physMat, 'map', plateSrc, matSpec.uvRepeat, matSpec.uvOffset, spec.id, true);
        }
        for (const slot of ['normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap'] as const) {
          const src = matSpec[slot];
          if (src) {
            this.attachMaterialTexture(physMat, slot, src, matSpec.uvRepeat, matSpec.uvOffset, spec.id, true);
          }
        }
        material = physMat;
      }
    } else {
      const physMat = new THREE.MeshPhysicalMaterial({
        color: matSpec.color ?? '#6366f1',
        metalness: matSpec.metalness ?? 0.25,
        roughness: matSpec.roughness ?? 0.35,
        clearcoat: matSpec.clearcoat ?? 0,
        clearcoatRoughness: matSpec.clearcoatRoughness ?? 0.1,
        emissive: matSpec.emissive ?? '#000000',
        emissiveIntensity: matSpec.emissiveIntensity ?? 0,
        sheen: matSpec.sheen ?? 0,
        sheenRoughness: matSpec.sheenRoughness ?? 1,
        sheenColor: new THREE.Color(matSpec.sheenColor ?? '#ffffff'),
        transmission: matSpec.transmission ?? 0,
        ior: matSpec.ior ?? 1.5,
        thickness: matSpec.thickness ?? 0,
        envMapIntensity: matSpec.envMapIntensity ?? 1,
        transparent: isTransparent,
        opacity,
        depthWrite,
        alphaTest: matSpec.alphaTest ?? 0,
        blending: matSpec.blending === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending,
        wireframe: Boolean(matSpec.wireframe),
        side: spec.type === 'plane' || spec.type === 'ring' ? THREE.DoubleSide : THREE.FrontSide,
      });
      for (const slot of ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap'] as const) {
        const src = matSpec[slot];
        if (src) {
          this.attachMaterialTexture(physMat, slot, src, matSpec.uvRepeat, matSpec.uvOffset, spec.id);
        }
      }
      material = physMat;
    }

    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(...spec.position);
    mesh.rotation.set(...spec.rotation);
    mesh.scale.set(...spec.scale);
    mesh.castShadow = spec.castShadow ?? (spec.type !== 'plane' && spec.type !== 'photoPlate' && spec.type !== 'ring');
    mesh.receiveShadow =
      spec.receiveShadow !== undefined
        ? spec.receiveShadow
        : !(spec.type === 'photoPlate' && spec.geometry?.unlit !== false);
    mesh.renderOrder = matSpec.renderOrder ?? (isTransparent ? 1 : 0);
    return mesh;
  }

  private async mountGlbIntoHolder(holder: THREE.Group, placeholder: THREE.Mesh, assetPath: string, objectId: string) {
    const statusKey = `glb:${objectId}:${assetPath}`;
    this.setAssetStatus(statusKey, { path: assetPath, kind: 'glb', status: 'loading', objectId });
    try {
      const buffer = await this.readWorkspaceBuffer(assetPath, true);
      if (this.disposed) return;

      const gltf = await new Promise<{ scene: THREE.Group; animations: THREE.AnimationClip[] }>((resolve, reject) => {
        this.gltfLoader.parse(
          buffer.slice(0),
          '',
          (parsed) => resolve(parsed),
          (err) => reject(err instanceof Error ? err : new Error(String(err || 'GLB parse failed'))),
        );
      });

      if (this.disposed || this.objectMap.get(objectId) !== holder) return;
      holder.remove(placeholder);
      const clips = gltf.animations ?? [];
      const { subNodes, morphMeshes, meta } = indexGlbNodes(gltf.scene, clips, objectId);
      const clipDurations: Record<string, number> = {};
      clips.forEach((c, i) => {
        const name = (c.name || '').trim() || `Animation_${i + 1}`;
        clipDurations[name] = Math.max(0, c.duration || 0);
      });
      gltf.scene.traverse((child) => {
        child.userData.sceneObjectId = objectId;
        if ((child as THREE.Mesh).isMesh) {
          const mesh = child as THREE.Mesh;
          mesh.castShadow = true;
          mesh.receiveShadow = true;
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const mat of mats) {
            if (mat && 'color' in mat && (mat as THREE.MeshStandardMaterial).color) {
              mat.userData.baseColorHex = (mat as THREE.MeshStandardMaterial).color.getHex();
            }
            if (mat && 'emissive' in mat && (mat as THREE.MeshStandardMaterial).emissive) {
              mat.userData.baseEmissiveHex = (mat as THREE.MeshStandardMaterial).emissive.getHex();
              mat.userData.baseEmissiveIntensity = (mat as THREE.MeshStandardMaterial).emissiveIntensity ?? 0;
            }
          }
        }
      });
      holder.add(gltf.scene);
      const runtime: GlbRuntime = {
        objectId,
        root: gltf.scene,
        mixer: clips.length > 0 ? new THREE.AnimationMixer(gltf.scene) : null,
        clips,
        clipDurations,
        clipActions: new Map(),
        activeClipName: null,
        activeAction: null,
        subNodes,
        morphMeshes,
        meta,
      };
      this.glbRuntimes.set(objectId, runtime);
      this.setAssetStatus(statusKey, { path: assetPath, kind: 'glb', status: 'ready', objectId });
      this.callbacks.onGlbLoaded?.(objectId, meta);
      if (this.selectedId && !this.interactMode && this.selectedId.startsWith(`${objectId}::`)) {
        const target = this.resolveTargetObject3D(this.selectedId);
        if (target) this.transform.attach(target);
      }
      this.applyFrame(this.currentTime, false);
      if (!this.exporting) this.renderCurrentFrame();
    } catch (err) {
      if (this.disposed) return;
      const msg = err instanceof Error ? err.message : String(err);
      this.setAssetStatus(statusKey, {
        path: assetPath,
        kind: 'glb',
        status: 'error',
        error: msg,
        objectId,
      });
    }
  }

  private resolveGlbClip(runtime: GlbRuntime, clipSelector: string | null | undefined): THREE.AnimationClip | null {
    if (!clipSelector || runtime.clips.length === 0) return null;
    if (clipSelector === '*') return runtime.clips[0] ?? null;
    const byName = runtime.clips.find((c, i) => ((c.name || '').trim() || `Animation_${i + 1}`) === clipSelector);
    return byName ?? null;
  }

  private setNodeTintColor(node: THREE.Object3D, hex: string | null, blend = 1) {
    node.traverse((child) => {
      if (!(child as THREE.Mesh).isMesh) return;
      const mesh = child as THREE.Mesh;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of mats) {
        if (!mat || !('color' in mat)) continue;
        const std = mat as THREE.MeshStandardMaterial;
        const baseHex = typeof std.userData.baseColorHex === 'number' ? std.userData.baseColorHex : std.color.getHex();
        if (hex && blend > 0.001) {
          this.tempColorA.setHex(baseHex);
          this.tempColorB.set(hex);
          std.color.copy(this.tempColorA).lerp(this.tempColorB, Math.min(1, Math.max(0, blend)));
        } else {
          std.color.setHex(baseHex);
        }
      }
    });
  }

  private applyFrame(timeSeconds: number, allowCameraTrack: boolean) {
    if (!this.currentDoc) return;
    const doc = this.currentDoc;
    const frame = evaluateSceneAt(doc, timeSeconds);
    this.lastEvaluatedFrame = frame;
    const objSpecMap = new Map<string, Scene3DObject>();
    for (const o of doc.objects) objSpecMap.set(o.id, o);

    // 1. Apply evaluated base + timeline transforms & reset base materials for regular objects
    for (const [id, tr] of Object.entries(frame.objects)) {
      if (this.isDraggingGizmo && id === this.selectedId) continue;
      const obj3d = this.objectMap.get(id);
      if (!obj3d) continue;
      const spec = objSpecMap.get(id);
      obj3d.position.set(...tr.position);
      obj3d.rotation.set(...tr.rotation);
      obj3d.scale.set(...tr.scale);
      if (spec) obj3d.visible = spec.visible !== false;

      if (spec?.type === 'mascot') {
        applyMascotActingState(obj3d, spec, frame.acting[id], frame.subNodes);
      }

      if ((obj3d as THREE.Mesh).isMesh && spec && spec.type !== 'badge' && spec.type !== 'glb') {
        const mats = Array.isArray((obj3d as THREE.Mesh).material)
          ? ((obj3d as THREE.Mesh).material as THREE.Material[])
          : [(obj3d as THREE.Mesh).material as THREE.Material];
        const baseMat = spec.material ?? {};
        for (const mat of mats) {
          if (!mat) continue;
          const std = mat as THREE.MeshStandardMaterial;
          if ('color' in std && std.color) {
            std.color.set(baseMat.color ?? (spec.type === 'photoPlate' ? '#ffffff' : '#6366f1'));
          }
          if ('emissive' in std && std.emissive) {
            std.emissive.set(baseMat.emissive ?? '#000000');
            std.emissiveIntensity = frame.emissiveIntensities[id] ?? baseMat.emissiveIntensity ?? 0;
          }
          if ('opacity' in std) {
            std.opacity = tr.opacity;
            const isTrans = tr.opacity < 1 || (baseMat.transmission ?? 0) > 0;
            std.transparent = isTrans;
            std.depthWrite = typeof baseMat.depthWrite === 'boolean' ? baseMat.depthWrite : !isTrans;
            std.visible = tr.opacity > 0.0001;
            (obj3d as THREE.Mesh).renderOrder = baseMat.renderOrder ?? (isTrans ? 1 : 0);
          }
        }
      }
    }

    // 1b. Apply event-driven light intensity overrides (or restore rest intensity)
    for (const [lightId, entry] of this.lightMap) {
      const intensity = frame.lightIntensities[lightId] ?? entry.spec.intensity;
      entry.light.intensity =
        entry.spec.type === 'point'
          ? intensity * 10
          : entry.spec.type === 'spot'
            ? intensity * 12
            : intensity;
    }

    // 2. Collect interaction-driven GLB clip overrides
    const interactionGlbClips = new Map<string, string | null>();
    for (const it of doc.interactions) {
      const p = this.interactionProgress.get(it.id) ?? (it.active ? 1 : 0);
      if (p < 0.05) continue;
      for (const act of it.actions) {
        if (act.glbClip !== undefined) {
          const { objectId } = splitTargetId(act.targetId);
          interactionGlbClips.set(objectId, act.glbClip);
        }
      }
    }

    // 3. Evaluate GLB AnimationMixers deterministically (multi-clip layering OR single clip) & apply sub-nodes + morph targets
    for (const [objectId, runtime] of this.glbRuntimes) {
      const spec = objSpecMap.get(objectId);
      const glbAnim = spec?.glbAnimation;
      const overrideClip = interactionGlbClips.has(objectId) ? interactionGlbClips.get(objectId) : undefined;
      const objectClipTracks = (doc.timeline.clipTracks ?? []).filter((ct) => !ct.muted && ct.objectId === objectId);

      let mixerActive = false;
      if (runtime.mixer && overrideClip === undefined && objectClipTracks.length > 0) {
        const evaluatedClips = evaluateClipTracksAt(
          objectClipTracks,
          objectId,
          timeSeconds,
          runtime.clipDurations,
        );
        // Zero out all previously created actions so inactive clips never bleed into deterministic frames
        for (const act of runtime.clipActions.values()) {
          act.setEffectiveWeight(0);
          act.enabled = false;
          act.paused = true;
        }
        runtime.activeAction = null;
        runtime.activeClipName = null;

        for (const item of evaluatedClips) {
          const threeClip = this.resolveGlbClip(runtime, item.clip);
          if (!threeClip) continue;
          const key = (threeClip.name || '').trim() || item.clip;
          let action = runtime.clipActions.get(key);
          if (!action) {
            action = runtime.mixer.clipAction(threeClip);
            runtime.clipActions.set(key, action);
          }
          action.enabled = true;
          action.paused = false;
          action.setLoop(item.loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
          action.clampWhenFinished = !item.loop;
          action.setEffectiveTimeScale(1);
          action.setEffectiveWeight(item.weight);
          action.time = item.clipTime;
          action.play();
          mixerActive = true;
        }
        if (mixerActive) {
          runtime.mixer.update(0);
        } else {
          runtime.mixer.stopAllAction();
        }
      } else {
        const clipSelector = overrideClip !== undefined
          ? overrideClip
          : glbAnim && glbAnim.enabled !== false
            ? glbAnim.clip
            : null;
        const clip = this.resolveGlbClip(runtime, clipSelector);

        if (runtime.mixer && clip) {
          mixerActive = true;
          const resolvedName = (clip.name || '').trim() || clipSelector || 'clip';
          if (runtime.activeClipName !== resolvedName || !runtime.activeAction) {
            runtime.mixer.stopAllAction();
            const action = runtime.mixer.clipAction(clip);
            const loop = glbAnim?.loop !== false;
            action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
            action.clampWhenFinished = !loop;
            action.setEffectiveWeight(1);
            action.reset().play();
            runtime.activeAction = action;
            runtime.activeClipName = resolvedName;
          }
          const speed = glbAnim?.speed ?? 1;
          const startOffset = glbAnim?.startOffset ?? 0;
          const loop = glbAnim?.loop !== false;
          const clipTime = evaluateGlbClipTime(timeSeconds, clip.duration, speed, startOffset, loop);
          runtime.mixer.setTime(clipTime);
        } else if (runtime.mixer && (runtime.activeAction || runtime.clipActions.size > 0)) {
          runtime.mixer.stopAllAction();
          runtime.activeAction = null;
          runtime.activeClipName = null;
        }
      }

      // Reset & apply morph targets (BlendShapes)
      if (runtime.morphMeshes.size > 0) {
        if (!mixerActive) {
          for (const mesh of runtime.morphMeshes.values()) {
            if (mesh.morphTargetInfluences) {
              mesh.morphTargetInfluences.fill(0);
            }
          }
        }
        const prefix = `${objectId}::`;
        for (const [key, weight] of Object.entries(frame.morphWeights)) {
          if (!key.startsWith(prefix)) continue;
          const restKey = key.slice(prefix.length);
          const hashIdx = restKey.indexOf('#');
          if (hashIdx > 0) {
            const meshName = restKey.slice(0, hashIdx);
            const morphName = restKey.slice(hashIdx + 1);
            const mesh = runtime.morphMeshes.get(meshName);
            const idx = mesh?.morphTargetDictionary?.[morphName];
            if (mesh?.morphTargetInfluences && typeof idx === 'number') {
              mesh.morphTargetInfluences[idx] = weight;
            }
          } else {
            for (const mesh of runtime.morphMeshes.values()) {
              const idx = mesh.morphTargetDictionary?.[restKey];
              if (mesh.morphTargetInfluences && typeof idx === 'number') {
                mesh.morphTargetInfluences[idx] = weight;
              }
            }
          }
        }
      }

      for (const [subName, rest] of runtime.subNodes) {
        const subKey = `${objectId}::${subName}`;
        if (this.isDraggingGizmo && this.selectedId === subKey) continue;
        const ov = spec?.subNodeOverrides?.[subName];
        const evaluated = frame.subNodes[subKey];

        if (!mixerActive) {
          rest.node.position.set(...rest.position);
          rest.node.rotation.set(...rest.rotation);
          rest.node.scale.set(...rest.scale);
        }
        const evVis = frame.visibilityOverrides[subKey];
        rest.node.visible = evVis !== undefined ? evVis : ov?.visible !== undefined ? ov.visible : rest.visible;

        if (evaluated) {
          rest.node.position.x += evaluated.position[0];
          rest.node.position.y += evaluated.position[1];
          rest.node.position.z += evaluated.position[2];
          rest.node.rotation.x += evaluated.rotation[0];
          rest.node.rotation.y += evaluated.rotation[1];
          rest.node.rotation.z += evaluated.rotation[2];
          rest.node.scale.x *= evaluated.scale[0];
          rest.node.scale.y *= evaluated.scale[1];
          rest.node.scale.z *= evaluated.scale[2];
        }

        this.setNodeTintColor(rest.node, ov?.color ?? null, ov?.color ? 1 : 0);
      }
    }

    // Apply event-driven visibility overrides on top-level objects
    for (const [targetId, vis] of Object.entries(frame.visibilityOverrides)) {
      if (targetId.includes('::')) continue;
      const obj3d = this.objectMap.get(targetId);
      if (obj3d) obj3d.visible = vis;
    }

    // 4. Apply smooth interactive state transitions (doors, hoods, headlights, toggles)
    for (const it of doc.interactions) {
      const rawP = this.interactionProgress.get(it.id) ?? (it.active ? 1 : 0);
      if (rawP <= 1e-4) continue;
      const k = applyEasing(rawP, it.easing ?? 'easeInOut');

      for (const act of it.actions) {
        if (this.isDraggingGizmo && this.selectedId === act.targetId) continue;
        const { objectId, subNodeName } = splitTargetId(act.targetId);

        if (subNodeName) {
          const rest = this.glbRuntimes.get(objectId)?.subNodes.get(subNodeName);
          if (!rest) continue;
          const node = rest.node;
          const posD = act.positionDelta ?? act.position;
          const rotD = act.rotationDelta ?? act.rotation;
          if (posD) {
            node.position.x += posD[0] * k;
            node.position.y += posD[1] * k;
            node.position.z += posD[2] * k;
          }
          if (rotD) {
            node.rotation.x += rotD[0] * k;
            node.rotation.y += rotD[1] * k;
            node.rotation.z += rotD[2] * k;
          }
          if (act.scaleMultiplier) {
            node.scale.x *= 1 + (act.scaleMultiplier[0] - 1) * k;
            node.scale.y *= 1 + (act.scaleMultiplier[1] - 1) * k;
            node.scale.z *= 1 + (act.scaleMultiplier[2] - 1) * k;
          }
          if (act.visible !== undefined && k > 0.5) {
            node.visible = act.visible;
          }
          if (act.color) {
            this.setNodeTintColor(node, act.color, k);
          }
          continue;
        }

        const obj3d = this.objectMap.get(objectId);
        if (!obj3d) continue;
        if (act.positionDelta) {
          obj3d.position.x += act.positionDelta[0] * k;
          obj3d.position.y += act.positionDelta[1] * k;
          obj3d.position.z += act.positionDelta[2] * k;
        } else if (act.position) {
          obj3d.position.x += (act.position[0] - obj3d.position.x) * k;
          obj3d.position.y += (act.position[1] - obj3d.position.y) * k;
          obj3d.position.z += (act.position[2] - obj3d.position.z) * k;
        }
        if (act.rotationDelta) {
          obj3d.rotation.x += act.rotationDelta[0] * k;
          obj3d.rotation.y += act.rotationDelta[1] * k;
          obj3d.rotation.z += act.rotationDelta[2] * k;
        } else if (act.rotation) {
          obj3d.rotation.x += (act.rotation[0] - obj3d.rotation.x) * k;
          obj3d.rotation.y += (act.rotation[1] - obj3d.rotation.y) * k;
          obj3d.rotation.z += (act.rotation[2] - obj3d.rotation.z) * k;
        }
        if (act.scaleMultiplier) {
          obj3d.scale.x *= 1 + (act.scaleMultiplier[0] - 1) * k;
          obj3d.scale.y *= 1 + (act.scaleMultiplier[1] - 1) * k;
          obj3d.scale.z *= 1 + (act.scaleMultiplier[2] - 1) * k;
        }
        if (act.visible !== undefined && k > 0.5) {
          obj3d.visible = act.visible;
        }

        if ((obj3d as THREE.Mesh).isMesh && (act.color || act.emissive || act.emissiveIntensity !== undefined || act.opacity !== undefined)) {
          const mats = Array.isArray((obj3d as THREE.Mesh).material)
            ? ((obj3d as THREE.Mesh).material as THREE.Material[])
            : [(obj3d as THREE.Mesh).material as THREE.Material];
          for (const mat of mats) {
            if (!mat) continue;
            const std = mat as THREE.MeshStandardMaterial;
            if (act.color && 'color' in std && std.color) {
              this.tempColorB.set(act.color);
              std.color.lerp(this.tempColorB, k);
            }
            if (act.emissive && 'emissive' in std && std.emissive) {
              this.tempColorB.set(act.emissive);
              std.emissive.lerp(this.tempColorB, k);
            }
            if (act.emissiveIntensity !== undefined && 'emissiveIntensity' in std) {
              std.emissiveIntensity = std.emissiveIntensity + (act.emissiveIntensity - std.emissiveIntensity) * k;
            }
            if (act.opacity !== undefined && 'opacity' in std) {
              std.opacity = std.opacity + (act.opacity - std.opacity) * k;
              std.transparent = std.opacity < 1;
            }
          }
        }
      }
    }

    // 5. Apply GLB sub-node / bone constraints (`spring`, `lookAt`, `twoBoneIk`) after mixer & interactions
    this.applyGlbConstraints(doc, frame.time);

    // 5b. Apply displaySpace boundary crossing & screen-plane clipping for actors attached to a displaySurface
    this.applyDisplaySpaceStates(doc, frame);

    this.evaluatedFocusDistance = frame.camera.focusDistance;
    this.evaluatedAperture = frame.camera.aperture;

    const hasCameraTrack =
      doc.timeline.tracks.some((t) => !t.muted && (t.targetId === '__camera__' || t.property === 'activeCamera')) ||
      Boolean(doc.timeline.events?.some((e) => e.actions.some((a) => a.property === 'activeCamera')));
    if (allowCameraTrack && hasCameraTrack && !this.isOrbiting && !this.cameraTransition && !doc.camera.locked && !doc.humanEdits.cameraLocked) {
      if (frame.camera.activeCameraId) {
        this.activeCameraId = frame.camera.activeCameraId;
      }
      this.camera.position.set(...frame.camera.position);
      this.orbit.target.set(...frame.camera.target);
      if (Math.abs(this.camera.fov - frame.camera.fov) > 0.01) {
        this.camera.fov = frame.camera.fov;
        this.camera.updateProjectionMatrix();
      }
      const roll = frame.camera.roll ?? 0;
      if (Math.abs(roll) > 1e-5) {
        this.tempVecA.copy(this.orbit.target).sub(this.camera.position).normalize();
        this.tempVecB.set(0, 1, 0);
        if (Math.abs(this.tempVecA.dot(this.tempVecB)) > 0.999) {
          this.tempVecB.set(0, 0, -1);
        }
        this.tempVecB.applyAxisAngle(this.tempVecA, roll).normalize();
        this.camera.up.copy(this.tempVecB);
        this.camera.lookAt(this.orbit.target);
      } else {
        this.camera.up.set(0, 1, 0);
        this.orbit.update();
      }
    }
    this.updateInstanceGroupPartitions(doc);
  }

  private updateInstanceGroupPartitions(doc: Scene3DDocument) {
    if (this.instanceGroupMeshes.length === 0) return;
    const camPos: [number, number, number] = [
      this.camera.position.x,
      this.camera.position.y,
      this.camera.position.z,
    ];
    const partVis = evaluatePartitionVisibility(doc.partitions, camPos);
    const culledParts = new Set(partVis.culledPartitionIds);
    for (const entry of this.instanceGroupMeshes) {
      const culled = Boolean(entry.partitionId && culledParts.has(entry.partitionId));
      entry.mesh.visible = entry.visible && !culled;
    }
  }

  private applyGlbConstraints(doc: Scene3DDocument, timeSeconds: number) {
    const constraints = doc.constraints;
    if (!constraints || constraints.length === 0) return;

    const hasGlbRef = (c: NonNullable<Scene3DDocument['constraints']>[number]): boolean => {
      if (c.type === 'spring') return c.targetId.includes('::');
      if (c.type === 'lookAt') return c.sourceId.includes('::') || Boolean(c.targetId?.includes('::'));
      return (
        c.upperId.includes('::') ||
        c.lowerId.includes('::') ||
        c.endId.includes('::') ||
        c.targetId.includes('::')
      );
    };

    const glbConstraints = constraints.filter(hasGlbRef);
    if (glbConstraints.length === 0) return;

    const toQuat = (q: THREE.Quaternion): Quat => [q.x, q.y, q.z, q.w];

    // 1. Deterministic 60Hz Spring Secondary Motion on GLB bones/sub-nodes
    for (const c of glbConstraints) {
      if (c.type !== 'spring' || c.enabled === false) continue;
      const node = this.resolveTargetObject3D(c.targetId);
      if (!node) continue;
      const { objectId } = splitTargetId(c.targetId);
      const traj = getOrComputeSpringTrajectory(doc, c, (t): SpringSampleInput => {
        const ev = evaluateSceneBaseAt(doc, t);
        const tr = ev.objects[objectId];
        return tr ? { position: tr.position, rotation: tr.rotation } : { position: [0, 0, 0], rotation: [0, 0, 0] };
      });
      const offset = sampleSpringTrajectory(traj, timeSeconds);
      node.rotation.x += offset[0];
      node.rotation.y += offset[1];
      node.rotation.z += offset[2];
    }

    // 2. LookAt Constraints involving GLB bones/sub-nodes
    for (const c of glbConstraints) {
      if (c.type !== 'lookAt') continue;
      const w = computeConstraintWeight(c.weight, c.activeRange, timeSeconds, c.enabled);
      if (w <= 0) continue;
      const srcNode = this.resolveTargetObject3D(c.sourceId);
      if (!srcNode) continue;
      this.contentGroup.updateMatrixWorld(true);
      srcNode.getWorldPosition(this.tempVecA);

      let targetPos: Vec3 | null = null;
      if (c.targetId) {
        const tgtNode = this.resolveTargetObject3D(c.targetId);
        if (tgtNode) {
          tgtNode.getWorldPosition(this.tempVecB);
          targetPos = [this.tempVecB.x, this.tempVecB.y, this.tempVecB.z];
        }
      }
      if (!targetPos && c.targetPoint) targetPos = c.targetPoint;
      if (!targetPos) continue;

      const parentQuat: Quat = srcNode.parent
        ? (srcNode.parent.getWorldQuaternion(this.tempQuatA), toQuat(this.tempQuatA))
        : [0, 0, 0, 1];
      const nextEuler = solveLookAtEuler({
        sourceWorldPos: [this.tempVecA.x, this.tempVecA.y, this.tempVecA.z],
        targetWorldPos: targetPos,
        parentWorldQuat: parentQuat,
        restLocalEuler: [srcNode.rotation.x, srcNode.rotation.y, srcNode.rotation.z],
        weight: w,
        maxYawDeg: c.maxYawDeg,
        maxPitchDeg: c.maxPitchDeg,
      });
      srcNode.rotation.set(nextEuler[0], nextEuler[1], nextEuler[2], 'XYZ');
    }

    // 3. 2-Bone Analytic IK + Contact Pin involving GLB bones/sub-nodes
    for (const c of glbConstraints) {
      if (c.type !== 'twoBoneIk') continue;
      const w = computeConstraintWeight(c.weight, c.activeRange, timeSeconds, c.enabled);
      if (w <= 0) continue;
      const upperNode = this.resolveTargetObject3D(c.upperId);
      const lowerNode = this.resolveTargetObject3D(c.lowerId);
      const endNode = this.resolveTargetObject3D(c.endId);
      const targetNode = this.resolveTargetObject3D(c.targetId);
      if (!upperNode || !lowerNode || !endNode || !targetNode) continue;

      this.contentGroup.updateMatrixWorld(true);
      upperNode.getWorldPosition(this.tempVecA);
      lowerNode.getWorldPosition(this.tempVecB);
      endNode.getWorldPosition(this.tempVecC);
      const upperPos: Vec3 = [this.tempVecA.x, this.tempVecA.y, this.tempVecA.z];
      const lowerPos: Vec3 = [this.tempVecB.x, this.tempVecB.y, this.tempVecB.z];
      const endPos: Vec3 = [this.tempVecC.x, this.tempVecC.y, this.tempVecC.z];

      targetNode.getWorldPosition(this.tempVecA);
      const rawTarget: Vec3 = [this.tempVecA.x, this.tempVecA.y, this.tempVecA.z];
      const targetPos = c.targetOffset ? vec3Add(rawTarget, c.targetOffset) : rawTarget;

      const solved = solveTwoBoneIk({
        upperWorldPos: upperPos,
        lowerWorldPos: lowerPos,
        endWorldPos: endPos,
        targetWorldPos: targetPos,
        poleHint: c.poleHint,
        weight: w,
      });

      upperNode.getWorldQuaternion(this.tempQuatA);
      const upperParentQ: Quat = upperNode.parent
        ? (upperNode.parent.getWorldQuaternion(this.tempQuatB), toQuat(this.tempQuatB))
        : [0, 0, 0, 1];
      const upperEuler = applyWorldDeltaQuatToLocalEuler(upperParentQ, toQuat(this.tempQuatA), solved.upperDeltaWorldQuat);
      upperNode.rotation.set(upperEuler[0], upperEuler[1], upperEuler[2], 'XYZ');

      this.contentGroup.updateMatrixWorld(true);
      lowerNode.getWorldQuaternion(this.tempQuatA);
      const lowerParentQ: Quat = lowerNode.parent
        ? (lowerNode.parent.getWorldQuaternion(this.tempQuatB), toQuat(this.tempQuatB))
        : [0, 0, 0, 1];
      const lowerEuler = applyWorldDeltaQuatToLocalEuler(lowerParentQ, toQuat(this.tempQuatA), solved.lowerDeltaWorldQuat);
      lowerNode.rotation.set(lowerEuler[0], lowerEuler[1], lowerEuler[2], 'XYZ');
    }
  }

  private ensurePostTargets(width: number, height: number) {
    const maxDim = Math.min(4096, this.renderer.capabilities.maxTextureSize || 4096);
    const w = Math.max(1, Math.min(maxDim, Math.round(width)));
    const h = Math.max(1, Math.min(maxDim, Math.round(height)));
    if (this.postColorRT && this.postDepthRT && this.postRtWidth === w && this.postRtHeight === h) {
      return;
    }
    this.postColorRT?.dispose();
    this.postDepthRT?.dispose();
    this.postColorRT = new THREE.WebGLRenderTarget(w, h, {
      type: this.supportsHalfFloatRT ? THREE.HalfFloatType : THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });
    this.postDepthRT = new THREE.WebGLRenderTarget(w, h, {
      type: THREE.UnsignedByteType,
      format: THREE.RGBAFormat,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });
    this.postRtWidth = w;
    this.postRtHeight = h;
  }

  private resolveFocusDistance(doc: Scene3DDocument): number {
    if (this.evaluatedFocusDistance !== undefined) return this.evaluatedFocusDistance;
    const targetId = doc.render?.dof?.focusTargetId;
    if (targetId) {
      const targetObj = this.resolveTargetObject3D(targetId);
      if (targetObj) {
        targetObj.updateMatrixWorld(true);
        targetObj.getWorldPosition(this.tempVecA);
        this.camera.getWorldDirection(this.tempVecB);
        const projected = this.tempVecA.sub(this.camera.position).dot(this.tempVecB);
        if (projected > 0.15) return projected;
      }
    }
    if (doc.render?.dof?.focusDistance !== undefined) return doc.render.dof.focusDistance;
    return Math.max(0.5, this.camera.position.distanceTo(this.orbit.target));
  }

  private setObjectClippingPlanes(node: THREE.Object3D, planes: THREE.Plane[] | null) {
    node.traverse((child) => {
      if (!(child as THREE.Mesh).isMesh) return;
      const mesh = child as THREE.Mesh;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of mats) {
        if (mat) {
          mat.clippingPlanes = planes;
        }
      }
    });
  }

  private applyDisplaySpaceStates(doc: Scene3DDocument, frame: EvaluatedSceneFrame) {
    let anyActiveClipping = false;
    this.contentGroup.updateMatrixWorld(true);

    for (const spec of doc.objects) {
      const ds = spec.displaySpace;
      if (!ds) continue;
      const node = this.objectMap.get(spec.id);
      if (!node) continue;

      const screenNode = this.objectMap.get(ds.screenId);
      const screenSpec = doc.objects.find((o) => o.id === ds.screenId);
      if (!screenNode || !screenSpec) {
        this.setObjectClippingPlanes(node, null);
        continue;
      }

      const cross = frame.crossProgress[spec.id] ?? ds.crossProgress ?? (ds.mode === 'outside' ? 1 : 0);

      if (ds.mode === 'inside' || (ds.mode === 'crossing' && cross <= 0.01)) {
        // Rendered strictly inside the screen's WebGLRenderTarget (clipped to screen aperture)
        node.visible = false;
        this.setObjectClippingPlanes(node, null);
        continue;
      }

      if (ds.mode === 'crossing' && cross < 0.99) {
        // Emerging smoothly across the front glass plane of the screen into room space
        const screenW = screenSpec.geometry?.width ?? 3.2;
        const screenH = screenSpec.geometry?.height ?? 1.8;
        const screenDepth = screenSpec.geometry?.depth ?? 0.08;
        const res = screenSpec.displaySurface?.resolution ?? [1280, 720];
        const baseZ = ds.zDepth ?? -0.22;
        const emergeZ = baseZ + cross * (Math.abs(baseZ) + 0.55) + screenDepth * 0.5;

        const localAnchor = ds.pixelPos
          ? screenPixelToDisplayLocal(ds.pixelPos[0], ds.pixelPos[1], res, [screenW, screenH], emergeZ)
          : ([0, 0, emergeZ] as Vec3);

        const worldPos = new THREE.Vector3(...localAnchor).applyMatrix4(screenNode.matrixWorld);
        if (node.parent && node.parent !== this.contentGroup) {
          node.parent.worldToLocal(worldPos);
        }
        node.position.copy(worldPos);
        node.visible = spec.visible !== false;

        // World-space clipping plane coplanar with screen front glass, keeping only the emerged +Z half
        const frontOrigin = new THREE.Vector3(0, 0, screenDepth * 0.5 + 0.002).applyMatrix4(screenNode.matrixWorld);
        const frontTip = new THREE.Vector3(0, 0, screenDepth * 0.5 + 1.002).applyMatrix4(screenNode.matrixWorld);
        const normal = frontTip.sub(frontOrigin).normalize();
        let clipPlane = this.crossingClipPlanes.get(spec.id);
        if (!clipPlane) {
          clipPlane = new THREE.Plane();
          this.crossingClipPlanes.set(spec.id, clipPlane);
        }
        clipPlane.setFromNormalAndCoplanarPoint(normal, frontOrigin);
        this.setObjectClippingPlanes(node, [clipPlane]);
        anyActiveClipping = true;
      } else {
        // Fully outside in room space
        this.setObjectClippingPlanes(node, null);
      }
    }

    this.renderer.localClippingEnabled = anyActiveClipping;
  }

  private renderDisplaySurfaces(doc: Scene3DDocument) {
    if (this.displaySurfaces.size === 0) return;
    this.contentGroup.updateMatrixWorld(true);
    const frame = this.lastEvaluatedFrame;

    for (const [screenId, rt] of this.displaySurfaces) {
      const screenSpec = doc.objects.find((o) => o.id === screenId);
      const screenNode = this.objectMap.get(screenId);
      if (!screenSpec || !screenNode || !screenNode.visible) continue;

      const attachedActors: AttachedDisplayActor[] = [];
      for (const objSpec of doc.objects) {
        if (!objSpec.displaySpace || objSpec.displaySpace.screenId !== screenId) continue;
        if (objSpec.visible === false) continue;
        const actorNode = this.objectMap.get(objSpec.id);
        if (!actorNode) continue;

        const cross = frame?.crossProgress[objSpec.id] ?? objSpec.displaySpace.crossProgress ?? (objSpec.displaySpace.mode === 'outside' ? 1 : 0);
        const wPos = new THREE.Vector3();
        const wQuat = new THREE.Quaternion();
        const wScale = new THREE.Vector3();
        actorNode.matrixWorld.decompose(wPos, wQuat, wScale);
        attachedActors.push({
          objectId: objSpec.id,
          node: actorNode,
          attachment: objSpec.displaySpace,
          crossProgress: cross,
          baseWorldPos: [wPos.x, wPos.y, wPos.z],
          baseWorldQuat: wQuat,
          baseWorldScale: [wScale.x, wScale.y, wScale.z],
        });
      }

      // Collect per-window typing overrides keyed as `<screenId>::<windowId>` or `<screenId>`
      const typingOverrides: Record<string, number> = {};
      if (frame?.typingProgress) {
        const prefix = `${screenId}::`;
        for (const [k, v] of Object.entries(frame.typingProgress)) {
          if (k.startsWith(prefix)) typingOverrides[k.slice(prefix.length)] = v;
        }
        if (frame.typingProgress[screenId] !== undefined) {
          for (const win of screenSpec.displaySurface?.windows ?? []) {
            if (typingOverrides[win.id] === undefined) typingOverrides[win.id] = frame.typingProgress[screenId]!;
          }
        }
      }

      rt.updateAndRender(
        this.renderer,
        screenSpec.displaySurface,
        this.currentTime,
        {
          ...(frame?.displayTimeOfDay[screenId] !== undefined ? { timeOfDay: frame.displayTimeOfDay[screenId] } : {}),
          ...(Object.keys(typingOverrides).length > 0 ? { typingProgress: typingOverrides } : {}),
        },
        attachedActors,
        screenNode.matrixWorld,
      );
    }
  }

  /**
   * Unified rendering path shared across live canvas preview, HD PNG export,
   * video export, and offline `renderDeterministicFrame()`.
   */
  renderCurrentFrame(options: {
    forceFullQuality?: boolean;
    qualityPresetOverride?: RenderQualityPreset;
    supersampleOverride?: RenderSupersample;
  } = {}) {
    const doc = this.currentDoc;
    if (doc) {
      this.updateInstanceGroupPartitions(doc);
      this.renderDisplaySurfaces(doc);
    }
    const configuredPreset: RenderQualityPreset = options.qualityPresetOverride ?? doc?.render?.qualityPreset ?? 'draft';

    // During live interaction in cinema mode, drop to fast studio quality; 200ms after settle, render crisp cinema!
    const liveInteractiveDrop =
      !options.forceFullQuality &&
      configuredPreset === 'cinema' &&
      (this.isOrbiting || this.isDraggingGizmo || !this.cinemaSettled);

    const effectivePreset: RenderQualityPreset = liveInteractiveDrop ? 'studio' : configuredPreset;

    const aoEnabled =
      effectivePreset === 'cinema'
        ? doc?.render?.ao?.enabled !== false
        : effectivePreset === 'studio' && doc?.render?.ao?.enabled === true;
    const dofEnabled = effectivePreset === 'cinema' && doc?.render?.dof?.enabled === true;
    const bloomEnabled = effectivePreset === 'cinema' && doc?.render?.bloom?.enabled === true;
    const vignette =
      effectivePreset === 'cinema' || effectivePreset === 'studio'
        ? doc?.render?.grade?.vignette ?? 0
        : 0;
    const subtitleScrim = doc?.render?.grade?.subtitleScrim ?? 0;

    const usePost =
      effectivePreset === 'cinema' ||
      subtitleScrim > 0.001 ||
      (effectivePreset === 'studio' && (aoEnabled || vignette > 0.001));

    if (!usePost || !doc) {
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.scene, this.camera);
      return;
    }

    const drawingSize = new THREE.Vector2();
    this.renderer.getDrawingBufferSize(drawingSize);
    const baseW = Math.max(1, Math.round(drawingSize.x));
    const baseH = Math.max(1, Math.round(drawingSize.y));
    const ss: number =
      options.forceFullQuality
        ? (options.supersampleOverride ?? doc.render?.supersample ?? 1)
        : 1;
    this.ensurePostTargets(baseW * ss, baseH * ss);
    if (!this.postColorRT || !this.postDepthRT) {
      this.renderer.setRenderTarget(null);
      this.renderer.render(this.scene, this.camera);
      return;
    }

    // Pass 1: Color render to offscreen RT
    this.renderer.setRenderTarget(this.postColorRT);
    this.renderer.clear(true, true, false);
    this.renderer.render(this.scene, this.camera);

    // Pass 2: 16-bit RG-packed camera-space depth (hiding transparent meshes & transform gizmo)
    const hiddenForDepth: THREE.Object3D[] = [];
    const hideTransparent = (root: THREE.Object3D) => {
      root.traverse((node) => {
        if (!node.visible || !(node as THREE.Mesh).isMesh) return;
        const mesh = node as THREE.Mesh;
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        const hasTransparent = mats.some((m) => {
          if (!m) return false;
          const std = m as THREE.MeshPhysicalMaterial;
          return m.transparent || m.opacity < 1 || (std.transmission ?? 0) > 0;
        });
        if (hasTransparent) {
          mesh.visible = false;
          hiddenForDepth.push(mesh);
        }
      });
    };
    const prevGizmoVis = this.transformHelper.visible;
    const prevOverride = this.scene.overrideMaterial;
    const prevBg = this.scene.background;
    const prevClearColor = new THREE.Color();
    this.renderer.getClearColor(prevClearColor);
    const prevClearAlpha = this.renderer.getClearAlpha();

    try {
      this.transformHelper.visible = false;
      hideTransparent(this.contentGroup);
      hideTransparent(this.helpersGroup);

      this.depthPackMaterial.uniforms.uNear!.value = this.camera.near;
      this.depthPackMaterial.uniforms.uFar!.value = this.camera.far;
      this.scene.background = null;
      this.scene.overrideMaterial = this.depthPackMaterial;
      // Clear depth RT with R=255, G=255 (max depth), B=0 (background sky marker)
      this.renderer.setRenderTarget(this.postDepthRT);
      this.renderer.setClearColor(0xffff00, 1);
      this.renderer.clear(true, true, false);
      this.renderer.render(this.scene, this.camera);
    } finally {
      for (const node of hiddenForDepth) node.visible = true;
      this.transformHelper.visible = prevGizmoVis;
      this.scene.overrideMaterial = prevOverride;
      this.scene.background = prevBg;
      this.renderer.setClearColor(prevClearColor, prevClearAlpha);
    }

    // Pass 3: Single fullscreen composite shader (AO + DoF + Bloom + Grade + Tone Mapping + sRGB)
    const u = this.postMaterial.uniforms;
    u.tColor!.value = this.postColorRT.texture;
    u.tDepth!.value = this.postDepthRT.texture;
    (u.uResolution!.value as THREE.Vector2).set(this.postRtWidth, this.postRtHeight);
    u.uNear!.value = this.camera.near;
    u.uFar!.value = this.camera.far;
    u.uAoEnabled!.value = aoEnabled ? 1 : 0;
    u.uAoIntensity!.value = doc.render?.ao?.intensity ?? (effectivePreset === 'studio' ? 0.25 : 0.45);
    u.uAoRadius!.value = doc.render?.ao?.radius ?? 0.55;
    u.uDofEnabled!.value = dofEnabled ? 1 : 0;
    u.uFocusDistance!.value = this.resolveFocusDistance(doc);
    u.uAperture!.value = this.evaluatedAperture ?? doc.render?.dof?.aperture ?? 0.02;
    u.uBloomEnabled!.value = bloomEnabled ? 1 : 0;
    u.uBloomThreshold!.value = doc.render?.bloom?.threshold ?? 0.85;
    u.uBloomStrength!.value = doc.render?.bloom?.strength ?? 0.35;
    u.uBloomRadius!.value = doc.render?.bloom?.radius ?? 0.5;
    u.uVignette!.value = vignette;
    u.uExposure!.value = this.resolveEffectiveExposure(doc);
    u.uSubtitleScrim!.value = subtitleScrim;
    u.uDither!.value = doc.render?.grade?.dither === false || doc.environment.toneMapping === 'none' ? 0 : 1;
    u.uToneMapping!.value = toneMappingIndex(doc.environment.toneMapping);

    this.renderer.setRenderTarget(null);
    this.renderer.clear(true, true, false);
    this.renderer.render(this.postScene, this.postCamera);
  }

  /**
   * Deterministically evaluate and render the exact scene frame at `seconds` into the WebGL canvas.
   * Uses the identical `renderCurrentFrame()` path as live `cinema` preview and HD exports.
   */
  renderDeterministicFrame(
    seconds: number,
    width?: number,
    height?: number,
    options: DeterministicRenderOptions = {},
  ): void {
    if (!this.currentDoc) return;
    const prevGizmoVis = this.transformHelper.visible;
    const prevGridVis = this.gridHelper?.visible ?? false;
    const prevFloorVis = this.floorMesh?.visible ?? false;
    const prevBg = this.scene.background;
    const prevFog = this.scene.fog;
    const prevClearColor = new THREE.Color();
    this.renderer.getClearColor(prevClearColor);
    const prevClearAlpha = this.renderer.getClearAlpha();

    try {
      this.transformHelper.visible = false;
      if (options.hideGrid !== false && this.gridHelper) this.gridHelper.visible = false;
      if (options.transparent) {
        this.scene.background = null;
        this.scene.fog = null;
        if (this.floorMesh) this.floorMesh.visible = false;
        this.renderer.setClearColor(0x000000, 0);
      }

      if (typeof width === 'number' && typeof height === 'number' && width > 0 && height > 0) {
        this.renderer.setPixelRatio(1);
        this.renderer.setSize(width, height, false);
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
      }

      this.currentTime = Math.max(0, seconds);
      this.applyFrame(this.currentTime, true);
      this.renderCurrentFrame({
        forceFullQuality: true,
        qualityPresetOverride: options.qualityPreset,
        supersampleOverride: options.supersample,
      });
    } finally {
      this.transformHelper.visible = prevGizmoVis;
      if (this.gridHelper) this.gridHelper.visible = prevGridVis;
      if (this.floorMesh) this.floorMesh.visible = prevFloorVis;
      this.scene.background = prevBg;
      this.scene.fog = prevFog;
      this.renderer.setClearColor(prevClearColor, prevClearAlpha);
    }
  }

  async exportPng(width = 1920, height = 1080, transparent = false, hideGrid = true): Promise<Blob> {
    if (!this.currentDoc) throw new Error('No active scene');
    this.exporting = true;
    const prevW = this.container.clientWidth || 1280;
    const prevH = this.container.clientHeight || 720;
    const prevPixelRatio = this.renderer.getPixelRatio();

    try {
      this.renderDeterministicFrame(this.currentTime, width, height, { hideGrid, transparent });

      return await new Promise<Blob>((resolve, reject) => {
        this.renderer.domElement.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Canvas PNG export failed'));
        }, 'image/png');
      });
    } finally {
      this.renderer.setPixelRatio(prevPixelRatio);
      this.renderer.setSize(prevW, prevH, false);
      this.camera.aspect = Math.max(1, prevW) / Math.max(1, prevH);
      this.camera.updateProjectionMatrix();
      this.exporting = false;
      this.renderCurrentFrame();
    }
  }

  async exportVideo(options: VideoExportOptions, onProgress?: (ratio: number) => void): Promise<VideoExportResult> {
    if (!this.currentDoc) throw new Error('No active scene');
    const width = Math.max(320, Math.round(options.width / 2) * 2);
    const height = Math.max(240, Math.round(options.height / 2) * 2);
    const fps = Math.max(12, Math.min(60, Math.round(options.fps)));
    const duration = Math.max(0.5, Math.min(60, options.duration));
    const totalFrames = Math.max(1, Math.round(duration * fps));

    this.exporting = true;
    const prevPlaying = this.playing;
    const prevTime = this.currentTime;
    const prevW = this.container.clientWidth || 1280;
    const prevH = this.container.clientHeight || 720;
    const prevPixelRatio = this.renderer.getPixelRatio();
    const prevGizmoVis = this.transformHelper.visible;
    const prevGridVis = this.gridHelper?.visible ?? false;

    try {
      this.playing = false;
      this.transformHelper.visible = false;
      if (options.hideGrid !== false && this.gridHelper) this.gridHelper.visible = false;

      this.renderer.setPixelRatio(1);
      this.renderer.setSize(width, height, false);
      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();

      // Path 1: Deterministic WebCodecs (H.264 MP4 or VP9 WebM) — zero dropped frames
      const webCodecsResult = await this.tryWebCodecsExport(width, height, fps, totalFrames, onProgress);
      if (webCodecsResult) {
        return { ...webCodecsResult, width, height, fps, duration };
      }

      // Path 2: Fallback MediaRecorder WebM
      const blob = await this.recordWithMediaRecorder(fps, totalFrames, onProgress);
      return { blob, ext: 'webm', width, height, fps, duration };
    } finally {
      this.transformHelper.visible = prevGizmoVis;
      if (this.gridHelper) this.gridHelper.visible = prevGridVis;
      this.renderer.setPixelRatio(prevPixelRatio);
      this.renderer.setSize(prevW, prevH, false);
      this.camera.aspect = Math.max(1, prevW) / Math.max(1, prevH);
      this.camera.updateProjectionMatrix();
      this.currentTime = prevTime;
      this.playing = prevPlaying;
      this.exporting = false;
      this.applyFrame(this.currentTime, false);
    }
  }

  private async tryWebCodecsExport(
    width: number,
    height: number,
    fps: number,
    totalFrames: number,
    onProgress?: (ratio: number) => void,
  ): Promise<{ blob: Blob; ext: 'mp4' | 'webm' } | null> {
    if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') return null;

    // Prefer H.264 MP4 (best compatibility with pi-video / OpenFilm / ffmpeg), fallback to VP9 WebM
    const h264Config: VideoEncoderConfig = {
      codec: 'avc1.640028',
      width,
      height,
      bitrate: Math.round(width * height * fps * 0.14),
      framerate: fps,
    };
    const vp9Config: VideoEncoderConfig = {
      codec: 'vp09.00.10.08',
      width,
      height,
      bitrate: Math.round(width * height * fps * 0.12),
      framerate: fps,
    };

    let format: 'mp4' | 'webm' | null = null;
    let config: VideoEncoderConfig | null = null;
    try {
      const h264Support = await VideoEncoder.isConfigSupported(h264Config);
      if (h264Support.supported) {
        format = 'mp4';
        config = h264Config;
      } else {
        const vp9Support = await VideoEncoder.isConfigSupported(vp9Config);
        if (vp9Support.supported) {
          format = 'webm';
          config = vp9Config;
        }
      }
    } catch {
      return null;
    }

    if (!format || !config) return null;

    let encodeError: Error | null = null;
    if (format === 'mp4') {
      const target = new Mp4ArrayBufferTarget();
      const muxer = new Mp4Muxer({
        target,
        video: { codec: 'avc', width, height },
        fastStart: 'in-memory',
      });
      const encoder = new VideoEncoder({
        output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
        error: (err) => {
          encodeError = err instanceof Error ? err : new Error(String(err));
        },
      });
      encoder.configure(config);

      for (let i = 0; i < totalFrames; i++) {
        if (encodeError) throw encodeError;
        const t = i / fps;
        this.applyFrame(t, true);
        this.renderCurrentFrame({ forceFullQuality: true });
        const frame = new VideoFrame(this.renderer.domElement, {
          timestamp: Math.round((i * 1_000_000) / fps),
          duration: Math.round(1_000_000 / fps),
        });
        encoder.encode(frame, { keyFrame: i % fps === 0 });
        frame.close();
        if (encoder.encodeQueueSize > 8) {
          await encoder.flush();
        }
        onProgress?.((i + 1) / totalFrames);
        if (i % 5 === 0) await new Promise((r) => setTimeout(r, 0));
      }

      await encoder.flush();
      encoder.close();
      if (encodeError) throw encodeError;
      muxer.finalize();
      return { blob: new Blob([target.buffer], { type: 'video/mp4' }), ext: 'mp4' };
    }

    const target = new WebmArrayBufferTarget();
    const muxer = new WebmMuxer({
      target,
      video: { codec: 'V_VP9', width, height, frameRate: fps },
    });
    const encoder = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (err) => {
        encodeError = err instanceof Error ? err : new Error(String(err));
      },
    });
    encoder.configure(config);

    for (let i = 0; i < totalFrames; i++) {
      if (encodeError) throw encodeError;
      const t = i / fps;
      this.applyFrame(t, true);
      this.renderCurrentFrame({ forceFullQuality: true });
      const frame = new VideoFrame(this.renderer.domElement, {
        timestamp: Math.round((i * 1_000_000) / fps),
        duration: Math.round(1_000_000 / fps),
      });
      encoder.encode(frame, { keyFrame: i % fps === 0 });
      frame.close();
      if (encoder.encodeQueueSize > 8) {
        await encoder.flush();
      }
      onProgress?.((i + 1) / totalFrames);
      if (i % 5 === 0) await new Promise((r) => setTimeout(r, 0));
    }

    await encoder.flush();
    encoder.close();
    if (encodeError) throw encodeError;
    muxer.finalize();
    return { blob: new Blob([target.buffer], { type: 'video/webm' }), ext: 'webm' };
  }

  private async recordWithMediaRecorder(
    fps: number,
    totalFrames: number,
    onProgress?: (ratio: number) => void,
  ): Promise<Blob> {
    if (typeof MediaRecorder === 'undefined' || typeof this.renderer.domElement.captureStream !== 'function') {
      throw new Error('This browser does not support WebCodecs or MediaRecorder video export');
    }
    const stream = this.renderer.domElement.captureStream(fps);
    const mimeType = MediaRecorder.isTypeSupported('video/webm;codecs=vp9')
      ? 'video/webm;codecs=vp9'
      : 'video/webm';
    const recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 6_000_000 });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) chunks.push(ev.data);
    };

    const done = new Promise<Blob>((resolve, reject) => {
      recorder.onstop = () => resolve(new Blob(chunks, { type: 'video/webm' }));
      recorder.onerror = () => reject(new Error('MediaRecorder export failed'));
    });

    recorder.start();
    const frameMs = 1000 / fps;
    for (let i = 0; i < totalFrames; i++) {
      this.applyFrame(i / fps, true);
      this.renderCurrentFrame({ forceFullQuality: true });
      onProgress?.((i + 1) / totalFrames);
      await new Promise((r) => setTimeout(r, frameMs));
    }
    recorder.stop();
    stream.getTracks().forEach((t) => t.stop());
    return done;
  }

  async exportGlb(): Promise<Blob> {
    const exporter = new GLTFExporter();
    const arrayBuffer = await exporter.parseAsync(this.contentGroup, { binary: true });
    if (!(arrayBuffer instanceof ArrayBuffer)) {
      throw new Error('GLB export did not produce binary output');
    }
    return new Blob([arrayBuffer], { type: 'model/gltf-binary' });
  }

  private findInteractionForHit(hitObject: THREE.Object3D): Scene3DInteraction | null {
    const doc = this.currentDoc;
    if (!doc || doc.interactions.length === 0) return null;
    const byTrigger = new Map<string, Scene3DInteraction>();
    for (const it of doc.interactions) {
      byTrigger.set(it.triggerId, it);
    }
    let cur: THREE.Object3D | null = hitObject;
    while (cur && cur !== this.contentGroup) {
      if (typeof cur.userData.subNodePath === 'string' && byTrigger.has(cur.userData.subNodePath)) {
        return byTrigger.get(cur.userData.subNodePath)!;
      }
      if (typeof cur.userData.sceneObjectId === 'string' && byTrigger.has(cur.userData.sceneObjectId)) {
        return byTrigger.get(cur.userData.sceneObjectId)!;
      }
      cur = cur.parent;
    }
    return null;
  }

  private raycastPointer(clientX: number, clientY: number): THREE.Intersection[] {
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    return this.raycaster.intersectObjects(this.contentGroup.children, true);
  }

  private handlePointerMove = (event: PointerEvent) => {
    if (!this.interactMode || this.isOrbiting || this.exporting || !this.currentDoc) return;
    const now = performance.now();
    if (now - this.lastHoverCheckMs < 40) return;
    this.lastHoverCheckMs = now;

    const hits = this.raycastPointer(event.clientX, event.clientY);
    let matched: Scene3DInteraction | null = null;
    for (const hit of hits) {
      matched = this.findInteractionForHit(hit.object);
      if (matched) break;
    }
    this.renderer.domElement.style.cursor = matched ? 'pointer' : '';
    const nextId = matched?.id ?? null;
    if (nextId !== this.hoveredInteractionId || matched) {
      this.hoveredInteractionId = nextId;
      this.callbacks.onHoverInteraction?.(
        matched
          ? {
              id: matched.id,
              label: matched.label,
              active: (this.interactionTargets.get(matched.id) ?? (matched.active ? 1 : 0)) >= 0.5,
            }
          : null,
        event.clientX,
        event.clientY,
      );
    }
  };

  private handlePointerDown = (event: PointerEvent) => {
    this.pointerDownPos.set(event.clientX, event.clientY);
  };

  private handlePointerUp = (event: PointerEvent) => {
    if (this.isDraggingGizmo || this.exporting) return;
    if (Math.hypot(event.clientX - this.pointerDownPos.x, event.clientY - this.pointerDownPos.y) > 5) return;
    const hits = this.raycastPointer(event.clientX, event.clientY);

    if (this.interactMode) {
      for (const hit of hits) {
        const matched = this.findInteractionForHit(hit.object);
        if (matched) {
          this.triggerInteraction(matched.id);
          return;
        }
      }
      return;
    }

    const now = performance.now();
    const isDoubleClick =
      now - this.lastClickMs < 360 &&
      Math.hypot(event.clientX - this.lastClickPos.x, event.clientY - this.lastClickPos.y) < 12;
    this.lastClickMs = now;
    this.lastClickPos.set(event.clientX, event.clientY);

    let foundId: string | null = null;
    let foundSubPath: string | null = null;
    for (const hit of hits) {
      let cur: THREE.Object3D | null = hit.object;
      while (cur && cur !== this.contentGroup) {
        if (!foundSubPath && typeof cur.userData.subNodePath === 'string') {
          foundSubPath = cur.userData.subNodePath;
        }
        if (typeof cur.userData.sceneObjectId === 'string') {
          foundId = cur.userData.sceneObjectId;
          break;
        }
        cur = cur.parent;
      }
      if (foundId) break;
    }

    // Double-clicking a GLB mesh selects the specific named sub-node directly
    const nextSelected = isDoubleClick && foundSubPath ? foundSubPath : foundId;
    this.selectObject(nextSelected);
    this.callbacks.onSelectObject?.(nextSelected);
  };

  private resize() {
    if (this.disposed || this.exporting) return;
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
  }

  private loop = (now: number) => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.loop);
    if (this.exporting) return;

    const dt = Math.min(0.1, Math.max(0, (now - this.lastTickMs) / 1000));
    this.lastTickMs = now;

    // Advance smooth interactive state transitions even when timeline playback is paused
    let interactionMoved = false;
    if (this.currentDoc && this.currentDoc.interactions.length > 0) {
      for (const it of this.currentDoc.interactions) {
        const target = this.interactionTargets.get(it.id) ?? (it.active ? 1 : 0);
        const cur = this.interactionProgress.get(it.id) ?? target;
        if (Math.abs(target - cur) > 1e-4) {
          const step = dt / Math.max(0.05, it.duration ?? 0.55);
          const next = target > cur ? Math.min(target, cur + step) : Math.max(target, cur - step);
          this.interactionProgress.set(it.id, next);
          interactionMoved = true;
        }
      }
    }

    if (this.cameraTransition && !this.isOrbiting) {
      const tr = this.cameraTransition;
      tr.elapsed += dt;
      const u = Math.min(1, tr.elapsed / tr.duration);
      const k = applyEasing(u, 'easeInOut');
      this.camera.position.lerpVectors(tr.startPos, tr.endPos, k);
      this.orbit.target.lerpVectors(tr.startTarget, tr.endTarget, k);
      this.camera.fov = tr.startFov + (tr.endFov - tr.startFov) * k;
      this.camera.updateProjectionMatrix();
      if (u >= 1) {
        this.cameraTransition = null;
      }
    }

    if (this.currentDoc && this.playing) {
      const dur = Math.max(0.5, this.currentDoc.timeline.duration || 6);
      this.currentTime += dt;
      if (this.currentDoc.timeline.loop) {
        this.currentTime = this.currentTime % dur;
      } else if (this.currentTime >= dur) {
        this.currentTime = dur;
        this.playing = false;
      }
      this.applyFrame(this.currentTime, true);
      if (now - this.lastTimeEmitMs > 60) {
        this.lastTimeEmitMs = now;
        this.onTimeUpdate?.(this.currentTime);
      }
    } else if (interactionMoved) {
      this.applyFrame(this.currentTime, false);
    }

    this.orbit.update();
    this.emitCameraAxes(false);
    this.renderCurrentFrame();
  };

  private clearGroup(group: THREE.Group) {
    const texSlots = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'emissiveMap'] as const;
    while (group.children.length > 0) {
      const child = group.children[0]!;
      group.remove(child);
      child.traverse((node) => {
        if ((node as THREE.Mesh).isMesh) {
          const mesh = node as THREE.Mesh;
          if ((node as THREE.InstancedMesh).isInstancedMesh) {
            (node as THREE.InstancedMesh).dispose();
          }
          mesh.geometry?.dispose();
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const mat of mats) {
            if (!mat) continue;
            const std = mat as unknown as Record<string, THREE.Texture | null | undefined>;
            for (const slot of texSlots) {
              const tex = std[slot];
              if (tex && tex.isTexture && !tex.userData?.pi3dCachedTexture && !tex.isRenderTargetTexture) {
                tex.dispose();
              }
            }
            mat.dispose();
          }
        }
      });
    }
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    if (this.cinemaSettleTimer !== null) {
      clearTimeout(this.cinemaSettleTimer);
      this.cinemaSettleTimer = null;
    }
    this.resizeObserver.disconnect();
    this.renderer.domElement.removeEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this.handlePointerUp);
    this.renderer.domElement.removeEventListener('pointermove', this.handlePointerMove);
    for (const rt of this.glbRuntimes.values()) {
      rt.mixer?.stopAllAction();
    }
    this.glbRuntimes.clear();
    for (const ds of this.displaySurfaces.values()) {
      ds.dispose();
    }
    this.displaySurfaces.clear();
    this.crossingClipPlanes.clear();
    this.transform.detach();
    this.transform.dispose();
    this.orbit.dispose();
    this.clearGroup(this.contentGroup);
    this.clearGroup(this.lightsGroup);
    this.clearGroup(this.helpersGroup);
    this.objectMap.clear();
    this.instanceGroupMeshes = [];
    this.lightMap.clear();
    this.glbCache.clear();
    this.assetBufferCache.clear();
    this.assetStatuses.clear();
    for (const entry of this.textureCache.values()) {
      entry.texture.dispose();
      if (entry.blobUrl) URL.revokeObjectURL(entry.blobUrl);
    }
    this.textureCache.clear();
    this.postColorRT?.dispose();
    this.postColorRT = null;
    this.postDepthRT?.dispose();
    this.postDepthRT = null;
    this.depthPackMaterial.dispose();
    this.postMaterial.dispose();
    this.postQuadGeo.dispose();
    this.envRT.dispose();
    this.pmrem.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
