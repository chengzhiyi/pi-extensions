# @chengzhiyi/pi-3d

Self-contained Hosted Plugin v2 interactive Web 3D stage, animation & interaction workspace for [pi-webapp](https://github.com/chengzhiyi/pi-webapp), powered by [Three.js](https://threejs.org/) (`three@0.174.0`, MIT).

100% offline & strict-CSP compliant: zero `eval`, zero external CDN requests, and zero modifications required in `pi-webapp`.

## Key Capabilities

- **Blank Studio Canvas & Bundled Showcases**: Opens as a clean blank 3D studio stage (`objects: []`, `background: "auto"`) synced 1:1 with `pi-webapp`'s light/dark design tokens, featuring a Spline-inspired floating chrome (collapsible Outliner, contextual Inspector, interactive 3D Axis View Gizmo, collapsible Timeline) plus one-click offline starter examples: **Light in the Palm · 3D Film** (`palm-light`, 128 objects, 4 optimized GLB assets & 98 keyframe tracks) and **EV Concept Showroom · Interactive** (`ev-showroom`, 70 objects with clickable door/hood/headlight triggers).
- **Drag-and-Drop 3D Model Import**: Drop or pick `.glb`, `.gltf`, `.obj`, or `.stl` models directly onto the canvas. Models are auto-centered, normalized to `y = 0`, converted to `.glb` (preserving embedded `.gltf` animations), and committed to workspace `scenes/`.
- **Embedded GLB Animation Playback (`THREE.AnimationMixer`)**: Automatically discovers embedded `AnimationClip` tracks on import/load (`glbMeta.animations`), lets users switch clips, adjust speed/loop in the Inspector, or control clips via `glbAnimation`. Deterministically synced with the timeline and frame-by-frame video export.
- **GLB Sub-part Tree & Independent Manipulation**: Automatically indexes named GLB sub-nodes (`glbMeta.subNodes`, e.g. `Door_FL`, `Hood`, `Wheel_FL`). Expand them in the Outliner or **double-click** any GLB mesh on the canvas to attach TransformControls Gizmo directly to that sub-part, apply `subNodeOverrides`, or animate sub-parts with `"<objectId>::<subNodeName>"` keyframe tracks and ambient motions.
- **Interactive Click Triggers & State Toggles (`interactions`)**: Define smooth state transitions (e.g. swinging car doors/hoods open on hinge groups, toggling headlights emissive glow, lifting architectural roofs, or switching GLB clips & focus cameras). Toggle **Interact Mode (`I`)** to click 3D parts directly on canvas with hover hints, or trigger any action from the bottom-left interactive dock.
- **Declarative `.pi3d` Scenes & Anti-Z-Fighting Rendering**: Agent creates and patches scenes with 13 standard-unit primitives (`1×1×1` defaults), procedural 3D badge cards, parent-child `group` hierarchies, PBR lighting, deterministic keyframe tracks, and ambient motions (`float`/`spin`/`orbit`/`pulse`). Built-in coplanar depth layering (`polygonOffset`) automatically eliminates flickering on overlapping surfaces (road markings, windows, wall panels).
- **Human-Priority Mouse Controls & Lock Protection**:
  - Orbit/pan/zoom camera (`OrbitControls`) and lock the camera pose;
  - Drag/rotate/scale objects or GLB sub-parts with `TransformControls` (`W`/`E`/`R`) and lock individual objects;
  - `scene3d_patch` never silently overwrites locked or human-modified camera/objects — conflicts are held in a reviewable candidate banner (**Keep Mine** vs **Apply Proposal**).
- **One-Click HD PNG, Optional Offline Blender (Cycles / EEVEE) & Deterministic `pi-video` Export**:
  - Export 1080p/4K PNG (optional transparent alpha background) to download & workspace `scenes/`;
  - Export zero-drop-frame MP4/WebM clips (WebCodecs + `mp4-muxer` / `webm-muxer`, `MediaRecorder` fallback) to workspace `scenes/`, then call `scene3d_video_handoff` for a ready-to-use OpenFilm `film.html` clip snippet for `@chengzhiyi/pi-video`;
  - **Pluggable Offline Render Backends (`RenderBackend`)**: Defaults to fast built-in `three-webgl2` with zero external requirements. When local Blender (>= 4.2) is installed, switch to `blender-cycles` (Apple Metal / CUDA / OptiX / HIP / CPU + OpenImageDenoise) or `blender-eevee` via the Inspector or `scene3d_render` for AgX color management, physical DoF, GI, Subsurface Scattering (`subsurface`), Sheen, and procedural fine surface `fuzz`, exporting PNG frames, H.264 MP4 clips, or editable `.blend` project files (`export_blend`) directly into `scenes/`.

## Agent Tools

| Tool | Purpose |
| :--- | :--- |
| `scene3d_guide` | Return `.pi3d` v1 schema, GLB animation/sub-node syntax, `interactions` hinge best practices, lock rules & `pi-video` workflow |
| `scene3d_read` | Read active stage or open workspace `.pi3d` including human locks, `glbMeta` (animations & sub-nodes), interactions, and exports |
| `scene3d_create` | Create a new 3D stage from declarative JSON (or optional starter preset; defaults to blank stage) |
| `scene3d_patch` | Incrementally update objects, GLB animations/sub-node overrides, lights, camera, environment, timeline tracks/motions & interactions without overwriting human-locked items |
| `scene3d_save` | Commit `.pi3d` to workspace with CAS hash protection |
| `scene3d_video_handoff` | Return latest exported `.mp4`/`.webm`/`.png` workspace path & OpenFilm `film.html` snippet for `@chengzhiyi/pi-video` |
| `scene3d_inspect_world` | Deterministic world-space spatial QA (contact gaps, missing assets, 16:9 / 9:16 safe-zone framing) |
| `scene3d_look` | Deterministic visual inspection & scene diffs (default `three-webgl2`, optional `blender-cycles` / `blender-eevee`) |
| `scene3d_bundle` | Inspect, export, or import self-contained portable `.pi3d` scene bundles with SHA-256 verification |
| `scene3d_render` | Probe local render backends, run/poll/cancel offline Blender PNG frame or PNG/MP4 sequence jobs, or export an editable `.blend` project (`export_blend`) |

## Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `W` / `E` / `R` | Switch TransformControls Gizmo to Move / Rotate / Scale (exits Interact Mode) |
| `I` | Toggle Interact Mode (click 3D parts directly to trigger doors/switches) |
| `F` | Focus camera on selected object or GLB sub-part |
| `Space` | Play / Pause timeline |
| `Delete` / `Backspace` | Delete selected object (or reset pose when a GLB sub-part is selected) |
| `Esc` | Clear selection / close open menus |
| Double-click GLB mesh | Select the clicked named GLB sub-part directly |

## Installation & Usage

### Install from npm (after publish)

```sh
pi install npm:@chengzhiyi/pi-3d
```

### Local Development with `pi-webapp`

```sh
PI_WEBAPP_HOSTED_DEV_ROOTS=../pi-extensions/packages/3d npm run start
```

## Development & Verification

```sh
pnpm --filter @chengzhiyi/pi-3d build
pnpm --filter @chengzhiyi/pi-3d check
pnpm --filter @chengzhiyi/pi-3d test
pnpm --filter @chengzhiyi/pi-3d test:csp
```
