/**
 * Declarative `.pi3d` v1 scene & motion schema, validation, and built-in starter templates.
 * Zero eval / zero external CDN assumptions — pure JSON for local-first Git workflows.
 */
import {
  normalizeActingConfig,
  normalizeCharacterProfile,
  type CharacterProfile,
  type Scene3DActingConfig,
} from './acting.ts';
import {
  normalizeAnimationSpec,
  SUPPORTED_SCENE_SCHEMA,
  type Scene3DAnimationSpec,
} from './animation.ts';
import {
  normalizeAssetManifestEntry,
  normalizeInstanceGroup,
  normalizePartition,
  type Scene3DAssetManifestEntry,
  type Scene3DInstanceGroup,
  type Scene3DPartition,
} from './instancing.ts';
import {
  normalizeSimulation,
  type Scene3DSimulationSpec,
} from './simulation.ts';
import { isSafeSceneAssetRef } from './paths.ts';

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
  | 'displaySurface'
  | 'macWindow'
  | 'macFolder'
  | 'mascot'
  | 'glb'
  | 'group';

export type DisplaySurfaceWindowKind =
  | 'mail'
  | 'chat'
  | 'folder'
  | 'terminal'
  | 'browser'
  | 'clock'
  | 'notes'
  | 'custom';

export interface DisplaySurfaceWindowToggle {
  id: string;
  label: string;
  checked: boolean;
  x?: number;
  y?: number;
}

export interface DisplaySurfaceWindowButton {
  id: string;
  label: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  active?: boolean;
  primary?: boolean;
}

export interface DisplaySurfaceWindowSpec {
  id: string;
  kind: DisplaySurfaceWindowKind;
  title: string;
  /** Window top-left X in screen pixels (0..resolution[0]). */
  x: number;
  /** Window top-left Y in screen pixels (0..resolution[1]). */
  y: number;
  width: number;
  height: number;
  zIndex?: number;
  open?: boolean;
  /** Optional open/close animation timestamps (seconds). */
  openTime?: number;
  closeTime?: number;
  opacity?: number;
  scale?: number;
  accentColor?: string;
  bgColor?: string;
  headerColor?: string;
  textColor?: string;
  lines?: string[];
  /** Characters revealed per second for deterministic typewriter effect. */
  typingCharsPerSec?: number;
  typingStartTime?: number;
  /** 0-based line index highlighted as selected. */
  selectedLine?: number;
  /** 0-based line indices shown as deleted / struck through. */
  deletedLines?: number[];
  /** Optional progress bar in `[0, 1]`. */
  progress?: number;
  toggles?: DisplaySurfaceWindowToggle[];
  buttons?: DisplaySurfaceWindowButton[];
  /** Optional keyframed drag/move waypoints inside screen pixel space. */
  moveWaypoints?: Array<{ time: number; x: number; y: number }>;
}

export interface DisplaySurfaceCursorWaypoint {
  time: number;
  x: number;
  y: number;
  click?: boolean;
}

export interface DisplaySurfaceCursorSpec {
  x: number;
  y: number;
  visible?: boolean;
  clicking?: boolean;
  waypoints?: DisplaySurfaceCursorWaypoint[];
}

export interface DisplaySurfaceNotificationSpec {
  id: string;
  title: string;
  body?: string;
  time?: number;
  duration?: number;
  accentColor?: string;
}

export interface DisplaySurfaceDockItem {
  id: string;
  label: string;
  color?: string;
  active?: boolean;
  bounceAt?: number;
}

export type DisplayWallpaperStyle = 'gradient' | 'dusk' | 'night' | 'day' | 'grid' | 'minimal';

export interface DisplaySurfaceSpec {
  /** Offscreen Canvas2D / RT pixel resolution `[width, height]` (default `[1280, 720]`). */
  resolution?: [number, number];
  /** Virtual hour of day in `[0, 24)` driving animated wallpaper & sky/stars. */
  timeOfDay?: number;
  /** Optional static clock text override; otherwise formatted from `startClockMinutes + t * clockSpeed`. */
  clockText?: string;
  /** Starting clock time in minutes since midnight (default `570` = 09:30). */
  startClockMinutes?: number;
  /** Virtual minutes elapsed per timeline second (default `1`). */
  clockSpeed?: number;
  wallpaperStyle?: DisplayWallpaperStyle;
  wallpaperColors?: [string, string];
  showStars?: boolean;
  showMenuBar?: boolean;
  menuTitle?: string;
  showDock?: boolean;
  dockItems?: DisplaySurfaceDockItem[];
  windows?: DisplaySurfaceWindowSpec[];
  cursor?: DisplaySurfaceCursorSpec;
  notifications?: DisplaySurfaceNotificationSpec[];
  /** Nested 3D render-to-texture camera mode for in-screen actors. */
  cameraMode?: 'orthographic' | 'perspective';
  fov?: number;
  /** Depth of the virtual stage behind the screen plane in world units (default `1.2`). */
  stageDepth?: number;
  borderRadius?: number;
  bezelColor?: string;
  bezelThickness?: number;
}

export interface DisplaySpaceAttachment {
  /** Target `displaySurface` object ID. */
  screenId: string;
  /** `'inside'` renders strictly clipped inside the screen RT; `'crossing'` bridges screen <-> room via `crossProgress`; `'outside'` renders normally in room space. */
  mode: 'inside' | 'crossing' | 'outside';
  /** Boundary crossing progress: `0` = fully inside screen, `1` = fully stepped out into physical room. */
  crossProgress?: number;
  /** Optional actor anchor `[px, py]` in screen pixel coordinates (origin top-left). */
  pixelPos?: [number, number];
  /** Optional depth offset inside the screen stage (`<= 0` behind glass, `> 0` emerging forward). */
  zDepth?: number;
  /** Depth layer relative to screen windows (`zIndex`): windows above this layer occlude the actor. */
  layerZ?: number;
  /** Optional local scale multiplier while rendered inside the screen space. */
  inScreenScale?: number;
}

export type MascotStyle = 'cube' | 'rounded' | 'capsule' | 'companion';
export type MascotExpression =
  | 'neutral'
  | 'happy'
  | 'curious'
  | 'focused'
  | 'surprised'
  | 'sleepy'
  | 'proud'
  | 'concerned';

export interface Scene3DCameraRules {
  /** Display surface / screen object IDs whose all 4 screen corners must stay visible inside the 16:9 frame. */
  keepScreenVisible?: string[];
  /** Actor/screen pairs where the actor must stay inside the screen aperture without clipping or escaping. */
  stayInsideScreen?: Array<{ actorId: string; screenId: string }>;
  /** Minimum normalized margin from frame edges (default `0.03`). */
  minScreenMargin?: number;
  /** Reserved bottom normalized margin for subtitles (default `0.14`). */
  minSubtitleMargin?: number;
  /** Maximum fraction of viewport width a tracked screen may occupy before flagging over-zoom (default `0.94`). */
  maxScreenWidthFraction?: number;
  /** Optional minimum fraction of viewport width a tracked screen should occupy. */
  minScreenWidthFraction?: number;
}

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
  /** Style-neutral desktop window primitive (`macWindow`) parameters. */
  title?: string;
  subtitle?: string;
  lines?: string[];
  windowKind?: DisplaySurfaceWindowKind;
  headerColor?: string;
  progress?: number;
  showControls?: boolean;
  /** Style-neutral folder primitive (`macFolder`) parameters. */
  label?: string;
  tabColor?: string;
  openAmount?: number;
  badgeCount?: number;
  /** Style-neutral articulated character primitive (`mascot`) parameters. */
  mascotStyle?: MascotStyle;
  bodyColor?: string;
  faceColor?: string;
  limbColor?: string;
  expression?: MascotExpression;
  eyeOpen?: number;
  mouthOpen?: number;
  earTilt?: number;
  antennaGlow?: number;
  headScale?: number;
}

export type MaterialBlending = 'normal' | 'additive';

export type MaterialFuzzEngine = 'hair-curves' | 'particles';

export type MaterialWeavePattern = 'v-stitch-knit' | 'ribbed-knit' | 'tartan-plaid';

export interface Scene3DMaterialWeave {
  /** Style-neutral procedural textile weave pattern rendered natively in Blender Cycles/EEVEE. */
  pattern: MaterialWeavePattern;
  /** Optional secondary melange/heather yarn color (for knit) or light stripe color (for tartan plaid). */
  heatherColor?: string;
  /** Optional dark stripe/crevice color (for tartan plaid or deep knit). */
  accentColor?: string;
  /** Optional tertiary accent stripe color (for tartan plaid). */
  tertiaryColor?: string;
  /** Horizontal stitch / weave frequency (4..200, default 48). */
  uStitches?: number;
  /** Vertical course / weave frequency (4..200, default 64). */
  vCourses?: number;
  /** True geometric displacement scale in scene units (0..0.05, default 0.0046). */
  displacementScale?: number;
  /** Coordinate mapping mode (`'uv'` default, or `'cylindrical'` for seamless object-space wrap). */
  projection?: 'uv' | 'cylindrical';
}

export interface Scene3DMaterialFuzz {
  enabled?: boolean;
  /** Offline Blender hair engine (`hair-curves` uses Blender 4.2+/5.x native Hair Curves; `particles` falls back to legacy hair particles). */
  engine?: MaterialFuzzEngine;
  /** Surface strand count (100..40000, default 8000). */
  density?: number;
  /** Strand length in scene units (0.001..0.5, default 0.006). */
  length?: number;
  /** Base strand radius in scene units (0.00005..0.05, default 0.00018). */
  thickness?: number;
  /** Random frizz/curl roughness (0..1, default 0.35). */
  roughness?: number;
  /** Optional explicit Hair Curves frizz amplitude in scene units (0..0.05). */
  frizz?: number;
  /** Clumping factor (-1..1, default 0.15). */
  clump?: number;
  /** Optional tint color override for fuzz strands; defaults to base color. */
  color?: string;
  /** Deterministic PRNG seed for strand placement. */
  seed?: number;
}

export type HairGroomStyle =
  | 'bob-bangs'
  | 'short-layered'
  | 'long-straight'
  | 'ponytail'
  | 'curly-short'
  | 'tousled-layered'
  | 'feathered-bob'
  | 'none'
  | 'custom';

