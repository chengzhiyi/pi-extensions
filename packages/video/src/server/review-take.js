// Review take selection, #37 generic host selection-reference bridge,
// dual-version synchronized playback (1x/0.5x/step/loop), partial shot candidate accept & undo,
// stale-baseline conflict guard, and frame-aligned diagnostic overlay resolver (#39).
// Zero runtime dependencies.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export const REVIEW_SESSION_SCHEMA = 'pi-video-review-session/v1';

function sha256Hex(str) {
  return createHash('sha256').update(str, 'utf8').digest('hex');
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

// ---------------------------------------------------------------------------
// 1. Review Selection, Screen Bounding Box, Annotations & Persistence
// ---------------------------------------------------------------------------

export function createReviewSession({
  projectId,
  workspacePath,
  projectVersion,
  fps = 25,
  durationSec = 45,
  editable = true,
  lockedTracks = ['camera', 'audio_main'],
}) {
  return {
    schema: REVIEW_SESSION_SCHEMA,
    projectId,
    workspacePath,
    projectVersion,
    fps,
    durationSec,
    editable,
    lockedTracks: [...lockedTracks],
    selections: [],
    activeSelectionId: null,
  };
}

export function addReviewSelection(session, {
  selectionId,
  shotId,
  startSec,
  endSec,
  screenBox,
  note = '',
  preserve = null,
}) {
  const s = Math.max(0, Number(startSec));
  const e = Math.min(session.durationSec, Math.max(s, Number(endSec)));
  const box = {
    x: clamp(Number(screenBox?.x ?? 0), 0, 1),
    y: clamp(Number(screenBox?.y ?? 0), 0, 1),
    w: clamp(Number(screenBox?.w ?? 0.2), 0, 1),
    h: clamp(Number(screenBox?.h ?? 0.2), 0, 1),
  };
  const entry = {
    selectionId,
    shotId,
    startSec: Math.round(s * 1e6) / 1e6,
    endSec: Math.round(e * 1e6) / 1e6,
    startFrame: Math.round(s * session.fps),
    endFrame: Math.round(e * session.fps),
    screenBox: box,
    note: String(note),
    projectVersion: session.projectVersion,
    preserve: Array.isArray(preserve) ? [...preserve] : [...session.lockedTracks],
  };
  const idx = session.selections.findIndex((x) => x.selectionId === selectionId);
  if (idx >= 0) session.selections[idx] = entry;
  else session.selections.push(entry);
  session.activeSelectionId = selectionId;
  return entry;
}

export async function saveReviewSession(filePath, session) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(session, null, 2), 'utf8');
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function loadReviewSession(filePath) {
  const parsed = JSON.parse(await readFile(filePath, 'utf8'));
  if (!parsed || parsed.schema !== REVIEW_SESSION_SCHEMA) {
    throw new Error(`Invalid review session schema: ${String(parsed?.schema)}`);
  }
  return parsed;
}

/**
 * Produces the exact `#37` host `attachSelectionRef` RPC payload (100% opaque locator).
 */
export function buildHostSelectionReferencePayload(session, selectionId, draftText = '') {
  const sel = session.selections.find((x) => x.selectionId === selectionId);
  if (!sel) {
    throw new Error(`Review selection "${selectionId}" not found.`);
  }
  return {
    workspacePath: session.workspacePath,
    resourceVersion: sel.projectVersion,
    selectionId: sel.selectionId,
    locator: {
      shotId: sel.shotId,
      startSec: sel.startSec,
      endSec: sel.endSec,
      startFrame: sel.startFrame,
      endFrame: sel.endFrame,
      fps: session.fps,
      screenBox: sel.screenBox,
    },
    summary: `[${sel.startSec.toFixed(1)}s, ${sel.endSec.toFixed(1)}s) ${sel.shotId}${sel.note ? ` — ${sel.note}` : ''}`,
    preserve: [...sel.preserve],
    editScope: `shot:${sel.shotId} frames:[${sel.startFrame},${sel.endFrame})`,
    ...(draftText ? { draftText } : {}),
  };
}

/**
 * Handles the exact `#37` host `restoreSelection` RPC back into pi-video.
 * Refuses silent relocation when version changed or selection locator is invalid!
 */
export function handleHostRestoreSelection(session, restoreRequest) {
  if (!restoreRequest || typeof restoreRequest !== 'object') {
    return { ok: false, code: 'invalid_selection', message: 'Missing restore request.' };
  }
  if (restoreRequest.resourceVersion !== session.projectVersion) {
    return {
      ok: false,
      code: 'version_changed',
      message: `Project version changed (ref=${restoreRequest.resourceVersion}, current=${session.projectVersion}); refusing silent relocation.`,
    };
  }
  const loc = restoreRequest.locator;
  if (
    !loc ||
    typeof loc !== 'object' ||
    typeof loc.startSec !== 'number' ||
    typeof loc.endSec !== 'number' ||
    loc.startSec < 0 ||
    loc.endSec <= loc.startSec ||
    loc.endSec > session.durationSec + 1e-6
  ) {
    return { ok: false, code: 'invalid_selection', message: 'Invalid time range locator.' };
  }
  const restored = addReviewSelection(session, {
    selectionId: restoreRequest.selectionId,
    shotId: loc.shotId ?? 'unknown_shot',
    startSec: loc.startSec,
    endSec: loc.endSec,
    screenBox: loc.screenBox ?? { x: 0, y: 0, w: 1, h: 1 },
    note: restoreRequest.summary ?? '',
    preserve: restoreRequest.preserve ?? session.lockedTracks,
  });
  return { ok: true, restored };
}

