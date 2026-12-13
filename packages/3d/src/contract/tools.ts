/**
 * Hosted v2 Agent tool descriptors for `@chengzhiyi/pi-3d`.
 */
import type { HostedToolDescriptor } from '@chengzhiyi/pi-web-protocol';

export function scene3dTools(): HostedToolDescriptor[] {
  return [
    {
      name: 'scene3d_guide',
      label: '3D Stage Guide',
      description:
        'Return the `.pi3d` declarative 3D scene/motion schema, object presets, human-lock rules, and the `pi-video` handoff workflow.',
      action: 'guide',
      readonly: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {},
      },
    },
    {
      name: 'scene3d_read',
      label: 'Read 3D Stage',
      description:
        'Read the current 3D stage draft (or open a workspace `.pi3d` file), including locked/human-modified camera & objects and exported PNG/MP4/WebM assets.',
      action: 'read',
      readonly: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sceneId: { type: 'string', description: 'Optional scene draft ID; defaults to the active scene.' },
          path: { type: 'string', description: 'Optional workspace-relative `.pi3d` path (e.g. `scenes/hero.pi3d`).' },
        },
      },
    },
    {
      name: 'scene3d_create',
      label: 'Create 3D Stage',
      description:
        'Create a new interactive Three.js 3D stage with objects, PBR materials, lighting, camera, and declarative timeline animations. Opens in the 3D Stage panel.',
      action: 'create',
      readonly: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', description: 'Scene title.' },
          preset: {
            type: 'string',
            enum: ['hero-stage', 'arch-layers', 'kinetic-showcase'],
            description: 'Optional built-in starter template when `scene` is omitted.',
          },
          scene: {
            type: 'object',
            description:
              'Declarative `.pi3d` scene object with `background`, `environment`, `camera`, `lights`, `objects`, and `timeline` (`tracks` / `ambientMotions`). Call `scene3d_guide` for full schema.',
          },
          workspacePath: {
            type: 'string',
            description: 'Optional workspace-relative `.pi3d` path to save immediately (e.g. `scenes/launch.pi3d`).',
          },
        },
      },
    },
    {
      name: 'scene3d_patch',
      label: 'Patch 3D Stage',
      description:
        'Incrementally update an existing 3D stage (objects, lights, camera, environment, timeline tracks, ambient motions). Human-locked or human-adjusted camera/objects are NEVER silently overwritten; conflicting proposals are held for human review in the UI.',
      action: 'patch',
      readonly: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sceneId: { type: 'string', description: 'Target scene ID; defaults to the active scene.' },
          note: { type: 'string', description: 'Short summary of this change shown to the user.' },
          title: { type: 'string' },
          background: { type: 'string', description: 'Hex color (e.g. `#0b1120`) or `transparent`.' },
          updateCamera: { type: 'object', description: 'Partial camera `{ position, target, fov }`.' },
          upsertCameras: { type: 'object', description: 'Named camera presets map.' },
          updateEnvironment: { type: 'object', description: 'Partial environment `{ preset, envIntensity, grid, floor, fog }`.' },
          upsertLights: { type: 'array', items: { type: 'object' } },
          removeLightIds: { type: 'array', items: { type: 'string' } },
          upsertObjects: {
            type: 'array',
            items: { type: 'object' },
            description: 'Objects to add or update (each MUST include `id`).',
          },
          removeObjectIds: { type: 'array', items: { type: 'string' } },
          setTimeline: { type: 'object', description: 'Partial `{ duration, fps, loop }`.' },
          upsertTracks: { type: 'array', items: { type: 'object' } },
          removeTrackIds: { type: 'array', items: { type: 'string' } },
          upsertAmbientMotions: { type: 'array', items: { type: 'object' } },
          removeAmbientMotionIds: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    {
      name: 'scene3d_save',
      label: 'Save 3D Stage',
      description: 'Commit the current 3D stage draft to a workspace `.pi3d` file with conflict-safe CAS hash checking.',
      action: 'save',
      readonly: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sceneId: { type: 'string', description: 'Target scene ID; defaults to active scene.' },
          path: { type: 'string', description: 'Workspace-relative `.pi3d` path (e.g. `scenes/hero.pi3d`).' },
        },
      },
    },
    {
      name: 'scene3d_video_handoff',
      label: '3D to pi-video Handoff',
      description:
        'Return exported 3D video/image workspace asset paths (`.mp4`/`.webm`/`.png` under `scenes/`) and a ready-to-use OpenFilm `film.html` clip snippet so the agent can assemble a full narrated video via `@chengzhiyi/pi-video`.',
      action: 'video_handoff',
      readonly: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sceneId: { type: 'string', description: 'Target scene ID; defaults to active scene.' },
          filmFolder: { type: 'string', description: 'Target `pi-video` folder (default `videos/stage-3d`).' },
        },
      },
    },
  ];
}

