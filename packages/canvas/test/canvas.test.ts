import assert from 'node:assert/strict';
import test from 'node:test';
import {
  autoLayoutCanvas,
  buildProductionManifestFromCanvas,
  buildVideoHandoffSummary,
  collectReviseNotes,
  computeCanvasNodeChangeImpact,
  computeFourGateSummary,
  computeGate1Budget,
  extractAnimaticFrames,
  extractOrderedMediaForVideo,
  formatReviseNotesPrompt,
  getNodePanelJumpTargets,
  getUpstreamContext,
} from '../src/contract/graph.ts';
import { applyCanvasPatch, resolveNodeProposal, setNodesLocked } from '../src/contract/patch.ts';
import { createTemplateDocument } from '../src/contract/templates.ts';
import { normalizeCanvas, stripCanvasAliasPrefix, toJsonCanvasString } from '../src/contract/types.ts';

test('JSON Canvas 1.0 roundtrip preserves standard nodes, edges and x-pi metadata', () => {
  const doc = createTemplateDocument('storyboard', 'Demo Film');
  const serialized = toJsonCanvasString(doc);
  const parsed = normalizeCanvas(JSON.parse(serialized));
  assert.equal(parsed.nodes.length, doc.nodes.length);
  assert.equal(parsed.edges.length, doc.edges.length);
  const locked = parsed.nodes.find((n) => n.id === 'sb-character');
  assert.equal(locked?.['x-pi']?.locked, true);
});

test('Agent patch never silently overwrites human-locked nodes and marks downstream stale', () => {
  const doc = createTemplateDocument('storyboard');
  const res = applyCanvasPatch(
    doc,
    {
      note: 'Refine character and shot 1',
      upsertNodes: [
        { id: 'sb-character', type: 'text', text: 'AI tried to overwrite locked character' },
        { id: 'sb-shot-1', type: 'text', text: 'Updated shot 1 description' },
      ],
    },
    'agent',
  );

  // Locked character node must preserve original text and attach a reviewable proposal
  assert.deepEqual(res.conflictedLockedNodes, ['sb-character']);
  const charNode = res.document.nodes.find((n) => n.id === 'sb-character');
  assert.ok(charNode && charNode.type === 'text');
  assert.ok(charNode.text.includes('角色与画风设定'));
  assert.equal(charNode['x-pi']?.proposal?.kind, 'update');
  assert.equal(charNode['x-pi']?.proposal?.nextText, 'AI tried to overwrite locked character');

  // Unlocked shot 1 is updated, and its downstream assembly node is marked stale
  assert.deepEqual(res.updatedNodes, ['sb-shot-1']);
  assert.ok(res.staleDownstreamNodes.includes('sb-assembly'));
  const assembly = res.document.nodes.find((n) => n.id === 'sb-assembly');
  assert.equal(assembly?.['x-pi']?.runState, 'stale');

  // Human can fork the proposal into a side-by-side comparison card without touching locked original
  const forked = resolveNodeProposal(res.document, 'sb-character', 'fork');
  assert.ok(forked.forkedNodeId);
  const originalAfter = forked.document.nodes.find((n) => n.id === 'sb-character');
  assert.equal(originalAfter?.['x-pi']?.proposal, undefined);
  assert.ok(originalAfter && originalAfter.type === 'text' && originalAfter.text.includes('角色与画风设定'));
  const alt = forked.document.nodes.find((n) => n.id === forked.forkedNodeId);
  assert.ok(alt && alt.type === 'text' && alt.text === 'AI tried to overwrite locked character');
});

test('getUpstreamContext traverses incoming reference/flow edges for Agent rerun', () => {
  const doc = createTemplateDocument('storyboard');
  const upstream = getUpstreamContext(doc, 'sb-shot-1');
  const ids = upstream.map((u) => u.nodeId).sort();
  assert.deepEqual(ids, ['sb-character', 'sb-script']);
  assert.ok(upstream.every((u) => u.locked === true));
});

test('autoLayoutCanvas arranges unlocked nodes without moving locked nodes', () => {
  const base = createTemplateDocument('research');
  const lockedNode = base.nodes.find((n) => n.id === 'res-problem')!;
  const origX = lockedNode.x;
  const origY = lockedNode.y;
  const laid = autoLayoutCanvas(base, { direction: 'LR', respectLocked: true });
  const afterLocked = laid.document.nodes.find((n) => n.id === 'res-problem')!;
  assert.equal(afterLocked.x, origX);
  assert.equal(afterLocked.y, origY);
  assert.ok(!laid.movedIds.includes('res-problem'));
});

test('extractOrderedMediaForVideo follows flow edges for pi-video handoff', () => {
  let doc = createTemplateDocument('blank');
  doc = applyCanvasPatch(
    doc,
    {
      upsertNodes: [
        { id: 'v2', type: 'file', file: 'canvases/shot2.mp4', x: 100, y: 0, width: 240, height: 180 },
        { id: 'v1', type: 'file', file: 'canvases/shot1.mp4', x: 500, y: 0, width: 240, height: 180 },
        { id: 'bgm', type: 'file', file: 'canvases/bgm.mp3', x: 700, y: 0, width: 240, height: 120 },
      ],
      upsertEdges: [
        { id: 'e1', fromNode: 'v1', toNode: 'v2', 'x-pi': { semantic: 'flow' } },
      ],
    },
    'human',
  ).document;
  doc = setNodesLocked(doc, ['v1'], true);
  const media = extractOrderedMediaForVideo(doc);
  assert.deepEqual(media.map((m) => m.nodeId), ['v1', 'v2', 'bgm']);
});

