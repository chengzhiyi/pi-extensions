import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ANIMATION_CONTRACT_VERSION,
  evaluateCharacterAnimationAt,
  validateSceneAnimation,
  type EvaluatedAnimationFrame,
} from '../src/contract/animation.ts';
import {
  createInvalidAnimationFixture,
  createNeutralBipedContactScene,
} from '../src/contract/animation-samples.ts';
import { buildWorldInspectionReport } from '../src/contract/inspect.ts';
import { computeWorldPoses, vec3Dist } from '../src/contract/rig.ts';
import { evaluateSceneAt } from '../src/contract/timeline.ts';
import { createStarterScene, normalizeScene, normalizeSceneWithDiagnostics } from '../src/contract/types.ts';

function maxJointPositionDeltaMm(a: EvaluatedAnimationFrame, b: EvaluatedAnimationFrame, rigId: string): number {
  const rigA = a.rigs[rigId];
  const rigB = b.rigs[rigId];
  assert.ok(rigA && rigB, `Missing evaluated rig "${rigId}"`);
  let maxMm = 0;
  for (const [jointId, poseA] of Object.entries(rigA.joints)) {
    const poseB = rigB.joints[jointId];
    assert.ok(poseB, `Missing joint "${jointId}" in comparison frame`);
    const mm = vec3Dist(poseA.worldPositionM, poseB.worldPositionM) * 1000;
    if (mm > maxMm) maxMm = mm;
  }
  return maxMm;
}

test('two neutral biped proportions round-trip through JSON serialization with traceable keyframe -> ik -> contact stages and zero bone stretch', () => {
  for (const proportion of ['compact', 'tall'] as const) {
    const original = createNeutralBipedContactScene({ proportion });
    const serialized = JSON.stringify(original);
    const reloaded = normalizeScene(JSON.parse(serialized));

    assert.equal(reloaded.schema, 'pi3d/v1');
    assert.equal(reloaded.animation?.version, ANIMATION_CONTRACT_VERSION);
    assert.equal(reloaded.animation?.timebase.fps, 25);

    const validation = validateSceneAnimation(reloaded);
    assert.equal(validation.ok, true, `Expected valid ${proportion} scene, errors: ${JSON.stringify(validation.errors)}`);
    assert.equal(validation.capabilityGaps.length, 0);

    const rigId = reloaded.animation!.rigs[0]!.id;

    // 1. Inactive phase (t = 0.2s, frame 5): keyframe only, IK weight 0, contact inactive
    const fInactive = evaluateCharacterAnimationAt(reloaded, { frameIndex: 5, fps: 25, traceStages: true });
    assert.equal(fInactive.ok, true);
    const rigInactive = fInactive.rigs[rigId]!;
    assert.ok(rigInactive.stageTraces?.keyframe && rigInactive.stageTraces?.ik && rigInactive.stageTraces?.contact);
    assert.equal(rigInactive.contacts[0]!.phase, 'inactive');
    assert.equal(rigInactive.contacts[0]!.engaged, false);
    assert.ok(rigInactive.maxBoneLengthDriftM < 1e-5, `Bone length drifted in inactive phase: ${rigInactive.maxBoneLengthDriftM}`);

    // 2. Contact hold phase (t = 1.6s, frame 40): IK actively pulls wrist onto target with < 1 mm error and zero bone stretch
    const fContact = evaluateCharacterAnimationAt(reloaded, { frameIndex: 40, fps: 25, traceStages: true });
    assert.equal(fContact.ok, true);
    const rigContact = fContact.rigs[rigId]!;
    const traceKfWrist = rigContact.stageTraces!.keyframe.joints.wrist_r!.worldPositionM;
    const traceIkWrist = rigContact.stageTraces!.ik.joints.wrist_r!.worldPositionM;
    const traceContactWrist = rigContact.stageTraces!.contact.joints.wrist_r!.worldPositionM;
    const ikTrace = rigContact.ikTraces[0]!;
    const contactState = rigContact.contacts[0]!;

    assert.equal(ikTrace.active, true);
    assert.equal(ikTrace.degraded, false);
    assert.equal(ikTrace.reachClamped, false, `Target should be reachable for ${proportion} proportion`);
    assert.ok(vec3Dist(traceKfWrist, traceIkWrist) > 0.02, `IK stage must visibly refine wrist pose for ${proportion}`);
    assert.ok(vec3Dist(traceIkWrist, traceContactWrist) < 1e-6, 'Contact stage must preserve solved IK wrist pose');
    assert.equal(contactState.phase, 'contact');
    assert.equal(contactState.engaged, true);
    assert.ok((contactState.distanceM ?? Infinity) < 0.001, `Wrist contact error must be < 1 mm for ${proportion}, got ${(contactState.distanceM ?? 0) * 1000} mm`);
    assert.ok(rigContact.maxBoneLengthDriftM < 1e-5, `Bone lengths must stay rigid (< 0.01 mm drift) for ${proportion}, got ${rigContact.maxBoneLengthDriftM * 1000} mm`);

    // 3. Scene timeline evaluator + world inspection consume the exact same joint poses (headless <-> scene parity)
    const sceneFrame = evaluateSceneAt(reloaded, 40 / 25);
    const worldPoses = computeWorldPoses(reloaded.objects, sceneFrame.objects);
    const wristObjId = reloaded.animation!.rigs[0]!.joints.find((j) => j.id === 'wrist_r')!.sceneObjectId!;
    const sceneWristWorld = worldPoses.get(wristObjId)!.position;
    const parityMm = vec3Dist(sceneWristWorld, traceContactWrist) * 1000;
    assert.ok(parityMm < 0.5, `evaluateSceneAt wrist world position must match animation evaluator (< 0.5 mm), got ${parityMm} mm`);

    const inspection = buildWorldInspectionReport(reloaded, { times: [40 / 25] });
    assert.ok(inspection.frames[0]!.animation, 'World inspection frame must attach animation summary when scene.animation is present');
    assert.equal(inspection.frames[0]!.animation!.rigs[rigId]!.contacts[0]!.engaged, true);
  }
});

