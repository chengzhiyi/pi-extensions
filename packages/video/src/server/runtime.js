// pi-video backend. Thin host broker layer for OpenFilm commands plus local zero-dependency
// audio profile/TTS/mixer, broadcast QA, and headless .pi3d scene bridge utilities.

import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  DEFAULT_AUDIO_PROFILE,
  LOUDNESS_PRESETS,
  extractAudioConfig,
  mergeAudioProfile,
  toSpokenText,
} from './audio-profile.js';
import {
  DEFAULT_TTS_CACHE_DIR,
  computeTtsCacheKey,
  createTtsProviderRegistry,
  getTtsProvider,
  listTtsProviders,
  registerTtsProvider,
  synthesizeLinesParallel,
  validateWavBuffer,
} from './tts-parallel.js';
import {
  buildAmbienceDuckingExpr,
  buildAudioMixArgs,
  buildTempoFilter,
  buildTwoPassLoudnormFilter,
  parseLoudnormJson,
  probeRubberband,
  runAudioMix,
} from './audio-mixer.js';
import {
  analyzeSubtitleRegionRgb24,
  evaluateQaChecks,
  parseFfmpegQaStderr,
  parseFfprobeOutput,
  runVideoQa,
} from './qa.js';
import {
  assertGoogleCloudAdcOnly,
  buildCloudTtsRequestPayload,
  buildVertexTtsRequestPayload,
  createGoogleCloudGeminiTtsProvider,
  createGoogleVertexGeminiTtsProvider,
  getAdcAccessToken,
  googleCloudGeminiTtsProvider,
  googleVertexGeminiTtsProvider,
  inferLanguageCode,
  pcm16ToWav,
  resetAdcCache,
  resolveGcpProjectId,
} from './google-cloud-tts.js';
import {
  DEFAULT_VOICE_DIR,
  analyzeWavAudio,
  buildSpeechDspFilterChain,
  buildVoiceAssemblyArgs,
  countSpeechUnits,
  formatAssTimestamp,
  formatSrtTimestamp,
  parseWavPcm,
  runVoiceDirector,
  serializeAss,
  serializeSrt,
} from './voice-director.js';
import {
  DEFAULT_JOBS_DIR,
  DEFAULT_RENDER_CACHE_DIR,
  buildScene3dEncodeArgs,
  computeShotCacheKey,
  createScene3dJobManager,
  isValidPngBuffer,
  launchChromiumWithGpuFallback,
  loadRenderTimeline,
  renderScene3d,
  resolvePlaywrightChromium,
  resolveStageEnginePath,
  startSceneAssetServer,
} from './scene3d-renderer.js';
import {
  buildH264EncoderArgs,
  createPi3dOpenFilmPage,
  probeH264Encoders,
  resolveH264EncoderArgs,
} from './pi3d-bridge.js';
import {
  CodeTestFlip,
  DEFAULT_STYLE_PROFILE,
  DualAspectStage,
  MOTION_COMPONENTS,
  MetricPulseCard,
  NoteCard,
  PoeticOverlay,
  SAFE_ZONE_9X16,
  WindowFrame,
  evaluateMotionScene,
  normalizeStyleProfile,
  renderMotionSceneHtml,
  renderMotionSceneSvg,
  resolveMotionComponentsPath,
} from './motion-pack.js';
import {
  DEFAULT_CAPTIONS_STATE_REL,
  computeCueFingerprint,
  createCaptionsState,
  formatVttTimestamp,
  normalizeVttTimestamp,
  parseVtt,
  parseVttTimestamp,
  patchVttFileWithGuard,
  patchVttWithGuard,
  serializeVtt,
} from './captions.js';
import {
  DEFAULT_VERTICAL_CAPTIONS,
  buildVerticalCropFfmpegArgs,
  computeVerticalCropGeometry,
  deriveVerticalFilmHtml,
  resolveVerticalCaptionsConfig,
  runVerticalCrop,
  wrapCaptionLines,
} from './dual-aspect.js';
import {
  acceptCandidateForSelectedShot,
  computeShotBaselineDigest,
  rejectCandidate,
  undoPartialAccept,
} from './review-take.js';
import {
  HOSTED_FRAME_REVISION_CHANGED,
  HOSTED_REVISION_CAPABILITY,
  HOSTED_REVISION_RESTORE_ACTION,
  REVISION_LIMITS,
  VIDEO_PANEL_ALIAS_PREFIX,
  VIDEO_REVISION_FORMAT,
  buildVideoProjectRevisionPayload,
  collectMediaExternalRefs,
  isAllowedLightweightTextPath,
  isBinaryMediaPath,
  isHostedRevisionRestoreInput,
  isProjectJsonPath,
  isRevisionsUnsupportedError,
  normalizeRevisionEntityId,
  readOptionalJsonFile,
  readOptionalTextFile,
  recordAiEditRevisions,
  recordRevisionBestEffort,
  recordVideoProjectAiEdit,
  recordVideoProjectRevision,
  restoreVideoProjectRevision,
  sanitizeProjectDataForRevision,
  videoFileEntityId,
  videoFolderEntityId,
  videoProjectEntityId,
  writeFileAtomic,
} from './revisions.js';

export {
  DEFAULT_AUDIO_PROFILE,
  LOUDNESS_PRESETS,
  extractAudioConfig,
  mergeAudioProfile,
  toSpokenText,
  DEFAULT_TTS_CACHE_DIR,
  computeTtsCacheKey,
  createTtsProviderRegistry,
  getTtsProvider,
  listTtsProviders,
  registerTtsProvider,
  synthesizeLinesParallel,
  validateWavBuffer,
  buildAmbienceDuckingExpr,
  buildAudioMixArgs,
  buildTempoFilter,
  buildTwoPassLoudnormFilter,
  parseLoudnormJson,
  probeRubberband,
  runAudioMix,
  analyzeSubtitleRegionRgb24,
  evaluateQaChecks,
  parseFfmpegQaStderr,
  parseFfprobeOutput,
  runVideoQa,
  assertGoogleCloudAdcOnly,
  buildCloudTtsRequestPayload,
  buildVertexTtsRequestPayload,
  createGoogleCloudGeminiTtsProvider,
  createGoogleVertexGeminiTtsProvider,
  getAdcAccessToken,
  googleCloudGeminiTtsProvider,
  googleVertexGeminiTtsProvider,
  inferLanguageCode,
  pcm16ToWav,
  resetAdcCache,
  resolveGcpProjectId,
  DEFAULT_VOICE_DIR,
  analyzeWavAudio,
  buildSpeechDspFilterChain,
  buildVoiceAssemblyArgs,
  countSpeechUnits,
  formatAssTimestamp,
  formatSrtTimestamp,
  parseWavPcm,
  runVoiceDirector,
  serializeAss,
  serializeSrt,
  DEFAULT_JOBS_DIR,
  DEFAULT_RENDER_CACHE_DIR,
  buildScene3dEncodeArgs,
  computeShotCacheKey,
  createScene3dJobManager,
  isValidPngBuffer,
  launchChromiumWithGpuFallback,
  loadRenderTimeline,
  renderScene3d,
  resolvePlaywrightChromium,
  resolveStageEnginePath,
  startSceneAssetServer,
  buildH264EncoderArgs,
  createPi3dOpenFilmPage,
  probeH264Encoders,
  resolveH264EncoderArgs,
  DEFAULT_STYLE_PROFILE,
  SAFE_ZONE_9X16,
  MOTION_COMPONENTS,
  DualAspectStage,
  WindowFrame,
  CodeTestFlip,
  MetricPulseCard,
  NoteCard,
  PoeticOverlay,
  normalizeStyleProfile,
  evaluateMotionScene,
  renderMotionSceneSvg,
  renderMotionSceneHtml,
  resolveMotionComponentsPath,
  DEFAULT_CAPTIONS_STATE_REL,
  parseVtt,
  serializeVtt,
  parseVttTimestamp,
  formatVttTimestamp,
  normalizeVttTimestamp,
  computeCueFingerprint,
  createCaptionsState,
  patchVttWithGuard,
  patchVttFileWithGuard,
  DEFAULT_VERTICAL_CAPTIONS,
  resolveVerticalCaptionsConfig,
  wrapCaptionLines,
  computeVerticalCropGeometry,
  deriveVerticalFilmHtml,
  buildVerticalCropFfmpegArgs,
  runVerticalCrop,
  HOSTED_REVISION_CAPABILITY,
  HOSTED_REVISION_RESTORE_ACTION,
  HOSTED_FRAME_REVISION_CHANGED,
  VIDEO_REVISION_FORMAT,
  VIDEO_PANEL_ALIAS_PREFIX,
  REVISION_LIMITS,
  normalizeRevisionEntityId,
  videoFileEntityId,
  videoFolderEntityId,
  videoProjectEntityId,
  isBinaryMediaPath,
  isAllowedLightweightTextPath,
  isProjectJsonPath,
  isHostedRevisionRestoreInput,
  isRevisionsUnsupportedError,
  sanitizeProjectDataForRevision,
  collectMediaExternalRefs,
  buildVideoProjectRevisionPayload,
  recordRevisionBestEffort,
  recordAiEditRevisions,
  recordVideoProjectRevision,
  recordVideoProjectAiEdit,
  restoreVideoProjectRevision,
  acceptCandidateForSelectedShot,
  computeShotBaselineDigest,
  rejectCandidate,
  undoPartialAccept,
};

const ENGINE = 'openfilm';
/** One broker wait (the host caps it at 25 s). */
const WAIT_MS = 25_000;
/** Stay well inside the reviewed 60 s invoke budget. */
const BUDGET_MS = 48_000;
/** How long a tool waits for a first-time install before telling the agent to come back. */
const INSTALL_WAIT_MS = 30_000;
/** Bounded project input collection caps for workflow offload. */
const MAX_OFFLOAD_INPUT_FILES = 256;
const MAX_OFFLOAD_INPUT_FILE_BYTES = 128 * 1024 * 1024;
const SKIP_OFFLOAD_DIRS = new Set(['node_modules', 'exports']);

export function parseFramePercent(progress) {
  if (typeof progress !== 'string') return null;
  const m = /(\d+)\s*\/\s*(\d+)\s*frames/i.exec(progress);
  if (!m) return null;
  const done = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}

export function inferStageLabel(job) {
  if (job?.state === 'done' || job?.state === 'cancelled' || job?.state === 'failed') {
    return job.state;
  }
  if (job?.state === 'running' && typeof job.progress === 'string' && job.progress.trim()) {
    return 'rendering';
  }
  return 'starting';
}

function sha256File(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

async function resolveConfinedDirectory(cwd, rawFolder) {
  const target = resolveWorkspacePath(cwd, rawFolder, { label: 'folder' });
  const cwdAbs = resolve(cwd);
  let cwdReal;
  try {
    cwdReal = await realpath(cwdAbs);
  } catch (error) {
    fail(`Workspace cwd is inaccessible: ${error?.message ?? error}`, 'invalid_scope', 400);
  }
  const relSegments = target.relative === '.' ? [] : target.relative.split('/').filter(Boolean);
  let cursor = cwdAbs;
  for (const segment of relSegments) {
    cursor = join(cursor, segment);
    let st;
    try {
      st = await lstat(cursor);
    } catch (error) {
      if (error?.code === 'ENOENT') fail(`Film folder not found: ${target.relative}`, 'file_not_found', 404);
      throw error;
    }
    if (st.isSymbolicLink()) {
      fail('folder must not be or traverse a symlink', 'invalid_input', 400);
    }
  }
  let dirStat;
  try {
    dirStat = await lstat(target.absolute);
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`Film folder not found: ${target.relative}`, 'file_not_found', 404);
    throw error;
  }
  if (dirStat.isSymbolicLink()) {
    fail('folder must not be or traverse a symlink', 'invalid_input', 400);
  }
  if (!dirStat.isDirectory()) {
    fail(`folder must be a directory: ${target.relative}`, 'invalid_input', 400);
  }
  const targetReal = await realpath(target.absolute);
  const realRel = relative(cwdReal, targetReal);
  if (realRel === '..' || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) {
    fail('folder must stay inside the workspace', 'invalid_input', 400);
  }
  return target;
}

