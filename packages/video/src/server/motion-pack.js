// Server-side Style-Token driven 2D motion component pack bridge for @chengzhiyi/pi-video.
// Single source of truth lives in `src/client/motion-components.js` (copied flat to `dist/motion-components.js`).

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const MOTION_COMPONENTS_FILENAME = 'motion-components.js';

const siblingUrl = new URL('./motion-components.js', import.meta.url);
const clientUrl = new URL('../client/motion-components.js', import.meta.url);
const resolvedModuleUrl = existsSync(fileURLToPath(siblingUrl)) ? siblingUrl : clientUrl;

const pack = await import(resolvedModuleUrl.href);

export const {
  SAFE_ZONE_9X16,
  PORTRAIT_HERO_ZONE,
  DEFAULT_STYLE_PROFILE,
  roundNum,
  clamp,
  progress,
  interpolate,
  easings,
  resolveEasing,
  escapeXml,
  normalizeStyleProfile,
  resolveCanvasPalette,
  normalizeAspect,
  getStageDimensions,
  isBoundsInsideSafeZone,
  clampBoundsToSafeZone,
  DualAspectStage,
  WindowFrame,
  CodeTestFlip,
  MetricPulseCard,
  NoteCard,
  PoeticOverlay,
  MOTION_COMPONENTS,
  createMotionComponent,
  evaluateMotionScene,
  renderMotionSceneSvg,
  mountMotionScene,
  renderMotionSceneHtml,
} = pack;

export function resolveMotionComponentsPath() {
  return fileURLToPath(resolvedModuleUrl);
}

export async function readMotionComponentsSource() {
  return readFile(resolveMotionComponentsPath(), 'utf8');
}
