/**
 * Deterministic Device Screen Animated Space (`displaySurface`) for `@chengzhiyi/pi-3d`.
 *
 * Features:
 * - High-DPI offscreen Canvas2D (`CanvasTexture`, sRGB) for animated desktop UI:
 *   wallpaper/sky/stars by `timeOfDay`, live status bar & clock, dock/launcher bounce,
 *   sliding notifications, managed windows (`mail|chat|folder|terminal|browser|clock|notes|custom`)
 *   with open/close/drag/scale/z-order, typewriter text reveal, line selection & deletion,
 *   toggles, progress bars, buttons, and parabolic cursor travel with click ripples.
 * - Nested 3D Orthographic/Perspective Render-To-Texture (`WebGLRenderTarget`) so 3D actors
 *   referencing `displaySpace: { screenId, mode: 'inside'|'crossing'|'outside', crossProgress, pixelPos }`
 *   render cleanly inside the screen aperture with grounded contact shadows, foreground window
 *   occlusion, and seamless glass-plane boundary crossing into the physical room.
 * - Style-neutral by default (zero hardcoded OS logos, brands, or story characters).
 */
import * as THREE from 'three';
import { clamp } from '../contract/rig.ts';
import type {
  DisplaySpaceAttachment,
  DisplaySurfaceDockItem,
  DisplaySurfaceNotificationSpec,
  DisplaySurfaceSpec,
  DisplaySurfaceWindowKind,
  DisplaySurfaceWindowSpec,
  Vec3,
} from '../contract/types.ts';

export interface EvaluatedDisplayWindow {
  id: string;
  kind: DisplaySurfaceWindowKind;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  openProgress: number;
  opacity: number;
  scale: number;
  accentColor: string;
  bgColor: string;
  headerColor: string;
  textColor: string;
  visibleLines: string[];
  totalCharsRevealed: number;
  selectedLine: number;
  deletedLines: Set<number>;
  progress?: number;
  toggles: NonNullable<DisplaySurfaceWindowSpec['toggles']>;
  buttons: NonNullable<DisplaySurfaceWindowSpec['buttons']>;
}

export interface EvaluatedDisplayCursor {
  x: number;
  y: number;
  visible: boolean;
  clicking: boolean;
  /** Expanding click ripple progress in `[0, 1]` (`0` = no active ripple). */
  clickRipple: number;
}

export interface EvaluatedDisplayNotification {
  id: string;
  title: string;
  body: string;
  accentColor: string;
  /** Slide-in / visibility progress in `[0, 1]`. */
  progress: number;
}

export interface EvaluatedDisplayDockItem {
  id: string;
  label: string;
  color: string;
  active: boolean;
  /** Vertical bounce height in pixels `[0, 18]`. */
  bouncePx: number;
}

export interface EvaluatedDisplaySurfaceState {
  time: number;
  resolution: [number, number];
  timeOfDay: number;
  clockText: string;
  nightFactor: number;
  windows: EvaluatedDisplayWindow[];
  cursor: EvaluatedDisplayCursor;
  notifications: EvaluatedDisplayNotification[];
  dockItems: EvaluatedDisplayDockItem[];
}

export interface DisplaySurfaceEvalOverrides {
  timeOfDay?: number;
  typingProgress?: Record<string, number>;
}

function smoothstep01(u: number): number {
  const x = clamp(u, 0, 1);
  return x * x * (3 - 2 * x);
}

/**
 * Convert screen pixel coordinates `[px, py]` (origin top-left, `[0..resW, 0..resH]`)
 * to display-local 3D coordinates `[x, y, z]` centered on the screen face (`[-w/2..+w/2, -h/2..+h/2]`).
 */
export function screenPixelToDisplayLocal(
  px: number,
  py: number,
  resolution: [number, number],
  worldSize: [number, number],
  zDepth = 0,
): Vec3 {
  const resW = Math.max(1, resolution[0]);
  const resH = Math.max(1, resolution[1]);
  const u = px / resW - 0.5;
  const v = 0.5 - py / resH;
  return [u * worldSize[0], v * worldSize[1], zDepth];
}

/**
 * Inverse of `screenPixelToDisplayLocal`: convert display-local 3D coordinates to screen pixels `[px, py]`.
 */
export function displayLocalToScreenPixel(
  localPos: Vec3,
  resolution: [number, number],
  worldSize: [number, number],
): [number, number] {
  const w = Math.max(1e-4, worldSize[0]);
  const h = Math.max(1e-4, worldSize[1]);
  const px = (localPos[0] / w + 0.5) * resolution[0];
  const py = (0.5 - localPos[1] / h) * resolution[1];
  return [px, py];
}

/**
 * Convert a display-local 3D point into world space using the screen's `Matrix4`.
 */
export function displayLocalToWorld(localPos: Vec3, screenMatrixWorld: THREE.Matrix4): Vec3 {
  const v = new THREE.Vector3(localPos[0], localPos[1], localPos[2]).applyMatrix4(screenMatrixWorld);
  return [v.x, v.y, v.z];
}

/**
 * Project a world-space 3D point onto a screen's 2D pixel space `[px, py]` plus signed distance `zDepth` from glass.
 */
export function worldToScreenPixel(
  worldPos: Vec3,
  screenMatrixWorld: THREE.Matrix4,
  resolution: [number, number],
  worldSize: [number, number],
): { px: number; py: number; zDepth: number; insideBounds: boolean } {
  const inv = screenMatrixWorld.clone().invert();
  const local = new THREE.Vector3(worldPos[0], worldPos[1], worldPos[2]).applyMatrix4(inv);
  const [px, py] = displayLocalToScreenPixel([local.x, local.y, local.z], resolution, worldSize);
  const insideBounds = px >= 0 && px <= resolution[0] && py >= 0 && py <= resolution[1];
  return { px, py, zDepth: local.z, insideBounds };
}

