// Offline, zero-dependency, browser- and Node-compatible 2D motion component pack for @chengzhiyi/pi-video.
// Strictly deterministic frame(t) rendering: zero CSS animations/transitions, zero requestAnimationFrame,
// zero remote URLs, zero dynamic code evaluation. Driven purely by StyleProfile tokens.

export const SAFE_ZONE_9X16 = Object.freeze({
  baseCanvasWidth: 1920,
  baseCanvasHeight: 1080,
  x: Object.freeze([656, 1264]),
  y: Object.freeze([140, 880]),
  heroY: Object.freeze([140, 880]),
  subtitleY: Object.freeze([900, 1080]),
  width: 608,
  height: 740,
});

export const PORTRAIT_HERO_ZONE = Object.freeze({
  baseCanvasWidth: 1080,
  baseCanvasHeight: 1920,
  x: Object.freeze([72, 1008]),
  y: Object.freeze([260, 1520]),
  heroY: Object.freeze([260, 1520]),
  subtitleY: Object.freeze([1560, 1740]),
  width: 936,
  height: 1260,
});

export const DEFAULT_STYLE_PROFILE = Object.freeze({
  canvasMode: 'dual',
  borderRadius: 20,
  lightCanvas: Object.freeze({
    background: '#F8FAFC',
    surface: '#FFFFFF',
    inkPrimary: '#0F172A',
    inkSecondary: '#475569',
    border: '#E2E8F0',
  }),
  darkStage: Object.freeze({
    background: '#0B1120',
    surface: '#111827',
    inkPrimary: '#F8FAFC',
    inkSecondary: '#94A3B8',
    border: '#1E293B',
  }),
  accentColors: Object.freeze({
    primary: '#2563EB',
    secondary: '#10B981',
    warning: '#F59E0B',
    danger: '#EF4444',
    maxPerFrame: 2,
  }),
  typography: Object.freeze({
    displayFont: 'Inter, Noto Sans SC, system-ui, sans-serif',
    bodyFont: 'Inter, Noto Sans SC, system-ui, sans-serif',
    serifFont: "Georgia, 'Songti SC', 'Noto Serif SC', serif",
    monoFont: 'JetBrains Mono, ui-monospace, monospace',
    maxLayersPerFrame: 3,
    maxBodyLinesPerCard: 4,
    minWhitespaceRatio: 0.55,
  }),
  motionPhysics: Object.freeze({
    defaultEasing: 'easeInOut',
    cutSnapMs: 120,
    cameraDamping: 0.14,
  }),
  safeZone: Object.freeze({
    landscape: Object.freeze({
      width: 1920,
      height: 1080,
      scale2k: Object.freeze({ width: 2560, height: 1440 }),
      marginX: 120,
      marginY: 80,
    }),
    portrait9x16: SAFE_ZONE_9X16,
    card3x4: Object.freeze({
      baseCanvasWidth: 1920,
      baseCanvasHeight: 1080,
      x: Object.freeze([555, 1365]),
      heroY: Object.freeze([100, 940]),
    }),
  }),
  verticalCaptions: Object.freeze({
    fontSizePx: 76,
    bottomMarginPx: 180,
    maxCharsPerLine: 14,
  }),
});

const REMOTE_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function asFiniteNumber(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function asNonEmptyString(v, fallback) {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : fallback;
}

function normalizePair(raw, fallback) {
  if (Array.isArray(raw) && raw.length >= 2) {
    const a = Number(raw[0]);
    const b = Number(raw[1]);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) {
      return [a, b];
    }
  }
  return [fallback[0], fallback[1]];
}

export function roundNum(value, digits = 3) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round(n * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

export function progress(t, startSec = 0, durationSec = 1) {
  const dur = asFiniteNumber(durationSec, 0);
  if (dur <= 0) return t >= startSec ? 1 : 0;
  return clamp((asFiniteNumber(t, 0) - asFiniteNumber(startSec, 0)) / dur, 0, 1);
}

export function interpolate(from, to, p) {
  return from + (to - from) * p;
}

export const easings = Object.freeze({
  linear: (p) => clamp(p, 0, 1),
  easeIn: (p) => {
    const x = clamp(p, 0, 1);
    return x * x * x;
  },
  easeOut: (p) => {
    const x = clamp(p, 0, 1);
    return 1 - (1 - x) ** 3;
  },
  cubicOut: (p) => {
    const x = clamp(p, 0, 1);
    return 1 - (1 - x) ** 3;
  },
  easeInOut: (p) => {
    const x = clamp(p, 0, 1);
    return x < 0.5 ? 4 * x * x * x : 1 - ((-2 * x + 2) ** 3) / 2;
  },
  spring: (p) => {
    const x = clamp(p, 0, 1);
    if (x === 0 || x === 1) return x;
    const raw = 1 - Math.exp(-6.5 * x) * Math.cos(x * Math.PI * 2.25);
    return clamp(raw, 0, 1.06);
  },
});

export function resolveEasing(name) {
  if (typeof name === 'function') return name;
  if (typeof name === 'string' && Object.prototype.hasOwnProperty.call(easings, name)) {
    return easings[name];
  }
  return easings.easeInOut;
}

export function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function validateOfflineModuleSpecifier(raw, label = 'motionComponentsRelPath') {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) throw new Error(`${label} must be a non-empty local relative path`);
  if (/[\u0000-\u001f]/.test(value)) throw new Error(`${label} contains control characters`);
  if (REMOTE_SCHEME_RE.test(value)) {
    throw new Error(`${label} must be a local offline relative path (remote URLs are forbidden)`);
  }
  if (value.startsWith('./') || value.startsWith('../') || value.startsWith('/')) return value;
  return `./${value}`;
}

function mergeSurface(base, override) {
  if (!isPlainObject(override)) return { ...base };
  return {
    background: asNonEmptyString(override.background ?? override.bg, base.background),
    surface: asNonEmptyString(override.surface ?? override.card ?? override.panel, base.surface),
    inkPrimary: asNonEmptyString(override.inkPrimary ?? override.ink ?? override.text ?? override.foreground, base.inkPrimary),
    inkSecondary: asNonEmptyString(override.inkSecondary ?? override.muted ?? override.textMuted, base.inkSecondary),
    border: asNonEmptyString(override.border ?? override.stroke, base.border),
  };
}

/**
 * Normalizes either a full `style-profile.json` document (`visual.*`), its `visual` section,
 * or a compact `{ canvasMode, palette, typography, safeZone, motionPhysics, verticalCaptions }` object
 * into a canonical StyleProfile token structure.
 */
