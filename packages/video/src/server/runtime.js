// pi-video backend. Thin host broker layer for OpenFilm commands plus local zero-dependency
// audio profile/TTS/mixer, broadcast QA, and headless .pi3d scene bridge utilities.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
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
  probeRubberband,
  runAudioMix,
} from './audio-mixer.js';
import {
  evaluateQaChecks,
  parseFfmpegQaStderr,
  parseFfprobeOutput,
  runVideoQa,
} from './qa.js';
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
  probeRubberband,
  runAudioMix,
  evaluateQaChecks,
  parseFfmpegQaStderr,
  parseFfprobeOutput,
  runVideoQa,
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
};

const ENGINE = 'openfilm';
/** One broker wait (the host caps it at 25 s). */
const WAIT_MS = 25_000;
/** Stay well inside the reviewed 60 s invoke budget. */
const BUDGET_MS = 48_000;
/** How long a tool waits for a first-time install before telling the agent to come back. */
const INSTALL_WAIT_MS = 30_000;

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
  { name: 'video_open', label: 'Open video', action: 'open', readonly: false,
    description: `Create or open a film folder and show it to the person in the Video panel (OpenFilm Studio, run by the host). Call this before you make or change a film.\n\n${RULES}`,
    parameters: { type: 'object', additionalProperties: false, required: ['folder'], properties: { folder: { type: 'string', description: 'Workspace-relative film folder, e.g. "videos/launch". Made if missing.' } } } },
  { name: 'video_look', label: 'Look at video', action: 'look', readonly: true,
    description: 'Check the film and see it: a contact sheet (returned as an image), its sound and loudness, a determinism check, and what the person changed in Studio. `at` is one frame ("4.5") or a stretch ("3-6"); `what` is a page or media file in the folder.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      folder: { type: 'string', description: 'Default: the film this session opened' }, what: { type: 'string' }, at: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 48 } } } },
  { name: 'video_render', label: 'Render video', action: 'render', readonly: false,
    description: 'Start rendering the film to MP4 (beside film.html; a range goes to .film/cache/render/). It takes a few times the film\'s length and runs in the background: check it with video_job.',
    parameters: { type: 'object', additionalProperties: false, properties: {
      folder: { type: 'string' }, range: { type: 'string', description: 'e.g. "0-5"' }, fps: { type: 'integer', minimum: 1, maximum: 120 }, workers: { type: 'integer', minimum: 1, maximum: 8 }, uhd: { type: 'boolean', description: '3840 px wide' } } } },
  { name: 'video_job', label: 'Video job', action: 'job', readonly: true,
    description: 'The state of a render job: running (with progress), done (with the file), failed (with OpenFilm\'s output). Waits up to waitMs (max 25000) for it to finish.',
    parameters: { type: 'object', additionalProperties: false, required: ['jobId'], properties: { jobId: { type: 'string' }, waitMs: { type: 'integer', minimum: 0, maximum: 25000 } } } },
  { name: 'video_manual', label: 'Video manual', action: 'manual', readonly: true,
    description: 'OpenFilm\'s manual for agents, or one of its skills: "edit" (the project, film.html, pages, looking), "media" (library and services), "canvas". Read "edit" before your first film.',
    parameters: { type: 'object', additionalProperties: false, properties: { skill: { type: 'string', enum: ['edit', 'media', 'canvas'] } } } },
  { name: 'video_qa', label: 'Video QA', action: 'qa', readonly: true,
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
      } },
    } } },
  { name: 'video_tts_sync', label: 'Sync TTS audio', action: 'tts_sync', readonly: false,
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
        provider: { type: 'string' },
        model: { type: 'string' },
        rate: { type: 'number' },
        pitch: { type: 'number' },
        stylePrompt: { type: 'string' },
        enabled: { type: 'boolean' },
        overrides: { type: 'object' },
      } } },
    } } },
  { name: 'video_audio_mix', label: 'Mix video audio', action: 'audio_mix', readonly: false,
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
      dryRun: { type: 'boolean', description: 'If true, return the deterministic FFmpeg filter graph without running ffmpeg.' },
    } } },
  { name: 'video_captions_patch', label: 'Patch captions safely', action: 'captions_patch', readonly: false,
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
  { name: 'video_dual_aspect', label: 'Dual-aspect render prep', action: 'dual_aspect', readonly: false,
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
];

/** `options` is for tests only (the host passes just the context). */
export const createRuntime = (ctx, options = {}) => {
  const { broker } = ctx;
  const installWaitMs = options.installWaitMs ?? INSTALL_WAIT_MS, pollMs = options.pollMs ?? 2000;
  /** The film each session works on (in memory: the agent names it again after a restart). */
  const current = new Map();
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
  const jobView = (job) => ({ jobId: job.jobId, command: job.command, state: job.state, folder: job.folder, progress: job.progress, elapsedMs: job.elapsedMs, files: job.files ?? [],
    ...(job.state === 'running' ? {} : { output: forAgent(job.output).slice(-4000) }) });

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
        const job = await withToolchain(() => broker.call('jobs.start', { command: 'render', folder: folderOf(sessionId, input), args: pick(input, ['range', 'fps', 'workers', 'uhd']), waitMs: 2000 }));
        return jobView(job);
      }
      case 'job': {
        if (typeof input?.jobId !== 'string') fail('jobId is required');
        return jobView(await broker.call('jobs.status', { jobId: input.jobId, waitMs: input.waitMs ?? 0 }));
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
        const summary = `Audio mix complete: ${outTarget.relative} (${mixed.probe.durationSec ?? '?'}s, ${mixed.probe.codec ?? '?'} ${mixed.probe.sampleRate ?? '?'}Hz ${mixed.probe.channels ?? '?'}ch, target ${mixed.profile.loudness.targetLUFS} LUFS)`;
        return result([text(summary)], {
          outputPath: outTarget.relative,
          dryRun: false,
          probe: mixed.probe,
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
        const patched = await patchVttFileWithGuard({
          vttPath: vttTarget.absolute,
          statePath: stateTarget.absolute,
          vttKey: vttTarget.relative,
          incomingCues: input.incomingCues,
          mode: input?.mode ?? 'safe',
          dryRun: Boolean(input?.dryRun),
          header: input?.header,
          headerNotes: input?.headerNotes,
          allowDelete: Boolean(input?.allowDelete),
        });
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

        return result([text(summaryLines.join('\n'))], details);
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
        return { open: true, url: studio.url, origin: studio.origin, folder: studio.folder };
      }
      case 'jobs': {
        const { jobs } = await broker.call('jobs.list', {});
        return { jobs: jobs.filter((j) => j.command === 'render').map(jobView) };
      }
      case 'cancel': {
        if (typeof input?.jobId !== 'string') fail('jobId is required');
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
