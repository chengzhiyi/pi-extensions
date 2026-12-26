---
id: pi-3d-animation-architecture
title: "@chengzhiyi/pi-3d Character Animation Architecture (ADR)"
layer: architecture
triggers: [pi-3d, animation, rig, ik, timeline, stage-engine, pi3d]
updated: "2026-12-26"
status: active
---

# `@chengzhiyi/pi-3d` Character Animation Architecture (ADR)

- **Status**: Accepted (v1 Minimal Vertical Baseline)
- **Package**: `@chengzhiyi/pi-3d` (`packages/3d`)
- **Host Impact**: Zero changes to `pi-webapp` host or `@chengzhiyi/pi-web-protocol` (strict zero-intrusion plugin boundary)

## 1. Context & Design Goals

`@chengzhiyi/pi-3d` already provides declarative `.pi3d` scenes (`types.ts`), human-priority lock merging (`merge.ts`), deterministic timeline evaluation (`timeline.ts`), style-neutral acting cues and bipedal locomotion (`acting.ts`), analytic 2-bone IK / LookAt / 60 Hz deterministic springs (`rig.ts`), world-space spatial inspection (`inspect.ts`), and offline Three.js preview plus headless Playwright rendering (`stage-engine.ts`, `headless-render-bridge.ts`).

When combining keyframe animation, analytic IK, contact goals, different character proportions, and future optional dynamics or motion capture in one project, ad-hoc per-project scripts suffer from:
- implicit unit mismatches (`cm` vs `m`) and inconsistent local/world coordinate conventions;
- split evaluation between Node.js headless inspection and browser `Stage3DEngine` constraints;
- silent fallback on invalid inputs (cyclic parent hierarchies, unknown versions, missing effector bones);
- untraceable blending order when keyframes, locomotion, IK, contact pins, and secondary motion overlap.

**Goals of this v1 architecture**:
1. Define a single, zero-DOM, pure-math five-stage character animation pipeline shared by serialization, headless sampling, spatial inspection, and WebGL preview.
2. Keep existing `.pi3d` (`schema: 'pi3d/v1'`) scenes 100% backward compatible with zero overhead when `animation` is omitted.
3. Implement only the minimal versioned fields needed to prove the vertical loop (two neutral biped proportions + one contact/reach clip) while marking downstream stage adapters explicitly as **Draft**.

---

## 2. Existing Module Audit & Gap Table

| Existing Module | Current Responsibility | Identified Architectural Gap | Resolution in v1 Architecture |
| :--- | :--- | :--- | :--- |
| `src/contract/types.ts` | `.pi3d` schema types & `normalizeSceneWithDiagnostics()` | Unconditionally overwrites `schema: 'pi3d/v1'`; no unit/coordinate-frame metadata; no structured rig/clip/contact contract | Preserve `pi3d/v1` default; add optional versioned `animation?: Scene3DAnimationSpec`; warn on unknown `schema`/`animation.version` without silently rewriting invalid animation version/unit |
| `src/contract/merge.ts` | Human-priority lock protection (`applyScenePatch`) | No merge path for versioned `animation` spec | Support safe optional `updateAnimation` / preservation without mutating locked human objects |
| `src/contract/rig.ts` | Pure vector/quat math, `computeWorldPoses()`, `solveLookAtEuler()`, `solveTwoBoneIk()`, 60 Hz spring | `computeWorldPoses()` silently returns identity on parent cycles; `solveSceneObjectConstraints()` skips `::` targets and silently ignores missing bones; spring runs before IK | Reuse `solveTwoBoneIk()` & quaternion math inside `contract/animation.ts`; add explicit cycle detection & missing-bone diagnostics; place secondary/physics stage after kinematic IK/contact |
| `src/contract/acting.ts` | `CharacterProfile`, cue-sheet compiler, stateless bipedal locomotion, RDP keyframe reducer | `CharacterProfile` has only flat `channels` and 6 scalar proportions — no joint hierarchy, rest offsets, reference bone lengths, or left/right semantic mapping | Keep `acting.ts` intact for procedural cues/locomotion; introduce structured `CharacterRigDefinition` in `contract/animation.ts` with semantic slots and `leftRightMap` |
| `src/contract/timeline.ts` | 7-pass `evaluateSceneCore()` (`activeCamera` → `preset` → `tracks` → `ambientMotions` → `events` → `acting` → `constraints`) | `acting.locomotion` overwrites root tracks unconditionally; no stage trace snapshots; no rational frame-index timebase helper | Integrate optional `evaluateCharacterAnimationAt()` cleanly when `doc.animation` is present and valid; preserve legacy pass behavior unchanged when absent |
| `src/contract/inspect.ts` | Deterministic world AABBs, `contactPairs`, safe zones, `cameraRules`, foot slip | Inspects only top-level object AABBs; `resolveWorldMatrix()` hides parent cycles; no joint world poses, bone-length drift, IK trace, or capability gaps | Attach optional read-only `animation` summary to `InspectedFrameSnapshot` when `doc.animation` is present; keep existing fields untouched |
| `src/frame/stage-engine.ts` | Three.js preview, GLB mixer, interactions, `applyGlbConstraints()`, deterministic frame export | GLB `spring` calls `evaluateSceneAt()` instead of skipping constraints; GLB constraint path duplicates `rig.ts`; no readback helper for WebGL world positions | Consume `evaluateSceneAt()` output directly for bound joint objects (single source of truth); fix GLB spring base-drive sampling; add `getObjectWorldPositions()` for parity verification |
| `src/runtime/headless-render-bridge.ts` | Ephemeral loopback Playwright renderer for `scene3d_look` | No character motion parity harness | Reused unchanged for deterministic headless PNG / contact-sheet / visual-diff verification of neutral biped samples |