test('Four-Gate gateReview metadata roundtrips cleanly and survives partial agent patches', () => {
  let doc = createTemplateDocument('storyboard', 'Four-Gate Check');
  doc = applyCanvasPatch(
    doc,
    {
      upsertNodes: [
        {
          id: 'sb-shot-2',
          type: 'text',
          'x-pi': {
            gate: 2,
            gateReview: {
              status: 'revise',
              note: 'Center focal subject in 9:16 safe zone',
              durationSec: 4.5,
              caption: 'Shot 02 updated voiceover line.',
              audioRef: 'canvases/shot2-vo.mp3',
            },
          },
        },
      ],
    },
    'human',
  ).document;

  // Partial agent update to text preserves human gateReview fields
  const afterAgent = applyCanvasPatch(
    doc,
    {
      note: 'Refine text',
      upsertNodes: [{ id: 'sb-shot-2', type: 'text', text: '### Shot 02 · Refined' }],
    },
    'agent',
  ).document;

  const parsed = normalizeCanvas(JSON.parse(toJsonCanvasString(afterAgent)));
  const shot2 = parsed.nodes.find((n) => n.id === 'sb-shot-2');
  assert.equal(shot2?.['x-pi']?.gate, 2);
  assert.deepEqual(shot2?.['x-pi']?.gateReview, {
    status: 'revise',
    note: 'Center focal subject in 9:16 safe zone',
    durationSec: 4.5,
    caption: 'Shot 02 updated voiceover line.',
    audioRef: 'canvases/shot2-vo.mp3',
  });
});

test('Gate 1 budget detects >150 lines or >6 KB without blocking', () => {
  const doc = createTemplateDocument('storyboard');
  const under = computeGate1Budget(doc);
  assert.equal(under.exceeded, false);
  assert.ok(under.lines > 0 && under.lines <= 150);

  const manyLines = Array.from({ length: 155 }, (_, i) => `Line ${i + 1}: beat detail`).join('\n');
  const overLinesDoc = applyCanvasPatch(
    doc,
    { upsertNodes: [{ id: 'sb-script', type: 'text', text: manyLines }] },
    'human',
  ).document;
  const overLines = computeGate1Budget(overLinesDoc);
  assert.equal(overLines.exceeded, true);
  assert.equal(overLines.lines, 155);

  const overBytesDoc = applyCanvasPatch(
    doc,
    { upsertNodes: [{ id: 'sb-script', type: 'text', text: 'A'.repeat(7000) }] },
    'human',
  ).document;
  const overBytes = computeGate1Budget(overBytesDoc);
  assert.equal(overBytes.exceeded, true);
  assert.ok(overBytes.bytes > 6144);
});

