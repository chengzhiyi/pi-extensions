/**
 * Spline-inspired floating 3D Stage UI for `@chengzhiyi/pi-3d`.
 * - Opens as a clean blank 3D canvas so creators & the Agent drive the scene freely
 * - Drag-and-drop or click to import local `.glb / .gltf / .obj / .stl` 3D models into workspace `scenes/`
 * - Direct Orbit + Gizmo (W/E/R) manipulation with human lock-against-overwrite & Agent conflict review
 * - Interactive 3D Axis Gizmo, collapsible Outliner/Inspector/Timeline, HD PNG & deterministic `pi-video` export
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { setCameraLock, setObjectLock } from '../contract/merge.ts';
import {
  createStarterScene,
  type EnvironmentPreset,
  type RenderQualityPreset,
  type Scene3DDocument,
  type Scene3DGlbMeta,
  type Scene3DObject,
  type Scene3DObjectType,
  type Scene3DRecord,
  type Scene3DSubNodeOverride,
  type Scene3DSummary,
  type StarterPresetId,
  type ToneMappingMode,
  type Vec3,
} from '../contract/types.ts';
import {
  downloadBlob,
  hostState,
  invokeAction,
  isHosted,
  lifecycle,
  notifyHost,
  notifyHostPointerActivity,
  notifyHostToggleComposer,
  setHostFlags,
  subscribeHost,
  type ExtendedHostedViewMount,
} from './host.ts';
import {
  Stage3DEngine,
  type AssetLoadStatus,
  type CameraAxesProjection,
  type CameraViewPreset,
  type GizmoMode,
} from './stage-engine.ts';
import './frame.css';

type SafeZonePreset = 'off' | '16:9' | '9:16' | '3:4';
const SAFE_ZONE_CYCLE: SafeZonePreset[] = ['off', '16:9', '9:16', '3:4'];
const SAFE_ZONE_RATIO: Record<Exclude<SafeZonePreset, 'off'>, number> = {
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '3:4': 3 / 4,
};

const COPY = {
  zh: {
    brand: '3D Stage',
    untitled: '未命名 3D 舞台',
    outliner: '场景树',
    inspector: '属性',
    newBlank: '新建空白舞台',
    openPi3d: '打开 .pi3d...',
    savePi3d: '保存 .pi3d',
    examples: '从示例开始',
    presetHero: '产品发布展台',
    presetArch: '3D 立体架构层',
    presetKinetic: '动态悬浮展卡',
    stages: '当前舞台',
    move: '移动 (W)',
    rotate: '旋转 (E)',
    scale: '缩放 (R)',
    interactMode: '交互 (I)',
    interactModeTip: '交互体验模式：直接点击 3D 部件触发开关门等动画',
    interactClickHint: '点击切换：',
    interactOn: '已开启',
    interactOff: '已关闭',
    glbAnimTitle: '模型内置动画',
    glbAnimNone: '停止 / 无动画',
    glbAnimSpeed: '播放倍速',
    glbAnimLoop: '循环播放',
    glbSubNodesTitle: '模型子部件',
    glbSubNodeHint: '点击子部件或在画布双击网格，可直接旋转/开关部件',
    subNodeSettings: '子部件属性',
    backToModel: '返回整个模型',
    subNodePosOffset: '位置偏移 Offset',
    subNodeRotOffset: '旋转偏移 Rotation',
    subNodeScaleMult: '缩放倍率 Scale',
    subNodeVisible: '显示此部件',
    subNodeReset: '重置部件姿态',
    interactionsSection: '部件交互触发',
    add: '添加',
    importModel: '导入模型',
    importingModel: '正在解析并导入 3D 模型...',
    lockCam: '锁定机位',
    unlockCam: '机位已锁',
    exportMenu: '导出',
    exportPng: '导出高清 PNG',
    exportVideo: '导出视频 (pi-video)',
    exportGlb: '导出场景 .glb',
    transparentPng: '透明背景',
    uhd4k: '4K 超清',
    videoRes1080: '1080p',
    videoRes720: '720p 快速',
    exportingVideo: '正在逐帧渲染 3D 视频（零掉帧）...',
    exportingPng: '正在渲染高清 PNG...',
    exportsTitle: '工作区导出记录',
    noExports: '尚未导出图片或视频',
    copyPath: '复制路径',
    copied: '已复制',
    savedToWorkspace: '已保存到工作区：',
    importedToWorkspace: '已导入模型到舞台：',
    videoReadyHint: '已导出视频到工作区，可让 Agent 接入 pi-video：',
    emptyTitle: '空白 3D 舞台',
    emptySub: '在对话中用自然语言让 Agent 自由搭建场景，或直接拖入 .glb / .obj / .stl 模型开始创作',
    emptyOutliner: '舞台为空。在对话中让 Agent 创作，或点击上方添加物体 / 导入 3D 模型。',
    dropTitle: '松开鼠标导入 3D 模型',
    dropSub: '支持 .glb · .gltf · .obj · .stl，将自动归一化居中并存入工作区 scenes/',
    candidateTitle: 'Agent 提出了修改建议，已保护你的手调/锁定项',
    keepHuman: '保留手调',
    applyProposal: '应用建议',
    stageSettings: '舞台与光影',
    objectSettings: '物体属性',
    nameLabel: '名称',
    position: '位置 Position',
    rotation: '旋转 Rotation',
    scaleLabel: '缩放 Scale',
    material: '材质 Material',
    color: '颜色',
    metalness: '金属度',
    roughness: '粗糙度',
    opacity: '不透明度',
    clearcoat: '清漆层',
    transmission: '透光折射',
    depthWrite: '写入深度',
    badgeText: '卡片标题',
    badgeSubtext: '卡片副标题',
    modelAsset: '工作区模型路径',
    lockObject: '锁定摆位（防 Agent 覆盖）',
    unlockObject: '已锁定摆位',
    deleteObject: '删除物体',
    focusObject: '聚焦 (F)',
    envPreset: '光影风格',
    toneMapping: '色调映射',
    renderQuality: '渲染画质',
    contactAo: '接触遮蔽 AO',
    bloom: '辉光 Bloom',
    dof: '景深 DoF',
    vignette: '暗角 Vignette',
    safeZone: '安全框',
    safeZoneOff: '关闭',
    warningTitle: '场景规范化提示',
    assetLoading: '正在加载 3D 资产...',
    assetErrorTitle: '3D 资产加载失败',
    background: '画布背景',
    followTheme: '跟随主题',
    showGrid: '参考网格',
    showFloor: '舞台地面',
    cameraPose: '主相机机位',
    resetView: '重置视角',
    lockedBadge: '锁',
    humanBadge: '调',
    play: '播放',
    pause: '暂停',
    resetTime: '归零',
    timeline: '时间轴',
    openPathPrompt: '输入工作区 .pi3d 路径（例如 scenes/stage.pi3d）',
    cancel: '取消',
    confirm: '打开',
    addPrimitives: '基础图元',
    addSculpted: '造型图元',
    primBox: '立方体',
    primSphere: '球体',
    primCylinder: '圆柱体',
    primCone: '圆锥体',
    primTorus: '圆环',
    primCapsule: '胶囊体',
    primPlane: '平面',
    primIco: '多面体',
    primBadge: '3D 信息卡',
    primPhotoPlate: '图片板',
    plateImageSrc: '图片路径 / Data URI',
    plateUnlit: '无光照原色 (Unlit)',
    primRoundedBox: '圆角方体',
    primExtrude: '挤出造型',
    primLathe: '旋转体',
    primTube: '管道样条',
    iso: '透视',
    fit: '聚焦',
  },
  en: {
    brand: '3D Stage',
    untitled: 'Untitled 3D Stage',
    outliner: 'Scene',
    inspector: 'Inspector',
    newBlank: 'New Blank Stage',
    openPi3d: 'Open .pi3d...',
    savePi3d: 'Save .pi3d',
    examples: 'Start from Example',
    presetHero: 'Product Hero Stage',
    presetArch: '3D Architecture Layers',
    presetKinetic: 'Kinetic Showcase',
    stages: 'Stages',
    move: 'Move (W)',
    rotate: 'Rotate (E)',
    scale: 'Scale (R)',
    interactMode: 'Interact (I)',
    interactModeTip: 'Interact mode: click 3D parts directly to trigger doors/switches',
    interactClickHint: 'Click to toggle: ',
    interactOn: 'On',
    interactOff: 'Off',
    glbAnimTitle: 'Embedded Animations',
    glbAnimNone: 'None / Stopped',
    glbAnimSpeed: 'Speed',
    glbAnimLoop: 'Loop',
    glbSubNodesTitle: 'Model Sub-parts',
    glbSubNodeHint: 'Click a sub-part or double-click a mesh on canvas to pose it',
    subNodeSettings: 'Sub-part',
    backToModel: 'Back to Model',
    subNodePosOffset: 'Position Offset',
    subNodeRotOffset: 'Rotation Offset',
    subNodeScaleMult: 'Scale Multiplier',
    subNodeVisible: 'Visible',
    subNodeReset: 'Reset Part Pose',
    interactionsSection: 'Interactive Triggers',
    add: 'Add',
    importModel: 'Import 3D',
    importingModel: 'Parsing & importing 3D model...',
    lockCam: 'Lock Cam',
    unlockCam: 'Cam Locked',
    exportMenu: 'Export',
    exportPng: 'Export HD PNG',
    exportVideo: 'Export Video (pi-video)',
    exportGlb: 'Export Scene .glb',
    transparentPng: 'Transparent',
    uhd4k: '4K UHD',
    videoRes1080: '1080p',
    videoRes720: '720p Fast',
    exportingVideo: 'Rendering deterministic 3D video frames...',
    exportingPng: 'Rendering HD PNG...',
    exportsTitle: 'Workspace Exports',
    noExports: 'No images or clips exported yet',
    copyPath: 'Copy Path',
    copied: 'Copied',
    savedToWorkspace: 'Saved to workspace: ',
    importedToWorkspace: 'Imported 3D model: ',
    videoReadyHint: 'Video clip saved to workspace for pi-video: ',
    emptyTitle: 'Blank 3D Stage',
    emptySub: 'Ask the Agent in chat to build any 3D scene freely, or drop a .glb / .obj / .stl model here',
    emptyOutliner: 'Stage is empty. Ask the Agent to create, or add primitives / import a 3D model.',
    dropTitle: 'Drop 3D Model to Import',
    dropSub: 'Supports .glb · .gltf · .obj · .stl — auto-centered and saved to workspace scenes/',
    candidateTitle: 'Agent proposed changes — your locked/manual edits were protected',
    keepHuman: 'Keep Mine',
    applyProposal: 'Apply Proposal',
    stageSettings: 'Stage & Lighting',
    objectSettings: 'Object',
    nameLabel: 'Name',
    position: 'Position',
    rotation: 'Rotation',
    scaleLabel: 'Scale',
    material: 'Material',
    color: 'Color',
    metalness: 'Metalness',
    roughness: 'Roughness',
    opacity: 'Opacity',
    clearcoat: 'Clearcoat',
    transmission: 'Transmission',
    depthWrite: 'Depth Write',
    badgeText: 'Card Title',
    badgeSubtext: 'Card Subtitle',
    modelAsset: 'Workspace Asset',
    lockObject: 'Lock Transform (Protect from Agent)',
    unlockObject: 'Transform Locked',
    deleteObject: 'Delete Object',
    focusObject: 'Focus (F)',
    envPreset: 'Lighting',
    toneMapping: 'Tone Mapping',
    renderQuality: 'Render Quality',
    contactAo: 'Contact AO',
    bloom: 'Bloom',
    dof: 'Depth of Field',
    vignette: 'Vignette',
    safeZone: 'Safe Zone',
    safeZoneOff: 'Off',
    warningTitle: 'Scene Diagnostics',
    assetLoading: 'Loading 3D assets...',
    assetErrorTitle: 'Failed to load 3D asset(s)',
    background: 'Background',
    followTheme: 'Auto Theme',
    showGrid: 'Grid',
    showFloor: 'Floor',
    cameraPose: 'Camera',
    resetView: 'Reset View',
    lockedBadge: 'L',
    humanBadge: 'M',
    play: 'Play',
    pause: 'Pause',
    resetTime: 'Reset',
    timeline: 'Timeline',
    openPathPrompt: 'Workspace .pi3d path (e.g. scenes/stage.pi3d)',
    cancel: 'Cancel',
    confirm: 'Open',
    addPrimitives: 'Basic Primitives',
    addSculpted: 'Sculpted Shapes',
    primBox: 'Box',
    primSphere: 'Sphere',
    primCylinder: 'Cylinder',
    primCone: 'Cone',
    primTorus: 'Torus',
    primCapsule: 'Capsule',
    primPlane: 'Plane',
    primIco: 'Polyhedron',
    primBadge: '3D Card',
    primPhotoPlate: 'Image Plate',
    plateImageSrc: 'Image Path / Data URI',
    plateUnlit: 'Unlit (True Color)',
    primRoundedBox: 'Rounded Box',
    primExtrude: 'Extrude',
    primLathe: 'Lathe',
    primTube: 'Tube',
    iso: 'Iso',
    fit: 'Fit',
  },
} as const;

const COLOR_SWATCHES = ['#e2e8f0', '#6366f1', '#38bdf8', '#10b981', '#f59e0b', '#f43f5e', '#1e293b'];
const BG_SWATCHES = ['#f9fafb', '#ffffff', '#e9ecf2', '#151517', '#232324'];

const PRIMITIVE_DEFAULTS: Record<
  Exclude<Scene3DObjectType, 'glb' | 'group' | 'ring' | 'torusKnot'>,
  { y: number; color: string; geometry?: Scene3DObject['geometry'] }
> = {
  box: { y: 0.6, color: '#6366f1', geometry: { width: 1.2, height: 1.2, depth: 1.2 } },
  roundedBox: { y: 0.6, color: '#6366f1', geometry: { width: 1.2, height: 1.2, depth: 1.2, radius: 0.14, segments: 4 } },
  sphere: { y: 0.75, color: '#38bdf8', geometry: { radius: 0.75 } },
  cylinder: { y: 0.6, color: '#10b981', geometry: { radiusTop: 0.6, radiusBottom: 0.6, height: 1.2 } },
  cone: { y: 0.7, color: '#f59e0b', geometry: { radius: 0.7, height: 1.4 } },
  torus: { y: 1.1, color: '#ec4899', geometry: { radius: 0.9, tube: 0.24 } },
  capsule: { y: 0.9, color: '#8b5cf6', geometry: { radius: 0.45, length: 0.9 } },
  plane: { y: 0.8, color: '#94a3b8', geometry: { width: 2.4, height: 1.6 } },
  icosahedron: { y: 0.8, color: '#22d3ee', geometry: { radius: 0.75 } },
  extrude: {
    y: 0.6,
    color: '#3b82f6',
    geometry: {
      points: [
        [-0.7, -0.4],
        [0.7, -0.4],
        [0.45, 0.45],
        [-0.45, 0.45],
      ],
      depth: 0.5,
      bevelSize: 0.06,
      bevelThickness: 0.06,
      smoothCurve: true,
    },
  },
  lathe: {
    y: 0.6,
    color: '#0ea5e9',
    geometry: {
      points: [
        [0.01, -0.5],
        [0.55, -0.25],
        [0.42, 0.25],
        [0.01, 0.5],
      ],
      segments: 48,
    },
  },
  tube: {
    y: 0.5,
    color: '#38bdf8',
    geometry: {
      path: [
        [-0.8, 0, 0],
        [0, 0.45, 0],
        [0.8, 0, 0],
      ],
      radius: 0.06,
      segments: 40,
      closed: false,
    },
  },
  badge: {
    y: 1.1,
    color: '#0f172a',
    geometry: {
      width: 3.0,
      height: 1.4,
      text: '3D Stage Card',
      subtext: 'Edit text or let Agent design',
      accentColor: '#38bdf8',
      bgColor: '#0f172a',
      textColor: '#f8fafc',
    },
  },
  photoPlate: {
    y: 1.2,
    color: '#ffffff',
    geometry: {
      width: 2.4,
      height: 1.35,
      unlit: true,
    },
  },
};

function extractEditorSceneId(m: ExtendedHostedViewMount | null | undefined): string | null {
  if (!m || m.kind !== 'editor' || !m.contentId) return null;
  const id = m.contentId.replace(/^scene3d:/, '').trim();
  return id || null;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(''));
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

function createStandaloneRecord(preset: StarterPresetId = 'blank'): Scene3DRecord {
  const scene = createStarterScene(preset);
  return {
    sceneId: `local-${preset}`,
    title: scene.title,
    revision: 1,
    workspacePath: null,
    fileHash: null,
    updatedAt: new Date().toISOString(),
    scene,
    pendingCandidate: null,
    exports: [],
  };
}

function formatNum(v: number): string {
  return Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '0';
}

/* Crisp inline SVG icons (zero external font/icon dependencies under strict CSP) */
function Icon({ name, size = 14 }: { name: string; size?: number }) {
  const props = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.9,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
  };
  switch (name) {
    case 'layers':
      return (
        <svg {...props}>
          <path d="M12 3 3 8l9 5 9-5-9-5Z" />
          <path d="m3 13 9 5 9-5" />
          <path d="m3 18 9 5 9-5" />
        </svg>
      );
    case 'sliders':
      return (
        <svg {...props}>
          <path d="M4 6h16M4 12h16M4 18h16" />
          <circle cx="9" cy="6" r="2" fill="currentColor" />
          <circle cx="15" cy="12" r="2" fill="currentColor" />
          <circle cx="11" cy="18" r="2" fill="currentColor" />
        </svg>
      );
    case 'move':
      return (
        <svg {...props}>
          <path d="M12 2v20M2 12h20M9 5l3-3 3 3M9 19l3 3 3-3M5 9l-3 3 3 3M19 9l3 3-3 3" />
        </svg>
      );
    case 'rotate':
      return (
        <svg {...props}>
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <path d="M21 3v6h-6" />
        </svg>
      );
    case 'scale':
      return (
        <svg {...props}>
          <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
        </svg>
      );
    case 'plus':
      return (
        <svg {...props}>
          <path d="M12 5v14M5 12h14" />
        </svg>
      );
    case 'upload':
      return (
        <svg {...props}>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <path d="M17 8l-5-5-5 5" />
          <path d="M12 3v12" />
        </svg>
      );
    case 'download':
      return (
        <svg {...props}>
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
          <path d="M7 10l5 5 5-5" />
          <path d="M12 15V3" />
        </svg>
      );
    case 'lock':
      return (
        <svg {...props}>
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 8 0v4" />
        </svg>
      );
    case 'unlock':
      return (
        <svg {...props}>
          <rect x="5" y="11" width="14" height="10" rx="2" />
          <path d="M8 11V7a4 4 0 0 1 7.6-1.6" />
        </svg>
      );
    case 'eye':
      return (
        <svg {...props}>
          <path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" />
          <circle cx="12" cy="12" r="2.5" />
        </svg>
      );
    case 'eye-off':
      return (
        <svg {...props}>
          <path d="M3 3l18 18" />
          <path d="M10.6 10.6a2.5 2.5 0 0 0 3.4 3.4" />
          <path d="M9.4 5.3A10.7 10.7 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1" />
          <path d="M6.2 6.2A17.7 17.7 0 0 0 2 12s3.5 7 10 7c1.6 0 3-.4 4.3-1" />
        </svg>
      );
    case 'trash':
      return (
        <svg {...props}>
          <path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14" />
        </svg>
      );
    case 'play':
      return (
        <svg {...props} fill="currentColor" stroke="none">
          <path d="M7 5v14l12-7-12-7Z" />
        </svg>
      );
    case 'pause':
      return (
        <svg {...props} fill="currentColor" stroke="none">
          <rect x="6" y="5" width="4" height="14" rx="1" />
          <rect x="14" y="5" width="4" height="14" rx="1" />
        </svg>
      );
    case 'chevron-down':
      return (
        <svg {...props}>
          <path d="m6 9 6 6 6-6" />
        </svg>
      );
    case 'chevron-right':
      return (
        <svg {...props}>
          <path d="m9 6 6 6-6 6" />
        </svg>
      );
    case 'pointer':
      return (
        <svg {...props}>
          <path d="M5 3l14 9-6 1.5L10.5 19 5 3Z" />
        </svg>
      );
    case 'cube':
      return (
        <svg {...props}>
          <path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z" />
          <path d="M12 12 4 7.5M12 12l8-4.5M12 12v9" />
        </svg>
      );
    case 'x':
      return (
        <svg {...props}>
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      );
    case 'film':
      return (
        <svg {...props}>
          <rect x="3" y="5" width="18" height="14" rx="2" />
          <path d="M7 5v14M17 5v14M3 9h4M3 15h4M17 9h4M17 15h4" />
        </svg>
      );
    case 'frame':
      return (
        <svg {...props}>
          <path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3" />
          <rect x="8" y="8" width="8" height="8" rx="1" strokeDasharray="2 2" />
        </svg>
      );
    default:
      return null;
  }
}

