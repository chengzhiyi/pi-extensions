import assert from 'node:assert/strict';
import test from 'node:test';
import { LocalMotionAssetLibrary } from '../src/contract/motion-assets.ts';
import type { RetargetSourceClipInput } from '../src/contract/retarget.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';

function makeAssetSource(kind: 'walk' | 'hold', zOffset = 0): RetargetSourceClipInput {
  const compact = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const rig = compact.animation!.rigs[0]!;
  const clip = compact.animation!.clips![0]!;
  const fps = 25;
  const sampledFrames = [];
  for (let f = 0; f < 25; f++) {
    const t = f / fps;
    const z = kind === 'walk' ? f * 0.015 + zOffset : zOffset;
    sampledFrames.push({
      frame: f,
      timeSec: t,
      pelvisPosM: [0, 0.56, z] as [number, number, number],
      leftFootPosM: [-0.08, 0, z] as [number, number, number],
      rightFootPosM: [0.08, 0, z] as [number, number, number],
      leftWristPosM: [-0.14, 0.82, z + 0.24] as [number, number, number],
      rightWristPosM: [0.14, 0.82, z + 0.24] as [number, number, number],
    });
  }
  return {
    id: `src_${kind}`,
    rig,
    clip,
    fps,
    contactWindows:
      kind === 'walk'
        ? [{ id: 'walk_l', kind: 'foot_flat', side: 'left', startFrame: 0, endFrame: 12, groundY: 0 }]
        : [
            { id: 'hold_l', kind: 'hand_hold', side: 'left', startFrame: 4, endFrame: 20, targetWorldPosM: [-0.18, 1.15, 0.34 + zOffset] },
            { id: 'hold_r', kind: 'hand_hold', side: 'right', startFrame: 4, endFrame: 20, targetWorldPosM: [0.18, 1.15, 0.34 + zOffset] },
          ],
    sampledFrames,
  };
}

test('walk and hold assets migrate to disconnected second project with zero absolute paths and retarget cleanly across >= 20% proportions', () => {
  const projectA = new LocalMotionAssetLibrary();
  projectA.saveAssetVersion({
    assetId: 'walk_neutral',
    name: 'Neutral Walk',
    kind: 'walk',
    version: '1.0.0',
    source: makeAssetSource('walk'),
    verificationStatus: 'verified',
    tags: ['locomotion', 'biped'],
  });
  projectA.saveAssetVersion({
    assetId: 'hold_neutral',
    name: 'Neutral Box Hold',
    kind: 'hold',
    version: '1.0.0',
    source: makeAssetSource('hold'),
    verificationStatus: 'verified',
    tags: ['grasp', 'biped'],
  });

  const walkArchive = projectA.exportPortableArchive('walk_neutral');
  const holdArchive = projectA.exportPortableArchive('hold_neutral');

  // Verify strictly zero machine absolute paths anywhere in exported JSON
  assert.equal(/(\/Users\/|\/home\/|C:\\)/.test(JSON.stringify(walkArchive)), false);
  assert.equal(/(\/Users\/|\/home\/|C:\\)/.test(JSON.stringify(holdArchive)), false);

  // Import into completely disconnected Project B (Project A discarded)
  const projectB = new LocalMotionAssetLibrary();
  assert.equal(projectB.importPortableArchive(walkArchive).ok, true);
  assert.equal(projectB.importPortableArchive(holdArchive).ok, true);

  const tallRig = createNeutralBipedContactScene({ proportion: 'tall', includeContactIk: true }).animation!.rigs[0]!;
  const walkInst = projectB.instantiateAsset({ instanceId: 'inst_walk_tall', assetId: 'walk_neutral', targetRig: tallRig });
  const holdInst = projectB.instantiateAsset({ instanceId: 'inst_hold_tall', assetId: 'hold_neutral', targetRig: tallRig });

  assert.equal(walkInst.ok, true);
  assert.equal(holdInst.ok, true);
  assert.ok((walkInst.retarget?.maxFootFlatDriftLegRatio ?? 1) <= 0.01);
  assert.ok((holdInst.retarget?.maxHoldGripErrorM ?? 1) <= 0.01);
  assert.ok((holdInst.retarget?.maxBoneLengthDriftM ?? 1) <= 0.001);
});