/**
 * Format virtual minutes since midnight into `HH:MM`.
 */
export function formatVirtualClock(minutesSinceMidnight: number): string {
  const wrapped = ((Math.floor(minutesSinceMidnight) % 1440) + 1440) % 1440;
  const hh = Math.floor(wrapped / 60);
  const mm = wrapped % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * Pure deterministic evaluator for `DisplaySurfaceSpec` at timestamp `t`.
 * Drives animated wallpaper/time-of-day, live clock, windows (open/close/move/typewriter),
 * dock bounce, notifications, and parabolic cursor motion with click ripples.
 */
export function evaluateDisplaySurfaceStateAt(
  spec: DisplaySurfaceSpec | undefined,
  t: number,
  overrides: DisplaySurfaceEvalOverrides = {},
): EvaluatedDisplaySurfaceState {
  const s = spec ?? {};
  const resolution: [number, number] = s.resolution ?? [1280, 720];
  const baseTod = overrides.timeOfDay ?? s.timeOfDay ?? (s.wallpaperStyle === 'night' ? 22.5 : s.wallpaperStyle === 'dusk' ? 19.2 : 11.5);
  const timeOfDay = ((baseTod % 24) + 24) % 24;

  // Compute night factor in [0, 1] for twinkling stars & dark sky tint
  const nightFactor =
    timeOfDay >= 20 || timeOfDay < 5
      ? 1
      : timeOfDay >= 17.5
        ? smoothstep01((timeOfDay - 17.5) / 2.5)
        : timeOfDay < 7.5
          ? 1 - smoothstep01((timeOfDay - 5) / 2.5)
          : 0;

  const startMinutes = s.startClockMinutes ?? Math.round(timeOfDay * 60);
  const clockSpeed = s.clockSpeed ?? 1;
  const clockText = s.clockText ?? formatVirtualClock(startMinutes + t * clockSpeed);

  // Evaluate managed windows
  const windows: EvaluatedDisplayWindow[] = [];
  for (let i = 0; i < (s.windows ?? []).length; i++) {
    const w = s.windows![i]!;
    let openProgress = w.open === false ? 0 : 1;
    if (w.openTime !== undefined) {
      openProgress = Math.min(openProgress, smoothstep01((t - w.openTime) / 0.28));
    }
    if (w.closeTime !== undefined && t >= w.closeTime) {
      openProgress = Math.min(openProgress, 1 - smoothstep01((t - w.closeTime) / 0.24));
    }
    if (openProgress <= 1e-4) continue;

    // Optional drag/move waypoints
    let wx = w.x;
    let wy = w.y;
    if (w.moveWaypoints && w.moveWaypoints.length > 0) {
      const mps = w.moveWaypoints;
      if (t <= mps[0]!.time) {
        wx = mps[0]!.x;
        wy = mps[0]!.y;
      } else if (t >= mps[mps.length - 1]!.time) {
        wx = mps[mps.length - 1]!.x;
        wy = mps[mps.length - 1]!.y;
      } else {
        for (let j = 0; j < mps.length - 1; j++) {
          const a = mps[j]!;
          const b = mps[j + 1]!;
          if (t >= a.time && t <= b.time) {
            const u = smoothstep01((t - a.time) / Math.max(1e-5, b.time - a.time));
            wx = a.x + (b.x - a.x) * u;
            wy = a.y + (b.y - a.y) * u;
            break;
          }
        }
      }
    }

    // Typewriter line-by-line reveal
    const rawLines = w.lines ?? [];
    const totalChars = rawLines.reduce((acc, ln) => acc + ln.length, 0);
    const overrideFrac = overrides.typingProgress?.[w.id];
    let charsBudget = totalChars;
    if (overrideFrac !== undefined) {
      charsBudget = Math.floor(clamp(overrideFrac, 0, 1) * totalChars);
    } else if (w.typingCharsPerSec && w.typingCharsPerSec > 0) {
      const elapsed = Math.max(0, t - (w.typingStartTime ?? w.openTime ?? 0));
      charsBudget = Math.floor(elapsed * w.typingCharsPerSec);
    }
    const visibleLines: string[] = [];
    let rem = charsBudget;
    let revealed = 0;
    for (const line of rawLines) {
      if (rem <= 0) break;
      const slice = line.slice(0, rem);
      visibleLines.push(slice);
      revealed += slice.length;
      rem -= line.length;
    }

    windows.push({
      id: w.id,
      kind: w.kind,
      title: w.title,
      x: wx,
      y: wy,
      width: w.width,
      height: w.height,
      zIndex: w.zIndex ?? i,
      openProgress,
      opacity: (w.opacity ?? 1) * openProgress,
      scale: (w.scale ?? 1) * (0.86 + 0.14 * openProgress),
      accentColor: w.accentColor ?? '#38bdf8',
      bgColor: w.bgColor ?? '#0f172a',
      headerColor: w.headerColor ?? '#1e293b',
      textColor: w.textColor ?? '#f8fafc',
      visibleLines,
      totalCharsRevealed: revealed,
      selectedLine: w.selectedLine ?? -1,
      deletedLines: new Set(w.deletedLines ?? []),
      ...(w.progress !== undefined ? { progress: w.progress } : {}),
      toggles: w.toggles ?? [],
      buttons: w.buttons ?? [],
    });
  }
  windows.sort((a, b) => a.zIndex - b.zIndex);

  // Evaluate cursor along parabolic travel between waypoints + click ripple
  const cSpec = s.cursor;
  let cx = cSpec?.x ?? resolution[0] * 0.5;
  let cy = cSpec?.y ?? resolution[1] * 0.5;
  const cVisible = cSpec ? cSpec.visible !== false : false;
  let clicking = Boolean(cSpec?.clicking);
  let clickRipple = clicking ? 0.5 : 0;

  if (cSpec?.waypoints && cSpec.waypoints.length > 0) {
    const wps = cSpec.waypoints;
    if (t <= wps[0]!.time) {
      cx = wps[0]!.x;
      cy = wps[0]!.y;
    } else if (t >= wps[wps.length - 1]!.time) {
      const last = wps[wps.length - 1]!;
      cx = last.x;
      cy = last.y;
    } else {
      for (let i = 0; i < wps.length - 1; i++) {
        const a = wps[i]!;
        const b = wps[i + 1]!;
        if (t >= a.time && t <= b.time) {
          const u = smoothstep01((t - a.time) / Math.max(1e-5, b.time - a.time));
          // Slight natural parabolic arc during cursor glide
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.hypot(dx, dy);
          const arcLift = Math.min(48, dist * 0.12) * 4 * u * (1 - u);
          cx = a.x + dx * u;
          cy = a.y + dy * u - arcLift;
          break;
        }
      }
    }
    for (const wp of wps) {
      if (!wp.click) continue;
      const dt = t - wp.time;
      if (dt >= 0 && dt <= 0.45) {
        if (dt <= 0.12) clicking = true;
        clickRipple = Math.max(clickRipple, dt / 0.45);
      }
    }
  }

  // Evaluate notifications
  const notifications: EvaluatedDisplayNotification[] = [];
  for (const note of s.notifications ?? []) {
    const startT = note.time ?? 0;
    const dur = note.duration ?? 3.5;
    if (t < startT || t > startT + dur) continue;
    const localT = t - startT;
    const inP = smoothstep01(localT / 0.25);
    const outP = localT > dur - 0.3 ? 1 - smoothstep01((localT - (dur - 0.3)) / 0.3) : 1;
    const progress = Math.min(inP, outP);
    if (progress > 1e-3) {
      notifications.push({
        id: note.id,
        title: note.title,
        body: note.body ?? '',
        accentColor: note.accentColor ?? '#38bdf8',
        progress,
      });
    }
  }

  // Evaluate dock items with active bounce
  const defaultDock: DisplaySurfaceDockItem[] = [
    { id: 'files', label: 'Files', color: '#38bdf8' },
    { id: 'mail', label: 'Mail', color: '#6366f1' },
    { id: 'chat', label: 'Chat', color: '#10b981' },
    { id: 'notes', label: 'Notes', color: '#f59e0b' },
    { id: 'term', label: 'Term', color: '#94a3b8' },
  ];
  const dockSource = s.dockItems && s.dockItems.length > 0 ? s.dockItems : defaultDock;
  const dockItems: EvaluatedDisplayDockItem[] = dockSource.map((it) => {
    let bouncePx = 0;
    if (it.bounceAt !== undefined) {
      const dt = t - it.bounceAt;
      if (dt >= 0 && dt <= 1.2) {
        bouncePx = Math.abs(Math.sin(dt * Math.PI * 3.5)) * Math.exp(-dt * 2.2) * 18;
      }
    }
    return {
      id: it.id,
      label: it.label,
      color: it.color ?? '#38bdf8',
      active: Boolean(it.active),
      bouncePx,
    };
  });

  return {
    time: t,
    resolution,
    timeOfDay,
    clockText,
    nightFactor,
    windows,
    cursor: { x: cx, y: cy, visible: cVisible, clicking, clickRipple },
    notifications,
    dockItems,
  };
}

/**
 * Paint a style-neutral rounded rectangle path on a Canvas2D context.
 */
function roundRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  const rad = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.quadraticCurveTo(x + w, y + h, x + w - rad, y + h);
  ctx.lineTo(x + rad, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - rad);
  ctx.lineTo(x, y + rad);
  ctx.quadraticCurveTo(x, y, x + rad, y);
  ctx.closePath();
}

