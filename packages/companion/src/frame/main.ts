import type { HostedVoiceCapabilitiesResult } from "@chengzhiyi/pi-web-protocol";
import {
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
import { createOverlayDragController } from "./overlay-drag.ts";
import { base64ToArrayBuffer, createAvatarStartupLoader, type BootstrapPayload } from "./startup-loader.ts";
import { describeVoiceReadiness, formatAvatarLabel } from "./ui-helpers.ts";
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
const POPOVER_MIN_WIDTH = 264;
const POPOVER_MIN_HEIGHT = 356;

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
const ICON_MIC_OFF = [
  "M2 2l20 20",
  "M18.89 13.23A7.12 7.12 0 0 0 19 12v-2",
  "M5 10v2a7 7 0 0 0 12 5",
  "M15 9.34V6a3 3 0 0 0-5.68-1.33",
  "M9 9v3a3 3 0 0 0 5.12 2.12",
  "M12 19v3",
];
// Crisp horizontal downward handset (universal hang-up silhouette, clearly legible at 12-13px)
const ICON_PHONE_OFF = [
  "M3 14.5c2.5-2.6 5.6-4 9-4s6.5 1.4 9 4",
  "M3 14.5l1.5 2a1.4 1.4 0 0 0 2 .2l1.8-1.3c.4-.3.5-.8.3-1.3",
  "M21 14.5l-1.5 2a1.4 1.4 0 0 1-2 .2l-1.8-1.3c-.4-.3-.5-.8-.3-1.3",
];
const ICON_STOP = ["M8.5 7.5h7a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1h-7a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z"];
const ICON_SETTINGS = [
  "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z",
  "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z",
];
const ICON_WINDOW = ["M4 5h16v14H4z", "M4 9h16"];
const ICON_MINIMIZE = ["M5 12h14"];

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
  const deferDefaultAvatar = hostBridge.isHosted;
  const avatarCache = createIndexedDbAvatarCache();
  const emotions = new EmotionDirector();

  let config: CompanionConfig = { ...DEFAULT_COMPANION_CONFIG };
  let voiceCaps: HostedVoiceCapabilitiesResult | null = null;
  let avatars: AvatarListPayload["avatars"] = [];
  let telemetry: VoiceTelemetry = { activeTrack: "idle", lastTtfaMs: null, lastBargeInMs: null, lastError: null };
  let isDesktopMode = Boolean(desktopOverlay?.focusMain);
  let popoverOpen = false;

  const canvas = document.createElement("canvas");
  let engine: CompanionAvatarEngine;
  let voice: CompanionVoiceController;

  const captionSlotEl = document.createElement("div");
  const captionEl = document.createElement("div");
  const captionTextEl = document.createElement("span");
  const avatarSelectEl = document.createElement("select");
  const fileInput = document.createElement("input");
  fileInput.type = "file";
  fileInput.accept = ".glb,.vrm";
  fileInput.style.display = "none";

  let micBtn: HTMLButtonElement | null = null;
  let muteBtn: HTMLButtonElement | null = null;
  let stopBtn: HTMLButtonElement | null = null;
  let settingsBtn: HTMLButtonElement | null = null;
  let mainBtn: HTMLButtonElement | null = null;
  let hideBtn: HTMLButtonElement | null = null;
  let liveWaveEl: HTMLDivElement | null = null;
  let liveWaveBars: HTMLSpanElement[] = [];
  let dockEl: HTMLDivElement | null = null;
  let popoverEl: HTMLDivElement | null = null;
  let overlayShellEl: HTMLDivElement | null = null;
  let voiceDotEl: HTMLSpanElement | null = null;
  let voiceTextEl: HTMLSpanElement | null = null;
  const sizeSegButtons = new Map<CompanionOverlaySize, HTMLButtonElement>();
  let dockPinnedUntil = 0;

  const setOverlayBounds = (bounds: { x?: number; y?: number; width?: number; height?: number }) => {
    if (desktopOverlay?.setBounds) desktopOverlay.setBounds(bounds);
    else if (hostBridge.connected) hostBridge.desktopOverlaySetBounds(bounds);
  };

  const setOverlayIgnoreMouse = (ignore: boolean) => {
    if (desktopOverlay?.setIgnoreMouse) desktopOverlay.setIgnoreMouse(ignore);
    else if (hostBridge.connected) hostBridge.desktopOverlayIgnoreMouse(ignore);
  };

  const focusMainWindow = () => {
    if (desktopOverlay?.focusMain) desktopOverlay.focusMain();
    else if (hostBridge.connected) hostBridge.desktopOverlayFocusMain();
  };

  const syncCanvasSize = () => {
    if (!engine) return;
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(100, Math.round(rect.width || window.innerWidth || OVERLAY_SIZE_DIMENSIONS[config.overlaySize].width));
    const h = Math.max(100, Math.round(rect.height || window.innerHeight || OVERLAY_SIZE_DIMENSIONS[config.overlaySize].height));
    engine.resize(w, h);
  };

  const syncOverlayBounds = () => {
    if (!isOverlay) return;
    const dims = OVERLAY_SIZE_DIMENSIONS[config.overlaySize];
    if (popoverOpen) {
      setOverlayBounds({
        width: Math.max(dims.width, POPOVER_MIN_WIDTH),
        height: Math.max(dims.height, POPOVER_MIN_HEIGHT),
      });
    } else {
      setOverlayBounds({ width: dims.width, height: dims.height });
    }
  };

  const setPopoverOpen = (next: boolean) => {
    if (!isOverlay || !overlayShellEl || popoverOpen === next) return;
    popoverOpen = next;
    overlayShellEl.classList.toggle("popover-open", popoverOpen);
    settingsBtn?.classList.toggle("active", popoverOpen);
    if (popoverOpen) {
      setOverlayIgnoreMouse(false);
      void refreshAvatarList();
    }
    syncOverlayBounds();
    requestAnimationFrame(syncCanvasSize);
  };

  const applyOverlaySize = (size: CompanionOverlaySize, persist: boolean) => {
    config = { ...config, overlaySize: size };
    if (isOverlay) {
      syncOverlayBounds();
    }
    for (const [sz, btn] of sizeSegButtons) {
      btn.classList.toggle("active", sz === size);
    }
    if (persist && hostBridge.connected) {
      void hostBridge.invokeAction("configure", { overlaySize: size }).catch(() => {});
    }
  };

  const stepOverlaySize = (delta: 1 | -1) => {
    const idx = SIZE_ORDER.indexOf(config.overlaySize);
    const nextIdx = (idx + delta + SIZE_ORDER.length) % SIZE_ORDER.length;
    applyOverlaySize(SIZE_ORDER[nextIdx]!, true);
    engine.triggerImpulse("tap");
  };

  const renderVoiceSummary = () => {
    if (!voiceDotEl || !voiceTextEl) return;
    const summary = describeVoiceReadiness(voiceCaps, {
      isDesktop: isDesktopMode,
      shortcut: config.shortcut,
    });
    voiceDotEl.className = `pop-dot ${summary.tone}`;
    voiceTextEl.textContent = summary.text;
  };

  const syncDesktopModeChrome = () => {
    if (mainBtn) mainBtn.classList.toggle("hidden", !isDesktopMode);
    if (hideBtn) {
      hideBtn.title = isDesktopMode ? "隐藏桌面浮窗（可在系统托盘唤回）" : "暂时收起到角落";
    }
    renderVoiceSummary();
  };

  const updateLiveWave = (level: number) => {
    if (!liveWaveEl || !liveWaveBars.length) return;
    const norm = Math.min(1, Math.max(0, level * 14));
    const hCenter = Math.round(4 + norm * 10);
    const hSide = Math.round(4 + norm * 6.5);
    liveWaveBars[0]!.style.height = `${hSide}px`;
    liveWaveBars[1]!.style.height = `${hCenter}px`;
    liveWaveBars[2]!.style.height = `${Math.max(4, hSide - 1)}px`;
  };

  const refreshControls = () => {
    if (micBtn && isOverlay) {
      setButtonIcon(micBtn, voice?.isActive ? ICON_PHONE_OFF : ICON_MIC);
      micBtn.className = voice?.isActive ? "dock-btn danger" : "dock-btn primary";
      micBtn.title = voice?.isActive
        ? "挂断语音对讲"
        : isDesktopMode
          ? `开始语音对讲 (${config.shortcut || "Alt+Space"})`
          : "开始语音对讲";
    }
    if (muteBtn && isOverlay) {
      muteBtn.classList.toggle("hidden", !voice?.isActive);
      const muted = Boolean(voice?.isMuted);
      setButtonIcon(muteBtn, muted ? ICON_MIC_OFF : ICON_MIC);
      muteBtn.classList.toggle("muted", muted);
      muteBtn.title = muted ? "取消静音" : "临时静音";
    }
    if (stopBtn && isOverlay) {
      stopBtn.classList.toggle("hidden", !voice?.isSpeaking);
      stopBtn.classList.toggle("speaking-stop", Boolean(voice?.isSpeaking));
    }
    if (liveWaveEl) {
      liveWaveEl.classList.toggle("visible", Boolean(voice?.isActive));
      liveWaveEl.classList.toggle("speaking", Boolean(voice?.isSpeaking));
      liveWaveEl.classList.toggle("muted", Boolean(voice?.isActive && voice?.isMuted));
      liveWaveEl.classList.toggle("dispatching", Boolean(voice?.isActive && voice?.isDispatching && !voice?.isSpeaking));
      if (!voice?.isActive || voice?.isMuted) updateLiveWave(0);
    }
  };

  const handleImportFile = async (file: File) => {
    const buf = await file.arrayBuffer();
    await engine.loadModelBuffer(buf.slice(0));
    hostBridge.notify(`已更换形象：${formatAvatarLabel(file.name)}`, "info");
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
        await Promise.all([loadStatus(), refreshAvatarList()]);
      }
    }
  };

  fileInput.onchange = () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    void handleImportFile(file).catch((err) => {
      hostBridge.notify(`导入形象失败：${err instanceof Error ? err.message : String(err)}`, "error");
    });
  };

  avatarSelectEl.onchange = async () => {
    const target = avatarSelectEl.value;
    await applyAvatar(target);
    if (hostBridge.connected) {
      await hostBridge.invokeAction("configure", { activeAvatar: target }).catch(() => {});
    }
  };

  if (isOverlay) {
    const shell = document.createElement("div");
    shell.className = "overlay-shell";
    overlayShellEl = shell;
    canvas.className = "overlay-canvas";
    captionSlotEl.className = "overlay-caption-slot";
    captionEl.className = "overlay-caption";
    captionTextEl.className = "overlay-caption-text";
    captionEl.append(captionTextEl);
    captionSlotEl.append(captionEl);
    captionEl.onclick = () => {
      if (captionEl.classList.contains("actionable")) {
        if (isDesktopMode) focusMainWindow();
        emotions.clearCaption();
        engine.triggerImpulse("happy");
      }
    };

    // Compact frosted quick-settings popover (only Avatar, Size, plain Voice status)
    const popover = document.createElement("div");
    popover.className = "overlay-popover";
    popoverEl = popover;
    popover.addEventListener("pointerdown", (e) => e.stopPropagation());
    popover.addEventListener("pointerup", (e) => e.stopPropagation());
    popover.addEventListener("mousedown", (e) => e.stopPropagation());
    popover.addEventListener("mouseup", (e) => e.stopPropagation());
    popover.addEventListener("click", (e) => e.stopPropagation());

    const avatarRow = document.createElement("div");
    avatarRow.className = "pop-row";
    const avatarLabel = document.createElement("span");
    avatarLabel.className = "pop-label";
    avatarLabel.textContent = "形象";
    avatarSelectEl.className = "pop-select";
    avatarSelectEl.setAttribute("aria-label", "选择形象");
    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.className = "pop-btn";
    importBtn.textContent = "导入";
    importBtn.title = "导入本地 .vrm 或 .glb 模型";
    importBtn.onclick = () => fileInput.click();
    avatarRow.append(avatarLabel, avatarSelectEl, importBtn, fileInput);

    const sizeRow = document.createElement("div");
    sizeRow.className = "pop-row";
    const sizeLabel = document.createElement("span");
    sizeLabel.className = "pop-label";
    sizeLabel.textContent = "大小";
    const seg = document.createElement("div");
    seg.className = "pop-seg";
    for (const sz of SIZE_ORDER) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pop-seg-btn${sz === config.overlaySize ? " active" : ""}`;
      btn.textContent = OVERLAY_SIZE_DIMENSIONS[sz].label;
      btn.onclick = () => {
        applyOverlaySize(sz, true);
        engine.triggerImpulse("tap");
      };
      sizeSegButtons.set(sz, btn);
      seg.append(btn);
    }
    sizeRow.append(sizeLabel, seg);

    const voiceRow = document.createElement("div");
    voiceRow.className = "pop-voice";
    voiceDotEl = document.createElement("span");
    voiceDotEl.className = "pop-dot muted";
    voiceTextEl = document.createElement("span");
    voiceRow.append(voiceDotEl, voiceTextEl);

    popover.append(avatarRow, sizeRow, voiceRow);

    liveWaveEl = document.createElement("div");
    liveWaveEl.className = "overlay-live-wave";
    liveWaveBars = [0, 1, 2].map(() => {
      const bar = document.createElement("span");
      bar.className = "wave-bar";
      liveWaveEl!.append(bar);
      return bar;
    });

    const dock = document.createElement("div");
    dock.className = "overlay-dock";
    dockEl = dock;
    dock.addEventListener("pointerdown", (e) => e.stopPropagation());
    dock.addEventListener("pointerup", (e) => e.stopPropagation());

    micBtn = document.createElement("button");
    micBtn.type = "button";
    micBtn.className = "dock-btn primary";
    setButtonIcon(micBtn, ICON_MIC);
    micBtn.title = "开始语音对讲";

    muteBtn = document.createElement("button");
    muteBtn.type = "button";
    muteBtn.className = "dock-btn hidden";
    setButtonIcon(muteBtn, ICON_MIC);
    muteBtn.title = "临时静音";

    stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "dock-btn hidden";
    setButtonIcon(stopBtn, ICON_STOP);
    stopBtn.title = "立即打断";

    settingsBtn = document.createElement("button");
    settingsBtn.type = "button";
    settingsBtn.className = "dock-btn";
    setButtonIcon(settingsBtn, ICON_SETTINGS);
    settingsBtn.title = "更换形象、调整大小与语音状态";
    settingsBtn.onclick = (ev) => {
      ev.stopPropagation();
      setPopoverOpen(!popoverOpen);
    };

    mainBtn = document.createElement("button");
    mainBtn.type = "button";
    mainBtn.className = `dock-btn${isDesktopMode ? "" : " hidden"}`;
    setButtonIcon(mainBtn, ICON_WINDOW);
    mainBtn.title = "打开主窗口（也可双击角色）";
    mainBtn.onclick = (ev) => {
      ev.stopPropagation();
      focusMainWindow();
      engine.triggerImpulse("happy");
    };

    hideBtn = document.createElement("button");
    hideBtn.type = "button";
    hideBtn.className = "dock-btn";
    setButtonIcon(hideBtn, ICON_MINIMIZE);
    hideBtn.title = isDesktopMode ? "隐藏桌面浮窗（可在系统托盘唤回）" : "暂时收起到角落";
    hideBtn.onclick = (ev) => {
      ev.stopPropagation();
      if (popoverOpen) setPopoverOpen(false);
      if (desktopOverlay?.hide) void desktopOverlay.hide();
      else void hostBridge.desktopOverlayHide();
    };

    const dockSep = document.createElement("span");
    dockSep.className = "dock-sep";
    dockSep.setAttribute("aria-hidden", "true");

    dock.append(micBtn, muteBtn, stopBtn, dockSep, settingsBtn, mainBtn, hideBtn);
    shell.append(canvas, popover, captionSlotEl, liveWaveEl, dock);
    root.append(shell);

    const initDims = OVERLAY_SIZE_DIMENSIONS[config.overlaySize];
    engine = new CompanionAvatarEngine(
      canvas,
      Math.max(120, window.innerWidth || initDims.width),
      Math.max(120, window.innerHeight || initDims.height),
      { deferDefaultAvatar },
    );
    window.addEventListener("resize", syncCanvasSize);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && popoverOpen) setPopoverOpen(false);
    });

    const moveOverlayBy = (dx: number, dy: number): Promise<unknown> | void => {
      if (desktopOverlay?.moveBy) {
        desktopOverlay.moveBy(dx, dy);
        return;
      }
      if (hostBridge.connected) return hostBridge.desktopOverlayMoveBy(dx, dy);
    };

    // Smart hit-testing: tight silhouette click-through + zero-chrome hover reveal + unified pointer/touch drag physics
    let ignoreMouse = false;
    let singleTapTimer: ReturnType<typeof setTimeout> | null = null;
    let dockPinTimer: ReturnType<typeof setTimeout> | null = null;
    let lastTapMs = 0;
    let hoveredInside = false;
    let dockOpenAtDown = false;

    const updateDockOpen = (inside: boolean) => {
      hoveredInside = inside;
      const open = inside || popoverOpen || Date.now() < dockPinnedUntil;
      shell.classList.toggle("dock-open", open);
      emotions.setHovered(inside);
    };

    const pinDock = (durationMs: number) => {
      dockPinnedUntil = Date.now() + durationMs;
      updateDockOpen(hoveredInside);
      if (dockPinTimer) clearTimeout(dockPinTimer);
      dockPinTimer = setTimeout(() => {
        dockPinTimer = null;
        if (!hoveredInside && !popoverOpen && Date.now() >= dockPinnedUntil) {
          updateDockOpen(false);
        }
      }, durationMs + 60);
    };

    const drag = createOverlayDragController({
      isDesktopWindow: () => Boolean(desktopOverlay?.moveBy),
      moveBy: moveOverlayBy,
      onDragStart: () => {
        canvas.classList.add("dragging");
        emotions.setDragging(true);
      },
      onDragVelocity: (dx, dy) => {
        engine.setDragVelocity(dx, dy);
      },
      onDragEnd: () => {
        emotions.setDragging(false);
        engine.triggerImpulse("land");
      },
    });

    const hitTestPoint = (clientX: number, clientY: number): boolean => {
      if (popoverOpen && popoverEl) {
        const pr = popoverEl.getBoundingClientRect();
        if (clientX >= pr.left - 4 && clientX <= pr.right + 4 && clientY >= pr.top - 4 && clientY <= pr.bottom + 4) {
          return true;
        }
      }
      const cr = canvas.getBoundingClientRect();
      const hit = engine.projectedHitBox(cr.width || window.innerWidth || initDims.width, cr.height || window.innerHeight || initDims.height);
      const localX = clientX - cr.left;
      const localY = clientY - cr.top;
      if (localX >= hit.x1 && localX <= hit.x2 && localY >= hit.y1 && localY <= hit.y2) {
        return true;
      }
      if ((shell.classList.contains("dock-open") || popoverOpen) && dockEl) {
        const dr = dockEl.getBoundingClientRect();
        const pad = 6;
        if (clientX >= dr.left - pad && clientX <= dr.right + pad && clientY >= dr.top - pad && clientY <= dr.bottom + pad) {
          return true;
        }
      }
      if (!popoverOpen && captionEl.classList.contains("visible") && captionEl.classList.contains("actionable")) {
        const capRect = captionEl.getBoundingClientRect();
        if (clientX >= capRect.left && clientX <= capRect.right && clientY >= capRect.top && clientY <= capRect.bottom) {
          return true;
        }
      }
      return false;
    };

    shell.addEventListener("mouseleave", () => {
      if (!drag.isActive() && !popoverOpen) {
        updateDockOpen(false);
        if (!ignoreMouse) {
          ignoreMouse = true;
          setOverlayIgnoreMouse(true);
        }
      }
    });

    shell.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      pinDock(4200);
    });

    shell.addEventListener("wheel", (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      stepOverlaySize(e.deltaY < 0 ? 1 : -1);
    }, { passive: false });

    canvas.addEventListener("touchmove", (e) => {
      if (drag.isActive()) e.preventDefault();
    }, { passive: false });

    window.addEventListener("pointermove", (e) => {
      const w = window.innerWidth || initDims.width;
      const h = window.innerHeight || initDims.height;
      engine.setPointerLookAt((e.clientX / w) * 2 - 1, (e.clientY / h) * 2 - 1);
      const dragMove = drag.move(e);
      if (dragMove.handled) {
        if (dragMove.moved && e.cancelable) e.preventDefault();
        return;
      }
      if (e.pointerType !== "mouse") return;
      if (popoverOpen) {
        if (ignoreMouse) {
          ignoreMouse = false;
          setOverlayIgnoreMouse(false);
        }
        updateDockOpen(true);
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

    canvas.addEventListener("pointerdown", (e) => {
      if (!drag.start(e)) return;
      dockOpenAtDown = shell.classList.contains("dock-open");
      try { canvas.setPointerCapture(e.pointerId); } catch {}
    });

    const finishPointer = (e: PointerEvent, cancelled: boolean) => {
      const result = drag.end(e.pointerId, cancelled);
      if (!result.handled) return;
      try {
        if (canvas.hasPointerCapture?.(e.pointerId)) canvas.releasePointerCapture(e.pointerId);
      } catch {}
      canvas.classList.remove("dragging");
      if (result.moved || result.cancelled) return;
      if (popoverOpen) {
        setPopoverOpen(false);
        return;
      }
      // Clean direct tap on companion character!
      const now = Date.now();
      if (voice.isSpeaking) {
        voice.bargeIn();
        engine.triggerImpulse("tap");
        lastTapMs = 0;
        return;
      }
      // On touchscreens (no hover), first tap reveals the control dock instead of unexpectedly starting a voice call.
      if (result.pointerType !== "mouse" && !dockOpenAtDown && !voice.isActive) {
        pinDock(5500);
        engine.triggerImpulse("tap");
        return;
      }
      if (result.pointerType !== "mouse") {
        pinDock(5500);
      }
      if (isDesktopMode && now - lastTapMs < 280) {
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
      }, isDesktopMode ? 260 : 0);
    };

    window.addEventListener("pointerup", (e) => finishPointer(e, false));
    window.addEventListener("pointercancel", (e) => finishPointer(e, true));
    canvas.addEventListener("lostpointercapture", (e) => {
      if (drag.isActive(e.pointerId)) finishPointer(e, true);
    });
  } else {
    // Minimal migration fallback (only seen if an older session still had a persisted workspace tab)
    const shell = document.createElement("div");
    shell.className = "fallback-shell";

    const card = document.createElement("div");
    card.className = "fallback-card";

    canvas.className = "fallback-canvas";
    const title = document.createElement("h3");
    title.className = "fallback-title";
    title.textContent = "3D Companion 已切换为轻量悬浮模式";

    const desc = document.createElement("p");
    desc.className = "fallback-desc";
    desc.textContent = "启用插件后形象会自动浮现，你可以直接关闭这个标签页，或在悬浮形象的 ⚙ 里随时更换模型。";

    const showBtn = document.createElement("button");
    showBtn.type = "button";
    showBtn.className = "btn primary";
    showBtn.textContent = "显示悬浮形象";
    showBtn.onclick = () => {
      const dims = OVERLAY_SIZE_DIMENSIONS[config.overlaySize];
      if (desktopOverlay?.show) void desktopOverlay.show({ pluginId: "@chengzhiyi/pi-companion", width: dims.width, height: dims.height });
      else void hostBridge.desktopOverlayShow({ width: dims.width, height: dims.height });
    };

    const avatarRow = document.createElement("div");
    avatarRow.className = "fallback-row";
    avatarSelectEl.className = "fallback-select";
    avatarSelectEl.setAttribute("aria-label", "选择形象");
    const importBtn = document.createElement("button");
    importBtn.type = "button";
    importBtn.className = "btn";
    importBtn.textContent = "导入模型";
    importBtn.onclick = () => fileInput.click();
    avatarRow.append(avatarSelectEl, importBtn, fileInput);

    card.append(canvas, title, desc, showBtn, avatarRow);
    shell.append(card);
    root.append(shell);

    engine = new CompanionAvatarEngine(canvas, 180, 168, { deferDefaultAvatar });
  }

  voice = new CompanionVoiceController(
    hostBridge,
    emotions,
    config,
    (rms) => {
      engine.setLipRms(rms);
      if (voice?.isSpeaking) updateLiveWave(rms * 0.7);
    },
    (next) => { telemetry = next; refreshControls(); },
    (micRms) => {
      if (voice?.isActive && !voice?.isSpeaking && !voice?.isMuted) updateLiveWave(micRms);
    },
  );

  if (micBtn) {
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
  }
  if (muteBtn) {
    muteBtn.onclick = (ev) => {
      ev.stopPropagation();
      voice.setMuted(!voice.isMuted);
      refreshControls();
    };
  }
  if (stopBtn) {
    stopBtn.onclick = (ev) => {
      ev.stopPropagation();
      voice.bargeIn();
      engine.triggerImpulse("tap");
    };
  }

  emotions.subscribe((snap) => {
    engine.setEmotion(snap.emotion);
    engine.setTargetFps(snap.targetFps);
    captionTextEl.textContent = snap.caption;
    if (isOverlay) {
      captionEl.classList.toggle("visible", Boolean(snap.caption));
      captionEl.classList.toggle("actionable", snap.actionable);
      captionEl.title = snap.actionable && isDesktopMode ? "点击回到主窗口查看" : "";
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
      refreshControls();
      return;
    }
    try {
      const loaded = await hostBridge.invokeAction<{ modelBase64: string; hash?: string; manifest?: AvatarPackManifest }>("avatar_load", { path: target });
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
    avatarSelectEl.replaceChildren();
    const defOpt = document.createElement("option");
    defOpt.value = "builtin:orb";
    defOpt.textContent = "默认形象";
    avatarSelectEl.append(defOpt);
    for (const a of avatars) {
      const opt = document.createElement("option");
      opt.value = a.path;
      opt.textContent = formatAvatarLabel(a.path);
      avatarSelectEl.append(opt);
    }
    avatarSelectEl.value = config.activeAvatar;
  }

  async function refreshAvatarList(): Promise<void> {
    if (!hostBridge.connected) return;
    const res = await hostBridge.invokeAction<AvatarListPayload>("avatar_list", {}).catch(() => null);
    if (res?.avatars) {
      avatars = res.avatars;
      renderAvatarOptions();
    }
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
          renderVoiceSummary();
          refreshControls();
        })
        .catch(() => {}),
      hostBridge.desktopOverlayStatus()
        .then((overlayInfo) => {
          isDesktopMode = Boolean(desktopOverlay?.focusMain) || Boolean(overlayInfo?.supported);
          syncDesktopModeChrome();
        })
        .catch(() => {}),
      refreshAvatarList(),
    ];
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
      renderVoiceSummary();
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
    const fallbackShell = root.querySelector(".fallback-shell");
    if (fallbackShell) fallbackShell.classList.toggle("dark", mount.theme === "dark");
    void loadStatus();
  };

  hostBridge.onSessionActivity = (event) => {
    emotions.onSessionActivity(event);
    voice.onSessionActivity(event);
  };

  if (hostBridge.connected) {
    const fallbackShell = root.querySelector(".fallback-shell");
    if (fallbackShell && hostBridge.mount) fallbackShell.classList.toggle("dark", hostBridge.mount.theme === "dark");
    void loadStatus();
  } else if (!engine.hasAvatar()) {
    engine.loadBuiltinOrb();
    startupLoader.markLoaded("builtin:orb");
    refreshControls();
  }

  syncDesktopModeChrome();
  setInterval(refreshControls, 1500);
}

void bootstrap();
