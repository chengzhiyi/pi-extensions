/**
 * Real in-canvas visual preview renderers for plugin & media nodes:
 * - Excalidraw (.excalidraw) -> live SVG vector preview of actual shapes/arrows/text
 * - Sheets (.pisheet / .csv) -> real mini spreadsheet data grid
 * - 3D Stage (.pi3d) -> live isometric 2.5D projection of actual scene objects when poster is absent
 * - Docs (.md / .pidoc) -> clean paper typography preview
 * - Video & Audio -> frameless inline player & compact waveform bar
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { MiniMarkdown } from '../markdown.tsx';

// ---------------- Excalidraw Live Vector Preview ----------------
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

      const pad = 28;
      const vbX = minX - pad;
      const vbY = minY - pad;
      const vbW = Math.max(120, maxX - minX + pad * 2);
      const vbH = Math.max(80, maxY - minY + pad * 2);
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
    <div className="pc-live-excalidraw" style={parsed.bg ? { background: parsed.bg } : undefined}>
      <svg viewBox={parsed.viewBox} preserveAspectRatio="xMidYMid meet" className="pc-live-svg">
        {parsed.elements.map((el, idx) => {
          const x = Number(el.x ?? 0);
          const y = Number(el.y ?? 0);
          const w = Number(el.width ?? 0);
          const h = Number(el.height ?? 0);
          const stroke = el.strokeColor && el.strokeColor !== 'transparent' ? el.strokeColor : '#1e293b';
          const fill = el.backgroundColor && el.backgroundColor !== 'transparent' ? el.backgroundColor : 'none';
          const sw = Math.max(1.2, Number(el.strokeWidth ?? 1.6));
          const opacity = Math.min(1, Math.max(0.15, Number(el.opacity ?? 100) / 100));
          const key = el.id || `el-${idx}`;

          if (el.type === 'rectangle') {
            return <rect key={key} x={x} y={y} width={Math.abs(w)} height={Math.abs(h)} rx={8} fill={fill} stroke={stroke} strokeWidth={sw} opacity={opacity} />;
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
              <text key={key} x={x} y={y + fs} fill={stroke} fontSize={fs} fontFamily="system-ui, -apple-system, sans-serif" opacity={opacity}>
                {lines.map((line, li) => (
                  <tspan key={li} x={x} dy={li === 0 ? 0 : fs * 1.25}>{line}</tspan>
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

// ---------------- Sheets (.pisheet / .csv) Mini Table Preview ----------------
function parseCsvRows(text: string): string[][] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 8)
    .map((line) => line.split(',').slice(0, 5).map((c) => c.trim().replace(/^"|"$/g, '')));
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

    const rowIndexes = Object.keys(cellData).map(Number).filter(Number.isFinite).sort((a, b) => a - b).slice(0, 7);
    let maxCol = 0;
    for (const r of rowIndexes) {
      for (const c of Object.keys(cellData[String(r)] ?? {}).map(Number).filter(Number.isFinite)) {
        if (c > maxCol) maxCol = c;
      }
    }
    const cols = Math.min(4, Math.max(2, maxCol + 1));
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
    <div className="pc-live-sheet">
      <table className="pc-mini-table">
        <tbody>
          {rows.map((row, ri) => (
            <tr key={ri} className={ri === 0 ? 'is-head' : undefined}>
              {row.map((cell, ci) => (
                <td key={ci} title={cell}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};

// ---------------- 3D Stage (.pi3d) Live Isometric Stage Preview ----------------
interface Pi3dObject {
  id?: string;
  name?: string;
  type?: string;
  position?: [number, number, number];
  scale?: [number, number, number];
  material?: { color?: string };
}

export const Scene3dLivePreview: React.FC<{ text: string; locale: 'zh' | 'en' }> = ({ text, locale }) => {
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

  // Isometric projection helper (x, y, z) -> (sx, sy) centered in 280x170 viewport
  const iso = (x: number, y: number, z: number): [number, number] => [
    140 + (x - z) * 18,
    108 + (x + z) * 9 - y * 20,
  ];

  const sorted = [...scene.objects].sort((a, b) => {
    const pa = a.position ?? [0, 0, 0];
    const pb = b.position ?? [0, 0, 0];
    return (pa[0] + pa[2]) - (pb[0] + pb[2]);
  });

  return (
    <div className="pc-live-3d" style={{ background: `radial-gradient(circle at 50% 35%, color-mix(in srgb, ${scene.bg} 78%, #334155), ${scene.bg})` }}>
      <svg viewBox="0 0 280 170" preserveAspectRatio="xMidYMid slice" className="pc-live-svg">
        {/* Subtle isometric ground plane */}
        <polygon
          points={`${iso(-4, 0, -4).join(',')} ${iso(4, 0, -4).join(',')} ${iso(4, 0, 4).join(',')} ${iso(-4, 0, 4).join(',')}`}
          fill="rgba(255,255,255,0.04)"
          stroke="rgba(255,255,255,0.14)"
          strokeWidth="0.9"
        />
        {[-2, 0, 2].map((g) => (
          <g key={g} stroke="rgba(255,255,255,0.09)" strokeWidth="0.7">
            <line x1={iso(g, 0, -4)[0]} y1={iso(g, 0, -4)[1]} x2={iso(g, 0, 4)[0]} y2={iso(g, 0, 4)[1]} />
            <line x1={iso(-4, 0, g)[0]} y1={iso(-4, 0, g)[1]} x2={iso(4, 0, g)[0]} y2={iso(4, 0, g)[1]} />
          </g>
        ))}

        {sorted.map((obj, idx) => {
          const [px, py, pz] = obj.position ?? [0, 0, 0];
          const [sx, sy, sz] = obj.scale ?? [1, 1, 1];
          const color = obj.material?.color || '#38bdf8';
          const key = obj.id || `obj-${idx}`;

          if (obj.type === 'sphere') {
            const [cx, cy] = iso(px, py, pz);
            const r = Math.max(6, Math.min(34, ((sx + sy + sz) / 3) * 14));
            return (
              <g key={key}>
                <circle cx={cx} cy={cy} r={r} fill={color} fillOpacity="0.88" stroke="rgba(255,255,255,0.35)" strokeWidth="1" />
                <circle cx={cx - r * 0.28} cy={cy - r * 0.28} r={r * 0.26} fill="rgba(255,255,255,0.38)" />
              </g>
            );
          }

          // Isometric box projection
          const hx = Math.min(4.2, Math.max(0.25, sx / 2));
          const hy = Math.min(3.5, Math.max(0.08, sy / 2));
          const hz = Math.min(4.2, Math.max(0.25, sz / 2));
          const topPts = [
            iso(px - hx, py + hy, pz - hz),
            iso(px + hx, py + hy, pz - hz),
            iso(px + hx, py + hy, pz + hz),
            iso(px - hx, py + hy, pz + hz),
          ].map((p) => p.join(',')).join(' ');
          const leftPts = [
            iso(px - hx, py + hy, pz + hz),
            iso(px + hx, py + hy, pz + hz),
            iso(px + hx, py - hy, pz + hz),
            iso(px - hx, py - hy, pz + hz),
          ].map((p) => p.join(',')).join(' ');
          const rightPts = [
            iso(px + hx, py + hy, pz - hz),
            iso(px + hx, py + hy, pz + hz),
            iso(px + hx, py - hy, pz + hz),
            iso(px + hx, py - hy, pz - hz),
          ].map((p) => p.join(',')).join(' ');

          return (
            <g key={key}>
              <polygon points={leftPts} fill={color} fillOpacity="0.65" stroke="rgba(255,255,255,0.18)" strokeWidth="0.7" />
              <polygon points={rightPts} fill={color} fillOpacity="0.82" stroke="rgba(255,255,255,0.18)" strokeWidth="0.7" />
              <polygon points={topPts} fill={color} fillOpacity="0.96" stroke="rgba(255,255,255,0.32)" strokeWidth="0.8" />
            </g>
          );
        })}
      </svg>
      <div className="pc-live-3d-tag">
        {locale === 'zh' ? `3D · ${scene.objects.length} 物体` : `3D · ${scene.objects.length} objs`}
      </div>
    </div>
  );
};

// ---------------- Docs (.md / .pidoc) Paper Preview ----------------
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
    <div className="pc-live-doc">
      <MiniMarkdown text={md.slice(0, 4000)} />
    </div>
  );
};

// ---------------- Frameless Inline Video Player ----------------
export const VideoLivePlayer: React.FC<{ url: string; posterUrl?: string | null; onError: () => void }> = ({ url, posterUrl, onError }) => {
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