export function normalizeStyleProfile(input) {
  const root = isPlainObject(input) ? input : {};
  const visual = isPlainObject(root.visual) ? root.visual : root;

  const rawMode = String(visual.canvasMode ?? root.canvasMode ?? DEFAULT_STYLE_PROFILE.canvasMode).toLowerCase();
  const canvasMode = rawMode === 'light' || rawMode === 'dark' || rawMode === 'dual' || rawMode === 'custom'
    ? rawMode
    : 'dual';

  const compactPalette = isPlainObject(visual.palette)
    ? visual.palette
    : isPlainObject(root.palette)
      ? root.palette
      : null;

  let lightCanvas = mergeSurface(DEFAULT_STYLE_PROFILE.lightCanvas, visual.lightCanvas);
  let darkStage = mergeSurface(DEFAULT_STYLE_PROFILE.darkStage, visual.darkStage);

  const rawAccents = isPlainObject(visual.accentColors)
    ? visual.accentColors
    : isPlainObject(root.accentColors)
      ? root.accentColors
      : {};

  const accentColors = {
    primary: asNonEmptyString(
      compactPalette?.primary ?? compactPalette?.accent ?? compactPalette?.accentPrimary ?? rawAccents.primary,
      DEFAULT_STYLE_PROFILE.accentColors.primary,
    ),
    secondary: asNonEmptyString(
      compactPalette?.secondary ?? compactPalette?.success ?? compactPalette?.accentSecondary ?? rawAccents.secondary,
      DEFAULT_STYLE_PROFILE.accentColors.secondary,
    ),
    warning: asNonEmptyString(
      compactPalette?.warning ?? rawAccents.warning,
      DEFAULT_STYLE_PROFILE.accentColors.warning,
    ),
    danger: asNonEmptyString(
      compactPalette?.danger ?? compactPalette?.error ?? rawAccents.danger,
      DEFAULT_STYLE_PROFILE.accentColors.danger,
    ),
    maxPerFrame: Math.max(1, Math.min(4, Math.round(asFiniteNumber(rawAccents.maxPerFrame, DEFAULT_STYLE_PROFILE.accentColors.maxPerFrame)))),
  };

  if (compactPalette) {
    if (canvasMode === 'light') {
      lightCanvas = mergeSurface(lightCanvas, compactPalette);
    } else if (canvasMode === 'dark') {
      darkStage = mergeSurface(darkStage, compactPalette);
    } else {
      // 'custom' or 'dual' with compact palette: apply to active custom palette and both surfaces if not individually supplied.
      if (!isPlainObject(visual.lightCanvas)) lightCanvas = mergeSurface(lightCanvas, compactPalette);
      if (!isPlainObject(visual.darkStage)) darkStage = mergeSurface(darkStage, compactPalette);
    }
  }

  const activeSurface = canvasMode === 'dark'
    ? darkStage
    : canvasMode === 'light'
      ? lightCanvas
      : compactPalette
        ? mergeSurface(lightCanvas, compactPalette)
        : lightCanvas;

  const palette = {
    ...activeSurface,
    primary: accentColors.primary,
    secondary: accentColors.secondary,
    warning: accentColors.warning,
    danger: accentColors.danger,
    maxPerFrame: accentColors.maxPerFrame,
  };

  const rawTypo = isPlainObject(visual.typography)
    ? visual.typography
    : isPlainObject(root.typography)
      ? root.typography
      : {};
  const typography = {
    displayFont: asNonEmptyString(rawTypo.displayFont ?? rawTypo.display ?? rawTypo.headingFont, DEFAULT_STYLE_PROFILE.typography.displayFont),
    bodyFont: asNonEmptyString(rawTypo.bodyFont ?? rawTypo.body ?? rawTypo.sansFont, DEFAULT_STYLE_PROFILE.typography.bodyFont),
    serifFont: asNonEmptyString(rawTypo.serifFont ?? rawTypo.poeticFont ?? rawTypo.serif, DEFAULT_STYLE_PROFILE.typography.serifFont),
    monoFont: asNonEmptyString(rawTypo.monoFont ?? rawTypo.mono ?? rawTypo.codeFont, DEFAULT_STYLE_PROFILE.typography.monoFont),
    maxLayersPerFrame: Math.max(1, Math.min(3, Math.round(asFiniteNumber(rawTypo.maxLayersPerFrame, DEFAULT_STYLE_PROFILE.typography.maxLayersPerFrame)))),
    maxBodyLinesPerCard: Math.max(1, Math.min(4, Math.round(asFiniteNumber(rawTypo.maxBodyLinesPerCard, DEFAULT_STYLE_PROFILE.typography.maxBodyLinesPerCard)))),
    minWhitespaceRatio: clamp(asFiniteNumber(rawTypo.minWhitespaceRatio, DEFAULT_STYLE_PROFILE.typography.minWhitespaceRatio), 0.4, 0.85),
  };

  const rawPhysics = isPlainObject(visual.motionPhysics)
    ? visual.motionPhysics
    : isPlainObject(root.motionPhysics)
      ? root.motionPhysics
      : {};
  const motionPhysics = {
    defaultEasing: asNonEmptyString(rawPhysics.defaultEasing ?? rawPhysics.easing, DEFAULT_STYLE_PROFILE.motionPhysics.defaultEasing),
    cutSnapMs: Math.max(0, Math.round(asFiniteNumber(rawPhysics.cutSnapMs, DEFAULT_STYLE_PROFILE.motionPhysics.cutSnapMs))),
    cameraDamping: clamp(asFiniteNumber(rawPhysics.cameraDamping, DEFAULT_STYLE_PROFILE.motionPhysics.cameraDamping), 0.01, 1.0),
  };

  const rawSafeZones = isPlainObject(visual.safeZones)
    ? visual.safeZones
    : isPlainObject(root.safeZones)
      ? root.safeZones
      : {};
  const rawCompactSafe = isPlainObject(visual.safeZone)
    ? visual.safeZone
    : isPlainObject(root.safeZone)
      ? root.safeZone
      : {};
  const rawLandscape = isPlainObject(rawSafeZones.landscape16x9)
    ? rawSafeZones.landscape16x9
    : isPlainObject(rawCompactSafe.landscape)
      ? rawCompactSafe.landscape
      : {};
  const rawPortrait = isPlainObject(rawSafeZones.portrait9x16CenterColumn)
    ? rawSafeZones.portrait9x16CenterColumn
    : isPlainObject(rawCompactSafe.portrait9x16)
      ? rawCompactSafe.portrait9x16
      : rawCompactSafe;

  const xPair = normalizePair(
    rawPortrait.x ?? (rawPortrait.xMin !== undefined && rawPortrait.xMax !== undefined ? [rawPortrait.xMin, rawPortrait.xMax] : null),
    SAFE_ZONE_9X16.x,
  );
  const yPair = normalizePair(
    rawPortrait.heroY ?? rawPortrait.y ?? (rawPortrait.yMin !== undefined && rawPortrait.yMax !== undefined ? [rawPortrait.yMin, rawPortrait.yMax] : null),
    SAFE_ZONE_9X16.heroY,
  );
  const subtitleYPair = normalizePair(rawPortrait.subtitleY, SAFE_ZONE_9X16.subtitleY);

  const safeZone = {
    landscape: {
      width: Math.round(asFiniteNumber(rawLandscape.width ?? rawCompactSafe.width, 1920)),
      height: Math.round(asFiniteNumber(rawLandscape.height ?? rawCompactSafe.height, 1080)),
      scale2k: {
        width: Math.round(asFiniteNumber(rawLandscape.scale2k?.width, 2560)),
        height: Math.round(asFiniteNumber(rawLandscape.scale2k?.height, 1440)),
      },
      marginX: Math.round(asFiniteNumber(rawLandscape.marginX, 120)),
      marginY: Math.round(asFiniteNumber(rawLandscape.marginY, 80)),
    },
    portrait9x16: {
      baseCanvasWidth: Math.round(asFiniteNumber(rawPortrait.baseCanvasWidth, 1920)),
      baseCanvasHeight: Math.round(asFiniteNumber(rawPortrait.baseCanvasHeight, 1080)),
      x: xPair,
      y: yPair,
      heroY: yPair,
      subtitleY: subtitleYPair,
      width: xPair[1] - xPair[0],
      height: yPair[1] - yPair[0],
    },
    card3x4: {
      baseCanvasWidth: Math.round(asFiniteNumber(rawSafeZones.card3x4CenterColumn?.baseCanvasWidth, 1920)),
      baseCanvasHeight: Math.round(asFiniteNumber(rawSafeZones.card3x4CenterColumn?.baseCanvasHeight, 1080)),
      x: normalizePair(rawSafeZones.card3x4CenterColumn?.x, [555, 1365]),
      heroY: normalizePair(rawSafeZones.card3x4CenterColumn?.heroY, [100, 940]),
    },
  };

  const rawVertCap = isPlainObject(visual.verticalCaptions)
    ? visual.verticalCaptions
    : isPlainObject(root.verticalCaptions)
      ? root.verticalCaptions
      : {};
  const verticalCaptions = {
    fontSizePx: Math.max(24, Math.round(asFiniteNumber(rawVertCap.fontSizePx, DEFAULT_STYLE_PROFILE.verticalCaptions.fontSizePx))),
    bottomMarginPx: Math.max(20, Math.round(asFiniteNumber(rawVertCap.bottomMarginPx, DEFAULT_STYLE_PROFILE.verticalCaptions.bottomMarginPx))),
    maxCharsPerLine: Math.max(6, Math.round(asFiniteNumber(rawVertCap.maxCharsPerLine, DEFAULT_STYLE_PROFILE.verticalCaptions.maxCharsPerLine))),
  };

  const borderRadius = Math.max(0, Math.min(48, Math.round(asFiniteNumber(visual.borderRadius ?? root.borderRadius, DEFAULT_STYLE_PROFILE.borderRadius))));

  return {
    canvasMode,
    borderRadius,
    lightCanvas,
    darkStage,
    accentColors,
    palette,
    typography,
    motionPhysics,
    safeZone,
    verticalCaptions,
  };
}

/**
 * Resolves the effective color palette for a component given a normalized StyleProfile,
 * an optional explicit canvasMode override (`'light' | 'dark'`), and a semantic default role.
 */
export function resolveCanvasPalette(profile, canvasModeOverride, semanticDefault = 'light') {
  const norm = isPlainObject(profile?.palette) && isPlainObject(profile?.lightCanvas)
    ? profile
    : normalizeStyleProfile(profile);

  let mode = canvasModeOverride;
  if (mode !== 'light' && mode !== 'dark') {
    if (norm.canvasMode === 'light' || norm.canvasMode === 'dark') {
      mode = norm.canvasMode;
    } else if (norm.canvasMode === 'custom') {
      return { mode: 'custom', ...norm.palette };
    } else {
      mode = semanticDefault === 'dark' ? 'dark' : 'light';
    }
  }
  const surface = mode === 'dark' ? norm.darkStage : norm.lightCanvas;
  return {
    mode,
    ...surface,
    primary: norm.accentColors.primary,
    secondary: norm.accentColors.secondary,
    warning: norm.accentColors.warning,
    danger: norm.accentColors.danger,
  };
}

