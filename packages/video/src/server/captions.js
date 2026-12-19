// Pure WebVTT parser, deterministic serializer, and cue-level SHA-256 overwrite guard
// for @chengzhiyi/pi-video. Zero runtime dependencies.

import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const DEFAULT_CAPTIONS_STATE_REL = '.film/captions-state.json';

const TIMING_LINE_RE = /^\s*([0-9]+:[0-9]{2}(?::[0-9]{2})?(?:[.,][0-9]{1,3})?)\s+-->\s+([0-9]+:[0-9]{2}(?::[0-9]{2})?(?:[.,][0-9]{1,3})?)(?:\s+(.*))?\s*$/;

function fail(message, code = 'invalid_input', status = 400) {
  throw Object.assign(new Error(message), { code, status });
}

function normalizeLineEndings(text) {
  return String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Parses a WebVTT timestamp (`HH:MM:SS.mmm` or `MM:SS.mmm`) or finite seconds number into seconds.
 */
export function parseVttTimestamp(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) fail(`Invalid VTT timestamp seconds: ${value}`);
    return value;
  }
  const raw = String(value ?? '').trim().replace(',', '.');
  const match = raw.match(/^(?:(\d+):)?(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!match) fail(`Invalid VTT timestamp: "${value}"`, 'invalid_vtt', 400);
  const hours = match[1] ? Number(match[1]) : 0;
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const msStr = (match[4] ?? '0').padEnd(3, '0');
  const ms = Number(msStr);
  if (minutes >= 60 || seconds >= 60) {
    fail(`Out-of-range VTT timestamp: "${value}"`, 'invalid_vtt', 400);
  }
  return hours * 3600 + minutes * 60 + seconds + ms / 1000;
}

/**
 * Formats non-negative seconds into canonical WebVTT `HH:MM:SS.mmm`.
 */