export const SCENE3D_GUIDE_TEXT = `# @chengzhiyi/pi-3d Declarative Stage Guide

## 1. Scene Schema (\`.pi3d\` JSON)
- \`background\`: hex color (e.g. \`"#0b1120"\`) or \`"transparent"\` (for alpha PNG export)
- \`environment\`: \`{ preset: "studio"|"sunset"|"night"|"minimal"|"dawn", envIntensity: 0.9, grid: true, floor: { enabled, color, roughness, y }, fog: { color, near, far } | null }\`
- \`camera\`: \`{ position: [x,y,z], target: [x,y,z], fov: 42, locked?: boolean }\`
- \`lights\`: array of \`{ id, type: "ambient"|"directional"|"point"|"spot"|"hemisphere", color, intensity, position?, castShadow? }\`
- \`objects\`: array of nodes, each with stable \`id\`:
  - \`type\`: \`"box" | "sphere" | "cylinder" | "cone" | "torus" | "torusKnot" | "plane" | "capsule" | "ring" | "icosahedron" | "badge" | "glb" | "group"\`
  - \`badge\`: procedural 3D UI/title card (\`geometry: { width, height, text, subtext, accentColor, bgColor, textColor }\`)
  - \`glb\`: workspace GLB asset (\`geometry: { assetPath: "scenes/model.glb" }\`)
  - \`position\`, \`rotation\` (radians), \`scale\`: \`[x, y, z]\`
  - \`material\`: \`{ color, metalness, roughness, emissive?, emissiveIntensity?, opacity?, wireframe? }\`
- \`timeline\`: \`{ duration, fps, loop, tracks, ambientMotions }\`
  - \`tracks\`: \`{ id, targetId: "<objId>"|"__camera__", property: "position"|"rotation"|"scale"|"opacity"|"cameraPosition"|"cameraTarget"|"cameraFov", easing: "linear"|"easeIn"|"easeOut"|"easeInOut", keyframes: [{ time, value }] }\`
  - \`ambientMotions\`: \`{ id, targetId, kind: "float"|"spin"|"orbit"|"pulse", speed?, amplitude?, axis?: "x"|"y"|"z" }\`

## 2. Human-Priority Lock Rules
- Always call \`scene3d_read\` before patching an existing stage so you know which \`camera\` or \`objects\` are locked or manually adjusted by the user.
- \`scene3d_patch\` NEVER silently overwrites locked or human-modified objects/camera; conflicting changes are queued as a reviewable candidate in the 3D Stage panel.

## 3. Exporting to @chengzhiyi/pi-video (OpenFilm)
1. Ask the user to click **Export Video (pi-video)** (or **Export HD PNG**) in the 3D Stage panel — this renders deterministic, zero-drop frames directly to \`scenes/<slug>.mp4\` (or \`.webm\` / \`.png\`).
2. Call \`scene3d_video_handoff\` to get the exact workspace path and OpenFilm \`film.html\` snippet.
3. Call \`video_open\`, copy/reference the exported 3D clip inside your film folder, add titles/captions/narration, and call \`video_render\`.`;
