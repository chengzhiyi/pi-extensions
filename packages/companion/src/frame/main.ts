import type { HostedVoiceCapabilitiesResult } from "@chengzhiyi/pi-web-protocol";
import {
  COMPANION_EMOTIONS,
  DEFAULT_COMPANION_CONFIG,
  OVERLAY_SIZE_DIMENSIONS,
  type AvatarPackManifest,
  type CompanionConfig,
  type CompanionOverlaySize,
} from "../contract/types.ts";
import { createIndexedDbAvatarCache } from "./avatar-cache.ts";
import { CompanionAvatarEngine } from "./avatar-engine.ts";
import { EmotionDirector } from "./emotion-director.ts";
import { hostBridge } from "./host.ts";
import { base64ToArrayBuffer, createAvatarStartupLoader, type BootstrapPayload } from "./startup-loader.ts";
import { CompanionVoiceController, type VoiceTelemetry } from "./voice-controller.ts";

interface DesktopOverlayApi {
  show?: (options?: { pluginId?: string; width?: number; height?: number }) => Promise<unknown>;
  hide?: () => Promise<unknown>;
  setIgnoreMouse?: (ignore: boolean) => void;
  moveBy?: (dx: number, dy: number) => void;
  setBounds?: (bounds: { x?: number; y?: number; width?: number; height?: number }) => void;
  focusMain?: () => void;
  onPowerState?: (cb: (state: { onBattery?: boolean; sleeping?: boolean }) => void) => () => void;
  onWakeShortcut?: (cb: () => void) => () => void;
  onCursor?: (cb: (pos: { dx: number; dy: number }) => void) => () => void;
}

const desktopOverlay = (window as unknown as { piDesktopOverlay?: DesktopOverlayApi }).piDesktopOverlay;

const SIZE_ORDER: readonly CompanionOverlaySize[] = ["mini", "compact", "standard"];

interface AvatarListPayload {
  avatars: Array<{ path: string; format: "glb" | "vrm" | "manifest"; size: number }>;
}

/** Builds minimal crisp inline SVG icons via DOM APIs (zero innerHTML / external font deps). */
function createSvgIcon(paths: readonly string[]): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2.1");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

const ICON_MIC = [
  "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Z",
  "M19 10v2a7 7 0 0 1-14 0v-2",
  "M12 19v3",
];
const ICON_PHONE_OFF = [
  "M10.7 5.1c.9-.1 1.8-.1 2.6 0",
  "M3 3l18 18",
  "M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1",
  "M5.1 9.8A19.8 19.8 0 0 1 2 4.2 2 2 0 0 1 4 2h3l1.5 4-2.2 1.8",
];
const ICON_STOP = ["M6 6h12v12H6z"];
const ICON_WINDOW = ["M4 5h16v14H4z", "M4 9h16"];
const ICON_CLOSE = ["M18 6 6 18", "M6 6l12 12"];

function setButtonIcon(btn: HTMLButtonElement, paths: readonly string[]): void {
  btn.replaceChildren(createSvgIcon(paths));
}

async function waitForInitialMount(): Promise<void> {
  if (!hostBridge.isHosted || hostBridge.mount) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 2500);
    const prev = hostBridge.onMountChange;
    hostBridge.onMountChange = (mount) => {
      clearTimeout(timer);
      hostBridge.onMountChange = prev;
      prev?.(mount);
      resolve();
    };
  });
}