/**
 * Paint a single desktop window onto a 2D canvas context.
 * Reused by both `DisplaySurfaceRuntime` and the standalone 3D `macWindow` primitive.
 */
export function paintDesktopWindow(
  ctx: CanvasRenderingContext2D,
  win: EvaluatedDisplayWindow,
  showControls = true,
) {
  ctx.save();
  const cx = win.x + win.width * 0.5;
  const cy = win.y + win.height * 0.5;
  ctx.translate(cx, cy);
  ctx.scale(win.scale, win.scale);
  ctx.translate(-cx, -cy);
  ctx.globalAlpha = clamp(win.opacity, 0, 1);

  // Soft window elevation shadow
  ctx.save();
  ctx.shadowColor = 'rgba(0, 0, 0, 0.42)';
  ctx.shadowBlur = 24;
  ctx.shadowOffsetY = 10;
  roundRectPath(ctx, win.x, win.y, win.width, win.height, 14);
  ctx.fillStyle = win.bgColor;
  ctx.fill();
  ctx.restore();

  // Clip window contents
  ctx.save();
  roundRectPath(ctx, win.x, win.y, win.width, win.height, 14);
  ctx.clip();

  // Header bar
  const headerH = 38;
  ctx.fillStyle = win.headerColor;
  ctx.fillRect(win.x, win.y, win.width, headerH);

  // Subtle accent line under header
  ctx.fillStyle = `${win.accentColor}66`;
  ctx.fillRect(win.x, win.y + headerH - 1.5, win.width, 1.5);

  if (showControls) {
    // Generic geometric control indicators (neutral muted pills/dots, no brand marks)
    const dotY = win.y + headerH * 0.5;
    const colors = ['#f87171', '#fbbf24', '#34d399'];
    for (let i = 0; i < 3; i++) {
      ctx.beginPath();
      ctx.arc(win.x + 18 + i * 16, dotY, 5, 0, Math.PI * 2);
      ctx.fillStyle = colors[i]!;
      ctx.fill();
    }
  }

  // Kind pill + title
  const titleX = showControls ? win.x + 70 : win.x + 16;
  ctx.fillStyle = win.textColor;
  ctx.font = '600 15px system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.textBaseline = 'middle';
  ctx.fillText(win.title, titleX, win.y + headerH * 0.5, win.width - 96);

  // Body content area
  const pad = 16;
  let curY = win.y + headerH + pad;
  const bodyW = win.width - pad * 2;
  const isMono = win.kind === 'terminal';

  // Special header decoration by window kind
  if (win.kind === 'browser') {
    roundRectPath(ctx, win.x + pad, curY, bodyW, 28, 7);
    ctx.fillStyle = 'rgba(255,255,255,0.08)';
    ctx.fill();
    ctx.fillStyle = `${win.textColor}aa`;
    ctx.font = '400 13px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textBaseline = 'middle';
    ctx.fillText(`https://workspace.local/${win.id}`, win.x + pad + 12, curY + 14, bodyW - 24);
    curY += 38;
  } else if (win.kind === 'clock') {
    const r = Math.min(bodyW, win.height - headerH - pad * 2) * 0.34;
    const ccx = win.x + win.width * 0.5;
    const ccy = win.y + headerH + (win.height - headerH) * 0.5;
    ctx.strokeStyle = win.accentColor;
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(ccx, ccy, r, 0, Math.PI * 2);
    ctx.stroke();
    ctx.strokeStyle = win.textColor;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.moveTo(ccx, ccy);
    ctx.lineTo(ccx, ccy - r * 0.58);
    ctx.moveTo(ccx, ccy);
    ctx.lineTo(ccx + r * 0.42, ccy + r * 0.14);
    ctx.stroke();
  }

  // Lines (typewriter reveal + selection highlight + deletion strikethrough)
  const lineHeight = isMono ? 22 : 24;
  ctx.font = isMono
    ? '400 14px ui-monospace, SFMono-Regular, Menlo, monospace'
    : '400 14px system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif';
  ctx.textBaseline = 'middle';

  for (let i = 0; i < win.visibleLines.length; i++) {
    if (curY + lineHeight > win.y + win.height - 14) break;
    const text = win.visibleLines[i]!;
    const isSelected = i === win.selectedLine;
    const isDeleted = win.deletedLines.has(i);

    if (isSelected) {
      roundRectPath(ctx, win.x + pad - 6, curY - 2, bodyW + 12, lineHeight, 6);
      ctx.fillStyle = `${win.accentColor}38`;
      ctx.fill();
      ctx.fillStyle = win.accentColor;
      ctx.fillRect(win.x + pad - 6, curY, 3, lineHeight - 4);
    }

    if (win.kind === 'chat') {
      const bubbleW = Math.min(bodyW - 12, Math.max(96, text.length * 9.5 + 26));
      const isRight = i % 2 === 1;
      const bx = isRight ? win.x + win.width - pad - bubbleW : win.x + pad;
      roundRectPath(ctx, bx, curY - 1, bubbleW, lineHeight + 2, 10);
      ctx.fillStyle = isRight ? `${win.accentColor}40` : 'rgba(255,255,255,0.09)';
      ctx.fill();
      ctx.fillStyle = isDeleted ? `${win.textColor}66` : win.textColor;
      ctx.fillText(text, bx + 11, curY + lineHeight * 0.5, bubbleW - 22);
    } else {
      ctx.fillStyle = isDeleted ? `${win.textColor}66` : isMono ? '#a7f3d0' : win.textColor;
      ctx.fillText(text, win.x + pad + (isSelected ? 4 : 0), curY + lineHeight * 0.5, bodyW - 8);
    }

    if (isDeleted) {
      const tw = Math.min(bodyW, ctx.measureText(text).width);
      ctx.strokeStyle = '#f87171';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(win.x + pad, curY + lineHeight * 0.5);
      ctx.lineTo(win.x + pad + tw, curY + lineHeight * 0.5);
      ctx.stroke();
    }
    curY += lineHeight + (win.kind === 'chat' ? 6 : 2);
  }

  // Optional progress bar
  if (win.progress !== undefined) {
    const barY = Math.min(win.y + win.height - 32, curY + 8);
    roundRectPath(ctx, win.x + pad, barY, bodyW, 10, 5);
    ctx.fillStyle = 'rgba(255,255,255,0.14)';
    ctx.fill();
    roundRectPath(ctx, win.x + pad, barY, Math.max(8, bodyW * clamp(win.progress, 0, 1)), 10, 5);
    ctx.fillStyle = win.accentColor;
    ctx.fill();
    curY = barY + 20;
  }

  // Optional toggles
  for (let i = 0; i < win.toggles.length; i++) {
    const tg = win.toggles[i]!;
    const tx = tg.x ?? win.x + pad;
    const ty = tg.y ?? curY;
    if (ty + 24 > win.y + win.height - 8) break;
    roundRectPath(ctx, tx, ty, 38, 20, 10);
    ctx.fillStyle = tg.checked ? win.accentColor : 'rgba(255,255,255,0.22)';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(tg.checked ? tx + 28 : tx + 10, ty + 10, 7, 0, Math.PI * 2);
    ctx.fillStyle = '#ffffff';
    ctx.fill();
    ctx.fillStyle = win.textColor;
    ctx.font = '400 13px system-ui, -apple-system, sans-serif';
    ctx.fillText(tg.label, tx + 48, ty + 10, bodyW - 56);
    if (tg.y === undefined) curY += 28;
  }

  // Optional buttons
  let btnX = win.x + pad;
  const btnDefaultY = Math.max(curY + 4, win.y + win.height - 46);
  for (let i = 0; i < win.buttons.length; i++) {
    const bt = win.buttons[i]!;
    const bw = bt.width ?? Math.max(76, bt.label.length * 10 + 24);
    const bh = bt.height ?? 30;
    const bx = bt.x ?? btnX;
    const by = bt.y ?? btnDefaultY;
    roundRectPath(ctx, bx, by, bw, bh, 8);
    ctx.fillStyle = bt.active
      ? '#ffffff'
      : bt.primary
        ? win.accentColor
        : 'rgba(255,255,255,0.14)';
    ctx.fill();
    ctx.fillStyle = bt.active || bt.primary ? '#0f172a' : win.textColor;
    ctx.font = '600 13px system-ui, -apple-system, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(bt.label, bx + bw * 0.5, by + bh * 0.5, bw - 12);
    ctx.textAlign = 'left';
    if (bt.x === undefined) btnX += bw + 10;
  }

  ctx.restore();

  // Crisp subtle border
  roundRectPath(ctx, win.x, win.y, win.width, win.height, 14);
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.restore();
}

