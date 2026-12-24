/**
 * High-craft interactive in-canvas micro-stages for `@chengzhiyi/pi-canvas`:
 * - 3D Stage (.pi3d) -> Real interactive orbit-drag 3D perspective renderer with Lambertian face shading & ground grid
 * - Excalidraw (.excalidraw) -> Crisp dot-paper vector renderer with clean arrows & typography
 * - Sheets (.pisheet / .csv) -> Notion/Linear-style mini data grid with auto status pills & tabular numbers
 * - Docs (.md / .pidoc) -> Editorial paper preview with reading header & smooth bottom fade mask
 * - GeneratingShimmerCard -> Real-time Lovart/LibTV animated generation placeholder card
 * - Video & Audio -> Frameless inline player & waveform pill
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { IconSparkles } from '../icons.tsx';
import { MiniMarkdown } from '../markdown.tsx';

// ---------------- Real-Time Shimmer Generating Placeholder ----------------
export const GeneratingShimmerCard: React.FC<{ prompt?: string; locale: 'zh' | 'en'; onCancel?: () => void }> = ({
  prompt,
  locale,
  onCancel,
}) => {
  const zh = locale === 'zh';
  return (
    <div className="pc-gen-card">
      <div className="pc-gen-shimmer" aria-hidden="true" />
      <div className="pc-gen-center">
        <div className="pc-gen-orb">
          <IconSparkles size={16} />
        </div>
        <div className="pc-gen-status">{zh ? 'Agent 正在创作…' : 'Agent creating…'}</div>
        {prompt && <div className="pc-gen-prompt">{prompt}</div>}
        {onCancel && (
          <button
            type="button"
            className="pc-gen-cancel nodrag"
            onClick={(e) => {
              e.stopPropagation();
              onCancel();
            }}
          >
            {zh ? '取消占位' : 'Dismiss'}
          </button>
        )}
      </div>
    </div>
  );
};

// ---------------- Excalidraw Live Vector Stage ----------------
interface ExcalidrawEl {
  id?: string;
  type?: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  strokeColor?: string;
  backgroundColor?: string;
  strokeWidth?: number;
  opacity?: number;
  text?: string;
  fontSize?: number;
  points?: Array<[number, number]>;
  isDeleted?: boolean;
}

export const ExcalidrawLivePreview: React.FC<{ text: string; locale: 'zh' | 'en' }> = ({ text, locale }) => {
  const parsed = useMemo(() => {
    try {
      const json = JSON.parse(text) as { elements?: ExcalidrawEl[]; appState?: { viewBackgroundColor?: string } };
      const elements = (Array.isArray(json.elements) ? json.elements : []).filter((e) => e && !e.isDeleted);
      if (elements.length === 0) return null;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;

      for (const el of elements) {
        const x = Number(el.x ?? 0);
        const y = Number(el.y ?? 0);
        const w = Math.abs(Number(el.width ?? 0));
        const h = Math.abs(Number(el.height ?? 0));
        if (Array.isArray(el.points) && el.points.length > 0) {
          for (const pt of el.points) {
            const px = x + Number(pt[0] ?? 0);
            const py = y + Number(pt[1] ?? 0);
            if (px < minX) minX = px;
            if (py < minY) minY = py;
            if (px > maxX) maxX = px;
            if (py > maxY) maxY = py;
          }
        } else {
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x + Math.max(w, 24) > maxX) maxX = x + Math.max(w, 24);
          if (y + Math.max(h, 20) > maxY) maxY = y + Math.max(h, 20);
        }
      }

      const pad = 34;
      const vbX = minX - pad;
      const vbY = minY - pad;
      const vbW = Math.max(140, maxX - minX + pad * 2);
      const vbH = Math.max(96, maxY - minY + pad * 2);
      const bg = typeof json.appState?.viewBackgroundColor === 'string' && json.appState.viewBackgroundColor !== 'transparent'
        ? json.appState.viewBackgroundColor
        : undefined;

      return { elements, viewBox: `${vbX} ${vbY} ${vbW} ${vbH}`, bg };
    } catch {
      return null;
    }
  }, [text]);

  if (!parsed) {
    return (
      <div className="pc-live-empty">
        {locale === 'zh' ? '空白画板 · 双击绘制' : 'Blank sketch · Double-click'}
      </div>
    );
  }

  return (
    <div className="pc-live-excalidraw" style={parsed.bg && parsed.bg !== '#ffffff' ? { background: parsed.bg } : undefined}>
      <svg viewBox={parsed.viewBox} preserveAspectRatio="xMidYMid meet" className="pc-live-svg">
        {parsed.elements.map((el, idx) => {
          const x = Number(el.x ?? 0);
          const y = Number(el.y ?? 0);
          const w = Number(el.width ?? 0);
          const h = Number(el.height ?? 0);
          const stroke = el.strokeColor && el.strokeColor !== 'transparent' ? el.strokeColor : '#1e293b';
          const fill = el.backgroundColor && el.backgroundColor !== 'transparent' ? el.backgroundColor : 'none';
          const sw = Math.max(1.4, Number(el.strokeWidth ?? 1.8));
          const opacity = Math.min(1, Math.max(0.18, Number(el.opacity ?? 100) / 100));
          const key = el.id || `el-${idx}`;

          if (el.type === 'rectangle') {
            return <rect key={key} x={x} y={y} width={Math.abs(w)} height={Math.abs(h)} rx={10} fill={fill} stroke={stroke} strokeWidth={sw} opacity={opacity} />;
          }
          if (el.type === 'ellipse') {
            return <ellipse key={key} cx={x + w / 2} cy={y + h / 2} rx={Math.abs(w) / 2} ry={Math.abs(h) / 2} fill={fill} stroke={stroke} strokeWidth={sw} opacity={opacity} />;
          }
          if (el.type === 'diamond') {
            const pts = `${x + w / 2},${y} ${x + w},${y + h / 2} ${x + w / 2},${y + h} ${x},${y + h / 2}`;
            return <polygon key={key} points={pts} fill={fill} stroke={stroke} strokeWidth={sw} opacity={opacity} />;
          }
          if ((el.type === 'line' || el.type === 'arrow' || el.type === 'freedraw') && Array.isArray(el.points) && el.points.length >= 2) {
            const d = el.points.map((pt, i) => `${i === 0 ? 'M' : 'L'}${x + pt[0]} ${y + pt[1]}`).join(' ');
            const last = el.points[el.points.length - 1]!;
            const prev = el.points[el.points.length - 2]!;
            const angle = Math.atan2(last[1] - prev[1], last[0] - prev[0]);
            const ax = x + last[0];
            const ay = y + last[1];
            const headLen = 10;
            const headD = el.type === 'arrow'
              ? `M${ax - headLen * Math.cos(angle - 0.45)} ${ay - headLen * Math.sin(angle - 0.45)} L${ax} ${ay} L${ax - headLen * Math.cos(angle + 0.45)} ${ay - headLen * Math.sin(angle + 0.45)}`
              : null;
            return (
              <g key={key} opacity={opacity}>
                <path d={d} fill="none" stroke={stroke} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" />
                {headD && <path d={headD} fill="none" stroke={stroke} strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round" />}
              </g>
            );
          }
          if (el.type === 'text' && el.text) {
            const lines = String(el.text).split('\n').slice(0, 4);
            const fs = Math.max(12, Math.min(28, Number(el.fontSize ?? 16)));
            return (
              <text key={key} x={x} y={y + fs * 0.92} fill={stroke} fontSize={fs} fontWeight="500" fontFamily="-apple-system, BlinkMacSystemFont, sans-serif" opacity={opacity}>
                {lines.map((line, li) => (
                  <tspan key={li} x={x} dy={li === 0 ? 0 : fs * 1.28}>{line}</tspan>
                ))}
              </text>
            );
          }
          return null;
        })}
      </svg>
    </div>
  );
};

// ---------------- Sheets (.pisheet / .csv) Notion-Grade Data Grid ----------------
function parseCsvRows(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 14)
    .map((line) => line.split(',').slice(0, 6).map((c) => c.trim().replace(/^"|"$/g, '')));
}

function parsePiSheetRows(text: string): string[][] {
  try {
    const json = JSON.parse(text) as {
      sheetOrder?: string[];
      sheets?: Record<string, { cellData?: Record<string, Record<string, { v?: unknown; f?: string }>> }>;
    };
    const sheets = json.sheets ?? {};
    const firstKey = (Array.isArray(json.sheetOrder) && json.sheetOrder[0]) || Object.keys(sheets)[0];
    const sheet = firstKey ? sheets[firstKey] : undefined;
    const cellData = sheet?.cellData;
    if (!cellData) return [];

    const rowIndexes = Object.keys(cellData).map(Number).filter(Number.isFinite).sort((a, b) => a - b).slice(0, 12);
    let maxCol = 0;
    for (const r of rowIndexes) {
      for (const c of Object.keys(cellData[String(r)] ?? {}).map(Number).filter(Number.isFinite)) {
        if (c > maxCol) maxCol = c;
      }
    }
    const cols = Math.min(5, Math.max(2, maxCol + 1));
    return rowIndexes.map((r) => {
      const row = cellData[String(r)] ?? {};
      return Array.from({ length: cols }, (_, c) => {
        const cell = row[String(c)];
        if (!cell) return '';
        if (cell.v !== undefined && cell.v !== null && String(cell.v) !== '') return String(cell.v);
        if (cell.f) return cell.f;
        return '';
      });
    });
  } catch {
    return [];
  }
}

function statusPillTone(value: string): 'ok' | 'warn' | 'info' | null {
  const v = value.trim().toLowerCase();
  if (['已锁定', '就绪', '完成', '通过', 'done', 'ready', 'locked', 'pass'].includes(v)) return 'ok';
  if (['待渲染', '待更新', '待审', 'pending', 'stale', 'todo'].includes(v)) return 'warn';
  if (['进行中', '运行中', 'active', 'running', 'wip'].includes(v)) return 'info';
  return null;
}

export const SheetLivePreview: React.FC<{ text: string; isCsv?: boolean; locale: 'zh' | 'en' }> = ({ text, isCsv, locale }) => {
  const rows = useMemo(() => (isCsv ? parseCsvRows(text) : parsePiSheetRows(text)), [text, isCsv]);

  if (rows.length === 0) {
    return (
      <div className="pc-live-empty">
        {locale === 'zh' ? '空白表格 · 双击编辑' : 'Empty sheet · Double-click'}
      </div>
    );
  }

  return (
    <div className="pc-live-sheet nowheel">
      <table className="pc-mini-table">
        <tbody>
          {rows.map((row, ri) => (
            <tr key={ri} className={ri === 0 ? 'is-head' : undefined}>
              {row.map((cell, ci) => {
                const tone = ri > 0 ? statusPillTone(cell) : null;
                const isNum = ri > 0 && /^-?\d+(\.\d+)?$/.test(cell.trim());
                return (
                  <td key={ci} title={cell} className={isNum ? 'is-num' : undefined}>
                    {tone ? (
                      <span className={`pc-sheet-pill is-${tone}`}>
                        <span className="pc-sheet-dot" />
                        {cell}
                      </span>
                    ) : (
                      cell
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

// ---------------- 3D Stage (.pi3d) Real Interactive Orbit-Drag 3D Viewport ----------------
interface Pi3dObject {
  id?: string;
  name?: string;
  type?: string;
  position?: [number, number, number];
  scale?: [number, number, number];
  material?: { color?: string };
}

function shadeHex(hex: string, factor: number): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return hex;
  const r = Math.min(255, Math.max(0, Math.round(parseInt(clean.slice(0, 2), 16) * factor)));
  const g = Math.min(255, Math.max(0, Math.round(parseInt(clean.slice(2, 4), 16) * factor)));
  const b = Math.min(255, Math.max(0, Math.round(parseInt(clean.slice(4, 6), 16) * factor)));
  return `rgb(${r}, ${g}, ${b})`;
}

export const Scene3dLivePreview: React.FC<{ text: string; locale: 'zh' | 'en' }> = ({ text, locale }) => {
  const [orbit, setOrbit] = useState({ yaw: 0.68, pitch: 0.44 });
  const dragRef = useRef<{ x: number; y: number; yaw: number; pitch: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  const scene = useMemo(() => {
    try {
      const json = JSON.parse(text) as {
        environment?: { background?: string };
        objects?: Pi3dObject[];
      };
      const bg = typeof json.environment?.background === 'string' ? json.environment.background : '#111827';
      const objects = Array.isArray(json.objects) ? json.objects : [];
      return { bg, objects };
    } catch {
      return null;
    }
  }, [text]);

  if (!scene) {
    return (
      <div className="pc-live-empty">
        {locale === 'zh' ? '3D 舞台 · 双击进入' : '3D Stage · Double-click'}
      </div>
    );
  }

  // Real 3D camera perspective projection with interactive yaw & pitch
  const cosY = Math.cos(orbit.yaw);
  const sinY = Math.sin(orbit.yaw);
  const cosP = Math.cos(orbit.pitch);
  const sinP = Math.sin(orbit.pitch);
  const camDist = 9.2;
  const focal = 230;

  const project = (x: number, y: number, z: number): { sx: number; sy: number; depth: number } => {
    const rx = x * cosY - z * sinY;
    const rz = x * sinY + z * cosY;
    const ry = (y - 0.65) * cosP - rz * sinP;
    const cz = (y - 0.65) * sinP + rz * cosP + camDist;
    const scale = focal / Math.max(1.5, cz);
    return { sx: 160 + rx * scale, sy: 108 - ry * scale, depth: cz };
  };

  interface FaceRender {
    key: string;
    points: string;
    fill: string;
    stroke: string;
    depth: number;
  }

  const faces: FaceRender[] = [];
  const spheres: Array<{ key: string; cx: number; cy: number; r: number; color: string; depth: number }> = [];

  for (let oi = 0; oi < scene.objects.length; oi += 1) {
    const obj = scene.objects[oi]!;
    const [px, py, pz] = obj.position ?? [0, 0, 0];
    const [sx, sy, sz] = obj.scale ?? [1, 1, 1];
    const color = obj.material?.color || '#38bdf8';
    const key = obj.id || `obj-${oi}`;

    if (obj.type === 'sphere') {
      const p = project(px, py, pz);
      const r = Math.max(7, Math.min(34, ((sx + sy + sz) / 3) * (focal / Math.max(2, p.depth)) * 0.56));
      spheres.push({ key, cx: p.sx, cy: p.sy, r, color, depth: p.depth });
      continue;
    }

    const hx = Math.min(4.2, Math.max(0.2, sx / 2));
    const hy = Math.min(3.5, Math.max(0.06, sy / 2));
    const hz = Math.min(4.2, Math.max(0.2, sz / 2));

    const v = [
      project(px - hx, py - hy, pz - hz), // 0
      project(px + hx, py - hy, pz - hz), // 1
      project(px + hx, py + hy, pz - hz), // 2
      project(px - hx, py + hy, pz - hz), // 3
      project(px - hx, py - hy, pz + hz), // 4
      project(px + hx, py - hy, pz + hz), // 5
      project(px + hx, py + hy, pz + hz), // 6
      project(px - hx, py + hy, pz + hz), // 7
    ];

    const quads: Array<{ idx: [number, number, number, number]; shade: number; name: string }> = [
      { idx: [3, 2, 6, 7], shade: 1.08, name: 'top' },
      { idx: [4, 5, 6, 7], shade: 0.88, name: 'front' },
      { idx: [0, 1, 2, 3], shade: 0.72, name: 'back' },
      { idx: [1, 5, 6, 2], shade: 0.94, name: 'right' },
      { idx: [0, 4, 7, 3], shade: 0.66, name: 'left' },
    ];

    const isGroundPlane =
      (sy <= 0.35 && py <= 0.15 && Math.max(sx, sz) >= 3) ||
      /floor|ground|plane/i.test(`${obj.id ?? ''} ${obj.name ?? ''}`);
    const depthBias = isGroundPlane ? 100 : 0;

    for (const q of quads) {
      const pts = q.idx.map((i) => v[i]!);
      const avgDepth = pts.reduce((acc, p) => acc + p.depth, 0) / 4 + depthBias;
      faces.push({
        key: `${key}-${q.name}`,
        points: pts.map((p) => `${p.sx.toFixed(1)},${p.sy.toFixed(1)}`).join(' '),
        fill: shadeHex(color, q.shade),
        stroke: isGroundPlane ? 'rgba(255,255,255,0.08)' : 'rgba(255,255,255,0.18)',
        depth: avgDepth,
      });
    }
  }

  const drawList = [
    ...faces.map((f) => ({ kind: 'face' as const, depth: f.depth, data: f })),
    ...spheres.map((s) => ({ kind: 'sphere' as const, depth: s.depth, data: s })),
  ].sort((a, b) => b.depth - a.depth);

  const gridLines: Array<{ x1: number; y1: number; x2: number; y2: number; k: string }> = [];
  for (let g = -4; g <= 4; g += 2) {
    const a1 = project(g, 0, -4);
    const a2 = project(g, 0, 4);
    gridLines.push({ x1: a1.sx, y1: a1.sy, x2: a2.sx, y2: a2.sy, k: `gx-${g}` });
    const b1 = project(-4, 0, g);
    const b2 = project(4, 0, g);
    gridLines.push({ x1: b1.sx, y1: b1.sy, x2: b2.sx, y2: b2.sy, k: `gz-${g}` });
  }

  return (
    <div
      className={`pc-live-3d nodrag ${dragging ? 'is-orbiting' : ''}`}
      style={{ background: `radial-gradient(circle at 50% 28%, color-mix(in srgb, ${scene.bg} 74%, #3b4a62), ${scene.bg})` }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        e.currentTarget.setPointerCapture(e.pointerId);
        dragRef.current = { x: e.clientX, y: e.clientY, yaw: orbit.yaw, pitch: orbit.pitch };
        setDragging(true);
      }}
      onPointerMove={(e) => {
        if (!dragRef.current) return;
        e.stopPropagation();
        const dx = e.clientX - dragRef.current.x;
        const dy = e.clientY - dragRef.current.y;
        setOrbit({
          yaw: dragRef.current.yaw + dx * 0.012,
          pitch: Math.max(0.08, Math.min(1.25, dragRef.current.pitch + dy * 0.009)),
        });
      }}
      onPointerUp={(e) => {
        if (!dragRef.current) return;
        e.stopPropagation();
        dragRef.current = null;
        setDragging(false);
      }}
    >
      <svg viewBox="0 0 320 200" preserveAspectRatio="xMidYMid slice" className="pc-live-svg">
        {gridLines.map((l) => (
          <line key={l.k} x1={l.x1} y1={l.y1} x2={l.x2} y2={l.y2} stroke="rgba(255,255,255,0.11)" strokeWidth="0.8" />
        ))}
        {drawList.map((item) => {
          if (item.kind === 'sphere') {
            const s = item.data;
            return (
              <g key={s.key}>
                <circle cx={s.cx} cy={s.cy} r={s.r} fill={s.color} stroke="rgba(255,255,255,0.32)" strokeWidth="0.9" />
                <circle cx={s.cx - s.r * 0.28} cy={s.cy - s.r * 0.3} r={s.r * 0.28} fill="rgba(255,255,255,0.42)" />
              </g>
            );
          }
          const f = item.data;
          return <polygon key={f.key} points={f.points} fill={f.fill} stroke={f.stroke} strokeWidth="0.7" strokeLinejoin="round" />;
        })}
      </svg>
      <div className="pc-live-3d-orbit-hint">
        {locale === 'zh' ? '拖动旋转 · 双击进入' : 'Drag to orbit'}
      </div>
    </div>
  );
};

// ---------------- Docs (.md / .pidoc) Editorial Paper Preview ----------------
function extractPidocMarkdown(text: string): string {
  try {
    const json = JSON.parse(text) as { markdown?: string; content?: string; title?: string };
    if (typeof json.markdown === 'string') return json.markdown;
    if (typeof json.content === 'string') return json.content;
    return json.title ? `# ${json.title}` : '';
  } catch {
    return text;
  }
}

export const DocLivePreview: React.FC<{ text: string; isPidoc?: boolean }> = ({ text, isPidoc }) => {
  const md = useMemo(() => (isPidoc ? extractPidocMarkdown(text) : text), [text, isPidoc]);
  return (
    <div className="pc-live-doc-wrap">
      <div className="pc-live-doc nowheel">
        <MiniMarkdown text={md.slice(0, 4000)} />
      </div>
      <div className="pc-doc-fade" aria-hidden="true" />
    </div>
  );
};

// ---------------- Frameless Inline Video Player ----------------
export const VideoLivePlayer: React.FC<{
  url: string;
  posterUrl?: string | null;
  onLoadedDimensions?: (w: number, h: number) => void;
  onError: () => void;
}> = ({ url, posterUrl, onLoadedDimensions, onError }) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);

  return (
    <div
      className="pc-live-video-wrap"
      onClick={(e) => {
        e.stopPropagation();
        const v = videoRef.current;
        if (!v) return;
        if (v.paused) void v.play();
        else v.pause();
      }}
    >
      <video
        ref={videoRef}
        src={url}
        poster={posterUrl ?? undefined}
        playsInline
        controls={playing}
        className="pc-media-bleed-el nodrag"
        onLoadedMetadata={(e) => {
          const v = e.currentTarget;
          if (v.videoWidth > 0 && v.videoHeight > 0) {
            onLoadedDimensions?.(v.videoWidth, v.videoHeight);
          }
        }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={onError}
      />
      {!playing && (
        <button type="button" className="pc-video-play-orb nodrag" aria-label="Play video">
          <svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
            <path d="M6.5 4.2L16.2 10L6.5 15.8V4.2Z" />
          </svg>
        </button>
      )}
    </div>
  );
};

// ---------------- Compact Waveform Audio Pill ----------------
const WAVE_BARS = [28, 52, 74, 44, 88, 66, 95, 58, 40, 82, 92, 64, 48, 78, 54, 34, 70, 86, 50, 38, 62, 44];

export const AudioWavePlayer: React.FC<{ url: string; onError: () => void }> = ({ url, onError }) => {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [progress, setProgress] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const onTime = () => setProgress(el.duration ? el.currentTime / el.duration : 0);
    const onMeta = () => setDuration(Number.isFinite(el.duration) ? el.duration : 0);
    el.addEventListener('timeupdate', onTime);
    el.addEventListener('loadedmetadata', onMeta);
    return () => {
      el.removeEventListener('timeupdate', onTime);
      el.removeEventListener('loadedmetadata', onMeta);
    };
  }, []);

  const fmt = (sec: number) => {
    const s = Math.max(0, Math.floor(sec));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };

  return (
    <div className="pc-audio-pill nodrag" onClick={(e) => e.stopPropagation()}>
      <audio
        ref={audioRef}
        src={url}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={onError}
      />
      <button
        type="button"
        className="pc-audio-play"
        onClick={() => {
          const el = audioRef.current;
          if (!el) return;
          if (el.paused) void el.play();
          else el.pause();
        }}
        aria-label={playing ? 'Pause' : 'Play'}
      >
        {playing ? '❚❚' : '▶'}
      </button>
      <div
        className="pc-audio-bars"
        onClick={(e) => {
          const el = audioRef.current;
          if (!el || !el.duration) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
          el.currentTime = ratio * el.duration;
          setProgress(ratio);
        }}
      >
        {WAVE_BARS.map((h, i) => {
          const active = i / WAVE_BARS.length <= progress;
          return <span key={i} className={`pc-audio-bar ${active ? 'is-active' : ''}`} style={{ height: `${h}%` }} />;
        })}
      </div>
      <span className="pc-audio-dur">{duration > 0 ? fmt(duration) : '0:00'}</span>
    </div>
  );
};