export function normalizeAspect(aspect) {
  const raw = String(aspect ?? '16:9').trim();
  if (raw === '9:16' || raw === 'portrait' || raw === 'vertical') return '9:16';
  return '16:9';
}

export function getStageDimensions(aspect, styleProfile, { scale2k = false } = {}) {
  const normAspect = normalizeAspect(aspect);
  const norm = isPlainObject(styleProfile?.safeZone) ? styleProfile : normalizeStyleProfile(styleProfile);
  if (normAspect === '9:16') {
    return {
      aspect: '9:16',
      width: 1080,
      height: 1920,
      viewWidth: 1080,
      viewHeight: 1920,
      safeRect: {
        x: PORTRAIT_HERO_ZONE.x[0],
        y: PORTRAIT_HERO_ZONE.y[0],
        width: PORTRAIT_HERO_ZONE.width,
        height: PORTRAIT_HERO_ZONE.height,
        xMin: PORTRAIT_HERO_ZONE.x[0],
        xMax: PORTRAIT_HERO_ZONE.x[1],
        yMin: PORTRAIT_HERO_ZONE.y[0],
        yMax: PORTRAIT_HERO_ZONE.y[1],
      },
    };
  }
  const sz = norm.safeZone.portrait9x16;
  const viewWidth = norm.safeZone.landscape.width || 1920;
  const viewHeight = norm.safeZone.landscape.height || 1080;
  return {
    aspect: '16:9',
    width: scale2k ? norm.safeZone.landscape.scale2k.width : viewWidth,
    height: scale2k ? norm.safeZone.landscape.scale2k.height : viewHeight,
    viewWidth,
    viewHeight,
    safeRect: {
      x: sz.x[0],
      y: sz.heroY[0],
      width: sz.x[1] - sz.x[0],
      height: sz.heroY[1] - sz.heroY[0],
      xMin: sz.x[0],
      xMax: sz.x[1],
      yMin: sz.heroY[0],
      yMax: sz.heroY[1],
    },
  };
}

export function isBoundsInsideSafeZone(bounds, safeRect) {
  if (!bounds || !safeRect) return false;
  const xMin = safeRect.xMin ?? safeRect.x?.[0] ?? 656;
  const xMax = safeRect.xMax ?? safeRect.x?.[1] ?? 1264;
  const yMin = safeRect.yMin ?? safeRect.heroY?.[0] ?? safeRect.y?.[0] ?? 140;
  const yMax = safeRect.yMax ?? safeRect.heroY?.[1] ?? safeRect.y?.[1] ?? 880;
  const eps = 1e-6;
  return (
    bounds.x >= xMin - eps &&
    bounds.y >= yMin - eps &&
    bounds.x + bounds.width <= xMax + eps &&
    bounds.y + bounds.height <= yMax + eps
  );
}

export function clampBoundsToSafeZone(rawBounds, aspect, styleProfile, constrainToSafeZone = true) {
  const stage = getStageDimensions(aspect, styleProfile);
  const safe = stage.safeRect;
  let width = Math.max(40, asFiniteNumber(rawBounds.width, safe.width - 40));
  let height = Math.max(40, asFiniteNumber(rawBounds.height, Math.min(420, safe.height - 40)));
  let x = asFiniteNumber(rawBounds.x, safe.xMin + (safe.width - width) / 2);
  let y = asFiniteNumber(rawBounds.y, safe.yMin + (safe.height - height) / 2);

  if (constrainToSafeZone !== false) {
    width = Math.min(width, safe.width);
    height = Math.min(height, safe.height);
    x = clamp(x, safe.xMin, safe.xMax - width);
    y = clamp(y, safe.yMin, safe.yMax - height);
  }
  return {
    x: roundNum(x, 2),
    y: roundNum(y, 2),
    width: roundNum(width, 2),
    height: roundNum(height, 2),
  };
}

function wrapTextByMaxChars(text, maxChars) {
  const str = String(text ?? '');
  if (!str) return [''];
  const limit = Math.max(6, Math.round(maxChars));
  const out = [];
  for (const para of str.split(/\r?\n/)) {
    if (para.length <= limit) {
      out.push(para);
      continue;
    }
    let remaining = para;
    while (remaining.length > limit) {
      let cut = remaining.lastIndexOf(' ', limit);
      if (cut < Math.floor(limit * 0.45)) cut = limit;
      out.push(remaining.slice(0, cut).trimEnd());
      remaining = remaining.slice(cut).trimStart();
    }
    if (remaining.length > 0) out.push(remaining);
  }
  return out.length ? out : [''];
}

