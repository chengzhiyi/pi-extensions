// Reproducible neutral baseline verification CLI for @chengzhiyi/pi-3d character animation stack.
// Usage: node --experimental-transform-types packages/3d/scripts/animation-roadmap-baseline.mjs [--out <path.json>]

import { writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';
import {
  analyzeMotionQaTrajectory,
  compareMotionQaReports,
  createNeutralMotionQaHoldFixture,
} from '../src/contract/motion-qa.ts';
import {
  createFallingBallPhysicsFixture,
  createHeldBoxReleaseFixture,
  getActivePhysicsListenerCount,
  getActivePhysicsWorldCount,
  runPhysicsSimulation,
} from '../src/contract/physics-runtime.ts';
import { buildPhysicalRigFromRenderRig, runPassivePhysicalRigDrop } from '../src/contract/physical-rig.ts';
import { runSingleAxisElbowMotorTest, runTwoLinkArmMotorChainTest } from '../src/contract/joint-motors.ts';
import { runActiveRagdollSimulation } from '../src/contract/active-ragdoll.ts';
import { runThreeTierBalanceComparison } from '../src/contract/body-balance.ts';
import { createStandardLocomotionRoutePlan, evaluateLocomotionV2 } from '../src/contract/locomotion-v2.ts';
import { runLoadedWalkComparison, runLoadTransferSimulation } from '../src/contract/load-transfer.ts';
import { runFallRecoverySimulation } from '../src/contract/fall-recover.ts';
import { createNeutralHandRigPair, solveHandContact } from '../src/contract/hand-contact.ts';
import { generateSyntheticBvhFixture, importBvhMocap } from '../src/contract/mocap-bvh.ts';
import { retargetMotionClip } from '../src/contract/retarget.ts';
import { LocalMotionAssetLibrary } from '../src/contract/motion-assets.ts';
import { generateBoundedMotionRepairCandidate } from '../src/contract/motion-repair.ts';
import { bakePhysicsTrajectory, compareBakedTrajectories } from '../src/contract/physics-bake.ts';
import { applyEmotionIntentOverlay, createNeutralApproachBaseTrajectory } from '../src/contract/acting-intent.ts';
import { runPairedInteraction } from '../src/contract/paired-contact.ts';
import { createDefaultFourBeatPlan, evaluateSequencePlan } from '../src/contract/sequence-plan.ts';
import { eulerXYZToQuat } from '../src/contract/physics-runtime.ts';

function outArgPath() {
  const idx = process.argv.indexOf('--out');
  return idx >= 0 ? process.argv[idx + 1] : null;
}

const tAll0 = performance.now();
const heapStartMb = Math.round((process.memoryUsage().heapUsed / (1024 * 1024)) * 100) / 100;

const compactScene = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
const tallScene = createNeutralBipedContactScene({ proportion: 'tall', includeContactIk: true });
const compactRig = compactScene.animation.rigs[0];
const tallRig = tallScene.animation.rigs[0];

// 1. Motion QA
const qaBefore = analyzeMotionQaTrajectory(createNeutralMotionQaHoldFixture({ frameCount: 115, gripOffsetM: 0.047 }));
const qaAfter = analyzeMotionQaTrajectory(createNeutralMotionQaHoldFixture({ frameCount: 115, gripOffsetM: 0.002 }));
const qaCmp = compareMotionQaReports(qaBefore, qaAfter);

// 2. Physics Runtime
const ballSim = runPhysicsSimulation({ config: createFallingBallPhysicsFixture(), durationSec: 2.5, displayFps: 25 });
const boxFx = createHeldBoxReleaseFixture();
const boxSim = runPhysicsSimulation({
  config: boxFx.config,
  durationSec: boxFx.durationSec,
  displayFps: boxFx.displayFps,
  kinematicDriver: boxFx.kinematicDriver,
  releases: [{ bodyId: 'box_prop', releaseFrame: boxFx.releaseFrame }],
});

// 3. Physical Rig
const physSpecCompact = buildPhysicalRigFromRenderRig(compactRig);
const dropReport = runPassivePhysicalRigDrop(compactRig, physSpecCompact, { dropHeightM: 0.25, durationSec: 1.0 });

// 4. Joint Motors
const elbowStep = runSingleAxisElbowMotorTest({ durationSec: 1.0, targetAngleDeg: 45, stiffness: 22, damping: 3.2, maxTorqueNm: 18, gravity: [0, 0, 0] });
const armChain = runTwoLinkArmMotorChainTest({ fixedDt: 1 / 120 });

// 5. Active Ragdoll
const rootSupport = {
  enabled: true, stiffnessNPerM: 900, dampingNsPerM: 120, maxForceN: 800,
  uprightStiffnessNmPerRad: 200, uprightDampingNmsPerRad: 30, maxUprightTorqueNm: 160,
};
const ragPassive = runActiveRagdollSimulation(compactRig, { mode: 'passive', targetAnglesDeg: { elbow_l: 60, elbow_r: 60 }, durationSec: 0.9, rootSupport });
const ragActive = runActiveRagdollSimulation(compactRig, { mode: 'active', targetAnglesDeg: { elbow_l: 60, elbow_r: 60 }, durationSec: 0.9, rootSupport });

// 6. Body Balance
const balanceTiers = runThreeTierBalanceComparison(compactRig);

// 7. Locomotion V2
const locoPlan = createStandardLocomotionRoutePlan({ balanceFeedbackEnabled: true, fps: 25 });
const locoCompact = evaluateLocomotionV2(compactRig, locoPlan);
const locoTall = evaluateLocomotionV2(tallRig, locoPlan);

// 8. Load Transfer
const loadLight = runLoadTransferSimulation(tallRig, { boxMassKg: 3.5, maxLiftForceN: 200, loadFeedbackEnabled: true });
const loadHeavy = runLoadTransferSimulation(tallRig, { boxMassKg: 15.0, maxLiftForceN: 200, loadFeedbackEnabled: true });
const loadOver = runLoadTransferSimulation(tallRig, { boxMassKg: 35.0, maxLiftForceN: 200, loadFeedbackEnabled: true });
const loadedWalk = runLoadedWalkComparison(tallRig);

// 9. Fall & Recover
const fallWeak = runFallRecoverySimulation(compactRig, { pushImpulseNs: [0, 0, -10], durationSec: 2.0 });
const fallStrong = runFallRecoverySimulation(compactRig, { pushImpulseNs: [0, 0, -52], durationSec: 5.0 });

// 10. Hand Contact
const handPair = createNeutralHandRigPair('compact');
const handOk = solveHandContact({
  hand: handPair.right,
  mode: 'side_grip',
  parentForearmWorldRot: eulerXYZToQuat([0.5, -0.4, 0.2]),
  handle: { id: 'h1', positionM: [0.18, 0.92, 0.28], desiredPalmNormalWorld: [-1, 0, 0], desiredFingerAxisWorld: [0, 0, 1], handleRadiusM: 0.02 },
});

// 11. BVH Import
const bvhFx = generateSyntheticBvhFixture({ rotationOrder: 'ZXY', fps: 30, frameCount: 31, unit: 'cm', upAxis: 'Z' });
const bvhRes = importBvhMocap(bvhFx.bvhText, { unit: 'cm', upAxis: 'Z' });

// 12. Retargeting + 13. Motion Assets
const srcWalkHold = {
  id: 'src_wh',
  rig: compactRig,
  clip: compactScene.animation.clips[0],
  fps: 25,
  contactWindows: [
    { id: 'stance_l', kind: 'foot_flat', side: 'left', startFrame: 0, endFrame: 12, groundY: 0 },
    { id: 'hold_r', kind: 'hand_hold', side: 'right', startFrame: 4, endFrame: 20, targetWorldPosM: [0.18, 1.15, 0.34] },
  ],
  sampledFrames: Array.from({ length: 25 }, (_, f) => ({
    frame: f,
    timeSec: f / 25,
    pelvisPosM: [0, 0.56, f * 0.012],
    leftFootPosM: [-0.08, 0, 0.05],
    rightFootPosM: [0.08, 0, f * 0.012],
    leftWristPosM: [-0.14, 0.82, 0.24],
    rightWristPosM: [0.14, 0.82, 0.24],
  })),
};
const retargetRes = retargetMotionClip(srcWalkHold, tallRig);
const assetLib = new LocalMotionAssetLibrary();
assetLib.saveAssetVersion({ assetId: 'walk_neutral', name: 'Walk', kind: 'walk', version: '1.0.0', source: srcWalkHold, verificationStatus: 'verified' });
assetLib.saveAssetVersion({ assetId: 'hold_neutral', name: 'Hold', kind: 'hold', version: '1.0.0', source: srcWalkHold, verificationStatus: 'verified' });
const assetInst = assetLib.instantiateAsset({ instanceId: 'i1', assetId: 'hold_neutral', targetRig: tallRig });

// 14. Motion Repair
const repairCand = generateBoundedMotionRepairCandidate({
  sourceVersion: 'v1',
  expectedCurrentVersion: 'v1',
  frames: createNeutralMotionQaHoldFixture({ frameCount: 115, gripOffsetM: 0.047, footSlipM: 0.05 }),
  fps: 25,
  thresholds: { boneLengthRatio: 0.01, footSlipM: 0.01, graspOffsetM: 0.01 },
  allowedFrameRange: [0, 114],
});

// 15. Physics Bake
const bake1 = bakePhysicsTrajectory({ bakeId: 'b1', worldConfig: createFallingBallPhysicsFixture(), durationSec: 1.0, fps: 25 });
const bake2 = bakePhysicsTrajectory({ bakeId: 'b1', worldConfig: createFallingBallPhysicsFixture(), durationSec: 1.0, fps: 25 });
const bakeCmp = compareBakedTrajectories(bake1.trajectory, bake2.trajectory);

// 16. Acting Intent
const baseAct = createNeutralApproachBaseTrajectory(60, 25);
const actHesitant = applyEmotionIntentOverlay(baseAct, { id: 'ov_h', enabled: true, intent: 'hesitant', intensity: 0.9, startTimeSec: 0, endTimeSec: 2.4 });

// 17. Paired Contact
const shakeRes = runPairedInteraction({
  kind: 'handshake',
  actorA: { rig: compactRig, rootPosM: [0, 0, 0], facingYawRad: 0, handSide: 'right' },
  actorB: { rig: tallRig, rootPosM: [0, 0, 0.72], facingYawRad: Math.PI, handSide: 'right' },
});
const handoverRes = runPairedInteraction({
  kind: 'light_handover',
  actorA: { rig: compactRig, rootPosM: [0, 0, 0], facingYawRad: 0, handSide: 'right' },
  actorB: { rig: tallRig, rootPosM: [0, 0, 0.72], facingYawRad: Math.PI, handSide: 'right' },
});

// 18. Sequence Plan
const seqEval = evaluateSequencePlan(createDefaultFourBeatPlan(), assetLib, { actorA: compactRig, actorB: tallRig });

const heapEndMb = Math.round((process.memoryUsage().heapUsed / (1024 * 1024)) * 100) / 100;
const report = {
  environment: {
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpu: cpus()[0]?.model ?? 'unknown',
  },
  timingAndMemory: {
    totalElapsedMs: Math.round((performance.now() - tAll0) * 100) / 100,
    heapUsedStartMb: heapStartMb,
    heapUsedEndMb: heapEndMb,
    heapDeltaMb: Math.round((heapEndMb - heapStartMb) * 100) / 100,
    rssEndMb: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100,
    activePhysicsWorldsLeaked: getActivePhysicsWorldCount(),
    activePhysicsListenersLeaked: getActivePhysicsListenerCount(),
  },
  metrics: {
    motionQa: {
      evaluatedFrames: qaBefore.evaluatedFrames,
      beforeMaxGraspM: qaCmp.categoryDeltas.grasp_offset.beforeMax,
      afterMaxGraspM: qaCmp.categoryDeltas.grasp_offset.afterMax,
      batchDurationMs: qaBefore.batchDurationMs,
    },
    physicsRuntime: {
      ballContactFrames: ballSim.contactFrames.length,
      ballTotalSimSteps: ballSim.totalSimSteps,
      ballMeanStepMs: ballSim.metrics.meanStepDurationMs,
      boxReleaseOk: boxSim.ok,
    },
    physicalRig: {
      linkCount: physSpecCompact.links.length,
      excludedCollisions: dropReport.excludedPairCollisions,
      groundContacts: dropReport.groundContactCount,
      maxLimitViolationRad: dropReport.maxJointLimitViolationRad,
    },
    jointMotors: {
      elbowStepErrorDeg: elbowStep.finalErrorDeg,
      elbowPeakTorqueNm: elbowStep.peakTorqueNm,
      twoLinkShoulderErrDeg: armChain.shoulderErrorDeg,
      twoLinkElbowErrDeg: armChain.elbowErrorDeg,
    },
    activeRagdoll: {
      passiveRmsDeg: ragPassive.trackingAngleRmsDeg,
      activeRmsDeg: ragActive.trackingAngleRmsDeg,
    },
    bodyBalance: balanceTiers.map((t) => ({
      tierId: t.tierId,
      offOverflowRmsM: t.off.overflowRmsM,
      onOverflowRmsM: t.on.overflowRmsM,
      improved: t.overflowRmsImproved,
      unstableOn: t.on.unstable,
    })),
    locomotionV2: {
      compactOk: locoCompact.ok,
      compactAirborneFrames: locoCompact.airborneFrameCount,
      compactDriftLegRatio: locoCompact.maxFlatStanceDriftLegRatio,
      tallOk: locoTall.ok,
      tallAirborneFrames: locoTall.airborneFrameCount,
      tallDriftLegRatio: locoTall.maxFlatStanceDriftLegRatio,
    },
    loadTransfer: {
      lightLiftoffSec: loadLight.liftoffTimeSec,
      heavyLiftoffSec: loadHeavy.liftoffTimeSec,
      overloadLifted: loadOver.liftedOff,
      heavyHoldGripGapM: loadHeavy.maxHoldGripGapM,
      loadedWalkStrideDeltaM: loadedWalk.strideDeltaM,
    },
    fallRecover: {
      weakFell: fallWeak.fell,
      strongOutcome: fallStrong.outcome,
      orderedStagesVerified: fallStrong.orderedStagesVerified,
      recoveryDurationSec: fallStrong.recoveryDurationSec,
      postRecoveryStableSec: fallStrong.postRecoveryStableDurationSec,
    },
    handContact: {
      palmDot: handOk.palmNormalDot,
      maxFingertipGapM: handOk.maxFingertipGapM,
    },
    mocapBvh: {
      ok: bvhRes.ok,
      frameCount: bvhRes.metadata?.frameCount,
      sourceFps: bvhRes.metadata?.sourceFps,
      importDurationMs: bvhRes.metadata?.importDurationMs,
    },
    retarget: {
      ok: retargetRes.ok,
      legScaleRatio: retargetRes.legScaleRatio,
      maxBoneDriftM: retargetRes.maxBoneLengthDriftM,
      maxFootDriftRatio: retargetRes.maxFootFlatDriftLegRatio,
      maxHoldGripErrorM: retargetRes.maxHoldGripErrorM,
    },
    motionAssets: {
      instantiatedOk: assetInst.ok,
    },
    motionRepair: {
      ok: repairCand.ok,
      stopReason: repairCand.stopReason,
      roundsExecuted: repairCand.roundsExecuted,
      afterPassed: repairCand.afterQa.passed,
      durationMs: repairCand.durationMs,
    },
    physicsBake: {
      maxPosDiffM: bakeCmp.maxPositionDiffM,
      maxRotDiffDeg: bakeCmp.maxOrientationDiffDeg,
      bakeDurationMs: bake1.trajectory.metrics.bakeDurationMs,
      artifactBytes: bake1.trajectory.metrics.artifactSizeBytes,
    },
    actingIntent: {
      ok: actHesitant.ok,
      channelDiffCount: actHesitant.channelDiffs.length,
      lockedContactDriftM: actHesitant.maxLockedContactDriftM,
      previewEvalMs: actHesitant.previewEvalMs,
    },
    pairedContact: {
      handshakeCompleted: shakeRes.completed,
      handshakePalmDot: shakeRes.worstSteadyPalmOpposingDot,
      handshakeGapM: shakeRes.maxSteadyGripGapM,
      handoverCompleted: handoverRes.completed,
      handoverJumpM: handoverRes.handoverJumpM,
    },
    sequencePlan: {
      ok: seqEval.ok,
      beatCount: seqEval.beats.length,
      evalDurationMs: seqEval.evalDurationMs,
    },
  },
};

const json = JSON.stringify(report, null, 2);
const outPath = outArgPath();
if (outPath) {
  await writeFile(outPath, json + '\n', 'utf8');
}
console.log(json);