// ---------------------------------------------------------------------------
// 2. Dual-Take Synchronized Playback (1x, 0.5x, Frame-Step, Loop)
// ---------------------------------------------------------------------------

export function evaluateTimeMappingCompatibility({ versionA, versionB, editableProject = true }) {
  if (!editableProject) {
    return {
      syncAllowed: true,
      partialAcceptAllowed: false,
      reason: 'Plain exported video without editable project mapping; only annotations and comparison are enabled.',
    };
  }
  if (versionA.vfr || versionB.vfr) {
    return {
      syncAllowed: false,
      partialAcceptAllowed: false,
      reason: 'Variable frame rate (VFR) time mapping is ambiguous; partial acceptance disabled.',
    };
  }
  if (Math.abs((versionA.fps ?? 25) - (versionB.fps ?? 25)) > 1e-4) {
    return {
      syncAllowed: false,
      partialAcceptAllowed: false,
      reason: `Frame rate mismatch (A=${versionA.fps}fps vs B=${versionB.fps}fps); partial acceptance disabled.`,
    };
  }
  if (Math.abs((versionA.durationSec ?? 0) - (versionB.durationSec ?? 0)) > 1 / Math.max(1, versionA.fps ?? 25)) {
    return {
      syncAllowed: false,
      partialAcceptAllowed: false,
      reason: `Duration mismatch (A=${versionA.durationSec}s vs B=${versionB.durationSec}s); partial acceptance disabled.`,
    };
  }
  return { syncAllowed: true, partialAcceptAllowed: true, reason: null };
}

export class DualTakeSyncController {
  constructor({ versionA, versionB, editableProject = true }) {
    this.versionA = versionA;
    this.versionB = versionB;
    this.compatibility = evaluateTimeMappingCompatibility({ versionA, versionB, editableProject });
    this.fps = versionA.fps ?? 25;
    this.durationSec = versionA.durationSec ?? 10;
    this.totalFrames = Math.max(1, Math.round(this.durationSec * this.fps));
    this.rate = 1.0;
    this.playing = false;
    this.loopRange = null;
    this.currentTimeSec = 0;
    this.frameA = 0;
    this.frameB = 0;
  }

  get maxAlignmentErrorFrames() {
    return Math.abs(this.frameA - this.frameB);
  }

  setRate(rate) {
    if (rate !== 1 && rate !== 0.5) throw new Error(`Unsupported playback rate ${rate}; expected 1 or 0.5.`);
    this.rate = rate;
  }

  setLoop(inSec, outSec) {
    this.loopRange = [clamp(inSec, 0, this.durationSec), clamp(outSec, 0, this.durationSec)];
  }

  clearLoop() {
    this.loopRange = null;
  }

  play(rate = this.rate) {
    this.setRate(rate);
    this.playing = true;
  }

  pause() {
    this.playing = false;
  }

  seek(timeSec) {
    let t = clamp(timeSec, 0, this.durationSec);
    if (this.loopRange) {
      const [lo, hi] = this.loopRange;
      if (hi > lo) {
        if (t >= hi) t = lo + ((t - lo) % (hi - lo));
        if (t < lo) t = lo;
      }
    }
    this.currentTimeSec = Math.round(t * 1e6) / 1e6;
    const exactFrame = Math.min(this.totalFrames - 1, Math.round(this.currentTimeSec * this.fps));
    this.frameA = exactFrame;
    this.frameB = exactFrame;
    return this.getState();
  }

  tick(wallDtSec) {
    if (!this.playing) return this.getState();
    return this.seek(this.currentTimeSec + wallDtSec * this.rate);
  }

  stepFrame(deltaFrames) {
    const nextFrame = clamp(this.frameA + Math.trunc(deltaFrames), 0, this.totalFrames - 1);
    return this.seek(nextFrame / this.fps);
  }

  getState() {
    return {
      playing: this.playing,
      rate: this.rate,
      currentTimeSec: this.currentTimeSec,
      frameA: this.frameA,
      frameB: this.frameB,
      alignmentErrorFrames: this.maxAlignmentErrorFrames,
      partialAcceptAllowed: this.compatibility.partialAcceptAllowed,
      partialAcceptDisabledReason: this.compatibility.reason,
    };
  }
}