async function bootstrap(): Promise<void> {
  const root = document.getElementById("root");
  if (!root) return;

  await waitForInitialMount();

  const urlParams = new URL(window.location.href).searchParams;
  const isOverlay = urlParams.get("mode") === "overlay" || hostBridge.mount?.kind === "overlay";
  const emotions = new EmotionDirector();

  let config: CompanionConfig = { ...DEFAULT_COMPANION_CONFIG };
  let voiceCaps: HostedVoiceCapabilitiesResult | null = null;
  let avatars: AvatarListPayload["avatars"] = [];
  let telemetry: VoiceTelemetry = { activeTrack: "idle", lastTtfaMs: null, lastBargeInMs: null, lastError: null };
  const avatarCache = createIndexedDbAvatarCache();
  const deferDefaultAvatar = hostBridge.isHosted;

  const canvas = document.createElement("canvas");
  let engine: CompanionAvatarEngine;
  let voice: CompanionVoiceController;

  const captionEl = document.createElement("div");
  const statusLineEl = document.createElement("div");
  const metricsEl = document.createElement("div");
  const avatarSelectEl = document.createElement("select");
  const sizeSelectEl = document.createElement("select");
  const capsListEl = document.createElement("div");
  let micBtn: HTMLButtonElement;
  let stopBtn: HTMLButtonElement;
  let sizeBtn: HTMLButtonElement | null = null;
  let liveDotEl: HTMLDivElement | null = null;
  let dockEl: HTMLDivElement | null = null;
  let overlayShellEl: HTMLDivElement | null = null;
  let dockPinnedUntil = 0;

  const setOverlayBounds = (bounds: { x?: number; y?: number; width?: number; height?: number }) => {
    if (desktopOverlay?.setBounds) desktopOverlay.setBounds(bounds);
    else if (hostBridge.connected) hostBridge.desktopOverlaySetBounds(bounds);
  };

  const focusMainWindow = () => {
    if (desktopOverlay?.focusMain) desktopOverlay.focusMain();
    else if (hostBridge.connected) hostBridge.desktopOverlayFocusMain();
  };

  const applyOverlaySize = (size: CompanionOverlaySize, persist: boolean) => {
    config = { ...config, overlaySize: size };
    const dims = OVERLAY_SIZE_DIMENSIONS[size];
    if (isOverlay) {
      setOverlayBounds({ width: dims.width, height: dims.height });
    }
    if (sizeBtn) {
      sizeBtn.textContent = dims.label;
      sizeBtn.title = `浮窗尺寸：${dims.label}（点击切换，或 Ctrl/⌘ + 滚轮缩放）`;
    }
    if (sizeSelectEl.options.length) {
      sizeSelectEl.value = size;
    }
    if (persist && hostBridge.connected) {
      void hostBridge.invokeAction("configure", { overlaySize: size }).catch(() => {});
    }
  };

  const stepOverlaySize = (delta: 1 | -1) => {
    const idx = SIZE_ORDER.indexOf(config.overlaySize);
    const nextIdx = (idx + delta + SIZE_ORDER.length) % SIZE_ORDER.length;
    const next = SIZE_ORDER[nextIdx]!;
    applyOverlaySize(next, true);
    engine.triggerImpulse("tap");
  };

  const refreshControls = () => {
    if (micBtn) {
      if (isOverlay) {
        setButtonIcon(micBtn, voice?.isActive ? ICON_PHONE_OFF : ICON_MIC);
        micBtn.className = voice?.isActive ? "dock-btn danger" : "dock-btn primary";
        micBtn.title = voice?.isActive ? "挂断语音对讲" : `开始语音对讲 (${config.shortcut || "Option+Space"})`;
      } else {
        micBtn.textContent = voice?.isActive ? "挂断" : "开始语音对讲";
        micBtn.className = "btn primary";
      }
    }
    if (stopBtn && isOverlay) {
      stopBtn.classList.toggle("hidden", !voice?.isSpeaking);
    }
    if (liveDotEl) {
      liveDotEl.classList.toggle("visible", Boolean(voice?.isActive));
      liveDotEl.classList.toggle("speaking", Boolean(voice?.isSpeaking));
    }
    if (statusLineEl) {
      const m = engine?.metrics();
      const parts = [
        `轨道: ${telemetry.activeTrack}`,
        telemetry.lastTtfaMs !== null ? `首音: ${telemetry.lastTtfaMs}ms` : null,
        telemetry.lastBargeInMs !== null ? `打断: ${telemetry.lastBargeInMs}ms` : null,
        m ? `${m.fps}fps · ${m.triangles} tris` : null,
      ].filter(Boolean);
      statusLineEl.textContent = telemetry.lastError ? `${parts.join(" | ")} · ${telemetry.lastError}` : parts.join(" | ");
    }
    if (metricsEl && engine) {
      const m = engine.metrics();
      metricsEl.textContent = `渲染: ${m.fps} fps (单帧 ${m.renderMs} ms) · 面数 ${m.triangles} · GPU 几何体 ${m.gpuGeometries} / 纹理 ${m.gpuTextures}`;
    }
  };

  if (isOverlay) {
    const shell = document.createElement("div");
    shell.className = "overlay-shell";
    overlayShellEl = shell;
    canvas.className = "overlay-canvas";
    captionEl.className = "overlay-caption";
    captionEl.onclick = () => {
      if (captionEl.classList.contains("actionable")) {
        focusMainWindow();
        emotions.clearCaption();
        engine.triggerImpulse("happy");
      }
    };

    liveDotEl = document.createElement("div");
    liveDotEl.className = "overlay-live-dot";

    const dock = document.createElement("div");
    dock.className = "overlay-dock";
    dockEl = dock;

    micBtn = document.createElement("button");
    micBtn.className = "dock-btn primary";
    setButtonIcon(micBtn, ICON_MIC);
    micBtn.title = "开始语音对讲";

    stopBtn = document.createElement("button");
    stopBtn.className = "dock-btn hidden";
    setButtonIcon(stopBtn, ICON_STOP);
    stopBtn.title = "立即打断";

    sizeBtn = document.createElement("button");
    sizeBtn.className = "dock-btn";
    sizeBtn.textContent = OVERLAY_SIZE_DIMENSIONS[config.overlaySize].label;
    sizeBtn.title = "切换浮窗尺寸（小 / 中 / 大）";
    sizeBtn.onclick = (ev) => {
      ev.stopPropagation();
      stepOverlaySize(1);
    };

    const mainBtn = document.createElement("button");
    mainBtn.className = "dock-btn";
    setButtonIcon(mainBtn, ICON_WINDOW);
    mainBtn.title = "打开主窗口（也可双击角色）";
    mainBtn.onclick = (ev) => {
      ev.stopPropagation();
      focusMainWindow();
      engine.triggerImpulse("happy");
    };

    const hideBtn = document.createElement("button");
    hideBtn.className = "dock-btn";
    setButtonIcon(hideBtn, ICON_CLOSE);
    hideBtn.title = "隐藏桌面浮窗";
    hideBtn.onclick = (ev) => {
      ev.stopPropagation();
      if (desktopOverlay?.hide) void desktopOverlay.hide();
      else void hostBridge.desktopOverlayHide();
    };

    dock.append(micBtn, stopBtn, sizeBtn, mainBtn, hideBtn);
    shell.append(canvas, captionEl, liveDotEl, dock);
    root.append(shell);

    const initDims = OVERLAY_SIZE_DIMENSIONS[config.overlaySize];
    engine = new CompanionAvatarEngine(
      canvas,
      Math.max(120, window.innerWidth || initDims.width),
      Math.max(120, window.innerHeight || initDims.height),
      { deferDefaultAvatar },
    );
    window.addEventListener("resize", () => engine.resize(window.innerWidth, window.innerHeight));

    const moveOverlayBy = (dx: number, dy: number) => {
      if (desktopOverlay?.moveBy) desktopOverlay.moveBy(dx, dy);
      else if (hostBridge.connected) hostBridge.desktopOverlayMoveBy(dx, dy);
    };
    const setOverlayIgnoreMouse = (ignore: boolean) => {
      if (desktopOverlay?.setIgnoreMouse) desktopOverlay.setIgnoreMouse(ignore);
      else if (hostBridge.connected) hostBridge.desktopOverlayIgnoreMouse(ignore);
    };

    // Smart hit-testing: tight silhouette click-through + zero-chrome hover reveal + click / dblclick / drag physics
    let ignoreMouse = false;
    let pointerDown = false;
    let moved = false;
    let dragX = 0;
    let dragY = 0;
    let downX = 0;
    let downY = 0;
    let singleTapTimer: ReturnType<typeof setTimeout> | null = null;
    let lastTapMs = 0;
    let hoveredInside = false;

    const updateDockOpen = (inside: boolean) => {
      hoveredInside = inside;
      const open = inside || Date.now() < dockPinnedUntil;
      shell.classList.toggle("dock-open", open);
      emotions.setHovered(inside);
    };

    const hitTestPoint = (clientX: number, clientY: number): boolean => {
      const w = window.innerWidth || initDims.width;
      const h = window.innerHeight || initDims.height;
      const hit = engine.projectedHitBox(w, h);
      if (clientX >= hit.x1 && clientX <= hit.x2 && clientY >= hit.y1 && clientY <= hit.y2) {
        return true;
      }
      if (shell.classList.contains("dock-open") && dockEl) {
        const dr = dockEl.getBoundingClientRect();
        const pad = 6;
        if (clientX >= dr.left - pad && clientX <= dr.right + pad && clientY >= dr.top - pad && clientY <= dr.bottom + pad) {
          return true;
        }
      }
      if (captionEl.classList.contains("visible") && captionEl.classList.contains("actionable")) {
        const cr = captionEl.getBoundingClientRect();
        if (clientX >= cr.left && clientX <= cr.right && clientY >= cr.top && clientY <= cr.bottom) {
          return true;
        }
      }
      return false;
    };

    shell.addEventListener("mouseleave", () => {
      if (!pointerDown) {
        updateDockOpen(false);
        if (!ignoreMouse) {
          ignoreMouse = true;
          setOverlayIgnoreMouse(true);
        }
      }
    });

    shell.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      dockPinnedUntil = Date.now() + 4200;
      updateDockOpen(true);
      setTimeout(() => {
        if (!hoveredInside && Date.now() >= dockPinnedUntil) updateDockOpen(false);
      }, 4300);
    });

    shell.addEventListener("wheel", (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      stepOverlaySize(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });

    window.addEventListener("mousemove", (e) => {
      const w = window.innerWidth || initDims.width;
      const h = window.innerHeight || initDims.height;
      engine.setPointerLookAt((e.clientX / w) * 2 - 1, (e.clientY / h) * 2 - 1);
      if (pointerDown) {
        const dx = e.screenX - dragX;
        const dy = e.screenY - dragY;
        if (!moved && Math.hypot(e.screenX - downX, e.screenY - downY) >= 5) {
          moved = true;
          canvas.classList.add("dragging");
        }
        if (moved && (dx !== 0 || dy !== 0)) {
          moveOverlayBy(dx, dy);
          engine.setDragVelocity(dx, dy);
          dragX = e.screenX;
          dragY = e.screenY;
        }
        return;
      }
      const inside = hitTestPoint(e.clientX, e.clientY);
      updateDockOpen(inside);
      const nextIgnore = !inside;
      if (nextIgnore !== ignoreMouse) {
        ignoreMouse = nextIgnore;
        setOverlayIgnoreMouse(nextIgnore);
      }
    });

    canvas.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      pointerDown = true;
      moved = false;
      downX = e.screenX;
      downY = e.screenY;
      dragX = e.screenX;
      dragY = e.screenY;
    });

    window.addEventListener("mouseup", () => {
      if (!pointerDown) return;
      pointerDown = false;
      canvas.classList.remove("dragging");
      if (moved) {
        engine.triggerImpulse("land");
        moved = false;
        return;
      }
      // Clean direct tap on companion character!
      const now = Date.now();
      if (voice.isSpeaking) {
        // Instant 0ms barge-in when speaking
        voice.bargeIn();
        engine.triggerImpulse("tap");
        lastTapMs = 0;
        return;
      }
      if (now - lastTapMs < 280) {
        if (singleTapTimer) { clearTimeout(singleTapTimer); singleTapTimer = null; }
        lastTapMs = 0;
        focusMainWindow();
        engine.triggerImpulse("happy");
        return;
      }
      lastTapMs = now;
      singleTapTimer = setTimeout(() => {
        singleTapTimer = null;
        if (voice.isActive) {
          engine.triggerImpulse("tap");
          emotions.setVoiceState("listening", "我在听呢，直接说就行～");
        } else {
          engine.triggerImpulse("wake");
          void voice.startCall().catch((err) => {
            telemetry = { ...telemetry, lastError: err instanceof Error ? err.message : String(err) };
            refreshControls();
          });
        }
      }, 260);
    });
  } else {
    const shell = document.createElement("div");
    shell.className = "studio-shell";

    const stage = document.createElement("div");
    stage.className = "studio-stage";
    canvas.className = "studio-canvas";
    captionEl.className = "muted";
    statusLineEl.className = "muted";

    const stageBtns = document.createElement("div");
    stageBtns.className = "row";
    micBtn = document.createElement("button");
    micBtn.className = "btn primary";
    micBtn.textContent = "开始语音对讲";
    stopBtn = document.createElement("button");
    stopBtn.className = "btn";
    stopBtn.textContent = "立即打断";
    stageBtns.append(micBtn, stopBtn);

    const popBtn = document.createElement("button");
    popBtn.className = "btn";
    popBtn.textContent = "弹出到桌面浮窗";
    popBtn.style.display = desktopOverlay?.show ? "" : "none";
    popBtn.onclick = () => {
      const dims = OVERLAY_SIZE_DIMENSIONS[config.overlaySize];
      if (desktopOverlay?.show) void desktopOverlay.show({ pluginId: "@chengzhiyi/pi-companion", width: dims.width, height: dims.height });
      else void hostBridge.desktopOverlayShow();
    };
    stageBtns.append(popBtn);
    if (!desktopOverlay?.show && hostBridge.connected) {
      void hostBridge.desktopOverlayStatus().then((st) => {
        if (st.supported) popBtn.style.display = "";
      });
    }

    stage.append(canvas, captionEl, stageBtns, statusLineEl);

    const controls = document.createElement("div");
    controls.className = "studio-controls";

    // Card 1: Avatar Pack Switcher, Size Preset & Importer
    const avatarCard = document.createElement("div");
    avatarCard.className = "card";
    const hAvatar = document.createElement("h3");
    hAvatar.textContent = "3D 形象与浮窗尺寸（支持 .vrm / .glb + avatar.json）";
    const avatarRow = document.createElement("div");
    avatarRow.className = "row";
    const fileInput = document.createElement("input");
    fileInput.type = "file";
    fileInput.accept = ".glb,.vrm";
    fileInput.style.display = "none";
    const importBtn = document.createElement("button");
    importBtn.className = "btn";
    importBtn.textContent = "导入本地 .glb / .vrm";
    importBtn.onclick = () => fileInput.click();

    for (const sz of SIZE_ORDER) {
      const dims = OVERLAY_SIZE_DIMENSIONS[sz];
      const opt = document.createElement("option");
      opt.value = sz;
      opt.textContent = `桌面浮窗：${dims.label} (${dims.width}×${dims.height})`;
      sizeSelectEl.append(opt);
    }
    sizeSelectEl.value = config.overlaySize;
    sizeSelectEl.onchange = () => {
      const next = sizeSelectEl.value as CompanionOverlaySize;
      applyOverlaySize(next, true);
    };

    avatarRow.append(avatarSelectEl, sizeSelectEl, importBtn, fileInput);
    metricsEl.className = "muted";
    avatarCard.append(hAvatar, avatarRow, metricsEl);

    // Card 2: Emotion preview buttons
    const emoCard = document.createElement("div");
    emoCard.className = "card";
    const hEmo = document.createElement("h3");
    hEmo.textContent = "实时情绪测试（自动同步 Agent 状态）";
    const emoRow = document.createElement("div");
    emoRow.className = "row";
    for (const emo of COMPANION_EMOTIONS) {
      const b = document.createElement("button");
      b.className = "btn";
      b.textContent = emo;
      b.onclick = () => {
        emotions.setManualReaction(emo, `预览情绪：${emo}`);
        engine.triggerImpulse("tap");
      };
      emoRow.append(b);
    }
    emoCard.append(hEmo, emoRow);

    // Card 3: Voice Account Diagnostics
    const voiceCard = document.createElement("div");
    voiceCard.className = "card";
    const hVoice = document.createElement("h3");
    hVoice.textContent = "语音账号复用状态（来自 pi-webapp ModelRuntime）";
    voiceCard.append(hVoice, capsListEl);

    controls.append(avatarCard, emoCard, voiceCard);
    shell.append(stage, controls);
    root.append(shell);

    engine = new CompanionAvatarEngine(canvas, 320, 300, { deferDefaultAvatar });

    fileInput.onchange = async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      const buf = await file.arrayBuffer();
      const loaded = await engine.loadModelBuffer(buf);
      hostBridge.notify(`已加载 3D 模型 ${file.name}（${loaded.triangles} 面）`, "info");
      if (hostBridge.connected) {
        const bytes = new Uint8Array(buf);
        let bin = "";
        for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
        const imported = await hostBridge.invokeAction<{ path: string }>("avatar_import", {
          fileName: file.name,
          modelBase64: btoa(bin),
        }).catch(() => null);
        if (imported?.path) {
          await hostBridge.invokeAction("configure", { activeAvatar: imported.path }).catch(() => {});
          await loadStatus();
        }
      }
      refreshControls();
    };

    avatarSelectEl.onchange = async () => {
      const target = avatarSelectEl.value;
      await applyAvatar(target);
      if (hostBridge.connected) {
        await hostBridge.invokeAction("configure", { activeAvatar: target }).catch(() => {});
      }
    };
  }

  voice = new CompanionVoiceController(
    hostBridge,
    emotions,
    config,
    (rms) => engine.setLipRms(rms),
    (next) => { telemetry = next; refreshControls(); },
  );

  micBtn.onclick = (ev) => {
    ev.stopPropagation();
    if (voice.isActive) {
      voice.stopCall();
      engine.triggerImpulse("land");
    } else {
      engine.triggerImpulse("wake");
      void voice.startCall().catch((err) => {
        telemetry = { ...telemetry, lastError: err instanceof Error ? err.message : String(err) };
        refreshControls();
      });
    }
  };
  stopBtn.onclick = (ev) => {
    ev.stopPropagation();
    voice.bargeIn();
    engine.triggerImpulse("tap");
  };

  emotions.subscribe((snap) => {
    engine.setEmotion(snap.emotion);
    engine.setTargetFps(snap.targetFps);
    captionEl.textContent = snap.caption;
    if (isOverlay) {
      captionEl.classList.toggle("visible", Boolean(snap.caption));
      captionEl.classList.toggle("actionable", snap.actionable);
      captionEl.title = snap.actionable ? "点击回到主窗口查看" : "";
    }
    refreshControls();
  });

  desktopOverlay?.onPowerState?.((state) => emotions.setPowerState(state));
  desktopOverlay?.onWakeShortcut?.(() => {
    engine.triggerImpulse("wake");
    if (voice.isActive) voice.bargeIn();
    else void voice.startCall().catch(() => {});
  });
  desktopOverlay?.onCursor?.((pos) => engine.setGlobalCursorOffset(pos.dx, pos.dy));

  hostBridge.onDesktopOverlayPower = (state) => emotions.setPowerState(state);
  hostBridge.onDesktopOverlayWake = () => {
    engine.triggerImpulse("wake");
    if (voice.isActive) voice.bargeIn();
    else void voice.startCall().catch(() => {});
  };
  hostBridge.onDesktopOverlayCursor = (pos) => engine.setGlobalCursorOffset(pos.dx, pos.dy);

  async function applyAvatar(target: string): Promise<void> {
    if (target === "builtin:orb" || !hostBridge.connected) {
      voice.updateVoiceHint(undefined);
      engine.loadBuiltinOrb();
      startupLoader.markLoaded("builtin:orb");
      void avatarCache.clear().catch(() => {});
      refreshControls();
      return;
    }
    try {
      const loaded = await hostBridge.invokeAction<{ hash?: string; modelBase64: string; manifest?: AvatarPackManifest }>("avatar_load", { path: target });
      const buffer = base64ToArrayBuffer(loaded.modelBase64);
      voice.updateVoiceHint(loaded.manifest?.voiceHint);
      await engine.loadModelBuffer(buffer.slice(0), loaded.manifest);
      startupLoader.markLoaded(`${target}@${loaded.hash ?? ""}`);
      if (loaded.hash) {
        void avatarCache.write({
          path: target,
          hash: loaded.hash,
          ...(loaded.manifest ? { manifest: loaded.manifest } : {}),
          buffer,
        }).catch(() => {});
      }
      refreshControls();
    } catch (err) {
      voice.updateVoiceHint(undefined);
      hostBridge.notify(`加载角色失败，已回退默认形象：${err instanceof Error ? err.message : String(err)}`, "error");
      engine.loadBuiltinOrb();
      startupLoader.markLoaded("builtin:orb");
    }
  }

  function renderAvatarOptions(): void {
    if (isOverlay) return;
    avatarSelectEl.replaceChildren();
    const defOpt = document.createElement("option");
    defOpt.value = "builtin:orb";
    defOpt.textContent = "默认中性形象 (Builtin Orb)";
    avatarSelectEl.append(defOpt);
    for (const a of avatars) {
      const opt = document.createElement("option");
      opt.value = a.path;
      opt.textContent = `${a.path} (${a.format})`;
      avatarSelectEl.append(opt);
    }
    avatarSelectEl.value = config.activeAvatar;
  }

  function renderVoiceCaps(): void {
    if (isOverlay || !voiceCaps) return;
    capsListEl.replaceChildren();
    const rec = document.createElement("div");
    rec.className = "muted";
    rec.textContent = `当前推荐语音轨：${voiceCaps.recommendedTrack}`;
    capsListEl.append(rec);
    const list = document.createElement("div");
    list.className = "row";
    for (const p of voiceCaps.providers) {
      const span = document.createElement("span");
      span.className = p.authState === "ready" ? "pill" : p.authState === "billing_depleted" ? "pill err" : "pill warn";
      span.textContent = `${p.provider}: ${p.authState}`;
      if (p.reason) span.title = p.reason;
      list.append(span);
    }
    capsListEl.append(list);
  }

  let secondaryInFlight: Promise<void> | null = null;
  function loadSecondaryStatus(): Promise<void> {
    if (!hostBridge.connected) return Promise.resolve();
    if (secondaryInFlight) return secondaryInFlight;
    const tasks: Array<Promise<unknown>> = [
      hostBridge.invokeAction<HostedVoiceCapabilitiesResult>("voice_capabilities", {})
        .then((caps) => {
          voiceCaps = caps;
          voice.updateCapabilities(voiceCaps);
          renderVoiceCaps();
          refreshControls();
        })
        .catch(() => {}),
    ];
    if (!isOverlay) {
      tasks.push(
        hostBridge.invokeAction<AvatarListPayload>("avatar_list", {})
          .then((res) => {
            avatars = res?.avatars ?? [];
            renderAvatarOptions();
          })
          .catch(() => {}),
      );
    }
    const pending = Promise.all(tasks).then(() => undefined);
    secondaryInFlight = pending.finally(() => {
      if (secondaryInFlight === pending) secondaryInFlight = null;
    });
    return secondaryInFlight;
  }

  const startupLoader = createAvatarStartupLoader({
    cache: avatarCache,
    fetchBootstrap: (cacheHint) => hostBridge.invokeAction<BootstrapPayload>("bootstrap", cacheHint ?? {}),
    fetchSecondary: () => loadSecondaryStatus(),
    onConfig(nextConfig) {
      config = nextConfig;
      voice.updateConfig(config);
      applyOverlaySize(config.overlaySize, false);
      renderAvatarOptions();
    },
    onVoiceHint(hint) {
      voice.updateVoiceHint(hint);
    },
    async loadModelBuffer(buffer, manifest) {
      await engine.loadModelBuffer(buffer, manifest);
      refreshControls();
    },
    loadBuiltinOrb() {
      engine.loadBuiltinOrb();
      refreshControls();
    },
    notifyError(message) {
      hostBridge.notify(message, "error");
    },
  });

  async function loadStatus(): Promise<void> {
    if (!hostBridge.connected) return;
    await startupLoader.sync();
  }

  hostBridge.onMountChange = (mount) => {
    const shell = root.querySelector(".studio-shell");
    if (shell) shell.classList.toggle("dark", mount.theme === "dark");
    void loadStatus();
  };

  hostBridge.onSessionActivity = (event) => {
    emotions.onSessionActivity(event);
    voice.onSessionActivity(event);
  };

  if (hostBridge.connected) {
    const shell = root.querySelector(".studio-shell");
    if (shell && hostBridge.mount) shell.classList.toggle("dark", hostBridge.mount.theme === "dark");
    void loadStatus();
  } else if (!engine.hasAvatar()) {
    // Safety fallback if hosted handshake timed out so canvas is never stuck transparent
    engine.loadBuiltinOrb();
    startupLoader.markLoaded("builtin:orb");
    refreshControls();
  }

  setInterval(refreshControls, 1500);
}

void bootstrap();
