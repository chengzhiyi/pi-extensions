---
id: pi-3d-blender-render-backend
title: "@chengzhiyi/pi-3d Pluggable RenderBackend & Optional Local Blender Bridge"
layer: architecture
triggers: [pi-3d, blender, cycles, eevee, render-backend, blender-bridge, metal, oidn, subsurface, fuzz, scene3d_render]
updated: "2026-12-28"
status: active
---

# `@chengzhiyi/pi-3d` Pluggable `RenderBackend` & Optional Local Blender Bridge

## 1. Architecture & Boundaries

`@chengzhiyi/pi-3d` uses a pluggable `RenderBackend` abstraction (`packages/3d/src/render/backend.ts`) so interactive WebGL2 remains the zero-install default while creators with local **Blender (>= 4.2)** installed can render the exact same `.pi3d + .glb` scenes offline with Cycles or EEVEE:

| Backend ID | Execution Path | Purpose |
| :--- | :--- | :--- |
| `three-webgl2` (default) | In-browser `Stage3DEngine` + headless Playwright bridge | Instant viewport editing, Gate 1–3 blocking/animatic, fast `scene3d_look` contact sheets; works with zero external binaries. |
| `blender-cycles` (optional) | Host `HostedJobRunner` (`blender` system-binary toolchain) → verified `dist/blender-bridge.py` | Offline path-traced final renders with true GI, Subsurface Scattering, optical refraction, procedural fine surface fuzz, physical DoF, AgX color management, GPU acceleration (Metal / OptiX / CUDA / HIP / oneAPI / CPU) + OpenImageDenoise. |
| `blender-eevee` (optional) | Same host-brokered bridge (`--engine eevee`) | Faster offline raster/raytraced GI preview & sequence rendering. |

**Hard security & licensing invariants**:
- **Zero bundling / clean MIT–GPL boundary**: Blender is never bundled into `pi-webapp` or `@chengzhiyi/pi-3d`. It is invoked strictly as an external user-installed CLI subprocess.
- **No arbitrary code execution**: `@chengzhiyi/pi-3d` never spawns `child_process` for Blender directly. In hosted mode it calls the host `jobs` broker (`toolchain.status`, `jobs.start`, `jobs.status`, `jobs.cancel`). The host builds argv strictly from typed fields, enforces `--background --factory-startup --disable-autoexec --python-exit-code 1`, resolves the host-reviewed `dist/blender-bridge.py` against `dist/resources.json` SHA-256, and never accepts `--python-expr` or arbitrary script paths.
- **Workspace path jail**: Both the host `HostedJobRunner` and `blender-bridge.py` (`resolve_jailed_path` / `resolve_jailed_output`) reject absolute paths, `..`, symlinks escaping the workspace, and disallowed extensions.
- **Graceful degradation**: When local Blender is missing or `< 4.2`, `scene3d_render({ mode: "status" })` reports platform install guidance, `scene3d_look` automatically falls back to `three-webgl2` with a clear notice, and the 3D Stage UI stays 100% functional without errors.

---

## 2. Coordinate, Camera & Timeline Parity (Preview-to-Final 1:1)

### Coordinate Basis Conjugation (Three.js / glTF 2.0 Y-up → Blender Z-up)
Let $B = R_x(+90^\circ)$ map Three.js vectors $(x, y, z)_T \mapsto (x, -z, y)_B$ with $\det(B) = +1$ (right-handed, preserves face winding):
- **Object & hierarchy transforms**: Every primitive mesh created in `blender-bridge.py` transforms its vertices by $B$, and Blender's native glTF importer already outputs vertices in $B$-space. Applying $M_B = B \cdot M_T \cdot B^{-1}$ to every node's `matrix_basis` ensures parent-child hierarchies compose identically: $(B M_{\text{parent}} B^{-1})(B M_{\text{child}} B^{-1}) = B (M_{\text{parent}} M_{\text{child}}) B^{-1}$.
- **Camera orientation & vertical FOV**: Because Blender's camera natively looks down local `-Z` with local `+Y` up (identical to Three.js `PerspectiveCamera`), its world matrix is $M_{\text{cam}, B} = B \cdot M_{\text{cam}, T}$ (no right-side $B^{-1}$). Setting `cam.data.sensor_fit = 'VERTICAL'` and `cam.data.angle = radians(fov)` matches Three.js's vertical FOV across all aspect ratios (`16:9`, `9:16`, `3:4`).
- **Deterministic timeline pre-evaluation**: `buildBlenderRenderPayload` evaluates every target timestamp in Node using `evaluateSceneAt` + `evaluateClipTracksAt` + `evaluateGlbClipTime` and passes the exact `evaluatedFrames` snapshot inside the job JSON payload. All easings, cubic Beziers, Catmull-Rom camera splines, IK/LookAt/spring constraints, acting cues, dynamic `opacity` keyframes, per-GLB isolated NLA clip timings & blend weights (avoiding cross-GLB `frame_set` or action-name collisions), sub-node offsets, and morph weights therefore match Three.js frame-for-frame.
- **One-way `.blend` project export (`export_blend`)**: Creators can export the complete aligned scene (optionally packing external textures/HDRIs via `packResources: true`) to a workspace `.blend` file via the Inspector / Export menu or `scene3d_render({ mode: "export_blend" })` for advanced Blender GUI finishing without maintaining bidirectional `.blend` sync.
- **Zero workspace pollution (ephemeral cleanup)**: Ephemeral `_pi3d_render_job_*.json` payloads and `_pi3d_look_*.png` preview renders are automatically unlinked inside the workspace root by the host `HostedJobRunner` `cleanup` lifecycle once outputs are read (or on failure/cancellation).

