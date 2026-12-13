# @chengzhiyi/pi-3d

Self-contained Hosted Plugin v2 interactive 3D stage & motion workspace for [pi-webapp](https://github.com/chengzhiyi/pi-webapp), powered by [Three.js](https://threejs.org/) (MIT).

## Capabilities

- **Zero-intrusion Hosted v2 Plugin**: Self-described via `@chengzhiyi/pi-web-protocol` v2 — load via `PI_WEBAPP_HOSTED_DEV_ROOTS=../pi-extensions/packages/3d` or external plugin registration without modifying `pi-webapp`.
- **Blank Canvas First & Drag-and-Drop 3D Model Import**: Opens as a clean blank 3D studio stage with a Spline-inspired floating chrome (collapsible Outliner, contextual Inspector, 3D Axis View Gizmo, collapsible Timeline). Drop or pick `.glb`, `.gltf`, `.obj`, or `.stl` models directly onto the canvas — models are auto-centered, normalized, and saved as `.glb` under workspace `scenes/` for both manual and Agent editing.
- **Declarative `.pi3d` Scenes & Motion**: Agent freely creates and patches 3D scenes from natural language (13 built-in primitives, procedural 3D badge/display cards, imported workspace `.glb` models, PBR lighting, timeline keyframes & ambient motions) with zero `eval` and zero external CDN requests. Optional example presets stay tucked in the stage menu.
- **Human-Priority Mouse Controls & Lock Protection**:
  - Orbit/pan/zoom camera with mouse (`OrbitControls`) and click **Lock Camera**;
  - Click any object to drag/rotate/scale with `TransformControls` Gizmo (`W`/`E`/`R`) and lock objects individually;
  - `scene3d_patch` never silently overwrites locked or human-adjusted camera/objects — conflicting changes are queued in a reviewable candidate banner (**Keep My Edits** vs **Apply Proposal**).
- **One-Click HD PNG & `pi-video` Handoff**:
  - Export 1080p/4K PNG (optional transparent background) to browser download & workspace `scenes/`;
  - Export deterministic frame-by-frame MP4/WebM video clips (WebCodecs + `mp4-muxer` / `webm-muxer`, MediaRecorder fallback) directly to workspace `scenes/`, then call `scene3d_video_handoff` to generate an OpenFilm `film.html` snippet for `@chengzhiyi/pi-video`.

## Agent Tools

| Tool | Purpose |
| :--- | :--- |
| `scene3d_guide` | Return `.pi3d` schema, presets, lock rules & `pi-video` workflow |
| `scene3d_read` | Read active stage or open workspace `.pi3d` with human-lock status |
| `scene3d_create` | Create a new 3D stage from declarative JSON or built-in starter preset |
| `scene3d_patch` | Incrementally update stage while protecting human-locked/edited items |
| `scene3d_save` | Commit `.pi3d` to workspace with CAS hash protection |
| `scene3d_video_handoff` | Return latest exported `.mp4`/`.webm`/`.png` path & `pi-video` `film.html` clip snippet |

## Development & Verification

```sh
pnpm --filter @chengzhiyi/pi-3d build
pnpm --filter @chengzhiyi/pi-3d check
pnpm --filter @chengzhiyi/pi-3d test
pnpm --filter @chengzhiyi/pi-3d test:csp
```