export interface Scene3DHairGroomSpec {
  enabled?: boolean;
  style?: HairGroomStyle;
  /** Principled Hair BSDF Chiang melanin concentration (0..1, default 0.95). */
  melanin?: number;
  /** Principled Hair BSDF melanin redness / pheomelanin (0..1, default 0.16). */
  melaninRedness?: number;
  roughness?: number;
  coat?: number;
  strandCount?: number;
  clump?: number;
  frizz?: number;
  noise?: number;
  radius?: number;
  /** Target head/scalp sub-node or bone name for parenting Hair Curves in offline Blender renders. */
  targetSubNode?: string;
  /** Optional workspace-relative `.groom.json` sidecar generated by `scene3d_character_forge`. */
  groomPath?: string;
  seed?: number;
}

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
  /** Workspace-relative height/displacement map for true geometric relief in offline Blender Cycles/EEVEE renders. */
  displacementMap?: string;
  /** Geometric displacement amplitude in scene units (0..0.25, default 0.008). */
  displacementScale?: number;
  /** Neutral midlevel of height map (0..1, default 0.5). */
  displacementMidlevel?: number;
  /** Mesh subdivision level applied before true displacement in offline Blender renders (0..4). */
  subdivisionLevel?: number;
  /** Optional cached CC0 material pack identifier (e.g. `polyhaven:knitted_fleece@4k`). */
  materialPackRef?: string;
  uvRepeat?: [number, number];
  uvOffset?: [number, number];
  /** Extended physical shading controls. */
  sheen?: number;
  sheenRoughness?: number;
  sheenColor?: string;
  /** Subsurface scattering weight (0..1) for organic/wax/felt/skin surfaces (full GI in offline Blender backend). */
  subsurface?: number;
  /** Per-channel RGB scattering radius (e.g. `[1.0, 0.35, 0.2]`). */
  subsurfaceRadius?: Vec3;
  /** Overall subsurface scattering scale in scene units (0..5). */
  subsurfaceScale?: number;
  /** Optional procedural fine surface fuzz/fiber parameters (e.g. wool, felt, velvet, plush). */
  fuzz?: Scene3DMaterialFuzz;
  /** Optional procedural 3D textile weave (interlocking V-stitch knit, 2x2 ribbed knit, woven tartan plaid). */
  weave?: Scene3DMaterialWeave;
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
  isBone?: boolean;
}

export interface Scene3DGlbMorphTargetInfo {
  meshName: string;
  names: string[];
}

export interface Scene3DGlbMeta {
  animations: Array<{ name: string; duration: number }>;
  subNodes: Scene3DGlbSubNodeInfo[];
  morphTargets?: Scene3DGlbMorphTargetInfo[];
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
  /** Static morph target / blendshape weight overrides (`[0, 1]`), keyed by `"meshName#morphName"` or `"morphName"`. */
  morphOverrides?: Record<string, number>;
  /** Discovered embedded animations, named sub-nodes/bones, & morph targets for `glb` objects. */
  glbMeta?: Scene3DGlbMeta;
  /** Dynamic animated device screen configuration for `displaySurface` objects. */
  displaySurface?: DisplaySurfaceSpec;
  /** Optional attachment placing this 3D object/actor inside or crossing a `displaySurface` screen space. */
  displaySpace?: DisplaySpaceAttachment;
  /** Optional offline Blender 5.3 Hair Curves grooming specification (paired with `.glb` characters). */
  hairGroom?: Scene3DHairGroomSpec;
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
export type RenderBackendId = 'three-webgl2' | 'blender-cycles' | 'blender-eevee';
export type BlenderDevicePreference = 'auto' | 'metal' | 'cuda' | 'optix' | 'hip' | 'cpu';
export type RenderLightingPreset = 'none' | 'stopmotion-warm-cool' | 'vinyl-studio-rim' | 'clay-softbox';

export interface Scene3DDofSettings {
  enabled?: boolean;
  focusDistance?: number;
  focusTargetId?: string;
  aperture?: number;
  /** Optional direct cinema lens f-stop override (`0.95..16.0`, takes precedence over `aperture` in Blender). */
  fstop?: number;
  /** Aperture diaphragm blade count (`0..12`, default `7` for natural polygonal cinema bokeh). */
  blades?: number;
}

export interface Scene3DStopMotionSettings {
  /** Enable handcrafted stop-motion cadence during offline sequence rendering. */
  enabled?: boolean;
  /** Frame hold step (`1..4`, e.g. `2` = classic 12fps-on-24fps "on twos" stop-motion cadence). */
  stepFrames?: number;
  /** Subtle per-step deterministic wool/fuzz micro-boil strength (`0..1`, default `0.15`). */
  subtleBoil?: number;
  /** Deterministic seed for stop-motion micro-boil. */
  seed?: number;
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
  /** Optional bottom gradient scrim strength (`0..1`) improving subtitle legibility. */
  subtitleScrim?: number;
  /** Enable subtle deterministic de-banding dither in post-FX (default `true` when post-FX runs). */
  dither?: boolean;
}

export interface Scene3DRenderSettings {
  /** Active rendering backend (default `'three-webgl2'`; `'blender-cycles'` / `'blender-eevee'` require local Blender >= 4.2). */
  backend?: RenderBackendId;
  qualityPreset?: RenderQualityPreset;
  supersample?: RenderSupersample;
  /** Offline path-tracing / TAA sample count (1..512, default 32). */
  samples?: number;
  /** Enable OpenImageDenoise for Cycles offline renders (default `true`). */
  denoise?: boolean;
  /** Preferred compute device for offline Blender rendering (default `'auto'`). */
  device?: BlenderDevicePreference;
  /** Optional calibrated cinema lighting rig preset synthesized in offline Blender renders. */
  lightingPreset?: RenderLightingPreset;
  /** Optional stop-motion stepped-frame cadence & tactile micro-boil settings for offline sequences. */
  stopMotion?: Scene3DStopMotionSettings;
  dof?: Scene3DDofSettings;
  ao?: Scene3DAoSettings;
  bloom?: Scene3DBloomSettings;
  grade?: Scene3DGradeSettings;
}

export type TrackEasing = 'linear' | 'easeIn' | 'easeOut' | 'easeInOut' | 'step' | 'bezier';

export type CameraPathMode = 'linear' | 'catmullRom';

export type TrackProperty =
  | 'position'
  | 'rotation'
  | 'scale'
  | 'opacity'
  | 'morphWeight'
  | 'preset'
  | 'crossProgress'
  | 'displayTimeOfDay'
  | 'typingProgress'
  | 'activeCamera'
  | 'cameraPosition'
  | 'cameraTarget'
  | 'cameraFov'
  | 'cameraRoll'
  | 'cameraFocusDistance'
  | 'cameraAperture';

export type Scene3DKeyframeValue = Vec3 | number | string | Record<string, number>;

export interface Scene3DKeyframe {
  time: number;
  value: Scene3DKeyframeValue;
  /** Optional per-keyframe easing controlling the segment from this keyframe to the next. */
  easing?: TrackEasing;
  /** Cubic Bezier control points `[x1, y1, x2, y2]` when easing is `'bezier'`. */
  bezier?: [number, number, number, number];
}

export interface Scene3DTrack {
  id: string;
  /** Node id, `"<objectId>::<subNodeOrBone>"`, `"<objectId>::<mesh>#<morph>"`, or `"__camera__"` for camera tracks. */
  targetId: string;
  property: TrackProperty;
  easing?: TrackEasing;
  bezier?: [number, number, number, number];
  cameraPathMode?: CameraPathMode;
  muted?: boolean;
  locked?: boolean;
  keyframes: Scene3DKeyframe[];
}

export type AmbientMotionKind = 'float' | 'spin' | 'orbit' | 'pulse' | 'breathe' | 'autoBlink';

export interface Scene3DAmbientMotion {
  id: string;
  targetId: string;
  kind: AmbientMotionKind;
  speed?: number;
  amplitude?: number;
  axis?: 'x' | 'y' | 'z';
  /** Deterministic PRNG seed for `autoBlink`. */
  seed?: number;
  /** Average seconds between blinks for `autoBlink` (default `3.4`). */
  interval?: number;
  /** Blink close+open duration in seconds for `autoBlink` (default `0.16`). */
  blinkDuration?: number;
  /** Optional morph target name (e.g. `"blink"` or `"Head#eyeBlinkLeft"`) driven by `autoBlink`. */
  morphName?: string;
}

export interface Scene3DClipTrack {
  id: string;
  objectId: string;
  clip: string;
  startTime: number;
  duration?: number;
  fadeIn?: number;
  fadeOut?: number;
  weight?: number;
  speed?: number;
  loop?: boolean;
  muted?: boolean;
}

export interface Scene3DTimelineEventAction {
  targetId: string;
  property: string;
  delta?: number | Vec3;
  value?: number | Vec3 | boolean | string;
  attackSec?: number;
  holdSec?: number;
  releaseSec?: number;
}

export interface Scene3DTimelineEvent {
  id: string;
  time: number;
  label?: string;
  actions: Scene3DTimelineEventAction[];
}

export interface Scene3DBeat {
  id: string;
  label: string;
  time: number;
}

export interface Scene3DAudioRef {
  path: string;
  offsetSec?: number;
  volume?: number;
}

export interface Scene3DTimeline {
  duration: number;
  fps: number;
  loop: boolean;
  cameraPathMode?: CameraPathMode;
  tracks: Scene3DTrack[];
  ambientMotions: Scene3DAmbientMotion[];
  clipTracks?: Scene3DClipTrack[];
  events?: Scene3DTimelineEvent[];
  beats?: Scene3DBeat[];
  audioRef?: Scene3DAudioRef | null;
}

export interface Scene3DPresetTarget {
  position?: Vec3;
  rotation?: Vec3;
  scale?: Vec3;
  morphs?: Record<string, number>;
}

export interface Scene3DPreset {
  label?: string;
  kind?: 'pose' | 'expression' | 'camera';
  targets: Record<string, Scene3DPresetTarget>;
  camera?: Scene3DCamera;
}

export interface Scene3DLookAtConstraint {
  id: string;
  type: 'lookAt';
  sourceId: string;
  targetId?: string;
  targetPoint?: Vec3;
  weight?: number;
  maxYawDeg?: number;
  maxPitchDeg?: number;
  activeRange?: [number, number];
  enabled?: boolean;
}

export interface Scene3DTwoBoneIkConstraint {
  id: string;
  type: 'twoBoneIk';
  upperId: string;
  lowerId: string;
  endId: string;
  targetId: string;
  targetOffset?: Vec3;
  poleHint?: Vec3;
  weight?: number;
  activeRange?: [number, number];
  enabled?: boolean;
}

export interface Scene3DSpringConstraint {
  id: string;
  type: 'spring';
  targetId: string;
  axis?: 'x' | 'y' | 'z' | 'all';
  stiffness?: number;
  damping?: number;
  amplitude?: number;
  maxAngleRad?: number;
  enabled?: boolean;
}

export type Scene3DConstraint =
  | Scene3DLookAtConstraint
  | Scene3DTwoBoneIkConstraint
  | Scene3DSpringConstraint;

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
  presets?: Record<string, Scene3DPreset>;
  constraints?: Scene3DConstraint[];
  characters?: CharacterProfile[];
  acting?: Scene3DActingConfig;
  animation?: Scene3DAnimationSpec;
  cameraRules?: Scene3DCameraRules;
  lights: Scene3DLight[];
  objects: Scene3DObject[];
  /** Declarative shared-mesh instance groups with deterministic scatter, partitions, and LOD tiers (P1/T10). */
  instanceGroups?: Scene3DInstanceGroup[];
  /** Spatial loading/culling partitions (P1/T10). */
  partitions?: Scene3DPartition[];
  /** Asset provenance manifest recording scale, source, license, and SHA-256 digests (P1/T10). */
  assetManifest?: Scene3DAssetManifestEntry[];
  /** Declarative natural scene simulations decoupled from baked caches (P1/T11). */
  simulations?: Scene3DSimulationSpec[];
  timeline: Scene3DTimeline;
  interactions: Scene3DInteraction[];
  humanEdits: Scene3DHumanEdits;
}

