import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import {
  emotionFallbackKey,
  type AvatarPackManifest,
  type CompanionEmotion,
} from "../contract/types.ts";
import {
  detectArmRestPose,
  resolveAvatarBones,
  type AvatarBoneSlot,
} from "./bone-resolver.ts";
import { evaluateProceduralPose, type EulerDelta } from "./pose-library.ts";

const EMOTION_ACCENT: Record<CompanionEmotion, number> = {
  idle: 0x38bdf8,
  wake: 0xfacc15,
  listening: 0x22c55e,
  thinking: 0x818cf8,
  working: 0xf59e0b,
  working_typing: 0xf59e0b,
  working_crafting: 0xa855f7,
  working_reading: 0x06b6d4,
  speaking: 0x0ea5e9,
  happy: 0x34d399,
  confused: 0xfb923c,
  dragged: 0xfacc15,
  error: 0xef4444,
  sleep: 0x64748b,
};

const DEFAULT_CAMERA_POS = new THREE.Vector3(0, 0.90, 3.80);
const DEFAULT_CAMERA_LOOK = new THREE.Vector3(0, 0.82, 0);
const CLIP_CROSSFADE_SEC = 0.25;

interface BoundBone {
  node: THREE.Object3D;
  baseQuat: THREE.Quaternion;
  currentDelta: THREE.Quaternion;
  /** Optional T-pose -> relaxed A-pose neutralizer applied before procedural pose deltas. */
  restOffset?: THREE.Quaternion;
  /** Axis remapping for horizontal T-pose forearms so elbow flex bends forward (+Z) rather than twisting. */
  forearmAxisMode?: "t-pose-left" | "t-pose-right";
}

interface BoundAvatar {
  root: THREE.Object3D;
  mixer: THREE.AnimationMixer | null;
  clips: Map<string, THREE.AnimationAction>;
  baseX: number;
  baseY: number;
  baseZ: number;
  baseScale: number;
  spine?: BoundBone;
  head?: BoundBone;
  leftArm?: BoundBone;
  rightArm?: BoundBone;
  leftForearm?: BoundBone;
  rightForearm?: BoundBone;
  leftLeg?: BoundBone;
  rightLeg?: BoundBone;
  mouth?: THREE.Object3D;
  baseMouthScale?: THREE.Vector3;
  leftEye?: THREE.Object3D;
  baseLeftEyeScale?: THREE.Vector3;
  rightEye?: THREE.Object3D;
  baseRightEyeScale?: THREE.Vector3;
  accentLightMesh?: THREE.Mesh;
  morphMeshes: Array<{ mesh: THREE.Mesh; dict: Record<string, number> }>;
  boundNames: Partial<Record<AvatarBoneSlot, string>>;
  manifest?: AvatarPackManifest;
  triangles: number;
}

export interface AvatarRenderMetrics {
  triangles: number;
  fps: number;
  renderMs: number;
  gpuGeometries: number;
  gpuTextures: number;
}

export type AvatarImpulseKind = "tap" | "wake" | "land" | "happy";

const _tmpEuler = new THREE.Euler(0, 0, 0, "XYZ");
const _tmpTargetDelta = new THREE.Quaternion();
const _tmpGazeQuat = new THREE.Quaternion();

function makeBoundBone(
  node?: THREE.Object3D,
  opts?: { restOffset?: THREE.Quaternion; forearmAxisMode?: "t-pose-left" | "t-pose-right" },
): BoundBone | undefined {
  if (!node) return undefined;
  return {
    node,
    baseQuat: node.quaternion.clone(),
    currentDelta: new THREE.Quaternion(),
    ...(opts?.restOffset ? { restOffset: opts.restOffset } : {}),
    ...(opts?.forearmAxisMode ? { forearmAxisMode: opts.forearmAxisMode } : {}),
  };
}

function disposeObjectTree(obj: THREE.Object3D): void {
  obj.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.geometry?.dispose();
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      if (!mat) continue;
      for (const value of Object.values(mat)) {
        if (value && typeof value === "object" && "isTexture" in value && (value as THREE.Texture).isTexture) {
          (value as THREE.Texture).dispose();
        }
      }
      mat.dispose();
    }
  });
}

function countTriangles(obj: THREE.Object3D): number {
  let tris = 0;
  obj.traverse((child) => {
    const mesh = child as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const idx = mesh.geometry.index;
    const pos = mesh.geometry.attributes.position;
    if (idx) tris += idx.count / 3;
    else if (pos) tris += pos.count / 3;
  });
  return Math.round(tris);
}