test('Four-Gate summary, revise note collector, Animatic flow order, and Gate 4 structured handoff', () => {
  let doc = createTemplateDocument('storyboard', 'Studio Demo');
  doc = applyCanvasPatch(
    doc,
    {
      upsertNodes: [
        { id: 'sb-shot-1', type: 'text', 'x-pi': { gate: 2, gateReview: { status: 'pass', durationSec: 2.5 } } },
        {
          id: 'sb-shot-2',
          type: 'text',
          'x-pi': { gate: 2, gateReview: { status: 'revise', note: 'Slow down camera push', durationSec: 4 } },
        },
        { id: 'sb-shot-3', type: 'text', 'x-pi': { gate: 2, gateReview: { status: 'pending', durationSec: 3.5 } } },
      ],
    },
    'human',
  ).document;

  const summary = computeFourGateSummary(doc);
  assert.equal(summary.hasStoryboardGates, true);
  assert.equal(summary.gates[2].pass, 1);
  assert.equal(summary.gates[2].revise, 1);
  assert.equal(summary.gates[2].pending, 1);
  assert.equal(summary.totalRevise, 1);

  const frames = extractAnimaticFrames(doc);
  assert.deepEqual(
    frames.map((f) => f.nodeId),
    ['sb-shot-1', 'sb-shot-2', 'sb-shot-3'],
  );
  assert.equal(frames[0]!.durationSec, 2.5);

  const reviseItems = collectReviseNotes(doc);
  assert.equal(reviseItems.length, 1);
  assert.equal(reviseItems[0]!.nodeId, 'sb-shot-2');
  assert.equal(reviseItems[0]!.note, 'Slow down camera push');
  assert.ok(reviseItems[0]!.upstreamIds.includes('sb-script'));
  assert.ok(reviseItems[0]!.upstreamIds.includes('sb-character'));

  const prompt = formatReviseNotesPrompt('Studio Demo', 'c-demo', reviseItems, 'en');
  assert.match(prompt, /sb-shot-2/);
  assert.match(prompt, /Slow down camera push/);
  assert.match(prompt, /sb-script/);

  const handoff = buildVideoHandoffSummary(doc, {
    title: 'Studio Demo',
    canvasId: 'c-demo',
    safeZoneCheckedIds: new Set(['sb-shot-1']),
    locale: 'en',
  });
  assert.equal(handoff.shots.length, 3);
  assert.equal(handoff.totalDurationSec, 10);
  assert.equal(handoff.shots[0]!.safeZoneChecked, true);
  assert.equal(handoff.shots[1]!.reviewStatus, 'revise');
  assert.match(handoff.prompt, /```json/);
  assert.match(handoff.prompt, /"totalDurationSec": 10/);

  assert.equal(stripCanvasAliasPrefix('canvas:c-1234abcd'), 'c-1234abcd');
  assert.equal(stripCanvasAliasPrefix('c-1234abcd'), 'c-1234abcd');
});

test('x-pi production link fields roundtrip, derive cross-plugin jump targets, and compute incremental change impact', () => {
  const base = createTemplateDocument('blank', '4-Plugin Linked Board');
  const patched = applyCanvasPatch(
    base,
    {
      upsertNodes: [
        {
          id: 'script-card',
          type: 'text',
          x: 0,
          y: 0,
          width: 280,
          height: 160,
          text: '[line:L01] Opening hook line',
          'x-pi': {
            title: 'Script Beat',
            role: 'script',
            docRef: 'doc:script-ep1',
            lineIds: ['L01'],
          },
        },
        {
          id: 'shot-card-1',
          type: 'text',
          x: 340,
          y: 0,
          width: 300,
          height: 180,
          text: 'Wide shot of the stage',
          'x-pi': {
            title: 'Shot 01',
            role: 'shot',
            gate: 2,
            shotId: 'shot-01',
            sceneId: 'scene-opening',
            scene3dPath: 'scenes/opening.pi3d',
            docRef: 'docs/script.md',
            lineIds: ['L01'],
            cameraId: 'cam-wide',
            gateReview: { status: 'pending', durationSec: 4, audioRef: 'audio/L01.mp3' },
          },
        },
        {
          id: 'shot-card-2',
          type: 'text',
          x: 700,
          y: 0,
          width: 300,
          height: 180,
          text: 'Locked closing shot',
          'x-pi': {
            title: 'Shot 02',
            role: 'shot',
            gate: 2,
            locked: true,
            shotId: 'shot-02',
            sceneId: 'scene-opening',
            scene3dPath: 'scenes/opening.pi3d',
            lineIds: ['L01'],
            cameraId: 'cam-close',
          },
        },
      ],
    },
    'human',
  );

  // Roundtrip JSON Canvas serialization preserves all 6 production link fields
  const parsed = normalizeCanvas(JSON.parse(toJsonCanvasString(patched.document)));
  const s1 = parsed.nodes.find((n) => n.id === 'shot-card-1')!;
  assert.equal(s1['x-pi']?.shotId, 'shot-01');
  assert.equal(s1['x-pi']?.sceneId, 'scene-opening');
  assert.equal(s1['x-pi']?.scene3dPath, 'scenes/opening.pi3d');
  assert.equal(s1['x-pi']?.docRef, 'docs/script.md');
  assert.deepEqual(s1['x-pi']?.lineIds, ['L01']);
  assert.equal(s1['x-pi']?.cameraId, 'cam-wide');

  // Cross-plugin jump targets cover 3D, Docs, and Video panels
  const jumps = getNodePanelJumpTargets(s1);
  assert.ok(jumps.some((j) => j.plugin === '3d' && j.kind === 'editor' && j.contentId === 'scene3d:scenes/opening.pi3d'));
  assert.ok(jumps.some((j) => j.plugin === 'docs' && j.kind === 'editor' && j.contentId === 'doc:docs/script.md'));
  assert.ok(jumps.some((j) => j.plugin === 'video' && j.kind === 'workspace' && j.contentId === 'video:shot-01'));

  // Synthesized manifest + computeChangeImpact when script-card changes
  const manifest = buildProductionManifestFromCanvas(parsed);
  assert.equal(manifest.shots.length, 2);
  assert.equal(manifest.scenes.length, 1);

  const impact = computeCanvasNodeChangeImpact(parsed, ['script-card']);
  assert.deepEqual(impact.affectedLineIds, ['L01']);
  assert.deepEqual(impact.affectedShotIds, ['shot-01']);
  assert.deepEqual(impact.affectedSceneIds, ['scene-opening']);
  assert.equal(impact.humanLockedSkipped.some((s) => s.kind === 'shot' && s.id === 'shot-02'), true);

  // applyCanvasPatch also surfaces productionImpact
  const editShot1 = applyCanvasPatch(
    parsed,
    { upsertNodes: [{ id: 'shot-card-1', type: 'text', text: 'Tighter framing' }] },
    'human',
  );
  assert.deepEqual(editShot1.productionImpact?.affectedShotIds, ['shot-01']);
  assert.deepEqual(editShot1.productionImpact?.affectedSceneIds, ['scene-opening']);
});