function truncateText(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(1, maxChars - 1))}…`;
}

function attachMountHelper(component) {
  component.renderSvg = (t) => component.frame(t).svg;
  component.renderHtml = (t) => component.frame(t).html;
  component.mount = (container) => {
    if (!container || typeof container !== 'object') {
      throw new Error('mount(container) requires a DOM container element');
    }
    const update = (t) => {
      const snap = component.frame(t);
      container.innerHTML = snap.html;
      return snap;
    };
    update(0);
    return {
      component,
      update,
      frame: update,
    };
  };
  return component;
}

// ─────────────────────────────────────────────────────────────────────────────
// Component 1: DualAspectStage
// ─────────────────────────────────────────────────────────────────────────────

export function DualAspectStage(props = {}) {
  const style = normalizeStyleProfile(props.styleProfile);
  const aspect = normalizeAspect(props.aspect);
  const scale2k = Boolean(props.scale2k);
  const stage = getStageDimensions(aspect, style, { scale2k });
  const palette = resolveCanvasPalette(style, props.canvasMode, style.canvasMode === 'dark' ? 'dark' : 'light');
  const bgColor = asNonEmptyString(props.background, palette.background);
  const showSafeZoneGuide = Boolean(props.showSafeZoneGuide);
  const durationSec = Math.max(0.1, asFiniteNumber(props.durationSec, 10));
  const rawChildren = Array.isArray(props.children) ? props.children : [];

  const resolvedChildren = rawChildren.map((child) => {
    if (child && typeof child.frame === 'function') return child;
    return createMotionComponent(child, {
      styleProfile: style,
      aspect,
      canvasMode: props.canvasMode,
    });
  });

  const component = {
    type: 'DualAspectStage',
    props,
    style,
    aspect,
    duration: durationSec,
    frame(t = 0) {
      const clampedT = clamp(asFiniteNumber(t, 0), 0, durationSec);
      const childSnapshots = resolvedChildren.map((c) => c.frame(clampedT));
      const allHeroInsideSafeZone = childSnapshots.every((snap) => isBoundsInsideSafeZone(snap.bounds, stage.safeRect));

      const guideSvg = showSafeZoneGuide
        ? `<g data-pi-safe-zone-guide="true" opacity="0.85">` +
          `<rect x="${stage.safeRect.xMin}" y="${stage.safeRect.yMin}" width="${stage.safeRect.width}" height="${stage.safeRect.height}" fill="none" stroke="${escapeXml(palette.primary)}" stroke-width="2" stroke-dasharray="10 8" rx="8"/>` +
          `<text x="${stage.safeRect.xMin + 12}" y="${stage.safeRect.yMin + 24}" fill="${escapeXml(palette.primary)}" font-family="${escapeXml(style.typography.monoFont)}" font-size="16" font-weight="600">${aspect === '16:9' ? `9:16 SAFE ZONE (${stage.safeRect.width}x${stage.safeRect.height})` : `PORTRAIT HERO ZONE (${stage.safeRect.width}x${stage.safeRect.height})`}</text>` +
          `</g>`
        : '';

      const safeZoneAttr = `${stage.safeRect.xMin},${stage.safeRect.yMin},${stage.safeRect.xMax},${stage.safeRect.yMax}`;
      const svg =
        `<svg data-pi-motion-stage="true" data-aspect="${aspect}" data-canvas-mode="${escapeXml(palette.mode)}" data-safe-zone="${safeZoneAttr}" data-time="${roundNum(clampedT, 4)}" width="${stage.width}" height="${stage.height}" viewBox="0 0 ${stage.viewWidth} ${stage.viewHeight}" role="img" aria-label="DualAspectStage ${aspect}">` +
        `<rect x="0" y="0" width="${stage.viewWidth}" height="${stage.viewHeight}" fill="${escapeXml(bgColor)}"/>` +
        childSnapshots.map((s) => s.svg).join('') +
        guideSvg +
        `</svg>`;

      const html =
        `<div data-pi-motion-stage="true" data-aspect="${aspect}" data-canvas-mode="${escapeXml(palette.mode)}" data-safe-zone="${safeZoneAttr}" style="position:relative;width:${stage.width}px;height:${stage.height}px;overflow:hidden;background:${escapeXml(bgColor)};">` +
        svg +
        `</div>`;

      return {
        type: 'DualAspectStage',
        t: roundNum(clampedT, 4),
        aspect,
        viewport: { width: stage.width, height: stage.height, viewWidth: stage.viewWidth, viewHeight: stage.viewHeight },
        bounds: { x: 0, y: 0, width: stage.viewWidth, height: stage.viewHeight },
        safeRect: { ...stage.safeRect },
        layerCount: Math.min(3, 1 + (childSnapshots.length > 0 ? 1 : 0) + (showSafeZoneGuide ? 1 : 0)),
        allHeroInsideSafeZone,
        children: childSnapshots,
        state: {
          aspect,
          canvasMode: palette.mode,
          background: bgColor,
          showSafeZoneGuide,
          childCount: childSnapshots.length,
          suppressSubtitles: childSnapshots.some((s) => Boolean(s.state?.suppressSubtitles)),
        },
        svg,
        html,
      };
    },
  };

  return attachMountHelper(component);
}

// ─────────────────────────────────────────────────────────────────────────────
// Component 2: WindowFrame
// ─────────────────────────────────────────────────────────────────────────────

export function WindowFrame(props = {}) {
  const style = normalizeStyleProfile(props.styleProfile);
  const aspect = normalizeAspect(props.aspect);
  const palette = resolveCanvasPalette(style, props.canvasMode, 'dark');
  const ease = resolveEasing(props.easing ?? style.motionPhysics.defaultEasing);
  const isPortrait = aspect === '9:16';

  const defaultBounds = isPortrait
    ? { x: 96, y: 480, width: 888, height: 600 }
    : { x: 676, y: 240, width: 568, height: 420 };

  const baseBounds = clampBoundsToSafeZone(
    {
      x: props.x ?? defaultBounds.x,
      y: props.y ?? defaultBounds.y,
      width: props.width ?? defaultBounds.width,
      height: props.height ?? defaultBounds.height,
    },
    aspect,
    style,
    props.constrainToSafeZone !== false,
  );

  const title = String(props.title ?? 'workspace');
  const subtitle = String(props.subtitle ?? '');
  const rawLines = Array.isArray(props.lines) ? props.lines.map((l) => String(l ?? '')) : [];
  const maxLines = Math.min(isPortrait ? 10 : 8, Math.max(1, Math.round(asFiniteNumber(props.maxLines, isPortrait ? 8 : 6))));
  const lines = rawLines.slice(0, maxLines);
  const enterAt = asFiniteNumber(props.enterAt, 0);
  const enterDuration = Math.max(0.05, asFiniteNumber(props.enterDuration, 0.45));
  const typingStartSec = asFiniteNumber(props.typingStartSec, enterAt + 0.15);
  const typingSpeedCps = Math.max(1, asFiniteNumber(props.typingSpeedCps, 34));
  const highlightLineIndex = Number.isInteger(props.highlightLineIndex) ? props.highlightLineIndex : -1;
  const radius = Math.min(24, style.borderRadius);

  const component = {
    type: 'WindowFrame',
    props,
    style,
    aspect,
    frame(t = 0) {
      const time = Math.max(0, asFiniteNumber(t, 0));
      const pEnter = ease(progress(time, enterAt, enterDuration));
      const opacity = roundNum(clamp(pEnter, 0, 1), 4);
      const slideY = roundNum((1 - clamp(pEnter, 0, 1)) * 18, 2);
      const safe = getStageDimensions(aspect, style).safeRect;
      const drawY = roundNum(clamp(baseBounds.y + slideY, safe.yMin, safe.yMax - baseBounds.height), 2);
      const bounds = { x: baseBounds.x, y: drawY, width: baseBounds.width, height: baseBounds.height };

      // Deterministic progressive character reveal across lines
      const totalCharsBudget = time < typingStartSec
        ? 0
        : Math.floor((time - typingStartSec) * typingSpeedCps);
      let remainingBudget = totalCharsBudget;
      const visibleLines = [];
      let activeTypingLine = -1;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (remainingBudget <= 0) {
          visibleLines.push('');
        } else if (remainingBudget >= line.length) {
          visibleLines.push(line);
          remainingBudget -= line.length + 1;
        } else {
          visibleLines.push(line.slice(0, remainingBudget));
          activeTypingLine = i;
          remainingBudget = 0;
        }
      }
      const cursorOn = Math.floor(time * 2) % 2 === 0;
      const headerHeight = isPortrait ? 58 : 48;
      const fontSize = isPortrait ? 24 : 18;
      const lineHeight = isPortrait ? 44 : 36;
      const padX = isPortrait ? 32 : 24;
      const maxChars = Math.floor((bounds.width - padX * 2) / (fontSize * 0.62));
      const headerBg = palette.mode === 'dark' ? '#162033' : '#F1F5F9';

      const lineSvgParts = [];
      for (let i = 0; i < visibleLines.length; i++) {
        const ly = bounds.y + headerHeight + 36 + i * lineHeight;
        if (ly > bounds.y + bounds.height - 20) break;
        const isHighlighted = i === highlightLineIndex;
        if (isHighlighted) {
          lineSvgParts.push(
            `<rect x="${bounds.x + 12}" y="${roundNum(ly - fontSize - 2, 2)}" width="${bounds.width - 24}" height="${lineHeight - 4}" rx="8" fill="${escapeXml(palette.primary)}" fill-opacity="0.16"/>`,
          );
        }
        const displayed = truncateText(visibleLines[i], maxChars);
        const showCursor = cursorOn && (i === activeTypingLine || (activeTypingLine === -1 && i === lines.length - 1 && totalCharsBudget > 0));
        lineSvgParts.push(
          `<text x="${bounds.x + padX}" y="${roundNum(ly, 2)}" fill="${escapeXml(isHighlighted ? palette.inkPrimary : palette.inkSecondary)}" font-family="${escapeXml(style.typography.monoFont)}" font-size="${fontSize}" font-weight="${isHighlighted ? '600' : '400'}">${escapeXml(displayed)}${showCursor ? '▌' : ''}</text>`,
        );
      }

      const boundsAttr = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      // Strictly 3 visual layers: (1) window shell, (2) chrome header bar, (3) content body
      const svg =
        `<g data-component="WindowFrame" data-canvas-mode="${escapeXml(palette.mode)}" data-layers="3" data-bounds="${boundsAttr}" opacity="${opacity}">` +
        `<rect data-layer="1" x="${bounds.x}" y="${bounds.y}" width="${bounds.width}" height="${bounds.height}" rx="${radius}" fill="${escapeXml(palette.surface)}" stroke="${escapeXml(palette.border)}" stroke-width="2"/>` +
        `<g data-layer="2">` +
        `<rect x="${bounds.x + 1}" y="${bounds.y + 1}" width="${bounds.width - 2}" height="${headerHeight}" rx="${Math.max(0, radius - 1)}" fill="${escapeXml(headerBg)}"/>` +
        `<circle cx="${bounds.x + 24}" cy="${bounds.y + headerHeight / 2}" r="6" fill="${escapeXml(palette.danger)}"/>` +
        `<circle cx="${bounds.x + 44}" cy="${bounds.y + headerHeight / 2}" r="6" fill="${escapeXml(palette.warning)}"/>` +
        `<circle cx="${bounds.x + 64}" cy="${bounds.y + headerHeight / 2}" r="6" fill="${escapeXml(palette.secondary)}"/>` +
        `<text x="${bounds.x + 88}" y="${roundNum(bounds.y + headerHeight / 2 + 6, 2)}" fill="${escapeXml(palette.inkPrimary)}" font-family="${escapeXml(style.typography.displayFont)}" font-size="${isPortrait ? 20 : 16}" font-weight="600">${escapeXml(truncateText(title, 34))}</text>` +
        (subtitle
          ? `<text x="${bounds.x + bounds.width - padX}" y="${roundNum(bounds.y + headerHeight / 2 + 6, 2)}" text-anchor="end" fill="${escapeXml(palette.inkSecondary)}" font-family="${escapeXml(style.typography.monoFont)}" font-size="${isPortrait ? 16 : 13}">${escapeXml(truncateText(subtitle, 22))}</text>`
          : '') +
        `</g>` +
        `<g data-layer="3">${lineSvgParts.join('')}</g>` +
        `</g>`;

      const html =
        `<div data-component="WindowFrame" data-canvas-mode="${escapeXml(palette.mode)}" data-layers="3" data-bounds="${boundsAttr}" style="position:absolute;left:${bounds.x}px;top:${bounds.y}px;width:${bounds.width}px;height:${bounds.height}px;border-radius:${radius}px;background:${escapeXml(palette.surface)};border:2px solid ${escapeXml(palette.border)};opacity:${opacity};overflow:hidden;box-sizing:border-box;">` +
        `<div style="height:${headerHeight}px;padding:0 ${padX}px;display:flex;align-items:center;justify-content:space-between;background:${escapeXml(headerBg)};color:${escapeXml(palette.inkPrimary)};font-family:${escapeXml(style.typography.displayFont)};font-weight:600;"><span>${escapeXml(title)}</span><span style="color:${escapeXml(palette.inkSecondary)};font-family:${escapeXml(style.typography.monoFont)};font-size:13px;">${escapeXml(subtitle)}</span></div>` +
        `<pre style="margin:0;padding:18px ${padX}px;color:${escapeXml(palette.inkSecondary)};font-family:${escapeXml(style.typography.monoFont)};font-size:${fontSize}px;line-height:${roundNum(lineHeight / fontSize, 2)};white-space:pre-wrap;">${escapeXml(visibleLines.join('\n'))}</pre>` +
        `</div>`;

      return {
        type: 'WindowFrame',
        t: roundNum(time, 4),
        bounds,
        layerCount: 3,
        state: {
          canvasMode: palette.mode,
          opacity,
          revealedChars: totalCharsBudget,
          visibleLines,
          highlightLineIndex,
          cursorOn,
        },
        svg,
        html,
      };
    },
  };

  return attachMountHelper(component);
}

// ─────────────────────────────────────────────────────────────────────────────
// Component 3: CodeTestFlip
// ─────────────────────────────────────────────────────────────────────────────

export function CodeTestFlip(props = {}) {
  const style = normalizeStyleProfile(props.styleProfile);
  const aspect = normalizeAspect(props.aspect);
  const palette = resolveCanvasPalette(style, props.canvasMode, 'dark');
  const ease = resolveEasing(props.easing ?? style.motionPhysics.defaultEasing);
  const isPortrait = aspect === '9:16';

  const defaultBounds = isPortrait
    ? { x: 96, y: 500, width: 888, height: 560 }
    : { x: 676, y: 250, width: 568, height: 400 };

  const bounds = clampBoundsToSafeZone(
    {
      x: props.x ?? defaultBounds.x,
      y: props.y ?? defaultBounds.y,
      width: props.width ?? defaultBounds.width,
      height: props.height ?? defaultBounds.height,
    },
    aspect,
    style,
    props.constrainToSafeZone !== false,
  );

  const title = String(props.title ?? 'Verification');
  const beforeLabel = String(props.beforeLabel ?? 'FAIL');
  const afterLabel = String(props.afterLabel ?? 'PASS');
  const beforeLines = (Array.isArray(props.beforeLines) && props.beforeLines.length
    ? props.beforeLines
    : ['x expected deterministic output', '  received drift at frame(1.5)']).slice(0, 4).map(String);
  const afterLines = (Array.isArray(props.afterLines) && props.afterLines.length
    ? props.afterLines
    : ['✓ deterministic frame(1.5) verified', '  0 diff across repeated renders']).slice(0, 4).map(String);
  const flipAt = asFiniteNumber(props.flipAt, 2.0);
  const flipDuration = Math.max(0.05, asFiniteNumber(props.flipDuration, 0.35));
  const highlightAt = asFiniteNumber(props.highlightAt, 0.5);
  const radius = Math.min(24, style.borderRadius);

  const component = {
    type: 'CodeTestFlip',
    props,
    style,
    aspect,
    frame(t = 0) {
      const time = Math.max(0, asFiniteNumber(t, 0));
      const rawFlip = progress(time, flipAt, flipDuration);
      const flipProgress = roundNum(ease(rawFlip), 4);
      const isAfter = flipProgress >= 0.5;
      const phase = time < flipAt ? 'before' : time >= flipAt + flipDuration ? 'after' : 'flipping';
      const activeLines = isAfter ? afterLines : beforeLines;
      const activeLabel = isAfter ? afterLabel : beforeLabel;
      const statusColor = isAfter ? palette.secondary : palette.danger;

      // Scale squeeze during flip midpoint for crisp deterministic card flip without CSS keyframes
      const flipScaleY = roundNum(Math.max(0.08, Math.abs(Math.cos(clamp(flipProgress, 0, 1) * Math.PI))), 4);
      const centerY = roundNum(bounds.y + bounds.height / 2, 2);

      // Timestamped highlight cursor scans lines deterministically
      const scanIndex = time < highlightAt
        ? -1
        : Math.min(activeLines.length - 1, Math.floor((time - highlightAt) / 0.55) % Math.max(1, activeLines.length));

      const padX = isPortrait ? 34 : 26;
      const fontSize = isPortrait ? 24 : 18;
      const lineHeight = isPortrait ? 52 : 42;
      const maxChars = Math.floor((bounds.width - padX * 2) / (fontSize * 0.62));
      const badgeW = isPortrait ? 132 : 104;
      const badgeH = isPortrait ? 40 : 32;

      const linesSvg = activeLines.map((line, i) => {
        const ly = bounds.y + (isPortrait ? 148 : 124) + i * lineHeight;
        const isHot = i === scanIndex;
        const highlightRect = isHot
          ? `<rect x="${bounds.x + 14}" y="${roundNum(ly - fontSize - 6, 2)}" width="${bounds.width - 28}" height="${lineHeight - 4}" rx="10" fill="${escapeXml(statusColor)}" fill-opacity="0.16"/>`
          : '';
        return (
          highlightRect +
          `<text x="${bounds.x + padX}" y="${roundNum(ly, 2)}" fill="${escapeXml(isHot ? palette.inkPrimary : palette.inkSecondary)}" font-family="${escapeXml(style.typography.monoFont)}" font-size="${fontSize}" font-weight="${isHot ? '600' : '400'}">${escapeXml(truncateText(line, maxChars))}</text>`
        );
      }).join('');

      const boundsAttr = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      const transformAttr = flipScaleY < 0.999
        ? ` transform="translate(0 ${roundNum(centerY * (1 - flipScaleY), 2)}) scale(1 ${flipScaleY})"`
        : '';

      const svg =
        `<g data-component="CodeTestFlip" data-phase="${phase}" data-status="${escapeXml(activeLabel)}" data-layers="3" data-bounds="${boundsAttr}"${transformAttr}>` +
        `<rect data-layer="1" x="${bounds.x}" y="${bounds.y}" width="${bounds.width}" height="${bounds.height}" rx="${radius}" fill="${escapeXml(palette.surface)}" stroke="${escapeXml(statusColor)}" stroke-width="2.5"/>` +
        `<g data-layer="2">` +
        `<text x="${bounds.x + padX}" y="${bounds.y + (isPortrait ? 64 : 52)}" fill="${escapeXml(palette.inkPrimary)}" font-family="${escapeXml(style.typography.displayFont)}" font-size="${isPortrait ? 28 : 22}" font-weight="700">${escapeXml(truncateText(title, 26))}</text>` +
        `<rect x="${bounds.x + bounds.width - padX - badgeW}" y="${bounds.y + (isPortrait ? 34 : 28)}" width="${badgeW}" height="${badgeH}" rx="${Math.round(badgeH / 2)}" fill="${escapeXml(statusColor)}"/>` +
        `<text x="${bounds.x + bounds.width - padX - badgeW / 2}" y="${bounds.y + (isPortrait ? 61 : 49)}" text-anchor="middle" fill="#FFFFFF" font-family="${escapeXml(style.typography.monoFont)}" font-size="${isPortrait ? 18 : 15}" font-weight="700">${escapeXml(activeLabel)}</text>` +
        `</g>` +
        `<g data-layer="3">${linesSvg}</g>` +
        `</g>`;

      const html =
        `<div data-component="CodeTestFlip" data-phase="${phase}" data-status="${escapeXml(activeLabel)}" data-layers="3" data-bounds="${boundsAttr}" style="position:absolute;left:${bounds.x}px;top:${bounds.y}px;width:${bounds.width}px;height:${bounds.height}px;border-radius:${radius}px;background:${escapeXml(palette.surface)};border:2px solid ${escapeXml(statusColor)};transform:scaleY(${flipScaleY});padding:24px ${padX}px;box-sizing:border-box;">` +
        `<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:20px;"><strong style="color:${escapeXml(palette.inkPrimary)};font-family:${escapeXml(style.typography.displayFont)};font-size:${isPortrait ? 28 : 22}px;">${escapeXml(title)}</strong><span style="padding:4px 14px;border-radius:999px;background:${escapeXml(statusColor)};color:#FFFFFF;font-family:${escapeXml(style.typography.monoFont)};font-weight:700;">${escapeXml(activeLabel)}</span></div>` +
        `<pre style="margin:0;color:${escapeXml(palette.inkSecondary)};font-family:${escapeXml(style.typography.monoFont)};font-size:${fontSize}px;line-height:1.8;">${escapeXml(activeLines.join('\n'))}</pre>` +
        `</div>`;

      return {
        type: 'CodeTestFlip',
        t: roundNum(time, 4),
        bounds,
        layerCount: 3,
        state: {
          canvasMode: palette.mode,
          phase,
          flipped: isAfter,
          flipProgress,
          flipScaleY,
          statusLabel: activeLabel,
          statusColor,
          highlightLine: scanIndex,
          activeLines,
        },
        svg,
        html,
      };
    },
  };

  return attachMountHelper(component);
}

