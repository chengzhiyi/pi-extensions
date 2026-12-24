import assert from 'node:assert/strict';
import test from 'node:test';
import { runPairedInteraction } from '../src/contract/paired-contact.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';

test('different-height characters complete handshake with opposing palms (dot <= -0.98), <= 1 cm gap, and swapped positions/hands reproducibility', () => {
  const compact = createNeutralBipedContactScene({ proportion: 'compact' }).animation!.rigs[0]!;
  const tall = createNeutralBipedContactScene({ proportion: 'tall' }).animation!.rigs[0]!;

  // Standard positions, right-to-right handshake
  const shake1 = runPairedInteraction({
    kind: 'handshake',
    actorA: { rig: compact, rootPosM: [0, 0, 0], facingYawRad: 0, handSide: 'right' },
    actorB: { rig: tall, rootPosM: [0, 0, 0.72], facingYawRad: Math.PI, handSide: 'right' },
  });
  assert.equal(shake1.ok && shake1.completed, true);
  assert.ok((shake1.worstSteadyPalmOpposingDot ?? 0) <= -0.98, 'palms must face each other (not fist-bump)');
  assert.ok(shake1.maxSteadyGripGapM <= 0.01, `grip gap ${shake1.maxSteadyGripGapM}m > 1 cm`);
  assert.ok(shake1.maxBoneDriftM <= 0.001);

  // Swapped positions AND left-to-left handshake
  const shakeSwapped = runPairedInteraction({
    kind: 'handshake',
    actorA: { rig: tall, rootPosM: [0, 0, 0.72], facingYawRad: Math.PI, handSide: 'left' },
    actorB: { rig: compact, rootPosM: [0, 0, 0], facingYawRad: 0, handSide: 'left' },
  });
  assert.equal(shakeSwapped.ok && shakeSwapped.completed, true);
  assert.ok((shakeSwapped.worstSteadyPalmOpposingDot ?? 0) <= -0.98);
  assert.ok(shakeSwapped.maxSteadyGripGapM <= 0.01);
});

test('light object handover maintains unique driver / explicit transition <= 1 cm jump; unreachable, locked, and early abort retain original owner', () => {
  const compact = createNeutralBipedContactScene({ proportion: 'compact' }).animation!.rigs[0]!;
  const tall = createNeutralBipedContactScene({ proportion: 'tall' }).animation!.rigs[0]!;

  const handover = runPairedInteraction({
    kind: 'light_handover',
    actorA: { rig: compact, rootPosM: [0, 0, 0], facingYawRad: 0, handSide: 'right' },
    actorB: { rig: tall, rootPosM: [0, 0, 0.72], facingYawRad: Math.PI, handSide: 'right' },
  });
  assert.equal(handover.ok && handover.completed, true);
  assert.equal(handover.initialOwner, 'actorA');
  assert.equal(handover.finalOwner, 'actorB');
  assert.ok(handover.handoverFrame !== null);
  assert.ok(handover.handoverJumpM <= 0.01, `handover position jump ${handover.handoverJumpM}m > 1 cm`);
  assert.deepEqual(
    handover.ownershipTransitions.map((t) => t.to),
    ['transition_both', 'actorB'],
  );

  // Unreachable distance -> reports failure, retains actorA
  const far = runPairedInteraction({
    kind: 'light_handover',
    actorA: { rig: compact, rootPosM: [0, 0, 0], facingYawRad: 0, handSide: 'right' },
    actorB: { rig: tall, rootPosM: [0, 0, 3.0], facingYawRad: Math.PI, handSide: 'right' },
  });
  assert.equal(far.completed, false);
  assert.equal(far.finalOwner, 'actorA');
  assert.ok(far.failureReason?.includes('unreachable'));

  // Locked actor -> reports failure, retains actorA
  const locked = runPairedInteraction({
    kind: 'light_handover',
    actorA: { rig: compact, rootPosM: [0, 0, 0], facingYawRad: 0, handSide: 'right' },
    actorB: { rig: tall, rootPosM: [0, 0, 0.72], facingYawRad: Math.PI, handSide: 'right', locked: true },
  });
  assert.equal(locked.completed, false);
  assert.equal(locked.finalOwner, 'actorA');
  assert.ok(locked.failureReason?.includes('actor_locked'));

  // Early abort before handover frame -> safe withdrawal, retains actorA
  const aborted = runPairedInteraction({
    kind: 'light_handover',
    actorA: { rig: compact, rootPosM: [0, 0, 0], facingYawRad: 0, handSide: 'right' },
    actorB: { rig: tall, rootPosM: [0, 0, 0.72], facingYawRad: Math.PI, handSide: 'right' },
    abortAtFrame: 12,
  });
  assert.equal(aborted.completed, false);
  assert.equal(aborted.finalOwner, 'actorA');
  assert.ok(aborted.failureReason?.includes('early_abort'));
});
