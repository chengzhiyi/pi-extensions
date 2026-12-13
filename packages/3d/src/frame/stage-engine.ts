/**
 * Three.js interactive 3D stage engine for `@chengzhiyi/pi-3d`.
 * - 100% offline (procedural RoomEnvironment PBR reflections + canvas-textured 3D badges + local GLB parsing)
 * - OrbitControls for mouse camera positioning & TransformControls Gizmo for direct object manipulation
 * - Deterministic frame rendering for 2K/4K PNG export & WebCodecs MP4/WebM export for `@chengzhiyi/pi-video`
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { Muxer as Mp4Muxer, ArrayBufferTarget as Mp4ArrayBufferTarget } from 'mp4-muxer';
import { Muxer as WebmMuxer, ArrayBufferTarget as WebmArrayBufferTarget } from 'webm-muxer';
import { evaluateSceneAt } from '../contract/timeline.ts';
import type { Scene3DDocument, Scene3DObject, Vec3 } from '../contract/types.ts';

export type GizmoMode = 'translate' | 'rotate' | 'scale';

export interface StageEngineCallbacks {
  onSelectObject?: (objectId: string | null) => void;
  onCameraCommit?: (position: Vec3, target: Vec3, fov: number) => void;
  onObjectTransformCommit?: (objectId: string, position: Vec3, rotation: Vec3, scale: Vec3) => void;
  onDragStateChange?: (dragging: boolean) => void;
  loadWorkspaceGlb?: (assetPath: string) => Promise<ArrayBuffer>;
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
  night: 0.82,
  minimal: 1.0,
  dawn: 1.12,
};

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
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
    case 'sphere':
      return new THREE.SphereGeometry(g.radius ?? 0.75, g.segments ?? 36, g.segments ?? 24);
    case 'cylinder':
      return new THREE.CylinderGeometry(g.radiusTop ?? g.radius ?? 0.6, g.radiusBottom ?? g.radius ?? 0.6, g.height ?? 1.2, g.segments ?? 32);
    case 'cone':
      return new THREE.ConeGeometry(g.radius ?? 0.7, g.height ?? 1.4, g.segments ?? 32);
    case 'torus':
      return new THREE.TorusGeometry(g.radius ?? 1.0, g.tube ?? 0.22, 24, g.segments ?? 64);
    case 'torusKnot':
      return new THREE.TorusKnotGeometry(g.radius ?? 0.8, g.tube ?? 0.24, 120, 24);
    case 'plane':
      return new THREE.PlaneGeometry(g.width ?? 2.4, g.height ?? 1.6);
    case 'capsule':
      return new THREE.CapsuleGeometry(g.radius ?? 0.45, g.length ?? 0.9, 12, 24);
    case 'ring':
      return new THREE.RingGeometry(g.innerRadius ?? 0.6, g.outerRadius ?? 1.0, g.segments ?? 48);
    case 'icosahedron':
      return new THREE.IcosahedronGeometry(g.radius ?? 0.7, 0);
    case 'badge':
      return new THREE.BoxGeometry(g.width ?? 3.2, g.height ?? 1.6, g.depth ?? 0.08);
    case 'box':
    default:
      return new THREE.BoxGeometry(g.width ?? 1.2, g.height ?? 1.2, g.depth ?? 1.2);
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
  private readonly envRT: THREE.WebGLRenderTarget;
  private readonly contentGroup = new THREE.Group();
  private readonly lightsGroup = new THREE.Group();
  private readonly helpersGroup = new THREE.Group();
  private readonly objectMap = new Map<string, THREE.Object3D>();
  private readonly gltfLoader = new GLTFLoader();
  private readonly glbCache = new Map<string, ArrayBuffer>();
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointerDownPos = new THREE.Vector2();

  private gridHelper: THREE.GridHelper | null = null;
  private floorMesh: THREE.Mesh | null = null;
  private currentDoc: Scene3DDocument | null = null;
  private selectedId: string | null = null;
  private gizmoMode: GizmoMode = 'translate';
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

  constructor(container: HTMLElement, callbacks: StageEngineCallbacks = {}) {
    this.container = container;
    this.callbacks = callbacks;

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

    this.scene = new THREE.Scene();
    this.scene.add(this.helpersGroup);
    this.scene.add(this.lightsGroup);
    this.scene.add(this.contentGroup);

    // Offline studio reflections via Three.js procedural RoomEnvironment (zero CDN requests)
    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envRT = this.pmrem.fromScene(new RoomEnvironment(), 0.04);
    this.scene.environment = this.envRT.texture;

    const width = Math.max(1, container.clientWidth);
    const height = Math.max(1, container.clientHeight);
    this.camera = new THREE.PerspectiveCamera(42, width / height, 0.05, 500);
    this.camera.position.set(5.2, 3.4, 6.4);

    this.orbit = new OrbitControls(this.camera, this.renderer.domElement);
    this.orbit.enableDamping = true;
    this.orbit.dampingFactor = 0.08;
    this.orbit.maxDistance = 120;
    this.orbit.minDistance = 0.4;
    this.orbit.addEventListener('start', () => {
      this.isOrbiting = true;
      this.callbacks.onDragStateChange?.(true);
    });
    this.orbit.addEventListener('end', () => {
      this.isOrbiting = false;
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
      this.callbacks.onDragStateChange?.(dragging || this.isOrbiting);
      if (!dragging && this.selectedId) {
        const obj3d = this.objectMap.get(this.selectedId);
        if (obj3d) {
          this.callbacks.onObjectTransformCommit?.(
            this.selectedId,
            [round3(obj3d.position.x), round3(obj3d.position.y), round3(obj3d.position.z)],
            [round3(obj3d.rotation.x), round3(obj3d.rotation.y), round3(obj3d.rotation.z)],
            [round3(obj3d.scale.x), round3(obj3d.scale.y), round3(obj3d.scale.z)],
          );
        }
      }
    });

    this.renderer.domElement.addEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.addEventListener('pointerup', this.handlePointerUp);

    this.resize();
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);

    this.lastTickMs = performance.now();
    this.loop(this.lastTickMs);
  }

  setOnTimeUpdate(fn: (t: number) => void) {
    this.onTimeUpdate = fn;
  }

  setPlaying(playing: boolean) {
    this.playing = playing;
    this.lastTickMs = performance.now();
  }

  setTime(seconds: number) {
    this.currentTime = Math.max(0, seconds);
    this.applyFrame(this.currentTime, false);
    this.onTimeUpdate?.(this.currentTime);
  }

  setGizmoMode(mode: GizmoMode) {
    this.gizmoMode = mode;
    this.transform.setMode(mode);
  }

  selectObject(objectId: string | null) {
    this.selectedId = objectId;
    if (objectId && this.objectMap.has(objectId)) {
      this.transform.attach(this.objectMap.get(objectId)!);
    } else {
      this.transform.detach();
    }
  }

  getCameraPose(): { position: Vec3; target: Vec3; fov: number } {
    return {
      position: [round3(this.camera.position.x), round3(this.camera.position.y), round3(this.camera.position.z)],
      target: [round3(this.orbit.target.x), round3(this.orbit.target.y), round3(this.orbit.target.z)],
      fov: round3(this.camera.fov),
    };
  }

  applyDocument(doc: Scene3DDocument, preserveCamera = false) {
    this.currentDoc = doc;

    // Background & Fog
    if (doc.background === 'transparent') {
      this.scene.background = null;
      this.renderer.setClearColor(0x000000, 0);
    } else {
      this.scene.background = new THREE.Color(doc.background);
      this.renderer.setClearColor(doc.background, 1);
    }

    this.renderer.toneMappingExposure = (ENV_EXPOSURE[doc.environment.preset] ?? 1.0) * (doc.environment.envIntensity || 0.85);
    if (doc.environment.fog && doc.background !== 'transparent') {
      this.scene.fog = new THREE.Fog(doc.environment.fog.color, doc.environment.fog.near, doc.environment.fog.far);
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
      });
      this.floorMesh = new THREE.Mesh(floorGeo, floorMat);
      this.floorMesh.rotation.x = -Math.PI / 2;
      this.floorMesh.position.y = doc.environment.floor.y;
      this.floorMesh.receiveShadow = true;
      this.helpersGroup.add(this.floorMesh);
    }

    if (doc.environment.grid) {
      this.gridHelper = new THREE.GridHelper(28, 28, 0x38bdf8, 0x1e293b);
      this.gridHelper.position.y = doc.environment.floor.y + 0.002;
      const mats = Array.isArray(this.gridHelper.material) ? this.gridHelper.material : [this.gridHelper.material];
      for (const m of mats) {
        m.transparent = true;
        m.opacity = 0.28;
      }
      this.helpersGroup.add(this.gridHelper);
    }

    // Lights
    this.clearGroup(this.lightsGroup);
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
        light = pl;
      } else if (lightSpec.type === 'spot') {
        const sl = new THREE.SpotLight(lightSpec.color, lightSpec.intensity * 12, 50, Math.PI / 5, 0.35);
        if (lightSpec.position) sl.position.set(...lightSpec.position);
        sl.castShadow = Boolean(lightSpec.castShadow);
        light = sl;
      } else {
        const dl = new THREE.DirectionalLight(lightSpec.color, lightSpec.intensity);
        if (lightSpec.position) dl.position.set(...lightSpec.position);
        dl.castShadow = Boolean(lightSpec.castShadow);
        if (dl.castShadow) {
          dl.shadow.mapSize.set(2048, 2048);
          dl.shadow.camera.near = 0.5;
          dl.shadow.camera.far = 45;
          dl.shadow.camera.left = -10;
          dl.shadow.camera.right = 10;
          dl.shadow.camera.top = 10;
          dl.shadow.camera.bottom = -10;
          dl.shadow.bias = -0.0005;
        }
        light = dl;
      }
      this.lightsGroup.add(light);
    }

    // Objects
    this.transform.detach();
    this.clearGroup(this.contentGroup);
    this.objectMap.clear();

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

    if (!preserveCamera) {
      this.camera.position.set(...doc.camera.position);
      this.orbit.target.set(...doc.camera.target);
      this.camera.fov = doc.camera.fov;
      this.camera.updateProjectionMatrix();
      this.orbit.update();
    }

    if (this.selectedId && this.objectMap.has(this.selectedId)) {
      this.transform.attach(this.objectMap.get(this.selectedId)!);
    } else {
      this.selectedId = null;
    }

    this.applyFrame(this.currentTime, false);
  }

  private createObjectNode(spec: Scene3DObject): THREE.Object3D {
    if (spec.type === 'group') {
      const group = new THREE.Group();
      group.position.set(...spec.position);
      group.rotation.set(...spec.rotation);
      group.scale.set(...spec.scale);
      return group;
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
      if (assetPath && this.callbacks.loadWorkspaceGlb) {
        void this.mountGlbIntoHolder(holder, placeholder, assetPath, spec.id);
      }
      return holder;
    }

    const geometry = buildGeometry(spec);
    let material: THREE.Material | THREE.Material[];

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
        transparent: (spec.material?.opacity ?? 1) < 1,
        opacity: spec.material?.opacity ?? 1,
      });
      material = [sideMat, sideMat, sideMat, sideMat, faceMat, faceMat];
    } else {
      const matSpec = spec.material ?? {};
      const opacity = matSpec.opacity ?? 1;
      material = new THREE.MeshStandardMaterial({
        color: matSpec.color ?? '#6366f1',
        metalness: matSpec.metalness ?? 0.25,
        roughness: matSpec.roughness ?? 0.35,
        emissive: matSpec.emissive ?? '#000000',
        emissiveIntensity: matSpec.emissiveIntensity ?? 0,
        transparent: opacity < 1,
        opacity,
        wireframe: Boolean(matSpec.wireframe),
        side: spec.type === 'plane' || spec.type === 'ring' ? THREE.DoubleSide : THREE.FrontSide,
      });
    }

    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(...spec.position);
    mesh.rotation.set(...spec.rotation);
    mesh.scale.set(...spec.scale);
    mesh.castShadow = spec.castShadow !== false;
    mesh.receiveShadow = spec.receiveShadow !== false;
    return mesh;
  }

  private async mountGlbIntoHolder(holder: THREE.Group, placeholder: THREE.Mesh, assetPath: string, objectId: string) {
    try {
      let buffer = this.glbCache.get(assetPath);
      if (!buffer && this.callbacks.loadWorkspaceGlb) {
        buffer = await this.callbacks.loadWorkspaceGlb(assetPath);
        this.glbCache.set(assetPath, buffer);
      }
      if (!buffer || this.disposed) return;
      this.gltfLoader.parse(
        buffer.slice(0),
        '',
        (gltf) => {
          if (this.disposed) return;
          holder.remove(placeholder);
          gltf.scene.traverse((child) => {
            child.userData.sceneObjectId = objectId;
            if ((child as THREE.Mesh).isMesh) {
              child.castShadow = true;
              child.receiveShadow = true;
            }
          });
          holder.add(gltf.scene);
        },
        () => {
          // Keep wireframe placeholder if GLB fails to parse
        },
      );
    } catch {
      // Keep placeholder
    }
  }

  private applyFrame(timeSeconds: number, allowCameraTrack: boolean) {
    if (!this.currentDoc) return;
    const frame = evaluateSceneAt(this.currentDoc, timeSeconds);

    for (const [id, tr] of Object.entries(frame.objects)) {
      if (this.isDraggingGizmo && id === this.selectedId) continue;
      const obj3d = this.objectMap.get(id);
      if (!obj3d) continue;
      obj3d.position.set(...tr.position);
      obj3d.rotation.set(...tr.rotation);
      obj3d.scale.set(...tr.scale);
      if ((obj3d as THREE.Mesh).isMesh) {
        const mats = Array.isArray((obj3d as THREE.Mesh).material)
          ? ((obj3d as THREE.Mesh).material as THREE.Material[])
          : [(obj3d as THREE.Mesh).material as THREE.Material];
        for (const mat of mats) {
          if ('opacity' in mat) {
            (mat as THREE.MeshStandardMaterial).opacity = tr.opacity;
            (mat as THREE.MeshStandardMaterial).transparent = tr.opacity < 1;
          }
        }
      }
    }

    const hasCameraTrack = this.currentDoc.timeline.tracks.some((t) => t.targetId === '__camera__');
    if (allowCameraTrack && hasCameraTrack && !this.isOrbiting && !this.currentDoc.camera.locked && !this.currentDoc.humanEdits.cameraLocked) {
      this.camera.position.set(...frame.camera.position);
      this.orbit.target.set(...frame.camera.target);
      if (Math.abs(this.camera.fov - frame.camera.fov) > 0.01) {
        this.camera.fov = frame.camera.fov;
        this.camera.updateProjectionMatrix();
      }
      this.orbit.update();
    }
  }

  async exportPng(width = 1920, height = 1080, transparent = false, hideGrid = true): Promise<Blob> {
    if (!this.currentDoc) throw new Error('No active scene');
    this.exporting = true;
    const prevW = this.container.clientWidth || 1280;
    const prevH = this.container.clientHeight || 720;
    const prevPixelRatio = this.renderer.getPixelRatio();
    const prevBg = this.scene.background;
    const prevFog = this.scene.fog;
    const prevGizmoVis = this.transformHelper.visible;
    const prevGridVis = this.gridHelper?.visible ?? false;
    const prevFloorVis = this.floorMesh?.visible ?? false;

    try {
      this.transformHelper.visible = false;
      if (hideGrid && this.gridHelper) this.gridHelper.visible = false;
      if (transparent) {
        this.scene.background = null;
        this.scene.fog = null;
        if (this.floorMesh) this.floorMesh.visible = false;
        this.renderer.setClearColor(0x000000, 0);
      }

      this.renderer.setPixelRatio(1);
      this.renderer.setSize(width, height, false);
      this.camera.aspect = width / height;
      this.camera.updateProjectionMatrix();
      this.applyFrame(this.currentTime, true);
      this.renderer.render(this.scene, this.camera);

      return await new Promise<Blob>((resolve, reject) => {
        this.renderer.domElement.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Canvas PNG export failed'));
        }, 'image/png');
      });
    } finally {
      this.scene.background = prevBg;
      this.scene.fog = prevFog;
      if (prevBg instanceof THREE.Color) this.renderer.setClearColor(prevBg, 1);
      this.transformHelper.visible = prevGizmoVis;
      if (this.gridHelper) this.gridHelper.visible = prevGridVis;
      if (this.floorMesh) this.floorMesh.visible = prevFloorVis;
      this.renderer.setPixelRatio(prevPixelRatio);
      this.renderer.setSize(prevW, prevH, false);
      this.camera.aspect = Math.max(1, prevW) / Math.max(1, prevH);
      this.camera.updateProjectionMatrix();
      this.exporting = false;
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
        this.renderer.render(this.scene, this.camera);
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
      this.renderer.render(this.scene, this.camera);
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
      this.renderer.render(this.scene, this.camera);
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

  private handlePointerDown = (event: PointerEvent) => {
    this.pointerDownPos.set(event.clientX, event.clientY);
  };

  private handlePointerUp = (event: PointerEvent) => {
    if (this.isDraggingGizmo || this.exporting) return;
    if (Math.hypot(event.clientX - this.pointerDownPos.x, event.clientY - this.pointerDownPos.y) > 5) return;
    const rect = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObjects(this.contentGroup.children, true);
    let foundId: string | null = null;
    for (const hit of hits) {
      let cur: THREE.Object3D | null = hit.object;
      while (cur && cur !== this.contentGroup) {
        if (typeof cur.userData.sceneObjectId === 'string') {
          foundId = cur.userData.sceneObjectId;
          break;
        }
        cur = cur.parent;
      }
      if (foundId) break;
    }
    this.selectObject(foundId);
    this.callbacks.onSelectObject?.(foundId);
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
    }

    this.orbit.update();
    this.renderer.render(this.scene, this.camera);
  };

  private clearGroup(group: THREE.Group) {
    while (group.children.length > 0) {
      const child = group.children[0]!;
      group.remove(child);
      child.traverse((node) => {
        if ((node as THREE.Mesh).isMesh) {
          const mesh = node as THREE.Mesh;
          mesh.geometry?.dispose();
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const mat of mats) {
            if (mat && 'map' in mat && (mat as THREE.MeshStandardMaterial).map) {
              (mat as THREE.MeshStandardMaterial).map?.dispose();
            }
            mat?.dispose();
          }
        }
      });
    }
  }

  dispose() {
    this.disposed = true;
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.renderer.domElement.removeEventListener('pointerdown', this.handlePointerDown);
    this.renderer.domElement.removeEventListener('pointerup', this.handlePointerUp);
    this.transform.detach();
    this.transform.dispose();
    this.orbit.dispose();
    this.clearGroup(this.contentGroup);
    this.clearGroup(this.lightsGroup);
    this.clearGroup(this.helpersGroup);
    this.envRT.dispose();
    this.pmrem.dispose();
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
