import * as THREE from "three";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import type { AvatarPackManifest, CompanionEmotion } from "../contract/types.ts";

const EMOTION_ACCENT: Record<CompanionEmotion, number> = {
  idle: 0x38bdf8,
  wake: 0xfacc15,
  listening: 0x22c55e,
  thinking: 0x818cf8,
  working: 0xf59e0b,
  speaking: 0x0ea5e9,
  happy: 0x34d399,
  confused: 0xfb923c,
  error: 0xef4444,
  sleep: 0x64748b,
};

interface BoundAvatar {
  root: THREE.Object3D;
  mixer: THREE.AnimationMixer | null;
  clips: Map<string, THREE.AnimationAction>;
  baseY: number;
  head?: THREE.Object3D;
  baseHeadRot?: THREE.Euler;
  mouth?: THREE.Object3D;
  baseMouthScale?: THREE.Vector3;
  leftArm?: THREE.Object3D;
  rightArm?: THREE.Object3D;
  baseArmLZ: number;
  baseArmRZ: number;
  accentLightMesh?: THREE.Mesh;
  morphMeshes: Array<{ mesh: THREE.Mesh; dict: Record<string, number> }>;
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

/** Lightweight neutral procedural default orb (< 2,500 tris, zero IP/mascot coupling). */
function buildDefaultOrbAvatar(): BoundAvatar {
  const root = new THREE.Group();
  root.name = "DefaultOrbRoot";

  const head = new THREE.Group();
  head.name = "Head";
  head.position.y = 1.02;

  const coreMat = new THREE.MeshStandardMaterial({
    color: 0xe0f2fe,
    emissive: 0x38bdf8,
    emissiveIntensity: 0.25,
    roughness: 0.28,
    metalness: 0.12,
  });
  const core = new THREE.Mesh(new THREE.SphereGeometry(0.42, 28, 24), coreMat);
  core.name = "AccentLight";
  head.add(core);

  const ringMat = new THREE.MeshStandardMaterial({
    color: 0x0284c7,
    emissive: 0x38bdf8,
    emissiveIntensity: 0.35,
    roughness: 0.35,
    metalness: 0.35,
  });
  const halo = new THREE.Mesh(new THREE.TorusGeometry(0.56, 0.035, 12, 36), ringMat);
  halo.rotation.x = Math.PI * 0.42;
  halo.name = "Halo";
  head.add(halo);

  const eyeMat = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.2 });
  const eyeGeo = new THREE.SphereGeometry(0.052, 14, 14);
  const eyeL = new THREE.Mesh(eyeGeo, eyeMat);
  eyeL.position.set(-0.14, 0.05, 0.37);
  const eyeR = new THREE.Mesh(eyeGeo, eyeMat);
  eyeR.position.set(0.14, 0.05, 0.37);
  head.add(eyeL, eyeR);

  const mouthMat = new THREE.MeshStandardMaterial({ color: 0x0369a1, roughness: 0.35 });
  const mouth = new THREE.Mesh(new THREE.CapsuleGeometry(0.028, 0.08, 8, 12), mouthMat);
  mouth.rotation.z = Math.PI / 2;
  mouth.position.set(0, -0.1, 0.38);
  mouth.name = "Mouth";
  head.add(mouth);

  root.add(head);

  return {
    root,
    mixer: null,
    clips: new Map(),
    baseY: 0,
    head,
    baseHeadRot: head.rotation.clone(),
    mouth,
    baseMouthScale: mouth.scale.clone(),
    baseArmLZ: 0.35,
    baseArmRZ: -0.35,
    accentLightMesh: core,
    morphMeshes: [],
    triangles: countTriangles(root),
  };
}