/** Soft radial ground shadow texture so the companion feels physically anchored over any desktop surface. */
function createContactShadowMesh(): THREE.Mesh {
  const size = 64;
  const c = document.createElement("canvas");
  c.width = size;
  c.height = size;
  const ctx = c.getContext("2d");
  if (ctx) {
    const g = ctx.createRadialGradient(size / 2, size / 2, 2, size / 2, size / 2, size / 2);
    g.addColorStop(0, "rgba(15, 23, 42, 0.30)");
    g.addColorStop(0.55, "rgba(15, 23, 42, 0.12)");
    g.addColorStop(1, "rgba(15, 23, 42, 0)");
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(c);
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    opacity: 0.72,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1.15, 1.15), mat);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.008;
  mesh.renderOrder = -2;
  return mesh;
}

/** Subtle diegetic floor halo ring that communicates active state (listening/speaking/thinking/attention) with zero chrome. */
function createStateHaloMesh(): THREE.Mesh {
  const mat = new THREE.MeshBasicMaterial({
    color: EMOTION_ACCENT.idle,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const mesh = new THREE.Mesh(new THREE.RingGeometry(0.45, 0.52, 48), mat);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.014;
  mesh.renderOrder = -1;
  return mesh;
}

/** Lightweight neutral procedural default orb (< 2,500 tris, zero IP/mascot coupling). */
function buildDefaultOrbAvatar(): BoundAvatar {
  const root = new THREE.Group();
  root.name = "DefaultOrbRoot";

  const head = new THREE.Group();
  head.name = "Head";
  head.position.y = 0.94;

  const coreMat = new THREE.MeshStandardMaterial({
    color: 0xe0f2fe,
    emissive: 0x38bdf8,
    emissiveIntensity: 0.25,
    roughness: 0.28,
    metalness: 0.12,
  });
  const core = new THREE.Mesh(new THREE.SphereGeometry(0.39, 28, 24), coreMat);
  core.name = "AccentLight";
  head.add(core);

  const ringMat = new THREE.MeshStandardMaterial({
    color: 0x0284c7,
    emissive: 0x38bdf8,
    emissiveIntensity: 0.35,
    roughness: 0.35,
    metalness: 0.35,
  });
  const halo = new THREE.Mesh(new THREE.TorusGeometry(0.52, 0.032, 12, 36), ringMat);
  halo.rotation.x = Math.PI * 0.42;
  halo.name = "Halo";
  head.add(halo);

  const eyeMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.2 });
  const eyeGeo = new THREE.SphereGeometry(0.048, 14, 14);
  const eyeL = new THREE.Mesh(eyeGeo, eyeMat);
  eyeL.name = "EyeL";
  eyeL.position.set(-0.13, 0.05, 0.34);
  const eyeR = new THREE.Mesh(eyeGeo, eyeMat);
  eyeR.name = "EyeR";
  eyeR.position.set(0.13, 0.05, 0.34);
  head.add(eyeL, eyeR);

  const mouthMat = new THREE.MeshStandardMaterial({ color: 0x0369a1, roughness: 0.35 });
  const mouth = new THREE.Mesh(new THREE.CapsuleGeometry(0.025, 0.075, 8, 12), mouthMat);
  mouth.rotation.z = Math.PI / 2;
  mouth.position.set(0, -0.095, 0.35);
  mouth.name = "Mouth";
  head.add(mouth);

  root.add(head);

  return {
    root,
    mixer: null,
    clips: new Map(),
    baseX: 0,
    baseY: 0,
    baseZ: 0,
    baseScale: 1,
    head: makeBoundBone(head),
    mouth,
    baseMouthScale: mouth.scale.clone(),
    leftEye: eyeL,
    baseLeftEyeScale: eyeL.scale.clone(),
    rightEye: eyeR,
    baseRightEyeScale: eyeR.scale.clone(),
    accentLightMesh: core,
    morphMeshes: [],
    boundNames: { head: "Head", mouth: "Mouth", leftEye: "EyeL", rightEye: "EyeR", accentLight: "AccentLight" },
    triangles: countTriangles(root),
  };
}

function resolveAccentColor(manifest: AvatarPackManifest | undefined, emotion: CompanionEmotion): string | number {
  const custom = manifest?.accentColors?.[emotion];
  if (custom) return custom;
  const fallback = emotionFallbackKey(emotion);
  if (fallback && manifest?.accentColors?.[fallback]) return manifest.accentColors[fallback]!;
  return EMOTION_ACCENT[emotion];
}

function resolveMorphKey(manifest: AvatarPackManifest | undefined, emotion: CompanionEmotion): string {
  const custom = manifest?.morphs?.[emotion];
  if (custom) return custom;
  const fallback = emotionFallbackKey(emotion);
  if (fallback && manifest?.morphs?.[fallback]) return manifest.morphs[fallback]!;
  return emotion;
}