---

## 3. Generic Cinematic Material Extensions in `.pi3d`

All material extensions in `Scene3DMaterial` (`packages/3d/src/contract/types.ts`) are style-neutral and backward compatible:
- **Subsurface Scattering**: `subsurface` (`0..1`), `subsurfaceRadius` (`[r, g, b]`), `subsurfaceScale` (`0..5`) → mapped to Principled BSDF Random Walk SSS.
- **Sheen**: `sheen` (`0..1`), `sheenRoughness` (`0..1`), `sheenColor` → mapped to Principled BSDF Sheen Weight / Roughness / Tint (microfiber felt/cloth grazing highlight).
- **Procedural Fine Surface Fuzz**: `fuzz: { enabled, density, length, thickness, roughness, clump, color, seed }` → attaches a deterministic Blender Hair particle system (`render_type='PATH'`, interpolated children) for wool, felt, velvet, or plush silhouettes without baking tens of thousands of static triangles into `.glb` files.

---

## 4. Verified Blender 4.2–5.x Compatibility & Performance Gotchas

Lessons verified on real macOS Blender 5.3.1 (Apple Metal + OpenImageDenoise) runs:

1. **Dynamic OCIO / Engine Enums in Blender 5.x**:
   - Do **not** inspect `scene.view_settings.bl_rna.properties["view_transform"].enum_items` to choose a transform — in Blender 5.x headless startup this can expose only `['NONE']` before OCIO initializes, causing `TypeError` on assignment.
   - Always use a direct `try_set_enum(obj, attr, candidates)` helper (e.g., `["AgX", "ACES 2.0", "ACES 1.3", "Filmic", "Standard"]` for `view_transform`, and `["BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"]` for `scene.render.engine`).
2. **Blender 5.x `use_nodes` Deprecation**:
   - Guard `world.use_nodes = True` and `mat.use_nodes = True` with `if bpy.app.version < (5, 0, 0):` to avoid Blender 5.x/6.0 deprecation warnings and future removals.
3. **`roundedBox` Bevel Geometry**:
   - In `bmesh.ops.bevel`, pass `geom=bm.edges[:] + bm.verts[:]` together with `offset_type='OFFSET'`, `profile=0.5`, `affect='EDGES'`, and follow with `bmesh.ops.recalc_face_normals`. Passing only `bm.edges[:]` causes notched/inset corners.
4. **macOS Apple Silicon First-Run Metal Kernel Warmup**:
   - The very first Cycles Metal render on a machine triggers macOS `MTLCompilerService` to compile and cache Cycles Metal kernels (~2–3.5 minutes once). Subsequent frames reuse the cache and render rapidly (~6–7s for 960×540 @ 32 samples + OIDN; ~2s/frame for 640×360 @ 16 samples in sequences).
   - For fast CI or one-off smoke checks where GPU warmup is undesirable, pass `device: "cpu"` (~4s/frame at 640×360 @ 16 samples).
5. **Packaging & Resource Allowlist**:
   - `packages/3d/scripts/build.mjs` copies `src/render/blender-bridge.py` to `dist/blender-bridge.py` with MIME `text/x-python` and records its SHA-256 in `dist/resources.json`.
   - `scripts/pack.mjs` validates `.py` alongside web assets in `dist/resources.json`, while the host's `hostedAsset` route refuses to serve `.py` over browser HTTP routes.