// ─────────────────────────────────────────────────────────────────────────────
// Component 4: MetricPulseCard
// ─────────────────────────────────────────────────────────────────────────────

export function MetricPulseCard(props = {}) {
  const style = normalizeStyleProfile(props.styleProfile);
  const aspect = normalizeAspect(props.aspect);
  const palette = resolveCanvasPalette(style, props.canvasMode, style.canvasMode === 'dark' ? 'dark' : 'light');
  const ease = resolveEasing(props.easing ?? style.motionPhysics.defaultEasing);
  const isPortrait = aspect === '9:16';

  const defaultBounds = isPortrait
    ? { x: 130, y: 610, width: 820, height: 420 }
    : { x: 706, y: 290, width: 508, height: 320 };

  const bounds = clampBoundsToSafeZone(
    {
      x: props.x ?? defaultBounds.x,
      y: props.y ?? defaultBounds.y,
      width: props.width ?? defaultBounds.width,
      height: props.height ?? defaultBounds.height,
    },
    aspect,
    style,
    props.constrainToSafeZone !== false,
  );

  const label = String(props.label ?? 'Metric');
  const subtitle = String(props.subtitle ?? '');
  const prefix = String(props.prefix ?? '');
  const unit = String(props.unit ?? '');
  const fromValue = asFiniteNumber(props.fromValue, 0);
  const toValue = asFiniteNumber(props.toValue, 100);
  const decimals = Math.max(0, Math.min(4, Math.round(asFiniteNumber(props.decimals, 0))));
  const countStartSec = asFiniteNumber(props.countStartSec, 0.2);
  const countDurationSec = Math.max(0.05, asFiniteNumber(props.countDurationSec, 1.2));
  const pulseAt = asFiniteNumber(props.pulseAt, countStartSec + countDurationSec);
  const pulseDurationSec = Math.max(0.05, asFiniteNumber(props.pulseDurationSec, 0.6));
  const accentKey = ['primary', 'secondary', 'warning', 'danger'].includes(props.accent) ? props.accent : 'primary';
  const accentColor = palette[accentKey] ?? palette.primary;
  const radius = Math.min(28, style.borderRadius);

  const component = {
    type: 'MetricPulseCard',
    props,
    style,
    aspect,
    frame(t = 0) {
      const time = Math.max(0, asFiniteNumber(t, 0));
      const countP = ease(progress(time, countStartSec, countDurationSec));
      const rawValue = interpolate(fromValue, toValue, countP);
      const currentValue = roundNum(rawValue, decimals);
      const formattedValue = `${prefix}${currentValue.toFixed(decimals)}${unit}`;

      const pulseP = progress(time, pulseAt, pulseDurationSec);
      const pulseActive = time >= pulseAt && time <= pulseAt + pulseDurationSec;
      const pulseIntensity = pulseActive ? roundNum(Math.sin(pulseP * Math.PI), 4) : 0;
      const pulseStrokeOpacity = roundNum(pulseIntensity * 0.65, 4);
      const pulseStrokeWidth = roundNum(2 + pulseIntensity * 6, 2);

      const cx = roundNum(bounds.x + bounds.width / 2, 2);
      const labelY = roundNum(bounds.y + (isPortrait ? 112 : 84), 2);
      const valueY = roundNum(bounds.y + (isPortrait ? 256 : 196), 2);
      const subY = roundNum(bounds.y + (isPortrait ? 338 : 262), 2);
      const boundsAttr = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;

      const svg =
        `<g data-component="MetricPulseCard" data-pulse="${pulseIntensity}" data-value="${escapeXml(formattedValue)}" data-layers="3" data-bounds="${boundsAttr}">` +
        `<rect data-layer="1" x="${bounds.x}" y="${bounds.y}" width="${bounds.width}" height="${bounds.height}" rx="${radius}" fill="${escapeXml(palette.surface)}" stroke="${escapeXml(pulseIntensity > 0 ? accentColor : palette.border)}" stroke-width="${pulseStrokeWidth}"/>` +
        `<rect data-layer="2" x="${bounds.x + 6}" y="${bounds.y + 6}" width="${bounds.width - 12}" height="${bounds.height - 12}" rx="${Math.max(4, radius - 4)}" fill="none" stroke="${escapeXml(accentColor)}" stroke-opacity="${pulseStrokeOpacity}" stroke-width="3"/>` +
        `<g data-layer="3">` +
        `<text x="${cx}" y="${labelY}" text-anchor="middle" fill="${escapeXml(palette.inkSecondary)}" font-family="${escapeXml(style.typography.displayFont)}" font-size="${isPortrait ? 28 : 22}" font-weight="600">${escapeXml(truncateText(label, 28))}</text>` +
        `<text x="${cx}" y="${valueY}" text-anchor="middle" fill="${escapeXml(accentColor)}" font-family="${escapeXml(style.typography.displayFont)}" font-size="${isPortrait ? 112 : 84}" font-weight="800">${escapeXml(formattedValue)}</text>` +
        (subtitle
          ? `<text x="${cx}" y="${subY}" text-anchor="middle" fill="${escapeXml(palette.inkSecondary)}" font-family="${escapeXml(style.typography.bodyFont)}" font-size="${isPortrait ? 22 : 17}">${escapeXml(truncateText(subtitle, 36))}</text>`
          : '') +
        `</g>` +
        `</g>`;

      const html =
        `<div data-component="MetricPulseCard" data-pulse="${pulseIntensity}" data-value="${escapeXml(formattedValue)}" data-layers="3" data-bounds="${boundsAttr}" style="position:absolute;left:${bounds.x}px;top:${bounds.y}px;width:${bounds.width}px;height:${bounds.height}px;border-radius:${radius}px;background:${escapeXml(palette.surface)};border:${pulseStrokeWidth}px solid ${escapeXml(pulseIntensity > 0 ? accentColor : palette.border)};display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;box-sizing:border-box;">` +
        `<div style="color:${escapeXml(palette.inkSecondary)};font-family:${escapeXml(style.typography.displayFont)};font-size:${isPortrait ? 28 : 22}px;font-weight:600;">${escapeXml(label)}</div>` +
        `<div style="color:${escapeXml(accentColor)};font-family:${escapeXml(style.typography.displayFont)};font-size:${isPortrait ? 112 : 84}px;font-weight:800;margin:10px 0;">${escapeXml(formattedValue)}</div>` +
        (subtitle ? `<div style="color:${escapeXml(palette.inkSecondary)};font-family:${escapeXml(style.typography.bodyFont)};font-size:${isPortrait ? 22 : 17}px;">${escapeXml(subtitle)}</div>` : '') +
        `</div>`;

      return {
        type: 'MetricPulseCard',
        t: roundNum(time, 4),
        bounds,
        layerCount: 3,
        state: {
          canvasMode: palette.mode,
          currentValue,
          formattedValue,
          countProgress: roundNum(countP, 4),
          pulseIntensity,
          pulseActive,
          accentColor,
        },
        svg,
        html,
      };
    },
  };

  return attachMountHelper(component);
}