export interface NormalizeSceneOptions {
  /** Workspace-relative path of the `.pi3d` file (e.g. `episodes/ep01/scenes/shot01.pi3d`) used to validate `../` relative asset paths strictly inside workspace root. */
  basePath?: string | null;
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
  kind: 'png' | 'mp4' | 'webm' | 'glb' | 'blend';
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
  /** Source `.glb` path when opened directly as a 3D model preview (`workspacePath` stays `null` until saved as `.pi3d`). */
  sourceModelPath?: string | null;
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
  removeCameraIds?: string[];
  upsertPresets?: Record<string, Scene3DPreset | null>;
  removePresetIds?: string[];
  upsertConstraints?: Scene3DConstraint[];
  removeConstraintIds?: string[];
  upsertCharacters?: CharacterProfile[];
  removeCharacterIds?: string[];
  updateActing?: Partial<Scene3DActingConfig> | null;
  updateAnimation?: Scene3DAnimationSpec | null;
  updateCameraRules?: Partial<Scene3DCameraRules> | null;
  updateEnvironment?: Partial<Omit<Scene3DEnvironment, 'floor'>> & {
    floor?: Partial<Scene3DEnvironment['floor']>;
  };
  updateRender?: Partial<Scene3DRenderSettings>;
  upsertLights?: Partial<Scene3DLight>[];
  removeLightIds?: string[];
  upsertObjects?: (Partial<Scene3DObject> & { id: string })[];
  removeObjectIds?: string[];
  upsertInstanceGroups?: Scene3DInstanceGroup[];
  removeInstanceGroupIds?: string[];
  upsertPartitions?: Scene3DPartition[];
  removePartitionIds?: string[];
  upsertAssetManifest?: Scene3DAssetManifestEntry[];
  upsertSimulations?: Scene3DSimulationSpec[];
  removeSimulationIds?: string[];
  setTimeline?: Partial<Pick<Scene3DTimeline, 'duration' | 'fps' | 'loop' | 'cameraPathMode' | 'audioRef'>>;
  upsertTracks?: Scene3DTrack[];
  removeTrackIds?: string[];
  upsertClipTracks?: Scene3DClipTrack[];
  removeClipTrackIds?: string[];
  upsertEvents?: Scene3DTimelineEvent[];
  removeEventIds?: string[];
  upsertBeats?: Scene3DBeat[];
  removeBeatIds?: string[];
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
  'displaySurface',
  'macWindow',
  'macFolder',
  'mascot',
  'glb',
  'group',
]);

const OBJECT_TYPE_ALIASES: Record<string, Scene3DObjectType> = {
  cubit: 'mascot',
  character: 'mascot',
  screen: 'displaySurface',
  window: 'macWindow',
  folder: 'macFolder',
};

const VALID_WINDOW_KINDS = new Set<DisplaySurfaceWindowKind>([
  'mail',
  'chat',
  'folder',
  'terminal',
  'browser',
  'clock',
  'notes',
  'custom',
]);
const VALID_WALLPAPER_STYLES = new Set<DisplayWallpaperStyle>([
  'gradient',
  'dusk',
  'night',
  'day',
  'grid',
  'minimal',
]);
const VALID_MASCOT_STYLES = new Set<MascotStyle>(['cube', 'rounded', 'capsule', 'companion']);
const VALID_MASCOT_EXPRESSIONS = new Set<MascotExpression>([
  'neutral',
  'happy',
  'curious',
  'focused',
  'surprised',
  'sleepy',
  'proud',
  'concerned',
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
  'morphWeight',
  'preset',
  'crossProgress',
  'displayTimeOfDay',
  'typingProgress',
  'activeCamera',
  'cameraPosition',
  'cameraTarget',
  'cameraFov',
  'cameraRoll',
  'cameraFocusDistance',
  'cameraAperture',
]);
const VALID_EASINGS = new Set<TrackEasing>(['linear', 'easeIn', 'easeOut', 'easeInOut', 'step', 'bezier']);
const VALID_AMBIENT_KINDS = new Set<AmbientMotionKind>(['float', 'spin', 'orbit', 'pulse', 'breathe', 'autoBlink']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const HDR_EXTS = new Set(['.hdr']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.ogg', '.m4a']);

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

export function normalizeMorphOverrides(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [key, val] of Object.entries(raw).slice(0, 200)) {
    const cleanKey = key.trim().slice(0, 160);
    if (!cleanKey || typeof val !== 'number' || !Number.isFinite(val)) continue;
    out[cleanKey] = finiteNumber(val, 0, 0, 1);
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
    for (const item of raw.subNodes.slice(0, 300)) {
      if (!isRecord(item) || typeof item.name !== 'string' || !item.name.trim()) continue;
      subNodes.push({
        name: item.name.trim().slice(0, 120),
        ...(typeof item.parentName === 'string' && item.parentName.trim()
          ? { parentName: item.parentName.trim().slice(0, 120) }
          : { parentName: null }),
        ...(typeof item.isMesh === 'boolean' ? { isMesh: item.isMesh } : {}),
        ...(typeof item.isBone === 'boolean' ? { isBone: item.isBone } : {}),
      });
    }
  }
  const morphTargets: Scene3DGlbMorphTargetInfo[] = [];
  if (Array.isArray(raw.morphTargets)) {
    for (const item of raw.morphTargets.slice(0, 64)) {
      if (!isRecord(item) || typeof item.meshName !== 'string' || !item.meshName.trim() || !Array.isArray(item.names)) {
        continue;
      }
      const names = item.names
        .filter((n): n is string => typeof n === 'string' && n.trim().length > 0)
        .map((n) => n.trim().slice(0, 120))
        .slice(0, 128);
      if (names.length > 0) {
        morphTargets.push({ meshName: item.meshName.trim().slice(0, 120), names });
      }
    }
  }
  if (animations.length === 0 && subNodes.length === 0 && morphTargets.length === 0) return undefined;
  return {
    animations,
    subNodes,
    ...(morphTargets.length > 0 ? { morphTargets } : {}),
  };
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

function normalizeTextureSource(value: unknown, basePath?: string | null): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^data:image\/(png|jpeg|jpg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed.length <= 6_000_000 ? trimmed : undefined;
  }
  return isSafeSceneAssetRef(trimmed, IMAGE_EXTS, basePath) ? trimmed : undefined;
}

function normalizeHdrPath(value: unknown, basePath?: string | null): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return isSafeSceneAssetRef(trimmed, HDR_EXTS, basePath) ? trimmed : undefined;
}

export function normalizeAudioRef(raw: unknown, basePath?: string | null): Scene3DAudioRef | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw) || typeof raw.path !== 'string') return undefined;
  const trimmed = raw.path.trim();
  if (!trimmed) return null;
  if (!isSafeSceneAssetRef(trimmed, AUDIO_EXTS, basePath)) return undefined;
  return {
    path: trimmed,
    ...(typeof raw.offsetSec === 'number' && Number.isFinite(raw.offsetSec)
      ? { offsetSec: finiteNumber(raw.offsetSec, 0, -600, 600) }
      : {}),
    ...(typeof raw.volume === 'number' && Number.isFinite(raw.volume)
      ? { volume: finiteNumber(raw.volume, 1, 0, 2) }
      : {}),
  };
}

function normalizeBezier(raw: unknown): [number, number, number, number] | undefined {
  if (!Array.isArray(raw) || raw.length < 4) return undefined;
  if (!raw.slice(0, 4).every((v) => typeof v === 'number' && Number.isFinite(v))) return undefined;
  return [
    finiteNumber(raw[0], 0.25, 0, 1),
    finiteNumber(raw[1], 0.1, -5, 5),
    finiteNumber(raw[2], 0.25, 0, 1),
    finiteNumber(raw[3], 1, -5, 5),
  ];
}

export function normalizePreset(raw: unknown): Scene3DPreset | null {
  if (!isRecord(raw)) return null;
  const kind = raw.kind === 'pose' || raw.kind === 'expression' || raw.kind === 'camera' ? raw.kind : undefined;
  const targets: Record<string, Scene3DPresetTarget> = {};
  if (isRecord(raw.targets)) {
    for (const [targetKey, val] of Object.entries(raw.targets).slice(0, 120)) {
      const cleanKey = targetKey.trim().slice(0, 160);
      if (!cleanKey || !isRecord(val)) continue;
      const entry: Scene3DPresetTarget = {};
      if (Array.isArray(val.position) && val.position.length >= 3) entry.position = normalizeVec3(val.position, [0, 0, 0]);
      if (Array.isArray(val.rotation) && val.rotation.length >= 3) entry.rotation = normalizeVec3(val.rotation, [0, 0, 0]);
      if (Array.isArray(val.scale) && val.scale.length >= 3) entry.scale = normalizeVec3(val.scale, [1, 1, 1]);
      const morphs = normalizeMorphOverrides(val.morphs);
      if (morphs) entry.morphs = morphs;
      if (Object.keys(entry).length > 0) targets[cleanKey] = entry;
    }
  }
  const camera = isRecord(raw.camera) ? normalizeCamera(raw.camera) : undefined;
  if (Object.keys(targets).length === 0 && !camera) return null;
  return {
    ...(typeof raw.label === 'string' && raw.label.trim() ? { label: raw.label.trim().slice(0, 80) } : {}),
    ...(kind ? { kind } : {}),
    targets,
    ...(camera ? { camera } : {}),
  };
}