---

## 3. Five-Stage Character Animation Pipeline

```text
  Raw / Serialized `.pi3d` Document (+ Optional `animation` v1 block)
       │
       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 0: Contract Validation, Versioning & Space/Unit Normalization     │
│ Modules: contract/types.ts, contract/animation.ts                       │
│ Reads:   raw schema, animation.{version, space, timebase, rigs, ...}    │
│ Writes:  AnimationValidationResult (errors, warnings, capabilityGaps,   │
│          unitScaleToMeters) — strictly NON-MUTATING on input document   │
└─────────────────────────────────────────────────────────────────────────┘
       │ (on validation error: fail-closed with assertable error codes)
       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 1: Base Pose & Clip / Track / Acting Evaluation (Keyframe Layer)  │
│ Modules: contract/timeline.ts, contract/acting.ts, contract/animation.ts│
│ Reads:   rig rest poses, clips[], timeline.tracks, acting, time request │
│ Writes:  local joint poses (meters + Euler XYZ rad), FK world poses,    │
│          stageTraces.keyframe                                           │
└─────────────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 2: Kinematic Constraints & Contact Intent Resolution (IK/Contact) │
│ Modules: contract/rig.ts (solveTwoBoneIk), contract/animation.ts        │
│ Reads:   Stage 1 poses, contacts[], evaluated world targets             │
│ Writes:  fixed-bone-length IK joint rotations, recomputed FK poses,     │
│          ikTraces[], contacts[] (phase, distanceM, engaged, degraded),  │
│          stageTraces.ik & stageTraces.contact                           │
└─────────────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 3: Optional Secondary Motion & Physics Adapter Layer [Draft Slot] │
│ Modules: contract/rig.ts (60Hz spring), optional future physics/bake    │
│ Reads:   Stage 2 kinematic pose + fixed-step config / baked trajectory  │
│ Writes:  bounded secondary offsets or physics-corrected poses           │
│ Note:    v1 preserves pure-math Stage 0–2 path & existing 60Hz spring;  │
│          external physics engine & baking remain optional Draft slots   │
└─────────────────────────────────────────────────────────────────────────┘
       │
       ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Stage 4: Headless Sampling, Spatial/Motion Inspection & WebGL Render    │
│ Modules: contract/inspect.ts, frame/stage-engine.ts,                    │
│          runtime/headless-render-bridge.ts                              │
│ Reads:   EvaluatedAnimationFrame & EvaluatedSceneFrame                  │
│ Writes:  JSON pose samples, inspection diagnostics, WebGL preview,      │
│          deterministic PNG/MP4 frames (same math in Node & Browser)     │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Stage Interface Contract Table

| Stage | Read Objects | Write Objects | Conflict Priority (High → Low) | Representation & Units | Timebase & Reset Contract | Failure / Degradation Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Stage 0: Validation & Space** | `rawDoc.schema`, `animation.{version, space, timebase, rigs, clips, contacts}`, `objects[].parentId` | `AnimationValidationResult` (`ok`, `errors[]`, `warnings[]`, `capabilityGaps[]`, `unitScaleToMeters`) | Hard errors (`unknown_version`, `invalid_unit`, `parent_cycle`, `invalid_timebase`) halt Stage 1–2; soft gaps (`missing_wrist_bone` / `missing_required_bone`) degrade cleanly | Input `lengthUnit`: `'m' \| 'cm' \| 'mm'`. Internal canonical space: **SI meters (`m`)**, right-handed, **`+Y` up**, **`+Z` forward**, local **left `-X` / right `+X`**, rotations in **Euler `'XYZ'` radians** | Pure, stateless read-only check; never mutates input object | Unknown version / invalid unit / parent cycle → `ok: false` + assertable error code; missing wrist/chain bone → `capabilityGaps[]` + degrade contact IK |
| **Stage 1: Keyframe / Clip / Acting** | `rigs[].joints` (rest pose), `clips[]`, `timeline.tracks`, `acting`, `rootMotionMode` | `localTransforms` (in meters), FK `worldPoses`, `stageTraces.keyframe` | 1. `humanEdits` locked nodes (never overwritten by agent patch)<br>2. Explicit clip/keyframe channels<br>3. Pose/expression presets<br>4. Procedural acting cues & locomotion | Positions scaled by `unitScaleToMeters` into `m`; rotations additive local Euler XYZ radians; root honors `'worldRoot'` or `'inPlace'` (zeroing horizontal root translation) | Deterministic `resolveSampleTime()`: integer `frameIndex` maps strictly to `frameIndex / fps` (e.g. `frame / 25`); no cross-frame state | Missing clip/rig references ignored with warning; empty clips evaluate rest pose |
| **Stage 2: IK & Contact Intent** | Stage 1 FK poses, `contacts[]`, target object world position (or static `targetPoint`) | Upper/lower joint rotations (fixed bone length), updated FK poses, `ikTraces[]`, `contacts[]`, `stageTraces.ik`, `stageTraces.contact` | Active `ContactIntentSpec` (by envelope weight `w ∈ [0, 1]`) refines Stage 1 limb joints; bone lengths are strictly rigid (never stretched when unreachable) | World target & offsets converted to `m`; residual & contact tolerances in `m` (default `contactToleranceM = 0.015`, QA parity target `≤ 0.001 m = 1 mm`) | Stateless pure function of `(doc, t)`; sequential and arbitrary out-of-order sampling yield identical poses (0 mm drift) | Missing wrist/chain bone → `degraded: true`, `phase: 'degraded'`, keep Stage 1 pose; target out of reach → `reachClamped: true`, `phase: 'unreachable'`, keep fixed bone length + residual gap |
| **Stage 3: Secondary / Physics [Draft]** | Stage 2 poses, `constraints[type='spring']`, optional `draftAdapters` | Secondary rotational offsets (existing 60 Hz spring) or future physics/baked pose layer | Bounded overlay respecting pinned contacts & locked human channels | Angles in radians; future rigid-body adapters must exchange poses in canonical SI meters (`m`) and quaternions `[x, y, z, w]` | Fixed substep (`SPRING_FIXED_HZ = 60` or `simStepHz`) integrated deterministically from `t = 0`; cache keyed by immutable content fingerprint, invalidated on any input edit | Missing optional physics backend → skip physics adapter, keep Stage 0–2 kinematic evaluation + explicit capability notice |
| **Stage 4: Inspect & Render** | `EvaluatedAnimationFrame`, `EvaluatedSceneFrame`, `doc.objects` | Bound `Scene3DObject` local transforms (`position`/`rotation`), `InspectedFrameSnapshot.animation`, WebGL canvas pixels | Preview/headless render consumes the exact evaluated frame from Stage 1–3; interactive gizmo drag yields only for the actively dragged object | Bound scene objects convert local offsets from internal `m` back to `space.lengthUnit` (`÷ unitScaleToMeters`) so scene scale stays consistent | `renderDeterministicFrame(t)` resets every frame from pure `evaluateSceneAt(doc, t)` (no RAF accumulation drift) | Missing scene object binding for a joint does not break headless sampling; preview simply animates bound nodes |

---

## 5. Implementation Strategy Cost Comparison

Two options were evaluated before implementing v1:

| Dimension | Option A: Reuse Existing Flat Fields Only (`CharacterProfile.channels` + `Scene3DConstraint` + regex heuristics) | Option B: Preserve `pi3d/v1` + Add Minimal Versioned `animation` Extension Block (Selected) |
| :--- | :--- | :--- |
| **Backward Compatibility** | High (no new top-level key), but risks silently reinterpreting existing `constraints` or `channels` | **100% compatible**: legacy scenes omit `animation` and execute the exact existing code path with zero overhead |
| **Unit & Coordinate Safety** | Poor — no place to declare `lengthUnit` (`m`/`cm`/`mm`), axes, or `leftRightMap`; downstream tools keep guessing via implicit assumptions | **Explicit & verifiable**: `space` + `unitScaleToMeters` normalized once in Stage 0; invalid units fail loudly |
| **Versioning & Migration** | Poor — piggybacks on `pi3d/v1` with no independent animation schema version; unknown future fields are silently dropped | **Clean evolution**: `animation.version = 1` enables strict error reporting on unknown versions and clean future v1 → v2 migrations |
| **Failure / Degradation Semantics** | Fragile — existing `rig.ts` & `inspect.ts` silently ignore missing bones and parent cycles; adding strict errors risks breaking legacy permissive scenes | **Clean separation**: strict `validateSceneAnimation()` assertions apply to `animation` without breaking permissive legacy scenes |
| **Stage Traceability** | Hard — no unified container for `keyframe → ik → contact` per-frame snapshots | **Built-in**: single evaluator emits `stageTraces`, `ikTraces`, `contacts`, `maxBoneLengthDriftM`, and `capabilityGaps` |
| **Short-term Implementation Cost** | Small (~150 LOC), but forces every downstream stage (physics, Motion QA, mocap import, retargeting, emotion overlay) to invent ad-hoc conventions and re-do plumbing | Moderate (~500 LOC pure contract + neutral fixtures + tests), immediately unblocks downstream stages with zero rework |
| **Serialized JSON Footprint** | Smaller for trivial rigs, larger when duplicating tracks per constraint | Compact (~3–6 KiB for a 15-joint biped + contact clip), well within `.pi3d` 4 MiB cap |

**Decision**: Adopt **Option B** — keep `schema: 'pi3d/v1'` untouched and introduce the minimal optional versioned `animation` (`version: 1`) block with pure-math validation and evaluation.

---

## 6. Version Migration & Degradation Policy

1. **Legacy `.pi3d` (`schema: 'pi3d/v1'`, no `animation` field)**:
   - Continues through the existing `evaluateSceneAt()` / `Stage3DEngine` path untouched.
   - `validateSceneAnimation(legacyDoc)` returns `{ ok: true, errors: [], warnings: [], capabilityGaps: [], unitScaleToMeters: 1 }`.
2. **Current v1 (`schema: 'pi3d/v1'`, `animation.version: 1`)**:
   - Full Stage 0–2 deterministic evaluation, stage traceability, unit normalization (`m`/`cm`/`mm` → SI `m`), and preview/headless parity.
3. **Unknown version (`schema !== 'pi3d/v1'` or `animation.version !== 1`)**:
   - `validateSceneAnimation()` and `evaluateCharacterAnimationAt()` return `ok: false` with `{ code: 'unknown_version', severity: 'error' }`.
   - `normalizeSceneWithDiagnostics()` records an explicit warning and preserves the unrecognized `animation.version` so downstream callers can still assert the error instead of silently coercing it to `1`.
   - The original input object is **never mutated**.
4. **Structural errors (`invalid_unit`, `parent_cycle`, `invalid_timebase`)**:
   - Fail closed (`ok: false`) with structured error diagnostics (including `cyclePath` for hierarchy loops); input remains unmodified.
5. **Capability gaps (`missing_wrist_bone` / `missing_required_bone`)**:
   - Reported in both `capabilityGaps[]` and `warnings[]`; affected contact/IK intents mark `degraded: true, phase: 'degraded'` and cleanly fall back to Stage 1 keyframe poses while all other valid joints and rigs continue evaluating normally.

---

## 7. v1 Scope vs Draft Downstream Interfaces

| Capability | Status in This ADR | Contract Location |
| :--- | :--- | :--- |
| Scene/animation versioning, space/units (`m`/`cm`/`mm`), timebase (`fps` + `frameIndex`), neutral biped rig tree, `leftRightMap`, basic clips, 2-bone contact intent IK, stage traces, error/degradation diagnostics | **Implemented (v1)** | `src/contract/animation.ts`, `src/contract/animation-samples.ts` |
| Optional fixed-step physics runtime & rigid-body prop collision adapter | **Draft** (`DraftPhysicsAdapterContract`) | Reserved slot only; no physics engine dependency added |
| Batch frame-by-frame Motion QA analyzer (limits, palm direction, foot roll, multi-frame windows) | **Draft** (`DraftMotionQaInputContract`) | Consumes `EvaluatedAnimationFrame[]` read-only |
| Local mocap (BVH) import, skeleton retargeting, reusable versioned motion assets | **Draft** (`DraftMocapClipContract`) | Consumes `CharacterRigDefinition` + `space` + `timebase` + `rootMotionMode` |
| Reversible emotion/acting overlay & multi-actor handoff choreography | **Draft** (`DraftEmotionOverlayContract`) | Layers atop Stage 1–2 while respecting pinned contacts & locks |
