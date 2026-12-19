/**
 * Declarative `.pi3d` v1 scene & motion schema, validation, and built-in starter templates.
 * Zero eval / zero external CDN assumptions — pure JSON for local-first Git workflows.
 */

export type Vec3 = [number, number, number];

export type Scene3DObjectType =
  | 'box'
  | 'roundedBox'
  | 'sphere'
  | 'cylinder'
  | 'cone'
  | 'torus'
  | 'torusKnot'
  | 'plane'
  | 'capsule'
  | 'ring'
  | 'icosahedron'
  | 'extrude'
  | 'lathe'
  | 'tube'
  | 'badge'
  | 'photoPlate'
  | 'glb'
  | 'group';

export interface Scene3DGeometryParams {
  width?: number;
  height?: number;
  depth?: number;
  radius?: number;
  radiusTop?: number;
  radiusBottom?: number;
  tube?: number;
  length?: number;
  innerRadius?: number;
  outerRadius?: number;
  segments?: number;
  /** 2D contour points (`[x, y]`) for `extrude`, or `[radius, y]` pairs for `lathe`. */
  points?: Array<[number, number]>;
  /** Optional 2D cutout holes (`[x, y][]`) for `extrude`. */
  holes?: Array<Array<[number, number]>>;
  /** 3D spline control points (`[x, y, z][]`) for `tube`. */
  path?: Vec3[];
  /** Extrude bevel & curve controls. */
  bevelSize?: number;
  bevelThickness?: number;
  bevelSegments?: number;
  smoothCurve?: boolean;
  /** Lathe sweep angle controls (radians). */
  phiStart?: number;
  phiLength?: number;
  /** Closed spline loop for `tube`. */
  closed?: boolean;
  /** Procedural canvas-textured 3D display card for `badge` objects. */
  text?: string;
  subtext?: string;
  accentColor?: string;
  bgColor?: string;
  textColor?: string;
  /** Offline image plate source (workspace-relative image path or `data:image/` URI) for `photoPlate` objects. */
  imageSrc?: string;
  /** When `true` (default for `photoPlate`), renders unlit (`MeshBasicMaterial`, `toneMapped: false`, `fog: false`). */
  unlit?: boolean;
  /** Workspace-relative `.glb` path for `glb` objects, e.g. `scenes/model.glb`. */
  assetPath?: string;
}

export type MaterialBlending = 'normal' | 'additive';

export interface Scene3DMaterial {
  color?: string;
  metalness?: number;
  roughness?: number;
  clearcoat?: number;
  clearcoatRoughness?: number;
  emissive?: string;
  emissiveIntensity?: number;
  opacity?: number;
  wireframe?: boolean;
  /** Workspace-relative texture path or `data:image/` URI. */
  map?: string;
  normalMap?: string;
  roughnessMap?: string;
  metalnessMap?: string;
  aoMap?: string;
  emissiveMap?: string;
  uvRepeat?: [number, number];
  uvOffset?: [number, number];
  /** Extended physical shading controls. */
  sheen?: number;
  sheenRoughness?: number;
  sheenColor?: string;
  transmission?: number;
  ior?: number;
  thickness?: number;
  envMapIntensity?: number;
  /** Transparency & draw-order controls. */
  depthWrite?: boolean;
  alphaTest?: number;
  renderOrder?: number;
  blending?: MaterialBlending;
}

export interface Scene3DGlbAnimation {
  /** Exact AnimationClip name inside the `.glb`, `"*"` for the first clip, or `null` to stop. */
  clip?: string | null;
  /** Playback speed multiplier (default `1`). */
  speed?: number;
  /** Whether the clip loops (default `true`). */
  loop?: boolean;
  /** Start time offset in seconds (default `0`). */
  startOffset?: number;
  /** Toggle embedded clip playback (default `true` when `clip` is set). */
  enabled?: boolean;
}

export interface Scene3DSubNodeOverride {
  /** Local position offset added to the sub-node's rest position. */
  position?: Vec3;
  /** Local Euler rotation offset (radians) added to the sub-node's rest rotation. */
  rotation?: Vec3;
  /** Local scale multiplier applied to the sub-node's rest scale (default `[1, 1, 1]`). */
  scale?: Vec3;
  /** Override visibility of this GLB sub-node. */
  visible?: boolean;
  /** Optional tint color override for meshes inside this sub-node. */
  color?: string;
}

export interface Scene3DGlbSubNodeInfo {
  name: string;
  parentName?: string | null;
  isMesh?: boolean;
}

export interface Scene3DGlbMeta {
  animations: Array<{ name: string; duration: number }>;
  subNodes: Scene3DGlbSubNodeInfo[];
}

export interface Scene3DObject {
  id: string;
  name?: string;
  type: Scene3DObjectType;
  parentId?: string | null;
  geometry?: Scene3DGeometryParams;
  position: Vec3;
  rotation: Vec3;
  scale: Vec3;
  material?: Scene3DMaterial;
  /** Embedded AnimationClip playback settings for `glb` objects. */
  glbAnimation?: Scene3DGlbAnimation;
  /** Per-sub-node transform/visibility/color overrides for `glb` objects, keyed by sub-node name. */
  subNodeOverrides?: Record<string, Scene3DSubNodeOverride>;
  /** Discovered embedded animations & named sub-nodes for `glb` objects (populated on import/load). */
  glbMeta?: Scene3DGlbMeta;
  castShadow?: boolean;
  receiveShadow?: boolean;
  visible?: boolean;
  locked?: boolean;
}

export type Scene3DLightType = 'ambient' | 'directional' | 'point' | 'spot' | 'hemisphere';

export interface Scene3DLight {
  id: string;
  type: Scene3DLightType;
  color: string;
  groundColor?: string;
  intensity: number;
  position?: Vec3;
  target?: Vec3;
  castShadow?: boolean;
  /** Half-extent of directional shadow orthographic frustum (default `16`, range `1..60`). */
  shadowExtent?: number;
  /** Shadow map depth bias (range `-0.05..0.05`). */
  shadowBias?: number;
  locked?: boolean;
}

export interface Scene3DCamera {
  position: Vec3;
  target: Vec3;
  fov: number;
  locked?: boolean;
}

export type EnvironmentPreset = 'studio' | 'sunset' | 'night' | 'minimal' | 'dawn';
export type ToneMappingMode = 'aces' | 'agx' | 'neutral' | 'none';

export interface Scene3DEnvironment {
  preset: EnvironmentPreset;
  envIntensity: number;
  /** Tone mapping operator (default `'aces'`; `'none'` preserves exact `#FFFFFF` background). */
  toneMapping?: ToneMappingMode;
  /** Optional workspace-relative `.hdr` equirectangular IBL map path. */
  hdrPath?: string | null;
  grid: boolean;
  floor: {
    enabled: boolean;
    color: string;
    roughness: number;
    y: number;
  };
  fog: {
    color: string;
    near: number;
    far: number;
  } | null;
}

export type RenderQualityPreset = 'draft' | 'studio' | 'cinema';
export type RenderSupersample = 1 | 1.5 | 2;

export interface Scene3DDofSettings {
  enabled?: boolean;
  focusDistance?: number;
  focusTargetId?: string;
  aperture?: number;
}

export interface Scene3DAoSettings {
  enabled?: boolean;
  intensity?: number;
  radius?: number;
}

export interface Scene3DBloomSettings {
  enabled?: boolean;
  threshold?: number;
  strength?: number;
  radius?: number;
}

export interface Scene3DGradeSettings {
  vignette?: number;
  exposure?: number;
}

export interface Scene3DRenderSettings {
  qualityPreset?: RenderQualityPreset;
  supersample?: RenderSupersample;
  dof?: Scene3DDofSettings;
  ao?: Scene3DAoSettings;
  bloom?: Scene3DBloomSettings;
  grade?: Scene3DGradeSettings;
}

export type TrackEasing = 'linear' | 'easeIn' | 'easeOut' | 'easeInOut';

