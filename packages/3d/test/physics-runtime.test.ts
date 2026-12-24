import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILTIN_PHYSICS_BACKEND_ID,
  createFallingBallPhysicsFixture,
  createHeldBoxReleaseFixture,
  createRapierPhysicsBackend,
  getActivePhysicsListenerCount,
  getActivePhysicsWorldCount,
  quatAngleDiffDeg,
  registerPhysicsBackend,
  runPhysicsSimulation,
  unregisterPhysicsBackend,
  validatePhysicsWorldConfig,
  type RapierModuleLike,
} from '../src/contract/physics-runtime.ts';
import { createNeutralBipedContactScene } from '../src/contract/animation-samples.ts';
import { evaluateSceneAt } from '../src/contract/timeline.ts';

test('falling ball drops under gravity, bounces on ground, and settles to rest with recorded contact frames', () => {
  const res = runPhysicsSimulation({
    config: createFallingBallPhysicsFixture(),
    durationSec: 3.0,
    displayFps: 25,
  });

  assert.equal(res.ok, true);
  assert.equal(res.storageKind, 'ephemeral_memory_playback');
  assert.ok(res.contactFrames.length > 0, 'must record ground contact frames');

  const ys = res.frames.map((f) => f.bodies.ball_neutral!.position[1]);
  assert.ok(ys[0]! > 1.49, 'starts near 1.5m');
  // Find first contact frame, verify bounce rises above radius, then settles near 0.1m
  const firstContact = res.contactFrames[0]!;
  const maxAfterFirstContact = Math.max(...ys.slice(firstContact + 1, firstContact + 20));
  assert.ok(maxAfterFirstContact > 0.22, `ball must visibly bounce after ground contact (got peak ${maxAfterFirstContact})`);

  const finalFrame = res.frames[res.frames.length - 1]!;
  const finalY = finalFrame.bodies.ball_neutral!.position[1];
  assert.ok(Math.abs(finalY - 0.1) < 0.015, `ball must settle at ground + radius 0.1m (got ${finalY})`);
  assert.ok(Math.abs(finalFrame.bodies.ball_neutral!.linearVelocity[1]) < 0.05);
});

test('held box kinematic-to-dynamic handoff preserves continuous position and inherits exact release velocity', () => {
  const fixture = createHeldBoxReleaseFixture();
  const res = runPhysicsSimulation({
    config: fixture.config,
    durationSec: fixture.durationSec,
    displayFps: fixture.displayFps,
    kinematicDriver: fixture.kinematicDriver,
    releases: [{ bodyId: 'box_prop', releaseFrame: fixture.releaseFrame }],
  });

  assert.equal(res.ok, true);
  const pre = res.frames[fixture.releaseFrame - 1]!.bodies.box_prop!;
  const atRel = res.frames[fixture.releaseFrame]!.bodies.box_prop!;
  const post = res.frames[fixture.releaseFrame + 2]!.bodies.box_prop!;

  assert.equal(pre.mode, 'kinematic');
  assert.equal(atRel.mode, 'dynamic');
  // Position continuous at release (within single frame sweep ~0.032m, no jump!)
  const dx = atRel.position[0] - pre.position[0];
  assert.ok(Math.abs(dx - 0.8 / 25) < 0.01, `expected smooth horizontal continuity, got dx=${dx}`);
  // Inherited horizontal velocity ~0.8 m/s immediately after release
  assert.ok(atRel.linearVelocity[0] > 0.72 && atRel.linearVelocity[0] < 0.85, `expected inherited vx ~0.8, got ${atRel.linearVelocity[0]}`);
  // Gravity pulls box downward after release, eventually landing on ground
  assert.ok(post.linearVelocity[1] < atRel.linearVelocity[1], 'gravity decelerates vertical velocity after release');
  assert.ok(res.contactFrames.length > 0, 'released box must eventually collide with ground');
});

test('fixed-step physics is deterministic (<= 1 mm, <= 0.1 deg) and total simulation steps are independent of display FPS', () => {
  const cfg = createFallingBallPhysicsFixture();
  const runA = runPhysicsSimulation({ config: cfg, durationSec: 2.0, displayFps: 25 });
  const runB = runPhysicsSimulation({ config: cfg, durationSec: 2.0, displayFps: 25 });
  const run60 = runPhysicsSimulation({ config: cfg, durationSec: 2.0, displayFps: 60 });

  assert.equal(runA.totalSimSteps, runB.totalSimSteps);
  assert.equal(runA.totalSimSteps, run60.totalSimSteps, 'different display FPS must NOT alter total simulation steps');

  let maxPosDiffM = 0;
  let maxRotDiffDeg = 0;
  for (let i = 0; i < runA.frames.length; i++) {
    const a = runA.frames[i]!.bodies.ball_neutral!;
    const b = runB.frames[i]!.bodies.ball_neutral!;
    const d = Math.hypot(a.position[0] - b.position[0], a.position[1] - b.position[1], a.position[2] - b.position[2]);
    maxPosDiffM = Math.max(maxPosDiffM, d);
    maxRotDiffDeg = Math.max(maxRotDiffDeg, quatAngleDiffDeg(a.rotation, b.rotation));
  }
  assert.ok(maxPosDiffM <= 0.001, `repeat drift ${maxPosDiffM}m exceeds 1 mm`);
  assert.ok(maxRotDiffDeg <= 0.1, `repeat orientation drift ${maxRotDiffDeg}deg exceeds 0.1 deg`);

  // Compare exact timestamp t=1.0s between 25fps (frame 25) and 60fps (frame 60)
  const at1s25 = runA.frames[25]!.bodies.ball_neutral!.position;
  const at1s60 = run60.frames[60]!.bodies.ball_neutral!.position;
  const crossFpsDiff = Math.hypot(at1s25[0] - at1s60[0], at1s25[1] - at1s60[1], at1s25[2] - at1s60[2]);
  assert.ok(crossFpsDiff <= 0.001, `cross-display-FPS diff at t=1.0s was ${crossFpsDiff}m`);
});