// ─────────────────────────────────────────────────────────────────────────────
// Component 5: NoteCard
// ─────────────────────────────────────────────────────────────────────────────

export function NoteCard(props = {}) {
  const style = normalizeStyleProfile(props.styleProfile);
  const aspect = normalizeAspect(props.aspect);
  const palette = resolveCanvasPalette(style, props.canvasMode, 'light');
  const ease = resolveEasing(props.easing ?? style.motionPhysics.defaultEasing);
  const isPortrait = aspect === '9:16';

  const defaultBounds = isPortrait
    ? { x: 108, y: 560, width: 864, height: 520 }
    : { x: 686, y: 260, width: 548, height: 380 };

  const baseBounds = clampBoundsToSafeZone(
    {
      x: props.x ?? defaultBounds.x,
      y: props.y ?? defaultBounds.y,
      width: props.width ?? defaultBounds.width,
      height: props.height ?? defaultBounds.height,
    },
    aspect,
    style,
    props.constrainToSafeZone !== false,
  );

  const eyebrow = String(props.eyebrow ?? '');
  const title = String(props.title ?? '');
  const footer = String(props.footer ?? '');
  const maxBodyLines = Math.min(4, Math.max(1, Math.round(asFiniteNumber(props.maxLines, style.typography.maxBodyLinesPerCard))));
  const inputLines = Array.isArray(props.lines)
    ? props.lines.map((l) => String(l ?? ''))
    : typeof props.body === 'string' && props.body.trim()
      ? wrapTextByMaxChars(props.body, isPortrait ? 28 : 24)
      : [];
  const bodyLines = inputLines.slice(0, maxBodyLines);
  const truncatedLinesCount = Math.max(0, inputLines.length - bodyLines.length);

  const enterAt = asFiniteNumber(props.enterAt, 0);
  const enterDuration = Math.max(0.05, asFiniteNumber(props.enterDuration, 0.5));
  const radius = Math.min(24, style.borderRadius);

  const component = {
    type: 'NoteCard',
    props,
    style,
    aspect,
    frame(t = 0) {
      const time = Math.max(0, asFiniteNumber(t, 0));
      const pEnter = ease(progress(time, enterAt, enterDuration));
      const opacity = roundNum(clamp(pEnter, 0, 1), 4);
      const slideY = roundNum((1 - clamp(pEnter, 0, 1)) * 16, 2);
      const safe = getStageDimensions(aspect, style).safeRect;
      const drawY = roundNum(clamp(baseBounds.y + slideY, safe.yMin, safe.yMax - baseBounds.height), 2);
      const bounds = { x: baseBounds.x, y: drawY, width: baseBounds.width, height: baseBounds.height };

      const padX = isPortrait ? 52 : 42;
      const topY = bounds.y + (isPortrait ? 64 : 52);
      let cursorY = topY;

      const textParts = [];
      if (eyebrow) {
        textParts.push(
          `<text x="${bounds.x + padX}" y="${roundNum(cursorY, 2)}" fill="${escapeXml(palette.primary)}" font-family="${escapeXml(style.typography.monoFont)}" font-size="${isPortrait ? 18 : 14}" font-weight="700" letter-spacing="1.2">${escapeXml(truncateText(eyebrow.toUpperCase(), 32))}</text>`,
        );
        cursorY += isPortrait ? 44 : 36;
      }
      if (title) {
        textParts.push(
          `<text x="${bounds.x + padX}" y="${roundNum(cursorY, 2)}" fill="${escapeXml(palette.inkPrimary)}" font-family="${escapeXml(style.typography.displayFont)}" font-size="${isPortrait ? 36 : 28}" font-weight="700">${escapeXml(truncateText(title, 26))}</text>`,
        );
        cursorY += isPortrait ? 56 : 44;
      }

      const bodySize = isPortrait ? 26 : 20;
      const bodyLH = isPortrait ? 44 : 34;
      for (const line of bodyLines) {
        textParts.push(
          `<text x="${bounds.x + padX}" y="${roundNum(cursorY, 2)}" fill="${escapeXml(palette.inkSecondary)}" font-family="${escapeXml(style.typography.bodyFont)}" font-size="${bodySize}">${escapeXml(truncateText(line, 34))}</text>`,
        );
        cursorY += bodyLH;
      }

      if (footer) {
        textParts.push(
          `<text x="${bounds.x + padX}" y="${roundNum(bounds.y + bounds.height - (isPortrait ? 44 : 34), 2)}" fill="${escapeXml(palette.inkSecondary)}" font-family="${escapeXml(style.typography.monoFont)}" font-size="${isPortrait ? 17 : 13}" opacity="0.8">${escapeXml(truncateText(footer, 38))}</text>`,
        );
      }

      const boundsAttr = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
      const svg =
        `<g data-component="NoteCard" data-canvas-mode="${escapeXml(palette.mode)}" data-body-lines="${bodyLines.length}" data-layers="3" data-bounds="${boundsAttr}" opacity="${opacity}">` +
        `<rect data-layer="1" x="${bounds.x}" y="${bounds.y}" width="${bounds.width}" height="${bounds.height}" rx="${radius}" fill="${escapeXml(palette.surface)}" stroke="${escapeXml(palette.border)}" stroke-width="2"/>` +
        `<rect data-layer="2" x="${bounds.x}" y="${bounds.y + 28}" width="5" height="${Math.min(72, bounds.height - 56)}" rx="2.5" fill="${escapeXml(palette.primary)}"/>` +
        `<g data-layer="3">${textParts.join('')}</g>` +
        `</g>`;

      const html =
        `<article data-component="NoteCard" data-canvas-mode="${escapeXml(palette.mode)}" data-body-lines="${bodyLines.length}" data-layers="3" data-bounds="${boundsAttr}" style="position:absolute;left:${bounds.x}px;top:${bounds.y}px;width:${bounds.width}px;height:${bounds.height}px;border-radius:${radius}px;background:${escapeXml(palette.surface)};border:2px solid ${escapeXml(palette.border)};padding:36px ${padX}px;opacity:${opacity};box-sizing:border-box;">` +
        (eyebrow ? `<div style="color:${escapeXml(palette.primary)};font-family:${escapeXml(style.typography.monoFont)};font-size:14px;font-weight:700;margin-bottom:10px;">${escapeXml(eyebrow.toUpperCase())}</div>` : '') +
        (title ? `<h2 style="margin:0 0 18px 0;color:${escapeXml(palette.inkPrimary)};font-family:${escapeXml(style.typography.displayFont)};font-size:${isPortrait ? 36 : 28}px;">${escapeXml(title)}</h2>` : '') +
        bodyLines.map((l) => `<p style="margin:0 0 10px 0;color:${escapeXml(palette.inkSecondary)};font-family:${escapeXml(style.typography.bodyFont)};font-size:${bodySize}px;line-height:1.5;">${escapeXml(l)}</p>`).join('') +
        (footer ? `<div style="margin-top:20px;color:${escapeXml(palette.inkSecondary)};font-family:${escapeXml(style.typography.monoFont)};font-size:13px;">${escapeXml(footer)}</div>` : '') +
        `</article>`;

      return {
        type: 'NoteCard',
        t: roundNum(time, 4),
        bounds,
        layerCount: 3,
        state: {
          canvasMode: palette.mode,
          opacity,
          bodyLineCount: bodyLines.length,
          maxBodyLines,
          truncatedLinesCount,
          lines: bodyLines,
        },
        svg,
        html,
      };
    },
  };

  return attachMountHelper(component);
}

