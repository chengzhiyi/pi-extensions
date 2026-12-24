import assert from 'node:assert/strict';
import test from 'node:test';
import {
  analyzeMotionQaTrajectory,
  compareMotionQaReports,
  createNeutralMotionQaHoldFixture,
  evaluateSceneMotionQa,
  locateFirstAnomaly,
  locatePeakAnomaly,
  type MotionQaTrajectoryFrame,
} from '../src/contract/motion-qa.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';

test('Motion QA detects +10% bone stretch, 5 cm foot slip, 2 cm penetration, and 4.7 cm grasp offset with exact metadata', () => {
  const frames = createNeutralMotionQaHoldFixture({
    frameCount: 50,
    boneStretchRatio: 0.10,
    footSlipM: 0.05,
    groundPenetrationM: 0.02,
    gripOffsetM: 0.047,
  });
  const snapshotBefore = JSON.stringify(frames);

  const report = analyzeMotionQaTrajectory(frames, {
    fps: 25,
    thresholds: {
      boneLengthRatio: 0.01,
      footSlipM: 0.01,
      groundPenetrationM: 0.01,
      graspOffsetM: 0.01,
    },
  });

  // Strictly read-only
  assert.equal(JSON.stringify(frames), snapshotBefore);
  assert.equal(report.readOnly, true);
  assert.equal(report.passed, false);
  assert.equal(report.thresholds.boneLengthRatio, 0.01);
  assert.equal(report.thresholds.footSlipM, 0.01);

  const bone = report.anomalies.find((a) => a.kind === 'bone_length_drift');
  assert.ok(bone, 'bone length +10% anomaly must be detected');
  assert.equal(bone.rigId, 'rig_neutral');
  assert.equal(bone.jointId, 'wrist_r');
  assert.equal(bone.startFrame, 10);
  assert.equal(bone.endFrame, 29);
  assert.equal(bone.unit, '%');
  assert.equal(bone.threshold, 1);
  assert.ok(Math.abs(bone.peakValue - 10) < 0.05, `expected ~10%, got ${bone.peakValue}`);

  const slip = report.anomalies.find((a) => a.kind === 'foot_slip');
  assert.ok(slip, '5 cm foot slip must be detected');
  assert.equal(slip.jointId, 'foot_l');
  assert.equal(slip.unit, 'm');
  assert.equal(slip.threshold, 0.01);
  assert.ok(Math.abs(slip.peakValue - 0.05) < 1e-4, `expected 0.05m slip, got ${slip.peakValue}`);

  const pen = report.anomalies.find((a) => a.kind === 'ground_penetration');
  assert.ok(pen, '2 cm ground penetration must be detected');
  assert.equal(pen.jointId, 'foot_l');
  assert.equal(pen.startFrame, 10);
  assert.equal(pen.endFrame, 29);
  assert.equal(pen.unit, 'm');
  assert.ok(Math.abs(pen.peakValue - 0.02) < 1e-4);

  const grasp = report.anomalies.find((a) => a.kind === 'grasp_offset');
  assert.ok(grasp, '4.7 cm grasp offset must be detected');
  assert.equal(grasp.jointId, 'wrist_r');
  assert.equal(grasp.side, 'right');
  assert.equal(grasp.unit, 'm');
  assert.ok(Math.abs(grasp.peakValue - 0.047) < 1e-4);
  assert.equal(grasp.impliesRealPressure, false);
});

test('Motion QA exempts active release, intentional unreachable, airborne run, and toe roll; marks missing data unchecked', () => {
  const frames: MotionQaTrajectoryFrame[] = [];
  for (let f = 0; f < 20; f++) {
    frames.push({
      frame: f,
      timeSec: f / 25,
      rigs: [
        {
          rigId: 'rig_intent',
          joints: [
            { jointId: 'pelvis', parentId: null, worldPosition: [0, 0.9, f * 0.08] },
            // Omit referenceLengthM & limitsRad intentionally -> must report unchecked
            { jointId: 'wrist_r', parentId: 'pelvis', worldPosition: [0.2, 1.0, f * 0.08 + 0.3] },
          ],
          feet: [
            {
              side: 'left',
              jointId: 'foot_l',
              worldPosition: [-0.1, 0.18, f * 0.08], // high airborne stride
              supportState: 'airborne_run',
              groundY: 0,
              evidenceSource: 'proxy_geometry',
              hasMeasuredForce: false,
            },
            {
              side: 'right',
              jointId: 'foot_r',
              // Heel rises & moves horizontally while toe pivot stays pinned during toe_roll!
              worldPosition: [0.1, 0.05 + f * 0.002, f * 0.004],
              toePosition: [0.1, 0.0, 0.12],
              supportState: 'toe_roll',
              groundY: 0,
              evidenceSource: 'measured_contact',
              hasMeasuredForce: false,
            },
          ],
          grasps: [
            {
              side: 'left',
              jointId: 'wrist_l',
              phase: f < 10 ? 'release' : 'intentional_unreachable',
              wristWorldPosition: [-0.2, 1.0, 0],
              targetWorldPosition: [-0.2, 1.0, 0.65], // 65 cm away, intentionally exempt!
              evidenceSource: 'authored_target',
              hasMeasuredForce: false,
            },
          ],
        },
      ],
    });
  }

  const report = analyzeMotionQaTrajectory(frames, { fps: 25 });
  assert.equal(report.passed, true, 'exempt release/unreachable/airborne/toe_roll must not trigger errors');
  assert.equal(report.coverage.bone_length.status, 'unchecked');
  assert.equal(report.coverage.bone_length.checkedFrames, 0);
  assert.equal(report.coverage.bone_length.uncheckedFrames, 20);
  assert.equal(report.coverage.joint_limits.status, 'unchecked');
  assert.equal(report.coverage.palm_orientation.status, 'unchecked');
  assert.equal(report.coverage.fingertip_contact.status, 'unchecked');
  assert.equal(report.coverage.foot_slip.status, 'checked');
  assert.equal(report.coverage.foot_slip.checkedFrames, 20);
  assert.equal(report.overlays[5]!.supportStates.rig_intent!.foot_l, 'airborne_run');
  assert.equal(report.overlays[5]!.supportStates.rig_intent!.foot_r, 'toe_roll');
});