test('missing backend reports clear error without network/install while legacy scenes keep working; invalid params fail loudly', () => {
  // Missing backend request
  const missing = runPhysicsSimulation({
    config: createFallingBallPhysicsFixture(),
    backendId: 'rapier-local',
    durationSec: 1.0,
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.errors[0]?.code, 'physics_backend_unavailable');

  // Legacy scene without physics continues working unaffected
  const legacyScene = createNeutralBipedContactScene({ proportion: 'compact', includeContactIk: true });
  const frame = evaluateSceneAt(legacyScene, 1.5);
  assert.ok(frame.animation?.ok);

  // Invalid mass, timestep, and dimensions
  const badErrors = validatePhysicsWorldConfig({
    fixedDt: -0.5,
    bodies: [
      { id: 'bad_mass', mode: 'dynamic', mass: -2, collider: { shape: 'sphere', radius: 0.1 }, position: [0, 1, 0] },
      { id: 'bad_dim', mode: 'dynamic', mass: 1, collider: { shape: 'box', halfExtents: [0.1, 0, 0.1] }, position: [0, 1, 0] },
    ],
  });
  const codes = badErrors.map((e) => e.code);
  assert.ok(codes.includes('invalid_timestep'));
  assert.ok(codes.includes('invalid_mass'));
  assert.ok(codes.includes('invalid_dimensions'));
});

test('optional local Rapier adapter integrates cleanly and repeated create/replay/dispose leaves zero leaked worlds or listeners', () => {
  // Minimal spec-faithful mock of local Rapier API
  let freedCount = 0;
  const mockRapier: RapierModuleLike = {
    version: () => '0.14.0-mock',
    World: class {
      timestep = 1 / 120;
      private y = 1.5;
      private vy = 0;
      private bodies: Array<{ pos: { x: number; y: number; z: number }; linvel: { x: number; y: number; z: number } }> = [];
      step() {
        this.vy -= 9.81 * this.timestep;
        this.y = Math.max(0.1, this.y + this.vy * this.timestep);
        for (const b of this.bodies) {
          b.pos.y = this.y;
          b.linvel.y = this.vy;
        }
      }
      free() {
        freedCount++;
      }
      createRigidBody(desc: unknown) {
        const d = desc as { x: number; y: number; z: number };
        const rec = { pos: { x: d.x, y: d.y, z: d.z }, linvel: { x: 0, y: 0, z: 0 } };
        this.bodies.push(rec);
        return {
          handle: this.bodies.length,
          translation: () => rec.pos,
          rotation: () => ({ x: 0, y: 0, z: 0, w: 1 }),
          linvel: () => rec.linvel,
          angvel: () => ({ x: 0, y: 0, z: 0 }),
          setLinvel: (v: { x: number; y: number; z: number }) => { rec.linvel = { ...v }; },
          setAngvel: () => {},
          setNextKinematicTranslation: (v: { x: number; y: number; z: number }) => { rec.pos = { ...v }; },
          setNextKinematicRotation: () => {},
        };
      }
      createCollider() {
        return {};
      }
    },
    RigidBodyDesc: {
      dynamic: () => ({ setTranslation: (x, y, z) => ({ x, y, z }) }),
      fixed: () => ({ setTranslation: (x, y, z) => ({ x, y, z }) }),
      kinematicPositionBased: () => ({ setTranslation: (x, y, z) => ({ x, y, z }) }),
    },
    ColliderDesc: {
      ball: () => ({}),
      cuboid: () => ({}),
      capsule: () => ({}),
    },
  };

  registerPhysicsBackend(createRapierPhysicsBackend(mockRapier));
  try {
    const rapierRun = runPhysicsSimulation({
      config: createFallingBallPhysicsFixture(),
      backendId: 'rapier-local',
      durationSec: 0.5,
      displayFps: 25,
    });
    assert.equal(rapierRun.ok, true);
    assert.equal(rapierRun.backendId, 'rapier-local');
    assert.equal(freedCount, 1);
  } finally {
    unregisterPhysicsBackend('rapier-local');
  }

  // Stress create -> replay -> dispose across 10 runs on built-in backend
  for (let i = 0; i < 10; i++) {
    const r = runPhysicsSimulation({
      config: createFallingBallPhysicsFixture(),
      backendId: BUILTIN_PHYSICS_BACKEND_ID,
      durationSec: 0.4,
      displayFps: 25,
    });
    assert.equal(r.ok, true);
  }
  assert.equal(getActivePhysicsWorldCount(), 0, 'zero active physics worlds may leak');
  assert.equal(getActivePhysicsListenerCount(), 0, 'zero physics listeners may leak');
});