export interface AttachedDisplayActor {
  objectId: string;
  node: THREE.Object3D;
  attachment: DisplaySpaceAttachment;
  crossProgress: number;
  baseWorldPos: Vec3;
  baseWorldQuat: THREE.Quaternion;
  baseWorldScale: Vec3;
}

/**
 * WebGL/Canvas2D runtime for a single `displaySurface` object.
 * Renders the animated desktop UI + nested 3D in-screen actors into a `WebGLRenderTarget`
 * with screen-aperture clipping, grounded contact shadow, foreground window occlusion,
 * and glass-plane clipping for smooth screen-to-room boundary crossings.
 */
export class DisplaySurfaceRuntime {
  readonly objectId: string;
  readonly worldWidth: number;
  readonly worldHeight: number;
  readonly stageDepth: number;
  readonly resolution: [number, number];

  private readonly bgCanvas: HTMLCanvasElement;
  private readonly bgCtx: CanvasRenderingContext2D;
  private readonly bgTexture: THREE.CanvasTexture;

  private readonly fgCanvas: HTMLCanvasElement;
  private readonly fgCtx: CanvasRenderingContext2D;
  private readonly fgTexture: THREE.CanvasTexture;

  private readonly innerScene: THREE.Scene;
  private readonly innerCamera: THREE.OrthographicCamera | THREE.PerspectiveCamera;
  private readonly innerRT: THREE.WebGLRenderTarget;
  private readonly bgMesh: THREE.Mesh;
  private readonly fgMesh: THREE.Mesh;
  private readonly shadowMat: THREE.MeshBasicMaterial;
  private readonly shadowGeo: THREE.PlaneGeometry;
  private readonly shadowPool: THREE.Mesh[] = [];
  private readonly actorGroup: THREE.Group;