test('Motion QA catches reversed single-hand grip at 0 mm wrist error, joint limit pass/fail pair, and missing finger/normal/limit coverage', () => {
  // 1. Reversed grip fixture with PERFECT 0 mm wrist position
  const reversedFrames = createNeutralMotionQaHoldFixture({
    frameCount: 40,
    gripOffsetM: 0,
    reverseRightPalm: true,
    includeFingerSamples: false,
  });
  const revReport = analyzeMotionQaTrajectory(reversedFrames, { fps: 25 });
  assert.equal(revReport.coverage.grasp_offset.anomalyCount, 0, 'wrist offset is 0 mm');
  assert.equal(revReport.coverage.fingertip_contact.status, 'unchecked', 'missing finger samples marked unchecked');
  const palmErr = revReport.anomalies.find((a) => a.kind === 'palm_orientation_reversed');
  assert.ok(palmErr, 'reversed right palm must be detected even with 0 mm wrist error');
  assert.equal(palmErr.side, 'right');
  assert.equal(palmErr.startFrame, 10);
  assert.equal(palmErr.endFrame, 29);
  assert.ok(palmErr.peakValue <= -0.99);

  // 2. Joint limits positive vs negative pair
  const withinLimits = analyzeMotionQaTrajectory(
    createNeutralMotionQaHoldFixture({ frameCount: 30, includeJointLimits: true, exceedElbowLimit: false }),
  );
  assert.equal(withinLimits.coverage.joint_limits.status, 'checked');
  assert.equal(withinLimits.coverage.joint_limits.anomalyCount, 0);

  const exceededLimits = analyzeMotionQaTrajectory(
    createNeutralMotionQaHoldFixture({ frameCount: 30, includeJointLimits: true, exceedElbowLimit: true }),
  );
  assert.equal(exceededLimits.coverage.joint_limits.anomalyCount, 1);
  const limErr = exceededLimits.anomalies.find((a) => a.kind === 'joint_limit_exceeded');
  assert.ok(limErr);
  assert.equal(limErr.jointId, 'elbow_r');
  assert.equal(limErr.startFrame, 10);
  assert.equal(limErr.endFrame, 29);
});

test('Motion QA evaluates 115-frame hold dataset before vs after correction with identical thresholds and jump locators', () => {
  const beforeFrames = createNeutralMotionQaHoldFixture({ frameCount: 115, gripOffsetM: 0.047 });
  const afterFrames = createNeutralMotionQaHoldFixture({ frameCount: 115, gripOffsetM: 0.002 });

  const beforeReport = analyzeMotionQaTrajectory(beforeFrames, { fps: 25 });
  const afterReport = analyzeMotionQaTrajectory(afterFrames, { fps: 25 });

  assert.equal(beforeReport.evaluatedFrames, 115);
  assert.equal(afterReport.evaluatedFrames, 115);
  assert.equal(beforeReport.passed, false);
  assert.equal(afterReport.passed, true);

  const first = locateFirstAnomaly(beforeReport);
  const peak = locatePeakAnomaly(beforeReport, 'grasp_offset');
  assert.ok(first && peak);
  assert.equal(first.firstAnomalyFrame, 0);
  assert.equal(beforeReport.firstAnomalyFrame, 0);
  assert.ok(beforeReport.batchDurationMs >= 0);

  const diff = compareMotionQaReports(beforeReport, afterReport);
  assert.equal(diff.thresholdsMatch, true);
  assert.equal(diff.coverageMatch, true);
  assert.ok(Math.abs((diff.categoryDeltas.grasp_offset.beforeMax ?? 0) - 0.047) < 1e-4);
  assert.ok(Math.abs((diff.categoryDeltas.grasp_offset.afterMax ?? 0) - 0.002) < 1e-4);
  assert.ok((diff.categoryDeltas.grasp_offset.delta ?? 0) < -0.04);

  // Scene bridge smoke check on neutral biped contact scene (read-only)
  const scene = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const sceneBefore = JSON.stringify(scene);
  const sceneReport = evaluateSceneMotionQa(scene, { startFrame: 0, endFrame: 74 });
  assert.equal(JSON.stringify(scene), sceneBefore);
  assert.equal(sceneReport.evaluatedFrames, 75);
  assert.equal(sceneReport.coverage.bone_length.anomalyCount, 0);
  assert.equal(sceneReport.coverage.grasp_offset.anomalyCount, 0);
});
