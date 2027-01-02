/**
 * Standalone offline ESM entrypoint for `@chengzhiyi/pi-3d` deterministic rendering (`dist/stage-engine.js`).
 * Consumed by OpenFilm `window.film` pages and headless frame renderers with zero external CDN dependencies.
 */
export {
  Stage3DEngine,
  type AssetLoadStatus,
  type CameraAxesProjection,
  type CameraViewPreset,
  type DeterministicRenderOptions,
  type GizmoMode,
  type InstanceGroupRenderStat,
  type PreparedLocalModel,
  type StageEngineCallbacks,
  type VideoExportOptions,
  type VideoExportResult,
} from './stage-engine.ts';

export {
  createStarterScene,
  normalizeScene,
  normalizeSceneWithDiagnostics,
  type EnvironmentPreset,
  type MaterialBlending,
  type NormalizeSceneDiagnostics,
  type NormalizeSceneResult,
  type RenderQualityPreset,
  type RenderSupersample,
  type Scene3DAoSettings,
  type Scene3DBloomSettings,
  type Scene3DCamera,
  type Scene3DDocument,
  type Scene3DDofSettings,
  type Scene3DEnvironment,
  type Scene3DGradeSettings,
  type Scene3DInteraction,
  type Scene3DLight,
  type Scene3DMaterial,
  type Scene3DObject,
  type Scene3DRenderSettings,
  type Scene3DTimeline,
  type StarterPresetId,
  type ToneMappingMode,
  type Vec3,
} from '../contract/types.ts';

export {
  applyEasing,
  evaluateClipTracksAt,
  evaluateGlbClipTime,
  evaluateSceneAt,
  sampleCatmullRomVec3,
  solveCubicBezier,
  type EvaluatedCameraState,
  type EvaluatedClipWeight,
  type EvaluatedObjectTransform,
  type EvaluatedSceneFrame,
} from '../contract/timeline.ts';

export {
  evaluateAutoBlink,
  evaluateEventEnvelope,
  simulateDeterministicSpring,
  solveLookAtEuler,
  solveTwoBoneIk,
} from '../contract/rig.ts';

export {
  compileActingCueSheet,
  dampedImpactOscillation,
  DEFAULT_ACTING_REPERTOIRE,
  evaluateBipedalLocomotion,
  evaluateCompiledActingAt,
  evaluateLipSyncEnvelope,
  evaluateSceneActingAt,
  reduceKeyframes,
  solveTwoBoneLimb,
  trapezoidSmoothstepEnvelope,
  type ActingCue,
  type ActingEmotionPreset,
  type ActingGesturePreset,
  type ActingHabitSpec,
  type ActingRepertoire,
  type BipedalLocomotionRoute,
  type CharacterProfile,
  type CompiledActingPlan,
  type EvaluatedActingActorState,
  type EvaluatedLocomotionState,
  type Scene3DActingConfig,
} from '../contract/acting.ts';

export {
  ANIMATION_CONTRACT_VERSION,
  evaluateCharacterAnimationAt,
  LENGTH_UNIT_TO_METERS,
  normalizeAnimationSpec,
  resolveSampleTime,
  SUPPORTED_SCENE_SCHEMA,
  VALID_ANIMATION_LENGTH_UNITS,
  validateSceneAnimation,
  type AnimationCapabilityGap,
  type AnimationClipSpec,
  type AnimationDiagnostic,
  type AnimationDiagnosticCode,
  type AnimationLengthUnit,
  type AnimationRootMotionMode,
  type AnimationSampleRequest,
  type AnimationSpaceSpec,
  type AnimationTimebaseSpec,
  type BipedSemanticSlot,
  type CharacterRigDefinition,
  type ContactIntentKind,
  type ContactIntentSpec,
  type ContactPhase,
  type EvaluatedAnimationFrame,
  type EvaluatedContactState,
  type EvaluatedIkStageTrace,
  type EvaluatedJointPose,
  type EvaluatedRigAnimation,
  type EvaluatedStageSnapshot,
  type RigJointDefinition,
  type Scene3DAnimationSpec,
} from '../contract/animation.ts';

export {
  createInvalidAnimationFixture,
  createNeutralBipedContactScene,
  NEUTRAL_BIPED_PROPORTIONS,
  type NeutralBipedProportionId,
} from '../contract/animation-samples.ts';

export * from '../contract/motion-qa.ts';
export * from '../contract/physics-runtime.ts';
export * from '../contract/physical-rig.ts';
export * from '../contract/joint-motors.ts';
export * from '../contract/active-ragdoll.ts';
export * from '../contract/body-balance.ts';
export * from '../contract/locomotion-v2.ts';
export * from '../contract/load-transfer.ts';
export * from '../contract/fall-recover.ts';
export * from '../contract/hand-contact.ts';
export * from '../contract/mocap-bvh.ts';
export * from '../contract/retarget.ts';
export * from '../contract/motion-assets.ts';
export * from '../contract/motion-repair.ts';
export * from '../contract/acting-intent.ts';
export * from '../contract/paired-contact.ts';
export * from '../contract/sequence-plan.ts';

export {
  displayLocalToScreenPixel,
  displayLocalToWorld,
  DisplaySurfaceRuntime,
  evaluateDisplaySurfaceStateAt,
  formatVirtualClock,
  paintDesktopWindow,
  screenPixelToDisplayLocal,
  worldToScreenPixel,
  type EvaluatedDisplaySurfaceState,
} from './display-surface.ts';