  readonly outputTexture: THREE.Texture;
  private lastEvaluatedState: EvaluatedDisplaySurfaceState | null = null;
  private disposed = false;

  constructor(
    objectId: string,
    worldWidth: number,
    worldHeight: number,
    spec: DisplaySurfaceSpec | undefined,
  ) {
    this.objectId = objectId;
    this.worldWidth = Math.max(0.2, worldWidth);
    this.worldHeight = Math.max(0.2, worldHeight);
    this.stageDepth = Math.max(0.3, spec?.stageDepth ?? 1.2);
    this.resolution = spec?.resolution ?? [1280, 720];

    const [resW, resH] = this.resolution;

    this.bgCanvas = document.createElement('canvas');
    this.bgCanvas.width = resW;
    this.bgCanvas.height = resH;
    this.bgCtx = this.bgCanvas.getContext('2d')!;
    this.bgTexture = new THREE.CanvasTexture(this.bgCanvas);
    this.bgTexture.colorSpace = THREE.SRGBColorSpace;
    this.bgTexture.minFilter = THREE.LinearFilter;
    this.bgTexture.magFilter = THREE.LinearFilter;

    this.fgCanvas = document.createElement('canvas');
    this.fgCanvas.width = resW;
    this.fgCanvas.height = resH;
    this.fgCtx = this.fgCanvas.getContext('2d')!;
    this.fgTexture = new THREE.CanvasTexture(this.fgCanvas);
    this.fgTexture.colorSpace = THREE.SRGBColorSpace;
    this.fgTexture.minFilter = THREE.LinearFilter;
    this.fgTexture.magFilter = THREE.LinearFilter;

    this.innerRT = new THREE.WebGLRenderTarget(resW, resH, {
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: true,
      stencilBuffer: false,
    });
    this.outputTexture = this.innerRT.texture;

    this.innerScene = new THREE.Scene();
    const amb = new THREE.AmbientLight('#e2e8f0', 0.9);
    const key = new THREE.DirectionalLight('#ffffff', 1.9);
    key.position.set(2.5, 4.0, 5.0);
    const rim = new THREE.DirectionalLight('#7dd3fc', 0.85);
    rim.position.set(-3.0, 2.0, -2.0);
    this.innerScene.add(amb, key, rim);

    const hw = this.worldWidth * 0.5;
    const hh = this.worldHeight * 0.5;
    if (spec?.cameraMode === 'perspective') {
      const fov = spec.fov ?? 35;
      const dist = hh / Math.tan(((fov * Math.PI) / 180) * 0.5);
      const cam = new THREE.PerspectiveCamera(fov, this.worldWidth / this.worldHeight, 0.05, dist + this.stageDepth + 12);
      cam.position.set(0, 0, dist);
      cam.lookAt(0, 0, 0);
      this.innerCamera = cam;
    } else {
      const cam = new THREE.OrthographicCamera(-hw, hw, hh, -hh, 0.05, this.stageDepth + 12);
      cam.position.set(0, 0, 2.0);
      cam.lookAt(0, 0, 0);
      this.innerCamera = cam;
    }

    // Background desktop plane at back of screen stage
    const bgScale =
      spec?.cameraMode === 'perspective'
        ? (() => {
            const cam = this.innerCamera as THREE.PerspectiveCamera;
            const dBack = cam.position.z + this.stageDepth;
            const hBack = 2 * dBack * Math.tan(((cam.fov * Math.PI) / 180) * 0.5);
            return [hBack * cam.aspect, hBack] as [number, number];
          })()
        : ([this.worldWidth, this.worldHeight] as [number, number]);

    this.bgMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(bgScale[0], bgScale[1]),
      new THREE.MeshBasicMaterial({ map: this.bgTexture, depthWrite: false, toneMapped: false }),
    );
    this.bgMesh.position.set(0, 0, -this.stageDepth);
    this.bgMesh.renderOrder = -10;
    this.innerScene.add(this.bgMesh);