export function App() {
  const [mount, setMount] = useState<ExtendedHostedViewMount | null>(hostState.mount);
  const [summaries, setSummaries] = useState<Scene3DSummary[]>([]);
  const [record, setRecord] = useState<Scene3DRecord | null>(() => (isHosted ? null : createStandaloneRecord('blank')));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [gizmoMode, setGizmoMode] = useState<GizmoMode>('translate');
  const [interactMode, setInteractMode] = useState(false);
  const [safeZone, setSafeZone] = useState<SafeZonePreset>('off');
  const [viewportSize, setViewportSize] = useState<{ width: number; height: number }>({ width: 1280, height: 720 });
  const [assetStatuses, setAssetStatuses] = useState<AssetLoadStatus[]>([]);
  const [dismissedWarningRev, setDismissedWarningRev] = useState<number | null>(null);
  const [dismissedAssetErrorKey, setDismissedAssetErrorKey] = useState<string>('');
  const [hoverTip, setHoverTip] = useState<{ label: string; active: boolean; x: number; y: number } | null>(null);
  const [glbMetaMap, setGlbMetaMap] = useState<Record<string, Scene3DGlbMeta>>({});
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [playing, setPlaying] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [outlinerOpen, setOutlinerOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [timelineExpanded, setTimelineExpanded] = useState(false);
  const [openMenu, setOpenMenu] = useState<'stage' | 'add' | 'export' | null>(null);
  const [cameraAxes, setCameraAxes] = useState<CameraAxesProjection>({
    x: [0.8, -0.2, 0.5],
    y: [0, 0.9, 0.3],
    z: [-0.6, -0.3, 0.7],
  });
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [busyOverlay, setBusyOverlay] = useState<{ label: string; ratio: number } | null>(null);
  const [transparentPng, setTransparentPng] = useState(false);
  const [uhd4k, setUhd4k] = useState(false);
  const [video720p, setVideo720p] = useState(false);
  const [showOpenDialog, setShowOpenDialog] = useState(false);
  const [openPath, setOpenPath] = useState('scenes/stage-3d.pi3d');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const engineRef = useRef<Stage3DEngine | null>(null);
  const recordRef = useRef<Scene3DRecord | null>(record);
  const draggingRef = useRef(false);
  const syncingRef = useRef(false);
  const dirtyRef = useRef(false);
  const syncQueueRef = useRef<Promise<void>>(Promise.resolve());
  const toastTimerRef = useRef<number | null>(null);

  recordRef.current = record;

  const locale: 'zh' | 'en' = mount?.locale?.startsWith('zh') ? 'zh' : 'en';
  const theme: 'light' | 'dark' = mount?.theme === 'light' ? 'light' : 'dark';
  const t = COPY[locale];

  const shouldMountCanvas = !isHosted || (mount !== null && mount.kind !== 'controller');

  useEffect(() => {
    document.body.dataset.theme = theme;
    engineRef.current?.setHostTheme(theme);
  }, [theme]);

  const showToast = useCallback((msg: string, isError = false) => {
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    if (isError) {
      setErrorMessage(msg);
      setStatusMessage(null);
      void notifyHost(msg, 'error');
    } else {
      setStatusMessage(msg);
      setErrorMessage(null);
      void notifyHost(msg, 'info');
    }
    toastTimerRef.current = window.setTimeout(() => {
      setStatusMessage(null);
      setErrorMessage(null);
    }, 4500);
  }, []);

  const syncSceneToBackend = useCallback(
    async (nextScene: Scene3DDocument, preserveCamera = true) => {
      const current = recordRef.current;
      if (!current) return;

      const optimistic: Scene3DRecord = {
        ...current,
        title: nextScene.title,
        scene: nextScene,
      };
      setRecord(optimistic);
      recordRef.current = optimistic;
      engineRef.current?.applyDocument(nextScene, preserveCamera);

      if (!isHosted) return;
      dirtyRef.current = true;
      const run = syncQueueRef.current.catch(() => undefined).then(async () => {
        const latest = recordRef.current;
        if (!latest) return;
        syncingRef.current = true;
        void setHostFlags({ dirty: true, busy: true });
        try {
          const updated = await invokeAction<Scene3DRecord>('sync', {
            sceneId: latest.sceneId,
            expectedRevision: latest.revision,
            scene: nextScene,
          });
          setRecord(updated);
          recordRef.current = updated;
          dirtyRef.current = false;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/conflict|revision/i.test(message)) {
            const fresh = await invokeAction<Scene3DRecord>('get', { sceneId: latest.sceneId }).catch(() => null);
            if (fresh) {
              setRecord(fresh);
              recordRef.current = fresh;
              engineRef.current?.applyDocument(fresh.scene, false);
            }
          }
          dirtyRef.current = false;
          showToast(message, true);
        } finally {
          syncingRef.current = false;
          void setHostFlags({ dirty: dirtyRef.current, busy: false });
        }
      });
      syncQueueRef.current = run;
      await run;
    },
    [showToast],
  );

  const loadScene = useCallback(
    async (sceneId: string, forceApplyCamera = true) => {
      if (!isHosted) return;
      try {
        const loaded = await invokeAction<Scene3DRecord>('get', { sceneId });
        const prev = recordRef.current;
        setRecord(loaded);
        recordRef.current = loaded;
        const preserveCamera =
          !forceApplyCamera && prev?.sceneId === loaded.sceneId && (draggingRef.current || loaded.scene.humanEdits.cameraLocked);
        engineRef.current?.applyDocument(loaded.scene, preserveCamera);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [showToast],
  );

  const refreshList = useCallback(
    async (createBlankIfEmpty = false) => {
      if (!isHosted) return;
      try {
        const res = await invokeAction<{ focusedId: string | null; scenes: Scene3DSummary[] }>('list', {});
        setSummaries(res.scenes);
        const requestedId = extractEditorSceneId(hostState.mount);
        const targetId = requestedId || res.focusedId || res.scenes[0]?.sceneId || null;

        if (!targetId && createBlankIfEmpty) {
          const created = await invokeAction<Scene3DRecord>('new', { preset: 'blank' });
          setRecord(created);
          recordRef.current = created;
          engineRef.current?.applyDocument(created.scene, false);
          const after = await invokeAction<{ focusedId: string | null; scenes: Scene3DSummary[] }>('list', {});
          setSummaries(after.scenes);
          return;
        }

        if (targetId && !draggingRef.current && !syncingRef.current && !dirtyRef.current) {
          const prev = recordRef.current;
          const summary = res.scenes.find((s) => s.sceneId === targetId);
          if (
            !prev ||
            prev.sceneId !== targetId ||
            (summary && summary.revision !== prev.revision) ||
            (summary && summary.hasPendingCandidate !== (prev.pendingCandidate !== null))
          ) {
            await loadScene(targetId, !prev || prev.sceneId !== targetId);
          }
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [loadScene, showToast],
  );

  // Subscribe to hosted mount lifecycle
  useEffect(() => {
    const unsub = subscribeHost(() => {
      setMount(hostState.mount ? { ...hostState.mount } : null);
    });
    lifecycle.onMountChange = (nextMount) => {
      setMount({ ...nextMount });
      const targetId = extractEditorSceneId(nextMount);
      if (targetId && targetId !== recordRef.current?.sceneId) {
        void loadScene(targetId, true);
      } else if (nextMount.kind !== 'controller' && !recordRef.current) {
        void refreshList(true);
      }
    };
    lifecycle.flush = async () => {
      let attempts = 0;
      while (syncingRef.current && attempts < 20) {
        await new Promise((r) => setTimeout(r, 100));
        attempts += 1;
      }
    };
    if (isHosted && hostState.mount && hostState.mount.kind !== 'controller') {
      void refreshList(true);
    }
    return () => {
      unsub();
    };
  }, [loadScene, refreshList]);

  // Poll for Agent-driven scene updates (scene3d_create / scene3d_patch) while visible
  useEffect(() => {
    if (!isHosted || !shouldMountCanvas) return;
    const timer = window.setInterval(() => {
      if (mount?.visible === false || draggingRef.current || syncingRef.current || dirtyRef.current) return;
      void refreshList(false);
    }, 1800);
    return () => window.clearInterval(timer);
  }, [mount?.visible, refreshList, shouldMountCanvas]);

  // Mount Three.js engine once for non-controller frames
  useEffect(() => {
    if (!shouldMountCanvas || !viewportRef.current || engineRef.current) return;
    const engine = new Stage3DEngine(viewportRef.current, {
      onSelectObject: (id) => {
        setSelectedId(id);
        if (id) setInspectorOpen(true);
      },
      onCameraAxesChange: (axes) => setCameraAxes(axes),
      onDragStateChange: (dragging) => {
        draggingRef.current = dragging;
        void setHostFlags({ busy: dragging });
      },
      onCameraCommit: (position, target, fov) => {
        const cur = recordRef.current;
        if (!cur) return;
        const nextScene: Scene3DDocument = {
          ...cur.scene,
          camera: { ...cur.scene.camera, position, target, fov },
          humanEdits: { ...cur.scene.humanEdits, modifiedCamera: true },
        };
        void syncSceneToBackend(nextScene, true);
      },
      onObjectTransformCommit: (objectId, position, rotation, scale) => {
        const cur = recordRef.current;
        if (!cur) return;
        const nextObjects = cur.scene.objects.map((o) =>
          o.id === objectId ? { ...o, position, rotation, scale } : o,
        );
        const modSet = new Set(cur.scene.humanEdits.modifiedObjectIds);
        modSet.add(objectId);
        const nextScene: Scene3DDocument = {
          ...cur.scene,
          objects: nextObjects,
          humanEdits: { ...cur.scene.humanEdits, modifiedObjectIds: Array.from(modSet) },
        };
        void syncSceneToBackend(nextScene, true);
      },
      onSubNodeTransformCommit: (objectId, subNodeName, position, rotation, scale) => {
        const cur = recordRef.current;
        if (!cur) return;
        const nextObjects = cur.scene.objects.map((o) => {
          if (o.id !== objectId) return o;
          const prevOv = o.subNodeOverrides?.[subNodeName] ?? {};
          return {
            ...o,
            subNodeOverrides: {
              ...(o.subNodeOverrides ?? {}),
              [subNodeName]: { ...prevOv, position, rotation, scale },
            },
          };
        });
        const modSet = new Set(cur.scene.humanEdits.modifiedObjectIds);
        modSet.add(objectId);
        const nextScene: Scene3DDocument = {
          ...cur.scene,
          objects: nextObjects,
          humanEdits: { ...cur.scene.humanEdits, modifiedObjectIds: Array.from(modSet) },
        };
        void syncSceneToBackend(nextScene, true);
      },
      onGlbLoaded: (objectId, meta) => {
        setGlbMetaMap((prev) => ({ ...prev, [objectId]: meta }));
        const cur = recordRef.current;
        if (!cur || draggingRef.current || syncingRef.current) return;
        const obj = cur.scene.objects.find((o) => o.id === objectId);
        if (!obj) return;
        const prevMetaKey = JSON.stringify(obj.glbMeta ?? null);
        const nextMetaKey = JSON.stringify(meta);
        if (prevMetaKey !== nextMetaKey && (meta.animations.length > 0 || meta.subNodes.length > 0)) {
          const nextScene: Scene3DDocument = {
            ...cur.scene,
            objects: cur.scene.objects.map((o) => (o.id === objectId ? { ...o, glbMeta: meta } : o)),
          };
          void syncSceneToBackend(nextScene, true);
        }
      },
      onInteractionToggle: (interactionId, active) => {
        const cur = recordRef.current;
        if (!cur) return;
        const nextScene: Scene3DDocument = {
          ...cur.scene,
          interactions: cur.scene.interactions.map((it) => (it.id === interactionId ? { ...it, active } : it)),
        };
        void syncSceneToBackend(nextScene, true);
      },
      onHoverInteraction: (info, clientX, clientY) => {
        if (!info) {
          setHoverTip(null);
          return;
        }
        setHoverTip({ label: info.label, active: info.active, x: clientX, y: clientY });
      },
      onAssetStatusChange: (statuses) => {
        setAssetStatuses(statuses);
      },
      loadWorkspaceGlb: async (assetPath) => {
        const res = await invokeAction<{ base64: string }>('read_glb', { path: assetPath });
        return base64ToArrayBuffer(res.base64);
      },
      loadWorkspaceAsset: async (assetPath) => {
        const res = await invokeAction<{ base64: string }>('read_asset', { path: assetPath });
        return base64ToArrayBuffer(res.base64);
      },
    });
    engine.setOnTimeUpdate((timeSec) => setCurrentTime(timeSec));
    engine.setHostTheme(hostState.mount?.theme === 'light' ? 'light' : 'dark');
    engineRef.current = engine;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) setViewportSize({ width, height });
    });
    ro.observe(viewportRef.current);
    if (recordRef.current) {
      engine.applyDocument(recordRef.current.scene, false);
    }
    return () => {
      ro.disconnect();
      engine.dispose();
      engineRef.current = null;
    };
  }, [shouldMountCanvas, syncSceneToBackend]);

  const handleDeleteObject = useCallback(
    (objectId: string) => {
      const cur = recordRef.current;
      if (!cur) return;
      const nextScene: Scene3DDocument = {
        ...cur.scene,
        objects: cur.scene.objects.filter((o) => o.id !== objectId),
        humanEdits: {
          ...cur.scene.humanEdits,
          lockedObjectIds: cur.scene.humanEdits.lockedObjectIds.filter((id) => id !== objectId),
          modifiedObjectIds: cur.scene.humanEdits.modifiedObjectIds.filter((id) => id !== objectId),
        },
      };
      if (selectedId === objectId) {
        setSelectedId(null);
        engineRef.current?.selectObject(null);
      }
      void syncSceneToBackend(nextScene, true);
    },
    [selectedId, syncSceneToBackend],
  );

  const handleResetSubNode = useCallback(
    (objectId: string, subNodeName: string) => {
      const cur = recordRef.current;
      if (!cur) return;
      const nextScene: Scene3DDocument = {
        ...cur.scene,
        objects: cur.scene.objects.map((o) => {
          if (o.id !== objectId || !o.subNodeOverrides) return o;
          const nextOverrides = { ...o.subNodeOverrides };
          delete nextOverrides[subNodeName];
          return {
            ...o,
            subNodeOverrides: Object.keys(nextOverrides).length > 0 ? nextOverrides : undefined,
          };
        }),
      };
      void syncSceneToBackend(nextScene, true);
    },
    [syncSceneToBackend],
  );

  // Keyboard shortcuts: Cmd/Ctrl+J Toggle host composer, W/E/R Gizmo, I Interact mode, F Focus, Space Play/Pause, Delete remove, Escape clear
  useEffect(() => {
    if (!shouldMountCanvas) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && (ev.key === 'j' || ev.key === 'J')) {
        ev.preventDefault();
        notifyHostToggleComposer();
        return;
      }
      const target = ev.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (ev.key === 'w' || ev.key === 'W') {
        setInteractMode(false);
        engineRef.current?.setInteractMode(false);
        setGizmoMode('translate');
        engineRef.current?.setGizmoMode('translate');
      } else if (ev.key === 'e' || ev.key === 'E') {
        setInteractMode(false);
        engineRef.current?.setInteractMode(false);
        setGizmoMode('rotate');
        engineRef.current?.setGizmoMode('rotate');
      } else if (ev.key === 'r' || ev.key === 'R') {
        setInteractMode(false);
        engineRef.current?.setInteractMode(false);
        setGizmoMode('scale');
        engineRef.current?.setGizmoMode('scale');
      } else if (ev.key === 'i' || ev.key === 'I') {
        setInteractMode((prev) => {
          const next = !prev;
          engineRef.current?.setInteractMode(next);
          if (!next) setHoverTip(null);
          return next;
        });
      } else if (ev.key === 'f' || ev.key === 'F') {
        ev.preventDefault();
        engineRef.current?.focusObject(selectedId);
      } else if (ev.key === ' ') {
        ev.preventDefault();
        setPlaying((prev) => {
          const next = !prev;
          engineRef.current?.setPlaying(next);
          return next;
        });
      } else if ((ev.key === 'Delete' || ev.key === 'Backspace') && selectedId) {
        ev.preventDefault();
        const sep = selectedId.indexOf('::');
        if (sep > 0) {
          handleResetSubNode(selectedId.slice(0, sep), selectedId.slice(sep + 2));
        } else {
          handleDeleteObject(selectedId);
        }
      } else if (ev.key === 'Escape') {
        setOpenMenu(null);
        setSelectedId(null);
        engineRef.current?.selectObject(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleDeleteObject, handleResetSubNode, selectedId, shouldMountCanvas]);

  const parsedSelection = useMemo(() => {
    if (!selectedId) return { objectId: null as string | null, subNodeName: null as string | null };
    const sep = selectedId.indexOf('::');
    if (sep <= 0) return { objectId: selectedId, subNodeName: null as string | null };
    return { objectId: selectedId.slice(0, sep), subNodeName: selectedId.slice(sep + 2) || null };
  }, [selectedId]);

  const selectedObject = useMemo(
    () => (parsedSelection.objectId ? record?.scene.objects.find((o) => o.id === parsedSelection.objectId) ?? null : null),
    [record, parsedSelection.objectId],
  );

  const selectedSubNodeName = parsedSelection.subNodeName;

  const selectedGlbMeta = useMemo<Scene3DGlbMeta | null>(() => {
    if (!selectedObject || selectedObject.type !== 'glb') return null;
    return glbMetaMap[selectedObject.id] ?? selectedObject.glbMeta ?? null;
  }, [glbMetaMap, selectedObject]);

  const handleSelectObject = (id: string | null) => {
    if (id && interactMode) {
      setInteractMode(false);
      engineRef.current?.setInteractMode(false);
      setHoverTip(null);
    }
    setSelectedId(id);
    engineRef.current?.selectObject(id);
    if (id) setInspectorOpen(true);
  };

  const handleToggleInteractMode = () => {
    setInteractMode((prev) => {
      const next = !prev;
      engineRef.current?.setInteractMode(next);
      if (!next) setHoverTip(null);
      return next;
    });
  };

  const handleCreatePreset = async (preset: StarterPresetId) => {
    setOpenMenu(null);
    setSelectedId(null);
    engineRef.current?.selectObject(null);
    if (!isHosted) {
      const local = createStandaloneRecord(preset);
      setRecord(local);
      recordRef.current = local;
      engineRef.current?.applyDocument(local.scene, false);
      return;
    }
    try {
      const created = await invokeAction<Scene3DRecord>('new', { preset });
      setRecord(created);
      recordRef.current = created;
      engineRef.current?.applyDocument(created.scene, false);
      await refreshList(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleAddPrimitive = (type: Exclude<Scene3DObjectType, 'glb' | 'group' | 'ring' | 'torusKnot'>) => {
    setOpenMenu(null);
    const cur = recordRef.current;
    if (!cur) return;
    const def = PRIMITIVE_DEFAULTS[type];
    const count = cur.scene.objects.filter((o) => o.type === type).length + 1;
    const offset = ((cur.scene.objects.length % 5) - 2) * 0.45;
    const id = `${type}-${Date.now().toString(36).slice(-4)}`;
    const newObj: Scene3DObject = {
      id,
      name: `${type.charAt(0).toUpperCase() + type.slice(1)} ${count}`,
      type,
      parentId: null,
      geometry: def.geometry ? { ...def.geometry } : undefined,
      position: [cur.scene.objects.length === 0 ? 0 : offset, def.y, 0],
      rotation: [0, 0, 0],
      scale: [1, 1, 1],
      material: { color: def.color, metalness: 0.25, roughness: 0.35 },
      castShadow: true,
      receiveShadow: true,
      visible: true,
      locked: false,
    };
    const nextScene: Scene3DDocument = {
      ...cur.scene,
      objects: [...cur.scene.objects, newObj],
    };
    void syncSceneToBackend(nextScene, true);
    setSelectedId(id);
    setInspectorOpen(true);
    setTimeout(() => engineRef.current?.selectObject(id), 0);
  };

  const handleImportFiles = async (files: FileList | File[]) => {
    const fileList = Array.from(files);
    if (fileList.length === 0) return;
    const modelFile = fileList.find((f) => /\.(glb|gltf|obj|stl)$/i.test(f.name));
    if (!modelFile) {
      showToast(locale === 'zh' ? '请拖入 .glb / .gltf / .obj / .stl 3D 模型文件' : 'Please drop a .glb / .gltf / .obj / .stl file', true);
      return;
    }
    const cur = recordRef.current;
    const engine = engineRef.current;
    if (!cur || !engine) return;

    setOpenMenu(null);
    setBusyOverlay({ label: t.importingModel, ratio: 0.35 });
    void setHostFlags({ busy: true });
    try {
      const prepared = await engine.prepareLocalModel(modelFile);
      setBusyOverlay({ label: t.importingModel, ratio: 0.72 });

      if (!isHosted) {
        const localAssetPath = `local://${prepared.fileName}`;
        engine.primeGlbCache(localAssetPath, prepared.arrayBuffer);
        const objId = `glb-${Date.now().toString(36).slice(-4)}`;
        const firstClip = prepared.glbMeta?.animations?.[0]?.name;
        const added: Scene3DObject = {
          id: objId,
          name: prepared.name,
          type: 'glb',
          parentId: null,
          geometry: { assetPath: localAssetPath },
          position: prepared.position,
          rotation: [0, 0, 0],
          scale: prepared.scale,
          ...(firstClip ? { glbAnimation: { clip: firstClip, speed: 1, loop: true, startOffset: 0, enabled: true } } : {}),
          ...(prepared.glbMeta ? { glbMeta: prepared.glbMeta } : {}),
          castShadow: true,
          receiveShadow: true,
          visible: true,
          locked: false,
        };
        const nextScene: Scene3DDocument = {
          ...cur.scene,
          objects: [...cur.scene.objects, added],
        };
        await syncSceneToBackend(nextScene, true);
        if (prepared.glbMeta) {
          setGlbMetaMap((prev) => ({ ...prev, [objId]: prepared.glbMeta! }));
        }
        setSelectedId(objId);
        setInspectorOpen(true);
        setTimeout(() => engine.selectObject(objId), 50);
        showToast(`${t.importedToWorkspace}${prepared.name}`);
        return;
      }

      await syncQueueRef.current.catch(() => undefined);
      const base64 = await blobToBase64(prepared.blob);
      const res = await invokeAction<{ record: Scene3DRecord; object: Scene3DObject; path: string; bytes: number }>('import_glb', {
        sceneId: cur.sceneId,
        fileName: prepared.fileName,
        name: prepared.name,
        base64,
        position: prepared.position,
        rotation: [0, 0, 0],
        scale: prepared.scale,
        ...(prepared.glbMeta ? { glbMeta: prepared.glbMeta } : {}),
      });
      engine.primeGlbCache(res.path, prepared.arrayBuffer);
      if (prepared.glbMeta) {
        setGlbMetaMap((prev) => ({ ...prev, [res.object.id]: prepared.glbMeta! }));
      }
      setRecord(res.record);
      recordRef.current = res.record;
      engine.applyDocument(res.record.scene, true);
      setSelectedId(res.object.id);
      setInspectorOpen(true);
      setTimeout(() => {
        engine.selectObject(res.object.id);
        engine.focusObject(res.object.id);
      }, 80);
      showToast(`${t.importedToWorkspace}${res.path}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyOverlay(null);
      void setHostFlags({ busy: false });
    }
  };

  const handleToggleCameraLock = () => {
    const cur = recordRef.current;
    if (!cur) return;
    const pose = engineRef.current?.getCameraPose();
    const withPose: Scene3DDocument = pose
      ? { ...cur.scene, camera: { ...cur.scene.camera, ...pose } }
      : cur.scene;
    const nextScene = setCameraLock(withPose, !cur.scene.humanEdits.cameraLocked);
    void syncSceneToBackend(nextScene, true);
  };

  const handleToggleObjectLock = (objectId: string) => {
    const cur = recordRef.current;
    if (!cur) return;
    const currentlyLocked = cur.scene.humanEdits.lockedObjectIds.includes(objectId);
    const nextScene = setObjectLock(cur.scene, objectId, !currentlyLocked);
    void syncSceneToBackend(nextScene, true);
  };

  const handleToggleObjectVisible = (objectId: string) => {
    const cur = recordRef.current;
    if (!cur) return;
    const nextScene: Scene3DDocument = {
      ...cur.scene,
      objects: cur.scene.objects.map((o) => (o.id === objectId ? { ...o, visible: o.visible === false } : o)),
    };
    void syncSceneToBackend(nextScene, true);
  };

  const handleUpdateSelectedObject = (updater: (obj: Scene3DObject) => Scene3DObject) => {
    const cur = recordRef.current;
    const targetObjId = parsedSelection.objectId;
    if (!cur || !targetObjId) return;
    const modSet = new Set(cur.scene.humanEdits.modifiedObjectIds);
    modSet.add(targetObjId);
    const nextScene: Scene3DDocument = {
      ...cur.scene,
      objects: cur.scene.objects.map((o) => (o.id === targetObjId ? updater(o) : o)),
      humanEdits: { ...cur.scene.humanEdits, modifiedObjectIds: Array.from(modSet) },
    };
    void syncSceneToBackend(nextScene, true);
  };

  const handleUpdateSelectedSubNode = (updater: (prev: Scene3DSubNodeOverride) => Scene3DSubNodeOverride) => {
    const subName = parsedSelection.subNodeName;
    if (!subName) return;
    handleUpdateSelectedObject((o) => {
      const prevOv = o.subNodeOverrides?.[subName] ?? {};
      return {
        ...o,
        subNodeOverrides: {
          ...(o.subNodeOverrides ?? {}),
          [subName]: updater(prevOv),
        },
      };
    });
  };

  const handleUpdateStage = (updater: (scene: Scene3DDocument) => Scene3DDocument) => {
    const cur = recordRef.current;
    if (!cur) return;
    void syncSceneToBackend(updater(cur.scene), true);
  };

  const handleResolveCandidate = async (mode: 'accept' | 'keep_human') => {
    const cur = recordRef.current;
    if (!cur || !isHosted) return;
    try {
      const updated = await invokeAction<Scene3DRecord>('resolve_candidate', { sceneId: cur.sceneId, mode });
      setRecord(updated);
      recordRef.current = updated;
      engineRef.current?.applyDocument(updated.scene, mode === 'keep_human');
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleSaveFile = async () => {
    setOpenMenu(null);
    const cur = recordRef.current;
    if (!cur) return;
    if (!isHosted) {
      const blob = new Blob([`${JSON.stringify(cur.scene, null, 2)}\n`], { type: 'application/json' });
      downloadBlob(blob, `${cur.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'stage'}.pi3d`);
      return;
    }
    try {
      const updated = await invokeAction<Scene3DRecord>('save_file', { sceneId: cur.sceneId });
      setRecord(updated);
      recordRef.current = updated;
      showToast(`${t.savedToWorkspace}${updated.workspacePath}`);
      await refreshList(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleOpenFile = async () => {
    setShowOpenDialog(false);
    if (!isHosted || !openPath.trim()) return;
    try {
      const loaded = await invokeAction<Scene3DRecord>('open_file', { path: openPath.trim() });
      setRecord(loaded);
      recordRef.current = loaded;
      engineRef.current?.applyDocument(loaded.scene, false);
      await refreshList(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleExportPng = async () => {
    const cur = recordRef.current;
    const engine = engineRef.current;
    if (!cur || !engine) return;
    setOpenMenu(null);
    const width = uhd4k ? 3840 : 1920;
    const height = uhd4k ? 2160 : 1080;
    setBusyOverlay({ label: t.exportingPng, ratio: 0.45 });
    void setHostFlags({ busy: true });
    try {
      const blob = await engine.exportPng(width, height, transparentPng, true);
      const slug = cur.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'stage-3d';
      downloadBlob(blob, `${slug}-${width}x${height}.png`);
      if (isHosted) {
        const base64 = await blobToBase64(blob);
        const res = await invokeAction<{ record: Scene3DRecord; export: { path: string } }>('commit_export', {
          sceneId: cur.sceneId,
          kind: 'png',
          width,
          height,
          base64,
        });
        setRecord(res.record);
        recordRef.current = res.record;
        showToast(`${t.savedToWorkspace}${res.export.path}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyOverlay(null);
      void setHostFlags({ busy: false });
    }
  };

  const handleExportVideo = async () => {
    const cur = recordRef.current;
    const engine = engineRef.current;
    if (!cur || !engine) return;
    setOpenMenu(null);
    const width = video720p ? 1280 : 1920;
    const height = video720p ? 720 : 1080;
    const fps = cur.scene.timeline.fps || 30;
    const duration = cur.scene.timeline.duration || 6;
    setBusyOverlay({ label: t.exportingVideo, ratio: 0.02 });
    void setHostFlags({ busy: true });
    try {
      const result = await engine.exportVideo({ width, height, fps, duration, hideGrid: true }, (ratio) => {
        setBusyOverlay({ label: t.exportingVideo, ratio });
      });
      const slug = cur.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'stage-3d';
      downloadBlob(result.blob, `${slug}-${width}x${height}.${result.ext}`);
      if (isHosted) {
        const base64 = await blobToBase64(result.blob);
        const res = await invokeAction<{ record: Scene3DRecord; export: { path: string } }>('commit_export', {
          sceneId: cur.sceneId,
          kind: result.ext,
          width,
          height,
          fps,
          duration,
          base64,
        });
        setRecord(res.record);
        recordRef.current = res.record;
        showToast(`${t.videoReadyHint}${res.export.path}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyOverlay(null);
      void setHostFlags({ busy: false });
    }
  };

  const handleExportGlb = async () => {
    const cur = recordRef.current;
    const engine = engineRef.current;
    if (!cur || !engine) return;
    setOpenMenu(null);
    try {
      const blob = await engine.exportGlb();
      const slug = cur.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'stage-3d';
      downloadBlob(blob, `${slug}.glb`);
      if (isHosted) {
        const base64 = await blobToBase64(blob);
        const res = await invokeAction<{ record: Scene3DRecord; export: { path: string } }>('commit_export', {
          sceneId: cur.sceneId,
          kind: 'glb',
          base64,
        });
        setRecord(res.record);
        recordRef.current = res.record;
        showToast(`${t.savedToWorkspace}${res.export.path}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleCopyPath = async (path: string) => {
    try {
      await navigator.clipboard.writeText(path);
      setCopiedPath(path);
      setTimeout(() => setCopiedPath((prev) => (prev === path ? null : prev)), 1500);
    } catch {
      showToast(path);
    }
  };

  // Sort 3D axis gizmo nodes by depth so front-facing balls draw on top (must stay above early return)
  const gizmoAxes = useMemo(() => {
    const items: Array<{ label: string; color: string; view: CameraViewPreset; vec: Vec3 }> = [
      { label: 'X', color: '#f43f5e', view: 'right', vec: cameraAxes.x },
      { label: 'Y', color: '#22c55e', view: 'top', vec: cameraAxes.y },
      { label: 'Z', color: '#3b82f6', view: 'front', vec: cameraAxes.z },
    ];
    return items.sort((a, b) => a.vec[2] - b.vec[2]);
  }, [cameraAxes]);

  // Flatten scene objects in parent->child order for indented Outliner rendering
  const outlinerRows = useMemo(() => {
    const objs = record?.scene.objects ?? [];
    if (objs.length === 0) return [] as Array<{ obj: Scene3DObject; depth: number; hasChildren: boolean }>;
    const idSet = new Set(objs.map((o) => o.id));
    const childrenByParent = new Map<string | null, Scene3DObject[]>();
    for (const o of objs) {
      const pid = o.parentId && idSet.has(o.parentId) && o.parentId !== o.id ? o.parentId : null;
      const list = childrenByParent.get(pid) ?? [];
      list.push(o);
      childrenByParent.set(pid, list);
    }
    const rows: Array<{ obj: Scene3DObject; depth: number; hasChildren: boolean }> = [];
    const visited = new Set<string>();
    const walk = (parentId: string | null, depth: number) => {
      const children = childrenByParent.get(parentId) ?? [];
      for (const child of children) {
        if (visited.has(child.id)) continue;
        visited.add(child.id);
        const subChildren = childrenByParent.get(child.id) ?? [];
        const glbSubs = child.type === 'glb' ? (glbMetaMap[child.id] ?? child.glbMeta)?.subNodes ?? [] : [];
        const hasChildren = subChildren.length > 0 || glbSubs.length > 0;
        rows.push({ obj: child, depth, hasChildren });
        if (subChildren.length > 0 && expandedIds[child.id] !== false) {
          walk(child.id, depth + 1);
        }
      }
    };
    walk(null, 0);
    for (const o of objs) {
      if (!visited.has(o.id)) {
        rows.push({ obj: o, depth: 0, hasChildren: false });
      }
    }
    return rows;
  }, [expandedIds, glbMetaMap, record?.scene.objects]);

  if (!shouldMountCanvas) {
    return null;
  }

  const scene = record?.scene ?? null;
  const cameraLocked = Boolean(scene?.humanEdits.cameraLocked);
  const duration = scene?.timeline.duration ?? 6;
  const interactions = scene?.interactions ?? [];
  const selectedSubOverride: Scene3DSubNodeOverride | null =
    selectedObject && selectedSubNodeName ? selectedObject.subNodeOverrides?.[selectedSubNodeName] ?? {} : null;
  const relatedInteractions =
    selectedId && interactions.length > 0
      ? interactions.filter(
          (it) =>
            it.triggerId === selectedId ||
            (selectedObject && it.triggerId === selectedObject.id) ||
            it.actions.some((a) => a.targetId === selectedId || (selectedObject && a.targetId === selectedObject.id)),
        )
      : [];

  const safeInsets = mount?.safeAreaInsets;
  const rootSafeStyle = {
    '--pi3d-safe-top': `${safeInsets?.top ?? 0}px`,
    '--pi3d-safe-right': `${safeInsets?.right ?? 0}px`,
    '--pi3d-safe-bottom': `${safeInsets?.bottom ?? 0}px`,
    '--pi3d-safe-left': `${safeInsets?.left ?? 0}px`,
  } as CSSProperties;

  const loadingAssets = assetStatuses.filter((s) => s.status === 'loading');
  const errorAssets = assetStatuses.filter((s) => s.status === 'error');
  const assetErrorKey = errorAssets.map((e) => `${e.path}:${e.error ?? ''}`).join('|');
  const showAssetErrorBanner = errorAssets.length > 0 && assetErrorKey !== dismissedAssetErrorKey;
  const warnings = record?.warnings ?? [];
  const showWarningBanner = warnings.length > 0 && record !== null && dismissedWarningRev !== record.revision;

  let safeFrameDims: { width: number; height: number } | null = null;
  if (safeZone !== 'off') {
    const ratio = SAFE_ZONE_RATIO[safeZone];
    const vw = Math.max(1, viewportSize.width);
    const vh = Math.max(1, viewportSize.height);
    if (vw / vh > ratio) {
      const h = vh * 0.9;
      safeFrameDims = { width: Math.round(h * ratio), height: Math.round(h) };
    } else {
      const w = vw * 0.9;
      safeFrameDims = { width: Math.round(w), height: Math.round(w / ratio) };
    }
  }

  return (
    <div
      className="pi3d-root"
      style={rootSafeStyle}
      data-revision={record?.revision ?? 0}
      data-camera-locked={cameraLocked ? 'true' : 'false'}
      data-object-count={scene?.objects.length ?? 0}
      data-safe-zone={safeZone}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          setIsDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDragOver(false);
        if (e.dataTransfer.files?.length) {
          void handleImportFiles(e.dataTransfer.files);
        }
      }}
      onPointerDown={(e) => {
        const el = e.target as HTMLElement;
        if (!el.closest('.pi3d-popover-wrap')) {
          setOpenMenu(null);
        }
      }}
    >
      {/* Full-bleed WebGL Canvas */}
      <div
        className="pi3d-viewport"
        ref={viewportRef}
        onPointerDown={() => notifyHostPointerActivity()}
      />

      {/* DOM-Only Viewport Safe-Zone Guide HUD (never painted onto WebGL canvas or included in exports) */}
      {safeZone !== 'off' && safeFrameDims && (
        <div className="pi3d-safe-zone-hud" data-safe-zone-overlay={safeZone} aria-hidden="true">
          <div
            className="pi3d-safe-zone-frame"
            style={{ width: safeFrameDims.width, height: safeFrameDims.height }}
          >
            <div className="pi3d-safe-zone-inner" />
            <span className="pi3d-safe-zone-tag">{safeZone}</span>
          </div>
        </div>
      )}

      {/* Hidden file picker for 3D model import */}
      <input
        ref={fileInputRef}
        type="file"
        className="pi3d-hidden-input"
        accept=".glb,.gltf,.obj,.stl"
        onChange={(e) => {
          if (e.target.files?.length) {
            void handleImportFiles(e.target.files);
            e.target.value = '';
          }
        }}
      />

      {/* Floating Top Chrome */}
      <div className="pi3d-top-chrome">
        {/* Left Pill: Outliner Toggle + Stage Menu */}
        <div className="pi3d-pill pi3d-glass">
          <button
            className={`pi3d-btn ${outlinerOpen ? 'pi3d-btn-active' : ''}`}
            onClick={() => setOutlinerOpen((v) => !v)}
            title={t.outliner}
          >
            <Icon name="layers" />
            <span className="pi3d-btn-label">{t.outliner}</span>
            <span className="pi3d-count-badge">{scene?.objects.length ?? 0}</span>
          </button>

          <span className="pi3d-sep" />

          <div className="pi3d-popover-wrap">
            <button
              className="pi3d-btn"
              onClick={() => setOpenMenu((m) => (m === 'stage' ? null : 'stage'))}
              title={record?.title || t.untitled}
            >
              <span className="pi3d-title-trigger">{record?.title || t.untitled}</span>
              <Icon name="chevron-down" size={12} />
            </button>

            {openMenu === 'stage' && (
              <div className="pi3d-popover">
                <button className="pi3d-menu-item" onClick={() => void handleCreatePreset('blank')}>
                  <span>{t.newBlank}</span>
                </button>
                <button
                  className="pi3d-menu-item"
                  onClick={() => {
                    setOpenMenu(null);
                    setShowOpenDialog(true);
                  }}
                >
                  <span>{t.openPi3d}</span>
                </button>
                <button className="pi3d-menu-item" onClick={() => void handleSaveFile()}>
                  <span>{t.savePi3d}</span>
                </button>

                <div className="pi3d-menu-divider" />
                <div className="pi3d-menu-section">{t.examples}</div>
                <button className="pi3d-menu-item" onClick={() => void handleCreatePreset('hero-stage')}>
                  <span>{t.presetHero}</span>
                </button>
                <button className="pi3d-menu-item" onClick={() => void handleCreatePreset('arch-layers')}>
                  <span>{t.presetArch}</span>
                </button>
                <button className="pi3d-menu-item" onClick={() => void handleCreatePreset('kinetic-showcase')}>
                  <span>{t.presetKinetic}</span>
                </button>

                {summaries.length > 1 && (
                  <>
                    <div className="pi3d-menu-divider" />
                    <div className="pi3d-menu-section">{t.stages}</div>
                    {summaries.map((s) => (
                      <button
                        key={s.sceneId}
                        className={`pi3d-menu-item ${s.sceneId === record?.sceneId ? 'pi3d-menu-item-active' : ''}`}
                        onClick={() => {
                          setOpenMenu(null);
                          void loadScene(s.sceneId, true);
                        }}
                      >
                        <span className="pi3d-title-trigger">{s.title}</span>
                        <span className="pi3d-count-badge">{s.objectCount}</span>
                      </button>
                    ))}
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Center Floating Creation Pill */}
        <div className="pi3d-pill pi3d-pill-center pi3d-glass">
          <button
            className={`pi3d-btn pi3d-btn-icon ${!interactMode && gizmoMode === 'translate' ? 'pi3d-btn-active' : ''}`}
            onClick={() => {
              setInteractMode(false);
              engineRef.current?.setInteractMode(false);
              setHoverTip(null);
              setGizmoMode('translate');
              engineRef.current?.setGizmoMode('translate');
            }}
            title={t.move}
            aria-label={t.move}
          >
            <Icon name="move" />
          </button>
          <button
            className={`pi3d-btn pi3d-btn-icon ${!interactMode && gizmoMode === 'rotate' ? 'pi3d-btn-active' : ''}`}
            onClick={() => {
              setInteractMode(false);
              engineRef.current?.setInteractMode(false);
              setHoverTip(null);
              setGizmoMode('rotate');
              engineRef.current?.setGizmoMode('rotate');
            }}
            title={t.rotate}
            aria-label={t.rotate}
          >
            <Icon name="rotate" />
          </button>
          <button
            className={`pi3d-btn pi3d-btn-icon ${!interactMode && gizmoMode === 'scale' ? 'pi3d-btn-active' : ''}`}
            onClick={() => {
              setInteractMode(false);
              engineRef.current?.setInteractMode(false);
              setHoverTip(null);
              setGizmoMode('scale');
              engineRef.current?.setGizmoMode('scale');
            }}
            title={t.scale}
            aria-label={t.scale}
          >
            <Icon name="scale" />
          </button>
          <button
            className={`pi3d-btn ${interactMode ? 'pi3d-btn-active' : ''}`}
            onClick={handleToggleInteractMode}
            title={t.interactModeTip}
            data-action="toggle-interact-mode"
          >
            <Icon name="pointer" />
            <span className="pi3d-btn-label">{t.interactMode}</span>
            {interactions.length > 0 && <span className="pi3d-count-badge">{interactions.length}</span>}
          </button>

          <span className="pi3d-sep" />

          {/* Add Primitive Popover (Grouped: Basic + Sculpted) */}
          <div className="pi3d-popover-wrap">
            <button
              className={`pi3d-btn ${openMenu === 'add' ? 'pi3d-btn-active' : ''}`}
              onClick={() => setOpenMenu((m) => (m === 'add' ? null : 'add'))}
              title={t.add}
              data-action="open-add-menu"
            >
              <Icon name="plus" />
              <span className="pi3d-btn-label">{t.add}</span>
            </button>
            {openMenu === 'add' && (
              <div className="pi3d-popover" style={{ minWidth: 244 }}>
                <div className="pi3d-menu-section">{t.addPrimitives}</div>
                <div className="pi3d-menu-grid">
                  {(
                    [
                      ['box', t.primBox],
                      ['sphere', t.primSphere],
                      ['cylinder', t.primCylinder],
                      ['cone', t.primCone],
                      ['torus', t.primTorus],
                      ['capsule', t.primCapsule],
                      ['plane', t.primPlane],
                      ['icosahedron', t.primIco],
                      ['badge', t.primBadge],
                      ['photoPlate', t.primPhotoPlate],
                    ] as const
                  ).map(([type, label]) => (
                    <button
                      key={type}
                      className="pi3d-menu-grid-item"
                      data-add-type={type}
                      onClick={() => handleAddPrimitive(type)}
                    >
                      <Icon name="cube" size={13} />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
                <div className="pi3d-menu-divider" />
                <div className="pi3d-menu-section">{t.addSculpted}</div>
                <div className="pi3d-menu-grid">
                  {(
                    [
                      ['roundedBox', t.primRoundedBox],
                      ['extrude', t.primExtrude],
                      ['lathe', t.primLathe],
                      ['tube', t.primTube],
                    ] as const
                  ).map(([type, label]) => (
                    <button
                      key={type}
                      className="pi3d-menu-grid-item"
                      data-add-type={type}
                      onClick={() => handleAddPrimitive(type)}
                    >
                      <Icon name="cube" size={13} />
                      <span>{label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Import 3D Model Button */}
          <button
            className="pi3d-btn"
            onClick={() => fileInputRef.current?.click()}
            title={`${t.importModel} (.glb / .gltf / .obj / .stl)`}
          >
            <Icon name="upload" />
            <span className="pi3d-btn-label">{t.importModel}</span>
          </button>

          <span className="pi3d-sep" />

          {/* DOM-Only Safe-Zone Guide Cycle (off | 16:9 | 9:16 | 3:4) */}
          <button
            className={`pi3d-btn ${safeZone !== 'off' ? 'pi3d-btn-active' : ''}`}
            onClick={() =>
              setSafeZone((prev) => {
                const idx = SAFE_ZONE_CYCLE.indexOf(prev);
                return SAFE_ZONE_CYCLE[(idx + 1) % SAFE_ZONE_CYCLE.length]!;
              })
            }
            title={`${t.safeZone}: ${safeZone === 'off' ? t.safeZoneOff : safeZone}`}
            data-action="toggle-safe-zone"
            data-safe-zone={safeZone}
          >
            <Icon name="frame" />
            <span className="pi3d-btn-label">{safeZone === 'off' ? t.safeZone : safeZone}</span>
          </button>

          {/* Lock Camera */}
          <button
            className={`pi3d-btn ${cameraLocked ? 'pi3d-btn-locked' : ''}`}
            onClick={handleToggleCameraLock}
            title={cameraLocked ? t.unlockCam : t.lockCam}
            data-action="toggle-camera-lock"
          >
            <Icon name={cameraLocked ? 'lock' : 'unlock'} />
            <span className="pi3d-btn-label">{cameraLocked ? t.unlockCam : t.lockCam}</span>
          </button>
        </div>

        {/* Right Pill: Export Menu + Inspector Toggle */}
        <div className="pi3d-pill pi3d-glass">
          <div className="pi3d-popover-wrap">
            <button
              className={`pi3d-btn ${openMenu === 'export' ? 'pi3d-btn-active' : 'pi3d-btn-primary'}`}
              onClick={() => setOpenMenu((m) => (m === 'export' ? null : 'export'))}
              data-action="open-export-menu"
              title={t.exportMenu}
            >
              <Icon name="download" />
              <span className="pi3d-btn-label">{t.exportMenu}</span>
            </button>

            {openMenu === 'export' && (
              <div className="pi3d-popover pi3d-popover-right pi3d-popover-wide">
                <div className="pi3d-export-group">
                  <div className="pi3d-export-options">
                    <label>
                      <input type="checkbox" checked={transparentPng} onChange={(e) => setTransparentPng(e.target.checked)} />
                      {t.transparentPng}
                    </label>
                    <label>
                      <input type="checkbox" checked={uhd4k} onChange={(e) => setUhd4k(e.target.checked)} />
                      {t.uhd4k}
                    </label>
                  </div>
                  <button className="pi3d-btn pi3d-btn-subtle" onClick={() => void handleExportPng()} data-action="export-png">
                    <Icon name="download" />
                    <span>{t.exportPng}</span>
                  </button>
                </div>

                <div className="pi3d-menu-divider" />

                <div className="pi3d-export-group">
                  <div className="pi3d-export-options">
                    <label>
                      <input type="radio" name="vres" checked={!video720p} onChange={() => setVideo720p(false)} />
                      {t.videoRes1080}
                    </label>
                    <label>
                      <input type="radio" name="vres" checked={video720p} onChange={() => setVideo720p(true)} />
                      {t.videoRes720}
                    </label>
                  </div>
                  <button className="pi3d-btn pi3d-btn-primary" onClick={() => void handleExportVideo()} data-action="export-video">
                    <Icon name="film" />
                    <span>{t.exportVideo}</span>
                  </button>
                </div>

                <div className="pi3d-menu-divider" />

                <button className="pi3d-btn pi3d-btn-subtle" onClick={() => void handleExportGlb()}>
                  <Icon name="cube" />
                  <span>{t.exportGlb}</span>
                </button>

                <div className="pi3d-menu-divider" />
                <div className="pi3d-menu-section">{t.exportsTitle}</div>
                {record && record.exports.length > 0 ? (
                  <div className="pi3d-exports-list">
                    {[...record.exports].reverse().map((ex, idx) => (
                      <div key={`${ex.path}-${idx}`} className="pi3d-export-row">
                        <span className="pi3d-export-path" title={ex.path}>
                          {ex.path}
                        </span>
                        <button className="pi3d-mini-btn" style={{ width: 'auto', padding: '0 6px' }} onClick={() => void handleCopyPath(ex.path)}>
                          {copiedPath === ex.path ? t.copied : t.copyPath}
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div style={{ fontSize: 11, color: 'var(--text-subtle)', padding: '2px 4px' }}>{t.noExports}</div>
                )}
              </div>
            )}
          </div>

          <button
            className={`pi3d-btn pi3d-btn-icon ${inspectorOpen ? 'pi3d-btn-active' : ''}`}
            onClick={() => setInspectorOpen((v) => !v)}
            title={t.inspector}
            aria-label={t.inspector}
          >
            <Icon name="sliders" />
          </button>
        </div>
      </div>

      {/* Asset Loading Pill */}
      {loadingAssets.length > 0 && (
        <div className="pi3d-asset-loading-pill pi3d-glass" data-asset-loading="true">
          <span className="pi3d-loading-dot" />
          <span>
            {t.assetLoading} ({loadingAssets.length})
          </span>
        </div>
      )}

      {/* Top-Center Alert Stack: Conflict Candidate / Truncation Warnings / Asset Load Errors */}
      {(record?.pendingCandidate || showWarningBanner || showAssetErrorBanner) && (
        <div className="pi3d-alert-stack">
          {record?.pendingCandidate && (
            <div className="pi3d-candidate-banner" style={{ position: 'static', transform: 'none', maxWidth: '100%' }}>
              <div className="pi3d-candidate-info">
                <div className="pi3d-candidate-title">{t.candidateTitle}</div>
                <div className="pi3d-candidate-detail">
                  {record.pendingCandidate.note} ({record.pendingCandidate.conflicts.map((c) => c.targetId).join(', ')})
                </div>
              </div>
              <div className="pi3d-candidate-actions">
                <button className="pi3d-btn pi3d-btn-subtle" onClick={() => void handleResolveCandidate('keep_human')}>
                  {t.keepHuman}
                </button>
                <button className="pi3d-btn pi3d-btn-primary" onClick={() => void handleResolveCandidate('accept')}>
                  {t.applyProposal}
                </button>
              </div>
            </div>
          )}

          {showWarningBanner && record && (
            <div className="pi3d-warning-banner" data-warning-banner="true">
              <div className="pi3d-candidate-info">
                <div className="pi3d-candidate-title">{t.warningTitle}</div>
                <ul className="pi3d-asset-error-list">
                  {warnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </div>
              <button
                className="pi3d-mini-btn"
                onClick={() => setDismissedWarningRev(record.revision)}
                aria-label="Dismiss warning"
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          )}

          {showAssetErrorBanner && (
            <div className="pi3d-asset-error-banner" data-asset-error-banner="true">
              <div className="pi3d-candidate-info">
                <div className="pi3d-asset-error-title">{t.assetErrorTitle}</div>
                <ul className="pi3d-asset-error-list">
                  {errorAssets.map((item, idx) => (
                    <li key={`${item.path}-${idx}`}>
                      <code>{item.path}</code>: {item.error || 'load failed'}
                    </li>
                  ))}
                </ul>
              </div>
              <button
                className="pi3d-mini-btn"
                onClick={() => setDismissedAssetErrorKey(assetErrorKey)}
                aria-label="Dismiss asset error"
              >
                <Icon name="x" size={12} />
              </button>
            </div>
          )}
        </div>
      )}

      {/* Interactive 3D Axis View Gizmo (Blender / Spline style) */}
      <div className={`pi3d-view-gizmo pi3d-glass ${inspectorOpen ? 'shifted' : ''}`}>
        <svg className="pi3d-gizmo-svg" viewBox="-34 -34 68 68">
          <circle cx="0" cy="0" r="28" fill="rgba(128,128,128,0.08)" stroke="rgba(128,128,128,0.16)" strokeWidth="1" />
          {gizmoAxes.map((axis) => {
            const x = axis.vec[0] * 21;
            const y = -axis.vec[1] * 21;
            const front = axis.vec[2] >= -0.05;
            return (
              <g
                key={axis.label}
                className="pi3d-gizmo-node"
                onClick={() => engineRef.current?.setCameraView(axis.view)}
              >
                <line x1="0" y1="0" x2={x} y2={y} stroke={axis.color} strokeWidth={front ? 2 : 1.2} strokeOpacity={front ? 0.9 : 0.45} />
                <circle cx={x} cy={y} r={front ? 7.5 : 6} fill={axis.color} fillOpacity={front ? 0.96 : 0.55} />
                <text
                  x={x}
                  y={y + 3}
                  textAnchor="middle"
                  fill="#ffffff"
                  fontSize="8.5"
                  fontWeight="700"
                  style={{ pointerEvents: 'none' }}
                >
                  {axis.label}
                </text>
              </g>
            );
          })}
        </svg>
        <div className="pi3d-gizmo-views">
          <button className="pi3d-gizmo-view-btn" onClick={() => engineRef.current?.setCameraView('iso')}>
            {t.iso}
          </button>
          <button className="pi3d-gizmo-view-btn" onClick={() => engineRef.current?.focusObject(selectedId)} title={t.focusObject}>
            {t.fit}
          </button>
        </div>
      </div>

      {/* Collapsible Left Scene Outliner */}
      {outlinerOpen && scene && (
        <aside className="pi3d-outliner pi3d-glass">
          <div className="pi3d-panel-header">
            <span>{t.outliner}</span>
            <button className="pi3d-mini-btn" onClick={() => setOutlinerOpen(false)} aria-label="Close">
              <Icon name="x" size={13} />
            </button>
          </div>
          <div className="pi3d-panel-body">
            {scene.objects.length === 0 ? (
              <div className="pi3d-empty-outliner">{t.emptyOutliner}</div>
            ) : (
              outlinerRows.map(({ obj, depth, hasChildren }) => {
                const isSelected = obj.id === selectedId;
                const isLocked = scene.humanEdits.lockedObjectIds.includes(obj.id);
                const isModified = scene.humanEdits.modifiedObjectIds.includes(obj.id);
                const isHidden = obj.visible === false;
                const glbMeta = obj.type === 'glb' ? glbMetaMap[obj.id] ?? obj.glbMeta ?? null : null;
                const glbSubNodes = glbMeta?.subNodes ?? [];
                const isGlbExpanded = obj.type === 'glb' ? Boolean(expandedIds[obj.id]) : expandedIds[obj.id] !== false;
                return (
                  <div key={obj.id}>
                    <div
                      className={`pi3d-tree-item ${isSelected ? 'selected' : ''}`}
                      style={{ paddingLeft: 6 + depth * 14 }}
                      onClick={() => handleSelectObject(obj.id)}
                    >
                      {hasChildren ? (
                        <button
                          className={`pi3d-tree-expand ${isGlbExpanded ? 'expanded' : ''}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setExpandedIds((prev) => ({ ...prev, [obj.id]: !isGlbExpanded }));
                          }}
                          aria-label="Toggle children"
                        >
                          <Icon name="chevron-right" size={11} />
                        </button>
                      ) : (
                        <span style={{ width: 16, flexShrink: 0 }} />
                      )}
                      <Icon name="cube" size={13} />
                      <span className="pi3d-tree-name" style={{ opacity: isHidden ? 0.45 : 1 }}>
                        {obj.name || obj.id}
                      </span>
                      {isLocked && <span className="pi3d-tag pi3d-tag-lock">{t.lockedBadge}</span>}
                      {!isLocked && isModified && <span className="pi3d-tag pi3d-tag-human">{t.humanBadge}</span>}
                      <div className="pi3d-tree-actions" onClick={(e) => e.stopPropagation()}>
                        <button className="pi3d-mini-btn" onClick={() => handleToggleObjectVisible(obj.id)} title="Visibility">
                          <Icon name={isHidden ? 'eye-off' : 'eye'} size={12} />
                        </button>
                        <button
                          className={`pi3d-mini-btn ${isLocked ? 'locked' : ''}`}
                          onClick={() => handleToggleObjectLock(obj.id)}
                          title={isLocked ? t.unlockObject : t.lockObject}
                        >
                          <Icon name={isLocked ? 'lock' : 'unlock'} size={12} />
                        </button>
                        <button
                          className="pi3d-mini-btn danger"
                          onClick={() => handleDeleteObject(obj.id)}
                          title={t.deleteObject}
                        >
                          <Icon name="trash" size={12} />
                        </button>
                      </div>
                    </div>
                    {obj.type === 'glb' && isGlbExpanded && glbSubNodes.length > 0 && (
                      <div>
                        {glbSubNodes.map((sub) => {
                          const subPath = `${obj.id}::${sub.name}`;
                          const subSelected = selectedId === subPath;
                          const subHidden = obj.subNodeOverrides?.[sub.name]?.visible === false;
                          return (
                            <div
                              key={subPath}
                              className={`pi3d-tree-item pi3d-tree-subnode ${subSelected ? 'selected' : ''}`}
                              style={{ paddingLeft: 26 + depth * 14 }}
                              onClick={() => handleSelectObject(subPath)}
                            >
                              <span className="pi3d-tree-name" style={{ opacity: subHidden ? 0.45 : 1 }}>
                                {sub.name}
                              </span>
                              <span className="pi3d-tree-type">{sub.isMesh ? 'mesh' : 'node'}</span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
          <div className="pi3d-panel-footer">
            <button className="pi3d-btn pi3d-btn-subtle" style={{ flex: 1 }} onClick={() => handleAddPrimitive('box')}>
              <Icon name="plus" size={12} />
              <span>{t.add}</span>
            </button>
            <button className="pi3d-btn pi3d-btn-subtle" style={{ flex: 1 }} onClick={() => fileInputRef.current?.click()}>
              <Icon name="upload" size={12} />
              <span>{t.importModel}</span>
            </button>
          </div>
        </aside>
      )}

      {/* Contextual Right Inspector */}
      {inspectorOpen && scene && (
        <aside className="pi3d-inspector pi3d-glass">
          <div className="pi3d-panel-header">
            <span>
              {selectedObject && selectedSubNodeName
                ? t.subNodeSettings
                : selectedObject
                  ? t.objectSettings
                  : t.stageSettings}
            </span>
            <button className="pi3d-mini-btn" onClick={() => setInspectorOpen(false)} aria-label="Close">
              <Icon name="x" size={13} />
            </button>
          </div>

          <div className="pi3d-panel-body">
            {selectedObject && selectedSubNodeName && selectedSubOverride ? (
              <>
                <div className="pi3d-section">
                  <button className="pi3d-breadcrumb" onClick={() => handleSelectObject(selectedObject.id)}>
                    ← {t.backToModel} ({selectedObject.name || selectedObject.id})
                  </button>
                  <div className="pi3d-field-label">
                    <span style={{ fontWeight: 600, color: 'var(--text)' }}>{selectedSubNodeName}</span>
                    <span className="pi3d-tree-type">GLB PART</span>
                  </div>
                  <label className="pi3d-toggle-row">
                    <span>{t.subNodeVisible}</span>
                    <input
                      type="checkbox"
                      checked={selectedSubOverride.visible !== false}
                      onChange={(e) =>
                        handleUpdateSelectedSubNode((prev) => ({ ...prev, visible: e.target.checked }))
                      }
                    />
                  </label>
                </div>

                {/* Sub-node local delta XYZ */}
                <div className="pi3d-section">
                  {(
                    [
                      ['position', t.subNodePosOffset, 0.1, [0, 0, 0] as Vec3],
                      ['rotation', t.subNodeRotOffset, 0.1, [0, 0, 0] as Vec3],
                      ['scale', t.subNodeScaleMult, 0.1, [1, 1, 1] as Vec3],
                    ] as const
                  ).map(([prop, label, step, fallback]) => {
                    const curVec = selectedSubOverride[prop] ?? fallback;
                    return (
                      <div key={prop} className="pi3d-vec-row">
                        <span className="pi3d-field-label">{label}</span>
                        <div className="pi3d-vec3">
                          {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                            <label key={axis} className="pi3d-num-field">
                              <span className={`pi3d-axis-dot pi3d-axis-${axis.toLowerCase()}`}>{axis}</span>
                              <input
                                type="number"
                                step={step}
                                value={formatNum(curVec[idx]!)}
                                onChange={(e) => {
                                  const val = Number(e.target.value);
                                  if (!Number.isFinite(val)) return;
                                  handleUpdateSelectedSubNode((prev) => {
                                    const next: Vec3 = [...(prev[prop] ?? fallback)] as Vec3;
                                    next[idx] = val;
                                    return { ...prev, [prop]: next };
                                  });
                                }}
                              />
                            </label>
                          ))}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="pi3d-section">
                  <span className="pi3d-field-label">{t.color}</span>
                  <div className="pi3d-swatches">
                    <input
                      type="color"
                      className="pi3d-color-input"
                      value={selectedSubOverride.color ?? '#ffffff'}
                      onChange={(e) =>
                        handleUpdateSelectedSubNode((prev) => ({ ...prev, color: e.target.value }))
                      }
                    />
                    {COLOR_SWATCHES.map((hex) => (
                      <button
                        key={hex}
                        className="pi3d-swatch"
                        style={{ background: hex }}
                        onClick={() => handleUpdateSelectedSubNode((prev) => ({ ...prev, color: hex }))}
                        aria-label={hex}
                      />
                    ))}
                  </div>
                </div>

                {relatedInteractions.length > 0 && (
                  <div className="pi3d-section">
                    <span className="pi3d-field-label">{t.interactionsSection}</span>
                    <div className="pi3d-subnode-chips">
                      {relatedInteractions.map((it) => (
                        <button
                          key={it.id}
                          className={`pi3d-interact-chip ${it.active ? 'active' : ''}`}
                          onClick={() => engineRef.current?.triggerInteraction(it.id)}
                        >
                          <span className="pi3d-interact-dot" />
                          <span>{it.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    className="pi3d-btn pi3d-btn-subtle"
                    style={{ flex: 1 }}
                    onClick={() => engineRef.current?.focusObject(`${selectedObject.id}::${selectedSubNodeName}`)}
                  >
                    <span>{t.focusObject}</span>
                  </button>
                  <button
                    className="pi3d-btn pi3d-btn-subtle"
                    style={{ flex: 1 }}
                    onClick={() => handleResetSubNode(selectedObject.id, selectedSubNodeName)}
                  >
                    <span>{t.subNodeReset}</span>
                  </button>
                </div>
              </>
            ) : selectedObject ? (
              <>
                <div className="pi3d-section">
                  <div className="pi3d-field-label">
                    <span>{t.nameLabel}</span>
                    <span className="pi3d-tree-type">{selectedObject.type}</span>
                  </div>
                  <input
                    className="pi3d-input"
                    value={selectedObject.name ?? selectedObject.id}
                    onChange={(e) => handleUpdateSelectedObject((o) => ({ ...o, name: e.target.value }))}
                  />
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      className={`pi3d-btn ${scene.humanEdits.lockedObjectIds.includes(selectedObject.id) ? 'pi3d-btn-locked' : 'pi3d-btn-subtle'}`}
                      style={{ flex: 1 }}
                      onClick={() => handleToggleObjectLock(selectedObject.id)}
                    >
                      <Icon name={scene.humanEdits.lockedObjectIds.includes(selectedObject.id) ? 'lock' : 'unlock'} size={12} />
                      <span>{scene.humanEdits.lockedObjectIds.includes(selectedObject.id) ? t.unlockObject : t.lockObject}</span>
                    </button>
                  </div>
                </div>

                {/* Transform XYZ */}
                <div className="pi3d-section">
                  {(
                    [
                      ['position', t.position, 0.1],
                      ['rotation', t.rotation, 0.1],
                      ['scale', t.scaleLabel, 0.1],
                    ] as const
                  ).map(([prop, label, step]) => (
                    <div key={prop} className="pi3d-vec-row">
                      <span className="pi3d-field-label">{label}</span>
                      <div className="pi3d-vec3">
                        {(['X', 'Y', 'Z'] as const).map((axis, idx) => (
                          <label key={axis} className="pi3d-num-field">
                            <span className={`pi3d-axis-dot pi3d-axis-${axis.toLowerCase()}`}>{axis}</span>
                            <input
                              type="number"
                              step={step}
                              value={formatNum(selectedObject[prop][idx]!)}
                              onChange={(e) => {
                                const val = Number(e.target.value);
                                if (!Number.isFinite(val)) return;
                                handleUpdateSelectedObject((o) => {
                                  const next: Vec3 = [...o[prop]] as Vec3;
                                  next[idx] = val;
                                  return { ...o, [prop]: next };
                                });
                              }}
                            />
                          </label>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>

                {/* GLB path, embedded animations & sub-parts */}
                {selectedObject.type === 'glb' && (
                  <>
                    <div className="pi3d-section">
                      <span className="pi3d-field-label">{t.modelAsset}</span>
                      <div className="pi3d-export-path">{selectedObject.geometry?.assetPath || '—'}</div>
                    </div>

                    {selectedGlbMeta && selectedGlbMeta.animations.length > 0 && (
                      <div className="pi3d-section">
                        <div className="pi3d-section-title">
                          <span>{t.glbAnimTitle}</span>
                          <span>{selectedGlbMeta.animations.length}</span>
                        </div>
                        <select
                          className="pi3d-select"
                          value={
                            selectedObject.glbAnimation?.enabled === false
                              ? ''
                              : selectedObject.glbAnimation?.clip ?? ''
                          }
                          onChange={(e) => {
                            const val = e.target.value;
                            handleUpdateSelectedObject((o) => ({
                              ...o,
                              glbAnimation: val
                                ? {
                                    clip: val,
                                    speed: o.glbAnimation?.speed ?? 1,
                                    loop: o.glbAnimation?.loop ?? true,
                                    startOffset: o.glbAnimation?.startOffset ?? 0,
                                    enabled: true,
                                  }
                                : { ...(o.glbAnimation ?? {}), clip: null, enabled: false },
                            }));
                          }}
                        >
                          <option value="">{t.glbAnimNone}</option>
                          {selectedGlbMeta.animations.map((a) => (
                            <option key={a.name} value={a.name}>
                              {a.name} ({a.duration.toFixed(1)}s)
                            </option>
                          ))}
                        </select>

                        {selectedObject.glbAnimation?.clip && selectedObject.glbAnimation.enabled !== false && (
                          <>
                            <div className="pi3d-slider-row">
                              <span className="pi3d-field-label">
                                <span>{t.glbAnimSpeed}</span>
                                <span>{formatNum(selectedObject.glbAnimation.speed ?? 1)}x</span>
                              </span>
                              <input
                                type="range"
                                min={0.2}
                                max={3}
                                step={0.1}
                                value={selectedObject.glbAnimation.speed ?? 1}
                                onChange={(e) =>
                                  handleUpdateSelectedObject((o) => ({
                                    ...o,
                                    glbAnimation: {
                                      ...(o.glbAnimation ?? { clip: '*', enabled: true }),
                                      speed: Number(e.target.value),
                                    },
                                  }))
                                }
                              />
                            </div>
                            <label className="pi3d-toggle-row">
                              <span>{t.glbAnimLoop}</span>
                              <input
                                type="checkbox"
                                checked={selectedObject.glbAnimation.loop !== false}
                                onChange={(e) =>
                                  handleUpdateSelectedObject((o) => ({
                                    ...o,
                                    glbAnimation: {
                                      ...(o.glbAnimation ?? { clip: '*', enabled: true }),
                                      loop: e.target.checked,
                                    },
                                  }))
                                }
                              />
                            </label>
                          </>
                        )}
                      </div>
                    )}

                    {selectedGlbMeta && selectedGlbMeta.subNodes.length > 0 && (
                      <div className="pi3d-section">
                        <div className="pi3d-section-title">
                          <span>{t.glbSubNodesTitle}</span>
                          <span>{selectedGlbMeta.subNodes.length}</span>
                        </div>
                        <div style={{ fontSize: 10, color: 'var(--text-subtle)', lineHeight: 1.4 }}>
                          {t.glbSubNodeHint}
                        </div>
                        <div className="pi3d-subnode-chips">
                          {selectedGlbMeta.subNodes.slice(0, 28).map((sub) => (
                            <button
                              key={sub.name}
                              className="pi3d-chip"
                              onClick={() => handleSelectObject(`${selectedObject.id}::${sub.name}`)}
                            >
                              {sub.name}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}
                  </>
                )}

                {relatedInteractions.length > 0 && (
                  <div className="pi3d-section">
                    <span className="pi3d-field-label">{t.interactionsSection}</span>
                    <div className="pi3d-subnode-chips">
                      {relatedInteractions.map((it) => (
                        <button
                          key={it.id}
                          className={`pi3d-interact-chip ${it.active ? 'active' : ''}`}
                          onClick={() => engineRef.current?.triggerInteraction(it.id)}
                        >
                          <span className="pi3d-interact-dot" />
                          <span>{it.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {/* PhotoPlate image source & lighting mode */}
                {selectedObject.type === 'photoPlate' && (
                  <div className="pi3d-section">
                    <span className="pi3d-field-label">{t.plateImageSrc}</span>
                    <input
                      className="pi3d-input"
                      placeholder="scenes/plate.png or data:image/..."
                      value={selectedObject.geometry?.imageSrc ?? ''}
                      onChange={(e) =>
                        handleUpdateSelectedObject((o) => ({
                          ...o,
                          geometry: { ...(o.geometry ?? {}), imageSrc: e.target.value.trim() || undefined },
                        }))
                      }
                    />
                    <label className="pi3d-check-row" style={{ marginTop: 6 }}>
                      <input
                        type="checkbox"
                        checked={selectedObject.geometry?.unlit !== false}
                        onChange={(e) =>
                          handleUpdateSelectedObject((o) => ({
                            ...o,
                            geometry: { ...(o.geometry ?? {}), unlit: e.target.checked },
                          }))
                        }
                      />
                      <span>{t.plateUnlit}</span>
                    </label>
                  </div>
                )}

                {/* Badge text fields */}
                {selectedObject.type === 'badge' && (
                  <div className="pi3d-section">
                    <span className="pi3d-field-label">{t.badgeText}</span>
                    <input
                      className="pi3d-input"
                      value={selectedObject.geometry?.text ?? ''}
                      onChange={(e) =>
                        handleUpdateSelectedObject((o) => ({
                          ...o,
                          geometry: { ...(o.geometry ?? {}), text: e.target.value },
                        }))
                      }
                    />
                    <span className="pi3d-field-label">{t.badgeSubtext}</span>
                    <input
                      className="pi3d-input"
                      value={selectedObject.geometry?.subtext ?? ''}
                      onChange={(e) =>
                        handleUpdateSelectedObject((o) => ({
                          ...o,
                          geometry: { ...(o.geometry ?? {}), subtext: e.target.value },
                        }))
                      }
                    />
                  </div>
                )}

                {/* Material for standard meshes */}
                {selectedObject.type !== 'glb' && selectedObject.type !== 'group' && selectedObject.type !== 'badge' && (
                  <div className="pi3d-section">
                    <div className="pi3d-section-title">
                      <span>{t.material}</span>
                    </div>
                    <div className="pi3d-swatches">
                      <input
                        type="color"
                        className="pi3d-color-input"
                        value={selectedObject.material?.color ?? '#6366f1'}
                        onChange={(e) =>
                          handleUpdateSelectedObject((o) => ({
                            ...o,
                            material: { ...(o.material ?? {}), color: e.target.value },
                          }))
                        }
                      />
                      {COLOR_SWATCHES.map((hex) => (
                        <button
                          key={hex}
                          className="pi3d-swatch"
                          style={{ background: hex }}
                          onClick={() =>
                            handleUpdateSelectedObject((o) => ({
                              ...o,
                              material: { ...(o.material ?? {}), color: hex },
                            }))
                          }
                          aria-label={hex}
                        />
                      ))}
                    </div>
                    <div className="pi3d-slider-row">
                      <span className="pi3d-field-label">
                        <span>{t.metalness}</span>
                        <span>{formatNum(selectedObject.material?.metalness ?? 0.25)}</span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={selectedObject.material?.metalness ?? 0.25}
                        onChange={(e) =>
                          handleUpdateSelectedObject((o) => ({
                            ...o,
                            material: { ...(o.material ?? {}), metalness: Number(e.target.value) },
                          }))
                        }
                      />
                    </div>
                    <div className="pi3d-slider-row">
                      <span className="pi3d-field-label">
                        <span>{t.roughness}</span>
                        <span>{formatNum(selectedObject.material?.roughness ?? 0.35)}</span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={selectedObject.material?.roughness ?? 0.35}
                        onChange={(e) =>
                          handleUpdateSelectedObject((o) => ({
                            ...o,
                            material: { ...(o.material ?? {}), roughness: Number(e.target.value) },
                          }))
                        }
                      />
                    </div>
                    <div className="pi3d-slider-row">
                      <span className="pi3d-field-label">
                        <span>{t.opacity}</span>
                        <span>{formatNum(selectedObject.material?.opacity ?? 1)}</span>
                      </span>
                      <input
                        type="range"
                        min={0.1}
                        max={1}
                        step={0.05}
                        value={selectedObject.material?.opacity ?? 1}
                        onChange={(e) =>
                          handleUpdateSelectedObject((o) => ({
                            ...o,
                            material: { ...(o.material ?? {}), opacity: Number(e.target.value) },
                          }))
                        }
                      />
                    </div>
                    <div className="pi3d-slider-row">
                      <span className="pi3d-field-label">
                        <span>{t.clearcoat}</span>
                        <span>{formatNum(selectedObject.material?.clearcoat ?? 0)}</span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={selectedObject.material?.clearcoat ?? 0}
                        onChange={(e) =>
                          handleUpdateSelectedObject((o) => ({
                            ...o,
                            material: { ...(o.material ?? {}), clearcoat: Number(e.target.value) },
                          }))
                        }
                      />
                    </div>
                    <div className="pi3d-slider-row">
                      <span className="pi3d-field-label">
                        <span>{t.transmission}</span>
                        <span>{formatNum(selectedObject.material?.transmission ?? 0)}</span>
                      </span>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        value={selectedObject.material?.transmission ?? 0}
                        onChange={(e) =>
                          handleUpdateSelectedObject((o) => ({
                            ...o,
                            material: { ...(o.material ?? {}), transmission: Number(e.target.value) },
                          }))
                        }
                      />
                    </div>
                    {((selectedObject.material?.opacity ?? 1) < 1 || (selectedObject.material?.transmission ?? 0) > 0) && (
                      <label className="pi3d-toggle-row">
                        <span>{t.depthWrite}</span>
                        <input
                          type="checkbox"
                          checked={selectedObject.material?.depthWrite === true}
                          onChange={(e) =>
                            handleUpdateSelectedObject((o) => ({
                              ...o,
                              material: { ...(o.material ?? {}), depthWrite: e.target.checked },
                            }))
                          }
                        />
                      </label>
                    )}
                  </div>
                )}

                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    className="pi3d-btn pi3d-btn-subtle"
                    style={{ flex: 1 }}
                    onClick={() => engineRef.current?.focusObject(selectedObject.id)}
                  >
                    <span>{t.focusObject}</span>
                  </button>
                  <button
                    className="pi3d-btn pi3d-btn-subtle pi3d-btn-danger"
                    style={{ flex: 1 }}
                    onClick={() => handleDeleteObject(selectedObject.id)}
                  >
                    <Icon name="trash" size={12} />
                    <span>{t.deleteObject}</span>
                  </button>
                </div>
              </>
            ) : (
              <>
                <div className="pi3d-section">
                  <span className="pi3d-field-label">{t.envPreset}</span>
                  <div className="pi3d-preset-chips">
                    {(['studio', 'sunset', 'night', 'minimal', 'dawn'] as EnvironmentPreset[]).map((preset) => (
                      <button
                        key={preset}
                        className={`pi3d-chip ${scene.environment.preset === preset ? 'active' : ''}`}
                        onClick={() =>
                          handleUpdateStage((s) => ({
                            ...s,
                            environment: { ...s.environment, preset },
                          }))
                        }
                      >
                        {preset}
                      </button>
                    ))}
                  </div>
                  <span className="pi3d-field-label">{t.toneMapping}</span>
                  <div className="pi3d-preset-chips">
                    {(['aces', 'agx', 'neutral', 'none'] as ToneMappingMode[]).map((mode) => (
                      <button
                        key={mode}
                        className={`pi3d-chip ${(scene.environment.toneMapping ?? 'aces') === mode ? 'active' : ''}`}
                        data-tone-mapping={mode}
                        onClick={() =>
                          handleUpdateStage((s) => ({
                            ...s,
                            environment: { ...s.environment, toneMapping: mode },
                          }))
                        }
                      >
                        {mode}
                      </button>
                    ))}
                  </div>
                  <span className="pi3d-field-label">{t.renderQuality}</span>
                  <div className="pi3d-preset-chips">
                    {(['draft', 'studio', 'cinema'] as RenderQualityPreset[]).map((qualityPreset) => (
                      <button
                        key={qualityPreset}
                        className={`pi3d-chip ${(scene.render?.qualityPreset ?? 'draft') === qualityPreset ? 'active' : ''}`}
                        data-quality-preset={qualityPreset}
                        onClick={() =>
                          handleUpdateStage((s) => ({
                            ...s,
                            render: { ...(s.render ?? {}), qualityPreset },
                          }))
                        }
                      >
                        {qualityPreset}
                      </button>
                    ))}
                  </div>
                  {(scene.render?.qualityPreset === 'studio' || scene.render?.qualityPreset === 'cinema') && (
                    <>
                      <label className="pi3d-toggle-row">
                        <span>{t.contactAo}</span>
                        <input
                          type="checkbox"
                          checked={
                            scene.render.qualityPreset === 'cinema'
                              ? scene.render.ao?.enabled !== false
                              : scene.render.ao?.enabled === true
                          }
                          onChange={(e) =>
                            handleUpdateStage((s) => ({
                              ...s,
                              render: {
                                ...(s.render ?? {}),
                                ao: { ...(s.render?.ao ?? {}), enabled: e.target.checked },
                              },
                            }))
                          }
                        />
                      </label>
                      {scene.render.qualityPreset === 'cinema' && (
                        <>
                          <label className="pi3d-toggle-row">
                            <span>{t.bloom}</span>
                            <input
                              type="checkbox"
                              checked={scene.render.bloom?.enabled === true}
                              onChange={(e) =>
                                handleUpdateStage((s) => ({
                                  ...s,
                                  render: {
                                    ...(s.render ?? {}),
                                    bloom: { ...(s.render?.bloom ?? {}), enabled: e.target.checked },
                                  },
                                }))
                              }
                            />
                          </label>
                          <label className="pi3d-toggle-row">
                            <span>{t.dof}</span>
                            <input
                              type="checkbox"
                              checked={scene.render.dof?.enabled === true}
                              onChange={(e) =>
                                handleUpdateStage((s) => ({
                                  ...s,
                                  render: {
                                    ...(s.render ?? {}),
                                    dof: { ...(s.render?.dof ?? {}), enabled: e.target.checked },
                                  },
                                }))
                              }
                            />
                          </label>
                        </>
                      )}
                      <div className="pi3d-slider-row">
                        <span className="pi3d-field-label">
                          <span>{t.vignette}</span>
                          <span>{formatNum(scene.render.grade?.vignette ?? 0)}</span>
                        </span>
                        <input
                          type="range"
                          min={0}
                          max={0.8}
                          step={0.05}
                          value={scene.render.grade?.vignette ?? 0}
                          onChange={(e) =>
                            handleUpdateStage((s) => ({
                              ...s,
                              render: {
                                ...(s.render ?? {}),
                                grade: { ...(s.render?.grade ?? {}), vignette: Number(e.target.value) },
                              },
                            }))
                          }
                        />
                      </div>
                    </>
                  )}
                </div>

                <div className="pi3d-section">
                  <div className="pi3d-field-label">
                    <span>{t.background}</span>
                    <button
                      className={`pi3d-chip ${scene.background === 'auto' ? 'active' : ''}`}
                      onClick={() =>
                        handleUpdateStage((s) => ({
                          ...s,
                          background: 'auto',
                          environment: { ...s.environment, fog: null },
                        }))
                      }
                    >
                      {t.followTheme}
                    </button>
                  </div>
                  <div className="pi3d-swatches">
                    <input
                      type="color"
                      className="pi3d-color-input"
                      value={
                        scene.background === 'transparent' || scene.background === 'auto'
                          ? theme === 'light'
                            ? '#f9fafb'
                            : '#151517'
                          : scene.background
                      }
                      onChange={(e) =>
                        handleUpdateStage((s) => ({
                          ...s,
                          background: e.target.value,
                          environment: {
                            ...s.environment,
                            fog: s.environment.fog ? { ...s.environment.fog, color: e.target.value } : null,
                          },
                        }))
                      }
                    />
                    {BG_SWATCHES.map((hex) => (
                      <button
                        key={hex}
                        className="pi3d-swatch"
                        style={{ background: hex }}
                        onClick={() =>
                          handleUpdateStage((s) => ({
                            ...s,
                            background: hex,
                            environment: {
                              ...s.environment,
                              fog: s.environment.fog ? { ...s.environment.fog, color: hex } : null,
                            },
                          }))
                        }
                        aria-label={hex}
                      />
                    ))}
                  </div>
                  <label className="pi3d-toggle-row">
                    <span>{t.showGrid}</span>
                    <input
                      type="checkbox"
                      checked={scene.environment.grid}
                      onChange={(e) =>
                        handleUpdateStage((s) => ({
                          ...s,
                          environment: { ...s.environment, grid: e.target.checked },
                        }))
                      }
                    />
                  </label>
                  <label className="pi3d-toggle-row">
                    <span>{t.showFloor}</span>
                    <input
                      type="checkbox"
                      checked={scene.environment.floor.enabled}
                      onChange={(e) =>
                        handleUpdateStage((s) => ({
                          ...s,
                          environment: {
                            ...s.environment,
                            floor: { ...s.environment.floor, enabled: e.target.checked },
                          },
                        }))
                      }
                    />
                  </label>
                </div>

                <div className="pi3d-section">
                  <div className="pi3d-section-title">
                    <span>{t.cameraPose}</span>
                    <span>FOV {Math.round(scene.camera.fov)}°</span>
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
                    pos [{scene.camera.position.map(formatNum).join(', ')}]
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      className={`pi3d-btn ${cameraLocked ? 'pi3d-btn-locked' : 'pi3d-btn-subtle'}`}
                      style={{ flex: 1 }}
                      onClick={handleToggleCameraLock}
                    >
                      <Icon name={cameraLocked ? 'lock' : 'unlock'} size={12} />
                      <span>{cameraLocked ? t.unlockCam : t.lockCam}</span>
                    </button>
                    <button className="pi3d-btn pi3d-btn-subtle" onClick={() => engineRef.current?.setCameraView('reset')}>
                      {t.resetView}
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        </aside>
      )}

      {/* Collapsible Timeline */}
      {!timelineExpanded ? (
        <div className="pi3d-timeline-dock pi3d-glass">
          <button
            className="pi3d-btn pi3d-btn-icon"
            onClick={() => {
              const next = !playing;
              setPlaying(next);
              engineRef.current?.setPlaying(next);
            }}
            title={playing ? t.pause : t.play}
            aria-label={playing ? t.pause : t.play}
          >
            <Icon name={playing ? 'pause' : 'play'} size={12} />
          </button>
          <span className="pi3d-time-readout" style={{ minWidth: 56 }}>
            {currentTime.toFixed(1)}s / {duration.toFixed(0)}s
          </span>
          <button className="pi3d-btn" onClick={() => setTimelineExpanded(true)}>
            <span>{t.timeline}</span>
          </button>
        </div>
      ) : (
        <div className="pi3d-timeline-expanded pi3d-glass">
          <button
            className="pi3d-btn pi3d-btn-icon"
            onClick={() => {
              const next = !playing;
              setPlaying(next);
              engineRef.current?.setPlaying(next);
            }}
            title={playing ? t.pause : t.play}
          >
            <Icon name={playing ? 'pause' : 'play'} size={13} />
          </button>
          <button
            className="pi3d-btn"
            onClick={() => {
              setCurrentTime(0);
              engineRef.current?.setTime(0, true);
            }}
          >
            {t.resetTime}
          </button>
          <input
            type="range"
            className="pi3d-timeline-slider"
            min={0}
            max={duration}
            step={0.05}
            value={Math.min(duration, currentTime)}
            onChange={(e) => {
              const val = Number(e.target.value);
              setPlaying(false);
              engineRef.current?.setPlaying(false);
              setCurrentTime(val);
              engineRef.current?.setTime(val, true);
            }}
          />
          <span className="pi3d-time-readout">
            {currentTime.toFixed(2)}s / {duration.toFixed(1)}s
          </span>
          <button className="pi3d-mini-btn" onClick={() => setTimelineExpanded(false)} aria-label="Collapse">
            <Icon name="x" size={13} />
          </button>
        </div>
      )}

      {/* Interactive Triggers Dock (shown whenever the scene defines interactions) */}
      {interactions.length > 0 && (
        <div
          className={`pi3d-interact-dock pi3d-glass ${outlinerOpen ? 'shifted' : ''}`}
          data-interact-dock="true"
        >
          {interactions.map((it) => (
            <button
              key={it.id}
              className={`pi3d-interact-chip ${it.active ? 'active' : ''}`}
              onClick={() => engineRef.current?.triggerInteraction(it.id)}
              data-interaction-id={it.id}
              data-active={it.active ? 'true' : 'false'}
            >
              <span className="pi3d-interact-dot" />
              <span>{it.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* Hover Tooltip in Interact Mode */}
      {interactMode && hoverTip && (
        <div className="pi3d-hover-tip" style={{ left: hoverTip.x, top: hoverTip.y }}>
          {t.interactClickHint}
          {hoverTip.label} ({hoverTip.active ? t.interactOn : t.interactOff})
        </div>
      )}

      {/* Toast Notification */}
      {(statusMessage || errorMessage) && (
        <div className={`pi3d-toast ${errorMessage ? 'pi3d-toast-error' : ''} ${interactions.length > 0 ? 'above-dock' : ''}`}>
          <span>{errorMessage || statusMessage}</span>
          <button
            className="pi3d-mini-btn"
            onClick={() => {
              setStatusMessage(null);
              setErrorMessage(null);
            }}
          >
            <Icon name="x" size={12} />
          </button>
        </div>
      )}

      {/* Drag & Drop Model Overlay */}
      {isDragOver && (
        <div className="pi3d-drop-overlay">
          <Icon name="upload" size={30} />
          <div className="pi3d-drop-title">{t.dropTitle}</div>
          <div className="pi3d-drop-sub">{t.dropSub}</div>
        </div>
      )}

      {/* Busy / Export Progress Overlay */}
      {busyOverlay && (
        <div className="pi3d-export-overlay">
          <div className="pi3d-export-card">
            <div style={{ fontWeight: 600 }}>{busyOverlay.label}</div>
            <div className="pi3d-progress-bar">
              <div className="pi3d-progress-fill" style={{ width: `${Math.round(busyOverlay.ratio * 100)}%` }} />
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', textAlign: 'right' }}>
              {Math.round(busyOverlay.ratio * 100)}%
            </div>
          </div>
        </div>
      )}

      {/* Open Workspace .pi3d Dialog */}
      {showOpenDialog && (
        <div className="pi3d-modal-backdrop" onClick={() => setShowOpenDialog(false)}>
          <div className="pi3d-modal" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontWeight: 600 }}>{t.openPi3d}</div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t.openPathPrompt}</div>
            <input
              className="pi3d-input"
              value={openPath}
              onChange={(e) => setOpenPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleOpenFile();
              }}
              autoFocus
            />
            <div className="pi3d-modal-actions">
              <button className="pi3d-btn pi3d-btn-subtle" onClick={() => setShowOpenDialog(false)}>
                {t.cancel}
              </button>
              <button className="pi3d-btn pi3d-btn-primary" onClick={() => void handleOpenFile()}>
                {t.confirm}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