// ─────────────────────────────────────────────────────────────────────────────
// Component 6: PoeticOverlay
// ─────────────────────────────────────────────────────────────────────────────

export function PoeticOverlay(props = {}) {
  const style = normalizeStyleProfile(props.styleProfile);
  const aspect = normalizeAspect(props.aspect);
  const palette = resolveCanvasPalette(style, props.canvasMode, style.canvasMode === 'dark' ? 'dark' : 'light');
  const ease = resolveEasing(props.easing ?? 'easeInOut');
  const isPortrait = aspect === '9:16';

  const defaultBounds = isPortrait
    ? { x: 96, y: 740, width: 888, height: 320 }
    : { x: 680, y: 340, width: 560, height: 240 };

  const bounds = clampBoundsToSafeZone(
    {
      x: props.x ?? defaultBounds.x,
      y: props.y ?? defaultBounds.y,
      width: props.width ?? defaultBounds.width,
      height: props.height ?? defaultBounds.height,
    },
    aspect,
    style,
    props.constrainToSafeZone !== false,
  );

  const text = String(props.text ?? '');
  const technicalText = String(props.technicalText ?? '');
  const translationText = String(props.translationText ?? '');
  const attribution = String(props.attribution ?? '');
  const startSec = asFiniteNumber(props.startSec, 0);
  const durationSec = Math.max(0.2, asFiniteNumber(props.durationSec, 5.0));
  const fadeInSec = Math.max(0.05, Math.min(durationSec / 2, asFiniteNumber(props.fadeInSec, 0.6)));
  const fadeOutSec = Math.max(0.05, Math.min(durationSec / 2, asFiniteNumber(props.fadeOutSec, 0.6)));
  const switchAt = asFiniteNumber(props.switchAt, startSec + 2.0);
  const suppressSubtitlesOption = props.suppressSubtitles !== false;

  const component = {
    type: 'PoeticOverlay',
    props,
    style,
    aspect,
    frame(t = 0) {
      const time = Math.max(0, asFiniteNumber(t, 0));
      const endSec = startSec + durationSec;
      let envelope = 0;
      if (time >= startSec && time <= endSec) {
        if (time < startSec + fadeInSec) {
          envelope = ease(progress(time, startSec, fadeInSec));
        } else if (time > endSec - fadeOutSec) {
          envelope = 1 - ease(progress(time, endSec - fadeOutSec, fadeOutSec));
        } else {
          envelope = 1;
        }
      }
      const opacity = roundNum(clamp(envelope, 0, 1), 4);

      const hasTwoStage = Boolean(technicalText && translationText);
      const activeStage = hasTwoStage ? (time < switchAt ? 'technical' : 'translation') : 'monologue';
      const activeText = hasTwoStage
        ? (activeStage === 'technical' ? technicalText : translationText)
        : (text || translationText || technicalText);
      const activeFont = activeStage === 'technical' ? style.typography.monoFont : style.typography.serifFont;
      const suppressSubtitles = Boolean(suppressSubtitlesOption && opacity > 0.05);

      const wrapped = wrapTextByMaxChars(activeText, isPortrait ? 20 : 22).slice(0, 3);
      const cx = roundNum(bounds.x + bounds.width / 2, 2);
      const fontSize = activeStage === 'technical' ? (isPortrait ? 30 : 24) : (isPortrait ? 40 : 32);
      const lineHeight = isPortrait ? 58 : 46;
      const startY = roundNum(bounds.y + bounds.height / 2 - ((wrapped.length - 1) * lineHeight) / 2, 2);
      const ruleY = roundNum(bounds.y + 34, 2);
      const boundsAttr = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;

      const linesSvg = wrapped.map((line, i) => (
        `<text x="${cx}" y="${roundNum(startY + i * lineHeight, 2)}" text-anchor="middle" fill="${escapeXml(palette.inkPrimary)}" font-family="${escapeXml(activeFont)}" font-size="${fontSize}" font-style="${activeStage === 'technical' ? 'normal' : 'italic'}">${escapeXml(line)}</text>`
      )).join('');

      const svg =
        `<g data-component="PoeticOverlay" data-stage="${activeStage}" data-suppress-subtitles="${suppressSubtitles}" data-layers="2" data-bounds="${boundsAttr}" opacity="${opacity}">` +
        `<line data-layer="1" x1="${roundNum(cx - 44, 2)}" y1="${ruleY}" x2="${roundNum(cx + 44, 2)}" y2="${ruleY}" stroke="${escapeXml(palette.border)}" stroke-width="2"/>` +
        `<g data-layer="2">${linesSvg}` +
        (attribution
          ? `<text x="${cx}" y="${roundNum(bounds.y + bounds.height - 22, 2)}" text-anchor="middle" fill="${escapeXml(palette.inkSecondary)}" font-family="${escapeXml(style.typography.bodyFont)}" font-size="${isPortrait ? 20 : 16}">— ${escapeXml(truncateText(attribution, 28))}</text>`
          : '') +
        `</g>` +
        `</g>`;

      const html =
        `<blockquote data-component="PoeticOverlay" data-stage="${activeStage}" data-suppress-subtitles="${suppressSubtitles}" data-layers="2" data-bounds="${boundsAttr}" style="position:absolute;left:${bounds.x}px;top:${bounds.y}px;width:${bounds.width}px;height:${bounds.height}px;margin:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;opacity:${opacity};color:${escapeXml(palette.inkPrimary)};font-family:${escapeXml(activeFont)};font-size:${fontSize}px;font-style:${activeStage === 'technical' ? 'normal' : 'italic'};">` +
        `<div>${wrapped.map((l) => `<div>${escapeXml(l)}</div>`).join('')}</div>` +
        (attribution ? `<footer style="margin-top:16px;font-style:normal;font-size:${isPortrait ? 20 : 16}px;color:${escapeXml(palette.inkSecondary)};font-family:${escapeXml(style.typography.bodyFont)};">— ${escapeXml(attribution)}</footer>` : '') +
        `</blockquote>`;

      return {
        type: 'PoeticOverlay',
        t: roundNum(time, 4),
        bounds,
        layerCount: 2,
        state: {
          canvasMode: palette.mode,
          opacity,
          activeStage,
          activeText,
          lines: wrapped,
          suppressSubtitles,
        },
        svg,
        html,
      };
    },
  };

  return attachMountHelper(component);
}

