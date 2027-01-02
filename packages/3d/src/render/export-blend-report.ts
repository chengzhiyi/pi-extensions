/**
 * Deterministic `.blend` animation export compatibility report builder for `@chengzhiyi/pi-3d` (P1 / T09).
 *
 * Audits every scene track, constraint, procedural feature, and external asset reference before
 * `.blend` export so unsupported tracks/constraints are always itemized explicitly and a partial
 * handoff NEVER claims `completeExport: true`.
 */
import type { Scene3DDocument } from '../contract/types.ts';

export const BLEND_EXPORT_REPORT_SCHEMA = 'pi3d-blend-export-report/v1' as const;

export interface BlendExportUnsupportedItem {
  category: 'track' | 'object' | 'constraint' | 'interaction' | 'render' | 'environment' | 'simulation';
  id: string;
  reason: string;
  handling: 'baked_as_keyframes' | 'unsupported_omitted' | 'partial';
}

export interface BlendExportCompatibilityReport {
  schema: typeof BLEND_EXPORT_REPORT_SCHEMA;
  bakedAnimation: boolean;
  fps: number;
  firstFrame: number;
  endExclusive: number;
  bakedFrames: number;
  bakedChannels: string[];
  bakedConstraints: Array<{ id: string; kind: string; note: string }>;
  unsupportedItems: BlendExportUnsupportedItem[];
  missingAssets: string[];
  packedImages?: number;
  completeExport: boolean;
}

const SUPPORTED_TRACK_PROPERTIES = new Set<string>([
  'position',
  'rotation',
  'scale',
  'opacity',
  'morphWeight',
  'preset',
  'activeCamera',
  'cameraPosition',
  'cameraTarget',
  'cameraFov',
  'cameraRoll',
  'cameraFocusDistance',
  'cameraAperture',
]);

export function analyzeBlendExportCompatibility(
  scene: Scene3DDocument,
  options: {
    bakedAnimation: boolean;
    fps: number;
    firstFrame: number;
    endExclusive: number;
    missingAssets?: readonly string[];
  },
): BlendExportCompatibilityReport {
  const bakedChannels = new Set<string>();
  const bakedConstraints: Array<{ id: string; kind: string; note: string }> = [];
  const unsupportedItems: BlendExportUnsupportedItem[] = [];

  if (options.bakedAnimation) {
    bakedChannels.add('objects.location');
    bakedChannels.add('objects.rotation_euler');
    bakedChannels.add('objects.scale');
    bakedChannels.add('objects.visibility');
    bakedChannels.add('camera.transform');
    bakedChannels.add('camera.lens');
    bakedChannels.add('camera.dof.focus_distance');
    bakedChannels.add('camera.dof.aperture_fstop');
    bakedChannels.add('lights.energy');
    if (scene.objects.some((o) => o.type === 'glb')) {
      bakedChannels.add('glb.subNodes');
      bakedChannels.add('glb.shapeKeys');
      bakedChannels.add('glb.poseBones');
    }
  }

  for (const track of scene.timeline.tracks) {
    if (!SUPPORTED_TRACK_PROPERTIES.has(track.property)) {
      unsupportedItems.push({
        category: 'track',
        id: track.id,
        reason: `Track property "${track.property}" on target "${track.targetId}" has no native Blender F-curve mapping.`,
        handling: 'unsupported_omitted',
      });
    } else if (!options.bakedAnimation) {
      unsupportedItems.push({
        category: 'track',
        id: track.id,
        reason: `Track "${track.id}" (${track.property}) was not baked because bakeAnimation=false (single-frame snapshot export).`,
        handling: 'unsupported_omitted',
      });
    }
  }

  for (const c of scene.constraints ?? []) {
    if (options.bakedAnimation) {
      bakedConstraints.push({
        id: c.id,
        kind: c.type,
        note: `Evaluated per frame into object/bone F-curves rather than live Blender ${c.type} constraint modifier.`,
      });
      unsupportedItems.push({
        category: 'constraint',
        id: c.id,
        reason: `Live rig constraint "${c.type}" is baked as per-frame F-curves, not a native Blender constraint modifier.`,
        handling: 'baked_as_keyframes',
      });
    } else {
      unsupportedItems.push({
        category: 'constraint',
        id: c.id,
        reason: `Rig constraint "${c.type}" is only applied at snapshot time (bakeAnimation=false).`,
        handling: 'unsupported_omitted',
      });
    }
  }

  for (const obj of scene.objects) {
    if (obj.type === 'displaySurface') {
      unsupportedItems.push({
        category: 'object',
        id: obj.id,
        reason: 'displaySurface dynamic Canvas2D desktop UI & nested render-to-texture are Three.js runtime features and are exported as a static proxy mesh.',
        handling: 'unsupported_omitted',
      });
    }
    if (obj.displaySpace) {
      unsupportedItems.push({
        category: 'object',
        id: obj.id,
        reason: `displaySpace (${obj.displaySpace.mode}) screen-crossing aperture masking is not representable as native Blender geometry.`,
        handling: 'unsupported_omitted',
      });
    }
  }

  for (const inter of scene.interactions ?? []) {
    unsupportedItems.push({
      category: 'interaction',
      id: inter.id,
      reason: `Interactive click trigger "${inter.label}" is runtime-only and omitted from static/baked .blend export.`,
      handling: 'unsupported_omitted',
    });
  }

  if (scene.render?.stopMotion?.enabled) {
    unsupportedItems.push({
      category: 'render',
      id: 'render.stopMotion',
      reason: 'Procedural stopMotion surface boil is applied during offline frame rendering and is not baked as mesh modifiers in .blend.',
      handling: 'unsupported_omitted',
    });
  }

  const missingAssets = Array.from(new Set(options.missingAssets ?? []));
  const bakedFrames = options.bakedAnimation ? Math.max(0, options.endExclusive - options.firstFrame) : 0;
  const completeExport = unsupportedItems.length === 0 && missingAssets.length === 0;

  return {
    schema: BLEND_EXPORT_REPORT_SCHEMA,
    bakedAnimation: options.bakedAnimation,
    fps: options.fps,
    firstFrame: options.firstFrame,
    endExclusive: options.endExclusive,
    bakedFrames,
    bakedChannels: Array.from(bakedChannels),
    bakedConstraints,
    unsupportedItems,
    missingAssets,
    completeExport,
  };
}
