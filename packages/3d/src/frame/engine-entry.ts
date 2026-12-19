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