    this.actorGroup = new THREE.Group();
    this.innerScene.add(this.actorGroup);

    // Foreground window/cursor/notification overlay rendered over actors
    const fgScale =
      spec?.cameraMode === 'perspective'
        ? (() => {
            const cam = this.innerCamera as THREE.PerspectiveCamera;
            const dFront = Math.max(0.1, cam.position.z - 0.01);
            const hFront = 2 * dFront * Math.tan(((cam.fov * Math.PI) / 180) * 0.5);
            return [hFront * cam.aspect, hFront] as [number, number];
          })()
        : ([this.worldWidth, this.worldHeight] as [number, number]);

    this.fgMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(fgScale[0], fgScale[1]),
      new THREE.MeshBasicMaterial({
        map: this.fgTexture,
        transparent: true,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    this.fgMesh.position.set(0, 0, 0.01);
    this.fgMesh.renderOrder = 100;
    this.innerScene.add(this.fgMesh);

    // Soft radial contact shadow texture for grounded in-screen actors
    const shadowCanvas = document.createElement('canvas');
    shadowCanvas.width = 128;
    shadowCanvas.height = 128;
    const sCtx = shadowCanvas.getContext('2d')!;
    const sGrad = sCtx.createRadialGradient(64, 64, 8, 64, 64, 60);
    sGrad.addColorStop(0, 'rgba(0, 0, 0, 0.48)');
    sGrad.addColorStop(0.6, 'rgba(0, 0, 0, 0.2)');
    sGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    sCtx.fillStyle = sGrad;
    sCtx.fillRect(0, 0, 128, 128);
    const shadowTex = new THREE.CanvasTexture(shadowCanvas);
    this.shadowGeo = new THREE.PlaneGeometry(1, 0.45);
    this.shadowMat = new THREE.MeshBasicMaterial({
      map: shadowTex,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
    });
  }

  getLastState(): EvaluatedDisplaySurfaceState | null {
    return this.lastEvaluatedState;
  }

  private paintWallpaperAndChrome(
    ctx: CanvasRenderingContext2D,
    spec: DisplaySurfaceSpec | undefined,
    state: EvaluatedDisplaySurfaceState,
  ) {
    const [w, h] = state.resolution;
    const s = spec ?? {};
    const style = s.wallpaperStyle ?? 'gradient';

    // 1. Dynamic time-of-day animated sky/wallpaper gradient
    let topCol = '#0f172a';
    let botCol = '#1e3a5f';
    if (s.wallpaperColors) {
      [topCol, botCol] = s.wallpaperColors;
    } else if (style === 'minimal') {
      topCol = '#f1f5f9';
      botCol = '#cbd5e1';
    } else if (style === 'day') {
      topCol = '#0ea5e9';
      botCol = '#bae6fd';
    } else if (style === 'dusk') {
      topCol = '#1e1b4b';
      botCol = '#be185d';
    } else if (style === 'night') {
      topCol = '#020617';
      botCol = '#172554';
    } else if (style === 'grid') {
      topCol = '#090d16';
      botCol = '#111827';
    } else {
      // Smoothly shift gradient palette by timeOfDay
      if (state.nightFactor > 0.6) {
        topCol = '#050816';
        botCol = '#1e293b';
      } else if (state.nightFactor > 0.15) {
        topCol = '#1e1b4b';
        botCol = '#c2410c';
      } else {
        topCol = '#0c4a6e';
        botCol = '#38bdf8';
      }
    }

    const grad = ctx.createLinearGradient(0, 0, w * 0.25, h);
    grad.addColorStop(0, topCol);
    grad.addColorStop(1, botCol);
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Subtle ambient bokeh/aurora wave animated with t
    const waveX = w * (0.3 + 0.2 * Math.sin(state.time * 0.35));
    const waveY = h * (0.35 + 0.08 * Math.cos(state.time * 0.25));
    const glow = ctx.createRadialGradient(waveX, waveY, 20, waveX, waveY, w * 0.55);
    glow.addColorStop(0, state.nightFactor > 0.4 ? 'rgba(56, 189, 248, 0.18)' : 'rgba(255, 255, 255, 0.22)');
    glow.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    if (style === 'grid') {
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
      ctx.lineWidth = 1;
      for (let gx = 0; gx < w; gx += 48) {
        ctx.beginPath();
        ctx.moveTo(gx, 0);
        ctx.lineTo(gx, h);
        ctx.stroke();
      }
      for (let gy = 0; gy < h; gy += 48) {
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.lineTo(w, gy);
        ctx.stroke();
      }
    }

    // Deterministic twinkling stars when night/dusk or explicitly enabled
    const starAlpha = s.showStars === false ? 0 : s.showStars === true ? 0.85 : state.nightFactor * 0.85;
    if (starAlpha > 0.05) {
      for (let i = 0; i < 48; i++) {
        const sx = ((i * 263 + 47) % 1000) / 1000 * w;
        const sy = ((i * 151 + 29) % 1000) / 1000 * (h * 0.65);
        const twinkle = 0.45 + 0.55 * Math.sin(state.time * (1.4 + (i % 5) * 0.4) + i * 1.7);
        ctx.fillStyle = `rgba(248, 250, 252, ${(starAlpha * twinkle).toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(sx, sy, i % 7 === 0 ? 2.1 : 1.3, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 2. Top status / menu bar (style-neutral)
    if (s.showMenuBar !== false) {
      const barH = 34;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.58)';
      ctx.fillRect(0, 0, w, barH);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.12)';
      ctx.fillRect(0, barH - 1, w, 1);

      // Generic geometric workspace glyph (4-square grid)
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(16, 10, 5, 5);
      ctx.fillRect(23, 10, 5, 5);
      ctx.fillRect(16, 17, 5, 5);
      ctx.fillRect(23, 17, 5, 5);

      ctx.fillStyle = '#f8fafc';
      ctx.font = '600 14px system-ui, -apple-system, sans-serif';
      ctx.textBaseline = 'middle';
      ctx.fillText(s.menuTitle || 'Workspace', 38, barH * 0.5);

      ctx.fillStyle = '#e2e8f0';
      ctx.font = '500 14px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'right';
      ctx.fillText(state.clockText, w - 18, barH * 0.5);
      ctx.textAlign = 'left';
    }

    // 3. Bottom dock / launcher with active bounce
    if (s.showDock !== false && state.dockItems.length > 0) {
      const itemSize = 44;
      const gap = 14;
      const dockPadX = 18;
      const dockW = state.dockItems.length * itemSize + (state.dockItems.length - 1) * gap + dockPadX * 2;
      const dockH = 60;
      const dockX = (w - dockW) * 0.5;
      const dockY = h - dockH - 14;

      roundRectPath(ctx, dockX, dockY, dockW, dockH, 18);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.58)';
      ctx.fill();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      for (let i = 0; i < state.dockItems.length; i++) {
        const it = state.dockItems[i]!;
        const ix = dockX + dockPadX + i * (itemSize + gap);
        const iy = dockY + 8 - it.bouncePx;
        roundRectPath(ctx, ix, iy, itemSize, itemSize, 11);
        ctx.fillStyle = it.color;
        ctx.fill();
        ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
        ctx.font = '700 13px system-ui, -apple-system, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(it.label.slice(0, 2).toUpperCase(), ix + itemSize * 0.5, iy + itemSize * 0.5);
        ctx.textAlign = 'left';

        if (it.active) {
          ctx.beginPath();
          ctx.arc(ix + itemSize * 0.5, dockY + dockH - 4, 2.5, 0, Math.PI * 2);
          ctx.fillStyle = '#f8fafc';
          ctx.fill();
        }
      }
    }
  }

  private paintNotificationsAndCursor(
    ctx: CanvasRenderingContext2D,
    state: EvaluatedDisplaySurfaceState,
  ) {
    const [w] = state.resolution;

    // Notifications (top-right slide-in)
    let ny = 48;
    for (const note of state.notifications) {
      const nw = 290;
      const nh = note.body ? 64 : 44;
      const slideOffset = (1 - note.progress) * (nw + 30);
      const nx = w - nw - 16 + slideOffset;
      ctx.save();
      ctx.globalAlpha = note.progress;
      roundRectPath(ctx, nx, ny, nw, nh, 12);
      ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
      ctx.fill();
      ctx.strokeStyle = `${note.accentColor}99`;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.fillStyle = note.accentColor;
      ctx.fillRect(nx + 10, ny + 12, 4, nh - 24);
      ctx.fillStyle = '#f8fafc';
      ctx.font = '600 14px system-ui, -apple-system, sans-serif';
      ctx.textBaseline = 'top';
      ctx.fillText(note.title, nx + 24, ny + 11, nw - 34);
      if (note.body) {
        ctx.fillStyle = '#cbd5e1';
        ctx.font = '400 12px system-ui, -apple-system, sans-serif';
        ctx.fillText(note.body, nx + 24, ny + 33, nw - 34);
      }
      ctx.restore();
      ny += nh + 10;
    }

    // Animated pointer cursor + expanding click ripple
    if (state.cursor.visible) {
      const { x, y, clicking, clickRipple } = state.cursor;
      if (clickRipple > 0.01 && clickRipple < 1) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(x, y, 8 + clickRipple * 34, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(56, 189, 248, ${(1 - clickRipple) * 0.85})`;
        ctx.lineWidth = 3 * (1 - clickRipple * 0.6);
        ctx.stroke();
        ctx.restore();
      }
      ctx.save();
      ctx.translate(x, y);
      if (clicking) ctx.scale(0.88, 0.88);
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(0, 22);
      ctx.lineTo(6, 17);
      ctx.lineTo(11, 25);
      ctx.lineTo(14.5, 23);
      ctx.lineTo(9.5, 15);
      ctx.lineTo(17, 15);
      ctx.closePath();
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }
  }

  /**
   * Repaint Canvas2D layers and render attached in-screen 3D actors into `innerRT`.
   * Restores all renderer state & actor parent transforms cleanly so the main pass is unaffected.
   */
  updateAndRender(
    renderer: THREE.WebGLRenderer,
    spec: DisplaySurfaceSpec | undefined,
    t: number,
    overrides: DisplaySurfaceEvalOverrides,
    actors: readonly AttachedDisplayActor[],
    screenMatrixWorld: THREE.Matrix4,
  ) {
    if (this.disposed) return;

    const state = evaluateDisplaySurfaceStateAt(spec, t, overrides);
    this.lastEvaluatedState = state;
    const [w, h] = state.resolution;

    // Determine minimum actor z-layer to split background windows vs foreground occluding windows
    const actorSplitLayer =
      actors.length > 0 ? Math.min(...actors.map((a) => a.attachment.layerZ ?? 10)) : 1000;

    // Paint background Canvas2D (wallpaper + menu bar + dock + background windows)
    this.bgCtx.clearRect(0, 0, w, h);
    this.paintWallpaperAndChrome(this.bgCtx, spec, state);
    for (const win of state.windows) {
      if (win.zIndex <= actorSplitLayer) {
        paintDesktopWindow(this.bgCtx, win, true);
      }
    }
    this.bgTexture.needsUpdate = true;

    // Paint foreground Canvas2D (occluding foreground windows + notifications + cursor)
    this.fgCtx.clearRect(0, 0, w, h);
    for (const win of state.windows) {
      if (win.zIndex > actorSplitLayer) {
        paintDesktopWindow(this.fgCtx, win, true);
      }
    }
    this.paintNotificationsAndCursor(this.fgCtx, state);
    this.fgTexture.needsUpdate = true;

    // Prepare shadow pool
    for (const sh of this.shadowPool) sh.visible = false;

    // Temporarily reparent actors that should appear inside the screen RT
    const savedActors: Array<{
      node: THREE.Object3D;
      parent: THREE.Object3D | null;
      pos: THREE.Vector3;
      quat: THREE.Quaternion;
      scale: THREE.Vector3;
      visible: boolean;
    }> = [];

    let shadowIdx = 0;
    const invScreenMat = screenMatrixWorld.clone().invert();
    const screenWorldQuat = new THREE.Quaternion();
    const screenWorldPos = new THREE.Vector3();
    const screenWorldScale = new THREE.Vector3();
    screenMatrixWorld.decompose(screenWorldPos, screenWorldQuat, screenWorldScale);
    const invScreenQuat = screenWorldQuat.clone().invert();

    for (const actor of actors) {
      const renderInScreen =
        actor.attachment.mode === 'inside' ||
        (actor.attachment.mode === 'crossing' && actor.crossProgress < 0.99);
      if (!renderInScreen) continue;

      const node = actor.node;
      savedActors.push({
        node,
        parent: node.parent,
        pos: node.position.clone(),
        quat: node.quaternion.clone(),
        scale: node.scale.clone(),
        visible: node.visible,
      });

      const inScale = actor.attachment.inScreenScale ?? 1;
      const baseZ = actor.attachment.zDepth ?? -0.22;
      const crossOffsetZ =
        actor.attachment.mode === 'crossing' ? actor.crossProgress * (Math.abs(baseZ) + 0.55) : 0;

      let localX: number;
      let localY: number;
      let localZ: number;
      if (actor.attachment.pixelPos) {
        const [lx, ly, lz] = screenPixelToDisplayLocal(
          actor.attachment.pixelPos[0],
          actor.attachment.pixelPos[1],
          this.resolution,
          [this.worldWidth, this.worldHeight],
          baseZ + crossOffsetZ,
        );
        localX = lx;
        localY = ly;
        localZ = lz;
      } else {
        const localV = new THREE.Vector3(...actor.baseWorldPos).applyMatrix4(invScreenMat);
        localX = localV.x;
        localY = localV.y;
        localZ = clamp(localV.z, -this.stageDepth + 0.15, 0.5) + crossOffsetZ;
      }

      this.actorGroup.add(node);
      node.visible = true;
      node.position.set(localX, localY, localZ);
      node.quaternion.copy(invScreenQuat).multiply(actor.baseWorldQuat);
      node.scale.set(
        actor.baseWorldScale[0] * inScale,
        actor.baseWorldScale[1] * inScale,
        actor.baseWorldScale[2] * inScale,
      );

      // Grounded contact shadow disc right beneath actor feet
      let shadow = this.shadowPool[shadowIdx++];
      if (!shadow) {
        shadow = new THREE.Mesh(this.shadowGeo, this.shadowMat);
        shadow.renderOrder = -2;
        this.innerScene.add(shadow);
        this.shadowPool.push(shadow);
      }
      shadow.visible = true;
      const shadowScale = Math.max(0.35, inScale * 0.65 * (1 - actor.crossProgress * 0.5));
      shadow.scale.set(shadowScale, shadowScale, 1);
      shadow.position.set(localX, localY + 0.01, Math.min(-0.04, localZ - 0.02));
    }

    // Save & restore renderer target/clipping state cleanly
    const prevRT = renderer.getRenderTarget();
    const prevClearColor = new THREE.Color();
    renderer.getClearColor(prevClearColor);
    const prevClearAlpha = renderer.getClearAlpha();
    const prevClipping = renderer.localClippingEnabled;

    try {
      renderer.localClippingEnabled = false;
      renderer.setRenderTarget(this.innerRT);
      renderer.setClearColor(0x000000, 1);
      renderer.clear(true, true, false);
      renderer.render(this.innerScene, this.innerCamera);
    } finally {
      // Restore actors back to main scene graph immediately
      for (const saved of savedActors) {
        if (saved.parent) saved.parent.add(saved.node);
        else this.actorGroup.remove(saved.node);
        saved.node.position.copy(saved.pos);
        saved.node.quaternion.copy(saved.quat);
        saved.node.scale.copy(saved.scale);
        saved.node.visible = saved.visible;
      }
      renderer.setRenderTarget(prevRT);
      renderer.setClearColor(prevClearColor, prevClearAlpha);
      renderer.localClippingEnabled = prevClipping;
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.bgTexture.dispose();
    this.fgTexture.dispose();
    this.innerRT.dispose();
    this.bgMesh.geometry.dispose();
    (this.bgMesh.material as THREE.Material).dispose();
    this.fgMesh.geometry.dispose();
    (this.fgMesh.material as THREE.Material).dispose();
    this.shadowGeo.dispose();
    this.shadowMat.map?.dispose();
    this.shadowMat.dispose();
    this.shadowPool.length = 0;
  }
}