function resolveClipAction(avatar: BoundAvatar, emotion: CompanionEmotion): THREE.AnimationAction | null {
  if (!avatar.clips.size) return null;
  const fallback = emotionFallbackKey(emotion);
  const candidates = [
    avatar.manifest?.clips?.[emotion],
    fallback ? avatar.manifest?.clips?.[fallback] : undefined,
    emotion,
    fallback ?? undefined,
  ];
  for (const name of candidates) {
    if (!name) continue;
    const hit = avatar.clips.get(name.toLowerCase());
    if (hit) return hit;
  }
  return null;
}

function applyProceduralBone(bone: BoundBone | undefined, delta: EulerDelta, alpha: number): void {
  if (!bone) return;
  if (bone.forearmAxisMode === "t-pose-left") {
    _tmpEuler.set(delta.y, delta.x, delta.z, "XYZ");
  } else if (bone.forearmAxisMode === "t-pose-right") {
    _tmpEuler.set(-delta.y, -delta.x, delta.z, "XYZ");
  } else {
    _tmpEuler.set(delta.x, delta.y, delta.z, "XYZ");
  }
  _tmpTargetDelta.setFromEuler(_tmpEuler);
  if (bone.restOffset) {
    _tmpTargetDelta.multiply(bone.restOffset);
  }
  bone.currentDelta.slerp(_tmpTargetDelta, alpha);
  bone.node.quaternion.copy(bone.currentDelta).multiply(bone.baseQuat);
}

export interface AvatarEngineOptions {
  /** Skip mounting the built-in orb on construction so hosted mode can load the user's configured avatar first with zero flash. */
  deferDefaultAvatar?: boolean;
}