async function collectOffloadInputs(cwdAbs, folderAbs) {
  const inputs = [];
  async function walk(dirAbs) {
    if (inputs.length >= MAX_OFFLOAD_INPUT_FILES) return;
    const entries = await readdir(dirAbs, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (inputs.length >= MAX_OFFLOAD_INPUT_FILES) return;
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) continue;
      const fullPath = join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_OFFLOAD_DIRS.has(entry.name)) continue;
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      let st;
      try {
        st = await lstat(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_OFFLOAD_INPUT_FILE_BYTES) continue;
      const sha256 = await sha256File(fullPath);
      inputs.push({
        path: relative(cwdAbs, fullPath).split(sep).join('/'),
        sha256,
      });
    }
  }
  await walk(folderAbs);
  return inputs;
}

export const RULES = `A film is a folder: film.html (tracks of clips) plus pages (*.html) that set window.film = { frame(t), duration }. video_manual prints OpenFilm's full manual; read its "edit" skill before your first film.
Edit film.html and pages with your own file tools. The person edits the same film in Studio (the Video panel) at any moment, and their edits win:
- read film.html right before you change it, and make targeted edits; never write it whole from an older copy;
- keep every \`overrides\` attribute, and a clip's own left/top/width/height, #t= trim, at, volume as they are unless asked: the person may have set them;
- change nothing on a <section locked> track;
- edit caption files (.vtt) with video_captions_patch (cue-level SHA-256 guard in .film/captions-state.json) or line by line, never rewrite one whole: Studio does not protect the person's caption edits;
- for 2D motion scenes, prefer the offline Style-Token motion pack (motion-components.js) inside the 1920x1080 9:16 safe zone (x in [656, 1264], y in [140, 880]), and use video_dual_aspect to derive 1080x1920 vertical companions;
- for Chinese or other CJK text, put a font file in the film's assets/ (@font-face) and load it in \`ready\`; system fonts differ between computers.
After every change, call video_look and read what it prints: lines starting with ✎, and any note that the person changed something "while you worked", say what the person did. Their values stand; build on them.`;

const fail = (message, code = 'invalid_input', status = 400) => { throw Object.assign(new Error(message), { code, status }); };
const text = (t) => ({ type: 'text', text: t });
const result = (content, details) => ({ $hosted: 'tool-result', content, details });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mb = (n) => `${Math.round(n / 1048576)} MB`;
/** OpenFilm's lines about Studio's address are for a person at a terminal: the panel shows Studio here. */
const forAgent = (output) => output.split('\n').filter((l) => !/^Studio\s|^\s+(open this address|already open|now showing)/.test(l)).join('\n').trim();

function normalizeRelPrefix(folder) {
  return String(folder ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function resolveWorkspacePath(cwd, rawPath, { folder, label = 'path' } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim()) fail('Workspace cwd is unavailable', 'invalid_scope', 400);
  if (typeof rawPath !== 'string' || !rawPath.trim()) fail(`${label} must be a non-empty workspace-relative path`);
  if (/[\u0000-\u001f]/.test(rawPath)) fail(`${label} contains control characters`);
  const root = resolve(cwd);
  let baseDir = root;
  if (typeof folder === 'string' && folder.trim()) {
    const folderNorm = normalizeRelPrefix(folder.trim());
    const pathNorm = normalizeRelPrefix(rawPath.trim());
    const alreadyPrefixed = folderNorm && (pathNorm === folderNorm || pathNorm.startsWith(`${folderNorm}/`));
    if (!alreadyPrefixed && !isAbsolute(rawPath)) {
      const folderResolved = resolve(root, folder.trim());
      const folderRel = relative(root, folderResolved);
      if (folderRel === '..' || folderRel.startsWith(`..${sep}`) || isAbsolute(folderRel)) {
        fail('folder must stay inside the workspace');
      }
      baseDir = folderResolved;
    }
  }
  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(baseDir, rawPath.trim());
  const rel = relative(root, candidate);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    fail(`${label} must stay inside the workspace`);
  }
  return {
    absolute: candidate,
    relative: rel ? rel.split(sep).join('/') : '.',
  };
}

async function loadOptionalStyleProfile(cwd, styleProfilePath, folder) {
  if (typeof styleProfilePath !== 'string' || !styleProfilePath.trim()) return null;
  const resolved = resolveWorkspacePath(cwd, styleProfilePath, { folder, label: 'styleProfilePath' });
  let raw;
  try {
    raw = await readFile(resolved.absolute, 'utf8');
  } catch (error) {
    fail(`Could not read styleProfilePath (${resolved.relative}): ${error?.message ?? error}`, 'file_not_found', 404);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    fail(`Invalid JSON in styleProfilePath (${resolved.relative}): ${error?.message ?? error}`);
  }
}