export class CompanionAvatarEngine {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly loader = new GLTFLoader();
  private avatar: BoundAvatar;
  private emotion: CompanionEmotion = "idle";
  private lipRms = 0;
  private smoothedLip = 0;
  private targetFps: 0 | 15 | 30 | 60 = 15;
  private rafId: number | null = null;
  private lastDrawMs = 0;
  private lastRenderMs = 0;
  private actualFps = 0;
  private pointerNorm = { x: 0, y: 0 };
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, width: number, height: number) {
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
      powerPreference: "low-power",
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setSize(width, height, false);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(34, width / Math.max(1, height), 0.1, 50);
    this.camera.position.set(0, 0.92, 3.05);
    this.camera.lookAt(0, 0.80, 0);

    this.scene.add(new THREE.HemisphereLight(0xfff5e4, 0x3b6e8c, 1.35));
    const key = new THREE.DirectionalLight(0xfff8ee, 1.35);
    key.position.set(-1.8, 3.6, 3.2);
    this.scene.add(key);
    const rim = new THREE.DirectionalLight(0xffcf88, 0.65);
    rim.position.set(2.5, 2.0, -2.0);
    this.scene.add(rim);

    this.avatar = buildDefaultOrbAvatar();
    this.scene.add(this.avatar.root);
    this.startLoop();
  }

  resize(width: number, height: number): void {
    if (this.disposed) return;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / Math.max(1, height);
    this.camera.updateProjectionMatrix();
    this.renderOnce(performance.now());
  }

  setEmotion(emotion: CompanionEmotion): void {
    this.emotion = emotion;
    const clipName = this.avatar.manifest?.clips?.[emotion] ?? emotion;
    const action = this.avatar.clips.get(clipName.toLowerCase());
    if (action) {
      for (const other of this.avatar.clips.values()) {
        if (other !== action) other.fadeOut(0.2);
      }
      action.reset().fadeIn(0.2).play();
    }
  }

  setLipRms(rms: number): void {
    this.lipRms = Math.max(0, Math.min(1, rms));
  }

  setPointerLookAt(normX: number, normY: number): void {
    this.pointerNorm.x = Math.max(-1, Math.min(1, normX));
    this.pointerNorm.y = Math.max(-1, Math.min(1, normY));
  }

  setTargetFps(fps: 0 | 15 | 30 | 60): void {
    this.targetFps = fps;
    if (fps === 0) {
      if (this.rafId !== null) { cancelAnimationFrame(this.rafId); this.rafId = null; }
      this.actualFps = 0;
    } else if (this.rafId === null && !this.disposed) {
      this.lastDrawMs = 0;
      this.startLoop();
    }
  }

  /** Reset back to the built-in neutral orb, disposing previous GPU allocations cleanly. */
  loadBuiltinOrb(): void {
    this.swapAvatar(buildDefaultOrbAvatar());
  }

  /** Hot-swap any `.glb` or `.vrm` binary ArrayBuffer with optional `avatar.json` manifest. */
  async loadModelBuffer(buffer: ArrayBuffer, manifest?: AvatarPackManifest): Promise<{ triangles: number }> {
    const gltf = await new Promise<Awaited<ReturnType<GLTFLoader["parseAsync"]>>>((resolve, reject) => {
      this.loader.parse(buffer, "", resolve, reject);
    });
    const root = gltf.scene;

    // Auto-normalize bounding box to ~1.55m height centered above ground so any user .vrm/.glb frames cleanly
    const box = new THREE.Box3().setFromObject(root);
    const size = new THREE.Vector3();
    const center = new THREE.Vector3();
    box.getSize(size);
    box.getCenter(center);
    const maxDim = Math.max(size.x, size.y, size.z, 0.01);
    const normScale = (1.55 / maxDim) * (manifest?.scale ?? 1.0);
    root.scale.setScalar(normScale);
    const baseY = -box.min.y * normScale + (manifest?.yOffset ?? 0.04);
    root.position.set(-center.x * normScale, baseY, -center.z * normScale);

    if (manifest?.cameraDistance) {
      this.camera.position.set(0, 0.92, manifest.cameraDistance);
      this.camera.lookAt(0, 0.80, 0);
    }

    const findObj = (names: readonly (string | undefined)[]): THREE.Object3D | undefined => {
      for (const n of names) {
        if (!n) continue;
        const exact = root.getObjectByName(n);
        if (exact) return exact;
      }
      const lower = names.filter((n): n is string => Boolean(n)).map((n) => n.toLowerCase());
      let found: THREE.Object3D | undefined;
      root.traverse((obj) => {
        if (found) return;
        const on = obj.name.toLowerCase();
        if (lower.some((token) => on === token || on.includes(token))) found = obj;
      });
      return found;
    };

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

    const accentObj = findObj([manifest?.bones?.accentLight, "LampBulb", "AccentLight", "Bulb"]);
    const head = findObj([manifest?.bones?.head, "Head", "J_Bip_C_Head", "head"]);
    const mouth = findObj([manifest?.bones?.mouth, "Mouth", "Jaw", "mouth"]);
    const leftArm = findObj([manifest?.bones?.leftArm, "ArmL", "LeftUpperArm", "J_Bip_L_UpperArm"]);
    const rightArm = findObj([manifest?.bones?.rightArm, "ArmR", "RightUpperArm", "J_Bip_R_UpperArm"]);
    const bound: BoundAvatar = {
      root,
      mixer,
      clips,
      baseY,
      head,
      baseHeadRot: head ? head.rotation.clone() : undefined,
      mouth,
      baseMouthScale: mouth ? mouth.scale.clone() : undefined,
      leftArm,
      rightArm,
      baseArmLZ: leftArm ? leftArm.rotation.z : 0,
      baseArmRZ: rightArm ? rightArm.rotation.z : 0,
      accentLightMesh: accentObj && (accentObj as THREE.Mesh).isMesh ? (accentObj as THREE.Mesh) : undefined,
      morphMeshes,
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
    this.scene.add(next.root);
    this.renderOnce(performance.now());
  }

  /** Fast 2D projected bounding box in CSS pixels for Electron transparent click-through (zero readPixels). */
  projectedHitBox(cssWidth: number, cssHeight: number): { x1: number; y1: number; x2: number; y2: number } {
    const box = new THREE.Box3().setFromObject(this.avatar.root);
    if (box.isEmpty()) return { x1: cssWidth * 0.2, y1: cssHeight * 0.12, x2: cssWidth * 0.8, y2: cssHeight * 0.88 };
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
    const pad = 16;
    return {
      x1: Math.max(0, minX - pad),
      y1: Math.max(0, minY - pad),
      x2: Math.min(cssWidth, maxX + pad),
      y2: Math.min(cssHeight, maxY + pad),
    };
  }

  metrics(): AvatarRenderMetrics {
    return {
      triangles: this.avatar.triangles,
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
      const dt = this.lastDrawMs ? (now - this.lastDrawMs) / 1000 : 1 / this.targetFps;
      this.actualFps = dt > 0 ? 1 / dt : this.targetFps;
      this.lastDrawMs = now;
      this.renderOnce(now, dt);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private renderOnce(nowMs: number, dtSec = 0.016): void {
    const t = nowMs * 0.001;
    const t0 = performance.now();
    this.smoothedLip += (this.lipRms - this.smoothedLip) * 0.45;
    this.avatar.mixer?.update(dtSec);

    // Subtle idle breathing + emotion posture
    const bobAmp = this.emotion === "happy" || this.emotion === "wake" ? 0.045 : this.emotion === "sleep" ? 0.008 : 0.022;
    const bobFreq = this.emotion === "working" ? 5.2 : this.emotion === "happy" ? 4.4 : 2.1;
    this.avatar.root.position.y = this.avatar.baseY + Math.sin(t * bobFreq) * bobAmp;

    if (this.avatar.head) {
      const base = this.avatar.baseHeadRot;
      const baseX = base?.x ?? 0;
      const baseY = base?.y ?? 0;
      const baseZ = base?.z ?? 0;
      const lookY = this.pointerNorm.x * 0.22;
      const lookX = this.pointerNorm.y * 0.12;
      const tiltZ = this.emotion === "thinking" || this.emotion === "confused" ? 0.14 : this.emotion === "listening" ? -0.08 : Math.cos(t * 1.1) * 0.035;
      const nodX = this.emotion === "listening" ? -0.07 : this.emotion === "sleep" ? 0.22 : 0;
      this.avatar.head.rotation.y += (baseY + lookY + Math.sin(t * 1.2) * 0.05 - this.avatar.head.rotation.y) * 0.15;
      this.avatar.head.rotation.x += (baseX + lookX + nodX - this.avatar.head.rotation.x) * 0.15;
      this.avatar.head.rotation.z += (baseZ + tiltZ - this.avatar.head.rotation.z) * 0.15;
    }

    // Real-time audio RMS mouth lip-sync (both mesh scale & VRM/glTF morph targets!)
    const mouthOpen = this.emotion === "speaking" ? Math.min(1, this.smoothedLip * 4.2 + 0.12) : 0;
    if (this.avatar.mouth) {
      const bs = this.avatar.baseMouthScale;
      const sx = bs?.x ?? 1;
      const sy = bs?.y ?? 1;
      const sz = bs?.z ?? 1;
      this.avatar.mouth.scale.set(sx, sy * (1 + mouthOpen * 2.2), sz);
    }
    for (const { mesh, dict } of this.avatar.morphMeshes) {
      const infl = mesh.morphTargetInfluences;
      if (!infl) continue;
      for (const k of [this.avatar.manifest?.morphs?.mouthOpen, "aa", "Fcl_MTH_A", "mouthOpen", "viseme_aa"]) {
        if (k && dict[k] !== undefined) infl[dict[k]!] = mouthOpen;
      }
      const emoKey = this.avatar.manifest?.morphs?.[this.emotion] ?? this.emotion;
      for (const [name, idx] of Object.entries(dict)) {
        if (name.toLowerCase() === emoKey.toLowerCase()) infl[idx] = 0.85;
      }
    }

    if (this.avatar.leftArm && this.avatar.rightArm) {
      const wave = this.emotion === "working" ? Math.sin(t * 9) * 0.18 : this.emotion === "happy" ? Math.sin(t * 6) * 0.26 : Math.sin(t * 1.8) * 0.025;
      this.avatar.leftArm.rotation.z = this.avatar.baseArmLZ + wave;
      this.avatar.rightArm.rotation.z = this.avatar.baseArmRZ - wave;
    }

    // Accent emissive glow color tracks emotion state
    if (this.avatar.accentLightMesh) {
      const mat = this.avatar.accentLightMesh.material as THREE.MeshStandardMaterial;
      if (mat && "emissive" in mat) {
        const customHex = this.avatar.manifest?.accentColors?.[this.emotion];
        mat.emissive.set(customHex ?? EMOTION_ACCENT[this.emotion]);
        mat.emissiveIntensity = this.emotion === "speaking" ? 0.55 + mouthOpen * 0.85
          : this.emotion === "wake" || this.emotion === "happy" ? 0.95
            : this.emotion === "sleep" ? 0.08 : 0.38;
      }
    }

    this.renderer.render(this.scene, this.camera);
    this.lastRenderMs = performance.now() - t0;
  }

  dispose(): void {
    this.disposed = true;
    if (this.rafId !== null) { cancelAnimationFrame(this.rafId); this.rafId = null; }
    this.avatar.mixer?.stopAllAction();
    disposeObjectTree(this.avatar.root);
    this.renderer.dispose();
  }
}