export function formatVttTimestamp(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n < 0) fail(`Invalid seconds for VTT timestamp: ${seconds}`);
  const totalMs = Math.round(n * 1000);
  const ms = totalMs % 1000;
  const totalSec = Math.floor(totalMs / 1000);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hours = Math.floor(totalMin / 60);
  return `${String(hours).padStart(2, '0')}:${String(min).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

export function normalizeVttTimestamp(value) {
  return formatVttTimestamp(parseVttTimestamp(value));
}

export function computeTextHash(text) {
  return createHash('sha256').update(normalizeLineEndings(text), 'utf8').digest('hex');
}

export function computeCueFingerprint(cue) {
  const payload = JSON.stringify({
    start: normalizeVttTimestamp(cue.start),
    end: normalizeVttTimestamp(cue.end),
    settings: String(cue.settings ?? '').trim(),
    text: normalizeLineEndings(String(cue.text ?? '')),
  });
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function stableCueKey(id, index) {
  if (typeof id === 'string' && id.trim().length > 0) return id.trim();
  return `index:${index}`;
}

function buildCueStateRecord(cue) {
  return {
    cueId: cue.cueId,
    id: cue.id ?? null,
    index: cue.index,
    start: cue.start,
    end: cue.end,
    settings: cue.settings ?? '',
    textHash: computeTextHash(cue.text),
    fingerprint: computeCueFingerprint(cue),
  };
}

/**
 * Pure WebVTT parser preserving header text, header metadata, NOTE/STYLE/REGION blocks,
 * cue IDs, normalized timestamps (`HH:MM:SS.mmm`), cue settings, and multi-line cue text.
 */
export function parseVtt(inputText) {
  const normalized = normalizeLineEndings(inputText ?? '');
  if (!normalized.trim()) {
    return {
      header: 'WEBVTT',
      headerMeta: [],
      headerNotes: [],
      blocks: [],
      cues: [],
    };
  }

  const rawBlocks = normalized.trim().split(/\n[ \t]*\n+/);
  const firstLines = rawBlocks[0].split('\n');
  const headerLine = firstLines[0].trimEnd();
  if (!/^WEBVTT(?:[ \t].*)?$/.test(headerLine)) {
    fail('WebVTT document must begin with a WEBVTT header', 'invalid_vtt', 400);
  }
  const headerMeta = firstLines.slice(1).filter((l) => l.length > 0);
  const headerNotes = [];
  const blocks = [];
  const cues = [];
  let seenFirstCue = false;

  for (let b = 1; b < rawBlocks.length; b++) {
    const rawBlock = rawBlocks[b];
    if (!rawBlock.trim()) continue;
    const lines = rawBlock.split('\n');
    const head = lines[0].trim();

    if (/^NOTE(?:\s|$)/.test(head)) {
      if (!seenFirstCue) headerNotes.push(rawBlock);
      blocks.push({ kind: 'note', raw: rawBlock });
      continue;
    }
    if (/^STYLE(?:\s|$)/.test(head)) {
      blocks.push({ kind: 'style', raw: rawBlock });
      continue;
    }
    if (/^REGION(?:\s|$)/.test(head)) {
      blocks.push({ kind: 'region', raw: rawBlock });
      continue;
    }

    let id = null;
    let timingLine = null;
    let textLines = null;

    if (lines[0].includes('-->')) {
      timingLine = lines[0];
      textLines = lines.slice(1);
    } else if (lines.length >= 2 && lines[1].includes('-->')) {
      id = lines[0].trim();
      timingLine = lines[1];
      textLines = lines.slice(2);
    } else {
      fail(`Malformed WebVTT block near "${head.slice(0, 48)}"`, 'invalid_vtt', 400);
    }

    const match = timingLine.match(TIMING_LINE_RE);
    if (!match) {
      fail(`Invalid WebVTT cue timing line: "${timingLine}"`, 'invalid_vtt', 400);
    }

    const startSec = parseVttTimestamp(match[1]);
    const endSec = parseVttTimestamp(match[2]);
    if (endSec < startSec) {
      fail(`WebVTT cue end (${match[2]}) precedes start (${match[1]})`, 'invalid_vtt', 400);
    }
    const start = formatVttTimestamp(startSec);
    const end = formatVttTimestamp(endSec);
    const settings = (match[3] ?? '').trim();
    const text = textLines.join('\n');
    const index = cues.length;
    const cueId = stableCueKey(id, index);

    const cue = {
      id: id && id.length > 0 ? id : null,
      index,
      cueId,
      start,
      end,
      startSec,
      endSec,
      settings,
      text,
    };

    seenFirstCue = true;
    cues.push(cue);
    blocks.push({ kind: 'cue', cueId, index, cue });
  }

  return {
    header: headerLine,
    headerMeta,
    headerNotes,
    blocks,
    cues,
  };
}

function formatCueBlock(cue) {
  const start = normalizeVttTimestamp(cue.start);
  const end = normalizeVttTimestamp(cue.end);
  const settings = String(cue.settings ?? '').trim();
  const timing = settings ? `${start} --> ${end} ${settings}` : `${start} --> ${end}`;
  const out = [];
  if (typeof cue.id === 'string' && cue.id.trim().length > 0) {
    out.push(cue.id.trim());
  }
  out.push(timing);
  const text = normalizeLineEndings(String(cue.text ?? ''));
  if (text.length > 0) out.push(text);
  return out.join('\n');
}

/**
 * Deterministic WebVTT serializer preserving header notes, STYLE/REGION/NOTE blocks,
 * cue IDs, canonical `HH:MM:SS.mmm --> HH:MM:SS.mmm` timestamps, cue settings, and multi-line text.
 */
export function serializeVtt(doc) {
  if (!doc || typeof doc !== 'object') fail('serializeVtt requires a parsed VTT document object');
  const header = typeof doc.header === 'string' && /^WEBVTT(?:[ \t].*)?$/.test(doc.header.trim())
    ? doc.header.trim()
    : 'WEBVTT';
  const headerMeta = Array.isArray(doc.headerMeta) ? doc.headerMeta.map((l) => String(l)) : [];
  const headBlock = [header, ...headerMeta].join('\n');

  const parts = [headBlock];

  if (Array.isArray(doc.blocks) && doc.blocks.length > 0) {
    const cueList = Array.isArray(doc.cues) ? doc.cues : [];
    let cueCursor = 0;
    for (const block of doc.blocks) {
      if (!block) continue;
      if (block.kind === 'cue') {
        const cue = block.cue ?? cueList[cueCursor];
        cueCursor += 1;
        if (cue) parts.push(formatCueBlock(cue));
      } else if (typeof block.raw === 'string' && block.raw.trim().length > 0) {
        parts.push(normalizeLineEndings(block.raw).trimEnd());
      }
    }
    // Emit any additional cues appended outside `blocks`
    while (cueCursor < cueList.length) {
      parts.push(formatCueBlock(cueList[cueCursor]));
      cueCursor += 1;
    }
  } else {
    const notes = Array.isArray(doc.headerNotes) ? doc.headerNotes : [];
    for (const note of notes) {
      const text = normalizeLineEndings(String(note ?? '')).trim();
      if (!text) continue;
      parts.push(/^NOTE(?:\s|$)/.test(text) ? text : `NOTE\n${text}`);
    }
    const cues = Array.isArray(doc.cues) ? doc.cues : [];
    for (const cue of cues) {
      parts.push(formatCueBlock(cue));
    }
  }

  return `${parts.join('\n\n')}\n`;
}

/**
 * Builds a cue-level fingerprint state snapshot for a parsed VTT document or raw VTT text.
 */
export function createCaptionsState(docOrVttText) {
  const doc = typeof docOrVttText === 'string' ? parseVtt(docOrVttText) : docOrVttText;
  const cues = {};
  for (const cue of doc?.cues ?? []) {
    cues[cue.cueId] = buildCueStateRecord(cue);
  }
  return {
    version: 1,
    cues,
  };
}

function extractFileState(state, vttKey) {
  if (!state || typeof state !== 'object') return null;
  if (state.files && typeof state.files === 'object') {
    if (vttKey && state.files[vttKey]) return state.files[vttKey];
    const keys = Object.keys(state.files);
    if (keys.length === 1) return state.files[keys[0]];
    return null;
  }
  if (state.cues && typeof state.cues === 'object') return state;
  return null;
}

function findSavedRecord(priorCues, existingCue) {
  if (!priorCues || typeof priorCues !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(priorCues, existingCue.cueId)) {
    return priorCues[existingCue.cueId];
  }
  if (existingCue.id && Object.prototype.hasOwnProperty.call(priorCues, existingCue.id)) {
    return priorCues[existingCue.id];
  }
  const idxKey = `index:${existingCue.index}`;
  if (Object.prototype.hasOwnProperty.call(priorCues, idxKey)) {
    return priorCues[idxKey];
  }
  return null;
}

function diffCueFields(existingCue, proposedCue) {
  const changed = [];
  if (normalizeLineEndings(existingCue.text) !== normalizeLineEndings(proposedCue.text)) {
    changed.push('text');
  }
  if (existingCue.start !== proposedCue.start || existingCue.end !== proposedCue.end) {
    changed.push('timing');
  }
  if ((existingCue.settings ?? '') !== (proposedCue.settings ?? '')) {
    changed.push('settings');
  }
  return changed;
}

/**
 * Cue-level guarded WebVTT patcher.
 * - Detects existing cues edited by a human since the last persisted SHA-256 fingerprint (`humanModifiedCueIds`).
 * - In `'safe'` mode (default), updates untouched cues cleanly, preserves human-edited cues untouched,
 *   retains their original baseline fingerprint so future safe patches remain guarded, and returns
 *   structured `conflicts: Array<{ cueId, humanText, proposedText, start, end, ... }>`.
 * - In `'force'` mode, applies incoming changes and updates baseline fingerprints.
 */
export function patchVttWithGuard({
  existingVtt = '',
  state = null,
  incomingCues = [],
  mode = 'safe',
  header,
  headerNotes,
  allowDelete = false,
  vttKey,
} = {}) {
  if (mode !== 'safe' && mode !== 'force') {
    fail(`Unsupported captions patch mode "${mode}" (expected "safe" or "force")`);
  }
  if (!Array.isArray(incomingCues)) {
    fail('incomingCues must be an array');
  }

  const hasExisting = typeof existingVtt === 'string' && existingVtt.trim().length > 0;
  const existingDoc = hasExisting
    ? parseVtt(existingVtt)
    : {
        header: typeof header === 'string' && header.trim() ? header.trim() : 'WEBVTT',
        headerMeta: [],
        headerNotes: Array.isArray(headerNotes) ? headerNotes.map(String) : [],
        blocks: Array.isArray(headerNotes)
          ? headerNotes
              .map((n) => normalizeLineEndings(String(n ?? '')).trim())
              .filter(Boolean)
              .map((n) => ({ kind: 'note', raw: /^NOTE(?:\s|$)/.test(n) ? n : `NOTE\n${n}` }))
          : [],
        cues: [],
      };

  const priorState = extractFileState(state, vttKey);
  const priorCues = priorState?.cues ?? null;

  // Step 1: Identify every existing cue modified by a human since last baseline fingerprint.
  const humanModifiedSet = new Set();
  const humanModifiedCueIds = [];
  const savedByExistingIndex = new Map();

  for (const ex of existingDoc.cues) {
    const saved = findSavedRecord(priorCues, ex);
    savedByExistingIndex.set(ex.index, saved);
    const currentFp = computeCueFingerprint(ex);
    const isHumanModified = !saved || saved.fingerprint !== currentFp;
    if (isHumanModified) {
      humanModifiedSet.add(ex.cueId);
      humanModifiedCueIds.push(ex.cueId);
    }
  }

  // Step 2: Match incoming cues to existing cues by explicit ID, explicit index, exact timing,
  // or full-list positional fallback (when incomingCues is an unkeyed full script sync).
  const existingByKey = new Map();
  const existingByTiming = new Map();
  for (const ex of existingDoc.cues) {
    existingByKey.set(ex.cueId, ex);
    if (ex.id) existingByKey.set(ex.id, ex);
    const timingKey = `${ex.start}|${ex.end}`;
    if (!existingByTiming.has(timingKey)) existingByTiming.set(timingKey, []);
    existingByTiming.get(timingKey).push(ex);
  }

  const isPurePositionalFullSync =
    existingDoc.cues.length > 0 &&
    incomingCues.length >= existingDoc.cues.length &&
    incomingCues.every(
      (c) =>
        c &&
        typeof c === 'object' &&
        !(typeof c.cueId === 'string' && c.cueId.trim()) &&
        !(typeof c.id === 'string' && c.id.trim()) &&
        !(Number.isInteger(c.index) && c.index >= 0),
    );

  const matchedByExistingIndex = new Map();
  const unmatchedIncoming = [];

  // Pass 2a: Explicit ID / cueId, explicit index, or exact timing match.
  for (let i = 0; i < incomingCues.length; i++) {
    const raw = incomingCues[i];
    if (!raw || typeof raw !== 'object') {
      fail(`incomingCues[${i}] must be an object`);
    }
    const explicitKey = typeof raw.cueId === 'string' && raw.cueId.trim()
      ? raw.cueId.trim()
      : typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim()
        : null;
    const explicitIndex = Number.isInteger(raw.index) && raw.index >= 0 ? raw.index : null;

    let target = null;
    if (explicitKey !== null) {
      if (existingByKey.has(explicitKey)) target = existingByKey.get(explicitKey);
    } else if (explicitIndex !== null) {
      if (explicitIndex < existingDoc.cues.length) target = existingDoc.cues[explicitIndex];
    } else if (raw.start !== undefined && raw.end !== undefined) {
      const tKey = `${normalizeVttTimestamp(raw.start)}|${normalizeVttTimestamp(raw.end)}`;
      const candidates = existingByTiming.get(tKey) ?? [];
      target = candidates.find((ex) => !matchedByExistingIndex.has(ex.index)) ?? null;
    }

    if (target) {
      matchedByExistingIndex.set(target.index, raw);
    } else {
      unmatchedIncoming.push({ raw, pos: i, hasExplicitTarget: explicitKey !== null || explicitIndex !== null });
    }
  }

  // Pass 2b: Positional fallback only for unkeyed full-list syncs (e.g. human retimed bare cue #7).
  const additions = [];
  for (const item of unmatchedIncoming) {
    if (
      isPurePositionalFullSync &&
      !item.hasExplicitTarget &&
      item.pos < existingDoc.cues.length &&
      !matchedByExistingIndex.has(item.pos)
    ) {
      matchedByExistingIndex.set(item.pos, item.raw);
    } else {
      additions.push({ raw: item.raw, pos: item.pos });
    }
  }

  // Step 3: Build updated cues & blocks while honoring guard semantics.
  const nextCues = [];
  const nextStateCues = {};
  const conflicts = [];
  const appliedCueIds = [];
  const addedCueIds = [];
  const preservedHumanCueIds = [];
  const unchangedCueIds = [];
  const removedExistingIndices = new Set();
  const updatedCueByExistingIndex = new Map();

  for (const ex of existingDoc.cues) {
    const saved = savedByExistingIndex.get(ex.index);
    const isHumanModified = humanModifiedSet.has(ex.cueId);
    const incoming = matchedByExistingIndex.get(ex.index);

    if (!incoming) {
      if (allowDelete) {
        if (mode === 'safe' && isHumanModified) {
          updatedCueByExistingIndex.set(ex.index, ex);
          preservedHumanCueIds.push(ex.cueId);
          if (saved) nextStateCues[ex.cueId] = { ...saved };
          conflicts.push({
            cueId: ex.cueId,
            humanText: ex.text,
            proposedText: null,
            start: ex.start,
            end: ex.end,
            humanStart: ex.start,
            humanEnd: ex.end,
            proposedStart: null,
            proposedEnd: null,
            changedFields: ['delete'],
            reason: saved ? 'human_modified_delete_blocked' : 'untracked_existing_cue_delete_blocked',
          });
        } else {
          removedExistingIndices.add(ex.index);
        }
      } else {
        updatedCueByExistingIndex.set(ex.index, ex);
        unchangedCueIds.push(ex.cueId);
        if (isHumanModified) {
          if (saved) nextStateCues[ex.cueId] = { ...saved };
        } else {
          nextStateCues[ex.cueId] = buildCueStateRecord(ex);
        }
      }
      continue;
    }

    const start = incoming.start !== undefined ? normalizeVttTimestamp(incoming.start) : ex.start;
    const end = incoming.end !== undefined ? normalizeVttTimestamp(incoming.end) : ex.end;
    const startSec = parseVttTimestamp(start);
    const endSec = parseVttTimestamp(end);
    if (endSec < startSec) {
      fail(`Incoming cue "${ex.cueId}" end (${end}) precedes start (${start})`);
    }
    const settings = incoming.settings !== undefined ? String(incoming.settings ?? '').trim() : ex.settings;
    const text = incoming.text !== undefined ? normalizeLineEndings(String(incoming.text ?? '')) : ex.text;
    const nextId = incoming.id !== undefined
      ? (typeof incoming.id === 'string' && incoming.id.trim() ? incoming.id.trim() : null)
      : ex.id;

    const proposedCue = {
      id: nextId,
      index: ex.index,
      cueId: stableCueKey(nextId, ex.index),
      start,
      end,
      startSec,
      endSec,
      settings,
      text,
    };

    const existingFp = computeCueFingerprint(ex);
    const proposedFp = computeCueFingerprint(proposedCue);

    if (existingFp === proposedFp) {
      updatedCueByExistingIndex.set(ex.index, ex);
      unchangedCueIds.push(ex.cueId);
      if (isHumanModified && mode === 'safe') {
        if (saved) nextStateCues[ex.cueId] = { ...saved };
      } else {
        nextStateCues[ex.cueId] = buildCueStateRecord(ex);
      }
      continue;
    }

    if (mode === 'safe' && isHumanModified) {
      // Preserve human-edited cue untouched & keep original baseline fingerprint so future safe runs still guard it.
      updatedCueByExistingIndex.set(ex.index, ex);
      preservedHumanCueIds.push(ex.cueId);
      if (saved) nextStateCues[ex.cueId] = { ...saved };
      conflicts.push({
        cueId: ex.cueId,
        humanText: ex.text,
        proposedText: proposedCue.text,
        start: ex.start,
        end: ex.end,
        humanStart: ex.start,
        humanEnd: ex.end,
        proposedStart: proposedCue.start,
        proposedEnd: proposedCue.end,
        changedFields: diffCueFields(ex, proposedCue),
        reason: saved ? 'human_modified_since_baseline' : 'untracked_existing_cue',
      });
    } else {
      updatedCueByExistingIndex.set(ex.index, proposedCue);
      appliedCueIds.push(proposedCue.cueId);
      nextStateCues[proposedCue.cueId] = buildCueStateRecord(proposedCue);
    }
  }

  // Reconstruct ordered blocks & cues preserving non-cue blocks (NOTE/STYLE/REGION).
  const nextBlocks = [];
  const finalStateCues = {};
  for (const block of existingDoc.blocks) {
    if (block.kind !== 'cue') {
      nextBlocks.push(block);
      continue;
    }
    if (removedExistingIndices.has(block.index)) continue;
    const cue = updatedCueByExistingIndex.get(block.index);
    if (!cue) continue;
    const prevKey = cue.cueId;
    const reindexed = {
      ...cue,
      index: nextCues.length,
      cueId: stableCueKey(cue.id, nextCues.length),
    };
    nextCues.push(reindexed);
    nextBlocks.push({ kind: 'cue', cueId: reindexed.cueId, index: reindexed.index, cue: reindexed });
    const stateRecord = nextStateCues[prevKey];
    if (stateRecord) {
      finalStateCues[reindexed.cueId] = {
        ...stateRecord,
        cueId: reindexed.cueId,
        index: reindexed.index,
      };
    }
  }

  // Append brand-new incoming cues.
  for (const { raw, pos } of additions) {
    if (raw.start === undefined || raw.end === undefined) {
      fail(`New incomingCues[${pos}] requires both start and end timestamps`);
    }
    const start = normalizeVttTimestamp(raw.start);
    const end = normalizeVttTimestamp(raw.end);
    const startSec = parseVttTimestamp(start);
    const endSec = parseVttTimestamp(end);
    if (endSec < startSec) {
      fail(`New incomingCues[${pos}] end (${end}) precedes start (${start})`);
    }
    const id = typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim()
      : typeof raw.cueId === 'string' && raw.cueId.trim() && !raw.cueId.startsWith('index:')
        ? raw.cueId.trim()
        : null;
    const index = nextCues.length;
    const cueId = stableCueKey(id, index);
    const addedCue = {
      id,
      index,
      cueId,
      start,
      end,
      startSec,
      endSec,
      settings: String(raw.settings ?? '').trim(),
      text: normalizeLineEndings(String(raw.text ?? '')),
    };
    nextCues.push(addedCue);
    nextBlocks.push({ kind: 'cue', cueId, index, cue: addedCue });
    addedCueIds.push(cueId);
    finalStateCues[cueId] = buildCueStateRecord(addedCue);
  }

  const nextDoc = {
    header: existingDoc.header,
    headerMeta: [...existingDoc.headerMeta],
    headerNotes: [...existingDoc.headerNotes],
    blocks: nextBlocks,
    cues: nextCues,
  };

  const vtt = serializeVtt(nextDoc);

  return {
    vtt,
    doc: nextDoc,
    mode,
    humanModifiedCueIds,
    conflicts,
    appliedCueIds,
    addedCueIds,
    preservedHumanCueIds,
    unchangedCueIds,
    nextState: {
      version: 1,
      cues: finalStateCues,
    },
  };
}

async function writeFileAtomic(filePath, content) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = join(dirname(filePath), `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function loadCaptionsStateFile(statePath) {
  try {
    const raw = await readFile(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
    return { version: 1, files: {} };
  } catch (error) {
    if (error?.code === 'ENOENT') return { version: 1, files: {} };
    fail(`Failed to read captions state file (${statePath}): ${error?.message ?? error}`, 'invalid_state', 400);
  }
}

export async function saveCaptionsStateFile(statePath, store) {
  const payload = JSON.stringify(store, null, 2) + '\n';
  await writeFileAtomic(statePath, payload);
}

/**
 * Reads an existing `.vtt` file + `.film/captions-state.json`, applies cue-level guarded patching,
 * and atomically writes both files unless `dryRun` is true.
 */
export async function patchVttFileWithGuard({
  vttPath,
  statePath,
  vttKey = 'captions.vtt',
  incomingCues,
  mode = 'safe',
  dryRun = false,
  header,
  headerNotes,
  allowDelete = false,
}) {
  let existingVtt = '';
  let existed = false;
  try {
    existingVtt = await readFile(vttPath, 'utf8');
    existed = true;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }

  const store = await loadCaptionsStateFile(statePath);
  const filesMap = store.files && typeof store.files === 'object' ? { ...store.files } : {};
  const priorFileState = filesMap[vttKey] ?? null;

  const patched = patchVttWithGuard({
    existingVtt,
    state: priorFileState,
    incomingCues,
    mode,
    header,
    headerNotes,
    allowDelete,
    vttKey,
  });

  const nextStore = {
    version: 1,
    files: {
      ...filesMap,
      [vttKey]: {
        updatedAt: new Date().toISOString(),
        cues: patched.nextState.cues,
      },
    },
  };

  if (!dryRun) {
    await writeFileAtomic(vttPath, patched.vtt);
    await saveCaptionsStateFile(statePath, nextStore);
  }

  return {
    ...patched,
    existed,
    dryRun: Boolean(dryRun),
    vttPath,
    statePath,
    vttKey,
  };
}