export type TrackProperty =
  | 'position'
  | 'rotation'
  | 'scale'
  | 'opacity'
  | 'cameraPosition'
  | 'cameraTarget'
  | 'cameraFov'
  | 'cameraFocusDistance'
  | 'cameraAperture';

export interface Scene3DKeyframe {
  time: number;
  value: Vec3 | number;
}

export interface Scene3DTrack {
  id: string;
  /** Node id, or `"__camera__"` for camera tracks. */
  targetId: string;
  property: TrackProperty;
  easing?: TrackEasing;
  keyframes: Scene3DKeyframe[];
}

export type AmbientMotionKind = 'float' | 'spin' | 'orbit' | 'pulse';

export interface Scene3DAmbientMotion {
  id: string;
  targetId: string;
  kind: AmbientMotionKind;
  speed?: number;
  amplitude?: number;
  axis?: 'x' | 'y' | 'z';
}

export interface Scene3DTimeline {
  duration: number;
  fps: number;
  loop: boolean;
  tracks: Scene3DTrack[];
  ambientMotions: Scene3DAmbientMotion[];
}

export interface Scene3DInteractionAction {
  /** Target node id (`"door_fl_hinge"`) or GLB sub-node (`"car::Door_FL"`). */
  targetId: string;
  /** Smooth local position offset added when active (works for both scene objects and GLB sub-nodes). */
  positionDelta?: Vec3;
  /** Smooth local rotation offset in radians added when active (e.g. `[0, -1.15, 0]` to swing a door open). */
  rotationDelta?: Vec3;
  /** Smooth local scale multiplier when active (default `[1, 1, 1]`). */
  scaleMultiplier?: Vec3;
  /** Optional absolute position target when active (for regular scene objects; treated as delta on GLB sub-nodes). */
  position?: Vec3;
  /** Optional absolute rotation target in radians when active (for regular scene objects; treated as delta on GLB sub-nodes). */
  rotation?: Vec3;
  /** Optional visibility state when active. */
  visible?: boolean;
  /** Optional material color when active. */
  color?: string;
  /** Optional emissive color when active (e.g. headlights turning on). */
  emissive?: string;
  /** Optional emissive intensity when active. */
  emissiveIntensity?: number;
  /** Optional opacity when active. */
  opacity?: number;
  /** For `glb` targets: embedded AnimationClip name to play when active (or `null` to stop). */
  glbClip?: string | null;
}

export interface Scene3DInteraction {
  id: string;
  /** Human-readable label shown in the interactive action bar & hover hint, e.g. `"左前车门"`. */
  label: string;
  /** Clickable node id (`"door_fl"`) or GLB sub-node (`"car::Door_FL"`). Clicking any descendant also triggers it. */
  triggerId: string;
  /** Transition duration in seconds (default `0.55`). */
  duration?: number;
  /** Easing curve (default `"easeInOut"`). */
  easing?: TrackEasing;
  /** Current toggled state (`false` = rest/closed, `true` = active/open). */
  active?: boolean;
  /** Optional camera pose to smoothly move toward when activated (respects camera lock). */
  focusCamera?: { position: Vec3; target: Vec3; fov?: number } | null;
  /** Actions smoothly interpolated between rest (`0`) and active (`1`). */
  actions: Scene3DInteractionAction[];
}

export interface Scene3DHumanEdits {
  cameraLocked: boolean;
  modifiedCamera: boolean;
  lockedObjectIds: string[];
  modifiedObjectIds: string[];
}

export interface Scene3DDocument {
  schema: 'pi3d/v1';
  title: string;
  background: string;
  environment: Scene3DEnvironment;
  render?: Scene3DRenderSettings;
  camera: Scene3DCamera;
  cameras: Record<string, Scene3DCamera>;
  lights: Scene3DLight[];
  objects: Scene3DObject[];
  timeline: Scene3DTimeline;
  interactions: Scene3DInteraction[];
  humanEdits: Scene3DHumanEdits;
}

export interface NormalizeSceneDiagnostics {
  truncatedObjects: number;
  truncatedLights: number;
  truncatedTracks: number;
  truncatedAmbientMotions: number;
  truncatedInteractions: number;
}

export interface NormalizeSceneResult {
  doc: Scene3DDocument;
  warnings: string[];
  diagnostics: NormalizeSceneDiagnostics;
}

export interface Scene3DConflict {
  kind: 'camera' | 'object' | 'light';
  targetId: string;
  reason: 'locked' | 'human_modified';
  summary: string;
}

export interface Scene3DCandidate {
  createdAt: string;
  note: string;
  conflicts: Scene3DConflict[];
  appliedSummary: string[];
  proposedScene: Scene3DDocument;
}

export interface Scene3DExportRecord {
  kind: 'png' | 'mp4' | 'webm' | 'glb';
  path: string;
  width?: number;
  height?: number;
  fps?: number;
  duration?: number;
  bytes: number;
  exportedAt: string;
}

export interface Scene3DRecord {
  sceneId: string;
  title: string;
  revision: number;
  workspacePath: string | null;
  fileHash: string | null;
  updatedAt: string;
  scene: Scene3DDocument;
  pendingCandidate: Scene3DCandidate | null;
  exports: Scene3DExportRecord[];
  warnings?: string[];
}

export interface Scene3DSummary {
  sceneId: string;
  title: string;
  revision: number;
  workspacePath: string | null;
  objectCount: number;
  lockedCount: number;
  cameraLocked: boolean;
  hasPendingCandidate: boolean;
  exportCount: number;
  updatedAt: string;
}

export interface Scene3DPatchInput {
  sceneId?: string;
  title?: string;
  background?: string;
  note?: string;
  updateCamera?: Partial<Scene3DCamera>;
  upsertCameras?: Record<string, Partial<Scene3DCamera>>;
  updateEnvironment?: Partial<Omit<Scene3DEnvironment, 'floor'>> & {
    floor?: Partial<Scene3DEnvironment['floor']>;
  };
  updateRender?: Partial<Scene3DRenderSettings>;
  upsertLights?: Partial<Scene3DLight>[];
  removeLightIds?: string[];
  upsertObjects?: (Partial<Scene3DObject> & { id: string })[];
  removeObjectIds?: string[];
  setTimeline?: Partial<Pick<Scene3DTimeline, 'duration' | 'fps' | 'loop'>>;
  upsertTracks?: Scene3DTrack[];
  removeTrackIds?: string[];
  upsertAmbientMotions?: Scene3DAmbientMotion[];
  removeAmbientMotionIds?: string[];
  upsertInteractions?: Scene3DInteraction[];
  removeInteractionIds?: string[];
}

export class Scene3DError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = 'invalid_input') {
    super(message);
    this.name = 'Scene3DError';
    this.status = status;
    this.code = code;
  }
}

export const MAX_SCENE_BYTES = 4 * 1024 * 1024;

const VALID_OBJECT_TYPES = new Set<Scene3DObjectType>([
  'box',
  'roundedBox',
  'sphere',
  'cylinder',
  'cone',
  'torus',
  'torusKnot',
  'plane',
  'capsule',
  'ring',
  'icosahedron',
  'extrude',
  'lathe',
  'tube',
  'badge',
  'photoPlate',
  'glb',
  'group',
]);

const VALID_LIGHT_TYPES = new Set<Scene3DLightType>(['ambient', 'directional', 'point', 'spot', 'hemisphere']);
const VALID_ENV_PRESETS = new Set<EnvironmentPreset>(['studio', 'sunset', 'night', 'minimal', 'dawn']);
const VALID_TONE_MAPPINGS = new Set<ToneMappingMode>(['aces', 'agx', 'neutral', 'none']);
const VALID_QUALITY_PRESETS = new Set<RenderQualityPreset>(['draft', 'studio', 'cinema']);
const VALID_TRACK_PROPS = new Set<TrackProperty>([
  'position',
  'rotation',
  'scale',
  'opacity',
  'cameraPosition',
  'cameraTarget',
  'cameraFov',
  'cameraFocusDistance',
  'cameraAperture',
]);
const VALID_EASINGS = new Set<TrackEasing>(['linear', 'easeIn', 'easeOut', 'easeInOut']);
const VALID_AMBIENT_KINDS = new Set<AmbientMotionKind>(['float', 'spin', 'orbit', 'pulse']);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value: unknown, fallback: number, min = -10_000, max = 10_000): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeVec3(value: unknown, fallback: Vec3): Vec3 {
  if (!Array.isArray(value) || value.length < 3) return [...fallback] as Vec3;
  return [
    finiteNumber(value[0], fallback[0]),
    finiteNumber(value[1], fallback[1]),
    finiteNumber(value[2], fallback[2]),
  ];
}

function normalizeColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (trimmed === 'transparent' || trimmed === 'auto') return trimmed;
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
  return fallback;
}

export function normalizeId(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const clean = value.trim().slice(0, 160);
  return clean || fallback;
}

export function normalizeGlbAnimation(raw: unknown): Scene3DGlbAnimation | undefined {
  if (!isRecord(raw)) return undefined;
  const clip =
    raw.clip === null
      ? null
      : typeof raw.clip === 'string' && raw.clip.trim()
        ? raw.clip.trim().slice(0, 120)
        : undefined;
  const speed = typeof raw.speed === 'number' && Number.isFinite(raw.speed) ? finiteNumber(raw.speed, 1, -10, 10) : 1;
  const loop = typeof raw.loop === 'boolean' ? raw.loop : true;
  const startOffset =
    typeof raw.startOffset === 'number' && Number.isFinite(raw.startOffset)
      ? finiteNumber(raw.startOffset, 0, -600, 600)
      : 0;
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : clip !== null && clip !== undefined;
  return {
    ...(clip !== undefined ? { clip } : {}),
    speed,
    loop,
    startOffset,
    enabled,
  };
}

export function normalizeSubNodeOverride(raw: unknown): Scene3DSubNodeOverride | null {
  if (!isRecord(raw)) return null;
  const out: Scene3DSubNodeOverride = {};
  if (Array.isArray(raw.position) && raw.position.length >= 3) out.position = normalizeVec3(raw.position, [0, 0, 0]);
  if (Array.isArray(raw.rotation) && raw.rotation.length >= 3) out.rotation = normalizeVec3(raw.rotation, [0, 0, 0]);
  if (Array.isArray(raw.scale) && raw.scale.length >= 3) out.scale = normalizeVec3(raw.scale, [1, 1, 1]);
  if (typeof raw.visible === 'boolean') out.visible = raw.visible;
  if (typeof raw.color === 'string') {
    const c = normalizeColor(raw.color, '');
    if (c && c !== 'auto' && c !== 'transparent') out.color = c;
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function normalizeSubNodeOverrides(raw: unknown): Record<string, Scene3DSubNodeOverride> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, Scene3DSubNodeOverride> = {};
  const entries = Object.entries(raw).slice(0, 120);
  for (const [key, val] of entries) {
    const cleanKey = key.trim().slice(0, 120);
    if (!cleanKey) continue;
    const norm = normalizeSubNodeOverride(val);
    if (norm) out[cleanKey] = norm;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeGlbMeta(raw: unknown): Scene3DGlbMeta | undefined {
  if (!isRecord(raw)) return undefined;
  const animations: Array<{ name: string; duration: number }> = [];
  if (Array.isArray(raw.animations)) {
    for (const item of raw.animations.slice(0, 64)) {
      if (!isRecord(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
      animations.push({
        name: item.name.trim().slice(0, 120),
        duration: finiteNumber(item.duration, 1, 0, 3600),
      });
    }
  }
  const subNodes: Scene3DGlbSubNodeInfo[] = [];
  if (Array.isArray(raw.subNodes)) {
    for (const item of raw.subNodes.slice(0, 120)) {
      if (!isRecord(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
      subNodes.push({
        name: item.name.trim().slice(0, 120),
        ...(typeof item.parentName === 'string' && item.parentName.trim()
          ? { parentName: item.parentName.trim().slice(0, 120) }
          : { parentName: null }),
        ...(typeof item.isMesh === 'boolean' ? { isMesh: item.isMesh } : {}),
      });
    }
  }
  if (animations.length === 0 && subNodes.length === 0) return undefined;
  return { animations, subNodes };
}

export function normalizeInteractionAction(raw: unknown): Scene3DInteractionAction | null {
  if (!isRecord(raw)) return null;
  const targetId = normalizeId(raw.targetId, '');
  if (!targetId) return null;
  const out: Scene3DInteractionAction = { targetId };
  if (Array.isArray(raw.positionDelta) && raw.positionDelta.length >= 3) {
    out.positionDelta = normalizeVec3(raw.positionDelta, [0, 0, 0]);
  }
  if (Array.isArray(raw.rotationDelta) && raw.rotationDelta.length >= 3) {
    out.rotationDelta = normalizeVec3(raw.rotationDelta, [0, 0, 0]);
  }
  if (Array.isArray(raw.scaleMultiplier) && raw.scaleMultiplier.length >= 3) {
    out.scaleMultiplier = normalizeVec3(raw.scaleMultiplier, [1, 1, 1]);
  }
  if (Array.isArray(raw.position) && raw.position.length >= 3) {
    out.position = normalizeVec3(raw.position, [0, 0, 0]);
  }
  if (Array.isArray(raw.rotation) && raw.rotation.length >= 3) {
    out.rotation = normalizeVec3(raw.rotation, [0, 0, 0]);
  }
  if (typeof raw.visible === 'boolean') out.visible = raw.visible;
  if (typeof raw.color === 'string') {
    const c = normalizeColor(raw.color, '');
    if (c && c !== 'auto' && c !== 'transparent') out.color = c;
  }
  if (typeof raw.emissive === 'string') {
    const c = normalizeColor(raw.emissive, '');
    if (c && c !== 'auto' && c !== 'transparent') out.emissive = c;
  }
  if (typeof raw.emissiveIntensity === 'number' && Number.isFinite(raw.emissiveIntensity)) {
    out.emissiveIntensity = finiteNumber(raw.emissiveIntensity, 0, 0, 10);
  }
  if (typeof raw.opacity === 'number' && Number.isFinite(raw.opacity)) {
    out.opacity = finiteNumber(raw.opacity, 1, 0, 1);
  }
  if (raw.glbClip === null) {
    out.glbClip = null;
  } else if (typeof raw.glbClip === 'string' && raw.glbClip.trim()) {
    out.glbClip = raw.glbClip.trim().slice(0, 120);
  }
  return out;
}

export function normalizeInteraction(raw: unknown, index: number): Scene3DInteraction | null {
  if (!isRecord(raw)) return null;
  const triggerId = normalizeId(raw.triggerId, '');
  if (!triggerId) return null;
  const rawActions = Array.isArray(raw.actions) ? raw.actions : [];
  const actions: Scene3DInteractionAction[] = [];
  for (const act of rawActions.slice(0, 32)) {
    const norm = normalizeInteractionAction(act);
    if (norm) actions.push(norm);
  }
  if (actions.length === 0) return null;
  const easing = typeof raw.easing === 'string' && VALID_EASINGS.has(raw.easing as TrackEasing)
    ? (raw.easing as TrackEasing)
    : 'easeInOut';
  let focusCamera: { position: Vec3; target: Vec3; fov?: number } | null | undefined;
  if (raw.focusCamera === null) {
    focusCamera = null;
  } else if (isRecord(raw.focusCamera) && Array.isArray(raw.focusCamera.position) && Array.isArray(raw.focusCamera.target)) {
    focusCamera = {
      position: normalizeVec3(raw.focusCamera.position, [5, 3, 6]),
      target: normalizeVec3(raw.focusCamera.target, [0, 0.8, 0]),
      ...(typeof raw.focusCamera.fov === 'number' ? { fov: finiteNumber(raw.focusCamera.fov, 42, 15, 110) } : {}),
    };
  }
  return {
    id: normalizeId(raw.id, `interaction-${index + 1}`),
    label: typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 60) : `动作 ${index + 1}`,
    triggerId,
    duration: finiteNumber(raw.duration, 0.55, 0.05, 10),
    easing,
    active: Boolean(raw.active),
    ...(focusCamera !== undefined ? { focusCamera } : {}),
    actions,
  };
}

export function normalizeCamera(raw: unknown, fallback?: Scene3DCamera): Scene3DCamera {
  const base: Scene3DCamera = fallback ?? { position: [5.5, 3.8, 7.2], target: [0, 0.8, 0], fov: 42, locked: false };
  if (!isRecord(raw)) return { position: [...base.position], target: [...base.target], fov: base.fov, locked: !!base.locked };
  return {
    position: normalizeVec3(raw.position, base.position),
    target: normalizeVec3(raw.target, base.target),
    fov: finiteNumber(raw.fov, base.fov, 15, 110),
    locked: typeof raw.locked === 'boolean' ? raw.locked : !!base.locked,
  };
}

function normalizeTextureSource(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed.length <= 6_000_000 ? trimmed : undefined;
  }
  if (trimmed.length > 512 || /^[a-z]+:/i.test(trimmed) || trimmed.startsWith('/') || /[\\\x00-\x1f]/.test(trimmed)) {
    return undefined;
  }
  const parts = trimmed.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return undefined;
  if (!/\.(png|jpe?g|webp)$/i.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeHdrPath(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 512 || /^[a-z]+:/i.test(trimmed) || trimmed.startsWith('/') || /[\\\x00-\x1f]/.test(trimmed)) {
    return undefined;
  }
  const parts = trimmed.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return undefined;
  if (!/\.hdr$/i.test(trimmed)) return undefined;
  return trimmed;
}

function normalizeVec2(value: unknown, fallback: [number, number], min: number, max: number): [number, number] {
  if (!Array.isArray(value) || value.length < 2) return [...fallback] as [number, number];
  return [
    finiteNumber(value[0], fallback[0], min, max),
    finiteNumber(value[1], fallback[1], min, max),
  ];
}

export function normalizeRenderSettings(raw: unknown): Scene3DRenderSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Scene3DRenderSettings = {};
  if (typeof raw.qualityPreset === 'string' && VALID_QUALITY_PRESETS.has(raw.qualityPreset as RenderQualityPreset)) {
    out.qualityPreset = raw.qualityPreset as RenderQualityPreset;
  }
  if (raw.supersample === 1 || raw.supersample === 1.5 || raw.supersample === 2) {
    out.supersample = raw.supersample;
  }
  if (isRecord(raw.dof)) {
    const dof: Scene3DDofSettings = {};
    if (typeof raw.dof.enabled === 'boolean') dof.enabled = raw.dof.enabled;
    if (typeof raw.dof.focusDistance === 'number' && Number.isFinite(raw.dof.focusDistance)) {
      dof.focusDistance = finiteNumber(raw.dof.focusDistance, 6, 0.1, 500);
    }
    if (typeof raw.dof.focusTargetId === 'string' && raw.dof.focusTargetId.trim()) {
      dof.focusTargetId = raw.dof.focusTargetId.trim().slice(0, 160);
    }
    if (typeof raw.dof.aperture === 'number' && Number.isFinite(raw.dof.aperture)) {
      dof.aperture = finiteNumber(raw.dof.aperture, 0.02, 0, 0.2);
    }
    if (Object.keys(dof).length > 0) out.dof = dof;
  }
  if (isRecord(raw.ao)) {
    const ao: Scene3DAoSettings = {};
    if (typeof raw.ao.enabled === 'boolean') ao.enabled = raw.ao.enabled;
    if (typeof raw.ao.intensity === 'number' && Number.isFinite(raw.ao.intensity)) {
      ao.intensity = finiteNumber(raw.ao.intensity, 0.45, 0, 2);
    }
    if (typeof raw.ao.radius === 'number' && Number.isFinite(raw.ao.radius)) {
      ao.radius = finiteNumber(raw.ao.radius, 0.5, 0.05, 5);
    }
    if (Object.keys(ao).length > 0) out.ao = ao;
  }
  if (isRecord(raw.bloom)) {
    const bloom: Scene3DBloomSettings = {};
    if (typeof raw.bloom.enabled === 'boolean') bloom.enabled = raw.bloom.enabled;
    if (typeof raw.bloom.threshold === 'number' && Number.isFinite(raw.bloom.threshold)) {
      bloom.threshold = finiteNumber(raw.bloom.threshold, 0.85, 0, 5);
    }
    if (typeof raw.bloom.strength === 'number' && Number.isFinite(raw.bloom.strength)) {
      bloom.strength = finiteNumber(raw.bloom.strength, 0.35, 0, 3);
    }
    if (typeof raw.bloom.radius === 'number' && Number.isFinite(raw.bloom.radius)) {
      bloom.radius = finiteNumber(raw.bloom.radius, 0.5, 0, 2);
    }
    if (Object.keys(bloom).length > 0) out.bloom = bloom;
  }
  if (isRecord(raw.grade)) {
    const grade: Scene3DGradeSettings = {};
    if (typeof raw.grade.vignette === 'number' && Number.isFinite(raw.grade.vignette)) {
      grade.vignette = finiteNumber(raw.grade.vignette, 0, 0, 1);
    }
    if (typeof raw.grade.exposure === 'number' && Number.isFinite(raw.grade.exposure)) {
      grade.exposure = finiteNumber(raw.grade.exposure, 1, 0.1, 4);
    }
    if (Object.keys(grade).length > 0) out.grade = grade;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeLight(raw: unknown, index: number): Scene3DLight {
  const obj = isRecord(raw) ? raw : {};
  const type = typeof obj.type === 'string' && VALID_LIGHT_TYPES.has(obj.type as Scene3DLightType)
    ? (obj.type as Scene3DLightType)
    : 'directional';
  const hasTarget = (type === 'spot' || type === 'directional') && Array.isArray(obj.target) && obj.target.length >= 3;
  return {
    id: normalizeId(obj.id, `light-${index + 1}`),
    type,
    color: normalizeColor(obj.color, '#ffffff'),
    ...(type === 'hemisphere' ? { groundColor: normalizeColor(obj.groundColor, '#1e293b') } : {}),
    intensity: finiteNumber(obj.intensity, type === 'ambient' ? 0.55 : 1.6, 0, 20),
    ...(type !== 'ambient' ? { position: normalizeVec3(obj.position, [6, 9, 6]) } : {}),
    ...(type === 'spot'
      ? { target: normalizeVec3(obj.target, [0, 0, 0]) }
      : hasTarget
        ? { target: normalizeVec3(obj.target, [0, 0, 0]) }
        : {}),
    castShadow: typeof obj.castShadow === 'boolean' ? obj.castShadow : type === 'directional',
    ...(type === 'directional' && typeof obj.shadowExtent === 'number' && Number.isFinite(obj.shadowExtent)
      ? { shadowExtent: finiteNumber(obj.shadowExtent, 16, 1, 60) }
      : {}),
    ...(typeof obj.shadowBias === 'number' && Number.isFinite(obj.shadowBias)
      ? { shadowBias: finiteNumber(obj.shadowBias, -0.0003, -0.05, 0.05) }
      : {}),
    locked: Boolean(obj.locked),
  };
}

export function normalizeObject(raw: unknown, index: number, warnings?: string[]): Scene3DObject {
  const obj = isRecord(raw) ? raw : {};
  const objIdForWarn = normalizeId(obj.id, `obj-${index + 1}`);
  const hasKnownType = typeof obj.type === 'string' && VALID_OBJECT_TYPES.has(obj.type as Scene3DObjectType);
  if (typeof obj.type === 'string' && obj.type.trim() && !hasKnownType) {
    warnings?.push(`Object "${objIdForWarn}" has unsupported type "${obj.type.trim()}"; fell back to "box".`);
  }
  const type: Scene3DObjectType = hasKnownType ? (obj.type as Scene3DObjectType) : 'box';

  let geometry: Scene3DGeometryParams | undefined;
  if (isRecord(obj.geometry)) {
    geometry = {};
    for (const key of [
      'width',
      'height',
      'depth',
      'radius',
      'radiusTop',
      'radiusBottom',
      'tube',
      'length',
      'innerRadius',
      'outerRadius',
      'segments',
      'bevelSize',
      'bevelThickness',
      'bevelSegments',
      'phiStart',
      'phiLength',
    ] as const) {
      if (typeof obj.geometry[key] === 'number' && Number.isFinite(obj.geometry[key])) {
        const min =
          key === 'phiStart' || key === 'bevelSize' || key === 'bevelThickness'
            ? 0
            : (type === 'tube' && key === 'radius') || key === 'tube'
              ? 0.001
              : 0.01;
        geometry[key] = finiteNumber(obj.geometry[key], 1, min, 500);
      }
    }
    if (Array.isArray(obj.geometry.points)) {
      if (obj.geometry.points.length > 256) {
        warnings?.push(`Object "${objIdForWarn}" geometry.points truncated from ${obj.geometry.points.length} to 256.`);
      }
      const pts: Array<[number, number]> = [];
      for (const p of obj.geometry.points.slice(0, 256)) {
        if (Array.isArray(p) && p.length >= 2) {
          pts.push([finiteNumber(p[0], 0, -500, 500), finiteNumber(p[1], 0, -500, 500)]);
        }
      }
      if (pts.length > 0) geometry.points = pts;
    }
    if (Array.isArray(obj.geometry.holes)) {
      if (obj.geometry.holes.length > 16) {
        warnings?.push(`Object "${objIdForWarn}" geometry.holes truncated from ${obj.geometry.holes.length} to 16.`);
      }
      const holes: Array<Array<[number, number]>> = [];
      for (const hole of obj.geometry.holes.slice(0, 16)) {
        if (!Array.isArray(hole)) continue;
        const hPts: Array<[number, number]> = [];
        for (const p of hole.slice(0, 128)) {
          if (Array.isArray(p) && p.length >= 2) {
            hPts.push([finiteNumber(p[0], 0, -500, 500), finiteNumber(p[1], 0, -500, 500)]);
          }
        }
        if (hPts.length >= 3) holes.push(hPts);
      }
      if (holes.length > 0) geometry.holes = holes;
    }
    if (Array.isArray(obj.geometry.path)) {
      if (obj.geometry.path.length > 128) {
        warnings?.push(`Object "${objIdForWarn}" geometry.path truncated from ${obj.geometry.path.length} to 128.`);
      }
      const pathPts: Vec3[] = [];
      for (const p of obj.geometry.path.slice(0, 128)) {
        if (Array.isArray(p) && p.length >= 3) {
          pathPts.push(normalizeVec3(p, [0, 0, 0]));
        }
      }
      if (pathPts.length >= 2) geometry.path = pathPts;
    }
    if (typeof obj.geometry.smoothCurve === 'boolean') geometry.smoothCurve = obj.geometry.smoothCurve;
    if (typeof obj.geometry.closed === 'boolean') geometry.closed = obj.geometry.closed;
    if (typeof obj.geometry.text === 'string') geometry.text = obj.geometry.text.slice(0, 120);
    if (typeof obj.geometry.subtext === 'string') geometry.subtext = obj.geometry.subtext.slice(0, 200);
    if (typeof obj.geometry.accentColor === 'string') geometry.accentColor = normalizeColor(obj.geometry.accentColor, '#38bdf8');
    if (typeof obj.geometry.bgColor === 'string') geometry.bgColor = normalizeColor(obj.geometry.bgColor, '#0f172a');
    if (typeof obj.geometry.textColor === 'string') geometry.textColor = normalizeColor(obj.geometry.textColor, '#f8fafc');
    if (typeof obj.geometry.imageSrc === 'string' && obj.geometry.imageSrc.trim()) {
      const normalizedImg = normalizeTextureSource(obj.geometry.imageSrc);
      if (normalizedImg) {
        geometry.imageSrc = normalizedImg;
      } else {
        warnings?.push(`Object "${objIdForWarn}" geometry.imageSrc rejected (must be offline workspace image path or data:image/ URI <= 6MB).`);
      }
    }
    if (typeof obj.geometry.unlit === 'boolean') geometry.unlit = obj.geometry.unlit;
    if (typeof obj.geometry.assetPath === 'string') geometry.assetPath = obj.geometry.assetPath.trim().slice(0, 512);
  }

  let material: Scene3DMaterial | undefined;
  if (isRecord(obj.material)) {
    const m = obj.material;
    const map = normalizeTextureSource(m.map);
    const normalMap = normalizeTextureSource(m.normalMap);
    const roughnessMap = normalizeTextureSource(m.roughnessMap);
    const metalnessMap = normalizeTextureSource(m.metalnessMap);
    const aoMap = normalizeTextureSource(m.aoMap);
    const emissiveMap = normalizeTextureSource(m.emissiveMap);
    const sheenColor = typeof m.sheenColor === 'string' ? normalizeColor(m.sheenColor, '') : '';
    material = {
      color: normalizeColor(m.color, type === 'photoPlate' ? '#ffffff' : '#6366f1'),
      metalness: finiteNumber(m.metalness, 0.2, 0, 1),
      roughness: finiteNumber(m.roughness, 0.35, 0, 1),
      ...(typeof m.clearcoat === 'number' ? { clearcoat: finiteNumber(m.clearcoat, 0, 0, 1) } : {}),
      ...(typeof m.clearcoatRoughness === 'number'
        ? { clearcoatRoughness: finiteNumber(m.clearcoatRoughness, 0.1, 0, 1) }
        : {}),
      ...(typeof m.emissive === 'string' ? { emissive: normalizeColor(m.emissive, '#000000') } : {}),
      ...(typeof m.emissiveIntensity === 'number' ? { emissiveIntensity: finiteNumber(m.emissiveIntensity, 0, 0, 10) } : {}),
      ...(typeof m.opacity === 'number' ? { opacity: finiteNumber(m.opacity, 1, 0, 1) } : {}),
      ...(typeof m.wireframe === 'boolean' ? { wireframe: m.wireframe } : {}),
      ...(map ? { map } : {}),
      ...(normalMap ? { normalMap } : {}),
      ...(roughnessMap ? { roughnessMap } : {}),
      ...(metalnessMap ? { metalnessMap } : {}),
      ...(aoMap ? { aoMap } : {}),
      ...(emissiveMap ? { emissiveMap } : {}),
      ...(Array.isArray(m.uvRepeat) && m.uvRepeat.length >= 2 ? { uvRepeat: normalizeVec2(m.uvRepeat, [1, 1], 0.01, 100) } : {}),
      ...(Array.isArray(m.uvOffset) && m.uvOffset.length >= 2 ? { uvOffset: normalizeVec2(m.uvOffset, [0, 0], -100, 100) } : {}),
      ...(typeof m.sheen === 'number' && Number.isFinite(m.sheen) ? { sheen: finiteNumber(m.sheen, 0, 0, 1) } : {}),
      ...(typeof m.sheenRoughness === 'number' && Number.isFinite(m.sheenRoughness)
        ? { sheenRoughness: finiteNumber(m.sheenRoughness, 1, 0, 1) }
        : {}),
      ...(sheenColor && sheenColor !== 'auto' && sheenColor !== 'transparent' ? { sheenColor } : {}),
      ...(typeof m.transmission === 'number' && Number.isFinite(m.transmission)
        ? { transmission: finiteNumber(m.transmission, 0, 0, 1) }
        : {}),
      ...(typeof m.ior === 'number' && Number.isFinite(m.ior) ? { ior: finiteNumber(m.ior, 1.5, 1, 2.333) } : {}),
      ...(typeof m.thickness === 'number' && Number.isFinite(m.thickness)
        ? { thickness: finiteNumber(m.thickness, 0, 0, 100) }
        : {}),
      ...(typeof m.envMapIntensity === 'number' && Number.isFinite(m.envMapIntensity)
        ? { envMapIntensity: finiteNumber(m.envMapIntensity, 1, 0, 5) }
        : {}),
      ...(typeof m.depthWrite === 'boolean' ? { depthWrite: m.depthWrite } : {}),
      ...(typeof m.alphaTest === 'number' && Number.isFinite(m.alphaTest)
        ? { alphaTest: finiteNumber(m.alphaTest, 0, 0, 1) }
        : {}),
      ...(typeof m.renderOrder === 'number' && Number.isFinite(m.renderOrder)
        ? { renderOrder: Math.round(finiteNumber(m.renderOrder, 0, -1000, 1000)) }
        : {}),
      ...(m.blending === 'normal' || m.blending === 'additive' ? { blending: m.blending } : {}),
    };
  }

  const glbAnimation = normalizeGlbAnimation(obj.glbAnimation);
  const subNodeOverrides = normalizeSubNodeOverrides(obj.subNodeOverrides);
  const glbMeta = normalizeGlbMeta(obj.glbMeta);

  return {
    id: objIdForWarn,
    ...(typeof obj.name === 'string' && obj.name.trim() ? { name: obj.name.trim().slice(0, 80) } : {}),
    type,
    ...(typeof obj.parentId === 'string' && obj.parentId.trim() ? { parentId: obj.parentId.trim().slice(0, 80) } : {}),
    ...(geometry ? { geometry } : {}),
    position: normalizeVec3(obj.position, [0, 0.5, 0]),
    rotation: normalizeVec3(obj.rotation, [0, 0, 0]),
    scale: normalizeVec3(obj.scale, [1, 1, 1]),
    ...(material ? { material } : {}),
    ...(glbAnimation ? { glbAnimation } : {}),
    ...(subNodeOverrides ? { subNodeOverrides } : {}),
    ...(glbMeta ? { glbMeta } : {}),
    castShadow: typeof obj.castShadow === 'boolean' ? obj.castShadow : true,
    receiveShadow: typeof obj.receiveShadow === 'boolean' ? obj.receiveShadow : true,
    visible: typeof obj.visible === 'boolean' ? obj.visible : true,
    locked: Boolean(obj.locked),
  };
}

export function normalizeTrack(raw: unknown, index: number): Scene3DTrack | null {
  if (!isRecord(raw)) return null;
  const property = typeof raw.property === 'string' && VALID_TRACK_PROPS.has(raw.property as TrackProperty)
    ? (raw.property as TrackProperty)
    : null;
  if (!property) return null;
  const targetId = normalizeId(raw.targetId, property.startsWith('camera') ? '__camera__' : '');
  if (!targetId) return null;
  const isScalar =
    property === 'opacity' ||
    property === 'cameraFov' ||
    property === 'cameraFocusDistance' ||
    property === 'cameraAperture';
  const rawFrames = Array.isArray(raw.keyframes) ? raw.keyframes : [];
  const keyframes: Scene3DKeyframe[] = [];
  for (const frame of rawFrames) {
    if (!isRecord(frame) || typeof frame.time !== 'number' || !Number.isFinite(frame.time)) continue;
    const time = Math.max(0, Math.min(600, frame.time));
    let value: Vec3 | number;
    if (isScalar) {
      if (property === 'cameraFov') value = finiteNumber(frame.value, 42, 15, 110);
      else if (property === 'cameraFocusDistance') value = finiteNumber(frame.value, 6, 0.1, 500);
      else if (property === 'cameraAperture') value = finiteNumber(frame.value, 0.02, 0, 0.2);
      else value = finiteNumber(frame.value, 1, 0, 1);
    } else {
      value = normalizeVec3(frame.value, [0, 0, 0]);
    }
    keyframes.push({ time, value });
  }
  keyframes.sort((a, b) => a.time - b.time);
  if (keyframes.length === 0) return null;
  const easing = typeof raw.easing === 'string' && VALID_EASINGS.has(raw.easing as TrackEasing)
    ? (raw.easing as TrackEasing)
    : 'easeInOut';
  return {
    id: normalizeId(raw.id, `track-${index + 1}`),
    targetId,
    property,
    easing,
    keyframes,
  };
}

export function normalizeAmbientMotion(raw: unknown, index: number): Scene3DAmbientMotion | null {
  if (!isRecord(raw)) return null;
  const kind = typeof raw.kind === 'string' && VALID_AMBIENT_KINDS.has(raw.kind as AmbientMotionKind)
    ? (raw.kind as AmbientMotionKind)
    : null;
  const targetId = normalizeId(raw.targetId, '');
  if (!kind || !targetId) return null;
  const axis = raw.axis === 'x' || raw.axis === 'y' || raw.axis === 'z' ? raw.axis : 'y';
  return {
    id: normalizeId(raw.id, `motion-${index + 1}`),
    targetId,
    kind,
    speed: finiteNumber(raw.speed, 1, -20, 20),
    amplitude: finiteNumber(raw.amplitude, kind === 'pulse' ? 0.08 : 0.25, 0, 20),
    axis,
  };
}

export function defaultLights(): Scene3DLight[] {
  return [
    { id: 'ambient-fill', type: 'ambient', color: '#cbd5e1', intensity: 0.55, locked: false },
    { id: 'key-light', type: 'directional', color: '#ffffff', intensity: 2.1, position: [6, 10, 7], castShadow: true, locked: false },
    { id: 'rim-light', type: 'point', color: '#38bdf8', intensity: 1.4, position: [-5, 4.5, -5], castShadow: false, locked: false },
  ];
}

export function normalizeSceneWithDiagnostics(raw: unknown): NormalizeSceneResult {
  const input = isRecord(raw) ? raw : {};
  const warnings: string[] = [];
  const diagnostics: NormalizeSceneDiagnostics = {
    truncatedObjects: 0,
    truncatedLights: 0,
    truncatedTracks: 0,
    truncatedAmbientMotions: 0,
    truncatedInteractions: 0,
  };

  const envRaw = isRecord(input.environment) ? input.environment : {};
  const floorRaw = isRecord(envRaw.floor) ? envRaw.floor : {};
  const fogRaw = isRecord(envRaw.fog) ? envRaw.fog : null;
  const preset = typeof envRaw.preset === 'string' && VALID_ENV_PRESETS.has(envRaw.preset as EnvironmentPreset)
    ? (envRaw.preset as EnvironmentPreset)
    : 'studio';
  const toneMapping: ToneMappingMode =
    typeof envRaw.toneMapping === 'string' && VALID_TONE_MAPPINGS.has(envRaw.toneMapping as ToneMappingMode)
      ? (envRaw.toneMapping as ToneMappingMode)
      : 'aces';
  const hdrPath = normalizeHdrPath(envRaw.hdrPath);
  const render = normalizeRenderSettings(input.render);

  const camera = normalizeCamera(input.camera);
  const cameras: Record<string, Scene3DCamera> = {};
  if (isRecord(input.cameras)) {
    for (const [key, val] of Object.entries(input.cameras)) {
      const k = key.trim().slice(0, 60);
      if (k) cameras[k] = normalizeCamera(val, camera);
    }
  }

  let lights: Scene3DLight[];
  if (Array.isArray(input.lights) && input.lights.length > 0) {
    if (input.lights.length > 32) {
      diagnostics.truncatedLights = input.lights.length - 32;
      warnings.push(`Dropped ${diagnostics.truncatedLights} light(s): scene exceeded maximum of 32 lights (received ${input.lights.length}).`);
    }
    lights = input.lights.slice(0, 32).map(normalizeLight);
  } else {
    lights = defaultLights();
  }

  const seenIds = new Set<string>();
  const objects: Scene3DObject[] = [];
  if (Array.isArray(input.objects)) {
    if (input.objects.length > 300) {
      diagnostics.truncatedObjects = input.objects.length - 300;
      warnings.push(`Dropped ${diagnostics.truncatedObjects} object(s): scene exceeded maximum of 300 objects (received ${input.objects.length}).`);
    }
    for (let i = 0; i < Math.min(input.objects.length, 300); i++) {
      const obj = normalizeObject(input.objects[i], i, warnings);
      let uniqueId = obj.id;
      let suffix = 2;
      while (seenIds.has(uniqueId)) uniqueId = `${obj.id}-${suffix++}`;
      seenIds.add(uniqueId);
      objects.push({ ...obj, id: uniqueId });
    }
  }

  const tlRaw = isRecord(input.timeline) ? input.timeline : {};
  const tracks: Scene3DTrack[] = [];
  if (Array.isArray(tlRaw.tracks)) {
    if (tlRaw.tracks.length > 200) {
      diagnostics.truncatedTracks = tlRaw.tracks.length - 200;
      warnings.push(`Dropped ${diagnostics.truncatedTracks} timeline track(s): scene exceeded maximum of 200 tracks (received ${tlRaw.tracks.length}).`);
    }
    for (let i = 0; i < Math.min(tlRaw.tracks.length, 200); i++) {
      const t = normalizeTrack(tlRaw.tracks[i], i);
      if (t) tracks.push(t);
    }
  }
  const ambientMotions: Scene3DAmbientMotion[] = [];
  if (Array.isArray(tlRaw.ambientMotions)) {
    if (tlRaw.ambientMotions.length > 100) {
      diagnostics.truncatedAmbientMotions = tlRaw.ambientMotions.length - 100;
      warnings.push(
        `Dropped ${diagnostics.truncatedAmbientMotions} ambient motion(s): scene exceeded maximum of 100 ambient motions (received ${tlRaw.ambientMotions.length}).`,
      );
    }
    for (let i = 0; i < Math.min(tlRaw.ambientMotions.length, 100); i++) {
      const m = normalizeAmbientMotion(tlRaw.ambientMotions[i], i);
      if (m) ambientMotions.push(m);
    }
  }

  const interactions: Scene3DInteraction[] = [];
  const seenInteractionIds = new Set<string>();
  if (Array.isArray(input.interactions)) {
    if (input.interactions.length > 64) {
      diagnostics.truncatedInteractions = input.interactions.length - 64;
      warnings.push(
        `Dropped ${diagnostics.truncatedInteractions} interaction(s): scene exceeded maximum of 64 interactions (received ${input.interactions.length}).`,
      );
    }
    for (let i = 0; i < Math.min(input.interactions.length, 64); i++) {
      const it = normalizeInteraction(input.interactions[i], i);
      if (!it) continue;
      let uniqueId = it.id;
      let suffix = 2;
      while (seenInteractionIds.has(uniqueId)) uniqueId = `${it.id}-${suffix++}`;
      seenInteractionIds.add(uniqueId);
      interactions.push({ ...it, id: uniqueId });
    }
  }

  const heRaw = isRecord(input.humanEdits) ? input.humanEdits : {};
  const lockedObjectIds = new Set<string>(
    Array.isArray(heRaw.lockedObjectIds) ? heRaw.lockedObjectIds.filter((s): s is string => typeof s === 'string') : [],
  );
  for (const obj of objects) {
    if (obj.locked) lockedObjectIds.add(obj.id);
  }
  for (const obj of objects) {
    obj.locked = lockedObjectIds.has(obj.id);
  }

  const modifiedObjectIds = Array.from(
    new Set(
      Array.isArray(heRaw.modifiedObjectIds)
        ? heRaw.modifiedObjectIds.filter((s): s is string => typeof s === 'string' && seenIds.has(s))
        : [],
    ),
  );
  const cameraLocked = Boolean(heRaw.cameraLocked || camera.locked);
  camera.locked = cameraLocked;

  const doc: Scene3DDocument = {
    schema: 'pi3d/v1',
    title: typeof input.title === 'string' && input.title.trim() ? input.title.trim().slice(0, 120) : 'Untitled 3D Stage',
    background: normalizeColor(input.background, '#0b1120'),
    environment: {
      preset,
      envIntensity: finiteNumber(envRaw.envIntensity, 0.85, 0, 5),
      toneMapping,
      ...(hdrPath ? { hdrPath } : {}),
      grid: typeof envRaw.grid === 'boolean' ? envRaw.grid : true,
      floor: {
        enabled: typeof floorRaw.enabled === 'boolean' ? floorRaw.enabled : true,
        color: normalizeColor(floorRaw.color, '#111827'),
        roughness: finiteNumber(floorRaw.roughness, 0.72, 0, 1),
        y: finiteNumber(floorRaw.y, 0, -100, 100),
      },
      fog: fogRaw
        ? {
            color: normalizeColor(fogRaw.color, '#0b1120'),
            near: finiteNumber(fogRaw.near, 10, 0.1, 1000),
            far: finiteNumber(fogRaw.far, 36, 1, 2000),
          }
        : null,
    },
    ...(render ? { render } : {}),
    camera,
    cameras,
    lights,
    objects,
    timeline: {
      duration: finiteNumber(tlRaw.duration, 6, 0.5, 120),
      fps: finiteNumber(tlRaw.fps, 30, 12, 60),
      loop: typeof tlRaw.loop === 'boolean' ? tlRaw.loop : true,
      tracks,
      ambientMotions,
    },
    interactions,
    humanEdits: {
      cameraLocked,
      modifiedCamera: Boolean(heRaw.modifiedCamera),
      lockedObjectIds: Array.from(lockedObjectIds).filter((id) => seenIds.has(id)),
      modifiedObjectIds,
    },
  };

  return { doc, warnings, diagnostics };
}

export function normalizeScene(raw: unknown): Scene3DDocument {
  return normalizeSceneWithDiagnostics(raw).doc;
}

export type StarterPresetId = 'blank' | 'hero-stage' | 'arch-layers' | 'kinetic-showcase';

export function createStarterScene(preset: StarterPresetId = 'blank', title?: string): Scene3DDocument {
  if (preset === 'blank') {
    return normalizeScene({
      schema: 'pi3d/v1',
      title: title || 'Untitled 3D Stage',
      background: 'auto',
      environment: {
        preset: 'studio',
        envIntensity: 0.9,
        grid: true,
        floor: { enabled: false, color: '#161b22', roughness: 0.78, y: 0 },
        fog: null,
      },
      camera: { position: [5.2, 3.6, 6.6], target: [0, 0.8, 0], fov: 40, locked: false },
      lights: defaultLights(),
      objects: [],
      timeline: {
        duration: 6,
        fps: 30,
        loop: true,
        tracks: [],
        ambientMotions: [],
      },
    });
  }

  if (preset === 'arch-layers') {
    return normalizeScene({
      schema: 'pi3d/v1',
      title: title || '3D Architecture Layers',
      background: '#090d1a',
      environment: {
        preset: 'studio',
        envIntensity: 0.9,
        grid: true,
        floor: { enabled: true, color: '#0f172a', roughness: 0.8, y: 0 },
        fog: { color: '#090d1a', near: 14, far: 42 },
      },
      camera: { position: [6.8, 5.0, 7.4], target: [0, 1.8, 0], fov: 40, locked: false },
      lights: defaultLights(),
      objects: [
        {
          id: 'layer-storage',
          name: 'Local Storage Layer',
          type: 'box',
          geometry: { width: 4.8, height: 0.28, depth: 3.2 },
          position: [0, 0.5, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          material: { color: '#1e293b', metalness: 0.35, roughness: 0.4 },
        },
        {
          id: 'layer-runtime',
          name: 'Hosted Plugin Runtime',
          type: 'box',
          geometry: { width: 4.4, height: 0.28, depth: 2.8 },
          position: [0, 1.75, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          material: { color: '#0284c7', metalness: 0.4, roughness: 0.3, emissive: '#0369a1', emissiveIntensity: 0.25 },
        },
        {
          id: 'layer-ui',
          name: 'Interactive 3D Stage',
          type: 'box',
          geometry: { width: 4.0, height: 0.24, depth: 2.4 },
          position: [0, 3.0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          material: { color: '#6366f1', metalness: 0.45, roughness: 0.22, emissive: '#4f46e5', emissiveIntensity: 0.3 },
        },
        {
          id: 'core-node',
          name: 'Agent Core',
          type: 'icosahedron',
          geometry: { radius: 0.52 },
          position: [0, 4.15, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          material: { color: '#38bdf8', metalness: 0.7, roughness: 0.15, emissive: '#0ea5e9', emissiveIntensity: 0.45 },
        },
        {
          id: 'badge-title',
          name: 'Header Card',
          type: 'badge',
          geometry: {
            width: 3.4,
            height: 1.15,
            text: 'pi-webapp Plugin Architecture',
            subtext: 'Zero-intrusion Hosted v2 · Local-first',
            accentColor: '#38bdf8',
            bgColor: '#0f172a',
            textColor: '#f8fafc',
          },
          position: [-2.8, 3.1, 1.4],
          rotation: [0, 0.45, 0],
          scale: [1, 1, 1],
        },
      ],
      timeline: {
        duration: 6,
        fps: 30,
        loop: true,
        tracks: [],
        ambientMotions: [
          { id: 'core-spin', targetId: 'core-node', kind: 'spin', speed: 0.9, axis: 'y' },
          { id: 'core-float', targetId: 'core-node', kind: 'float', speed: 1.6, amplitude: 0.16, axis: 'y' },
          { id: 'ui-float', targetId: 'layer-ui', kind: 'float', speed: 1.1, amplitude: 0.06, axis: 'y' },
        ],
      },
    });
  }

  if (preset === 'kinetic-showcase') {
    return normalizeScene({
      schema: 'pi3d/v1',
      title: title || 'Kinetic Product Showcase',
      background: '#0a0a14',
      environment: {
        preset: 'sunset',
        envIntensity: 1.0,
        grid: false,
        floor: { enabled: true, color: '#111827', roughness: 0.55, y: 0 },
        fog: { color: '#0a0a14', near: 12, far: 36 },
      },
      camera: { position: [0, 2.5, 7.6], target: [0, 1.5, 0], fov: 38, locked: false },
      lights: [
        { id: 'ambient', type: 'ambient', color: '#e2e8f0', intensity: 0.5 },
        { id: 'key', type: 'directional', color: '#fff7ed', intensity: 2.3, position: [5, 9, 6], castShadow: true },
        { id: 'accent-cyan', type: 'point', color: '#22d3ee', intensity: 2.0, position: [-4, 3, 2] },
        { id: 'accent-violet', type: 'point', color: '#a855f7', intensity: 2.0, position: [4, 2.5, -2] },
      ],
      objects: [
        {
          id: 'hero-card',
          name: 'Hero Display Card',
          type: 'badge',
          geometry: {
            width: 3.8,
            height: 2.1,
            text: 'You Bring The Craft.',
            subtext: 'Agent builds the 3D stage · Export straight to pi-video',
            accentColor: '#a855f7',
            bgColor: '#0f172a',
            textColor: '#f8fafc',
          },
          position: [0, 1.8, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
        {
          id: 'halo-ring',
          name: 'Accent Halo',
          type: 'torus',
          geometry: { radius: 2.35, tube: 0.055 },
          position: [0, 1.8, -0.4],
          rotation: [0.25, 0.2, 0],
          scale: [1, 1, 1],
          material: { color: '#22d3ee', metalness: 0.85, roughness: 0.15, emissive: '#0891b2', emissiveIntensity: 0.6 },
        },
        {
          id: 'orb-left',
          name: 'Floating Orb L',
          type: 'sphere',
          geometry: { radius: 0.34 },
          position: [-2.6, 1.4, 0.8],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          material: { color: '#f472b6', metalness: 0.65, roughness: 0.18, emissive: '#db2777', emissiveIntensity: 0.25 },
        },
        {
          id: 'orb-right',
          name: 'Floating Orb R',
          type: 'icosahedron',
          geometry: { radius: 0.38 },
          position: [2.6, 2.2, 0.5],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
          material: { color: '#38bdf8', metalness: 0.75, roughness: 0.12, emissive: '#0284c7', emissiveIntensity: 0.3 },
        },
      ],
      timeline: {
        duration: 6,
        fps: 30,
        loop: true,
        tracks: [
          {
            id: 'cam-dolly',
            targetId: '__camera__',
            property: 'cameraPosition',
            easing: 'easeInOut',
            keyframes: [
              { time: 0, value: [-2.2, 2.4, 7.8] },
              { time: 3, value: [2.2, 2.7, 6.8] },
              { time: 6, value: [-2.2, 2.4, 7.8] },
            ],
          },
        ],
        ambientMotions: [
          { id: 'card-float', targetId: 'hero-card', kind: 'float', speed: 1.2, amplitude: 0.12, axis: 'y' },
          { id: 'ring-spin', targetId: 'halo-ring', kind: 'spin', speed: 0.5, axis: 'z' },
          { id: 'orb-l-float', targetId: 'orb-left', kind: 'float', speed: 1.7, amplitude: 0.22, axis: 'y' },
          { id: 'orb-r-spin', targetId: 'orb-right', kind: 'spin', speed: 1.1, axis: 'y' },
        ],
      },
    });
  }

  return normalizeScene({
    schema: 'pi3d/v1',
    title: title || 'Product Hero Stage',
    background: '#0b1120',
    environment: {
      preset: 'studio',
      envIntensity: 0.95,
      grid: true,
      floor: { enabled: true, color: '#111827', roughness: 0.68, y: 0 },
      fog: { color: '#0b1120', near: 12, far: 38 },
    },
    camera: { position: [5.2, 3.4, 6.4], target: [0, 1.35, 0], fov: 42, locked: false },
    lights: defaultLights(),
    objects: [
      {
        id: 'pedestal',
        name: 'Stage Pedestal',
        type: 'cylinder',
        geometry: { radiusTop: 2.2, radiusBottom: 2.4, height: 0.36, segments: 48 },
        position: [0, 0.18, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        material: { color: '#1e293b', metalness: 0.45, roughness: 0.35 },
      },
      {
        id: 'hero-sculpture',
        name: 'Hero Torus Knot',
        type: 'torusKnot',
        geometry: { radius: 0.85, tube: 0.26 },
        position: [0, 1.85, 0],
        rotation: [0.2, 0.4, 0],
        scale: [1, 1, 1],
        material: { color: '#6366f1', metalness: 0.72, roughness: 0.18, emissive: '#312e81', emissiveIntensity: 0.25 },
      },
      {
        id: 'orbit-ring',
        name: 'Accent Ring',
        type: 'torus',
        geometry: { radius: 1.85, tube: 0.04 },
        position: [0, 1.85, 0],
        rotation: [1.22, 0.25, 0],
        scale: [1, 1, 1],
        material: { color: '#38bdf8', metalness: 0.8, roughness: 0.15, emissive: '#0284c7', emissiveIntensity: 0.55 },
      },
      {
        id: 'label-card',
        name: 'Stage Title Card',
        type: 'badge',
        geometry: {
          width: 3.1,
          height: 1.1,
          text: 'pi-3d Interactive Stage',
          subtext: 'Drag gizmo · Lock camera · Export HD / Video',
          accentColor: '#38bdf8',
          bgColor: '#0f172a',
          textColor: '#f8fafc',
        },
        position: [2.6, 2.2, -0.8],
        rotation: [0, -0.45, 0],
        scale: [1, 1, 1],
      },
    ],
    timeline: {
      duration: 6,
      fps: 30,
      loop: true,
      tracks: [
        {
          id: 'hero-scale-in',
          targetId: 'hero-sculpture',
          property: 'scale',
          easing: 'easeOut',
          keyframes: [
            { time: 0, value: [0.92, 0.92, 0.92] },
            { time: 1.5, value: [1.04, 1.04, 1.04] },
            { time: 3, value: [1, 1, 1] },
            { time: 6, value: [0.92, 0.92, 0.92] },
          ],
        },
      ],
      ambientMotions: [
        { id: 'hero-spin', targetId: 'hero-sculpture', kind: 'spin', speed: 0.65, axis: 'y' },
        { id: 'hero-float', targetId: 'hero-sculpture', kind: 'float', speed: 1.4, amplitude: 0.15, axis: 'y' },
        { id: 'ring-spin', targetId: 'orbit-ring', kind: 'spin', speed: -0.45, axis: 'z' },
      ],
    },
  });
}
