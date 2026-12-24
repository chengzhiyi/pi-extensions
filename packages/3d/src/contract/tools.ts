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
        'Create a new interactive Three.js 3D stage. Prefer passing a custom declarative `scene` tailored to the user\'s natural-language request (or patching the active blank stage via `scene3d_patch`). Defaults to a clean blank stage when `scene` is omitted.',
      action: 'create',
      readonly: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          title: { type: 'string', description: 'Scene title.' },
          preset: {
            type: 'string',
            enum: ['blank', 'palm-light', 'ev-showroom', 'hero-stage', 'arch-layers', 'kinetic-showcase'],
            description: 'Optional preset when `scene` is omitted (defaults to `blank`). `palm-light` loads the bundled animated 3D short-film showcase; `ev-showroom` loads an interactive EV concept showroom. Avoid forcing demo presets unless the user explicitly asks for a template.',
          },
          scene: {
            type: 'object',
            description:
              'Declarative `.pi3d` scene object with `background`, `environment`, `camera`, `lights`, `objects` (including `glbAnimation` / `subNodeOverrides`), `timeline` (`tracks` / `ambientMotions`), and `interactions` (click-to-toggle part states such as opening doors). Call `scene3d_guide` for full schema.',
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
          background: { type: 'string', description: 'Hex color (e.g. `#0e1116`), `auto` (sync with host light/dark theme), or `transparent`.' },
          updateCamera: { type: 'object', description: 'Partial camera `{ position, target, fov }`.' },
          upsertCameras: { type: 'object', description: 'Named camera presets map.' },
          removeCameraIds: { type: 'array', items: { type: 'string' } },
          upsertPresets: {
            type: 'object',
            description: 'Reusable pose/expression/camera presets `{ "<id>": { label?, kind?: "pose"|"expression"|"camera", targets: { "<targetId>": { position?, rotation?, scale?, morphs? } }, camera? } }`. Pass `null` value to delete.',
          },
          removePresetIds: { type: 'array', items: { type: 'string' } },
          upsertConstraints: {
            type: 'array',
            items: { type: 'object' },
            description: 'Rig constraints: `lookAt`, `twoBoneIk`, or deterministic 60Hz `spring`.',
          },
          removeConstraintIds: { type: 'array', items: { type: 'string' } },
          upsertCharacters: {
            type: 'array',
            items: { type: 'object' },
            description: 'Style-neutral character profiles (`{ id, objectId, proportions?, channels?, secondaryTargets?, blinkTarget?, lipSyncTarget?, gazeTarget? }`).',
          },
          removeCharacterIds: { type: 'array', items: { type: 'string' } },
          updateActing: {
            type: 'object',
            description: 'Declarative acting repertoires, cueSheet, and bipedal locomotionRoutes (`{ repertoires?, cueSheet?, locomotionRoutes? }`). Pass `null` to clear.',
          },
          updateAnimation: {
            type: 'object',
            description: 'Optional versioned character animation contract (`{ version: 1, space, timebase, rigs, clips?, contacts? }`). Pass `null` to clear.',
          },
          updateCameraRules: {
            type: 'object',
            description: 'Declarative framing/containment QA rules (`{ keepScreenVisible?, stayInsideScreen?, minScreenMargin?, minSubtitleMargin?, maxScreenWidthFraction? }`).',
          },
          updateEnvironment: {
            type: 'object',
            description: 'Partial environment `{ preset, envIntensity, toneMapping: "aces"|"agx"|"neutral"|"none", hdrPath?, grid, floor, fog }`.',
          },
          updateRender: {
            type: 'object',
            description: 'Partial render quality & post-FX settings `{ qualityPreset: "draft"|"studio"|"cinema", supersample: 1|1.5|2, dof, ao, bloom, grade }`.',
          },
          upsertLights: { type: 'array', items: { type: 'object' } },
          removeLightIds: { type: 'array', items: { type: 'string' } },
          upsertObjects: {
            type: 'array',
            items: { type: 'object' },
            description:
              'Objects to add or update (each MUST include `id`). For `glb` objects, also supports `glbAnimation` (`{ clip, speed, loop, startOffset, enabled }`) and `subNodeOverrides` (`{ "<subNodeName>": { position, rotation, scale, visible, color } }`).',
          },
          removeObjectIds: { type: 'array', items: { type: 'string' } },
          setTimeline: {
            type: 'object',
            description: 'Partial `{ duration, fps, loop, cameraPathMode?: "linear"|"catmullRom", audioRef?: { path, offsetSec?, volume? } | null }`.',
          },
          upsertTracks: {
            type: 'array',
            items: { type: 'object' },
            description: 'Keyframe tracks (`position`, `rotation`, `scale`, `opacity`, `morphWeight`, `preset`, `activeCamera`, `cameraPosition`, `cameraTarget`, `cameraFov`, `cameraRoll`, `cameraFocusDistance`, `cameraAperture`). Supports per-keyframe `easing` (`linear|easeIn|easeOut|easeInOut|step|bezier`) & `bezier: [x1,y1,x2,y2]`, `muted`, `locked`, and `cameraPathMode`.',
          },
          removeTrackIds: { type: 'array', items: { type: 'string' } },
          upsertClipTracks: {
            type: 'array',
            items: { type: 'object' },
            description: 'Multi-clip GLB AnimationMixer tracks (`{ id, objectId, clip, startTime, duration?, fadeIn?, fadeOut?, weight?, speed?, loop?, muted? }`).',
          },
          removeClipTrackIds: { type: 'array', items: { type: 'string' } },
          upsertEvents: {
            type: 'array',
            items: { type: 'object' },
            description: 'Timeline event drivers (`{ id, time, label?, actions: [{ targetId, property, delta?, value?, attackSec?, holdSec?, releaseSec? }] }`).',
          },
          removeEventIds: { type: 'array', items: { type: 'string' } },
          upsertBeats: {
            type: 'array',
            items: { type: 'object' },
            description: 'Named timeline beat markers (`{ id, label, time }`).',
          },
          removeBeatIds: { type: 'array', items: { type: 'string' } },
          upsertAmbientMotions: {
            type: 'array',
            items: { type: 'object' },
            description: 'Looping ambient & procedural micro-motions (`float`/`spin`/`orbit`/`pulse`/`breathe`/`autoBlink`). Supports `<objectId>` or `<objectId>::<subNodeOrBone>`.',
          },
          removeAmbientMotionIds: { type: 'array', items: { type: 'string' } },
          upsertInteractions: {
            type: 'array',
            items: { type: 'object' },
            description:
              'Interactive click triggers / state toggles (`{ id, label, triggerId, duration?, easing?, active?, focusCamera?, actions: [{ targetId, rotationDelta?, positionDelta?, scaleMultiplier?, color?, emissive?, emissiveIntensity?, visible?, glbClip? }] }`).',
          },
          removeInteractionIds: { type: 'array', items: { type: 'string' } },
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
        'Return an offline OpenFilm-compatible `window.film` scene HTML template (`filmSceneHtml`) powered by `stage-engine.js` (respecting `humanEdits`, no manual browser export click required), plus any already-exported `.mp4`/`.webm`/`.png` workspace clip snippets.',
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
    {
      name: 'scene3d_inspect_world',
      label: 'Inspect 3D World',
      description:
        'Pure deterministic world-space QA inspector: reports truncation warnings, missing workspace assets (`.glb`/textures/`.hdr`), transparent `depthWrite: true` hazards, world transforms & AABBs, pairwise contact gaps (`contactPairs`), and 16:9 / 9:16 safe-zone framing (`safeZoneNodes`) at specified timestamps.',
      action: 'inspect_world',
      readonly: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sceneId: { type: 'string', description: 'Optional scene draft ID; defaults to active scene.' },
          path: { type: 'string', description: 'Optional workspace-relative `.pi3d` path to inspect directly.' },
          times: {
            type: 'array',
            items: { type: 'number' },
            description: 'Timeline timestamps in seconds to evaluate (default `[0]`, max 16).',
          },
          contactPairs: {
            type: 'array',
            items: {
              type: 'object',
              required: ['source', 'target'],
              properties: {
                source: { type: 'string', description: 'Source object ID.' },
                target: { type: 'string', description: 'Target object ID or `"__floor__"`.' },
              },
            },
            description: 'Object pairs to check for ground contact / floating gaps / penetration.',
          },
          safeZoneNodes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Object IDs to project into 16:9 and 9:16 (`x in [656, 1264]/1920`) framing bounds.',
          },
          cameraRules: {
            type: 'object',
            description: 'Optional per-call camera framing & screen-containment rules (`{ keepScreenVisible?, stayInsideScreen?, minScreenMargin?, minSubtitleMargin?, maxScreenWidthFraction? }`), merged on top of `scene.cameraRules`.',
          },
        },
      },
    },
    {
      name: 'scene3d_look',
      label: 'Look at 3D Stage',
      description:
        'Deterministic visual/structural look & diff tool for a `.pi3d` scene at requested timestamps. Returns evaluated scene framing/material summary, deterministic render bundle spec (and PNG image frames when a headless render bridge is available), plus optional diff against `compareWithPath`.',
      action: 'look',
      readonly: true,
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sceneId: { type: 'string', description: 'Optional scene draft ID; defaults to active scene.' },
          path: { type: 'string', description: 'Optional workspace-relative `.pi3d` path.' },
          times: {
            type: 'array',
            items: { type: 'number' },
            description: 'Timestamps in seconds to inspect/render (default `[0]`, max 8).',
          },
          width: { type: 'integer', minimum: 160, maximum: 3840, description: 'Render width in pixels (default 960).' },
          height: { type: 'integer', minimum: 120, maximum: 2160, description: 'Render height in pixels (default 540).' },
          qualityPreset: {
            type: 'string',
            enum: ['draft', 'studio', 'cinema'],
            description: 'Optional quality preset override.',
          },
          compareWithPath: {
            type: 'string',
            description: 'Optional workspace `.pi3d` or `.png`/`.jpg`/`.webp` path to diff/compare against.',
          },
          showSafeZone: { type: 'boolean', description: 'Include 16:9 & 9:16 safe-zone evaluation/overlay metadata.' },
          grid: { type: 'boolean', description: 'When `true` and multiple `times` are provided, also stitch a labeled multi-timestamp contact sheet PNG.' },
        },
      },
    },
    {
      name: 'scene3d_bundle',
      label: 'Portable 3D Scene Bundle',
      description:
        'Inspect, export, or import a self-contained portable `.pi3d` scene bundle with all referenced `.glb`/textures/`.hdr`/audio assets copied into `./assets/`, SHA-256 checksums, `bundle-manifest.json`, and `assets/manifest.json` provenance.',
      action: 'bundle',
      readonly: false,
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['mode'],
        properties: {
          mode: {
            type: 'string',
            enum: ['inspect', 'export', 'import'],
            description: '`inspect` audits referenced assets & SHA-256 without writing; `export` packages scene + assets into `targetDir` with `./assets/` relative links; `import` verifies checksums & opens a bundle into the workspace.',
          },
          sceneId: { type: 'string', description: 'Optional scene draft ID for `inspect`/`export`.' },
          path: {
            type: 'string',
            description: 'For `inspect`/`export`: workspace `.pi3d` path. For `import`: bundle directory or `bundle-manifest.json` path.',
          },
          targetDir: {
            type: 'string',
            description: 'Workspace-relative target directory for `export` or `import` (e.g. `scenes/bundles/shot-01`).',
          },
          provenance: {
            type: 'object',
            description: 'Optional provenance metadata `{ license?, author?, source?, notes? }` recorded into `bundle-manifest.json` and `assets/manifest.json`.',
          },
        },
      },
    },
  ];
}