export const TOOLS = [
  { name: 'video_open', label: 'Open video', action: 'open', readonly: false, tier: 'core',
    summary: 'Create or open a film folder in OpenFilm Studio.',
    keywords: ['video', 'film', 'openfilm', 'studio', '视频', '剪辑'],
    description: `Create or open a film folder and show it to the person in the Video panel (OpenFilm Studio, run by the host). Call this before you make or change a film.\n\n${RULES}`,
    parameters: { type: 'object', additionalProperties: false, required: ['folder'], properties: { folder: { type: 'string', description: 'Workspace-relative film folder, e.g. "videos/launch". Made if missing.' } } } },
  { name: 'video_look', label: 'Look at video', action: 'look', readonly: true, tier: 'core',
    summary: 'Inspect film frames (contact sheet), audio loudness, and Studio manual overrides.',
    keywords: ['video', 'look', 'preview', 'frames', 'contact-sheet', '看片', '预览'],
    description: 'Check the film and see it: a contact sheet (returned as an image), its sound and loudness, a determinism check, and what the person changed in Studio. `at` is one frame ("4.5") or a stretch ("3-6"); `what` is a page or media file in the folder.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      folder: { type: 'string', description: 'Default: the film this session opened' }, what: { type: 'string' }, at: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 48 } } } },
  { name: 'video_render', label: 'Render video', action: 'render', readonly: false, tier: 'core',
    summary: 'Start background MP4 rendering of the OpenFilm project.',
    keywords: ['video', 'render', 'mp4', 'export', '渲染', '导出视频'],
    description: 'Start rendering the film to MP4 (beside film.html; a range goes to .film/cache/render/). It takes a few times the film\'s length and runs in the background: check it with video_job.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      folder: { type: 'string' }, range: { type: 'string', description: 'e.g. "0-5"' }, fps: { type: 'integer', minimum: 1, maximum: 120 }, workers: { type: 'integer', minimum: 1, maximum: 8 }, uhd: { type: 'boolean', description: '3840 px wide' } } } },
  { name: 'video_job', label: 'Video job', action: 'job', readonly: true, tier: 'core',
    summary: 'Check or wait for progress/completion of a background video render job.',
    keywords: ['video', 'job', 'status', 'progress', '渲染进度'],
    description: 'The state of a render job: running (with progress), done (with the file), failed (with OpenFilm\'s output). Waits up to waitMs (max 25000) for it to finish.',
    parameters: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: { type: 'string' }, waitMs: { type: 'integer', minimum: 0, maximum: 25000 } } } },
  { name: 'video_manual', label: 'Video manual', action: 'manual', readonly: true, tier: 'extended',
    summary: 'Read OpenFilm authoring manuals (edit, media, canvas).',
    keywords: ['video', 'manual', 'openfilm', 'guide', '视频手册'],
    description: 'OpenFilm\'s manual for agents, or one of its skills: "edit" (the project, film.html, pages, looking), "media" (library and services), "canvas". Read "edit" before your first film.',
    parameters: { type: 'object', additionalProperties: false, properties: { skill: { type: 'string', enum: ['edit', 'media', 'canvas'] } } } },
  { name: 'video_qa', label: 'Video QA', action: 'qa', readonly: true, tier: 'extended',
    summary: 'Run automated QA on a rendered video (ffprobe, loudness, black/freeze, AV drift).',
    keywords: ['video', 'qa', 'ffprobe', 'loudness', 'verify', '视频质检'],
    description: 'Run broadcast-grade automated QA on a rendered video: ffprobe stream validation, ffmpeg -xerror decode, EBU R128 loudness & true peak, black/freeze frame detection, AV drift checks, plus optional continuity contact sheet and side-by-side comparison PNGs.',
    parameters: { type: 'object', additionalProperties: false, required: ['videoPath'], properties: {
      videoPath: { type: 'string', description: 'Workspace-relative path to the video file to inspect.' },
      folder: { type: 'string', description: 'Optional film folder used to resolve relative paths and default cache.' },
      compareWithPath: { type: 'string', description: 'Optional comparison video path for a side-by-side PNG.' },
      contactSheetFps: { type: 'number', minimum: 0.1, maximum: 10, description: 'Optional FPS for tiled contact sheet PNG (e.g. 2).' },
      cacheDir: { type: 'string', description: 'Optional workspace-relative folder to write QA PNGs.' },
      expected: { type: 'object', additionalProperties: false, properties: {
        width: { type: 'integer', minimum: 1 },
        height: { type: 'integer', minimum: 1 },
        fps: { type: 'number', minimum: 0.1 },
        fpsTolerance: { type: 'number', minimum: 0 },
        durationSec: { type: 'number', minimum: 0 },
        durationToleranceSec: { type: 'number', minimum: 0 },
        targetLUFS: { type: 'number' },
        lufsTolerance: { type: 'number', minimum: 0 },
        maxTruePeakDBTP: { type: 'number' },
        maxAvDriftSec: { type: 'number', minimum: 0 },
        allowBlackFrames: { type: 'boolean' },
        allowFreezeFrames: { type: 'boolean' },
        maxBlackIntervals: { type: 'integer', minimum: 0 },
        maxFreezeIntervals: { type: 'integer', minimum: 0 },
        requireAudio: { type: 'boolean' },
        allowAudioClipping: { type: 'boolean' },
        maxClipPeakDBFS: { type: 'number' },
        maxSilenceRatio: { type: 'number', minimum: 0, maximum: 1 },
        frameCount: { type: 'integer', minimum: 1 },
        frameCountTolerance: { type: 'integer', minimum: 0 },
        requireBt709: { type: 'boolean' },
      } },
      subtitleCheck: {
        type: 'object',
        additionalProperties: false,
        required: ['timestamps'],
        properties: {
          timestamps: { type: 'array', items: { type: 'number', minimum: 0 } },
          region: {
            type: 'object',
            additionalProperties: false,
            properties: {
              xStartRatio: { type: 'number', minimum: 0, maximum: 1 },
              xEndRatio: { type: 'number', minimum: 0, maximum: 1 },
              yStartRatio: { type: 'number', minimum: 0, maximum: 1 },
              yEndRatio: { type: 'number', minimum: 0, maximum: 1 },
            },
          },
          brightThreshold: { type: 'number', minimum: 1, maximum: 255 },
          minContrastDelta: { type: 'number', minimum: 1, maximum: 255 },
          minBrightPixelRatio: { type: 'number', minimum: 0, maximum: 1 },
        },
      },
    } } },
  { name: 'video_tts_sync', label: 'Sync TTS audio', action: 'tts_sync', readonly: false, tier: 'extended',
    summary: 'Concurrently synthesize and hash-cache dialogue lines into WAV files.',
    keywords: ['video', 'tts', 'voice', 'speech', 'audio', '配音'],
    description: 'Concurrently synthesize and SHA-256 content-hash cache dialogue lines into validated WAV files (bounded 1..8 workers, atomic writes, pronunciation mapping without mutating captions, and full support for tts.enabled: false).',
    parameters: { type: 'object', additionalProperties: false, required: ['lines'], properties: {
      folder: { type: 'string', description: 'Workspace-relative film folder (default: session film or workspace root).' },
      cacheDir: { type: 'string', description: 'Workspace-relative cache directory (default: <folder>/.film/cache/tts).' },
      workers: { type: 'integer', minimum: 1, maximum: 8 },
      maxRetries: { type: 'integer', minimum: 0, maximum: 8 },
      styleProfilePath: { type: 'string', description: 'Optional workspace-relative path to style-profile.json (#/audio).' },
      projectAudio: { type: 'object', description: 'Project-level audioProfile or full style-profile.json object.' },
      episodeAudio: { type: 'object', description: 'Episode-level audioProfile overrides.' },
      pronunciationMap: { type: 'object', description: 'Display-to-spoken replacements applied only to synthesis input.' },
      providerConfig: { type: 'object', description: 'Optional provider adapter configuration.' },
      lines: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'text'], properties: {
        id: { type: 'string' },
        text: { type: 'string' },
        voiceKey: { type: 'string' },
        voiceId: { type: 'string' },
        voiceName: { type: 'string' },
        languageCode: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        rate: { type: 'number' },
        pitch: { type: 'number' },
        stylePrompt: { type: 'string' },
        enabled: { type: 'boolean' },
        overrides: { type: 'object' },
      } } },
    } } },
  { name: 'video_audio_mix', label: 'Mix video audio', action: 'audio_mix', readonly: false, tier: 'extended',
    summary: 'Mix voice, ducked BGM, SFX, and ambience into an EBU R128 master audio file.',
    keywords: ['video', 'audio', 'mix', 'bgm', 'sfx', 'loudnorm', '混音'],
    description: 'Mix voice segments, BGM (vocal notch EQ, sidechain ducking, outro fade), timestamped SFX events, and ambience beds with timed/sidechain ducking into an EBU R128 loudnorm master audio file.',
    parameters: { type: 'object', additionalProperties: false, required: ['outputPath'], properties: {
      folder: { type: 'string', description: 'Optional workspace-relative film folder for resolving relative paths.' },
      outputPath: { type: 'string', description: 'Workspace-relative output audio path (e.g. videos/demo/master.wav).' },
      styleProfilePath: { type: 'string', description: 'Optional workspace-relative path to style-profile.json (#/audio).' },
      projectAudio: { type: 'object', description: 'Project-level audioProfile or full style-profile.json object.' },
      episodeAudio: { type: 'object', description: 'Episode-level audioProfile overrides.' },
      voiceSegments: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['path'], properties: {
        path: { type: 'string' },
        voiceKey: { type: 'string' },
        pauseAfterMs: { type: 'number', minimum: 0 },
        tempo: { type: 'number', minimum: 0.1, maximum: 10 },
        rate: { type: 'number', minimum: 0.1, maximum: 10 },
        gainDb: { type: 'number' },
        postChain: { type: 'object' },
      } } },
      bgmPath: { type: 'string' },
      ambiencePath: { type: 'string' },
      sfxEvents: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['atSec', 'assetPath'], properties: {
        atSec: { type: 'number', minimum: 0 },
        assetPath: { type: 'string' },
        gainDb: { type: 'number' },
        pan: { type: 'number', minimum: -1, maximum: 1 },
      } } },
      durationSec: { type: 'number', minimum: 0.05 },
      sampleRate: { type: 'integer', minimum: 8000, maximum: 192000 },
      channels: { type: 'integer', minimum: 1, maximum: 2 },
      loopBgm: { type: 'boolean' },
      loopAmbience: { type: 'boolean' },
      twoPassLoudnorm: { type: 'boolean', description: 'Use accurate two-pass EBU R128 loudnorm + true-peak calibration (default true).' },
      dryRun: { type: 'boolean', description: 'If true, return the deterministic FFmpeg filter graph without running ffmpeg.' },
    } } },
  { name: 'video_captions_patch', label: 'Patch captions safely', action: 'captions_patch', readonly: false, tier: 'extended',
    summary: 'Safely patch .vtt captions while preserving human-edited cues.',
    keywords: ['video', 'captions', 'subtitles', 'vtt', '字幕'],
    description: 'Patch a WebVTT (.vtt) caption file with cue-level SHA-256 fingerprinting (.film/captions-state.json). Preserves human-edited cue text and timestamps in safe mode and returns structured conflicts instead of overwriting human edits.',
    parameters: { type: 'object', additionalProperties: false, required: ['vttPath', 'incomingCues'], properties: {
      folder: { type: 'string', description: 'Optional workspace-relative film folder.' },
      vttPath: { type: 'string', description: 'Workspace-relative path to the .vtt caption file.' },
      statePath: { type: 'string', description: 'Optional workspace-relative path to captions-state.json (default: <folder>/.film/captions-state.json).' },
      mode: { type: 'string', enum: ['safe', 'force'], description: 'Default "safe" preserves human-edited cues and reports conflicts; "force" overwrites.' },
      dryRun: { type: 'boolean', description: 'Preview diff and conflicts without modifying files.' },
      allowDelete: { type: 'boolean', description: 'If true, remove untouched cues omitted from incomingCues (human-edited cues stay protected in safe mode).' },
      header: { type: 'string' },
      headerNotes: { type: 'array', items: { type: 'string' } },
      incomingCues: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string' },
            cueId: { type: 'string' },
            index: { type: 'integer', minimum: 0 },
            start: { type: 'string' },
            end: { type: 'string' },
            settings: { type: 'string' },
            text: { type: 'string' },
          },
        },
      },
    } } },
  { name: 'video_dual_aspect', label: 'Dual-aspect render prep', action: 'dual_aspect', readonly: false, tier: 'extended',
    summary: 'Derive 9:16 vertical HTML or center-cropped MP4 from a 16:9 film.',
    keywords: ['video', 'vertical', '9x16', 'aspect', 'crop', '竖屏'],
    description: 'Derive a 9:16 (1080x1920) companion OpenFilm HTML with responsive reflow or 3D center-crop framing plus mobile vertical caption CSS from a 16:9 safe-zone film.html, and/or build/run a Lanczos central-column FFmpeg crop from an existing 16:9 video render.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      folder: { type: 'string', description: 'Optional workspace-relative film folder.' },
      sourceHtmlPath: { type: 'string', description: 'Workspace-relative 16:9 film.html path (default: <folder>/film.html when deriving HTML).' },
      outputHtmlPath: { type: 'string', description: 'Workspace-relative output path for derived 9:16 HTML (default: <folder>/film-9x16.html).' },
      cropMode: { type: 'string', enum: ['reflow', 'center-crop-3d'], description: 'Framing mode for derived 9:16 HTML (default: "reflow").' },
      styleProfilePath: { type: 'string', description: 'Optional workspace-relative path to style-profile.json.' },
      styleProfile: { type: 'object', description: 'Optional inline style-profile.json or visual token object.' },
      verticalCaptions: {
        type: 'object',
        additionalProperties: false,
        properties: {
          fontSizePx: { type: 'integer', minimum: 24, maximum: 180 },
          bottomMarginPx: { type: 'integer', minimum: 16, maximum: 640 },
          maxCharsPerLine: { type: 'integer', minimum: 6, maximum: 40 },
          lineHeight: { type: 'number', minimum: 1, maximum: 2 },
        },
      },
      inputVideoPath: { type: 'string', description: 'Optional workspace-relative 16:9 rendered MP4 to center-crop to 9:16.' },
      outputVideoPath: { type: 'string', description: 'Workspace-relative destination MP4 path for cropped 9:16 video.' },
      width: { type: 'integer', minimum: 64, maximum: 4320 },
      height: { type: 'integer', minimum: 64, maximum: 4320 },
      sourceWidth: { type: 'integer', minimum: 64, maximum: 7680 },
      sourceHeight: { type: 'integer', minimum: 64, maximum: 4320 },
      crf: { type: 'integer', minimum: 0, maximum: 51 },
      bt709: { type: 'boolean' },
      preferHardware: { type: 'boolean' },
      audioCodec: { type: 'string', enum: ['copy', 'aac', 'none'] },
      dryRun: { type: 'boolean', description: 'Preview derived HTML metadata and FFmpeg args without writing files or running ffmpeg.' },
    } } },
  { name: 'video_render_scene3d', label: 'Render 3D scene video', action: 'render_scene3d', readonly: false, tier: 'extended',
    summary: 'Headlessly preview or multi-worker render .pi3d scenes and .pivideo.json manifests.',
    keywords: ['video', '3d', 'pi3d', 'render', 'mp4', '三维渲染'],
    description: 'Zero-glue multi-worker headless renderer for @chengzhiyi/pi-3d (.pi3d) scenes or declarative multi-shot .pivideo.json manifests. Supports instant PNG previews (mode="preview") and full hardware-accelerated MP4 renders (mode="render") with SHA-256 per-shot/per-frame caching, crash-safe resume, subtitle burn-in, audio muxing, and optional background execution.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      folder: { type: 'string', description: 'Optional workspace-relative film folder.' },
      scenePath: { type: 'string', description: 'Workspace-relative .pi3d scene file (or .pivideo.json manifest). Mutually exclusive with framesManifestPath.' },
      framesManifestPath: { type: 'string', description: 'Workspace-relative pi-frame-sequence/v1 manifest JSON for direct PNG sequence single-pass encoding without launching Chromium.' },
      expectedManifestSha256: { type: 'string', description: 'Optional expected 64-char hex SHA-256 of framesManifestPath.' },
      manifestPath: { type: 'string', description: 'Workspace-relative .pivideo.json multi-shot timeline manifest.' },
      shots: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            shotId: { type: 'string' },
            scenePath: { type: 'string' },
            framesManifestPath: { type: 'string' },
            expectedManifestSha256: { type: 'string' },
            startSec: { type: 'number', minimum: 0 },
            endSec: { type: 'number', minimum: 0 },
            cameraId: { type: 'string' },
            qualityPreset: { type: 'string', enum: ['draft', 'studio', 'cinema'] },
            supersample: { type: 'number', enum: [1, 1.5, 2] },
          },
        },
      },
      mode: { type: 'string', enum: ['preview', 'render'], description: 'Default "render" encodes MP4; "preview" renders PNG snapshots at `times` and returns images.' },
      background: { type: 'boolean', description: 'If true (render mode), start in background and return jobId immediately (poll with video_job, cancel with video_cancel).' },
      times: { type: 'array', items: { type: 'number', minimum: 0 }, description: 'Preview timestamps in seconds (mode="preview").' },
      shotIds: { type: 'array', items: { type: 'string' }, description: 'Optional subset of shotIds to render.' },
      startSec: { type: 'number', minimum: 0 },
      endSec: { type: 'number', minimum: 0 },
      cameraId: { type: 'string' },
      workers: { type: 'integer', minimum: 1, maximum: 8 },
      resume: { type: 'boolean', description: 'Reuse valid cached PNG frames (default true).' },
      width: { type: 'integer', minimum: 64, maximum: 7680 },
      height: { type: 'integer', minimum: 64, maximum: 4320 },
      fps: { type: 'number', minimum: 1, maximum: 120 },
      audioPath: { type: 'string', description: 'Optional workspace-relative audio file to mux with exact A/V sync.' },
      subtitlesPath: { type: 'string', description: 'Optional workspace-relative .ass, .vtt, or .srt subtitle file to burn in.' },
      outputPath: { type: 'string', description: 'Workspace-relative output MP4 path.' },
      cacheDir: { type: 'string', description: 'Optional workspace-relative render cache dir (default <folder>/.film/cache/renders).' },
      stageEnginePath: { type: 'string', description: 'Optional path to @chengzhiyi/pi-3d dist/stage-engine.js (auto-discovered if omitted).' },
      qualityPreset: { type: 'string', enum: ['draft', 'studio', 'cinema'] },
      supersample: { type: 'number', enum: [1, 1.5, 2] },
      crf: { type: 'integer', minimum: 0, maximum: 51 },
      preferHardware: { type: 'boolean' },
      softwareGl: { type: 'boolean' },
    } } },
  { name: 'video_cancel', label: 'Cancel video job', action: 'cancel_job', readonly: false, tier: 'extended',
    summary: 'Cancel a running OpenFilm or scene3d background render job.',
    keywords: ['video', 'cancel', 'job', '取消渲染'],
    description: 'Cancel any running OpenFilm or scene3d render job cleanly by jobId.',
    parameters: { type: 'object', additionalProperties: false, required: ['jobId'], properties: {
      jobId: { type: 'string', description: 'Job ID returned by video_render or video_render_scene3d.' },
      folder: { type: 'string', description: 'Optional workspace-relative film folder for locating persisted job state.' },
    } } },
  { name: 'video_voice_direct', label: 'Direct multi-character voiceover', action: 'voice_direct', readonly: false, tier: 'extended',
    summary: 'Direct multi-character voiceover takes, QA, locking, and master narration.',
    keywords: ['video', 'voice', 'tts', 'narration', 'voiceover', '配音导演'],
    description: 'Multi-character Voice Director workflow using Google Cloud ADC Gemini-TTS (or custom registered provider): multi-take generation (1..5), raw take preservation in .film/voice/takes/, automated speech anomaly detection, SHA-256 take locking (.film/voice/selected.json), single-line pickup regeneration, per-line trim/fade/gap + speech DSP conditioning, master narration.wav + timing.json + .vtt/.srt/.ass captions.',
    parameters: { type: 'object', additionalProperties: false, required: ['lines'], properties: {
      folder: { type: 'string', description: 'Optional workspace-relative film folder.' },
      voiceDir: { type: 'string', description: 'Workspace-relative voice working directory (default <folder>/.film/voice).' },
      characters: { type: 'object', description: 'Character casting map: { [character]: { voiceName, languageCode, modelName, provider, personaPrompt, speakingRate, pitch } }.' },
      lines: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'text'],
          properties: {
            id: { type: 'string' },
            text: { type: 'string' },
            character: { type: 'string' },
            voiceKey: { type: 'string' },
            voiceName: { type: 'string' },
            languageCode: { type: 'string' },
            modelName: { type: 'string' },
            provider: { type: 'string' },
            stylePrompt: { type: 'string' },
            direction: { type: 'string' },
            speakingRate: { type: 'number', minimum: 0.25, maximum: 2.5 },
            pitch: { type: 'number' },
            trimStartSec: { type: 'number', minimum: 0 },
            trimEndSec: { type: 'number', minimum: 0 },
            fadeInSec: { type: 'number', minimum: 0 },
            fadeOutSec: { type: 'number', minimum: 0 },
            gapAfterSec: { type: 'number', minimum: 0 },
            lock: { type: 'boolean' },
          },
        },
      },
      takesPerLine: { type: 'integer', minimum: 1, maximum: 5 },
      workers: { type: 'integer', minimum: 1, maximum: 8 },
      maxRetries: { type: 'integer', minimum: 0, maximum: 8 },
      pickupLineIds: { type: 'array', items: { type: 'string' }, description: 'Regenerate only these line IDs; other lines keep their existing selected takes.' },
      forcePickup: { type: 'boolean', description: 'Allow regenerating lines that are SHA-256 locked in selected.json.' },
      selections: { type: 'object', description: 'Explicit per-line take selection, lock status, and trim/fade/gap edits keyed by lineId.' },
      lockSelected: { type: 'boolean', description: 'Lock selected takes with SHA-256 in selected.json.' },
      pronunciationMap: { type: 'object' },
      providerConfig: { type: 'object', description: 'Google Cloud ADC options (projectId, location, sampleRateHertz). AI Studio API keys are strictly forbidden.' },
      assemble: { type: 'boolean', description: 'Assemble master narration.wav with FFmpeg speech DSP (default true).' },
      outputPath: { type: 'string', description: 'Workspace-relative path for assembled narration.wav.' },
      timingPath: { type: 'string', description: 'Workspace-relative path for timing.json.' },
      vttPath: { type: 'string' },
      srtPath: { type: 'string' },
      assPath: { type: 'string' },
      fps: { type: 'number', minimum: 1, maximum: 120 },
      sampleRate: { type: 'integer', minimum: 8000, maximum: 192000 },
      channels: { type: 'integer', minimum: 1, maximum: 2 },
      defaultGapAfterSec: { type: 'number', minimum: 0 },
      dsp: { type: 'object', description: 'Speech DSP overrides (enabled, highpassHz, warmthGainDb, deEssGainDb, limiter, limiterDb).' },
    } } },
];