test('25 fps sequential vs out-of-order sampling at the same timestamps agrees within <= 1 mm across all joints and both proportions', () => {
  for (const proportion of ['compact', 'tall'] as const) {
    const doc = createNeutralBipedContactScene({ proportion });
    const rigId = doc.animation!.rigs[0]!.id;
    const totalFrames = 75; // 3.0 s @ 25 fps

    // Sequential forward pass: 0, 1, ..., 74
    const sequential = new Map<number, EvaluatedAnimationFrame>();
    for (let f = 0; f < totalFrames; f++) {
      sequential.set(f, evaluateCharacterAnimationAt(doc, { frameIndex: f, fps: 25, traceStages: true }));
    }

    // Deterministic out-of-order permutation (reverse + interleaved jumps)
    const shuffledOrder: number[] = [];
    for (let i = 0; i < totalFrames; i++) {
      shuffledOrder.push((i * 29 + 17) % totalFrames);
    }

    let worstDeltaMm = 0;
    for (const f of shuffledOrder) {
      const randomAccessByFrame = evaluateCharacterAnimationAt(doc, { frameIndex: f, fps: 25, traceStages: true });
      const randomAccessBySec = evaluateCharacterAnimationAt(doc, { timeSec: f / 25, fps: 25, traceStages: true });
      const deltaFrameMm = maxJointPositionDeltaMm(sequential.get(f)!, randomAccessByFrame, rigId);
      const deltaSecMm = maxJointPositionDeltaMm(sequential.get(f)!, randomAccessBySec, rigId);
      worstDeltaMm = Math.max(worstDeltaMm, deltaFrameMm, deltaSecMm);
    }

    assert.ok(
      worstDeltaMm <= 1.0,
      `25 fps sequential vs out-of-order max joint delta must be <= 1 mm for ${proportion}, got ${worstDeltaMm} mm`,
    );
  }
});

test('cm lengthUnit normalizes cleanly to SI meters matching equivalent meter-authored scene within 1 mm', () => {
  const sceneM = createNeutralBipedContactScene({ proportion: 'compact', lengthUnit: 'm' });
  const sceneCm = createNeutralBipedContactScene({ proportion: 'compact', lengthUnit: 'cm' });
  const rigId = sceneM.animation!.rigs[0]!.id;

  const evalM = evaluateCharacterAnimationAt(sceneM, { frameIndex: 40, fps: 25, traceStages: true });
  const evalCm = evaluateCharacterAnimationAt(sceneCm, { frameIndex: 40, fps: 25, traceStages: true });

  assert.equal(evalM.ok, true);
  assert.equal(evalCm.ok, true);
  assert.equal(evalCm.unitScaleToMeters, 0.01);

  const deltaMm = maxJointPositionDeltaMm(evalM, evalCm, rigId);
  assert.ok(deltaMm < 0.1, `m vs cm normalized world joints must agree (< 0.1 mm), got ${deltaMm} mm`);
});