export const MOTION_COMPONENTS = Object.freeze({
  DualAspectStage,
  WindowFrame,
  CodeTestFlip,
  MetricPulseCard,
  NoteCard,
  PoeticOverlay,
});

export function createMotionComponent(spec, context = {}) {
  if (!isPlainObject(spec)) {
    throw new Error('Component specification must be a plain object with a type field');
  }
  const ctor = MOTION_COMPONENTS[spec.type];
  if (typeof ctor !== 'function') {
    throw new Error(`Unknown motion component type: ${String(spec.type)}`);
  }
  return ctor({
    styleProfile: context.styleProfile,
    aspect: context.aspect,
    canvasMode: context.canvasMode,
    ...spec,
  });
}

export function evaluateMotionScene({
  styleProfile,
  aspect = '16:9',
  durationSec = 10,
  components = [],
  t = 0,
  showSafeZoneGuide = false,
  canvasMode,
  scale2k = false,
} = {}) {
  const normStyle = normalizeStyleProfile(styleProfile);
  const normAspect = normalizeAspect(aspect);
  const stage = DualAspectStage({
    styleProfile: normStyle,
    aspect: normAspect,
    durationSec,
    showSafeZoneGuide,
    canvasMode,
    scale2k,
    children: Array.isArray(components) ? components : [],
  });
  const snap = stage.frame(t);
  return {
    aspect: normAspect,
    styleProfile: normStyle,
    durationSec: stage.duration,
    t: snap.t,
    viewport: snap.viewport,
    safeRect: snap.safeRect,
    items: snap.children,
    heroBounds: snap.children.map((c) => ({ type: c.type, bounds: c.bounds })),
    allHeroInsideSafeZone: snap.allHeroInsideSafeZone,
    suppressSubtitles: snap.state.suppressSubtitles,
    background: snap.state.background,
    svg: snap.svg,
    html: snap.html,
  };
}

export function renderMotionSceneSvg(options = {}) {
  return evaluateMotionScene(options).svg;
}

/**
 * Browser mount helper for OpenFilm pages: attaches deterministic `window.film`-compatible
 * `{ duration, aspect, styleProfile, frame(t) }` to a DOM container.
 */
export function mountMotionScene(container, config = {}) {
  const normStyle = normalizeStyleProfile(config.styleProfile);
  const normAspect = normalizeAspect(config.aspect);
  const stage = DualAspectStage({
    styleProfile: normStyle,
    aspect: normAspect,
    durationSec: config.durationSec ?? 10,
    showSafeZoneGuide: Boolean(config.showSafeZoneGuide),
    canvasMode: config.canvasMode,
    scale2k: Boolean(config.scale2k),
    children: Array.isArray(config.components) ? config.components : [],
  });
  const render = (t = 0) => {
    const snap = stage.frame(t);
    if (container) {
      container.innerHTML = snap.svg;
      if (typeof container.setAttribute === 'function') {
        container.setAttribute('data-suppress-subtitles', String(Boolean(snap.state.suppressSubtitles)));
      }
    }
    return snap;
  };
  render(config.t ?? 0);
  return {
    duration: stage.duration,
    aspect: normAspect,
    styleProfile: normStyle,
    frame: render,
  };
}

/**
 * Pure deterministic offline HTML document renderer for OpenFilm motion-pack scenes.
 * Guarantees strict offline CSP (zero remote URLs, zero dynamic eval) and enforces
 * `[656, 1264] x [140, 880]` safe-zone framing on `1920x1080` (`16:9`).
 */
export function renderMotionSceneHtml({
  styleProfile,
  aspect = '16:9',
  durationSec = 10,
  components = [],
  t = 0,
  showSafeZoneGuide = false,
  canvasMode,
  scale2k = false,
  title = 'Motion Pack Scene',
  motionComponentsRelPath = './motion-components.js',
} = {}) {
  const dur = asFiniteNumber(durationSec, 10);
  if (dur <= 0) throw new Error('durationSec must be a positive finite number');
  const safeModulePath = validateOfflineModuleSpecifier(motionComponentsRelPath, 'motionComponentsRelPath');

  const evaluated = evaluateMotionScene({
    styleProfile,
    aspect,
    durationSec: dur,
    components,
    t,
    showSafeZoneGuide,
    canvasMode,
    scale2k,
  });

  const { width, height } = evaluated.viewport;
  const serializableComponents = (Array.isArray(components) ? components : []).map((c) => (
    isPlainObject(c) && c.type ? c : { type: c?.type ?? 'NoteCard', ...(c?.props ?? {}) }
  ));

  const configJson = safeJsonForScript({
    styleProfile: evaluated.styleProfile,
    aspect: evaluated.aspect,
    durationSec: dur,
    components: serializableComponents,
    showSafeZoneGuide: Boolean(showSafeZoneGuide),
    canvasMode: canvasMode ?? null,
    scale2k: Boolean(scale2k),
    t: evaluated.t,
  });
  const moduleSpecifierJson = safeJsonForScript(safeModulePath);

  return `<!doctype html>
<html lang="en" data-aspect="${evaluated.aspect}" data-pi-motion-pack="1">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${width}, height=${height}, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'self' data:; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'self';">
<title>${escapeXml(title)}</title>
<style>
html, body { margin: 0; padding: 0; width: ${width}px; height: ${height}px; overflow: hidden; background: ${escapeXml(evaluated.background)}; }
#motion-stage { width: ${width}px; height: ${height}px; position: relative; overflow: hidden; }
#motion-stage > svg { display: block; width: 100%; height: 100%; }
</style>
</head>
<body>
<div id="motion-stage" data-safe-zone="${evaluated.safeRect.xMin},${evaluated.safeRect.yMin},${evaluated.safeRect.xMax},${evaluated.safeRect.yMax}" data-suppress-subtitles="${evaluated.suppressSubtitles}">${evaluated.svg}</div>
<script type="module">
import { mountMotionScene } from ${moduleSpecifierJson};

const CONFIG = Object.freeze(${configJson});
const stageEl = document.getElementById('motion-stage');
window.film = mountMotionScene(stageEl, CONFIG);
</script>
</body>
</html>
`;
}