/** `options` is for tests only (the host passes just the context). */
export const createRuntime = (ctx, options = {}) => {
  const { broker } = ctx;
  const installWaitMs = options.installWaitMs ?? INSTALL_WAIT_MS, pollMs = options.pollMs ?? 2000;
  /** The film each session works on (in memory: the agent names it again after a restart). */
  const current = new Map();
  /** Workflow offload jobs dispatched via `workflow.jobs` (`jobId -> { folder, targetNode, action }`). */
  const offloadedJobs = new Map();
  /** Tracks last observed state/progress/output signature for broker jobs when older hosts omit `heartbeatAt`. */
  const observedBrokerHeartbeats = new Map();
  const TERMINAL_BROKER_STATES = new Set(['done', 'completed', 'cancelled', 'failed', 'timed_out']);
  const MAX_OBSERVED_HEARTBEATS = 64;
  const scene3dJobs = options.scene3dJobs ?? createScene3dJobManager();
  const folderOf = (sessionId, input, required = false) => {
    const f = input?.folder ?? (required ? undefined : current.get(sessionId));
    if (typeof f !== 'string' || !f) fail('Give the film folder (workspace-relative), e.g. "videos/launch", or open one with video_open first');
    return f;
  };

  /** A broker call that waits (briefly) through a first-time install, then says how far it got. */
  async function withToolchain(call) {
    const started = Date.now();
    for (;;) {
      try { return await call(); }
      catch (error) {
        if (error?.code !== 'toolchain_not_ready' || Date.now() - started > installWaitMs) {
          if (error?.code === 'toolchain_not_ready') {
            const s = await broker.call('toolchain.status', {}).catch(() => null);
            const p = s?.progress;
            fail(`OpenFilm is being installed on this computer${p ? ` (${p.package}${p.totalBytes ? `: ${mb(p.receivedBytes)} of ${mb(p.totalBytes)}` : p.receivedBytes ? `: ${mb(p.receivedBytes)}` : ''})` : ''}. The Video panel shows the progress. Try again in a minute.`, 'toolchain_not_ready', 409);
          }
          throw error;
        }
        await sleep(pollMs);
      }
    }
  }
  const ensureStudio = (sessionId, folder) => withToolchain(() => broker.call('services.ensure', { service: 'studio', folder }))
    .then((s) => { current.set(sessionId, s.folder); return s; });
  /** Starts a command and waits for it inside the tool budget; a job still running comes back with its id. */
  async function run(command, folder, args) {
    const started = Date.now();
    let job = await withToolchain(() => broker.call('jobs.start', { command, folder, args, waitMs: WAIT_MS }));
    while (job.state === 'running' && Date.now() - started < BUDGET_MS) job = await broker.call('jobs.status', { jobId: job.jobId, waitMs: Math.min(WAIT_MS, BUDGET_MS - (Date.now() - started)) });
    return job;
  }
  const pick = (input, keys) => Object.fromEntries(keys.filter((k) => input?.[k] !== undefined).map((k) => [k, input[k]]));
  const resolveBrokerHeartbeatAt = (job) => {
    const jobId = typeof job.jobId === 'string' && job.jobId ? job.jobId : null;
    if (typeof job.heartbeatAt === 'number' && Number.isFinite(job.heartbeatAt)) {
      if (jobId && TERMINAL_BROKER_STATES.has(job.state)) {
        observedBrokerHeartbeats.delete(jobId);
      }
      return job.heartbeatAt;
    }
    const now = Date.now();
    if (!jobId) return now;
    const sig = `${job.state ?? ''}|${job.progress ?? ''}|${job.output ?? ''}`;
    const prev = observedBrokerHeartbeats.get(jobId);
    const at = prev && prev.sig === sig ? prev.at : now;
    if (TERMINAL_BROKER_STATES.has(job.state)) {
      observedBrokerHeartbeats.delete(jobId);
      return at;
    }
    if (!prev || prev.sig !== sig) {
      observedBrokerHeartbeats.delete(jobId);
      observedBrokerHeartbeats.set(jobId, { sig, at });
      while (observedBrokerHeartbeats.size > MAX_OBSERVED_HEARTBEATS) {
        const oldestKey = observedBrokerHeartbeats.keys().next().value;
        if (!oldestKey) break;
        observedBrokerHeartbeats.delete(oldestKey);
      }
    }
    return at;
  };
  const jobView = (job) => {
    const parsedPercent = parseFramePercent(job.progress);
    const progressPercent = typeof job.progressPercent === 'number' && Number.isFinite(job.progressPercent)
      ? Math.max(0, Math.min(100, Math.round(job.progressPercent)))
      : job.state === 'done'
        ? 100
        : parsedPercent;
    return {
      jobId: job.jobId,
      command: job.command,
      state: job.state,
      folder: job.folder,
      progress: job.progress,
      progressPercent,
      stageLabel: typeof job.stageLabel === 'string' && job.stageLabel ? job.stageLabel : inferStageLabel(job),
      heartbeatAt: resolveBrokerHeartbeatAt(job),
      elapsedMs: job.elapsedMs,
      files: job.files ?? [],
      ...(job.state === 'running' ? {} : { output: forAgent(job.output ?? '').slice(-4000) }),
    };
  };

  async function invoke(request) {
    const { action, input, scope } = request;
    const sessionId = scope.sessionId;
    switch (action) {
      // ── agent tools ──
      case 'open': {
        const studio = await ensureStudio(sessionId, folderOf(sessionId, input, true));
        // The address (with Studio's key) goes to the frame only, never to the model.
        return result([text(`Opened ${studio.folder} in Studio; the person sees it in the Video panel and may edit it at any time.\n\n${forAgent(studio.output)}\n\n${RULES}`)], { folder: studio.folder, engine: ENGINE });
      }
      case 'look': {
        const folder = folderOf(sessionId, input);
        const job = await run('look', folder, pick(input, ['what', 'at', 'count']));
        if (job.state === 'running') return result([text(`Still looking (job ${job.jobId}); call video_job with it.`)], { jobId: job.jobId, state: job.state });
        const content = [text(`${job.state === 'done' ? '' : `openfilm look ${job.state} (exit ${job.exitCode}).\n`}${forAgent(job.output)}`)];
        for (const image of job.images ?? []) content.push({ type: 'image', data: image.data, mimeType: image.mimeType });
        return result(content, { folder: job.folder, state: job.state, images: (job.images ?? []).map((i) => i.path), elapsedMs: job.elapsedMs });
      }
      case 'render': {
        const isWorkflowJob = Boolean(input?._workflowJob);
        const job = await withToolchain(() => broker.call('jobs.start', {
          command: 'render',
          folder: folderOf(sessionId, input),
          args: pick(input, ['range', 'fps', 'workers', 'uhd']),
          waitMs: isWorkflowJob ? 0 : 2000,
        }));
        const view = jobView(job);
        return isWorkflowJob ? { ...view, asyncJobId: job.jobId } : view;
      }
      case 'job': {
        if (typeof input?.jobId !== 'string') fail('jobId is required');
        if (scene3dJobs.hasJob(input.jobId)) {
          const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
          const localJob = await scene3dJobs.getJob(input.jobId, { cwd: scope.cwd, folder, waitMs: input.waitMs ?? 0 });
          if (localJob) return localJob;
        }
        return jobView(await broker.call('jobs.status', { jobId: input.jobId, waitMs: input.waitMs ?? 0 }));
      }
      case 'cancel_job': {
        if (typeof input?.jobId !== 'string' || !input.jobId.trim()) fail('jobId is required');
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        if (scene3dJobs.hasJob(input.jobId)) {
          const cancelled = await scene3dJobs.cancelJob(input.jobId, { cwd: scope.cwd, folder });
          if (cancelled) {
            return result([text(`Cancelled scene3d render job ${cancelled.jobId} (state: ${cancelled.state}).`)], {
              jobId: cancelled.jobId,
              kind: 'scene3d',
              state: cancelled.state,
            });
          }
        }
        const job = await broker.call('jobs.cancel', { jobId: input.jobId });
        return result([text(`Cancelled job ${job.jobId} (state: ${job.state}).`)], {
          jobId: job.jobId,
          kind: 'openfilm',
          state: job.state,
        });
      }
      case 'manual': {
        const job = await run('manual', undefined, pick(input, ['skill']));
        return result([text(forAgent(job.output) || `openfilm ${job.state}`)], { state: job.state });
      }
      case 'qa': {
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        const target = resolveWorkspacePath(scope.cwd, input?.videoPath, { folder, label: 'videoPath' });
        const compareTarget = typeof input?.compareWithPath === 'string' && input.compareWithPath.trim()
          ? resolveWorkspacePath(scope.cwd, input.compareWithPath, { folder, label: 'compareWithPath' })
          : null;
        const cacheTarget = typeof input?.cacheDir === 'string' && input.cacheDir.trim()
          ? resolveWorkspacePath(scope.cwd, input.cacheDir, { folder, label: 'cacheDir' })
          : null;
        const qaRunner = typeof options.runVideoQa === 'function' ? options.runVideoQa : runVideoQa;
        const qa = await qaRunner({
          videoPath: target.absolute,
          compareWithPath: compareTarget?.absolute,
          contactSheetFps: input?.contactSheetFps,
          cacheDir: cacheTarget?.absolute,
          expected: input?.expected,
          subtitleCheck: input?.subtitleCheck,
          ffmpegBin: options.ffmpegBin,
          ffprobeBin: options.ffprobeBin,
        });
        const v = qa.metrics.video;
        const l = qa.metrics.loudness;
        const failedChecks = qa.checks.filter((c) => !c.pass);
        const lines = [
          `Video QA ${qa.pass ? 'PASS' : 'FAIL'}: ${target.relative}`,
          v ? `Video: ${v.codec} ${v.width}x${v.height} @ ${v.fps ?? '?'} fps (${qa.metrics.durationSec ?? '?'}s, ${v.nbFrames ?? '?'} frames)` : 'Video: none',
          qa.metrics.audio
            ? `Audio: ${qa.metrics.audio.codec} ${qa.metrics.audio.sampleRate}Hz ${qa.metrics.audio.channels}ch · I=${l.integratedLUFS ?? '?'} LUFS · TP=${l.truePeakDBTP ?? '?'} dBTP · AV drift=${qa.metrics.avDriftSec ?? '?'}s`
            : 'Audio: none',
          `Black intervals: ${qa.blackIntervals.length} · Freeze intervals: ${qa.freezeIntervals.length}`,
          ...(failedChecks.length ? ['Failed checks:', ...failedChecks.map((c) => `- ${c.name}: ${c.message}`)] : []),
        ];
        const content = [text(lines.join('\n'))];
        for (const img of qa.images) {
          content.push({ type: 'image', data: img.data, mimeType: img.mimeType });
        }
        return result(content, {
          videoPath: target.relative,
          pass: qa.pass,
          checks: qa.checks,
          metrics: qa.metrics,
          blackIntervals: qa.blackIntervals,
          freezeIntervals: qa.freezeIntervals,
          silenceIntervals: qa.silenceIntervals ?? [],
          subtitleChecks: qa.subtitleChecks ?? [],
          images: qa.images.map((img) => ({ label: img.label, mimeType: img.mimeType, bytes: img.bytes })),
        });
      }
      case 'tts_sync': {
        if (!Array.isArray(input?.lines)) fail('lines array is required');
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        const styleDoc = await loadOptionalStyleProfile(scope.cwd, input?.styleProfilePath, folder);
        const projectAudio = input?.projectAudio ?? styleDoc;
        const defaultCacheRel = folder ? join(folder, DEFAULT_TTS_CACHE_DIR) : DEFAULT_TTS_CACHE_DIR;
        const cacheTarget = resolveWorkspacePath(scope.cwd, input?.cacheDir ?? defaultCacheRel, { folder, label: 'cacheDir' });
        const synced = await synthesizeLinesParallel({
          lines: input.lines,
          projectAudio,
          episodeAudio: input?.episodeAudio,
          pronunciationMap: input?.pronunciationMap,
          cacheDir: cacheTarget.absolute,
          cwd: scope.cwd,
          workers: input?.workers,
          maxRetries: input?.maxRetries,
          providerConfig: input?.providerConfig,
          synthesizeLine: options.ttsSynthesizeLine,
          providers: options.ttsProviders,
        });
        const relLines = synced.lines.map((line) => ({
          ...line,
          audioPath: line.audioPath ? relative(resolve(scope.cwd), line.audioPath).split(sep).join('/') : null,
        }));
        const summary = `TTS sync complete (${relLines.length} lines): ${synced.cacheHits} cache hit(s), ${synced.cacheMisses} synthesized, ${synced.skipped} skipped. Cache: ${cacheTarget.relative}`;
        return result([text(summary)], {
          lines: relLines,
          cacheHits: synced.cacheHits,
          cacheMisses: synced.cacheMisses,
          skipped: synced.skipped,
          cacheDir: cacheTarget.relative,
        });
      }
      case 'audio_mix': {
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        const outTarget = resolveWorkspacePath(scope.cwd, input?.outputPath, { folder, label: 'outputPath' });
        const styleDoc = await loadOptionalStyleProfile(scope.cwd, input?.styleProfilePath, folder);
        const projectAudio = input?.projectAudio ?? styleDoc;
        const voiceSegments = Array.isArray(input?.voiceSegments)
          ? input.voiceSegments.map((seg, i) => ({
              ...seg,
              path: resolveWorkspacePath(scope.cwd, seg?.path, { folder, label: `voiceSegments[${i}].path` }).absolute,
            }))
          : undefined;
        const bgmTarget = typeof input?.bgmPath === 'string' && input.bgmPath.trim()
          ? resolveWorkspacePath(scope.cwd, input.bgmPath, { folder, label: 'bgmPath' })
          : null;
        const ambienceTarget = typeof input?.ambiencePath === 'string' && input.ambiencePath.trim()
          ? resolveWorkspacePath(scope.cwd, input.ambiencePath, { folder, label: 'ambiencePath' })
          : null;
        const mergedForSfx = mergeAudioProfile(projectAudio, input?.episodeAudio);
        const rawSfx = Array.isArray(input?.sfxEvents) ? input.sfxEvents : mergedForSfx.sfx.events;
        const sfxEvents = Array.isArray(rawSfx)
          ? rawSfx.map((ev, i) => ({
              ...ev,
              assetPath: resolveWorkspacePath(scope.cwd, ev?.assetPath, { folder, label: `sfxEvents[${i}].assetPath` }).absolute,
            }))
          : undefined;
        const mixSpec = {
          outputPath: outTarget.absolute,
          projectAudio,
          episodeAudio: input?.episodeAudio,
          voiceSegments,
          bgmPath: bgmTarget?.absolute,
          ambiencePath: ambienceTarget?.absolute,
          sfxEvents,
          durationSec: input?.durationSec,
          sampleRate: input?.sampleRate,
          channels: input?.channels,
          loopBgm: input?.loopBgm,
          loopAmbience: input?.loopAmbience,
          twoPassLoudnorm: input?.twoPassLoudnorm,
          ffmpegBin: options.ffmpegBin,
          ffprobeBin: options.ffprobeBin,
        };
        if (input?.dryRun) {
          const hasRubberband = await probeRubberband(options.ffmpegBin ?? 'ffmpeg');
          const built = buildAudioMixArgs({ ...mixSpec, hasRubberband });
          return result([text(`Audio mix dry-run ready for ${outTarget.relative} (loudnorm ${built.profile.loudness.targetLUFS} LUFS, rubberband=${built.usedRubberband}).`)], {
            outputPath: outTarget.relative,
            dryRun: true,
            args: built.args,
            filterComplex: built.filterComplex,
            usedRubberband: built.usedRubberband,
            buses: built.buses,
            profile: built.profile,
          });
        }
        const mixRunner = typeof options.runAudioMix === 'function' ? options.runAudioMix : runAudioMix;
        const mixed = await mixRunner(mixSpec);
        const lufsTag = mixed.loudness?.integratedLUFS != null
          ? `, measured ${mixed.loudness.integratedLUFS} LUFS / ${mixed.loudness.truePeakDBTP ?? '?'} dBTP`
          : '';
        const summary = `Audio mix complete: ${outTarget.relative} (${mixed.probe.durationSec ?? '?'}s, ${mixed.probe.codec ?? '?'} ${mixed.probe.sampleRate ?? '?'}Hz ${mixed.probe.channels ?? '?'}ch, target ${mixed.profile.loudness.targetLUFS} LUFS${lufsTag})`;
        return result([text(summary)], {
          outputPath: outTarget.relative,
          dryRun: false,
          probe: mixed.probe,
          loudness: mixed.loudness ?? null,
          usedRubberband: mixed.usedRubberband,
          buses: mixed.buses,
          profile: mixed.profile,
        });
      }
      case 'captions_patch': {
        if (!Array.isArray(input?.incomingCues)) fail('incomingCues array is required');
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        const vttTarget = resolveWorkspacePath(scope.cwd, input?.vttPath, { folder, label: 'vttPath' });
        const defaultStateRel = folder
          ? join(folder, DEFAULT_CAPTIONS_STATE_REL)
          : join(dirname(vttTarget.relative), DEFAULT_CAPTIONS_STATE_REL);
        const stateTarget = resolveWorkspacePath(scope.cwd, input?.statePath ?? defaultStateRel, { folder, label: 'statePath' });
        const dryRun = Boolean(input?.dryRun);
        const beforeVtt = dryRun ? null : await readOptionalTextFile(vttTarget.absolute);
        const beforeState = dryRun ? null : await readOptionalTextFile(stateTarget.absolute);
        const patched = await patchVttFileWithGuard({
          vttPath: vttTarget.absolute,
          statePath: stateTarget.absolute,
          vttKey: vttTarget.relative,
          incomingCues: input.incomingCues,
          mode: input?.mode ?? 'safe',
          dryRun,
          header: input?.header,
          headerNotes: input?.headerNotes,
          allowDelete: Boolean(input?.allowDelete),
        });
        if (!dryRun) {
          const afterVtt = await readOptionalTextFile(vttTarget.absolute);
          const afterState = await readOptionalTextFile(stateTarget.absolute);
          if (afterVtt !== null && (afterVtt !== beforeVtt || afterState !== beforeState)) {
            const entityId = videoFileEntityId(vttTarget.relative);
            const aliasEntityIds = folder ? [videoFolderEntityId(folder)].filter(Boolean) : [];
            const beforePayload = beforeVtt !== null
              ? await buildVideoProjectRevisionPayload({
                  folder,
                  files: {
                    [vttTarget.relative]: beforeVtt,
                    ...(beforeState !== null ? { [stateTarget.relative]: beforeState } : {}),
                  },
                  cwd: scope.cwd,
                })
              : null;
            const afterPayload = await buildVideoProjectRevisionPayload({
              folder,
              files: {
                [vttTarget.relative]: afterVtt,
                ...(afterState !== null ? { [stateTarget.relative]: afterState } : {}),
              },
              cwd: scope.cwd,
            });
            const revSummary = `Patched captions ${vttTarget.relative} (${patched.appliedCueIds.length} updated, ${patched.addedCueIds.length} added)`;
            if (entityId) {
              await recordVideoProjectAiEdit(broker, {
                entityId,
                aliasEntityIds,
                sourceAction: 'video_captions_patch',
                summary: revSummary,
                beforePayload,
                afterPayload,
              });
            }
          }
        }
        const summary = `Captions patch (${patched.mode}${patched.dryRun ? ', dry-run' : ''}) on ${vttTarget.relative}: ` +
          `${patched.appliedCueIds.length} updated, ${patched.addedCueIds.length} added, ` +
          `${patched.preservedHumanCueIds.length} human-edited preserved, ${patched.conflicts.length} conflict(s).`;
        return result([text(summary)], {
          vttPath: vttTarget.relative,
          statePath: stateTarget.relative,
          mode: patched.mode,
          dryRun: patched.dryRun,
          existed: patched.existed,
          cueCount: patched.doc.cues.length,
          appliedCueIds: patched.appliedCueIds,
          addedCueIds: patched.addedCueIds,
          unchangedCueIds: patched.unchangedCueIds,
          preservedHumanCueIds: patched.preservedHumanCueIds,
          humanModifiedCueIds: patched.humanModifiedCueIds,
          conflicts: patched.conflicts,
        });
      }
      case 'dual_aspect': {
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        const styleDoc = await loadOptionalStyleProfile(scope.cwd, input?.styleProfilePath, folder);
        const effectiveStyle = input?.styleProfile ?? styleDoc;
        const wantHtml = Boolean(input?.sourceHtmlPath || input?.outputHtmlPath || (!input?.inputVideoPath && folder));
        const wantVideo = Boolean(input?.inputVideoPath);
        if (!wantHtml && !wantVideo) {
          fail('Provide sourceHtmlPath (or folder) to derive 9:16 HTML and/or inputVideoPath to crop a 16:9 video');
        }

        const dryRun = Boolean(input?.dryRun);
        const details = { dryRun, html: null, video: null };
        const summaryLines = [];
        let htmlRevContext = null;

        if (wantHtml) {
          const sourceTarget = resolveWorkspacePath(scope.cwd, input?.sourceHtmlPath ?? 'film.html', { folder, label: 'sourceHtmlPath' });
          const defaultOutHtml = /\.html?$/i.test(sourceTarget.relative)
            ? sourceTarget.relative.replace(/\.html?$/i, '-9x16.html')
            : `${sourceTarget.relative}-9x16.html`;
          const outputHtmlTarget = resolveWorkspacePath(scope.cwd, input?.outputHtmlPath ?? defaultOutHtml, { folder, label: 'outputHtmlPath' });

          let sourceHtml;
          try {
            sourceHtml = await readFile(sourceTarget.absolute, 'utf8');
          } catch (error) {
            fail(`Could not read sourceHtmlPath (${sourceTarget.relative}): ${error?.message ?? error}`, 'file_not_found', 404);
          }

          const cropMode = input?.cropMode ?? 'reflow';
          const verticalCaptions = resolveVerticalCaptionsConfig(effectiveStyle, input?.verticalCaptions);
          const derivedHtml = deriveVerticalFilmHtml({
            sourceHtml,
            styleProfile: effectiveStyle,
            cropMode,
            width: input?.width,
            height: input?.height,
            sourceWidth: input?.sourceWidth,
            sourceHeight: input?.sourceHeight,
            verticalCaptions: input?.verticalCaptions,
          });

          const beforeDerivedHtml = dryRun ? null : await readOptionalTextFile(outputHtmlTarget.absolute);
          if (!dryRun) {
            await mkdir(dirname(outputHtmlTarget.absolute), { recursive: true });
            const tmpPath = join(dirname(outputHtmlTarget.absolute), `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
            try {
              await writeFile(tmpPath, derivedHtml, 'utf8');
              await rename(tmpPath, outputHtmlTarget.absolute);
            } catch (error) {
              await rm(tmpPath, { force: true }).catch(() => {});
              throw error;
            }
            htmlRevContext = {
              outputHtmlRel: outputHtmlTarget.relative,
              beforeDerivedHtml,
              afterDerivedHtml: derivedHtml,
              cropMode,
            };
          }

          details.html = {
            sourceHtmlPath: sourceTarget.relative,
            outputHtmlPath: outputHtmlTarget.relative,
            cropMode,
            width: input?.width ?? 1080,
            height: input?.height ?? 1920,
            verticalCaptions,
            written: !dryRun,
            bytes: Buffer.byteLength(derivedHtml, 'utf8'),
          };
          summaryLines.push(
            `Derived 9:16 HTML (${cropMode}${dryRun ? ', dry-run' : ''}): ${sourceTarget.relative} -> ${outputHtmlTarget.relative} (captions ${verticalCaptions.fontSizePx}px, bottom ${verticalCaptions.bottomMarginPx}px).`,
          );
        }

        if (wantVideo) {
          const inVideoTarget = resolveWorkspacePath(scope.cwd, input.inputVideoPath, { folder, label: 'inputVideoPath' });
          const defaultOutVideo = /(\.[^.]+)$/.test(inVideoTarget.relative)
            ? inVideoTarget.relative.replace(/(\.[^.]+)$/, '-9x16$1')
            : `${inVideoTarget.relative}-9x16.mp4`;
          const outVideoTarget = resolveWorkspacePath(scope.cwd, input?.outputVideoPath ?? defaultOutVideo, { folder, label: 'outputVideoPath' });

          if (dryRun) {
            const built = buildVerticalCropFfmpegArgs({
              inputPath: inVideoTarget.absolute,
              outputPath: outVideoTarget.absolute,
              width: input?.width,
              height: input?.height,
              sourceWidth: input?.sourceWidth,
              sourceHeight: input?.sourceHeight,
              crf: input?.crf,
              bt709: input?.bt709,
              audioCodec: input?.audioCodec,
            });
            details.video = {
              inputVideoPath: inVideoTarget.relative,
              outputVideoPath: outVideoTarget.relative,
              filterGraph: built.filterGraph,
              args: built.args,
              crop: built.crop,
              target: built.target,
              encoder: built.encoder,
              bt709: built.bt709,
              written: false,
            };
            summaryLines.push(
              `Vertical crop dry-run ready: ${inVideoTarget.relative} -> ${outVideoTarget.relative} (${built.filterGraph}).`,
            );
          } else {
            const cropRunner = typeof options.runVerticalCrop === 'function' ? options.runVerticalCrop : runVerticalCrop;
            const cropped = await cropRunner({
              inputPath: inVideoTarget.absolute,
              outputPath: outVideoTarget.absolute,
              width: input?.width,
              height: input?.height,
              sourceWidth: input?.sourceWidth,
              sourceHeight: input?.sourceHeight,
              crf: input?.crf,
              bt709: input?.bt709,
              preferHardware: input?.preferHardware,
              audioCodec: input?.audioCodec,
              ffmpegBin: options.ffmpegBin,
            });
            details.video = {
              inputVideoPath: inVideoTarget.relative,
              outputVideoPath: outVideoTarget.relative,
              filterGraph: cropped.filterGraph,
              args: cropped.args,
              crop: cropped.crop,
              target: cropped.target,
              encoder: cropped.encoder,
              hardware: Boolean(cropped.hardware),
              bt709: cropped.bt709,
              written: true,
            };
            summaryLines.push(
              `Vertical crop complete: ${inVideoTarget.relative} -> ${outVideoTarget.relative} (${cropped.target.width}x${cropped.target.height}, ${cropped.encoder}).`,
            );
          }
        }

        if (htmlRevContext && !dryRun) {
          const extraMediaPaths = [details.video?.inputVideoPath, details.video?.outputVideoPath].filter(Boolean);
          const entityId = videoFileEntityId(htmlRevContext.outputHtmlRel);
          const aliasEntityIds = folder ? [videoFolderEntityId(folder)].filter(Boolean) : [];
          const beforePayload = await buildVideoProjectRevisionPayload({
            folder,
            files: { [htmlRevContext.outputHtmlRel]: htmlRevContext.beforeDerivedHtml },
            extraMediaPaths,
            cwd: scope.cwd,
          });
          const afterPayload = await buildVideoProjectRevisionPayload({
            folder,
            files: { [htmlRevContext.outputHtmlRel]: htmlRevContext.afterDerivedHtml },
            extraMediaPaths,
            cwd: scope.cwd,
          });
          if (entityId) {
            await recordVideoProjectAiEdit(broker, {
              entityId,
              aliasEntityIds,
              sourceAction: 'video_dual_aspect',
              summary: `Derived 9:16 HTML (${htmlRevContext.cropMode}) -> ${htmlRevContext.outputHtmlRel}`,
              beforePayload,
              afterPayload,
            });
          }
        }

        return result([text(summaryLines.join('\n'))], details);
      }
      case 'render_scene3d': {
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        // Validate any workspace-relative paths up front to prevent traversal
        if (typeof input?.scenePath === 'string' && input.scenePath.trim()) {
          resolveWorkspacePath(scope.cwd, input.scenePath, { folder, label: 'scenePath' });
        }
        if (typeof input?.framesManifestPath === 'string' && input.framesManifestPath.trim()) {
          resolveWorkspacePath(scope.cwd, input.framesManifestPath, { folder, label: 'framesManifestPath' });
        }
        if (typeof input?.manifestPath === 'string' && input.manifestPath.trim()) {
          resolveWorkspacePath(scope.cwd, input.manifestPath, { folder, label: 'manifestPath' });
        }
        if (typeof input?.outputPath === 'string' && input.outputPath.trim()) {
          resolveWorkspacePath(scope.cwd, input.outputPath, { folder, label: 'outputPath' });
        }
        if (typeof input?.audioPath === 'string' && input.audioPath.trim()) {
          resolveWorkspacePath(scope.cwd, input.audioPath, { folder, label: 'audioPath' });
        }
        if (typeof input?.subtitlesPath === 'string' && input.subtitlesPath.trim()) {
          resolveWorkspacePath(scope.cwd, input.subtitlesPath, { folder, label: 'subtitlesPath' });
        }
        if (typeof input?.cacheDir === 'string' && input.cacheDir.trim()) {
          resolveWorkspacePath(scope.cwd, input.cacheDir, { folder, label: 'cacheDir' });
        }
        const mode = input?.mode === 'preview' ? 'preview' : 'render';
        const renderOptions = {
          cwd: scope.cwd,
          folder,
          scenePath: input?.scenePath,
          framesManifestPath: input?.framesManifestPath,
          expectedManifestSha256: input?.expectedManifestSha256,
          manifestPath: input?.manifestPath,
          shots: input?.shots,
          mode,
          times: input?.times,
          shotIds: input?.shotIds,
          startSec: input?.startSec,
          endSec: input?.endSec,
          cameraId: input?.cameraId,
          workers: input?.workers,
          resume: input?.resume,
          width: input?.width,
          height: input?.height,
          fps: input?.fps,
          audioPath: input?.audioPath,
          subtitlesPath: input?.subtitlesPath,
          outputPath: input?.outputPath,
          cacheDir: input?.cacheDir,
          stageEnginePath: input?.stageEnginePath ?? options.stageEnginePath,
          qualityPreset: input?.qualityPreset,
          supersample: input?.supersample,
          crf: input?.crf,
          preferHardware: input?.preferHardware,
          softwareGl: input?.softwareGl,
          ffmpegBin: options.ffmpegBin,
          chromium: options.chromium,
          playwrightModule: options.playwrightModule,
          renderFrameOverride: options.renderScene3dFrame,
        };
        const runner = typeof options.renderScene3d === 'function' ? options.renderScene3d : renderScene3d;

        if (mode === 'render' && input?._workflowJob) {
          const started = scene3dJobs.startJob({ ...renderOptions, renderFn: runner });
          return { ...started, asyncJobId: started.jobId };
        }
        if (input?.background === true && mode === 'render') {
          const started = scene3dJobs.startJob({ ...renderOptions, renderFn: runner });
          return result(
            [text(`Started background scene3d render job ${started.jobId} (poll with video_job, cancel with video_cancel).`)],
            { ...started, asyncJobId: started.jobId },
          );
        }

        const rendered = await runner(renderOptions);
        if (rendered.mode === 'preview') {
          const content = [
            text(`Rendered ${rendered.previews.length} scene3d preview frame(s) (${rendered.width}x${rendered.height}, ${rendered.cacheHits} cached, ${rendered.cacheMisses} rendered, backend=${rendered.gpuBackend}).`),
          ];
          for (const p of rendered.previews) {
            content.push({ type: 'image', data: p.data, mimeType: p.mimeType });
          }
          if (rendered.previews[0]?.data && typeof input?.scenePath === 'string' && typeof rendered.sceneSha256 === 'string') {
            await broker.call('assets.reportPoster', {
              path: input.scenePath,
              sha256: rendered.sceneSha256,
              mime: rendered.previews[0].mimeType === 'image/webp' ? 'image/webp' : 'image/png',
              dataBase64: rendered.previews[0].data,
              width: rendered.width ?? 640,
              height: rendered.height ?? 360,
            }).catch(() => {});
          }
          return result(content, {
            ...rendered,
            previews: rendered.previews.map(({ data: _b64, ...meta }) => meta),
          });
        }
        if (rendered.poster?.dataBase64 && typeof rendered.outputPath === 'string' && typeof rendered.outputSha256 === 'string') {
          await broker.call('assets.reportPoster', {
            path: rendered.outputPath,
            sha256: rendered.outputSha256,
            mime: rendered.poster.mime === 'image/png' ? 'image/png' : 'image/webp',
            dataBase64: rendered.poster.dataBase64,
            width: rendered.poster.width ?? rendered.width ?? 640,
            height: rendered.poster.height ?? rendered.height ?? 360,
          }).catch(() => {});
        }
        return result(
          [text(`Rendered scene3d MP4: ${rendered.outputPath} (${rendered.width}x${rendered.height} @ ${rendered.fps} fps, ${rendered.totalFrames} frames, ${rendered.cacheHits} cached, encoder=${rendered.encoder}).`)],
          rendered,
        );
      }
      case 'voice_direct': {
        if (!Array.isArray(input?.lines) || input.lines.length === 0) fail('lines array is required');
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        const defaultVoiceRel = folder ? join(folder, DEFAULT_VOICE_DIR) : DEFAULT_VOICE_DIR;
        const voiceTarget = resolveWorkspacePath(scope.cwd, input?.voiceDir ?? defaultVoiceRel, { folder, label: 'voiceDir' });
        const resolveOptOut = (raw, label) => (typeof raw === 'string' && raw.trim()
          ? resolveWorkspacePath(scope.cwd, raw, { folder, label }).absolute
          : undefined);
        const timingAbsPre = resolveOptOut(input?.timingPath, 'timingPath') ?? join(voiceTarget.absolute, 'timing.json');
        const selectedAbsPre = join(voiceTarget.absolute, 'selected.json');
        const vttAbsPre = resolveOptOut(input?.vttPath, 'vttPath') ?? join(voiceTarget.absolute, 'captions.vtt');
        const beforeTimingRaw = await readOptionalTextFile(timingAbsPre);
        const beforeSelectedRaw = await readOptionalTextFile(selectedAbsPre);
        const beforeVttRaw = await readOptionalTextFile(vttAbsPre);

        const voiceRunner = typeof options.runVoiceDirector === 'function' ? options.runVoiceDirector : runVoiceDirector;
        const directed = await voiceRunner({
          cwd: scope.cwd,
          voiceDir: voiceTarget.absolute,
          characters: input?.characters,
          lines: input.lines,
          takesPerLine: input?.takesPerLine,
          workers: input?.workers,
          maxRetries: input?.maxRetries,
          pickupLineIds: input?.pickupLineIds,
          forcePickup: input?.forcePickup,
          selections: input?.selections,
          lockSelected: input?.lockSelected,
          pronunciationMap: input?.pronunciationMap,
          providerConfig: input?.providerConfig,
          assemble: input?.assemble,
          outputPath: resolveOptOut(input?.outputPath, 'outputPath'),
          timingPath: resolveOptOut(input?.timingPath, 'timingPath'),
          vttPath: resolveOptOut(input?.vttPath, 'vttPath'),
          srtPath: resolveOptOut(input?.srtPath, 'srtPath'),
          assPath: resolveOptOut(input?.assPath, 'assPath'),
          fps: input?.fps,
          sampleRate: input?.sampleRate,
          channels: input?.channels,
          defaultGapAfterSec: input?.defaultGapAfterSec,
          dsp: input?.dsp,
          ffmpegBin: options.ffmpegBin,
          synthesizeLine: options.ttsSynthesizeLine,
          providers: options.ttsProviders,
        });

        // Best-effort lightweight revision recording: only timing/caption/selection JSON/text;
        // master narration.wav stays strictly in externalRefs (NEVER inlined).
        if (typeof directed?.timingPath === 'string' && directed.timingPath) {
          const timingRes = resolveWorkspacePath(scope.cwd, directed.timingPath, { folder, label: 'timingPath' });
          const afterTimingJson = await readOptionalJsonFile(timingRes.absolute);
          if (afterTimingJson) {
            const afterSelectedRaw = await readOptionalTextFile(selectedAbsPre);
            const selectedRel = relative(resolve(scope.cwd), selectedAbsPre).split(sep).join('/');
            const vttRel = typeof directed?.captions?.vtt === 'string' ? directed.captions.vtt : null;
            const afterVttRaw = vttRel
              ? await readOptionalTextFile(resolveWorkspacePath(scope.cwd, vttRel, { folder, label: 'vttPath' }).absolute)
              : null;
            const extraMediaPaths = [directed?.narration?.outputPath].filter(Boolean);
            let beforeTimingJson = null;
            if (beforeTimingRaw) {
              try { beforeTimingJson = JSON.parse(beforeTimingRaw); } catch { beforeTimingJson = null; }
            }
            const beforePayload = beforeTimingJson
              ? await buildVideoProjectRevisionPayload({
                  project: beforeTimingJson,
                  projectPath: timingRes.relative,
                  folder,
                  files: {
                    ...(beforeSelectedRaw !== null ? { [selectedRel]: beforeSelectedRaw } : {}),
                    ...(vttRel && beforeVttRaw !== null ? { [vttRel]: beforeVttRaw } : {}),
                  },
                  extraMediaPaths,
                  cwd: scope.cwd,
                })
              : null;
            const afterPayload = await buildVideoProjectRevisionPayload({
              project: afterTimingJson,
              projectPath: timingRes.relative,
              folder,
              files: {
                ...(afterSelectedRaw !== null ? { [selectedRel]: afterSelectedRaw } : {}),
                ...(vttRel && afterVttRaw !== null ? { [vttRel]: afterVttRaw } : {}),
              },
              extraMediaPaths,
              cwd: scope.cwd,
            });
            const entityId = videoFileEntityId(timingRes.relative);
            const aliasEntityIds = folder ? [videoFolderEntityId(folder)].filter(Boolean) : [];
            if (entityId) {
              await recordVideoProjectAiEdit(broker, {
                entityId,
                aliasEntityIds,
                sourceAction: 'video_voice_direct',
                summary: `Voice direct (${directed.lines.length} lines, ${directed.totalDurationSec}s)`,
                beforePayload,
                afterPayload,
              });
            }
          }
        }

        const summary = [
          `Voice director complete (${directed.lines.length} lines, ${directed.totalDurationSec}s / ${directed.totalFrames} frames @ ${directed.fps} fps):`,
          `${directed.generatedTakes} take(s) generated, ${directed.lockedCount} locked, ${directed.flaggedCount} flagged with anomalies.`,
          directed.narration ? `Master narration: ${directed.narration.outputPath}` : 'Assembly skipped (assemble=false).',
          `Timing: ${directed.timingPath} · Captions: ${directed.captions.vtt}, ${directed.captions.srt}, ${directed.captions.ass}`,
        ].join('\n');
        return result([text(summary)], directed);
      }
      // ── unified revision actions & lightweight project timeline persistence ──
      case HOSTED_REVISION_RESTORE_ACTION: {
        if (request.kind === 'tool') {
          fail('revision_restore cannot be invoked as a tool', 'action_denied', 403);
        }
        return restoreVideoProjectRevision(broker, scope.cwd, input);
      }
      case 'project_save': {
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        const rawPath = input?.projectPath ?? input?.path;
        if (typeof rawPath !== 'string' || !rawPath.trim()) fail('projectPath is required');
        const target = resolveWorkspacePath(scope.cwd, rawPath, { folder, label: 'projectPath' });
        if (!isProjectJsonPath(target.relative)) {
          fail(`projectPath must be a .json or .pi3d file: ${target.relative}`);
        }
        if (!input?.project || typeof input.project !== 'object' || Array.isArray(input.project)) {
          fail('project object is required');
        }
        const beforeProject = await readOptionalJsonFile(target.absolute);
        const sanitizedProject = sanitizeProjectDataForRevision(input.project);
        await writeFileAtomic(target.absolute, `${JSON.stringify(sanitizedProject, null, 2)}\n`);

        const title = typeof input?.title === 'string' && input.title.trim()
          ? input.title.trim()
          : (typeof sanitizedProject.title === 'string' && sanitizedProject.title.trim() ? sanitizedProject.title.trim() : undefined);
        const extraMediaPaths = Array.isArray(input?.mediaPaths) ? input.mediaPaths : [];
        const afterPayload = await buildVideoProjectRevisionPayload({
          project: sanitizedProject,
          projectPath: target.relative,
          folder,
          title,
          extraMediaPaths,
          cwd: scope.cwd,
        });
        const entityId = videoFileEntityId(target.relative);
        const aliasEntityIds = folder ? [videoFolderEntityId(folder)].filter(Boolean) : [];
        const afterPluginRev = Number.isSafeInteger(sanitizedProject.version) && sanitizedProject.version >= 0
          ? sanitizedProject.version
          : undefined;
        const beforePluginRev = Number.isSafeInteger(beforeProject?.version) && beforeProject.version >= 0
          ? beforeProject.version
          : undefined;
        const isAgentEdit = request.kind === 'tool' || input?.actor === 'agent';
        const revSummary = typeof input?.summary === 'string' && input.summary.trim()
          ? input.summary.trim()
          : (isAgentEdit ? `Updated ${target.relative}` : `Saved ${target.relative}`);

        let revision = null;
        if (entityId) {
          if (isAgentEdit) {
            const beforePayload = beforeProject
              ? await buildVideoProjectRevisionPayload({
                  project: beforeProject,
                  projectPath: target.relative,
                  folder,
                  title: typeof beforeProject.title === 'string' ? beforeProject.title : title,
                  extraMediaPaths,
                  cwd: scope.cwd,
                })
              : null;
            const recorded = await recordVideoProjectAiEdit(broker, {
              entityId,
              aliasEntityIds,
              title,
              beforeTitle: typeof beforeProject?.title === 'string' ? beforeProject.title : title,
              sourceAction: typeof input?.sourceAction === 'string' && input.sourceAction.trim() ? input.sourceAction.trim() : 'project_save',
              summary: revSummary,
              beforePayload,
              beforePluginRev,
              afterPayload,
              afterPluginRev,
            });
            revision = recorded.applied;
          } else {
            revision = await recordVideoProjectRevision(broker, {
              entityId,
              aliasEntityIds,
              title,
              actor: input?.actor === 'import' ? 'import' : 'human',
              summary: revSummary,
              sourceAction: typeof input?.sourceAction === 'string' && input.sourceAction.trim() ? input.sourceAction.trim() : 'project_save',
              pluginRev: afterPluginRev,
              ...(input?.coalesce ? { coalesceKey: 'human:project_save' } : {}),
              payload: afterPayload,
            });
          }
        }
        return {
          ok: true,
          projectPath: target.relative,
          entityId,
          ...(title ? { title } : {}),
          ...(afterPluginRev !== undefined ? { version: afterPluginRev } : {}),
          externalRefs: afterPayload.externalRefs ?? [],
          revision,
        };
      }
      case 'project_accept_candidate': {
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        const rawPath = input?.projectPath ?? input?.path;
        if (typeof rawPath !== 'string' || !rawPath.trim()) fail('projectPath is required');
        const target = resolveWorkspacePath(scope.cwd, rawPath, { folder, label: 'projectPath' });
        if (!isProjectJsonPath(target.relative)) fail(`projectPath must be a .json file: ${target.relative}`);
        const currentProject = await readOptionalJsonFile(target.absolute);
        if (!currentProject || typeof currentProject !== 'object') {
          fail(`Project file not found or invalid JSON: ${target.relative}`, 'file_not_found', 404);
        }
        const accepted = acceptCandidateForSelectedShot({
          project: currentProject,
          selection: input?.selection,
          candidate: input?.candidate,
          compatibility: input?.compatibility,
        });
        if (!accepted.ok) return accepted;
        const sanitizedNext = sanitizeProjectDataForRevision(accepted.project);
        await writeFileAtomic(target.absolute, `${JSON.stringify(sanitizedNext, null, 2)}\n`);
        const entityId = videoFileEntityId(target.relative);
        const aliasEntityIds = folder ? [videoFolderEntityId(folder)].filter(Boolean) : [];
        const beforePayload = await buildVideoProjectRevisionPayload({
          project: currentProject,
          projectPath: target.relative,
          folder,
          cwd: scope.cwd,
        });
        const afterPayload = await buildVideoProjectRevisionPayload({
          project: sanitizedNext,
          projectPath: target.relative,
          folder,
          cwd: scope.cwd,
        });
        const shotId = String(input?.selection?.shotId ?? 'shot');
        const recorded = entityId
          ? await recordVideoProjectAiEdit(broker, {
              entityId,
              aliasEntityIds,
              sourceAction: 'project_accept_candidate',
              summary: typeof input?.summary === 'string' && input.summary.trim()
                ? input.summary.trim()
                : `Accepted candidate for ${shotId}`,
              beforePayload,
              beforePluginRev: Number.isSafeInteger(currentProject.version) ? currentProject.version : undefined,
              afterPayload,
              afterPluginRev: Number.isSafeInteger(sanitizedNext.version) ? sanitizedNext.version : undefined,
            })
          : { baseline: null, applied: null };
        return {
          ...accepted,
          project: sanitizedNext,
          projectPath: target.relative,
          entityId,
          externalRefs: afterPayload.externalRefs ?? [],
          revision: recorded.applied,
        };
      }
      case 'project_undo_partial': {
        const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
        const rawPath = input?.projectPath ?? input?.path;
        if (typeof rawPath !== 'string' || !rawPath.trim()) fail('projectPath is required');
        const target = resolveWorkspacePath(scope.cwd, rawPath, { folder, label: 'projectPath' });
        if (!isProjectJsonPath(target.relative)) fail(`projectPath must be a .json file: ${target.relative}`);
        const currentProject = await readOptionalJsonFile(target.absolute);
        if (!currentProject || typeof currentProject !== 'object') {
          fail(`Project file not found or invalid JSON: ${target.relative}`, 'file_not_found', 404);
        }
        const undone = undoPartialAccept(currentProject, input?.undoRecord);
        if (!undone.ok) return undone;
        const sanitizedNext = sanitizeProjectDataForRevision(undone.project);
        await writeFileAtomic(target.absolute, `${JSON.stringify(sanitizedNext, null, 2)}\n`);
        const entityId = videoFileEntityId(target.relative);
        const aliasEntityIds = folder ? [videoFolderEntityId(folder)].filter(Boolean) : [];
        const afterPayload = await buildVideoProjectRevisionPayload({
          project: sanitizedNext,
          projectPath: target.relative,
          folder,
          cwd: scope.cwd,
        });
        const shotId = String(input?.undoRecord?.shotId ?? 'shot');
        const revision = entityId
          ? await recordVideoProjectRevision(broker, {
              entityId,
              aliasEntityIds,
              actor: 'human',
              summary: `Undid partial accept for ${shotId}`,
              sourceAction: 'project_undo_partial',
              pluginRev: Number.isSafeInteger(sanitizedNext.version) ? sanitizedNext.version : undefined,
              payload: afterPayload,
            })
          : null;
        return {
          ...undone,
          project: sanitizedNext,
          projectPath: target.relative,
          entityId,
          externalRefs: afterPayload.externalRefs ?? [],
          revision,
        };
      }
      // ── frame actions (the person's panel) ──
      case 'setup': {
        // `start: true` begins the install; otherwise only the state (missing / installing / ready / error, progress, missing programs).
        return broker.call(input?.start ? 'toolchain.prepare' : 'toolchain.status', {});
      }
      case 'studio': {
        const folder = typeof input?.folder === 'string' ? input.folder : current.get(sessionId);
        if (!folder) return { open: false };
        const studio = await broker.call('services.ensure', { service: 'studio', folder }).catch((error) => {
          if (error?.code === 'toolchain_not_ready') return null;
          throw error;
        });
        if (!studio) return { open: false, installing: true };
        current.set(sessionId, studio.folder);
        return { open: true, url: studio.url, origin: studio.origin, folder: studio.folder };
      }
      case 'films': {
        // The workspace's films for the panel's home, newest first, and the one this session works on.
        const { projects } = await broker.call('projects.list', {}).catch((error) => {
          if (error?.code === 'toolchain_not_ready') return { projects: [] };
          throw error;
        });
        return { films: projects, current: current.get(sessionId) ?? null };
      }
      case 'create': {
        // A film the person starts by hand: a new folder under videos/, opened in Studio (an empty film.html).
        const name = typeof input?.name === 'string' ? input.name.trim().replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ').replace(/^\.+/, '').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
        if (!name) fail('Give the film a name');
        const studio = await broker.call('services.ensure', { service: 'studio', folder: `videos/${name}` });
        current.set(sessionId, studio.folder);
        // Best-effort initial human revision if the film folder already has project.json or film.html on disk
        if (typeof scope?.cwd === 'string' && scope.cwd.trim()) {
          const folderRel = studio.folder;
          const projJsonPath = resolve(scope.cwd, folderRel, 'project.json');
          const filmHtmlPath = resolve(scope.cwd, folderRel, 'film.html');
          const existingProj = await readOptionalJsonFile(projJsonPath);
          const existingFilmHtml = existingProj ? null : await readOptionalTextFile(filmHtmlPath);
          if (existingProj) {
            const relProj = `${folderRel}/project.json`;
            const payload = await buildVideoProjectRevisionPayload({
              project: existingProj,
              projectPath: relProj,
              folder: folderRel,
              title: name,
              cwd: scope.cwd,
            });
            await recordVideoProjectRevision(broker, {
              entityId: videoFileEntityId(relProj),
              aliasEntityIds: [videoFolderEntityId(folderRel)].filter(Boolean),
              title: name,
              actor: 'human',
              summary: `Created ${name}`,
              sourceAction: 'create',
              payload,
            });
          } else if (existingFilmHtml !== null) {
            const relHtml = `${folderRel}/film.html`;
            const payload = await buildVideoProjectRevisionPayload({
              folder: folderRel,
              title: name,
              files: { [relHtml]: existingFilmHtml },
              cwd: scope.cwd,
            });
            await recordVideoProjectRevision(broker, {
              entityId: videoFolderEntityId(folderRel),
              aliasEntityIds: [videoFileEntityId(relHtml)].filter(Boolean),
              title: name,
              actor: 'human',
              summary: `Created ${name}`,
              sourceAction: 'create',
              payload,
            });
          }
        }
        return { open: true, url: studio.url, origin: studio.origin, folder: studio.folder };
      }
      case 'peers': {
        try {
          const res = await broker.call('peers.list', {});
          return { peers: Array.isArray(res?.peers) ? res.peers : [] };
        } catch {
          return { peers: [] };
        }
      }
      case 'render_offload': {
        const rawFolder = folderOf(sessionId, input);
        const folderTarget = await resolveConfinedDirectory(scope.cwd, rawFolder);
        if (input?.kind !== undefined && input.kind !== 'openfilm' && input.kind !== 'scene3d') {
          fail('kind must be "openfilm" or "scene3d"');
        }
        const kind = input?.kind === 'scene3d' ? 'scene3d' : 'openfilm';
        const dispatchAction = kind === 'scene3d' ? 'render_scene3d' : 'render';
        const targetNode = typeof input?.targetNode === 'string' && input.targetNode.trim() ? input.targetNode.trim() : 'local';
        const renderParams = kind === 'scene3d'
          ? pick(input, [
              'scenePath', 'framesManifestPath', 'expectedManifestSha256', 'manifestPath', 'shots', 'shotIds', 'startSec', 'endSec', 'cameraId',
              'workers', 'resume', 'width', 'height', 'fps', 'audioPath', 'subtitlesPath',
              'outputPath', 'cacheDir', 'qualityPreset', 'supersample', 'crf', 'preferHardware', 'softwareGl',
            ])
          : pick(input, ['range', 'fps', 'workers', 'uhd']);
        if (kind === 'scene3d') {
          for (const key of ['scenePath', 'framesManifestPath', 'manifestPath', 'outputPath', 'audioPath', 'subtitlesPath', 'cacheDir']) {
            if (typeof renderParams[key] === 'string' && renderParams[key].trim()) {
              resolveWorkspacePath(scope.cwd, renderParams[key], { folder: folderTarget.relative, label: key });
            }
          }
        }
        const inputs = await collectOffloadInputs(resolve(scope.cwd), folderTarget.absolute);
        const job = await broker.call('jobs.dispatch', {
          pluginId: '@chengzhiyi/pi-video',
          action: dispatchAction,
          targetNode,
          params: { folder: folderTarget.relative, ...renderParams },
          inputs,
        });
        if (typeof job?.jobId === 'string' && job.jobId) {
          offloadedJobs.set(job.jobId, {
            folder: folderTarget.relative,
            targetNode: job.targetNode ?? targetNode,
            action: job.action ?? dispatchAction,
          });
          while (offloadedJobs.size > 32) {
            const oldestKey = offloadedJobs.keys().next().value;
            if (!oldestKey) break;
            offloadedJobs.delete(oldestKey);
          }
        }
        return job;
      }
      case 'jobs': {
        const workflowJobs = [];
        const suppressedJobIds = new Set();
        const localWfCounts = new Map();
        for (const [jobId, meta] of [...offloadedJobs.entries()].reverse()) {
          try {
            const job = await broker.call('jobs.status', { jobId });
            const outputAssets = Array.isArray(job?.outputAssets) ? job.outputAssets : [];
            const materialization = job?.materialization ?? null;
            const formatted = {
              jobId: job?.jobId ?? jobId,
              kind: 'workflow',
              command: job?.action ?? meta.action,
              state: job?.state ?? 'running',
              folder: meta.folder,
              targetNode: job?.targetNode ?? meta.targetNode,
              progress: job?.progress ?? null,
              progressPercent: job?.progressPercent ?? null,
              stageLabel: job?.stageLabel ?? null,
              files: outputAssets.map((a) => materialization?.[a.path]?.localPath ?? a.path),
              outputAssets,
              materialization,
              error: job?.error ?? null,
            };
            workflowJobs.push(formatted);
            const exactId = job?.asyncJobId ?? job?.underlyingJobId ?? job?.result?.asyncJobId ?? job?.result?.jobId;
            if (typeof exactId === 'string' && exactId) {
              suppressedJobIds.add(exactId);
            } else if (formatted.targetNode === 'local' && formatted.folder) {
              const key = `${formatted.command}\0${formatted.folder}`;
              localWfCounts.set(key, (localWfCounts.get(key) ?? 0) + 1);
            }
          } catch (error) {
            if (error?.status === 404 || error?.code === 'not_found') {
              offloadedJobs.delete(jobId);
            }
          }
        }
        const dedupeUnderlying = (list) => list.filter((j) => {
          if (suppressedJobIds.has(j.jobId)) return false;
          if (j.folder) {
            const key = `${j.command}\0${j.folder}`;
            const remaining = localWfCounts.get(key) ?? 0;
            if (remaining > 0) {
              localWfCounts.set(key, remaining - 1);
              return false;
            }
          }
          return true;
        });
        const brokerJobs = dedupeUnderlying(
          await broker.call('jobs.list', {}).then((r) => r.jobs.filter((j) => j.command === 'render').map(jobView)).catch(() => []),
        );
        const localJobs = dedupeUnderlying(scene3dJobs.listJobs());
        return { jobs: [...workflowJobs, ...localJobs, ...brokerJobs] };
      }
      case 'cancel': {
        if (typeof input?.jobId !== 'string') fail('jobId is required');
        if (input.jobId.startsWith('wfjob_')) {
          const cancelled = await broker.call('jobs.cancel', { jobId: input.jobId });
          return { jobId: cancelled.jobId, state: cancelled.state };
        }
        if (scene3dJobs.hasJob(input.jobId)) {
          const folder = typeof input?.folder === 'string' && input.folder.trim() ? input.folder.trim() : current.get(sessionId);
          const cancelled = await scene3dJobs.cancelJob(input.jobId, { cwd: scope.cwd, folder });
          if (cancelled) return { jobId: cancelled.jobId, state: cancelled.state };
        }
        const job = await broker.call('jobs.cancel', { jobId: input.jobId });
        return { jobId: job.jobId, state: job.state };
      }
      default: return fail(`Unknown action ${action}`, 'unknown_action', 404);
    }
  }
  return {
    describe: () => ({ tools: TOOLS }),
    health: () => ({ ok: true, engine: ENGINE }),
    invoke,
  };
};