test('missing wrist bone, invalid unit, parent bone cycle, and unknown version produce assertable errors or explicit degradation without mutating input', () => {
  // 1. Missing wrist bone -> explicit capability gap & graceful keyframe-only degradation, no input mutation
  {
    const raw = createInvalidAnimationFixture('missing-wrist');
    const snapshot = JSON.stringify(raw);
    const val = validateSceneAnimation(raw);
    assert.equal(val.ok, true, 'Missing wrist bone should degrade explicitly rather than crash scene');
    assert.ok(
      val.capabilityGaps.some((g) => g.code === 'missing_wrist_bone'),
      `Expected missing_wrist_bone capability gap, got ${JSON.stringify(val.capabilityGaps)}`,
    );
    const evaluated = evaluateCharacterAnimationAt(raw, { frameIndex: 40, fps: 25, traceStages: true });
    assert.equal(evaluated.ok, true);
    const rig = Object.values(evaluated.rigs)[0]!;
    assert.equal(rig.contacts[0]!.degraded, true);
    assert.equal(rig.contacts[0]!.phase, 'degraded');
    assert.equal(rig.ikTraces[0]!.degraded, true);
    assert.equal(JSON.stringify(raw), snapshot, 'Original scene must not be mutated on missing wrist bone');
  }

  // 2. Invalid unit -> assertable error code 'invalid_unit', no input mutation
  {
    const raw = createInvalidAnimationFixture('invalid-unit');
    const snapshot = JSON.stringify(raw);
    const val = validateSceneAnimation(raw);
    assert.equal(val.ok, false);
    assert.ok(val.errors.some((e) => e.code === 'invalid_unit'), `Expected invalid_unit, got ${JSON.stringify(val.errors)}`);
    const evaluated = evaluateCharacterAnimationAt(raw, { frameIndex: 10, fps: 25 });
    assert.equal(evaluated.ok, false);
    assert.ok(evaluated.errors.some((e) => e.code === 'invalid_unit'));
    assert.equal(JSON.stringify(raw), snapshot, 'Original scene must not be mutated on invalid unit');
  }

  // 3. Parent bone cycle -> assertable error code 'parent_cycle' with cyclePath, no input mutation
  {
    const raw = createInvalidAnimationFixture('parent-cycle');
    const snapshot = JSON.stringify(raw);
    const val = validateSceneAnimation(raw);
    assert.equal(val.ok, false);
    const cycleErr = val.errors.find((e) => e.code === 'parent_cycle');
    assert.ok(cycleErr, `Expected parent_cycle, got ${JSON.stringify(val.errors)}`);
    assert.ok((cycleErr.cyclePath?.length ?? 0) >= 2, 'Cycle error should report involved bone IDs');
    const evaluated = evaluateCharacterAnimationAt(raw, { frameIndex: 10, fps: 25 });
    assert.equal(evaluated.ok, false);
    assert.ok(evaluated.errors.some((e) => e.code === 'parent_cycle'));
    assert.equal(JSON.stringify(raw), snapshot, 'Original scene must not be mutated on parent cycle');
  }

  // 4. Unknown version -> assertable error code 'unknown_version' (both top-level schema and animation.version), no input mutation
  {
    const raw = createInvalidAnimationFixture('unknown-version');
    const snapshot = JSON.stringify(raw);
    const val = validateSceneAnimation(raw);
    assert.equal(val.ok, false);
    assert.ok(val.errors.some((e) => e.code === 'unknown_version'), `Expected unknown_version, got ${JSON.stringify(val.errors)}`);
    const normRes = normalizeSceneWithDiagnostics(raw);
    assert.ok(normRes.warnings.some((w) => /version|schema/i.test(w)), 'normalizeSceneWithDiagnostics must warn on unknown version');
    const evalAfterNorm = evaluateCharacterAnimationAt(normRes.doc, { frameIndex: 0, fps: 25 });
    assert.equal(evalAfterNorm.ok, false);
    assert.ok(evalAfterNorm.errors.some((e) => e.code === 'unknown_version'));
    assert.equal(JSON.stringify(raw), snapshot, 'Original scene must not be mutated on unknown version');
  }
});

test('legacy scenes without animation block keep exact existing behavior with zero overhead or spurious diagnostics', () => {
  const legacy = createStarterScene('hero-stage');
  assert.equal(legacy.animation, undefined);
  const val = validateSceneAnimation(legacy);
  assert.equal(val.ok, true);
  assert.equal(val.errors.length, 0);
  assert.equal(val.capabilityGaps.length, 0);

  const frame = evaluateSceneAt(legacy, 1.5);
  assert.ok(frame.objects['hero-sculpture']);
  const report = buildWorldInspectionReport(legacy, { times: [0, 1.5] });
  assert.equal(report.frames[0]!.animation, undefined);
});