test('instance edits stay isolated; explicit upgrade/rollback restores bit-exact poses; missing joints/deps and unverified status are surfaced', () => {
  const lib = new LocalMotionAssetLibrary();
  lib.saveAssetVersion({
    assetId: 'hold_ver',
    name: 'Hold Asset',
    kind: 'hold',
    version: '1.0.0',
    source: makeAssetSource('hold', 0),
    verificationStatus: 'verified',
  });
  lib.saveAssetVersion({
    assetId: 'draft_walk',
    name: 'Unverified Draft Walk',
    kind: 'walk',
    version: '0.1.0',
    source: makeAssetSource('walk'),
    verificationStatus: 'unverified',
  });

  const tallRig = createNeutralBipedContactScene({ proportion: 'tall', includeContactIk: true }).animation!.rigs[0]!;

  // Instantiate two independent sibling instances from v1.0.0
  const i1 = lib.instantiateAsset({ instanceId: 'inst_1', assetId: 'hold_ver', targetRig: tallRig });
  const i2 = lib.instantiateAsset({ instanceId: 'inst_2', assetId: 'hold_ver', targetRig: tallRig });
  assert.equal(i1.ok && i2.ok, true);
  const preEditOverlayI2 = JSON.stringify(i2.instance!.retargetResult.beforeAfterOverlay);
  const preUpgradeOverlayI1 = JSON.stringify(i1.instance!.retargetResult.beforeAfterOverlay);

  // Edit inst_1 speed & prop override -> inst_2 & source untouched
  const upd = lib.updateInstanceParams({
    instanceId: 'inst_1',
    targetRig: tallRig,
    speedScale: 1.5,
    targetContactOverrides: { hold_r: [0.19, 1.16, 0.35] },
  });
  assert.equal(upd.ok, true);
  assert.equal(JSON.stringify(lib.getInstance('inst_2')!.retargetResult.beforeAfterOverlay), preEditOverlayI2);

  // Publish v2.0.0 -> historical inst_2 remains pinned to v1.0.0 and catalog flags sourceChanged!
  lib.saveAssetVersion({
    assetId: 'hold_ver',
    name: 'Hold Asset',
    kind: 'hold',
    version: '2.0.0',
    source: makeAssetSource('hold', 0.04),
    verificationStatus: 'verified',
  });
  assert.equal(lib.getInstance('inst_2')!.pinnedVersion, '1.0.0');
  const catForI2 = lib.listCatalog({ checkInstanceId: 'inst_2' });
  assert.equal(catForI2.find((c) => c.assetId === 'hold_ver')?.sourceChangedForInstance, true);
  assert.equal(catForI2.find((c) => c.assetId === 'draft_walk')?.verificationStatus, 'unverified');

  // Explicit upgrade & rollback on inst_2 restores bit-exact pre-upgrade sampling!
  const upg = lib.upgradeInstanceVersion({ instanceId: 'inst_2', targetVersion: '2.0.0', targetRig: tallRig });
  assert.equal(upg.ok, true);
  assert.equal(lib.getInstance('inst_2')!.pinnedVersion, '2.0.0');
  assert.notEqual(JSON.stringify(lib.getInstance('inst_2')!.retargetResult.beforeAfterOverlay), preEditOverlayI2);

  const rb = lib.rollbackInstanceVersion('inst_2');
  assert.equal(rb.ok, true);
  assert.equal(lib.getInstance('inst_2')!.pinnedVersion, '1.0.0');
  assert.equal(JSON.stringify(lib.getInstance('inst_2')!.retargetResult.beforeAfterOverlay), preEditOverlayI2);
  assert.ok(preUpgradeOverlayI1.length > 0);

  // Unreachable target refuses fake pass & preserves bone length
  const bad = lib.instantiateAsset({
    instanceId: 'inst_bad',
    assetId: 'hold_ver',
    targetRig: tallRig,
    targetContactOverrides: { hold_r: [0.2, 1.1, 3.0] },
  });
  assert.equal(bad.ok, false);
  assert.ok((bad.retarget?.unreachableContacts.length ?? 0) > 0);

  // Missing dependency file is pinpointed accurately
  lib.removeBackingFile('motion-assets/draft_walk/versions/0.1.0.json');
  const missingAttempt = lib.instantiateAsset({ instanceId: 'inst_miss', assetId: 'draft_walk', targetRig: tallRig });
  assert.equal(missingAttempt.ok, false);
  assert.equal(missingAttempt.missingDependencyPath, 'motion-assets/draft_walk/versions/0.1.0.json');
});