// ---------------------------------------------------------------------------
// 3. Partial Take Acceptance, Rejection, Stale-Baseline Guard & Surgical Undo
// ---------------------------------------------------------------------------

export function computeShotBaselineDigest(shot) {
  return sha256Hex(JSON.stringify(shot));
}

export function acceptCandidateForSelectedShot({
  project,
  selection,
  candidate,
  compatibility,
}) {
  if (compatibility && !compatibility.partialAcceptAllowed) {
    return {
      ok: false,
      code: 'ambiguous_time_mapping',
      message: compatibility.reason ?? 'Partial acceptance disabled due to ambiguous time mapping.',
    };
  }

  const targetIdx = project.shots.findIndex((s) => s.id === selection.shotId);
  if (targetIdx < 0) {
    return { ok: false, code: 'missing_shot', message: `Shot "${selection.shotId}" not found.` };
  }

  const currentShot = project.shots[targetIdx];
  const currentDigest = computeShotBaselineDigest(currentShot);
  if (candidate.expectedBaselineDigest !== currentDigest) {
    return {
      ok: false,
      code: 'stale_baseline',
      message: `Shot "${selection.shotId}" baseline changed (expected ${candidate.expectedBaselineDigest}, got ${currentDigest}); refusing silent overwrite.`,
    };
  }

  const prevShotCopy = structuredClone(currentShot);
  const nextProject = structuredClone(project);

  // Surgically update ONLY candidate motion payload on the selected shot;
  // other shots, locked camera track, and original audio references stay untouched!
  nextProject.shots[targetIdx] = {
    ...nextProject.shots[targetIdx],
    motionRevision: candidate.candidateRevision,
    motionData: structuredClone(candidate.motionData),
  };
  nextProject.version = (nextProject.version ?? 1) + 1;

  const undoRecord = {
    shotId: selection.shotId,
    preAcceptShot: prevShotCopy,
    appliedRevision: candidate.candidateRevision,
  };

  return { ok: true, project: nextProject, undoRecord };
}

export function rejectCandidate(project) {
  return structuredClone(project);
}

/**
 * Surgically undoes a partial shot acceptance while preserving unrelated edits made
 * to OTHER shots, camera, or audio tracks after acceptance!
 */
export function undoPartialAccept(currentProject, undoRecord) {
  const idx = currentProject.shots.findIndex((s) => s.id === undoRecord.shotId);
  if (idx < 0) {
    return { ok: false, code: 'missing_shot', message: `Shot "${undoRecord.shotId}" no longer exists.` };
  }
  const next = structuredClone(currentProject);
  next.shots[idx] = structuredClone(undoRecord.preAcceptShot);
  next.version = (next.version ?? 1) + 1;
  return { ok: true, project: next };
}

// ---------------------------------------------------------------------------
// 4. Frame-Aligned Optional Diagnostic Overlay Resolver
// ---------------------------------------------------------------------------

export function resolveDiagnosticOverlayAtFrame({
  diagnosticBundle,
  frame,
  expectedProjectVersion,
  expectedFps,
}) {
  if (!diagnosticBundle) {
    return {
      visible: false,
      disabledReason: 'diagnostic_missing',
      dataSources: [],
      overlay: null,
    };
  }
  if (diagnosticBundle.projectVersion !== expectedProjectVersion) {
    return {
      visible: false,
      disabledReason: `diagnostic_version_mismatch:diag=${diagnosticBundle.projectVersion},project=${expectedProjectVersion}`,
      dataSources: [],
      overlay: null,
    };
  }
  if (Math.abs((diagnosticBundle.fps ?? 0) - expectedFps) > 1e-4) {
    return {
      visible: false,
      disabledReason: `diagnostic_fps_mismatch:diag=${diagnosticBundle.fps},project=${expectedFps}`,
      dataSources: [],
      overlay: null,
    };
  }
  const frameOverlay = (diagnosticBundle.overlays ?? []).find((o) => o.frame === frame);
  if (!frameOverlay) {
    return {
      visible: false,
      disabledReason: `diagnostic_frame_missing:${frame}`,
      dataSources: [],
      overlay: null,
    };
  }
  const sources = new Set();
  for (const m of frameOverlay.markers ?? []) {
    if (m.evidenceSource) sources.add(m.evidenceSource);
  }
  for (const com of Object.values(frameOverlay.estimatedComByRig ?? {})) {
    if (com?.evidenceSource) sources.add(com.evidenceSource);
  }
  return {
    visible: true,
    disabledReason: null,
    dataSources: [...sources].sort(),
    overlay: {
      frame: frameOverlay.frame,
      timeSec: frameOverlay.timeSec,
      skeletonNodes: frameOverlay.skeletonNodes ?? [],
      estimatedComByRig: frameOverlay.estimatedComByRig ?? {},
      supportStates: frameOverlay.supportStates ?? {},
      markers: frameOverlay.markers ?? [],
    },
  };
}