export class CompanionAvatarEngine {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly loader = new GLTFLoader();
  private readonly contactShadow: THREE.Mesh;
  private readonly stateHalo: THREE.Mesh;
  private avatar: BoundAvatar | null = null;
  private activeAction: THREE.AnimationAction | null = null;
  private emotion: CompanionEmotion = "idle";
  private emotionEnteredMs = performance.now();
  private lipRms = 0;
  private smoothedLip = 0;
  private targetFps: 0 | 15 | 30 | 60 = 15;
  private rafId: number | null = null;
  private lastDrawMs = 0;
  private lastRenderMs = 0;
  private actualFps = 0;
  private pointerNorm = { x: 0, y: 0 };
  private lastPointerActivityMs = 0;
  private smoothedGazeX = 0;
  private smoothedGazeY = 0;
  private smoothedEyeClose = 0;
  private hopPos = 0;
  private hopVel = 0;
  private squash = 0;
  private squashVel = 0;
  private dragTilt = 0;
  private dragTiltTarget = 0;
  private haloOpacity = 0;
  private haloColor = new THREE.Color(EMOTION_ACCENT.idle);
  private nextBlinkMs = performance.now() + 2600;
  private blinkPhase = 0;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, width: number, height: number, options?: AvatarEngineOptions) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: "low-power",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(34, width / Math.max(1, height), 0.1, 50);
    this.camera.position.copy(DEFAULT_CAMERA_POS);
    this.camera.lookAt(DEFAULT_CAMERA_LOOK);

    this.scene.add(new THREE.HemisphereLight(0xfff7ea, 0x3b6e8c, 1.38));
    const key = new THREE.DirectionalLight(0xfff8ee, 1.32);
    key.position.set(-1.8, 3.6, 3.2);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xffcf88, 0.72);
    rim.position.set(2.4, 2.2, -2.0);
    this.scene.add(rim);

    this.contactShadow = createContactShadowMesh();
    this.stateHalo = createStateHaloMesh();
    this.scene.add(this.contactShadow, this.stateHalo);

    if (options?.deferDefaultAvatar) {
      this.contactShadow.visible = false;
      this.stateHalo.visible = false;
      this.renderer.render(this.scene, this.camera);
    } else {
      this.avatar = buildDefaultOrbAvatar();
      this.scene.add(this.avatar.root);
      this.startLoop();
    }
  }

  hasAvatar(): boolean {
    return this.avatar !== null;
  }

  boundBoneNames(): Partial<Record<AvatarBoneSlot, string>> {
    return this.avatar ? { ...this.avatar.boundNames } : {};
  }

  resize(width: number, height: number): void {
    if (this.disposed) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
    this.renderOnce(performance.now());
  }

  setEmotion(emotion: CompanionEmotion): void {
    const changed = emotion !== this.emotion;
    this.emotion = emotion;
    if (changed) {
      this.emotionEnteredMs = performance.now();
      if (emotion === "wake" || emotion === "happy") {
        this.triggerImpulse(emotion);
      }
    }
    if (!this.avatar) return;
    const nextAction = resolveClipAction(this.avatar, emotion);
    if (nextAction) {
      if (nextAction !== this.activeAction) {
        nextAction.enabled = true;
        nextAction.reset().setEffectiveTimeScale(1).setEffectiveWeight(1).play();
        if (this.activeAction) {
          this.activeAction.crossFadeTo(nextAction, CLIP_CROSSFADE_SEC, false);
        } else {
          nextAction.fadeIn(CLIP_CROSSFADE_SEC);
        }
        this.activeAction = nextAction;
      }
    } else if (this.activeAction) {
      this.activeAction.fadeOut(CLIP_CROSSFADE_SEC);
      this.activeAction = null;
    }
  }

  setLipRms(rms: number): void {
    this.lipRms = Math.max(0, Math.min(1, rms));
  }

  setPointerLookAt(normX: number, normY: number): void {
    this.pointerNorm.x = Math.max(-1, Math.min(1, normX));
    this.pointerNorm.y = Math.max(-1, Math.min(1, normY));
    this.lastPointerActivityMs = performance.now();
  }

  /** Accepts desktop-wide cursor offset in screen pixels relative to the overlay window center. */
  setGlobalCursorOffset(dx: number, dy: number): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    this.pointerNorm.x = Math.tanh(dx / 380);
    this.pointerNorm.y = Math.tanh(dy / 320);
    this.lastPointerActivityMs = performance.now();
  }

  /** Adds organic tactile squash-and-stretch + hop physics on tap, wake, drag landing, or celebration. */
  triggerImpulse(kind: AvatarImpulseKind): void {
    switch (kind) {
      case "tap":
        this.squashVel -= 1.65;
        this.hopVel = Math.max(this.hopVel, 0.82);
        break;
      case "wake":
        this.squashVel += 1.4;
        this.hopVel = Math.max(this.hopVel, 1.15);
        break;
      case "land":
        this.squashVel -= 2.1;
        this.hopVel = 0;
        break;
      case "happy":
        this.squashVel += 1.25;
        this.hopVel = Math.max(this.hopVel, 1.28);
        break;
    }
  }

  /** Feeds horizontal drag delta so the companion leans gently with inertia while carried across screen. */
  setDragVelocity(dx: number, _dy: number): void {
    if (!Number.isFinite(dx)) return;
    this.dragTiltTarget = Math.max(-0.28, Math.min(0.28, -dx * 0.022));
  }

  /** Deterministic single-frame advance useful for pause-mode rendering and visual QA harnesses. */
  stepFrame(nowMs: number, dtSec = 1 / 30): void {
    if (this.disposed) return;
    this.renderOnce(nowMs, dtSec);
  }

  setTargetFps(fps: 0 | 15 | 30 | 60): void {
    this.targetFps = fps;
    if (fps === 0) {
      if (this.rafId !== null) { cancelAnimationFrame(this.rafId); this.rafId = null; }
      this.actualFps = 0;
    } else if (this.rafId === null && !this.disposed && this.avatar !== null) {
      this.lastDrawMs = 0;
      this.startLoop();
    }
  }

  /** Reset back to the built-in neutral orb, disposing previous GPU allocations cleanly. */
  loadBuiltinOrb(): void {
    this.camera.position.copy(DEFAULT_CAMERA_POS);
    this.camera.lookAt(DEFAULT_CAMERA_LOOK);
    this.swapAvatar(buildDefaultOrbAvatar());
  }

  /** Hot-swap any `.glb` or `.vrm` binary ArrayBuffer with optional `avatar.json` manifest. */
  async loadModelBuffer(buffer: ArrayBuffer, manifest?: AvatarPackManifest): Promise<{ triangles: number }> {
    const gltf = await new Promise<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>((resolve, reject) => {
      this.loader.parse(buffer, "", resolve, reject);
    });
    const root = gltf.scene;

    // Auto-normalize bounding box to ~1.34m height with clear top (caption) and bottom (dock) safe zones
    const box = new THREE.Box3().setFromObject(root);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);
    const maxDim = Math.max(size.x, size.y, size.z, 0.01);
    const normScale = (1.34 / maxDim) * (manifest?.scale ?? 1.0);
    root.scale.setScalar(normScale);
    const baseX = -center.x * normScale;
    const baseY = -box.min.y * normScale + (manifest?.yOffset ?? 0.08);
    const baseZ = -center.z * normScale;
    root.position.set(baseX, baseY, baseZ);

    const camDist = manifest?.cameraDistance
      ? Math.max(3.55, manifest.cameraDistance * 1.12)
      : DEFAULT_CAMERA_POS.z;
    this.camera.position.set(0, DEFAULT_CAMERA_POS.y, camDist);
    this.camera.lookAt(DEFAULT_CAMERA_LOOK);

    const morphMeshes: Array<{ mesh: THREE.Mesh; dict: Record<string, number> }> = [];
    root.traverse((obj) => {
      const m = obj as THREE.Mesh;
      if (m.isMesh && m.morphTargetDictionary && m.morphTargetInfluences) {
        morphMeshes.push({ mesh: m, dict: m.morphTargetDictionary });
      }
    });

    let mixer: THREE.AnimationMixer | null = null;
    const clips = new Map<string, THREE.AnimationAction>();
    if (gltf.animations?.length) {
      mixer = new THREE.AnimationMixer(root);
      for (const clip of gltf.animations) {
        clips.set(clip.name.toLowerCase(), mixer.clipAction(clip));
      }
    }

    const resolved = resolveAvatarBones<THREE.Object3D>(root, manifest?.bones);
    const armRestPose = detectArmRestPose(
      resolved.leftArm,
      resolved.leftForearm,
      resolved.rightArm,
      resolved.rightForearm,
    );
    const leftArmNeutral = armRestPose === "t-pose"
      ? new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, -1.12, "XYZ"))
      : undefined;
    const rightArmNeutral = armRestPose === "t-pose"
      ? new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 1.12, "XYZ"))
      : undefined;

    const boundNames: Partial<Record<AvatarBoneSlot, string>> = {};
    for (const [slot, node] of Object.entries(resolved) as Array<[AvatarBoneSlot, THREE.Object3D]>) {
      if (node) boundNames[slot] = node.name;
    }

    const bound: BoundAvatar = {
      root,
      mixer,
      clips,
      baseX,
      baseY,
      baseZ,
      baseScale: normScale,
      spine: makeBoundBone(resolved.spine),
      head: makeBoundBone(resolved.head),
      leftArm: makeBoundBone(resolved.leftArm, { restOffset: leftArmNeutral }),
      rightArm: makeBoundBone(resolved.rightArm, { restOffset: rightArmNeutral }),
      leftForearm: makeBoundBone(resolved.leftForearm, armRestPose === "t-pose" ? { forearmAxisMode: "t-pose-left" } : undefined),
      rightForearm: makeBoundBone(resolved.rightForearm, armRestPose === "t-pose" ? { forearmAxisMode: "t-pose-right" } : undefined),
      leftLeg: makeBoundBone(resolved.leftLeg),
      rightLeg: makeBoundBone(resolved.rightLeg),
      mouth: resolved.mouth,
      baseMouthScale: resolved.mouth ? resolved.mouth.scale.clone() : undefined,
      leftEye: resolved.leftEye,
      baseLeftEyeScale: resolved.leftEye ? resolved.leftEye.scale.clone() : undefined,
      rightEye: resolved.rightEye,
      baseRightEyeScale: resolved.rightEye ? resolved.rightEye.scale.clone() : undefined,
      accentLightMesh: resolved.accentLight && (resolved.accentLight as THREE.Mesh).isMesh
        ? (resolved.accentLight as THREE.Mesh)
        : undefined,
      morphMeshes,
      boundNames,
      manifest,
      triangles: countTriangles(root),
    };

    this.swapAvatar(bound);
    return { triangles: bound.triangles };
  }

  private swapAvatar(next: BoundAvatar): void {
    if (this.avatar) {
      this.scene.remove(this.avatar.root);
      this.avatar.mixer?.stopAllAction();
      disposeObjectTree(this.avatar.root);
    }
    this.avatar = next;
    this.activeAction = null;
    this.contactShadow.visible = true;
    this.stateHalo.visible = true;
    this.hopPos = 0;
    this.hopVel = 0;
    this.squash = 0;
    this.squashVel = 0;
    this.scene.add(next.root);
    const initialAction = resolveClipAction(next, this.emotion);
    if (initialAction) {
      initialAction.enabled = true;
      initialAction.reset().setEffectiveWeight(1).play();
      this.activeAction = initialAction;
    }
    this.renderOnce(performance.now());
    if (this.rafId === null && this.targetFps > 0 && !this.disposed) {
      this.lastDrawMs = 0;
      this.startLoop();
    }
  }

  /** Tight 2D projected bounding box in CSS pixels for transparent click-through (zero readPixels). */
  projectedHitBox(cssWidth: number, cssHeight: number): { x1: number; y1: number; x2: number; y2: number } {
    if (!this.avatar) return { x1: 0, y1: 0, x2: 0, y2: 0 };
    const box = new THREE.Box3().setFromObject(this.avatar.root);
    if (box.isEmpty()) return { x1: cssWidth * 0.22, y1: cssHeight * 0.16, x2: cssWidth * 0.78, y2: cssHeight * 0.88 };
    const corners = [
      new THREE.Vector3(box.min.x, box.min.y, box.min.z),
      new THREE.Vector3(box.min.x, box.min.y, box.max.z),
      new THREE.Vector3(box.min.x, box.max.y, box.min.z),
      new THREE.Vector3(box.min.x, box.max.y, box.max.z),
      new THREE.Vector3(box.max.x, box.min.y, box.min.z),
      new THREE.Vector3(box.max.x, box.min.y, box.max.z),
      new THREE.Vector3(box.max.x, box.max.y, box.min.z),
      new THREE.Vector3(box.max.x, box.max.y, box.max.z),
    ];
    let minX = cssWidth, minY = cssHeight, maxX = 0, maxY = 0;
    for (const c of corners) {
      c.project(this.camera);
      const sx = (c.x * 0.5 + 0.5) * cssWidth;
      const sy = (-c.y * 0.5 + 0.5) * cssHeight;
      if (sx < minX) minX = sx;
      if (sx > maxX) maxX = sx;
      if (sy < minY) minY = sy;
      if (sy > maxY) maxY = sy;
    }
    const pad = 8;
    return {
      x1: Math.max(0, minX - pad),
      y1: Math.max(0, minY - pad),
      x2: Math.min(cssWidth, maxX + pad),
      y2: Math.min(cssHeight, maxY + pad),
    };
  }

  metrics(): AvatarRenderMetrics {
    return {
      triangles: this.avatar?.triangles ?? 0,
      fps: Number(this.actualFps.toFixed(1)),
      renderMs: Number(this.lastRenderMs.toFixed(2)),
      gpuGeometries: this.renderer.info.memory.geometries,
      gpuTextures: this.renderer.info.memory.textures,
    };
  }

  private startLoop(): void {
    const tick = (now: number) => {
      if (this.disposed || this.targetFps === 0) { this.rafId = null; return; }
      this.rafId = requestAnimationFrame(tick);
      const minInterval = 1000 / this.targetFps;
      if (this.lastDrawMs && now - this.lastDrawMs < minInterval * 0.92) return;
      const dt = this.lastDrawMs ? Math.min(0.08, (now - this.lastDrawMs) / 1000) : 1 / this.targetFps;
      this.actualFps = dt > 0 ? 1 / dt : this.targetFps;
      this.lastDrawMs = now;
      this.renderOnce(now, dt);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private renderOnce(nowMs: number, dtSec = 0.016): void {
    if (!this.avatar) {
      this.renderer.render(this.scene, this.camera);
      return;
    }
    const t = nowMs * 0.001;
    const stateElapsed = Math.max(0, (nowMs - this.emotionEnteredMs) * 0.001);
    const t0 = performance.now();
    this.smoothedLip += (this.lipRms - this.smoothedLip) * 0.42;
    this.avatar.mixer?.update(dtSec);

    // Damped spring hop & squash-and-stretch physics
    if (this.hopPos > 0 || this.hopVel !== 0) {
      this.hopVel -= 9.5 * dtSec;
      this.hopPos += this.hopVel * dtSec;
      if (this.hopPos <= 0) {
        if (this.hopVel < -0.35) this.squashVel -= Math.min(1.6, Math.abs(this.hopVel) * 0.9);
        this.hopPos = 0;
        this.hopVel = 0;
      }
    }
    const squashAcc = -110 * this.squash - 14 * this.squashVel;
    this.squashVel += squashAcc * dtSec;
    this.squash = Math.max(-0.14, Math.min(0.14, this.squash + this.squashVel * dtSec));

    // Drag-inertia lean smooth spring return
    this.dragTilt += (this.dragTiltTarget - this.dragTilt) * Math.min(1, dtSec * 14);
    this.dragTiltTarget *= Math.exp(-dtSec * 10);

    const pose = evaluateProceduralPose({
      emotion: this.emotion,
      t,
      stateElapsed,
      lipRms: this.smoothedLip,
      dragTilt: this.dragTilt,
    });
    const poseAlpha = 1 - Math.exp(-pose.blendSpeed * dtSec);
    const hasActiveClip = Boolean(this.activeAction && this.activeAction.getEffectiveWeight() > 0.01);

    // Root body position, breathing scale & drag physics (always active, even layered with clips)
    const rootBobY = hasActiveClip ? 0 : pose.rootYOffset;
    const rootSwayX = hasActiveClip ? 0 : pose.rootXOffset;
    this.avatar.root.position.set(
      this.avatar.baseX + rootSwayX,
      this.avatar.baseY + rootBobY + this.hopPos * 0.24,
      this.avatar.baseZ,
    );

    const breathScale = 1 + Math.sin(t * 2.1) * 0.009;
    const scaleY = this.avatar.baseScale * breathScale * (1 + this.squash);
    const scaleXZ = this.avatar.baseScale * (1 / Math.sqrt(Math.max(0.75, 1 + this.squash)));
    this.avatar.root.scale.set(scaleXZ, scaleY, scaleXZ);
    this.avatar.root.rotation.z = this.dragTilt;

    // Ground shadow responds to hop height and airborne dragged state
    const airborneLift = (this.emotion === "dragged" ? 0.18 : 0) + this.hopPos * 0.45 + rootBobY * 1.4;
    const shadowScale = Math.max(0.55, 1 - airborneLift);
    this.contactShadow.scale.setScalar(shadowScale);
    (this.contactShadow.material as THREE.MeshBasicMaterial).opacity = this.emotion === "sleep"
      ? 0.45
      : this.emotion === "dragged"
        ? 0.34
        : 0.72 * shadowScale;

    // Diegetic floor halo ring (invisible in calm idle/sleep, softly pulsing when active)
    const targetColorHex = resolveAccentColor(this.avatar.manifest, this.emotion);
    this.haloColor.lerp(new THREE.Color(targetColorHex), Math.min(1, dtSec * 8));
    const haloActive = this.emotion !== "idle" && this.emotion !== "sleep";
    const pulse = 0.5 + 0.5 * Math.sin(t * (this.emotion === "listening" ? 3.8 : this.emotion === "confused" || this.emotion === "error" ? 5.2 : 2.8));
    const targetHaloOpacity = !haloActive ? 0
      : this.emotion === "speaking" ? 0.22 + this.smoothedLip * 0.45 + pulse * 0.1
        : this.emotion === "listening" ? 0.24 + pulse * 0.22
          : this.emotion === "confused" || this.emotion === "error" ? 0.28 + pulse * 0.28
            : 0.16 + pulse * 0.14;
    this.haloOpacity += (targetHaloOpacity - this.haloOpacity) * Math.min(1, dtSec * 8);
    const haloMat = this.stateHalo.material as THREE.MeshBasicMaterial;
    haloMat.color.copy(this.haloColor);
    haloMat.opacity = this.haloOpacity;
    const haloScale = 1 + (this.emotion === "speaking" ? this.smoothedLip * 0.22 : pulse * 0.08);
    this.stateHalo.scale.setScalar(haloScale);

    // Gaze tracking: follows global/local pointer when active, gently returns to natural idle glances after 4.5s stillness
    const pointerFresh = nowMs - this.lastPointerActivityMs < 4500;
    const gazeWeight = pointerFresh ? 1 : Math.max(0, 1 - (nowMs - this.lastPointerActivityMs - 4500) / 1800);
    const ambientGlanceY = Math.sin(t * 0.55) * 0.065 + Math.sin(t * 1.35) * 0.025;
    const ambientGlanceX = Math.cos(t * 0.42) * 0.025;
    const targetGazeY = (this.pointerNorm.x * 0.26 * gazeWeight + ambientGlanceY * (1 - gazeWeight * 0.65)) * pose.gazeScale;
    const targetGazeX = (this.pointerNorm.y * 0.14 * gazeWeight + ambientGlanceX * (1 - gazeWeight * 0.65)) * pose.gazeScale;
    const gazeLerp = 1 - Math.exp(-10 * dtSec);
    this.smoothedGazeX += (targetGazeX - this.smoothedGazeX) * gazeLerp;
    this.smoothedGazeY += (targetGazeY - this.smoothedGazeY) * gazeLerp;

    if (!hasActiveClip) {
      // Full layered procedural body & limb poses
      applyProceduralBone(this.avatar.spine, pose.spine, poseAlpha);
      applyProceduralBone(this.avatar.leftArm, pose.leftArm, poseAlpha);
      applyProceduralBone(this.avatar.rightArm, pose.rightArm, poseAlpha);
      applyProceduralBone(this.avatar.leftForearm, pose.leftForearm, poseAlpha);
      applyProceduralBone(this.avatar.rightForearm, pose.rightForearm, poseAlpha);
      applyProceduralBone(this.avatar.leftLeg, pose.leftLeg, poseAlpha);
      applyProceduralBone(this.avatar.rightLeg, pose.rightLeg, poseAlpha);

      if (this.avatar.head) {
        applyProceduralBone(
          this.avatar.head,
          {
            x: pose.head.x + this.smoothedGazeX,
            y: pose.head.y + this.smoothedGazeY,
            z: pose.head.z,
          },
          poseAlpha,
        );
      }
    } else if (this.avatar.head) {
      // Additive live gaze + speech nod layered cleanly on top of AnimationClip head pose
      const speakNod = this.emotion === "speaking" ? Math.sin(t * 6.4) * (0.025 + this.smoothedLip * 0.08) : 0;
      _tmpEuler.set(this.smoothedGazeX + speakNod, this.smoothedGazeY, 0, "XYZ");
      _tmpGazeQuat.setFromEuler(_tmpEuler);
      this.avatar.head.node.quaternion.premultiply(_tmpGazeQuat);
    }

    // Procedural natural eye blink + sleep eye closure (morphs + stylized EyeL/EyeR scale fallback)
    if (nowMs >= this.nextBlinkMs && this.emotion !== "sleep") {
      this.blinkPhase = 1;
      this.nextBlinkMs = nowMs + 2800 + Math.random() * 3400;
    }
    const blinkValue = this.blinkPhase > 0 ? Math.sin(this.blinkPhase * Math.PI) : 0;
    if (this.blinkPhase > 0) this.blinkPhase = Math.max(0, this.blinkPhase - dtSec * 6.5);
    const targetEyeClose = Math.max(pose.eyeClose, blinkValue);
    this.smoothedEyeClose += (targetEyeClose - this.smoothedEyeClose) * Math.min(1, dtSec * 18);

    // Real-time audio RMS mouth lip-sync (both mesh scale & VRM/glTF morph targets)
    const mouthOpen = this.emotion === "speaking" ? Math.min(1, this.smoothedLip * 4.2 + 0.12) : 0;
    if (this.avatar.mouth) {
      const bs = this.avatar.baseMouthScale;
      const sx = bs?.x ?? 1;
      const sy = bs?.y ?? 1;
      const sz = bs?.z ?? 1;
      this.avatar.mouth.scale.set(sx, sy * (1 + mouthOpen * 2.2), sz);
    }

    let droveBlinkMorph = false;
    for (const { mesh, dict } of this.avatar.morphMeshes) {
      const infl = mesh.morphTargetInfluences;
      if (!infl) continue;
      for (const k of [this.avatar.manifest?.morphs?.mouthOpen, "aa", "Fcl_MTH_A", "mouthOpen", "viseme_aa"]) {
        if (k && dict[k] !== undefined) infl[dict[k]!] = mouthOpen;
      }
      for (const bk of ["blink", "Fcl_EYE_Close", "eyeBlinkLeft", "eyeBlinkRight"]) {
        if (dict[bk] !== undefined) {
          infl[dict[bk]!] = this.smoothedEyeClose;
          droveBlinkMorph = true;
        }
      }
      const emoKey = resolveMorphKey(this.avatar.manifest, this.emotion);
      for (const [name, idx] of Object.entries(dict)) {
        if (name.toLowerCase() === emoKey.toLowerCase()) infl[idx] = 0.85;
      }
    }

    if (!droveBlinkMorph) {
      const eyeScaleY = Math.max(0.08, 1 - this.smoothedEyeClose * 0.92);
      if (this.avatar.leftEye && this.avatar.baseLeftEyeScale) {
        const s = this.avatar.baseLeftEyeScale;
        this.avatar.leftEye.scale.set(s.x, s.y * eyeScaleY, s.z);
      }
      if (this.avatar.rightEye && this.avatar.baseRightEyeScale) {
        const s = this.avatar.baseRightEyeScale;
        this.avatar.rightEye.scale.set(s.x, s.y * eyeScaleY, s.z);
      }
    }

    // Accent emissive glow tracks emotion state & voice energy
    if (this.avatar.accentLightMesh) {
      const mat = this.avatar.accentLightMesh.material as THREE.MeshStandardMaterial;
      if (mat && "emissive" in mat) {
        mat.emissive.copy(this.haloColor);
        mat.emissiveIntensity = this.emotion === "speaking" ? 0.55 + mouthOpen * 0.9
          : this.emotion === "listening" ? 0.6 + pulse * 0.35
            : this.emotion === "wake" || this.emotion === "happy" ? 0.95
              : this.emotion === "sleep" ? 0.08 : 0.36;
      }
    }

    this.renderer.render(this.scene, this.camera);
    this.lastRenderMs = performance.now() - t0;
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafId !== null) { cancelAnimationFrame(this.rafId); this.rafId = null; }
    if (this.avatar) {
      this.avatar.mixer?.stopAllAction();
      disposeObjectTree(this.avatar.root);
      this.avatar = null;
    }
    disposeObjectTree(this.contactShadow);
    disposeObjectTree(this.stateHalo);
    this.renderer.dispose();
  }
}