export const SCENE3D_GUIDE_TEXT = `# @chengzhiyi/pi-3d Declarative Stage Guide

## 1. Freeform Creation Workflow
- The 3D Stage opens as a **blank studio canvas** so the creator drives the concept.
- Always call \`scene3d_read\` first if a stage is already open (the creator may have imported a \`.glb\` model or placed objects), then use \`scene3d_patch\` to build directly on it, or \`scene3d_create\` with a custom \`scene\` built from scratch.
- Do NOT force built-in demo templates unless the user specifically asks for an example.

## 2. Scene Schema (\`.pi3d\` JSON)
- \`background\`: \`"auto"\` (syncs with host light/dark theme), hex color (e.g. \`"#0e1116"\`), or \`"transparent"\` (for alpha PNG export)
- \`environment\`: \`{ preset: "studio"|"sunset"|"night"|"minimal"|"dawn", envIntensity: 0.9, toneMapping?: "aces"|"agx"|"neutral"|"none", hdrPath?: "scenes/env.hdr", grid: true, floor: { enabled, color, roughness, y }, fog: { color, near, far } | null }\`
- \`render\` (optional): \`{ qualityPreset?: "draft"|"studio"|"cinema", supersample?: 1|1.5|2, dof?: { enabled, focusDistance?, focusTargetId?, aperture? }, ao?: { enabled, intensity?, radius? }, bloom?: { enabled, threshold?, strength?, radius? }, grade?: { vignette?, exposure? } }\`
- \`camera\`: \`{ position: [x,y,z], target: [x,y,z], fov: 40, locked?: boolean }\`
- \`lights\`: array of \`{ id, type: "ambient"|"directional"|"point"|"spot"|"hemisphere", color, intensity, position?, target?, castShadow?, shadowExtent?, shadowBias? }\`
- \`objects\`: array of nodes, each with stable \`id\`:
  - \`type\`: \`"box" | "roundedBox" | "sphere" | "cylinder" | "cone" | "torus" | "torusKnot" | "plane" | "capsule" | "ring" | "icosahedron" | "extrude" | "lathe" | "tube" | "badge" | "photoPlate" | "displaySurface" | "macWindow" | "macFolder" | "mascot" | "glb" | "group"\`
  - **In-screen animated space & narrative primitives**:
    - \`displaySurface\`: interactive high-DPI device screen with dynamic Canvas2D desktop UI (animated wallpaper/time-of-day, live clock, managed windows, typewriter reveal, cursor & click ripples, dock bounce, notifications) AND nested 3D Render-To-Texture so actors referencing \`displaySpace: { screenId, mode: "inside"|"crossing"|"outside", crossProgress?: 0..1, pixelPos?: [px,py] }\` render inside the screen aperture and smoothly cross into the physical room!
    - \`macWindow\`: style-neutral 3D floating window card (\`windowKind\`, \`title\`, \`lines\`, \`progress\`, \`accentColor\`)
    - \`macFolder\`: style-neutral 3D hinged folder (\`label\`, \`openAmount\`, \`badgeCount\`)
    - \`mascot\`: style-neutral articulated 3D character rig (\`mascotStyle\`, \`expression\`, \`bodyColor\`, \`eyeOpen\`, \`mouthOpen\`) driven automatically by \`characters\` + \`acting\` (\`cueSheet\`, \`locomotionRoutes\`).
  - **Sculpted smooth shapes** (prefer these over raw cubes for cars/hardware/furniture!):
    - \`roundedBox\`: chamfered box (\`{ width, height, depth, radius, segments }\`)
    - \`extrude\`: 2D silhouette extruded with bevels (\`{ points: [[x,y],...], holes?: [[[x,y],...]], depth, bevelSize, bevelThickness, bevelSegments, smoothCurve?: true }\`) — ideal for smooth car side silhouettes, aerodynamic wings, architectural cantilevers
    - \`lathe\`: revolved 3D profile (\`{ points: [[radius,y],...], segments }\`) — ideal for sculpted wheel rims, nose cones, speakers, goblets
    - \`tube\`: swept 3D spline pipe (\`{ path: [[x,y,z],...], radius, segments, closed }\`) — ideal for wrap-around LED lightbars, roll-cages, arches
  - **Unit primitive defaults**: when \`geometry\` is omitted, primitives use standard 1-unit dimensions (\`box\`: \`1×1×1\`, \`plane\`: \`1×1\`, \`sphere\`/\`cylinder\`/\`cone\`: diameter \`1\`, height \`1\`), so \`scale: [w, h, d]\` equals exact world size. Prefer either \`geometry: { width, height, depth }\` with \`scale: [1,1,1]\` OR unit \`scale: [w,h,d]\` without mixing both.
  - **Avoid coplanar Z-fighting**: never place two flat surfaces (crosswalks/road markings on roads, windows on walls, rugs on floors) at the exact same plane coordinate; offset layered decals/markings outward by at least \`0.015–0.02\` units above the parent face.
  - \`badge\`: procedural 3D UI/title card (\`geometry: { width, height, text, subtext, accentColor, bgColor, textColor }\`)
  - \`photoPlate\`: offline textured image plane (\`geometry: { width, height, imageSrc, unlit?: true }\`) accepting a workspace-relative / scene-relative (\`./\` / \`../\`) image path or \`data:image/\` URI (defaults to unlit full-brightness rendering; set \`unlit: false\` for lit paper/decals; transparent plates automatically default to \`depthWrite: false\`)
  - \`glb\`: workspace GLB model (\`geometry: { assetPath: "scenes/model.glb" }\` or scene-relative \`./\` / \`../\`). Users can drag & drop \`.glb/.gltf/.obj/.stl\` directly into the canvas — they are stored as \`.glb\` under \`scenes/\` and immediately appear in \`scene3d_read\` with discovered \`glbMeta: { animations: [{ name, duration }], subNodes: [{ name, parentName, isMesh, isBone? }], morphTargets?: [{ meshName, names }] }\`.
    - **Embedded GLB Animation & Multi-Clip Blending**: set \`glbAnimation\` for single-clip playback OR \`timeline.clipTracks\` (\`{ id, objectId, clip, startTime, duration?, fadeIn?, fadeOut?, weight?, speed?, loop? }\`) for deterministic multi-clip crossfade/layering.
    - **GLB Sub-node / Bone & MorphTarget Control**: use \`subNodeOverrides\` (for meshes & \`THREE.Bone\` nodes) and \`morphOverrides: { "Mesh#BlendShape": 0.8 }\`, plus \`morphWeight\` tracks targeting \`"<objectId>::<meshName>#<morphName>"\`.
  - \`presets\` (optional): reusable pose/expression/camera presets applied via \`preset\` timeline tracks or Inspector one-click apply.
  - \`constraints\` (optional): \`lookAt\` (with yaw/pitch clamps), \`twoBoneIk\` (analytic 2-bone limb + contact pinning), and deterministic 60Hz \`spring\` secondary motion.
  - \`position\`, \`rotation\` (radians), \`scale\`: \`[x, y, z]\`
  - \`material\`: \`{ color, metalness, roughness, clearcoat?, clearcoatRoughness?, emissive?, emissiveIntensity?, opacity?, wireframe?, map?, normalMap?, roughnessMap?, metalnessMap?, aoMap?, emissiveMap?, uvRepeat?, uvOffset?, sheen?, sheenRoughness?, sheenColor?, transmission?, ior?, thickness?, envMapIntensity?, depthWrite?, alphaTest?, renderOrder?, blending?: "normal"|"additive" }\` (transparent materials default \`depthWrite: false\` automatically unless explicitly overridden)
- \`timeline\`: \`{ duration, fps, loop, cameraPathMode?: "linear"|"catmullRom", tracks, ambientMotions, clipTracks?, events?, beats?, audioRef? }\`
  - \`tracks\`: \`{ id, targetId: "<objId>"|"<objId>::<subNodeOrBone>"|"<objId>::<mesh>#<morph>"|"__camera__", property: "position"|"rotation"|"scale"|"opacity"|"morphWeight"|"preset"|"activeCamera"|"cameraPosition"|"cameraTarget"|"cameraFov"|"cameraRoll"|"cameraFocusDistance"|"cameraAperture", easing: "linear"|"easeIn"|"easeOut"|"easeInOut"|"step"|"bezier", bezier?: [x1,y1,x2,y2], muted?, locked?, keyframes: [{ time, value, easing?, bezier? }] }\`
  - \`ambientMotions\`: \`{ id, targetId, kind: "float"|"spin"|"orbit"|"pulse"|"breathe"|"autoBlink", speed?, amplitude?, axis?, seed?, interval?, blinkDuration?, morphName? }\`
  - \`events\`: \`{ id, time, label?, actions: [{ targetId, property, delta?, value?, attackSec?, holdSec?, releaseSec? }] }\` (moving \`time\` shifts all coupled actions).
  - \`beats\`: \`{ id, label, time }\` · \`audioRef\`: \`{ path, offsetSec?, volume? }\`.
- \`interactions\`: array of click-to-toggle interactive states (works for BOTH built-from-primitives groups AND imported GLB sub-nodes):
  - \`{ id, label, triggerId: "<objId>"|"<objId>::<subNodeName>", duration?: 0.55, easing?: "easeInOut", active?: false, focusCamera?: { position, target, fov? }, actions: [{ targetId, rotationDelta?: [rx,ry,rz], positionDelta?: [dx,dy,dz], scaleMultiplier?: [sx,sy,sz], color?, emissive?, emissiveIntensity?, opacity?, visible?, glbClip? }] }\`
  - **Hinge best practice (doors / hoods / lids)**: place a \`type: "group"\` pivot at the physical hinge edge (e.g. front edge of a car door), attach the door panel/window/handle meshes as children (\`parentId: "door_fl_hinge"\`) offset by half the door width, and target \`triggerId: "door_fl_hinge"\` + \`rotationDelta: [0, -1.15, 0]\`. Clicking ANY child mesh of the door triggers the smooth swing open/close!

## 3. Human-Priority Lock Rules
- Always call \`scene3d_read\` before patching an existing stage so you know which \`camera\` or \`objects\` are locked or manually adjusted by the user.
- \`scene3d_patch\` NEVER silently overwrites locked or human-modified objects/camera; conflicting changes are queued as a reviewable candidate in the 3D Stage panel.

## 4. Spatial QA & Exporting to @chengzhiyi/pi-video (OpenFilm)
1. Call \`scene3d_inspect_world\` to deterministically verify zero missing assets, zero truncation warnings, clean ground contact (\`contactPairs\`), transparent \`depthWrite\` safety, and 16:9 / 9:16 safe-zone framing (\`safeZoneNodes\`).
2. Call \`scene3d_look\` for deterministic visual/structural inspection and scene diffs.
3. Call \`scene3d_video_handoff\` to get BOTH:
   - An offline OpenFilm \`window.film\` HTML scene (\`filmSceneHtml\`) powered directly by \`stage-engine.js\` (\`waitReady()\` + \`renderDeterministicFrame()\`), requiring zero manual browser Export clicks and honoring \`humanEdits\`.
   - Or, if the user already clicked **Export → Video / HD PNG**, the exact \`scenes/<slug>.mp4\` / \`.png\` OpenFilm clip snippet.
4. Call \`video_open\`, wire the scene HTML or exported clip in \`film.html\`, add narration/captions, and run \`video_render\`.`;
