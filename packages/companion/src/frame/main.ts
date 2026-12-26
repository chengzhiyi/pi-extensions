import type { HostedVoiceCapabilitiesResult } from "@chengzhiyi/pi-web-protocol";
import {
  COMPANION_EMOTIONS,
  DEFAULT_COMPANION_CONFIG,
  type AvatarPackManifest,
  type CompanionConfig,
  type CompanionState,
} from "../contract/types.ts";
import { CompanionAvatarEngine } from "./avatar-engine.ts";
import { EmotionDirector } from "./emotion-director.ts";
import { hostBridge } from "./host.ts";
import { CompanionVoiceController, type VoiceTelemetry } from "./voice-controller.ts";

interface DesktopOverlayApi {
  show?: (options?: { pluginId?: string }) => Promise<unknown>;
  hide?: () => Promise<unknown>;
  setIgnoreMouse?: (ignore: boolean) => void;
  moveBy?: (dx: number, dy: number) => void;
  onPowerState?: (cb: (state: { onBattery?: boolean; sleeping?: boolean }) => void) => () => void;
  onWakeShortcut?: (cb: () => void) => () => void;
}

const desktopOverlay = (window as unknown as { piDesktopOverlay?: DesktopOverlayApi }).piDesktopOverlay;

interface StatusPayload {
  state: CompanionState;
  voice: HostedVoiceCapabilitiesResult | null;
  avatars: Array<{ path: string; format: "glb" | "vrm" | "manifest"; size: number }>;
}

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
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
  let avatars: StatusPayload["avatars"] = [];
  let telemetry: VoiceTelemetry = { activeTrack: "idle", lastTtfaMs: null, lastBargeInMs: null, lastError: null };

  const canvas = document.createElement("canvas");
  let engine: CompanionAvatarEngine;
  let voice: CompanionVoiceController;

  const captionEl = document.createElement("div");
  const statusLineEl = document.createElement("div");
  const metricsEl = document.createElement("div");
  const avatarSelectEl = document.createElement("select");
  const capsListEl = document.createElement("div");
  let micBtn: HTMLButtonElement;
  let stopBtn: HTMLButtonElement;

  const refreshControls = () => {
    if (micBtn) {
      micBtn.textContent = voice?.isActive ? "挂断" : "语音对讲";
      micBtn.className = voice?.isActive
        ? (isOverlay ? "dock-btn danger" : "btn primary")
        : (isOverlay ? "dock-btn primary" : "btn primary");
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
    canvas.className = "overlay-canvas";
    captionEl.className = "overlay-caption";

    const dock = document.createElement("div");
    dock.className = "overlay-dock";
    micBtn = document.createElement("button");
    micBtn.className = "dock-btn primary";
    micBtn.textContent = "语音对讲";
    stopBtn = document.createElement("button");
    stopBtn.className = "dock-btn";
    stopBtn.textContent = "打断";
    const hideBtn = document.createElement("button");
    hideBtn.className = "dock-btn";
    hideBtn.textContent = "×";
    hideBtn.title = "隐藏桌面浮窗";
    hideBtn.onclick = () => {
      if (desktopOverlay?.hide) void desktopOverlay.hide();
      else void hostBridge.desktopOverlayHide();
    };
    dock.append(micBtn, stopBtn, hideBtn);
    shell.append(canvas, captionEl, dock);
    root.append(shell);

    engine = new CompanionAvatarEngine(canvas, Math.max(200, window.innerWidth || 260), Math.max(220, window.innerHeight || 300));
    window.addEventListener("resize", () => engine.resize(window.innerWidth, window.innerHeight));

    const moveOverlayBy = (dx: number, dy: number) => {
      if (desktopOverlay?.moveBy) desktopOverlay.moveBy(dx, dy);
      else if (hostBridge.connected) hostBridge.desktopOverlayMoveBy(dx, dy);
    };
    const setOverlayIgnoreMouse = (ignore: boolean) => {
      if (desktopOverlay?.setIgnoreMouse) desktopOverlay.setIgnoreMouse(ignore);
      else if (hostBridge.connected) hostBridge.desktopOverlayIgnoreMouse(ignore);
    };

    // Transparent desktop click-through + drag-to-move (works both directly & through hosted iframe bridge)
    let ignoreMouse = false;
    let dragging = false;
    let dragX = 0;
    let dragY = 0;
    shell.addEventListener("mouseenter", () => emotions.setHovered(true));
    shell.addEventListener("mouseleave", () => emotions.setHovered(false));
    window.addEventListener("mousemove", (e) => {
      const w = window.innerWidth || 260;
      const h = window.innerHeight || 300;
      engine.setPointerLookAt((e.clientX / w) * 2 - 1, (e.clientY / h) * 2 - 1);
      if (dragging) {
        const dx = e.screenX - dragX;
        const dy = e.screenY - dragY;
        if (dx !== 0 || dy !== 0) {
          moveOverlayBy(dx, dy);
          dragX = e.screenX;
          dragY = e.screenY;
        }
        return;
      }
      const hit = engine.projectedHitBox(w, h);
      const onDock = e.clientY >= h - 46;
      const inside = onDock || (e.clientX >= hit.x1 && e.clientX <= hit.x2 && e.clientY >= hit.y1 && e.clientY <= hit.y2);
      const nextIgnore = !inside;
      if (nextIgnore !== ignoreMouse) {
        ignoreMouse = nextIgnore;
        setOverlayIgnoreMouse(nextIgnore);
      }
    });
    canvas.addEventListener("mousedown", (e) => {
      dragging = true;
      dragX = e.screenX;
      dragY = e.screenY;
    });
    window.addEventListener("mouseup", () => { dragging = false; });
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
      if (desktopOverlay?.show) void desktopOverlay.show({ pluginId: "@chengzhiyi/pi-companion" });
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

    // Card 1: Avatar Pack Switcher & Importer
    const avatarCard = document.createElement("div");
    avatarCard.className = "card";
    const hAvatar = document.createElement("h3");
    hAvatar.textContent = "3D 形象切换（支持 .vrm / .glb + avatar.json）";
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
    avatarRow.append(avatarSelectEl, importBtn, fileInput);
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
      b.onclick = () => emotions.setManualReaction(emo, `预览情绪：${emo}`);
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

    engine = new CompanionAvatarEngine(canvas, 320, 300);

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

  micBtn.onclick = () => {
    if (voice.isActive) voice.stopCall();
    else void voice.startCall().catch((err) => {
      telemetry = { ...telemetry, lastError: err instanceof Error ? err.message : String(err) };
      refreshControls();
    });
  };
  stopBtn.onclick = () => voice.bargeIn();

  emotions.subscribe((snap) => {
    engine.setEmotion(snap.emotion);
    engine.setTargetFps(snap.targetFps);
    captionEl.textContent = snap.caption;
    if (isOverlay) captionEl.classList.toggle("visible", Boolean(snap.caption));
    refreshControls();
  });

  desktopOverlay?.onPowerState?.((state) => emotions.setPowerState(state));
  desktopOverlay?.onWakeShortcut?.(() => {
    if (voice.isActive) voice.bargeIn();
    else void voice.startCall().catch(() => {});
  });
  hostBridge.onDesktopOverlayPower = (state) => emotions.setPowerState(state);
  hostBridge.onDesktopOverlayWake = () => {
    if (voice.isActive) voice.bargeIn();
    else void voice.startCall().catch(() => {});
  };

  async function applyAvatar(target: string): Promise<void> {
    if (target === "builtin:orb" || !hostBridge.connected) {
      engine.loadBuiltinOrb();
      refreshControls();
      return;
    }
    try {
      const loaded = await hostBridge.invokeAction<{ modelBase64: string; manifest?: AvatarPackManifest }>("avatar_load", { path: target });
      await engine.loadModelBuffer(base64ToArrayBuffer(loaded.modelBase64), loaded.manifest);
      refreshControls();
    } catch (err) {
      hostBridge.notify(`加载角色失败，已回退默认形象：${err instanceof Error ? err.message : String(err)}`, "error");
      engine.loadBuiltinOrb();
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

  async function loadStatus(): Promise<void> {
    if (!hostBridge.connected) return;
    const status = await hostBridge.invokeAction<StatusPayload>("status", {}).catch(() => null);
    if (!status) return;
    config = status.state.config;
    voiceCaps = status.voice;
    avatars = status.avatars ?? [];
    voice.updateConfig(config);
    voice.updateCapabilities(voiceCaps);
    renderAvatarOptions();
    renderVoiceCaps();
    await applyAvatar(config.activeAvatar);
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
  }

  setInterval(refreshControls, 1500);
}

void bootstrap();
