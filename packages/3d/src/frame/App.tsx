/**
 * Interactive 3D Stage UI for `@chengzhiyi/pi-3d`.
 * Supports workspace & editor panel mounts, mouse camera/Gizmo editing, lock-against-overwrite
 * protection, Agent conflict candidate review, HD PNG export, and deterministic video export for pi-video.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HostedViewMount } from '@chengzhiyi/pi-web-protocol';
import { setCameraLock, setObjectLock } from '../contract/merge.ts';
import {
  createStarterScene,
  type EnvironmentPreset,
  type Scene3DDocument,
  type Scene3DRecord,
  type Scene3DSummary,
  type StarterPresetId,
  type Vec3,
} from '../contract/types.ts';
import {
  downloadBlob,
  hostState,
  invokeAction,
  isHosted,
  lifecycle,
  notifyHost,
  setHostFlags,
  subscribeHost,
} from './host.ts';
import { Stage3DEngine, type GizmoMode } from './stage-engine.ts';
import './frame.css';

const COPY = {
  zh: {
    brand: '3D Stage',
    newScene: '新建舞台',
    savePi3d: '保存 .pi3d',
    openPi3d: '打开 .pi3d',
    move: '移动 (W)',
    rotate: '旋转 (E)',
    scale: '缩放 (R)',
    lockCam: '锁定机位',
    unlockCam: '机位已锁',
    exportPng: '导出高清图',
    exportVideo: '导出视频 (pi-video)',
    exportGlb: '导出 GLB',
    inspector: '属性面板',
    camera: '主相机机位',
    objects: '场景物体',
    stage: '舞台与导出',
    lockedBadge: '已锁',
    humanBadge: '手调',
    play: '播放',
    pause: '暂停',
    resetTime: '归零',
    candidateTitle: 'Agent 提出了修改建议，已自动保护你的手调/锁定项',
    keepHuman: '仅保留我的手调',
    applyProposal: '应用 Agent 建议',
    hint: '左键旋转机位 · 右键平移 · 滚轮缩放 · 点击物体拖 Gizmo 摆位',
    exportingVideo: '正在逐帧渲染 3D 视频（零掉帧）...',
    exportingPng: '正在渲染高清图...',
    emptyTitle: '选择一个模板或让 Agent 搭建 3D 舞台',
    presetHero: '产品发布展台',
    presetArch: '3D 立体架构层',
    presetKinetic: '动态悬浮展卡',
    transparentPng: '透明背景 PNG',
    uhd4k: '4K 超清 (3840×2160)',
    videoRes1080: '1080p 视频',
    videoRes720: '720p 快速',
    savedToWorkspace: '已保存到工作区：',
    videoReadyHint: '已在工作区生成视频片段，可直接在对话中让 Agent 接入 pi-video 合成成片：',
    lockObject: '锁定摆位（防 Agent 覆盖）',
    unlockObject: '解锁摆位',
    position: '位置 Position',
    rotation: '旋转 Rotation (rad)',
    scaleLabel: '缩放 Scale',
    color: '颜色',
    metalness: '金属度',
    roughness: '粗糙度',
    badgeText: '卡片标题',
    badgeSubtext: '卡片副标题',
    envPreset: '光影预设',
    showGrid: '显示网格',
    showFloor: '显示舞台地面',
    background: '背景色',
    exportsTitle: '工作区导出记录（供 pi-video 使用）',
    noExports: '尚未导出高清图或视频片段',
    copyPath: '复制路径',
    copied: '已复制',
    openPathPrompt: '输入工作区 .pi3d 路径（例如 scenes/hero.pi3d）',
    cancel: '取消',
    confirm: '确认',
  },
  en: {
    brand: '3D Stage',
    newScene: 'New Stage',
    savePi3d: 'Save .pi3d',
    openPi3d: 'Open .pi3d',
    move: 'Move (W)',
    rotate: 'Rotate (E)',
    scale: 'Scale (R)',
    lockCam: 'Lock Camera',
    unlockCam: 'Cam Locked',
    exportPng: 'Export HD PNG',
    exportVideo: 'Export Video (pi-video)',
    exportGlb: 'Export GLB',
    inspector: 'Inspector',
    camera: 'Camera Pose',
    objects: 'Scene Objects',
    stage: 'Stage & Exports',
    lockedBadge: 'Locked',
    humanBadge: 'Edited',
    play: 'Play',
    pause: 'Pause',
    resetTime: 'Reset',
    candidateTitle: 'Agent proposed changes — your locked/manual edits were protected',
    keepHuman: 'Keep My Edits',
    applyProposal: 'Apply Proposal',
    hint: 'Left-drag orbit · Right-drag pan · Scroll zoom · Click object to drag Gizmo',
    exportingVideo: 'Rendering deterministic 3D video frames...',
    exportingPng: 'Rendering HD PNG...',
    emptyTitle: 'Pick a starter stage or ask the Agent to build a 3D scene',
    presetHero: 'Product Hero Stage',
    presetArch: '3D Architecture Layers',
    presetKinetic: 'Kinetic Showcase',
    transparentPng: 'Transparent PNG',
    uhd4k: '4K UHD (3840×2160)',
    videoRes1080: '1080p Video',
    videoRes720: '720p Fast',
    savedToWorkspace: 'Saved to workspace: ',
    videoReadyHint: 'Video clip saved to workspace — ask the Agent to hand it off to pi-video:',
    lockObject: 'Lock transform (protect from Agent)',
    unlockObject: 'Unlock object',
    position: 'Position',
    rotation: 'Rotation (rad)',
    scaleLabel: 'Scale',
    color: 'Color',
    metalness: 'Metalness',
    roughness: 'Roughness',
    badgeText: 'Card Title',
    badgeSubtext: 'Card Subtitle',
    envPreset: 'Lighting Preset',
    showGrid: 'Show Grid',
    showFloor: 'Show Stage Floor',
    background: 'Background',
    exportsTitle: 'Workspace Exports (ready for pi-video)',
    noExports: 'No HD images or video clips exported yet',
    copyPath: 'Copy Path',
    copied: 'Copied',
    openPathPrompt: 'Workspace `.pi3d` path (e.g. scenes/hero.pi3d)',
    cancel: 'Cancel',
    confirm: 'Open',
  },
} as const;

function extractEditorSceneId(m: HostedViewMount | null | undefined): string | null {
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

function createStandaloneRecord(preset: StarterPresetId = 'hero-stage'): Scene3DRecord {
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

export function App() {
  const [mount, setMount] = useState<HostedViewMount | null>(hostState.mount);
  const [summaries, setSummaries] = useState<Scene3DSummary[]>([]);
  const [record, setRecord] = useState<Scene3DRecord | null>(() => (isHosted ? null : createStandaloneRecord('hero-stage')));
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [gizmoMode, setGizmoMode] = useState<GizmoMode>('translate');
  const [playing, setPlaying] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<'objects' | 'stage'>('objects');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [exportProgress, setExportProgress] = useState<{ label: string; ratio: number } | null>(null);
  const [transparentPng, setTransparentPng] = useState(false);
  const [uhd4k, setUhd4k] = useState(false);
  const [video720p, setVideo720p] = useState(false);
  const [showNewMenu, setShowNewMenu] = useState(false);
  const [showOpenDialog, setShowOpenDialog] = useState(false);
  const [openPath, setOpenPath] = useState('scenes/stage-3d.pi3d');
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<Stage3DEngine | null>(null);
  const recordRef = useRef<Scene3DRecord | null>(record);
  const draggingRef = useRef(false);
  const syncingRef = useRef(false);
  const dirtyRef = useRef(false);
  const syncQueueRef = useRef<Promise<void>>(Promise.resolve());

  recordRef.current = record;

  const locale: 'zh' | 'en' = mount?.locale?.startsWith('zh') ? 'zh' : 'en';
  const theme: 'light' | 'dark' = mount?.theme === 'light' ? 'light' : 'dark';
  const t = COPY[locale];

  const shouldMountCanvas = !isHosted || (mount !== null && mount.kind !== 'controller');

  useEffect(() => {
    document.body.dataset.theme = theme;
  }, [theme]);

  const showToast = useCallback((msg: string, isError = false) => {
    if (isError) {
      setErrorMessage(msg);
      setStatusMessage(null);
      void notifyHost(msg, 'error');
    } else {
      setStatusMessage(msg);
      setErrorMessage(null);
      void notifyHost(msg, 'info');
    }
  }, []);

  const syncSceneToBackend = useCallback(
    async (nextScene: Scene3DDocument, preserveCamera = true) => {
      const current = recordRef.current;
      if (!current) return;

      // Optimistic local state update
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
        const preserveCamera = !forceApplyCamera && prev?.sceneId === loaded.sceneId && (draggingRef.current || loaded.scene.humanEdits.cameraLocked);
        engineRef.current?.applyDocument(loaded.scene, preserveCamera);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), true);
      }
    },
    [showToast],
  );

  const refreshList = useCallback(
    async (createDefaultIfEmpty = false) => {
      if (!isHosted) return;
      try {
        const res = await invokeAction<{ focusedId: string | null; scenes: Scene3DSummary[] }>('list', {});
        setSummaries(res.scenes);
        const requestedId = extractEditorSceneId(hostState.mount);
        const targetId = requestedId || res.focusedId || res.scenes[0]?.sceneId || null;

        if (!targetId && createDefaultIfEmpty) {
          const created = await invokeAction<Scene3DRecord>('new', { preset: 'hero-stage' });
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
          if (!prev || prev.sceneId !== targetId || (summary && summary.revision !== prev.revision) || (summary && summary.hasPendingCandidate !== (prev.pendingCandidate !== null))) {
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
    }, 2000);
    return () => window.clearInterval(timer);
  }, [mount?.visible, refreshList, shouldMountCanvas]);

  // Mount Three.js engine once for non-controller frames
  useEffect(() => {
    if (!shouldMountCanvas || !viewportRef.current || engineRef.current) return;
    const engine = new Stage3DEngine(viewportRef.current, {
      onSelectObject: (id) => setSelectedId(id),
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
      loadWorkspaceGlb: async (assetPath) => {
        const res = await invokeAction<{ base64: string }>('read_glb', { path: assetPath });
        return base64ToArrayBuffer(res.base64);
      },
    });
    engine.setOnTimeUpdate((timeSec) => setCurrentTime(timeSec));
    engineRef.current = engine;
    if (recordRef.current) {
      engine.applyDocument(recordRef.current.scene, false);
    }
    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [shouldMountCanvas, syncSceneToBackend]);

  // Keyboard shortcuts (W/E/R for Gizmo, Space for Play/Pause, Escape to deselect)
  useEffect(() => {
    if (!shouldMountCanvas) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
      if (ev.key === 'w' || ev.key === 'W') {
        setGizmoMode('translate');
        engineRef.current?.setGizmoMode('translate');
      } else if (ev.key === 'e' || ev.key === 'E') {
        setGizmoMode('rotate');
        engineRef.current?.setGizmoMode('rotate');
      } else if (ev.key === 'r' || ev.key === 'R') {
        setGizmoMode('scale');
        engineRef.current?.setGizmoMode('scale');
      } else if (ev.key === ' ') {
        ev.preventDefault();
        setPlaying((p) => {
          const next = !p;
          engineRef.current?.setPlaying(next);
          return next;
        });
      } else if (ev.key === 'Escape') {
        setSelectedId(null);
        engineRef.current?.selectObject(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [shouldMountCanvas]);

  const selectedObject = useMemo(
    () => record?.scene.objects.find((o) => o.id === selectedId) ?? null,
    [record, selectedId],
  );

  // Handlers
  const handleCreatePreset = async (preset: StarterPresetId) => {
    setShowNewMenu(false);
    if (!isHosted) {
      const rec = createStandaloneRecord(preset);
      setRecord(rec);
      recordRef.current = rec;
      setSelectedId(null);
      engineRef.current?.applyDocument(rec.scene, false);
      return;
    }
    try {
      const created = await invokeAction<Scene3DRecord>('new', { preset });
      setRecord(created);
      recordRef.current = created;
      setSelectedId(null);
      engineRef.current?.applyDocument(created.scene, false);
      await refreshList(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleToggleCameraLock = () => {
    if (!record) return;
    const livePose = engineRef.current?.getCameraPose();
    const withPose: Scene3DDocument = livePose
      ? { ...record.scene, camera: { ...record.scene.camera, ...livePose } }
      : record.scene;
    const nextLocked = !record.scene.humanEdits.cameraLocked;
    const updated = setCameraLock(withPose, nextLocked);
    void syncSceneToBackend(updated, true);
  };

  const handleToggleObjectLock = (objectId: string) => {
    if (!record) return;
    const locked = record.scene.humanEdits.lockedObjectIds.includes(objectId);
    const updated = setObjectLock(record.scene, objectId, !locked);
    void syncSceneToBackend(updated, true);
  };

  const handleSaveWorkspace = async () => {
    if (!record) return;
    if (!isHosted) {
      const blob = new Blob([`${JSON.stringify(record.scene, null, 2)}\n`], { type: 'application/json' });
      await downloadBlob(blob, `${record.title.replace(/\s+/g, '-').toLowerCase() || 'stage'}.pi3d`);
      return;
    }
    try {
      const saved = await invokeAction<Scene3DRecord>('save_file', { sceneId: record.sceneId });
      setRecord(saved);
      recordRef.current = saved;
      showToast(`${t.savedToWorkspace}${saved.workspacePath ?? ''}`);
      await refreshList(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleOpenWorkspaceFile = async () => {
    if (!isHosted || !openPath.trim()) return;
    try {
      const opened = await invokeAction<Scene3DRecord>('open_file', { path: openPath.trim() });
      setRecord(opened);
      recordRef.current = opened;
      setShowOpenDialog(false);
      engineRef.current?.applyDocument(opened.scene, false);
      await refreshList(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleResolveCandidate = async (mode: 'accept' | 'keep_human') => {
    if (!record || !isHosted) return;
    try {
      const updated = await invokeAction<Scene3DRecord>('resolve_candidate', { sceneId: record.sceneId, mode });
      setRecord(updated);
      recordRef.current = updated;
      engineRef.current?.applyDocument(updated.scene, mode === 'keep_human');
      await refreshList(false);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleExportPng = async () => {
    if (!record || !engineRef.current) return;
    const width = uhd4k ? 3840 : 1920;
    const height = uhd4k ? 2160 : 1080;
    setExportProgress({ label: t.exportingPng, ratio: 0.5 });
    void setHostFlags({ busy: true });
    try {
      const blob = await engineRef.current.exportPng(width, height, transparentPng, true);
      const slug = record.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'stage-3d';
      await downloadBlob(blob, `${slug}-${width}x${height}.png`);
      if (isHosted) {
        const base64 = await blobToBase64(blob);
        const committed = await invokeAction<{ record: Scene3DRecord; export: { path: string } }>('commit_export', {
          sceneId: record.sceneId,
          kind: 'png',
          width,
          height,
          base64,
        });
        setRecord(committed.record);
        recordRef.current = committed.record;
        showToast(`${t.savedToWorkspace}${committed.export.path}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setExportProgress(null);
      void setHostFlags({ busy: false });
    }
  };

  const handleExportVideo = async () => {
    if (!record || !engineRef.current) return;
    const width = video720p ? 1280 : 1920;
    const height = video720p ? 720 : 1080;
    const fps = record.scene.timeline.fps || 30;
    const duration = record.scene.timeline.duration || 6;

    setExportProgress({ label: t.exportingVideo, ratio: 0 });
    void setHostFlags({ busy: true });
    try {
      const result = await engineRef.current.exportVideo(
        { width, height, fps, duration, hideGrid: true },
        (ratio) => setExportProgress({ label: `${t.exportingVideo} ${Math.round(ratio * 100)}%`, ratio }),
      );
      const slug = record.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'stage-3d';
      await downloadBlob(result.blob, `${slug}-${width}x${height}.${result.ext}`);
      if (isHosted) {
        const base64 = await blobToBase64(result.blob);
        const committed = await invokeAction<{ record: Scene3DRecord; export: { path: string } }>('commit_export', {
          sceneId: record.sceneId,
          kind: result.ext,
          width: result.width,
          height: result.height,
          fps: result.fps,
          duration: result.duration,
          base64,
        });
        setRecord(committed.record);
        recordRef.current = committed.record;
        setInspectorTab('stage');
        setInspectorOpen(true);
        showToast(`${t.videoReadyHint} ${committed.export.path}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      setExportProgress(null);
      void setHostFlags({ busy: false });
    }
  };

  const handleExportGlb = async () => {
    if (!record || !engineRef.current) return;
    void setHostFlags({ busy: true });
    try {
      const blob = await engineRef.current.exportGlb();
      const slug = record.title.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'stage-3d';
      await downloadBlob(blob, `${slug}.glb`);
      if (isHosted) {
        const base64 = await blobToBase64(blob);
        const committed = await invokeAction<{ record: Scene3DRecord; export: { path: string } }>('commit_export', {
          sceneId: record.sceneId,
          kind: 'glb',
          base64,
        });
        setRecord(committed.record);
        recordRef.current = committed.record;
        showToast(`${t.savedToWorkspace}${committed.export.path}`);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), true);
    } finally {
      void setHostFlags({ busy: false });
    }
  };

  const updateSelectedObject = (updater: (obj: Scene3DDocument['objects'][number]) => Scene3DDocument['objects'][number]) => {
    if (!record || !selectedId) return;
    const modSet = new Set(record.scene.humanEdits.modifiedObjectIds);
    modSet.add(selectedId);
    const nextScene: Scene3DDocument = {
      ...record.scene,
      objects: record.scene.objects.map((o) => (o.id === selectedId ? updater(o) : o)),
      humanEdits: { ...record.scene.humanEdits, modifiedObjectIds: Array.from(modSet) },
    };
    void syncSceneToBackend(nextScene, true);
  };

  const updateVec3Axis = (vec: Vec3, axis: 0 | 1 | 2, raw: string): Vec3 => {
    const val = Number(raw);
    if (!Number.isFinite(val)) return vec;
    const copy: Vec3 = [...vec];
    copy[axis] = val;
    return copy;
  };

  // Headless controller frame renders nothing
  if (isHosted && mount?.kind === 'controller') {
    return null;
  }

  const cameraLocked = Boolean(record?.scene.humanEdits.cameraLocked);
  const lockedObjCount = record?.scene.humanEdits.lockedObjectIds.length ?? 0;

  return (
    <div className="pi3d-root" data-theme={theme} data-revision={record?.revision ?? 0} data-camera-locked={cameraLocked ? 'true' : 'false'}>
      {/* Top Studio Toolbar */}
      <header className="pi3d-toolbar">
        <div className="pi3d-toolbar-group">
          <span className="pi3d-brand">{t.brand}</span>
          {summaries.length > 0 && (
            <select
              className="pi3d-select"
              value={record?.sceneId ?? ''}
              onChange={(e) => {
                if (e.target.value) void loadScene(e.target.value, true);
              }}
            >
              {summaries.map((s) => (
                <option key={s.sceneId} value={s.sceneId}>
                  {s.title}
                </option>
              ))}
            </select>
          )}
          <div className="pi3d-dropdown">
            <button className="pi3d-btn" onClick={() => setShowNewMenu((v) => !v)}>
              + {t.newScene}
            </button>
            {showNewMenu && (
              <div className="pi3d-menu">
                <button onClick={() => void handleCreatePreset('hero-stage')}>{t.presetHero}</button>
                <button onClick={() => void handleCreatePreset('arch-layers')}>{t.presetArch}</button>
                <button onClick={() => void handleCreatePreset('kinetic-showcase')}>{t.presetKinetic}</button>
              </div>
            )}
          </div>
          {isHosted && (
            <button className="pi3d-btn" onClick={() => setShowOpenDialog(true)}>
              {t.openPi3d}
            </button>
          )}
          <button className="pi3d-btn" onClick={() => void handleSaveWorkspace()} disabled={!record}>
            {t.savePi3d}
          </button>
        </div>

        <div className="pi3d-toolbar-group">
          <div className="pi3d-segmented">
            {(['translate', 'rotate', 'scale'] as const).map((mode) => (
              <button
                key={mode}
                className={`pi3d-seg-btn ${gizmoMode === mode ? 'active' : ''}`}
                onClick={() => {
                  setGizmoMode(mode);
                  engineRef.current?.setGizmoMode(mode);
                }}
              >
                {mode === 'translate' ? t.move : mode === 'rotate' ? t.rotate : t.scale}
              </button>
            ))}
          </div>

          <button
            className={`pi3d-btn ${cameraLocked ? 'pi3d-btn-locked' : ''}`}
            onClick={handleToggleCameraLock}
            disabled={!record}
          >
            {cameraLocked ? `🔒 ${t.unlockCam}` : `🔓 ${t.lockCam}`}
          </button>
        </div>

        <div className="pi3d-toolbar-group">
          <button className="pi3d-btn pi3d-btn-primary" onClick={() => void handleExportPng()} disabled={!record || !!exportProgress}>
            {t.exportPng}
          </button>
          <button className="pi3d-btn pi3d-btn-accent" onClick={() => void handleExportVideo()} disabled={!record || !!exportProgress}>
            {t.exportVideo}
          </button>
          <button className="pi3d-btn" onClick={() => setInspectorOpen((v) => !v)}>
            {t.inspector}
          </button>
        </div>
      </header>

      {/* Human-priority Conflict Review Banner */}
      {record?.pendingCandidate && (
        <div className="pi3d-candidate-banner">
          <div className="pi3d-candidate-info">
            <strong>{t.candidateTitle}</strong>
            <span className="pi3d-candidate-details">
              {record.pendingCandidate.note} — {record.pendingCandidate.conflicts.map((c) => c.summary).join(' · ')}
            </span>
          </div>
          <div className="pi3d-candidate-actions">
            <button className="pi3d-btn" onClick={() => void handleResolveCandidate('keep_human')}>
              {t.keepHuman}
            </button>
            <button className="pi3d-btn pi3d-btn-primary" onClick={() => void handleResolveCandidate('accept')}>
              {t.applyProposal}
            </button>
          </div>
        </div>
      )}

      {/* Status / Error Toast */}
      {(statusMessage || errorMessage) && (
        <div className={`pi3d-toast ${errorMessage ? 'error' : 'info'}`}>
          <span>{errorMessage || statusMessage}</span>
          <button
            className="pi3d-toast-close"
            onClick={() => {
              setStatusMessage(null);
              setErrorMessage(null);
            }}
          >
            ×
          </button>
        </div>
      )}

      {/* Main Split Workspace */}
      <div className="pi3d-workspace">
        <div className="pi3d-viewport-wrap">
          <div ref={viewportRef} className="pi3d-viewport" />

          {/* Subtle Lock & Mouse HUD */}
          <div className="pi3d-hud-top">
            {cameraLocked && <span className="pi3d-pill pi3d-pill-lock">🔒 {t.unlockCam}</span>}
            {lockedObjCount > 0 && <span className="pi3d-pill pi3d-pill-lock">🔒 {lockedObjCount} {t.objects}</span>}
            {record?.workspacePath && <span className="pi3d-pill">{record.workspacePath}</span>}
          </div>
          <div className="pi3d-hud-bottom">{t.hint}</div>

          {/* Export Overlay */}
          {exportProgress && (
            <div className="pi3d-export-overlay">
              <div className="pi3d-export-card">
                <div className="pi3d-export-label">{exportProgress.label}</div>
                <div className="pi3d-progress-track">
                  <div className="pi3d-progress-fill" style={{ width: `${Math.round(exportProgress.ratio * 100)}%` }} />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Collapsible Right Inspector */}
        {inspectorOpen && record && (
          <aside className="pi3d-inspector">
            <div className="pi3d-tabs">
              <button
                className={inspectorTab === 'objects' ? 'active' : ''}
                onClick={() => setInspectorTab('objects')}
              >
                {t.objects} ({record.scene.objects.length})
              </button>
              <button
                className={inspectorTab === 'stage' ? 'active' : ''}
                onClick={() => setInspectorTab('stage')}
              >
                {t.stage}
              </button>
            </div>

            {inspectorTab === 'objects' ? (
              <div className="pi3d-panel-body">
                {/* Camera Section */}
                <section className="pi3d-section">
                  <div className="pi3d-section-head">
                    <span>{t.camera}</span>
                    <button
                      className={`pi3d-mini-btn ${cameraLocked ? 'locked' : ''}`}
                      onClick={handleToggleCameraLock}
                    >
                      {cameraLocked ? `🔒 ${t.lockedBadge}` : `🔓 ${t.lockCam}`}
                    </button>
                  </div>
                  <div className="pi3d-coords">
                    Pos: [{record.scene.camera.position.map((v) => v.toFixed(1)).join(', ')}] · FOV {record.scene.camera.fov}°
                  </div>
                </section>

                {/* Scene Tree */}
                <section className="pi3d-section">
                  <div className="pi3d-section-head">
                    <span>{t.objects}</span>
                  </div>
                  <div className="pi3d-object-list">
                    {record.scene.objects.map((obj) => {
                      const isLocked = record.scene.humanEdits.lockedObjectIds.includes(obj.id);
                      const isEdited = record.scene.humanEdits.modifiedObjectIds.includes(obj.id);
                      return (
                        <div
                          key={obj.id}
                          className={`pi3d-object-row ${selectedId === obj.id ? 'selected' : ''}`}
                          onClick={() => {
                            setSelectedId(obj.id);
                            engineRef.current?.selectObject(obj.id);
                          }}
                        >
                          <span className="pi3d-object-name">
                            {obj.name || obj.id}
                            <small className="pi3d-object-type">{obj.type}</small>
                          </span>
                          <span className="pi3d-row-actions">
                            {isEdited && !isLocked && <span className="pi3d-tag-edited">{t.humanBadge}</span>}
                            <button
                              className={`pi3d-icon-btn ${isLocked ? 'locked' : ''}`}
                              title={isLocked ? t.unlockObject : t.lockObject}
                              onClick={(ev) => {
                                ev.stopPropagation();
                                handleToggleObjectLock(obj.id);
                              }}
                            >
                              {isLocked ? '🔒' : '🔓'}
                            </button>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </section>

                {/* Selected Object Controls */}
                {selectedObject && (
                  <section className="pi3d-section">
                    <div className="pi3d-section-head">
                      <span>{selectedObject.name || selectedObject.id}</span>
                      <button
                        className={`pi3d-mini-btn ${selectedObject.locked ? 'locked' : ''}`}
                        onClick={() => handleToggleObjectLock(selectedObject.id)}
                      >
                        {selectedObject.locked ? `🔒 ${t.lockedBadge}` : `🔓 ${t.lockObject}`}
                      </button>
                    </div>

                    <div className="pi3d-field-group">
                      <label>{t.position}</label>
                      <div className="pi3d-vec3">
                        {([0, 1, 2] as const).map((i) => (
                          <input
                            key={i}
                            type="number"
                            step="0.1"
                            value={selectedObject.position[i]}
                            onChange={(e) =>
                              updateSelectedObject((o) => ({
                                ...o,
                                position: updateVec3Axis(o.position, i, e.target.value),
                              }))
                            }
                          />
                        ))}
                      </div>
                    </div>

                    <div className="pi3d-field-group">
                      <label>{t.rotation}</label>
                      <div className="pi3d-vec3">
                        {([0, 1, 2] as const).map((i) => (
                          <input
                            key={i}
                            type="number"
                            step="0.1"
                            value={selectedObject.rotation[i]}
                            onChange={(e) =>
                              updateSelectedObject((o) => ({
                                ...o,
                                rotation: updateVec3Axis(o.rotation, i, e.target.value),
                              }))
                            }
                          />
                        ))}
                      </div>
                    </div>

                    <div className="pi3d-field-group">
                      <label>{t.scaleLabel}</label>
                      <div className="pi3d-vec3">
                        {([0, 1, 2] as const).map((i) => (
                          <input
                            key={i}
                            type="number"
                            step="0.1"
                            value={selectedObject.scale[i]}
                            onChange={(e) =>
                              updateSelectedObject((o) => ({
                                ...o,
                                scale: updateVec3Axis(o.scale, i, e.target.value),
                              }))
                            }
                          />
                        ))}
                      </div>
                    </div>

                    {selectedObject.type === 'badge' ? (
                      <>
                        <div className="pi3d-field-group">
                          <label>{t.badgeText}</label>
                          <input
                            type="text"
                            value={selectedObject.geometry?.text ?? ''}
                            onChange={(e) =>
                              updateSelectedObject((o) => ({
                                ...o,
                                geometry: { ...(o.geometry ?? {}), text: e.target.value },
                              }))
                            }
                          />
                        </div>
                        <div className="pi3d-field-group">
                          <label>{t.badgeSubtext}</label>
                          <input
                            type="text"
                            value={selectedObject.geometry?.subtext ?? ''}
                            onChange={(e) =>
                              updateSelectedObject((o) => ({
                                ...o,
                                geometry: { ...(o.geometry ?? {}), subtext: e.target.value },
                              }))
                            }
                          />
                        </div>
                      </>
                    ) : (
                      selectedObject.type !== 'group' &&
                      selectedObject.type !== 'glb' && (
                        <>
                          <div className="pi3d-field-row">
                            <label>{t.color}</label>
                            <input
                              type="color"
                              value={selectedObject.material?.color?.startsWith('#') ? selectedObject.material.color : '#6366f1'}
                              onChange={(e) =>
                                updateSelectedObject((o) => ({
                                  ...o,
                                  material: { ...(o.material ?? {}), color: e.target.value },
                                }))
                              }
                            />
                          </div>
                          <div className="pi3d-field-row">
                            <label>{t.metalness}</label>
                            <input
                              type="range"
                              min="0"
                              max="1"
                              step="0.05"
                              value={selectedObject.material?.metalness ?? 0.25}
                              onChange={(e) =>
                                updateSelectedObject((o) => ({
                                  ...o,
                                  material: { ...(o.material ?? {}), metalness: Number(e.target.value) },
                                }))
                              }
                            />
                          </div>
                          <div className="pi3d-field-row">
                            <label>{t.roughness}</label>
                            <input
                              type="range"
                              min="0"
                              max="1"
                              step="0.05"
                              value={selectedObject.material?.roughness ?? 0.35}
                              onChange={(e) =>
                                updateSelectedObject((o) => ({
                                  ...o,
                                  material: { ...(o.material ?? {}), roughness: Number(e.target.value) },
                                }))
                              }
                            />
                          </div>
                        </>
                      )
                    )}
                  </section>
                )}
              </div>
            ) : (
              <div className="pi3d-panel-body">
                {/* Environment & Export Options */}
                <section className="pi3d-section">
                  <div className="pi3d-field-row">
                    <label>{t.envPreset}</label>
                    <select
                      className="pi3d-select"
                      value={record.scene.environment.preset}
                      onChange={(e) => {
                        const preset = e.target.value as EnvironmentPreset;
                        void syncSceneToBackend(
                          { ...record.scene, environment: { ...record.scene.environment, preset } },
                          true,
                        );
                      }}
                    >
                      <option value="studio">Studio</option>
                      <option value="sunset">Sunset</option>
                      <option value="night">Night</option>
                      <option value="dawn">Dawn</option>
                      <option value="minimal">Minimal</option>
                    </select>
                  </div>

                  <div className="pi3d-field-row">
                    <label>{t.background}</label>
                    <input
                      type="color"
                      value={record.scene.background.startsWith('#') ? record.scene.background : '#0b1120'}
                      onChange={(e) => void syncSceneToBackend({ ...record.scene, background: e.target.value }, true)}
                    />
                  </div>

                  <label className="pi3d-check">
                    <input
                      type="checkbox"
                      checked={record.scene.environment.grid}
                      onChange={(e) =>
                        void syncSceneToBackend(
                          { ...record.scene, environment: { ...record.scene.environment, grid: e.target.checked } },
                          true,
                        )
                      }
                    />
                    {t.showGrid}
                  </label>

                  <label className="pi3d-check">
                    <input
                      type="checkbox"
                      checked={record.scene.environment.floor.enabled}
                      onChange={(e) =>
                        void syncSceneToBackend(
                          {
                            ...record.scene,
                            environment: {
                              ...record.scene.environment,
                              floor: { ...record.scene.environment.floor, enabled: e.target.checked },
                            },
                          },
                          true,
                        )
                      }
                    />
                    {t.showFloor}
                  </label>
                </section>

                <section className="pi3d-section">
                  <div className="pi3d-section-head">
                    <span>{t.exportPng} / {t.exportVideo}</span>
                  </div>
                  <label className="pi3d-check">
                    <input type="checkbox" checked={uhd4k} onChange={(e) => setUhd4k(e.target.checked)} />
                    {t.uhd4k}
                  </label>
                  <label className="pi3d-check">
                    <input type="checkbox" checked={transparentPng} onChange={(e) => setTransparentPng(e.target.checked)} />
                    {t.transparentPng}
                  </label>
                  <label className="pi3d-check">
                    <input type="checkbox" checked={video720p} onChange={(e) => setVideo720p(e.target.checked)} />
                    {video720p ? t.videoRes720 : t.videoRes1080}
                  </label>
                  <div className="pi3d-export-btns">
                    <button className="pi3d-btn" onClick={() => void handleExportGlb()} disabled={!!exportProgress}>
                      {t.exportGlb}
                    </button>
                  </div>
                </section>

                <section className="pi3d-section">
                  <div className="pi3d-section-head">
                    <span>{t.exportsTitle}</span>
                  </div>
                  {record.exports.length === 0 ? (
                    <div className="pi3d-muted">{t.noExports}</div>
                  ) : (
                    <div className="pi3d-exports-list">
                      {[...record.exports].reverse().map((exp) => (
                        <div key={`${exp.path}-${exp.exportedAt}`} className="pi3d-export-item">
                          <div>
                            <div className="pi3d-export-path">{exp.path}</div>
                            <div className="pi3d-export-meta">
                              {exp.kind.toUpperCase()} · {exp.width ? `${exp.width}×${exp.height}` : ''} · {(exp.bytes / 1024).toFixed(1)} KB
                            </div>
                          </div>
                          <button
                            className="pi3d-mini-btn"
                            onClick={() => {
                              void navigator.clipboard?.writeText(exp.path).catch(() => undefined);
                              setCopiedPath(exp.path);
                              setTimeout(() => setCopiedPath(null), 1500);
                            }}
                          >
                            {copiedPath === exp.path ? t.copied : t.copyPath}
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Bottom Timeline Scrubber */}
      <footer className="pi3d-timeline">
        <button
          className="pi3d-btn"
          onClick={() => {
            const next = !playing;
            setPlaying(next);
            engineRef.current?.setPlaying(next);
          }}
        >
          {playing ? `⏸ ${t.pause}` : `▶ ${t.play}`}
        </button>
        <button
          className="pi3d-btn"
          onClick={() => {
            setCurrentTime(0);
            engineRef.current?.setTime(0);
          }}
        >
          ⏮ {t.resetTime}
        </button>
        <input
          className="pi3d-scrubber"
          type="range"
          min={0}
          max={record?.scene.timeline.duration ?? 6}
          step={0.02}
          value={Math.min(currentTime, record?.scene.timeline.duration ?? 6)}
          onChange={(e) => {
            const val = Number(e.target.value);
            setCurrentTime(val);
            engineRef.current?.setTime(val);
          }}
        />
        <span className="pi3d-time-readout">
          {currentTime.toFixed(2)}s / {(record?.scene.timeline.duration ?? 6).toFixed(1)}s · {record?.scene.timeline.fps ?? 30}fps
        </span>
      </footer>

      {/* Open Workspace File Modal */}
      {showOpenDialog && (
        <div className="pi3d-modal-backdrop" onClick={() => setShowOpenDialog(false)}>
          <div className="pi3d-modal" onClick={(e) => e.stopPropagation()}>
            <h3>{t.openPi3d}</h3>
            <p className="pi3d-muted">{t.openPathPrompt}</p>
            <input
              className="pi3d-input"
              value={openPath}
              onChange={(e) => setOpenPath(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleOpenWorkspaceFile();
              }}
            />
            <div className="pi3d-modal-actions">
              <button className="pi3d-btn" onClick={() => setShowOpenDialog(false)}>
                {t.cancel}
              </button>
              <button className="pi3d-btn pi3d-btn-primary" onClick={() => void handleOpenWorkspaceFile()}>
                {t.confirm}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