export function normalizePresets(raw: unknown): Record<string, Scene3DPreset> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, Scene3DPreset> = {};
  for (const [key, val] of Object.entries(raw).slice(0, 64)) {
    const cleanKey = key.trim().slice(0, 80);
    if (!cleanKey) continue;
    const norm = normalizePreset(val);
    if (norm) out[cleanKey] = norm;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeConstraint(raw: unknown, index: number): Scene3DConstraint | null {
  if (!isRecord(raw) || typeof raw.type !== 'string') return null;
  const id = normalizeId(raw.id, `constraint-${index + 1}`);
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : true;
  const activeRange =
    Array.isArray(raw.activeRange) &&
    raw.activeRange.length >= 2 &&
    typeof raw.activeRange[0] === 'number' &&
    typeof raw.activeRange[1] === 'number' &&
    Number.isFinite(raw.activeRange[0]) &&
    Number.isFinite(raw.activeRange[1])
      ? ([
          finiteNumber(raw.activeRange[0], 0, 0, 600),
          finiteNumber(raw.activeRange[1], 600, 0, 600),
        ] as [number, number])
      : undefined;

  if (raw.type === 'lookAt') {
    const sourceId = normalizeId(raw.sourceId, '');
    if (!sourceId) return null;
    const targetId = typeof raw.targetId === 'string' && raw.targetId.trim() ? raw.targetId.trim().slice(0, 160) : undefined;
    const targetPoint = Array.isArray(raw.targetPoint) && raw.targetPoint.length >= 3 ? normalizeVec3(raw.targetPoint, [0, 0, 0]) : undefined;
    if (!targetId && !targetPoint) return null;
    return {
      id,
      type: 'lookAt',
      sourceId,
      ...(targetId ? { targetId } : {}),
      ...(targetPoint ? { targetPoint } : {}),
      weight: finiteNumber(raw.weight, 1, 0, 1),
      ...(typeof raw.maxYawDeg === 'number' && Number.isFinite(raw.maxYawDeg)
        ? { maxYawDeg: finiteNumber(raw.maxYawDeg, 180, 0, 180) }
        : {}),
      ...(typeof raw.maxPitchDeg === 'number' && Number.isFinite(raw.maxPitchDeg)
        ? { maxPitchDeg: finiteNumber(raw.maxPitchDeg, 89, 0, 89) }
        : {}),
      ...(activeRange ? { activeRange } : {}),
      enabled,
    };
  }

  if (raw.type === 'twoBoneIk') {
    const upperId = normalizeId(raw.upperId, '');
    const lowerId = normalizeId(raw.lowerId, '');
    const endId = normalizeId(raw.endId, '');
    const targetId = normalizeId(raw.targetId, '');
    if (!upperId || !lowerId || !endId || !targetId) return null;
    return {
      id,
      type: 'twoBoneIk',
      upperId,
      lowerId,
      endId,
      targetId,
      ...(Array.isArray(raw.targetOffset) && raw.targetOffset.length >= 3
        ? { targetOffset: normalizeVec3(raw.targetOffset, [0, 0, 0]) }
        : {}),
      ...(Array.isArray(raw.poleHint) && raw.poleHint.length >= 3
        ? { poleHint: normalizeVec3(raw.poleHint, [0, 0, 1]) }
        : {}),
      weight: finiteNumber(raw.weight, 1, 0, 1),
      ...(activeRange ? { activeRange } : {}),
      enabled,
    };
  }

  if (raw.type === 'spring') {
    const targetId = normalizeId(raw.targetId, '');
    if (!targetId) return null;
    const axis = raw.axis === 'x' || raw.axis === 'y' || raw.axis === 'z' || raw.axis === 'all' ? raw.axis : 'all';
    return {
      id,
      type: 'spring',
      targetId,
      axis,
      stiffness: finiteNumber(raw.stiffness, 60, 1, 1000),
      damping: finiteNumber(raw.damping, 8, 0.1, 200),
      amplitude: finiteNumber(raw.amplitude, 0.35, 0, 5),
      maxAngleRad: finiteNumber(raw.maxAngleRad, 0.65, 0.01, Math.PI),
      enabled,
    };
  }

  return null;
}

export function normalizeClipTrack(raw: unknown, index: number): Scene3DClipTrack | null {
  if (!isRecord(raw)) return null;
  const objectId = normalizeId(raw.objectId, '');
  const clip = typeof raw.clip === 'string' && raw.clip.trim() ? raw.clip.trim().slice(0, 120) : '';
  if (!objectId || !clip) return null;
  return {
    id: normalizeId(raw.id, `clip-${index + 1}`),
    objectId,
    clip,
    startTime: finiteNumber(raw.startTime, 0, 0, 600),
    ...(typeof raw.duration === 'number' && Number.isFinite(raw.duration)
      ? { duration: finiteNumber(raw.duration, 1, 0.01, 600) }
      : {}),
    ...(typeof raw.fadeIn === 'number' && Number.isFinite(raw.fadeIn)
      ? { fadeIn: finiteNumber(raw.fadeIn, 0, 0, 60) }
      : {}),
    ...(typeof raw.fadeOut === 'number' && Number.isFinite(raw.fadeOut)
      ? { fadeOut: finiteNumber(raw.fadeOut, 0, 0, 60) }
      : {}),
    weight: finiteNumber(raw.weight, 1, 0, 1),
    speed: finiteNumber(raw.speed, 1, -10, 10),
    loop: typeof raw.loop === 'boolean' ? raw.loop : true,
    ...(raw.muted === true ? { muted: true } : {}),
  };
}

export function normalizeTimelineEvent(raw: unknown, index: number): Scene3DTimelineEvent | null {
  if (!isRecord(raw) || typeof raw.time !== 'number' || !Number.isFinite(raw.time)) return null;
  const rawActions = Array.isArray(raw.actions) ? raw.actions : [];
  const actions: Scene3DTimelineEventAction[] = [];
  for (const act of rawActions.slice(0, 32)) {
    if (!isRecord(act)) continue;
    const targetId = normalizeId(act.targetId, '');
    const property = typeof act.property === 'string' && act.property.trim() ? act.property.trim().slice(0, 64) : '';
    if (!targetId || !property) continue;
    const out: Scene3DTimelineEventAction = { targetId, property };
    if (Array.isArray(act.delta) && act.delta.length >= 3) {
      out.delta = normalizeVec3(act.delta, [0, 0, 0]);
    } else if (typeof act.delta === 'number' && Number.isFinite(act.delta)) {
      out.delta = finiteNumber(act.delta, 0, -10_000, 10_000);
    }
    if (Array.isArray(act.value) && act.value.length >= 3) {
      out.value = normalizeVec3(act.value, [0, 0, 0]);
    } else if (typeof act.value === 'number' && Number.isFinite(act.value)) {
      out.value = finiteNumber(act.value, 0, -10_000, 10_000);
    } else if (typeof act.value === 'boolean') {
      out.value = act.value;
    } else if (typeof act.value === 'string' && act.value.trim()) {
      out.value = act.value.trim().slice(0, 120);
    }
    if (out.delta === undefined && out.value === undefined) continue;
    if (typeof act.attackSec === 'number' && Number.isFinite(act.attackSec)) {
      out.attackSec = finiteNumber(act.attackSec, 0, 0, 60);
    }
    if (typeof act.holdSec === 'number' && Number.isFinite(act.holdSec)) {
      out.holdSec = finiteNumber(act.holdSec, 0, 0, 600);
    }
    if (typeof act.releaseSec === 'number' && Number.isFinite(act.releaseSec)) {
      out.releaseSec = finiteNumber(act.releaseSec, 0, 0, 60);
    }
    actions.push(out);
  }
  if (actions.length === 0) return null;
  return {
    id: normalizeId(raw.id, `event-${index + 1}`),
    time: finiteNumber(raw.time, 0, 0, 600),
    ...(typeof raw.label === 'string' && raw.label.trim() ? { label: raw.label.trim().slice(0, 80) } : {}),
    actions,
  };
}

export function normalizeBeat(raw: unknown, index: number): Scene3DBeat | null {
  if (!isRecord(raw) || typeof raw.time !== 'number' || !Number.isFinite(raw.time)) return null;
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim().slice(0, 80) : `Beat ${index + 1}`;
  return {
    id: normalizeId(raw.id, `beat-${index + 1}`),
    label,
    time: finiteNumber(raw.time, 0, 0, 600),
  };
}

function normalizeVec2(value: unknown, fallback: [number, number], min: number, max: number): [number, number] {
  if (!Array.isArray(value) || value.length < 2) return [...fallback] as [number, number];
  return [
    finiteNumber(value[0], fallback[0], min, max),
    finiteNumber(value[1], fallback[1], min, max),
  ];
}

const VALID_RENDER_BACKENDS = new Set<RenderBackendId>(['three-webgl2', 'blender-cycles', 'blender-eevee']);
const VALID_BLENDER_DEVICES = new Set<BlenderDevicePreference>(['auto', 'metal', 'cuda', 'optix', 'hip', 'cpu']);

export function normalizeRenderSettings(raw: unknown): Scene3DRenderSettings | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Scene3DRenderSettings = {};
  if (typeof raw.backend === 'string' && VALID_RENDER_BACKENDS.has(raw.backend as RenderBackendId)) {
    out.backend = raw.backend as RenderBackendId;
  }
  if (typeof raw.qualityPreset === 'string' && VALID_QUALITY_PRESETS.has(raw.qualityPreset as RenderQualityPreset)) {
    out.qualityPreset = raw.qualityPreset as RenderQualityPreset;
  }
  if (raw.supersample === 1 || raw.supersample === 1.5 || raw.supersample === 2) {
    out.supersample = raw.supersample;
  }
  if (typeof raw.samples === 'number' && Number.isFinite(raw.samples)) {
    out.samples = Math.round(finiteNumber(raw.samples, 32, 1, 512));
  }
  if (typeof raw.denoise === 'boolean') {
    out.denoise = raw.denoise;
  }
  if (typeof raw.device === 'string' && VALID_BLENDER_DEVICES.has(raw.device as BlenderDevicePreference)) {
    out.device = raw.device as BlenderDevicePreference;
  }
  if (
    raw.lightingPreset === 'none' ||
    raw.lightingPreset === 'stopmotion-warm-cool' ||
    raw.lightingPreset === 'vinyl-studio-rim' ||
    raw.lightingPreset === 'clay-softbox'
  ) {
    out.lightingPreset = raw.lightingPreset;
  }
  if (isRecord(raw.stopMotion)) {
    const sm: Scene3DStopMotionSettings = {};
    if (typeof raw.stopMotion.enabled === 'boolean') sm.enabled = raw.stopMotion.enabled;
    if (typeof raw.stopMotion.stepFrames === 'number' && Number.isFinite(raw.stopMotion.stepFrames)) {
      sm.stepFrames = Math.round(finiteNumber(raw.stopMotion.stepFrames, 2, 1, 4));
    }
    if (typeof raw.stopMotion.subtleBoil === 'number' && Number.isFinite(raw.stopMotion.subtleBoil)) {
      sm.subtleBoil = finiteNumber(raw.stopMotion.subtleBoil, 0.15, 0, 1);
    }
    if (typeof raw.stopMotion.seed === 'number' && Number.isFinite(raw.stopMotion.seed)) {
      sm.seed = Math.round(finiteNumber(raw.stopMotion.seed, 17, 0, 999999));
    }
    if (Object.keys(sm).length > 0) out.stopMotion = sm;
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
    if (typeof raw.dof.fstop === 'number' && Number.isFinite(raw.dof.fstop)) {
      dof.fstop = finiteNumber(raw.dof.fstop, 2.4, 0.95, 16);
    }
    if (typeof raw.dof.blades === 'number' && Number.isFinite(raw.dof.blades)) {
      dof.blades = Math.round(finiteNumber(raw.dof.blades, 7, 0, 12));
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
    if (typeof raw.grade.subtitleScrim === 'number' && Number.isFinite(raw.grade.subtitleScrim)) {
      grade.subtitleScrim = finiteNumber(raw.grade.subtitleScrim, 0, 0, 1);
    }
    if (typeof raw.grade.dither === 'boolean') {
      grade.dither = raw.grade.dither;
    }
    if (Object.keys(grade).length > 0) out.grade = grade;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeDisplaySurface(raw: unknown): DisplaySurfaceSpec | undefined {
  if (!isRecord(raw)) return undefined;
  const out: DisplaySurfaceSpec = {};
  if (Array.isArray(raw.resolution) && raw.resolution.length >= 2) {
    out.resolution = [
      Math.round(finiteNumber(raw.resolution[0], 1280, 160, 4096)),
      Math.round(finiteNumber(raw.resolution[1], 720, 120, 2160)),
    ];
  }
  if (typeof raw.timeOfDay === 'number' && Number.isFinite(raw.timeOfDay)) {
    out.timeOfDay = ((raw.timeOfDay % 24) + 24) % 24;
  }
  if (typeof raw.clockText === 'string' && raw.clockText.trim()) {
    out.clockText = raw.clockText.trim().slice(0, 32);
  }
  if (typeof raw.startClockMinutes === 'number' && Number.isFinite(raw.startClockMinutes)) {
    out.startClockMinutes = finiteNumber(raw.startClockMinutes, 570, 0, 1440);
  }
  if (typeof raw.clockSpeed === 'number' && Number.isFinite(raw.clockSpeed)) {
    out.clockSpeed = finiteNumber(raw.clockSpeed, 1, -120, 120);
  }
  if (typeof raw.wallpaperStyle === 'string' && VALID_WALLPAPER_STYLES.has(raw.wallpaperStyle as DisplayWallpaperStyle)) {
    out.wallpaperStyle = raw.wallpaperStyle as DisplayWallpaperStyle;
  }
  if (Array.isArray(raw.wallpaperColors) && raw.wallpaperColors.length >= 2) {
    out.wallpaperColors = [
      normalizeColor(raw.wallpaperColors[0], '#0f172a'),
      normalizeColor(raw.wallpaperColors[1], '#1e3a5f'),
    ];
  }
  if (typeof raw.showStars === 'boolean') out.showStars = raw.showStars;
  if (typeof raw.showMenuBar === 'boolean') out.showMenuBar = raw.showMenuBar;
  if (typeof raw.menuTitle === 'string' && raw.menuTitle.trim()) {
    out.menuTitle = raw.menuTitle.trim().slice(0, 40);
  }
  if (typeof raw.showDock === 'boolean') out.showDock = raw.showDock;
  if (Array.isArray(raw.dockItems)) {
    const items: DisplaySurfaceDockItem[] = [];
    for (let i = 0; i < Math.min(raw.dockItems.length, 16); i++) {
      const it = raw.dockItems[i];
      if (!isRecord(it)) continue;
      items.push({
        id: normalizeId(it.id, `dock-${i + 1}`),
        label: typeof it.label === 'string' && it.label.trim() ? it.label.trim().slice(0, 32) : `App ${i + 1}`,
        ...(typeof it.color === 'string' ? { color: normalizeColor(it.color, '#38bdf8') } : {}),
        ...(typeof it.active === 'boolean' ? { active: it.active } : {}),
        ...(typeof it.bounceAt === 'number' && Number.isFinite(it.bounceAt)
          ? { bounceAt: finiteNumber(it.bounceAt, 0, 0, 600) }
          : {}),
      });
    }
    if (items.length > 0) out.dockItems = items;
  }
  if (Array.isArray(raw.windows)) {
    const wins: DisplaySurfaceWindowSpec[] = [];
    for (let i = 0; i < Math.min(raw.windows.length, 24); i++) {
      const w = raw.windows[i];
      if (!isRecord(w)) continue;
      const kind: DisplaySurfaceWindowKind =
        typeof w.kind === 'string' && VALID_WINDOW_KINDS.has(w.kind as DisplaySurfaceWindowKind)
          ? (w.kind as DisplaySurfaceWindowKind)
          : 'custom';
      const win: DisplaySurfaceWindowSpec = {
        id: normalizeId(w.id, `win-${i + 1}`),
        kind,
        title: typeof w.title === 'string' && w.title.trim() ? w.title.trim().slice(0, 80) : `Window ${i + 1}`,
        x: finiteNumber(w.x, 120 + i * 40, -2000, 4096),
        y: finiteNumber(w.y, 90 + i * 32, -2000, 2160),
        width: finiteNumber(w.width, 480, 80, 4096),
        height: finiteNumber(w.height, 300, 60, 2160),
      };
      if (typeof w.zIndex === 'number' && Number.isFinite(w.zIndex)) win.zIndex = Math.round(finiteNumber(w.zIndex, i, -100, 1000));
      if (typeof w.open === 'boolean') win.open = w.open;
      if (typeof w.openTime === 'number' && Number.isFinite(w.openTime)) win.openTime = finiteNumber(w.openTime, 0, 0, 600);
      if (typeof w.closeTime === 'number' && Number.isFinite(w.closeTime)) win.closeTime = finiteNumber(w.closeTime, 600, 0, 600);
      if (typeof w.opacity === 'number' && Number.isFinite(w.opacity)) win.opacity = finiteNumber(w.opacity, 1, 0, 1);
      if (typeof w.scale === 'number' && Number.isFinite(w.scale)) win.scale = finiteNumber(w.scale, 1, 0.05, 4);
      if (typeof w.accentColor === 'string') win.accentColor = normalizeColor(w.accentColor, '#38bdf8');
      if (typeof w.bgColor === 'string') win.bgColor = normalizeColor(w.bgColor, '#0f172a');
      if (typeof w.headerColor === 'string') win.headerColor = normalizeColor(w.headerColor, '#1e293b');
      if (typeof w.textColor === 'string') win.textColor = normalizeColor(w.textColor, '#f8fafc');
      if (Array.isArray(w.lines)) {
        win.lines = w.lines
          .filter((l): l is string => typeof l === 'string')
          .slice(0, 64)
          .map((l) => l.slice(0, 240));
      }
      if (typeof w.typingCharsPerSec === 'number' && Number.isFinite(w.typingCharsPerSec)) {
        win.typingCharsPerSec = finiteNumber(w.typingCharsPerSec, 24, 0, 400);
      }
      if (typeof w.typingStartTime === 'number' && Number.isFinite(w.typingStartTime)) {
        win.typingStartTime = finiteNumber(w.typingStartTime, 0, 0, 600);
      }
      if (typeof w.selectedLine === 'number' && Number.isFinite(w.selectedLine)) {
        win.selectedLine = Math.round(finiteNumber(w.selectedLine, -1, -1, 64));
      }
      if (Array.isArray(w.deletedLines)) {
        win.deletedLines = w.deletedLines
          .filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
          .slice(0, 64)
          .map((n) => Math.round(finiteNumber(n, 0, 0, 64)));
      }
      if (typeof w.progress === 'number' && Number.isFinite(w.progress)) {
        win.progress = finiteNumber(w.progress, 0, 0, 1);
      }
      if (Array.isArray(w.toggles)) {
        const toggles: DisplaySurfaceWindowToggle[] = [];
        for (let ti = 0; ti < Math.min(w.toggles.length, 16); ti++) {
          const tg = w.toggles[ti];
          if (!isRecord(tg)) continue;
          toggles.push({
            id: normalizeId(tg.id, `toggle-${ti + 1}`),
            label: typeof tg.label === 'string' ? tg.label.slice(0, 60) : `Option ${ti + 1}`,
            checked: Boolean(tg.checked),
            ...(typeof tg.x === 'number' && Number.isFinite(tg.x) ? { x: finiteNumber(tg.x, 0, 0, 4096) } : {}),
            ...(typeof tg.y === 'number' && Number.isFinite(tg.y) ? { y: finiteNumber(tg.y, 0, 0, 2160) } : {}),
          });
        }
        if (toggles.length > 0) win.toggles = toggles;
      }
      if (Array.isArray(w.buttons)) {
        const buttons: DisplaySurfaceWindowButton[] = [];
        for (let bi = 0; bi < Math.min(w.buttons.length, 16); bi++) {
          const bt = w.buttons[bi];
          if (!isRecord(bt)) continue;
          buttons.push({
            id: normalizeId(bt.id, `btn-${bi + 1}`),
            label: typeof bt.label === 'string' ? bt.label.slice(0, 40) : `Button ${bi + 1}`,
            ...(typeof bt.x === 'number' && Number.isFinite(bt.x) ? { x: finiteNumber(bt.x, 0, 0, 4096) } : {}),
            ...(typeof bt.y === 'number' && Number.isFinite(bt.y) ? { y: finiteNumber(bt.y, 0, 0, 2160) } : {}),
            ...(typeof bt.width === 'number' && Number.isFinite(bt.width) ? { width: finiteNumber(bt.width, 100, 24, 600) } : {}),
            ...(typeof bt.height === 'number' && Number.isFinite(bt.height) ? { height: finiteNumber(bt.height, 34, 18, 200) } : {}),
            ...(typeof bt.active === 'boolean' ? { active: bt.active } : {}),
            ...(typeof bt.primary === 'boolean' ? { primary: bt.primary } : {}),
          });
        }
        if (buttons.length > 0) win.buttons = buttons;
      }
      if (Array.isArray(w.moveWaypoints)) {
        const wps: Array<{ time: number; x: number; y: number }> = [];
        for (const wp of w.moveWaypoints.slice(0, 64)) {
          if (!isRecord(wp) || typeof wp.time !== 'number' || typeof wp.x !== 'number' || typeof wp.y !== 'number') continue;
          wps.push({
            time: finiteNumber(wp.time, 0, 0, 600),
            x: finiteNumber(wp.x, win.x, -2000, 4096),
            y: finiteNumber(wp.y, win.y, -2000, 2160),
          });
        }
        if (wps.length > 0) {
          wps.sort((a, b) => a.time - b.time);
          win.moveWaypoints = wps;
        }
      }
      wins.push(win);
    }
    out.windows = wins;
  }
  if (isRecord(raw.cursor)) {
    const c: DisplaySurfaceCursorSpec = {
      x: finiteNumber(raw.cursor.x, 640, 0, 4096),
      y: finiteNumber(raw.cursor.y, 360, 0, 2160),
      ...(typeof raw.cursor.visible === 'boolean' ? { visible: raw.cursor.visible } : {}),
      ...(typeof raw.cursor.clicking === 'boolean' ? { clicking: raw.cursor.clicking } : {}),
    };
    if (Array.isArray(raw.cursor.waypoints)) {
      const wps: DisplaySurfaceCursorWaypoint[] = [];
      for (const wp of raw.cursor.waypoints.slice(0, 128)) {
        if (!isRecord(wp) || typeof wp.time !== 'number' || typeof wp.x !== 'number' || typeof wp.y !== 'number') continue;
        wps.push({
          time: finiteNumber(wp.time, 0, 0, 600),
          x: finiteNumber(wp.x, 0, 0, 4096),
          y: finiteNumber(wp.y, 0, 0, 2160),
          ...(typeof wp.click === 'boolean' ? { click: wp.click } : {}),
        });
      }
      if (wps.length > 0) {
        wps.sort((a, b) => a.time - b.time);
        c.waypoints = wps;
      }
    }
    out.cursor = c;
  }
  if (Array.isArray(raw.notifications)) {
    const notes: DisplaySurfaceNotificationSpec[] = [];
    for (let i = 0; i < Math.min(raw.notifications.length, 24); i++) {
      const n = raw.notifications[i];
      if (!isRecord(n)) continue;
      notes.push({
        id: normalizeId(n.id, `note-${i + 1}`),
        title: typeof n.title === 'string' && n.title.trim() ? n.title.trim().slice(0, 80) : `Notice ${i + 1}`,
        ...(typeof n.body === 'string' ? { body: n.body.slice(0, 180) } : {}),
        ...(typeof n.time === 'number' && Number.isFinite(n.time) ? { time: finiteNumber(n.time, 0, 0, 600) } : {}),
        ...(typeof n.duration === 'number' && Number.isFinite(n.duration)
          ? { duration: finiteNumber(n.duration, 3.5, 0.2, 60) }
          : {}),
        ...(typeof n.accentColor === 'string' ? { accentColor: normalizeColor(n.accentColor, '#38bdf8') } : {}),
      });
    }
    if (notes.length > 0) out.notifications = notes;
  }
  if (raw.cameraMode === 'orthographic' || raw.cameraMode === 'perspective') out.cameraMode = raw.cameraMode;
  if (typeof raw.fov === 'number' && Number.isFinite(raw.fov)) out.fov = finiteNumber(raw.fov, 35, 10, 90);
  if (typeof raw.stageDepth === 'number' && Number.isFinite(raw.stageDepth)) {
    out.stageDepth = finiteNumber(raw.stageDepth, 1.2, 0.2, 10);
  }
  if (typeof raw.borderRadius === 'number' && Number.isFinite(raw.borderRadius)) {
    out.borderRadius = finiteNumber(raw.borderRadius, 0.04, 0, 0.5);
  }
  if (typeof raw.bezelColor === 'string') out.bezelColor = normalizeColor(raw.bezelColor, '#18181b');
  if (typeof raw.bezelThickness === 'number' && Number.isFinite(raw.bezelThickness)) {
    out.bezelThickness = finiteNumber(raw.bezelThickness, 0.06, 0, 0.5);
  }
  return out;
}

export function normalizeDisplaySpace(raw: unknown): DisplaySpaceAttachment | undefined {
  if (!isRecord(raw)) return undefined;
  const screenId = normalizeId(raw.screenId, '');
  if (!screenId) return undefined;
  const mode: DisplaySpaceAttachment['mode'] =
    raw.mode === 'inside' || raw.mode === 'crossing' || raw.mode === 'outside' ? raw.mode : 'inside';
  const out: DisplaySpaceAttachment = {
    screenId,
    mode,
    ...(typeof raw.crossProgress === 'number' && Number.isFinite(raw.crossProgress)
      ? { crossProgress: finiteNumber(raw.crossProgress, mode === 'outside' ? 1 : 0, 0, 1) }
      : {}),
    ...(Array.isArray(raw.pixelPos) && raw.pixelPos.length >= 2
      ? { pixelPos: normalizeVec2(raw.pixelPos, [640, 360], -2000, 4096) }
      : {}),
    ...(typeof raw.zDepth === 'number' && Number.isFinite(raw.zDepth)
      ? { zDepth: finiteNumber(raw.zDepth, -0.15, -5, 5) }
      : {}),
    ...(typeof raw.layerZ === 'number' && Number.isFinite(raw.layerZ)
      ? { layerZ: Math.round(finiteNumber(raw.layerZ, 10, -100, 1000)) }
      : {}),
    ...(typeof raw.inScreenScale === 'number' && Number.isFinite(raw.inScreenScale)
      ? { inScreenScale: finiteNumber(raw.inScreenScale, 1, 0.05, 10) }
      : {}),
  };
  return out;
}

export function normalizeCameraRules(raw: unknown): Scene3DCameraRules | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Scene3DCameraRules = {};
  if (Array.isArray(raw.keepScreenVisible)) {
    const list = raw.keepScreenVisible
      .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      .map((s) => s.trim().slice(0, 160))
      .slice(0, 16);
    if (list.length > 0) out.keepScreenVisible = list;
  }
  if (Array.isArray(raw.stayInsideScreen)) {
    const pairs: Array<{ actorId: string; screenId: string }> = [];
    for (const item of raw.stayInsideScreen.slice(0, 32)) {
      if (!isRecord(item) || typeof item.actorId !== 'string' || typeof item.screenId !== 'string') continue;
      const actorId = item.actorId.trim().slice(0, 160);
      const screenId = item.screenId.trim().slice(0, 160);
      if (actorId && screenId) pairs.push({ actorId, screenId });
    }
    if (pairs.length > 0) out.stayInsideScreen = pairs;
  }
  if (typeof raw.minScreenMargin === 'number' && Number.isFinite(raw.minScreenMargin)) {
    out.minScreenMargin = finiteNumber(raw.minScreenMargin, 0.03, 0, 0.45);
  }
  if (typeof raw.minSubtitleMargin === 'number' && Number.isFinite(raw.minSubtitleMargin)) {
    out.minSubtitleMargin = finiteNumber(raw.minSubtitleMargin, 0.14, 0, 0.45);
  }
  if (typeof raw.maxScreenWidthFraction === 'number' && Number.isFinite(raw.maxScreenWidthFraction)) {
    out.maxScreenWidthFraction = finiteNumber(raw.maxScreenWidthFraction, 0.94, 0.1, 1.5);
  }
  if (typeof raw.minScreenWidthFraction === 'number' && Number.isFinite(raw.minScreenWidthFraction)) {
    out.minScreenWidthFraction = finiteNumber(raw.minScreenWidthFraction, 0.15, 0.02, 1.0);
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

export function normalizeObject(raw: unknown, index: number, warnings?: string[], basePath?: string | null): Scene3DObject {
  const obj = isRecord(raw) ? raw : {};
  const objIdForWarn = normalizeId(obj.id, `obj-${index + 1}`);
  const rawType = typeof obj.type === 'string' ? obj.type.trim() : '';
  const aliasedType = rawType ? OBJECT_TYPE_ALIASES[rawType] ?? OBJECT_TYPE_ALIASES[rawType.toLowerCase()] : undefined;
  const resolvedRawType = aliasedType ?? rawType;
  const hasKnownType = Boolean(resolvedRawType && VALID_OBJECT_TYPES.has(resolvedRawType as Scene3DObjectType));
  if (rawType && !hasKnownType) {
    warnings?.push(`Object "${objIdForWarn}" has unsupported type "${rawType}"; fell back to "box".`);
  }
  const type: Scene3DObjectType = hasKnownType ? (resolvedRawType as Scene3DObjectType) : 'box';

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
      const normalizedImg = normalizeTextureSource(obj.geometry.imageSrc, basePath);
      if (normalizedImg) {
        geometry.imageSrc = normalizedImg;
      } else {
        warnings?.push(`Object "${objIdForWarn}" geometry.imageSrc rejected (must be offline workspace image path or data:image/ URI <= 6MB).`);
      }
    }
    if (typeof obj.geometry.unlit === 'boolean') geometry.unlit = obj.geometry.unlit;
    if (typeof obj.geometry.assetPath === 'string') geometry.assetPath = obj.geometry.assetPath.trim().slice(0, 512);
    if (typeof obj.geometry.title === 'string') geometry.title = obj.geometry.title.slice(0, 120);
    if (typeof obj.geometry.subtitle === 'string') geometry.subtitle = obj.geometry.subtitle.slice(0, 200);
    if (Array.isArray(obj.geometry.lines)) {
      geometry.lines = obj.geometry.lines
        .filter((l): l is string => typeof l === 'string')
        .slice(0, 64)
        .map((l) => l.slice(0, 240));
    }
    if (typeof obj.geometry.windowKind === 'string' && VALID_WINDOW_KINDS.has(obj.geometry.windowKind as DisplaySurfaceWindowKind)) {
      geometry.windowKind = obj.geometry.windowKind as DisplaySurfaceWindowKind;
    }
    if (typeof obj.geometry.headerColor === 'string') geometry.headerColor = normalizeColor(obj.geometry.headerColor, '#1e293b');
    if (typeof obj.geometry.progress === 'number' && Number.isFinite(obj.geometry.progress)) {
      geometry.progress = finiteNumber(obj.geometry.progress, 0, 0, 1);
    }
    if (typeof obj.geometry.showControls === 'boolean') geometry.showControls = obj.geometry.showControls;
    if (typeof obj.geometry.label === 'string') geometry.label = obj.geometry.label.slice(0, 80);
    if (typeof obj.geometry.tabColor === 'string') geometry.tabColor = normalizeColor(obj.geometry.tabColor, '#38bdf8');
    if (typeof obj.geometry.openAmount === 'number' && Number.isFinite(obj.geometry.openAmount)) {
      geometry.openAmount = finiteNumber(obj.geometry.openAmount, 0, 0, 1);
    }
    if (typeof obj.geometry.badgeCount === 'number' && Number.isFinite(obj.geometry.badgeCount)) {
      geometry.badgeCount = Math.round(finiteNumber(obj.geometry.badgeCount, 0, 0, 9999));
    }
    if (typeof obj.geometry.mascotStyle === 'string' && VALID_MASCOT_STYLES.has(obj.geometry.mascotStyle as MascotStyle)) {
      geometry.mascotStyle = obj.geometry.mascotStyle as MascotStyle;
    }
    if (typeof obj.geometry.bodyColor === 'string') geometry.bodyColor = normalizeColor(obj.geometry.bodyColor, '#38bdf8');
    if (typeof obj.geometry.faceColor === 'string') geometry.faceColor = normalizeColor(obj.geometry.faceColor, '#0f172a');
    if (typeof obj.geometry.limbColor === 'string') geometry.limbColor = normalizeColor(obj.geometry.limbColor, '#1e293b');
    if (typeof obj.geometry.expression === 'string' && VALID_MASCOT_EXPRESSIONS.has(obj.geometry.expression as MascotExpression)) {
      geometry.expression = obj.geometry.expression as MascotExpression;
    }
    if (typeof obj.geometry.eyeOpen === 'number' && Number.isFinite(obj.geometry.eyeOpen)) {
      geometry.eyeOpen = finiteNumber(obj.geometry.eyeOpen, 1, 0.04, 1.5);
    }
    if (typeof obj.geometry.mouthOpen === 'number' && Number.isFinite(obj.geometry.mouthOpen)) {
      geometry.mouthOpen = finiteNumber(obj.geometry.mouthOpen, 0.08, 0, 1);
    }
    if (typeof obj.geometry.earTilt === 'number' && Number.isFinite(obj.geometry.earTilt)) {
      geometry.earTilt = finiteNumber(obj.geometry.earTilt, 0, -2, 2);
    }
    if (typeof obj.geometry.antennaGlow === 'number' && Number.isFinite(obj.geometry.antennaGlow)) {
      geometry.antennaGlow = finiteNumber(obj.geometry.antennaGlow, 0.6, 0, 5);
    }
    if (typeof obj.geometry.headScale === 'number' && Number.isFinite(obj.geometry.headScale)) {
      geometry.headScale = finiteNumber(obj.geometry.headScale, 1, 0.4, 2);
    }
  }

  let material: Scene3DMaterial | undefined;
  if (isRecord(obj.material)) {
    const m = obj.material;
    const map = normalizeTextureSource(m.map, basePath);
    const normalMap = normalizeTextureSource(m.normalMap, basePath);
    const roughnessMap = normalizeTextureSource(m.roughnessMap, basePath);
    const metalnessMap = normalizeTextureSource(m.metalnessMap, basePath);
    const aoMap = normalizeTextureSource(m.aoMap, basePath);
    const emissiveMap = normalizeTextureSource(m.emissiveMap, basePath);
    const displacementMap = normalizeTextureSource(m.displacementMap, basePath);
    const sheenColor = typeof m.sheenColor === 'string' ? normalizeColor(m.sheenColor, '') : '';
    const materialPackRef =
      typeof m.materialPackRef === 'string' && /^[a-z-]+:[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?$/.test(m.materialPackRef.trim())
        ? m.materialPackRef.trim()
        : undefined;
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
      ...(displacementMap ? { displacementMap } : {}),
      ...(typeof m.displacementScale === 'number' && Number.isFinite(m.displacementScale)
        ? { displacementScale: finiteNumber(m.displacementScale, 0.008, 0, 0.25) }
        : {}),
      ...(typeof m.displacementMidlevel === 'number' && Number.isFinite(m.displacementMidlevel)
        ? { displacementMidlevel: finiteNumber(m.displacementMidlevel, 0.5, 0, 1) }
        : {}),
      ...(typeof m.subdivisionLevel === 'number' && Number.isFinite(m.subdivisionLevel)
        ? { subdivisionLevel: Math.round(finiteNumber(m.subdivisionLevel, 2, 0, 4)) }
        : {}),
      ...(materialPackRef ? { materialPackRef } : {}),
      ...(Array.isArray(m.uvRepeat) && m.uvRepeat.length >= 2 ? { uvRepeat: normalizeVec2(m.uvRepeat, [1, 1], 0.01, 100) } : {}),
      ...(Array.isArray(m.uvOffset) && m.uvOffset.length >= 2 ? { uvOffset: normalizeVec2(m.uvOffset, [0, 0], -100, 100) } : {}),
      ...(typeof m.sheen === 'number' && Number.isFinite(m.sheen) ? { sheen: finiteNumber(m.sheen, 0, 0, 1) } : {}),
      ...(typeof m.sheenRoughness === 'number' && Number.isFinite(m.sheenRoughness)
        ? { sheenRoughness: finiteNumber(m.sheenRoughness, 1, 0, 1) }
        : {}),
      ...(sheenColor && sheenColor !== 'auto' && sheenColor !== 'transparent' ? { sheenColor } : {}),
      ...(typeof m.subsurface === 'number' && Number.isFinite(m.subsurface)
        ? { subsurface: finiteNumber(m.subsurface, 0, 0, 1) }
        : {}),
      ...(Array.isArray(m.subsurfaceRadius) && m.subsurfaceRadius.length >= 3
        ? {
            subsurfaceRadius: [
              finiteNumber(m.subsurfaceRadius[0], 1.0, 0, 10),
              finiteNumber(m.subsurfaceRadius[1], 0.35, 0, 10),
              finiteNumber(m.subsurfaceRadius[2], 0.2, 0, 10),
            ] as Vec3,
          }
        : {}),
      ...(typeof m.subsurfaceScale === 'number' && Number.isFinite(m.subsurfaceScale)
        ? { subsurfaceScale: finiteNumber(m.subsurfaceScale, 0.05, 0, 5) }
        : {}),
      ...(isRecord(m.fuzz)
        ? (() => {
            const f = m.fuzz;
            const fuzzOut: Scene3DMaterialFuzz = {};
            if (typeof f.enabled === 'boolean') fuzzOut.enabled = f.enabled;
            if (f.engine === 'hair-curves' || f.engine === 'particles') fuzzOut.engine = f.engine;
            if (typeof f.density === 'number' && Number.isFinite(f.density)) {
              fuzzOut.density = Math.round(finiteNumber(f.density, 4000, 100, 40000));
            }
            if (typeof f.length === 'number' && Number.isFinite(f.length)) {
              fuzzOut.length = finiteNumber(f.length, 0.025, 0.001, 0.5);
            }
            if (typeof f.thickness === 'number' && Number.isFinite(f.thickness)) {
              fuzzOut.thickness = finiteNumber(f.thickness, 0.002, 0.00005, 0.05);
            }
            if (typeof f.roughness === 'number' && Number.isFinite(f.roughness)) {
              fuzzOut.roughness = finiteNumber(f.roughness, 0.35, 0, 1);
            }
            if (typeof f.frizz === 'number' && Number.isFinite(f.frizz)) {
              fuzzOut.frizz = finiteNumber(f.frizz, 0.0025, 0, 0.05);
            }
            if (typeof f.clump === 'number' && Number.isFinite(f.clump)) {
              fuzzOut.clump = finiteNumber(f.clump, 0.15, -1, 1);
            }
            if (typeof f.color === 'string') {
              const fc = normalizeColor(f.color, '');
              if (fc && fc !== 'auto' && fc !== 'transparent') fuzzOut.color = fc;
            }
            if (typeof f.seed === 'number' && Number.isFinite(f.seed)) {
              fuzzOut.seed = Math.round(finiteNumber(f.seed, 1, 0, 999999));
            }
            return Object.keys(fuzzOut).length > 0 ? { fuzz: fuzzOut } : {};
          })()
        : {}),
      ...(isRecord(m.weave) &&
      (m.weave.pattern === 'v-stitch-knit' || m.weave.pattern === 'ribbed-knit' || m.weave.pattern === 'tartan-plaid')
        ? (() => {
            const w = m.weave;
            const pattern: MaterialWeavePattern =
              w.pattern === 'ribbed-knit' ? 'ribbed-knit' : w.pattern === 'tartan-plaid' ? 'tartan-plaid' : 'v-stitch-knit';
            const weaveOut: Scene3DMaterialWeave = { pattern };
            if (typeof w.heatherColor === 'string') {
              const hc = normalizeColor(w.heatherColor, '');
              if (hc && hc !== 'auto' && hc !== 'transparent') weaveOut.heatherColor = hc;
            }
            if (typeof w.accentColor === 'string') {
              const ac = normalizeColor(w.accentColor, '');
              if (ac && ac !== 'auto' && ac !== 'transparent') weaveOut.accentColor = ac;
            }
            if (typeof w.tertiaryColor === 'string') {
              const tc = normalizeColor(w.tertiaryColor, '');
              if (tc && tc !== 'auto' && tc !== 'transparent') weaveOut.tertiaryColor = tc;
            }
            if (typeof w.uStitches === 'number' && Number.isFinite(w.uStitches)) {
              weaveOut.uStitches = finiteNumber(w.uStitches, 48, 4, 200);
            }
            if (typeof w.vCourses === 'number' && Number.isFinite(w.vCourses)) {
              weaveOut.vCourses = finiteNumber(w.vCourses, 64, 4, 200);
            }
            if (typeof w.displacementScale === 'number' && Number.isFinite(w.displacementScale)) {
              weaveOut.displacementScale = finiteNumber(w.displacementScale, 0.0046, 0, 0.05);
            }
            if (w.projection === 'uv' || w.projection === 'cylindrical') {
              weaveOut.projection = w.projection;
            }
            return { weave: weaveOut };
          })()
        : {}),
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
  const morphOverrides = normalizeMorphOverrides(obj.morphOverrides);
  const glbMeta = normalizeGlbMeta(obj.glbMeta);
  const displaySurface = normalizeDisplaySurface(obj.displaySurface);
  const displaySpace = normalizeDisplaySpace(obj.displaySpace);
  let hairGroom: Scene3DHairGroomSpec | undefined;
  if (isRecord(obj.hairGroom)) {
    const hg = obj.hairGroom;
    const gOut: Scene3DHairGroomSpec = {};
    if (typeof hg.enabled === 'boolean') gOut.enabled = hg.enabled;
    if (
      hg.style === 'bob-bangs' ||
      hg.style === 'short-layered' ||
      hg.style === 'long-straight' ||
      hg.style === 'ponytail' ||
      hg.style === 'curly-short' ||
      hg.style === 'tousled-layered' ||
      hg.style === 'feathered-bob' ||
      hg.style === 'none' ||
      hg.style === 'custom'
    ) {
      gOut.style = hg.style;
    }
    if (typeof hg.melanin === 'number' && Number.isFinite(hg.melanin)) gOut.melanin = finiteNumber(hg.melanin, 0.95, 0, 1);
    if (typeof hg.melaninRedness === 'number' && Number.isFinite(hg.melaninRedness)) {
      gOut.melaninRedness = finiteNumber(hg.melaninRedness, 0.16, 0, 1);
    }
    if (typeof hg.roughness === 'number' && Number.isFinite(hg.roughness)) gOut.roughness = finiteNumber(hg.roughness, 0.25, 0.05, 1);
    if (typeof hg.coat === 'number' && Number.isFinite(hg.coat)) gOut.coat = finiteNumber(hg.coat, 0.35, 0, 1);
    if (typeof hg.strandCount === 'number' && Number.isFinite(hg.strandCount)) {
      gOut.strandCount = Math.round(finiteNumber(hg.strandCount, 12000, 500, 40000));
    }
    if (typeof hg.clump === 'number' && Number.isFinite(hg.clump)) gOut.clump = finiteNumber(hg.clump, 0.8, 0, 1);
    if (typeof hg.frizz === 'number' && Number.isFinite(hg.frizz)) gOut.frizz = finiteNumber(hg.frizz, 0.0015, 0, 0.02);
    if (typeof hg.noise === 'number' && Number.isFinite(hg.noise)) gOut.noise = finiteNumber(hg.noise, 0.0018, 0, 0.02);
    if (typeof hg.radius === 'number' && Number.isFinite(hg.radius)) gOut.radius = finiteNumber(hg.radius, 0.00055, 0.0001, 0.005);
    if (typeof hg.targetSubNode === 'string' && hg.targetSubNode.trim()) {
      gOut.targetSubNode = hg.targetSubNode.trim().slice(0, 80);
    }
    if (typeof hg.groomPath === 'string' && isSafeSceneAssetRef(hg.groomPath.trim(), new Set(['.json']))) {
      gOut.groomPath = hg.groomPath.trim();
    }
    if (typeof hg.seed === 'number' && Number.isFinite(hg.seed)) gOut.seed = Math.round(finiteNumber(hg.seed, 42, 0, 999999));
    if (Object.keys(gOut).length > 0) hairGroom = gOut;
  }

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
    ...(morphOverrides ? { morphOverrides } : {}),
    ...(glbMeta ? { glbMeta } : {}),
    ...(displaySurface ? { displaySurface } : {}),
    ...(displaySpace ? { displaySpace } : {}),
    ...(hairGroom ? { hairGroom } : {}),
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
  const defaultTarget = property.startsWith('camera') || property === 'activeCamera' ? '__camera__' : '';
  const targetId = normalizeId(raw.targetId, defaultTarget);
  if (!targetId) return null;
  const isScalar =
    property === 'opacity' ||
    property === 'morphWeight' ||
    property === 'crossProgress' ||
    property === 'displayTimeOfDay' ||
    property === 'typingProgress' ||
    property === 'cameraFov' ||
    property === 'cameraRoll' ||
    property === 'cameraFocusDistance' ||
    property === 'cameraAperture';
  const isStringOrWeights = property === 'preset' || property === 'activeCamera';
  const rawFrames = Array.isArray(raw.keyframes) ? raw.keyframes : [];
  const keyframes: Scene3DKeyframe[] = [];
  for (const frame of rawFrames) {
    if (!isRecord(frame) || typeof frame.time !== 'number' || !Number.isFinite(frame.time)) continue;
    const time = Math.max(0, Math.min(600, frame.time));
    let value: Scene3DKeyframeValue;
    if (isStringOrWeights) {
      if (typeof frame.value === 'string' && frame.value.trim()) {
        value = frame.value.trim().slice(0, 120);
      } else if (property === 'preset' && isRecord(frame.value)) {
        const weights: Record<string, number> = {};
        for (const [k, v] of Object.entries(frame.value).slice(0, 16)) {
          const ck = k.trim().slice(0, 80);
          if (ck && typeof v === 'number' && Number.isFinite(v)) {
            weights[ck] = finiteNumber(v, 0, 0, 1);
          }
        }
        if (Object.keys(weights).length === 0) continue;
        value = weights;
      } else {
        continue;
      }
    } else if (isScalar) {
      if (property === 'cameraFov') value = finiteNumber(frame.value, 42, 15, 110);
      else if (property === 'cameraRoll') value = finiteNumber(frame.value, 0, -Math.PI * 4, Math.PI * 4);
      else if (property === 'cameraFocusDistance') value = finiteNumber(frame.value, 6, 0.1, 500);
      else if (property === 'cameraAperture') value = finiteNumber(frame.value, 0.02, 0, 0.2);
      else if (property === 'displayTimeOfDay') value = finiteNumber(frame.value, 12, 0, 24);
      else value = finiteNumber(frame.value, property === 'morphWeight' || property === 'crossProgress' || property === 'typingProgress' ? 0 : 1, 0, 1);
    } else {
      value = normalizeVec3(frame.value, [0, 0, 0]);
    }
    const kfEasing =
      typeof frame.easing === 'string' && VALID_EASINGS.has(frame.easing as TrackEasing)
        ? (frame.easing as TrackEasing)
        : undefined;
    const kfBezier = normalizeBezier(frame.bezier);
    keyframes.push({
      time,
      value,
      ...(kfEasing ? { easing: kfEasing } : {}),
      ...(kfBezier ? { bezier: kfBezier } : {}),
    });
  }
  keyframes.sort((a, b) => a.time - b.time);
  if (keyframes.length === 0) return null;
  const easing = typeof raw.easing === 'string' && VALID_EASINGS.has(raw.easing as TrackEasing)
    ? (raw.easing as TrackEasing)
    : property === 'activeCamera'
      ? 'step'
      : 'easeInOut';
  const bezier = normalizeBezier(raw.bezier);
  const cameraPathMode = raw.cameraPathMode === 'catmullRom' || raw.cameraPathMode === 'linear' ? raw.cameraPathMode : undefined;
  return {
    id: normalizeId(raw.id, `track-${index + 1}`),
    targetId,
    property,
    easing,
    ...(bezier ? { bezier } : {}),
    ...(cameraPathMode ? { cameraPathMode } : {}),
    ...(raw.muted === true ? { muted: true } : {}),
    ...(raw.locked === true ? { locked: true } : {}),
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
  const defaultAmp = kind === 'pulse' ? 0.08 : kind === 'breathe' ? 0.03 : kind === 'autoBlink' ? 1 : 0.25;
  return {
    id: normalizeId(raw.id, `motion-${index + 1}`),
    targetId,
    kind,
    speed: finiteNumber(raw.speed, 1, -20, 20),
    amplitude: finiteNumber(raw.amplitude, defaultAmp, 0, 20),
    axis,
    ...(typeof raw.seed === 'number' && Number.isFinite(raw.seed) ? { seed: Math.round(raw.seed) } : {}),
    ...(typeof raw.interval === 'number' && Number.isFinite(raw.interval)
      ? { interval: finiteNumber(raw.interval, 3.4, 0.4, 30) }
      : {}),
    ...(typeof raw.blinkDuration === 'number' && Number.isFinite(raw.blinkDuration)
      ? { blinkDuration: finiteNumber(raw.blinkDuration, 0.16, 0.04, 1.5) }
      : {}),
    ...(typeof raw.morphName === 'string' && raw.morphName.trim()
      ? { morphName: raw.morphName.trim().slice(0, 120) }
      : {}),
  };
}

export function defaultLights(): Scene3DLight[] {
  return [
    { id: 'ambient-fill', type: 'ambient', color: '#cbd5e1', intensity: 0.55, locked: false },
    { id: 'key-light', type: 'directional', color: '#ffffff', intensity: 2.1, position: [6, 10, 7], castShadow: true, locked: false },
    { id: 'rim-light', type: 'point', color: '#38bdf8', intensity: 1.4, position: [-5, 4.5, -5], castShadow: false, locked: false },
  ];
}

export function normalizeSceneWithDiagnostics(raw: unknown, options: NormalizeSceneOptions = {}): NormalizeSceneResult {
  const input = isRecord(raw) ? raw : {};
  const basePath = options.basePath ?? null;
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
  const hdrPath = normalizeHdrPath(envRaw.hdrPath, basePath);
  const render = normalizeRenderSettings(input.render);

  const camera = normalizeCamera(input.camera);
  const cameras: Record<string, Scene3DCamera> = {};
  if (isRecord(input.cameras)) {
    for (const [key, val] of Object.entries(input.cameras)) {
      const k = key.trim().slice(0, 60);
      if (k) cameras[k] = normalizeCamera(val, camera);
    }
  }
  const presets = normalizePresets(input.presets);
  const constraints: Scene3DConstraint[] = [];
  if (Array.isArray(input.constraints)) {
    const seenC = new Set<string>();
    for (let i = 0; i < Math.min(input.constraints.length, 64); i++) {
      const c = normalizeConstraint(input.constraints[i], i);
      if (!c) continue;
      let cid = c.id;
      let sfx = 2;
      while (seenC.has(cid)) cid = `${c.id}-${sfx++}`;
      seenC.add(cid);
      constraints.push({ ...c, id: cid });
    }
  }
  const characters: CharacterProfile[] = [];
  if (Array.isArray(input.characters)) {
    const seenCh = new Set<string>();
    for (let i = 0; i < Math.min(input.characters.length, 32); i++) {
      const ch = normalizeCharacterProfile(input.characters[i], i);
      if (!ch) continue;
      let chId = ch.id;
      let sfx = 2;
      while (seenCh.has(chId)) chId = `${ch.id}-${sfx++}`;
      seenCh.add(chId);
      characters.push({ ...ch, id: chId });
    }
  }
  const acting = normalizeActingConfig(input.acting);
  const animation = normalizeAnimationSpec(input.animation, warnings);
  const cameraRules = normalizeCameraRules(input.cameraRules);
  if ('schema' in input && input.schema !== undefined && input.schema !== SUPPORTED_SCENE_SCHEMA) {
    warnings.push(`Unsupported scene schema "${String(input.schema)}"; expected "${SUPPORTED_SCENE_SCHEMA}".`);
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
      const obj = normalizeObject(input.objects[i], i, warnings, basePath);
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
  const clipTracks: Scene3DClipTrack[] = [];
  if (Array.isArray(tlRaw.clipTracks)) {
    for (let i = 0; i < Math.min(tlRaw.clipTracks.length, 64); i++) {
      const ct = normalizeClipTrack(tlRaw.clipTracks[i], i);
      if (ct) clipTracks.push(ct);
    }
  }
  const events: Scene3DTimelineEvent[] = [];
  if (Array.isArray(tlRaw.events)) {
    for (let i = 0; i < Math.min(tlRaw.events.length, 100); i++) {
      const ev = normalizeTimelineEvent(tlRaw.events[i], i);
      if (ev) events.push(ev);
    }
    events.sort((a, b) => a.time - b.time);
  }
  const beats: Scene3DBeat[] = [];
  if (Array.isArray(tlRaw.beats)) {
    for (let i = 0; i < Math.min(tlRaw.beats.length, 128); i++) {
      const b = normalizeBeat(tlRaw.beats[i], i);
      if (b) beats.push(b);
    }
    beats.sort((a, b) => a.time - b.time);
  }
  const audioRef = normalizeAudioRef(tlRaw.audioRef, basePath);
  const cameraPathMode =
    tlRaw.cameraPathMode === 'catmullRom' || tlRaw.cameraPathMode === 'linear'
      ? tlRaw.cameraPathMode
      : undefined;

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

  const instanceGroups: Scene3DInstanceGroup[] = [];
  const seenInstGroupIds = new Set<string>();
  if (Array.isArray(input.instanceGroups)) {
    for (let i = 0; i < Math.min(input.instanceGroups.length, 64); i++) {
      const grp = normalizeInstanceGroup(input.instanceGroups[i], i);
      if (!grp) continue;
      let uniqueId = grp.id;
      let suffix = 2;
      while (seenInstGroupIds.has(uniqueId)) uniqueId = `${grp.id}-${suffix++}`;
      seenInstGroupIds.add(uniqueId);
      instanceGroups.push({ ...grp, id: uniqueId });
    }
  }

  const partitions: Scene3DPartition[] = [];
  const seenPartitionIds = new Set<string>();
  if (Array.isArray(input.partitions)) {
    for (let i = 0; i < Math.min(input.partitions.length, 64); i++) {
      const part = normalizePartition(input.partitions[i], i);
      if (!part) continue;
      let uniqueId = part.id;
      let suffix = 2;
      while (seenPartitionIds.has(uniqueId)) uniqueId = `${part.id}-${suffix++}`;
      seenPartitionIds.add(uniqueId);
      partitions.push({ ...part, id: uniqueId });
    }
  }

  const assetManifest: Scene3DAssetManifestEntry[] = [];
  const seenAssetPaths = new Set<string>();
  if (Array.isArray(input.assetManifest)) {
    for (let i = 0; i < Math.min(input.assetManifest.length, 256); i++) {
      const entry = normalizeAssetManifestEntry(input.assetManifest[i], basePath);
      if (!entry || seenAssetPaths.has(entry.assetPath)) continue;
      seenAssetPaths.add(entry.assetPath);
      assetManifest.push(entry);
    }
  }

  const simulations: Scene3DSimulationSpec[] = [];
  const seenSimIds = new Set<string>();
  if (Array.isArray(input.simulations)) {
    for (let i = 0; i < Math.min(input.simulations.length, 32); i++) {
      const sim = normalizeSimulation(input.simulations[i], i);
      if (!sim) continue;
      let uniqueId = sim.id;
      let suffix = 2;
      while (seenSimIds.has(uniqueId)) uniqueId = `${sim.id}-${suffix++}`;
      seenSimIds.add(uniqueId);
      simulations.push({ ...sim, id: uniqueId });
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
    ...(presets ? { presets } : {}),
    ...(constraints.length > 0 ? { constraints } : {}),
    ...(characters.length > 0 ? { characters } : {}),
    ...(acting ? { acting } : {}),
    ...(animation ? { animation } : {}),
    ...(cameraRules ? { cameraRules } : {}),
    lights,
    objects,
    ...(instanceGroups.length > 0 ? { instanceGroups } : {}),
    ...(partitions.length > 0 ? { partitions } : {}),
    ...(assetManifest.length > 0 ? { assetManifest } : {}),
    ...(simulations.length > 0 ? { simulations } : {}),
    timeline: {
      duration: finiteNumber(tlRaw.duration, 6, 0.5, 120),
      fps: finiteNumber(tlRaw.fps, 30, 12, 60),
      loop: typeof tlRaw.loop === 'boolean' ? tlRaw.loop : true,
      ...(cameraPathMode ? { cameraPathMode } : {}),
      tracks,
      ambientMotions,
      ...(clipTracks.length > 0 ? { clipTracks } : {}),
      ...(events.length > 0 ? { events } : {}),
      ...(beats.length > 0 ? { beats } : {}),
      ...(audioRef !== undefined ? { audioRef } : {}),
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

export function normalizeScene(raw: unknown, options?: NormalizeSceneOptions): Scene3DDocument {
  return normalizeSceneWithDiagnostics(raw, options).doc;
}

export type StarterPresetId = 'blank' | 'palm-light' | 'ev-showroom' | 'hero-stage' | 'arch-layers' | 'kinetic-showcase';

export function createGlbPreviewScene(assetPath: string, title?: string): Scene3DDocument {
  const stem = (assetPath.split('/').pop() ?? '').replace(/\.glb$/i, '').trim() || '3D Model';
  const displayTitle = (title && title.trim() ? title.trim() : stem).slice(0, 80);
  const base = createStarterScene('blank', displayTitle);
  return normalizeScene({
    ...base,
    title: displayTitle,
    environment: {
      ...base.environment,
      preset: 'studio',
      envIntensity: 1.0,
      grid: true,
    },
    objects: [
      {
        id: 'preview-model',
        name: displayTitle,
        type: 'glb',
        parentId: null,
        geometry: { assetPath },
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        castShadow: true,
        receiveShadow: true,
        visible: true,
        locked: false,
      },
    ],
  });
}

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
