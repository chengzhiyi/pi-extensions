#!/usr/bin/env python3
"""
Deterministic, style-neutral headless Blender (>= 4.2 / 5.x) character forging script for `@chengzhiyi/pi-3d`.

- Runs strictly headless (`--background --factory-startup --disable-autoexec`).
- Supports dual open-source CC0 base-mesh archetypes (zero commercial image-to-3D dependencies):
  1. `mpfb`: MPFB2 CC0 parametric quad-topology human (`hm08`) + smooth head-to-body ratio stylization
     + canonical `pi3d-biped-v1` 53-bone five-finger skeleton + ARKit/FACS core shape keys.
  2. `stylized-base` / `custom-mesh`: Blender Studio CC0 stylized quad base meshes (cached in
     `~/.pi-3d/packs/blender-studio/`) or a workspace-jailed custom `.glb`/`.blend` base mesh.
- Builds two-layer physical eyes, anatomically zoned Random-Walk SSS skin, layered volumetric
  garments (with cached CC0 4K PBR + Data-Transfer bone weights), lightweight WebGL hair preview cap,
  and a `.groom.json` sidecar so `blender-bridge.py` activates native Blender 5.3 Hair Curves,
  True Displacement, and Micro-Fuzz automatically during Cycles/EEVEE offline renders.
- Strictly jails all workspace reads/writes inside the current working directory.
"""

import argparse
import json
import math
import os
import sys
from pathlib import Path

import bmesh
import bpy
from mathutils import Matrix, Vector

# Canonical MPFB2 game_engine -> pi3d-biped-v1 semantic slot mapping
GAME_ENGINE_TO_PI3D_BONE = {
    "Root": "root",
    "pelvis": "pelvis",
    "spine_01": "spine",
    "spine_02": "spine_mid",
    "spine_03": "chest",
    "neck_01": "neck",
    "head": "head",
    "clavicle_l": "shoulder_l",
    "upperarm_l": "upper_arm_l",
    "lowerarm_l": "elbow_l",
    "hand_l": "hand_l",
    "clavicle_r": "shoulder_r",
    "upperarm_r": "upper_arm_r",
    "lowerarm_r": "elbow_r",
    "hand_r": "hand_r",
    "thigh_l": "hip_l",
    "calf_l": "knee_l",
    "foot_l": "foot_l",
    "ball_l": "toe_l",
    "thigh_r": "hip_r",
    "calf_r": "knee_r",
    "foot_r": "foot_r",
    "ball_r": "toe_r",
}

# Mapping from canonical ARKit core blendshape names -> MPFB2 expression unit relative target paths
ARKIT_TO_MPFB_EXPRESSION = {
    "eyeBlinkLeft": ["expression/units/eyes/eye-left-closure"],
    "eyeBlinkRight": ["expression/units/eyes/eye-right-closure"],
    "browInnerUp": ["expression/units/eyebrows/eyebrows-left-inner-up", "expression/units/eyebrows/eyebrows-right-inner-up"],
    "browDownLeft": ["expression/units/eyebrows/eyebrows-left-down"],
    "browDownRight": ["expression/units/eyebrows/eyebrows-right-down"],
    "browOuterUpLeft": ["expression/units/eyebrows/eyebrows-left-extern-up"],
    "browOuterUpRight": ["expression/units/eyebrows/eyebrows-right-extern-up"],
    "jawOpen": ["expression/units/mouth/mouth-open-wide"],
    "mouthSmileLeft": ["expression/units/mouth/mouth-smile-left"],
    "mouthSmileRight": ["expression/units/mouth/mouth-smile-right"],
    "mouthFrownLeft": ["expression/units/mouth/mouth-frown-left"],
    "mouthFrownRight": ["expression/units/mouth/mouth-frown-right"],
    "mouthPucker": ["expression/units/mouth/mouth-pucker"],
    "mouthFunnel": ["expression/units/mouth/mouth-funnel"],
    "cheekSquintLeft": ["expression/units/cheek/cheek-squint-left"],
    "cheekSquintRight": ["expression/units/cheek/cheek-squint-right"],
}


def log_progress(text: str) -> None:
    print(f"PI3D_PROGRESS {text}", flush=True)


def parse_cli_args() -> argparse.Namespace:
    argv = sys.argv
    argv = argv[argv.index("--") + 1 :] if "--" in argv else []
    p = argparse.ArgumentParser(description="pi-3d headless Blender character forge")
    p.add_argument("--spec", required=True)
    p.add_argument("--output", required=True)
    p.add_argument("--groom-output", default="")
    p.add_argument("--preview-output", default="")
    p.add_argument("--packs-dir", default="")
    p.add_argument("--cleanup-spec", default="0")
    return p.parse_args(argv)


def resolve_jailed_path(workspace_root: Path, rel_path: str, must_exist: bool = False) -> Path:
    ws_real = workspace_root.resolve()
    if not rel_path or "\0" in rel_path or "\\" in rel_path or rel_path.startswith("/") or ".." in Path(rel_path).parts:
        raise ValueError(f"Unsafe workspace path: {rel_path}")
    target = (ws_real / rel_path).resolve()
    target.relative_to(ws_real)
    if must_exist and not target.is_file():
        raise FileNotFoundError(f"Workspace file not found: {rel_path}")
    return target


def srgb_hex(hex_str: str | None, fallback: str = "#808080", alpha: float = 1.0) -> tuple[float, float, float, float]:
    raw = (hex_str or fallback).strip()
    if not raw.startswith("#") or len(raw) != 7:
        raw = fallback
    r, g, b = int(raw[1:3], 16) / 255.0, int(raw[3:5], 16) / 255.0, int(raw[5:7], 16) / 255.0
    def lin(c): return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    return (lin(r), lin(g), lin(b), alpha)


def clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(v)))


def find_bsdf(mat: bpy.types.Material | None):
    """Locale-safe Principled BSDF lookup (handles non-English OS locales in Blender 5.x)."""
    if mat is None or not getattr(mat, "node_tree", None):
        return None
    return next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)


def strip_metal_unsafe_ao_nodes(mat: bpy.types.Material | None) -> int:
    """Neutralize ShaderNodeAmbientOcclusion nodes that cause ~9-16x blowup on Cycles Metal GPUs (Blender 5.x)."""
    if mat is None or not getattr(mat, "node_tree", None):
        return 0
    nt = mat.node_tree
    removed = 0
    for n in list(nt.nodes):
        if n.type == "AMBIENT_OCCLUSION":
            col_in = n.inputs.get("Color")
            src = col_in.links[0].from_socket if (col_in is not None and col_in.is_linked) else None
            rgb = None
            if src is None:
                rgb = nt.nodes.new("ShaderNodeRGB")
                rgb.outputs[0].default_value = tuple(col_in.default_value) if col_in is not None else (1.0, 1.0, 1.0, 1.0)
            for out_s in n.outputs:
                for lk in list(out_s.links):
                    to_s = lk.to_socket
                    nt.links.remove(lk)
                    nt.links.new(src if src is not None else rgb.outputs[0], to_s)
            nt.nodes.remove(n)
            removed += 1
    return removed


def insert_hsv_grade_on_bsdf(mat: bpy.types.Material | None, hue: float = 0.5, sat: float = 1.0, val: float = 1.0) -> None:
    """Non-destructively grade a material's Principled BSDF Base Color in HSV space."""
    if mat is None or not getattr(mat, "node_tree", None):
        return
    nt = mat.node_tree
    for n in list(nt.nodes):
        if n.type == "BSDF_PRINCIPLED":
            bc = n.inputs.get("Base Color")
            if bc is None:
                continue
            hsv = nt.nodes.new("ShaderNodeHueSaturation")
            hsv.inputs["Hue"].default_value = clamp(hue, 0.0, 1.0)
            hsv.inputs["Saturation"].default_value = clamp(sat, 0.0, 2.0)
            hsv.inputs["Value"].default_value = clamp(val, 0.1, 3.0)
            if bc.is_linked:
                src_sock = bc.links[0].from_socket
                nt.links.remove(bc.links[0])
                nt.links.new(src_sock, hsv.inputs["Color"])
            else:
                hsv.inputs["Color"].default_value = tuple(bc.default_value)
            nt.links.new(hsv.outputs["Color"], bc)


def resolve_packs_dir(cli_arg: str) -> Path:
    raw = cli_arg.strip() or os.environ.get("PI3D_PACKS_DIR", "").strip()
    if raw:
        return Path(raw).expanduser().resolve()
    return (Path.home() / ".pi-3d" / "packs").resolve()


def resolve_pack_dir(packs_dir: Path, pack_ref: str) -> Path | None:
    if not pack_ref or ":" not in pack_ref:
        return None
    source, rest = pack_ref.split(":", 1)
    asset_id, resolution = (rest.split("@", 1) if "@" in rest else (rest, ""))
    for seg in (source, asset_id, resolution):
        if ".." in seg or "/" in seg or "\\" in seg or "\0" in seg:
            return None
    if source in ("polyhaven", "ambientcg"):
        res = resolution or ("2K-JPG" if source == "ambientcg" else "2k")
        cand = (packs_dir / "pbr" / source / asset_id / res).resolve()
        try:
            cand.relative_to(packs_dir)
        except ValueError:
            return None
        return cand if cand.is_dir() else None
    if source == "blender-studio":
        cand = (packs_dir / "blender-studio" / asset_id).resolve()
        try:
            cand.relative_to(packs_dir)
        except ValueError:
            return None
        return cand if cand.is_dir() else None
    return None


def resolve_pbr_pack_maps(pack_dir: Path) -> dict[str, Path]:
    """Discover PBR maps from pack.json or ambientCG/Poly Haven filenames (*_Color.jpg, *_NormalGL.jpg, etc.)."""
    maps: dict[str, Path] = {}
    manifest = pack_dir / "pack.json"
    if manifest.is_file():
        try:
            pack_meta = json.loads(manifest.read_text(encoding="utf-8"))
            raw_maps = pack_meta.get("maps") or {}
            for slot in ("color", "normal", "roughness", "displacement", "ao"):
                entry = raw_maps.get(slot)
                fname = entry["file"] if isinstance(entry, dict) else entry
                if isinstance(fname, str) and fname and "/" not in fname and "\\" not in fname and ".." not in fname:
                    fp = pack_dir / fname
                    if fp.is_file():
                        maps[slot] = fp
        except Exception:
            pass
    for fp in sorted(pack_dir.iterdir()):
        if not fp.is_file() or fp.suffix.lower() not in (".jpg", ".jpeg", ".png", ".webp", ".exr"):
            continue
        low = fp.name.lower()
        if "color" not in maps and ("_color." in low or "_diffuse." in low or low.startswith("color.")):
            maps["color"] = fp
        elif "normal" not in maps and ("_normalgl." in low or "_nor_gl" in low or "_normal." in low or low.startswith("normal.")):
            maps["normal"] = fp
        elif "roughness" not in maps and ("_roughness." in low or "_rough" in low or low.startswith("roughness.")):
            maps["roughness"] = fp
        elif "displacement" not in maps and ("_displacement." in low or "_disp" in low or "_height." in low or low.startswith("displacement.")):
            maps["displacement"] = fp
    return maps


STUDIO_PACK_ALIASES = {
    "human-base-meshes": "human-base-meshes-bundle-v1.0.0",
}


def resolve_studio_blend(packs_dir: Path, pack_ref: str) -> Path:
    """Resolve a cached Blender Studio `.blend` rig/base-mesh from `~/.pi-3d/packs/blender-studio/`."""
    _, rest = pack_ref.split(":", 1) if ":" in pack_ref else ("blender-studio", pack_ref)
    raw_id = rest.split("@", 1)[0]
    asset_id = STUDIO_PACK_ALIASES.get(raw_id, raw_id)
    studio_root = (packs_dir / "blender-studio").resolve()

    cand_dirs: list[Path] = []
    for name in (asset_id, raw_id):
        if ".." in name or "/" in name or "\\" in name or "\0" in name:
            continue
        d = (studio_root / name).resolve()
        try:
            d.relative_to(studio_root)
            if d.is_dir() and d not in cand_dirs:
                cand_dirs.append(d)
        except ValueError:
            pass
    if studio_root.is_dir():
        for d in sorted(studio_root.glob(f"{raw_id}*")):
            if d.is_dir():
                rd = d.resolve()
                try:
                    rd.relative_to(studio_root)
                    if rd not in cand_dirs:
                        cand_dirs.append(rd)
                except ValueError:
                    pass

    for cand_dir in cand_dirs:
        manifest = cand_dir / "pack.json"
        if manifest.is_file():
            try:
                meta = json.loads(manifest.read_text(encoding="utf-8"))
                entry = meta.get("entryBlend")
                if isinstance(entry, str) and entry and ".." not in entry and not entry.startswith("/"):
                    fp = (cand_dir / entry).resolve()
                    fp.relative_to(cand_dir)
                    if fp.is_file():
                        return fp
            except Exception:
                pass
        blends = sorted(cand_dir.rglob("*.blend"))
        if blends:
            return blends[0]

    # Also support flat cached filenames like `ellie_v1.blend` / `rain_v4.blend`
    for name in (asset_id, raw_id):
        flat_name = f"{name.replace('-', '_')}.blend"
        flat_fp = (studio_root / flat_name).resolve()
        try:
            flat_fp.relative_to(studio_root)
            if flat_fp.is_file():
                return flat_fp
        except ValueError:
            pass

    raise RuntimeError(
        f"Blender Studio pack '{pack_ref}' is not cached under {studio_root}. "
        f"Run scene3d_material_pack(mode='sync', packRef='{pack_ref}') first."
    )


def enable_mpfb(packs_dir: Path):
    ext_root = packs_dir / "mpfb" / "blender_extensions"
    mpfb_dir = ext_root / "user_default" / "mpfb"
    if not (mpfb_dir / "__init__.py").is_file():
        # Also accept unpacked directly under packs_dir/mpfb/extension/mpfb
        alt = packs_dir / "mpfb" / "extension" / "mpfb"
        if (alt / "__init__.py").is_file():
            mpfb_dir = alt
        else:
            raise RuntimeError(
                f"MPFB2 pack is not cached at {mpfb_dir}. Run scene3d_material_pack(mode='sync', packRef='mpfb:v2.0.18') first."
            )

    repo_dir = mpfb_dir.parent
    mod_prefix = "bl_ext.user_default.mpfb"
    try:
        bpy.ops.preferences.addon_enable(module=mod_prefix)
    except Exception:
        # Dynamically register isolated local pack directory as a Blender 4.2+/5.x extension repo (zero env var required!)
        import addon_utils
        import importlib
        repos = bpy.context.preferences.extensions.repos
        repo_module = "pi3d_mpfb"
        repo = repos.get(repo_module)
        if repo is None:
            repo = repos.new(name=repo_module, module=repo_module, custom_directory=str(repo_dir))
        else:
            repo.use_custom_directory = True
            repo.custom_directory = str(repo_dir)
        addon_utils.extensions_refresh(ensure_wheels=False)
        mod_prefix = f"bl_ext.{repo.module}.mpfb"
        bpy.ops.preferences.addon_enable(module=mod_prefix)

    import importlib
    HumanService = importlib.import_module(f"{mod_prefix}.services.humanservice").HumanService
    LocationService = importlib.import_module(f"{mod_prefix}.services.locationservice").LocationService
    TargetService = importlib.import_module(f"{mod_prefix}.services.targetservice").TargetService
    return HumanService, TargetService, LocationService


def get_vg_coords(obj: bpy.types.Object, vg_name: str, threshold: float = 0.5) -> list[Vector]:
    vg = obj.vertex_groups.get(vg_name)
    if vg is None:
        return []
    out = []
    for v in obj.data.vertices:
        for g in v.groups:
            if g.group == vg.index and g.weight >= threshold:
                out.append(v.co.copy())
                break
    return out


def vg_center_and_radius(obj: bpy.types.Object, vg_name: str) -> tuple[Vector, float]:
    pts = get_vg_coords(obj, vg_name, 0.25)
    if not pts:
        return Vector((0.0, 0.0, 0.0)), 0.015
    c = sum(pts, Vector((0.0, 0.0, 0.0))) / len(pts)
    r = max((p - c).length for p in pts)
    return c, r


def apply_mpfb_targets(bm_obj: bpy.types.Object, TargetService, LocationService, target_weights: dict[str, float]) -> None:
    targets_root = Path(LocationService.get_mpfb_data()) / "targets"
    for rel, weight in target_weights.items():
        if abs(weight) < 1e-4:
            continue
        p = targets_root / f"{rel}.target"
        if not p.exists():
            p = targets_root / f"{rel}.target.gz"
        if p.exists():
            TargetService.load_target(bm_obj, str(p), weight=weight)


def stylize_mpfb_human(bm_obj: bpy.types.Object, spec: dict) -> dict:
    # Bake current MPFB shape keys into base coordinates before smooth global proportion styling
    if bm_obj.data.shape_keys:
        deps = bpy.context.evaluated_depsgraph_get()
        eval_obj = bm_obj.evaluated_get(deps)
        emesh = eval_obj.to_mesh()
        coords = [v.co.copy() for v in emesh.vertices]
        eval_obj.to_mesh_clear()
        bm_obj.shape_key_clear()
        for v, co in zip(bm_obj.data.vertices, coords):
            v.co = co

    target_height = clamp(spec.get("heightMeters", 1.72), 0.4, 2.3)
    target_ratio = clamp(spec.get("headToBodyRatio", 6.5), 2.5, 8.5)
    stylization = clamp(spec.get("stylization", 0.5), 0.0, 1.0)

    # Measure natural head-to-body ratio before head-scale pass
    body_pts = get_vg_coords(bm_obj, "body", 0.5)
    min_z, max_z = min(p.z for p in body_pts), max(p.z for p in body_pts)
    raw_h = max(0.1, max_z - min_z)
    neck_c, _ = vg_center_and_radius(bm_obj, "joint-neck")
    head_c, _ = vg_center_and_radius(bm_obj, "joint-head")
    leye_c, leye_r = vg_center_and_radius(bm_obj, "helper-l-eye")
    reye_c, reye_r = vg_center_and_radius(bm_obj, "helper-r-eye")
    mouth_c, _ = vg_center_and_radius(bm_obj, "joint-mouth")
    raw_chin_z = mouth_c.z - abs(leye_c.x - reye_c.x) * 0.52
    raw_head_h = max(0.08, max_z - raw_chin_z)
    raw_body_below_neck = max(0.1, neck_c.z - min_z)

    # Closed-form head scale multiplier to match desired `headToBodyRatio` cleanly
    desired_head_frac = 1.0 / target_ratio
    raw_head_frac = raw_head_h / raw_h
    head_scale = clamp((desired_head_frac / max(0.06, raw_head_frac)) * (1.0 + 0.12 * stylization), 0.85, 2.75)
    head_width_mult = 1.0 + 0.05 * stylization

    neck_z = neck_c.z
    head_span = max(0.06, (head_c.z - neck_z) * 1.15)
    pivot = Vector((0.0, neck_c.y, neck_z))

    def smoothstep(t: float) -> float:
        t = clamp(t, 0.0, 1.0)
        return t * t * (3.0 - 2.0 * t)

    for v in bm_obj.data.vertices:
        p = v.co
        if p.z > neck_z - 0.035:
            t = smoothstep((p.z - (neck_z - 0.03)) / (head_span + 0.035))
            if t > 0.0:
                sx = 1.0 + (head_scale * head_width_mult - 1.0) * t
                sy = 1.0 + (head_scale - 1.0) * t
                sz = 1.0 + (head_scale * 0.96 - 1.0) * t
                d = p - pivot
                v.co = Vector((pivot.x + d.x * sx, pivot.y + d.y * sy, pivot.z + d.z * sz))

    # Gentle uniform eye-socket stylization
    eye_sock_scale = 1.0 + 0.12 * stylization * clamp((spec.get("facialFeatures") or {}).get("eyeScale", 0.5), 0.0, 1.0)
    if abs(eye_sock_scale - 1.0) > 1e-3:
        leye_c, leye_r = vg_center_and_radius(bm_obj, "helper-l-eye")
        reye_c, reye_r = vg_center_and_radius(bm_obj, "helper-r-eye")
        for v in bm_obj.data.vertices:
            p = v.co.copy()
            for ec, er in ((leye_c, leye_r), (reye_c, reye_r)):
                d = p - ec
                dist = d.length
                falloff = er * 2.15
                if dist < falloff:
                    w = (0.5 + 0.5 * math.cos(math.pi * dist / falloff)) ** 1.3
                    p = ec + d * (1.0 + (eye_sock_scale - 1.0) * w)
            v.co = p

    # Optional relaxed arm drop for stylized silhouette
    arm_drop = clamp(spec.get("relaxedArmDropDeg", 0.0), 0.0, 55.0)
    if arm_drop > 0.5:
        lsho, _ = vg_center_and_radius(bm_obj, "joint-l-shoulder")
        rsho, _ = vg_center_and_radius(bm_obj, "joint-r-shoulder")
        sho_z = 0.5 * (lsho.z + rsho.z)
        sho_x = max(abs(lsho.x), abs(rsho.x))
        rad = math.radians(arm_drop)
        for v in bm_obj.data.vertices:
            p = v.co
            ax = abs(p.x)
            if ax > sho_x * 0.88 and p.z < sho_z + 0.08:
                sign = 1.0 if p.x > 0 else -1.0
                piv = Vector((sign * sho_x, lsho.y, sho_z))
                blend = smoothstep((ax - sho_x * 0.88) / max(0.01, sho_x * 0.42))
                ang = sign * rad * blend
                ca, sa = math.cos(ang), math.sin(ang)
                d = p - piv
                v.co = Vector((piv.x + d.x * ca + d.z * sa, piv.y + d.y - abs(d.x) * 0.12 * blend, piv.z - d.x * sa + d.z * ca))

    # Normalize exact height & ground feet at Z=0
    body_pts = get_vg_coords(bm_obj, "body", 0.5)
    min_z, max_z = min(p.z for p in body_pts), max(p.z for p in body_pts)
    cur_h = max(0.1, max_z - min_z)
    scale_all = target_height / cur_h
    for v in bm_obj.data.vertices:
        v.co = Vector((v.co.x * scale_all, v.co.y * scale_all, (v.co.z - min_z) * scale_all))
    bm_obj.data.update()

    leye_c, leye_r = vg_center_and_radius(bm_obj, "helper-l-eye")
    reye_c, reye_r = vg_center_and_radius(bm_obj, "helper-r-eye")
    neck_c, _ = vg_center_and_radius(bm_obj, "joint-neck")
    head_c, _ = vg_center_and_radius(bm_obj, "joint-head")
    mouth_c, _ = vg_center_and_radius(bm_obj, "joint-mouth")
    body_pts = get_vg_coords(bm_obj, "body", 0.5)
    head_top = max(p.z for p in body_pts)
    chin_z = mouth_c.z - abs(leye_c.x - reye_c.x) * 0.52
    head_h = max(0.08, head_top - chin_z)

    return {
        "height": head_top,
        "head_height": head_h,
        "head_to_body_ratio": round(head_top / head_h, 2),
        "leye_c": leye_c,
        "leye_r": leye_r,
        "reye_c": reye_c,
        "reye_r": reye_r,
        "neck_c": neck_c,
        "head_c": head_c,
        "mouth_c": mouth_c,
        "head_top": head_top,
        "eye_sep": abs(leye_c.x - reye_c.x),
    }


def extract_submesh_by_vg(src_obj: bpy.types.Object, name: str, vg_names: list[str]) -> bpy.types.Object:
    vg_indices = {src_obj.vertex_groups[g].index for g in vg_names if g in src_obj.vertex_groups}
    src_mesh = src_obj.data
    vert_ok = set()
    for v in src_mesh.vertices:
        if any(g.group in vg_indices and g.weight > 0.35 for g in v.groups):
            vert_ok.add(v.index)

    bm = bmesh.new()
    bm.from_mesh(src_mesh)
    bm.verts.ensure_lookup_table()
    bm.faces.ensure_lookup_table()
    del_faces = [f for f in bm.faces if not all(v.index in vert_ok for v in f.verts)]
    bmesh.ops.delete(bm, geom=del_faces, context="FACES")
    loose = [v for v in bm.verts if len(v.link_faces) == 0]
    bmesh.ops.delete(bm, geom=loose, context="VERTS")

    new_mesh = bpy.data.meshes.new(name)
    bm.to_mesh(new_mesh)
    bm.free()
    new_mesh.polygons.foreach_set("use_smooth", [True] * len(new_mesh.polygons))
    new_mesh.update()
    obj = bpy.data.objects.new(name, new_mesh)
    bpy.context.collection.objects.link(obj)
    return obj


def transfer_weights_and_parent(mesh_obj: bpy.types.Object, rig_obj: bpy.types.Object, source_body: bpy.types.Object) -> None:
    """Bind a sculpted garment or body submesh to the canonical rig via nearest-surface Data Transfer."""
    for vg in source_body.vertex_groups:
        if vg.name not in mesh_obj.vertex_groups:
            mesh_obj.vertex_groups.new(name=vg.name)
    dt = mesh_obj.modifiers.new("WeightTransfer", "DATA_TRANSFER")
    dt.object = source_body
    dt.use_vert_data = True
    dt.data_types_verts = {"VGROUP_WEIGHTS"}
    dt.vert_mapping = "POLYINTERP_NEAREST"
    bpy.context.view_layer.objects.active = mesh_obj
    try:
        bpy.ops.object.modifier_apply(modifier=dt.name)
    except Exception:
        mesh_obj.modifiers.remove(dt)
    arm_mod = mesh_obj.modifiers.new("Armature", "ARMATURE")
    arm_mod.object = rig_obj
    mesh_obj.parent = rig_obj


def add_arkit_shape_keys(body_obj: bpy.types.Object, landmarks: dict) -> list[str]:
    """Attach canonical ARKit core facial blendshapes directly to the character body mesh."""
    body_obj.shape_key_add(name="Basis", from_mix=False)
    leye_c, leye_r = landmarks["leye_c"], landmarks["leye_r"]
    reye_c, reye_r = landmarks["reye_c"], landmarks["reye_r"]
    mouth_c = landmarks["mouth_c"]
    eye_sep = max(0.03, landmarks["eye_sep"])

    created = []
    for sk_name in ARKIT_TO_MPFB_EXPRESSION.keys():
        kb = body_obj.shape_key_add(name=sk_name, from_mix=False)
        created.append(sk_name)
        for i, v in enumerate(body_obj.data.vertices):
            p = v.co.copy()
            if sk_name in ("eyeBlinkLeft", "eyeBlinkRight"):
                ec, er = (leye_c, leye_r) if "Left" in sk_name else (reye_c, reye_r)
                d = p - ec
                if d.length < er * 1.45 and p.y < ec.y and p.z > ec.z - er * 0.1:
                    w = math.exp(-2.8 * (d.length / (er * 1.45)) ** 2)
                    p.z -= er * 0.72 * w
            elif sk_name == "jawOpen":
                dm = p - mouth_c
                if dm.length < eye_sep * 0.85 and p.z < mouth_c.z + eye_sep * 0.04 and p.y < mouth_c.y + eye_sep * 0.5:
                    w = math.exp(-2.4 * (dm.length / (eye_sep * 0.85)) ** 2)
                    p.z -= eye_sep * 0.24 * w
            elif sk_name in ("mouthSmileLeft", "mouthSmileRight"):
                sign = 1.0 if "Left" in sk_name else -1.0
                corner = Vector((sign * eye_sep * 0.34, mouth_c.y - eye_sep * 0.08, mouth_c.z))
                dc = (p - corner).length
                if dc < eye_sep * 0.42:
                    w = math.exp(-3.0 * (dc / (eye_sep * 0.42)) ** 2)
                    p.z += eye_sep * 0.11 * w
                    p.x += sign * eye_sep * 0.07 * w
            elif sk_name in ("mouthFrownLeft", "mouthFrownRight"):
                sign = 1.0 if "Left" in sk_name else -1.0
                corner = Vector((sign * eye_sep * 0.34, mouth_c.y - eye_sep * 0.08, mouth_c.z))
                dc = (p - corner).length
                if dc < eye_sep * 0.42:
                    w = math.exp(-3.0 * (dc / (eye_sep * 0.42)) ** 2)
                    p.z -= eye_sep * 0.10 * w
            elif sk_name == "browInnerUp":
                bc = Vector((0.0, leye_c.y - leye_r * 0.8, 0.5 * (leye_c.z + reye_c.z) + leye_r * 1.25))
                db = (p - bc).length
                if db < eye_sep * 0.52:
                    w = math.exp(-2.8 * (db / (eye_sep * 0.52)) ** 2)
                    p.z += eye_sep * 0.09 * w
            elif sk_name in ("browDownLeft", "browDownRight"):
                ec, er = (leye_c, leye_r) if "Left" in sk_name else (reye_c, reye_r)
                bc = Vector((ec.x, ec.y - er * 0.8, ec.z + er * 1.25))
                db = (p - bc).length
                if db < eye_sep * 0.46:
                    w = math.exp(-2.8 * (db / (eye_sep * 0.46)) ** 2)
                    p.z -= eye_sep * 0.08 * w
            elif sk_name in ("browOuterUpLeft", "browOuterUpRight"):
                sign = 1.0 if "Left" in sk_name else -1.0
                ec, er = (leye_c, leye_r) if "Left" in sk_name else (reye_c, reye_r)
                bc = Vector((ec.x + sign * eye_sep * 0.25, ec.y - er * 0.7, ec.z + er * 1.25))
                db = (p - bc).length
                if db < eye_sep * 0.42:
                    w = math.exp(-2.8 * (db / (eye_sep * 0.42)) ** 2)
                    p.z += eye_sep * 0.09 * w
            elif sk_name in ("mouthPucker", "mouthFunnel"):
                dm = (p - mouth_c).length
                if dm < eye_sep * 0.42 and p.y < mouth_c.y + eye_sep * 0.2:
                    w = math.exp(-3.0 * (dm / (eye_sep * 0.42)) ** 2)
                    p.x *= (1.0 - 0.22 * w)
                    p.y -= eye_sep * 0.09 * w
            elif sk_name in ("cheekSquintLeft", "cheekSquintRight"):
                ec, er = (leye_c, leye_r) if "Left" in sk_name else (reye_c, reye_r)
                cc = Vector((ec.x, ec.y - er * 0.4, ec.z - er * 1.2))
                dc = (p - cc).length
                if dc < eye_sep * 0.50:
                    w = math.exp(-2.8 * (dc / (eye_sep * 0.50)) ** 2)
                    p.z += eye_sep * 0.08 * w
            kb.data[i].co = p
    return created


def build_skin_material(name: str, skin_spec: dict) -> bpy.types.Material:
    mat = bpy.data.materials.new(name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.subsurface_method = "RANDOM_WALK"
    bsdf.inputs["Base Color"].default_value = srgb_hex(skin_spec.get("baseColor"), "#D5A082")
    bsdf.inputs["Subsurface Weight"].default_value = clamp(skin_spec.get("subsurface", 0.44), 0.0, 1.0)
    bsdf.inputs["Subsurface Scale"].default_value = clamp(skin_spec.get("subsurfaceScale", 0.012), 0.001, 0.1)
    bsdf.inputs["Subsurface Radius"].default_value = (1.0, 0.35, 0.19)
    bsdf.inputs["Roughness"].default_value = 0.48
    bsdf.inputs["Coat Weight"].default_value = 0.07
    bsdf.inputs["Coat Roughness"].default_value = 0.32
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    vcol = nt.nodes.new("ShaderNodeVertexColor")
    vcol.layer_name = "SkinZoneColor"
    nt.links.new(vcol.outputs["Color"], bsdf.inputs["Base Color"])
    return mat


def paint_skin_zones(body_obj: bpy.types.Object, landmarks: dict, skin_spec: dict) -> None:
    mesh = body_obj.data
    attr = mesh.color_attributes.new(name="SkinZoneColor", type="BYTE_COLOR", domain="CORNER")
    base_col = Vector(srgb_hex(skin_spec.get("baseColor"), "#D5A082")[:3])
    blush_col = Vector(srgb_hex(skin_spec.get("blushColor"), "#D46E5A")[:3])
    lip_col = Vector(srgb_hex(skin_spec.get("lipColor"), "#B45D54")[:3])
    blush_strength = clamp(skin_spec.get("blushStrength", 0.25), 0.0, 1.0)

    leye_c, reye_c, mouth_c = landmarks["leye_c"], landmarks["reye_c"], landmarks["mouth_c"]
    eye_sep = max(0.03, landmarks["eye_sep"])
    eye_z = 0.5 * (leye_c.z + reye_c.z)
    eye_y = 0.5 * (leye_c.y + reye_c.y)
    cheek_z = mouth_c.z + (eye_z - mouth_c.z) * 0.44
    cheek_x = eye_sep * 0.62
    cheek_rad = eye_sep * 0.55

    for poly in mesh.polygons:
        for li in poly.loop_indices:
            p = mesh.vertices[mesh.loops[li].vertex_index].co
            col = base_col.copy()
            for sign in (-1.0, 1.0):
                d = (p - Vector((sign * cheek_x, eye_y - eye_sep * 0.05, cheek_z))).length
                if d < cheek_rad and p.y < 0.0:
                    col = col.lerp(blush_col, math.exp(-3.0 * (d / cheek_rad) ** 2) * blush_strength)
            lip_d2 = (abs(p.x) / (eye_sep * 0.34)) ** 2 + (abs(p.z - mouth_c.z) / (eye_sep * 0.13)) ** 2
            if lip_d2 < 1.15 and p.y < eye_y + 0.02:
                col = col.lerp(lip_col, math.exp(-2.8 * lip_d2) * 0.70)
            attr.data[li].color = (col.x, col.y, col.z, 1.0)


def create_eye_pair(landmarks: dict, eye_spec: dict, rig_obj: bpy.types.Object | None) -> list[bpy.types.Object]:
    created = []
    outer_hex = eye_spec.get("irisOuterColor", "#1E0C05")
    for side, ec, er in (("L", landmarks["leye_c"], landmarks["leye_r"]), ("R", landmarks["reye_c"], landmarks["reye_r"])):
        mesh = bpy.data.meshes.new(f"Eye_{side}_mesh")
        bm = bmesh.new()
        bmesh.ops.create_uvsphere(bm, u_segments=32, v_segments=20, radius=er * 0.98)
        bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(math.radians(-90.0), 3, "X"))
        bm.to_mesh(mesh)
        bm.free()
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
        obj = bpy.data.objects.new(f"Eye_{side}", mesh)
        bpy.context.collection.objects.link(obj)
        obj.location = ec

        mat = bpy.data.materials.new(f"Eye_{side}_mat")
        bsdf = find_bsdf(mat)
        if bsdf is not None:
            bsdf.inputs["Base Color"].default_value = srgb_hex(outer_hex, "#1E0C05")
            bsdf.inputs["Roughness"].default_value = 0.06
            bsdf.inputs["Coat Weight"].default_value = 1.0
            bsdf.inputs["Coat Roughness"].default_value = 0.02
        obj.data.materials.append(mat)
        if rig_obj is not None and "head" in rig_obj.data.bones:
            obj.parent = rig_obj
            obj.parent_type = "BONE"
            obj.parent_bone = "head"
            obj.matrix_parent_inverse = (rig_obj.matrix_world @ rig_obj.pose.bones["head"].matrix).inverted()
        created.append(obj)
    return created


def build_garment_shell(body_obj: bpy.types.Object, gspec: dict, landmarks: dict, packs_dir: Path, idx: int) -> bpy.types.Object:
    kind = gspec.get("kind", "sweater")
    h = landmarks["height"]
    neck_z = landmarks["neck_c"].z
    if kind == "cardigan":
        z_min, z_max, off, thick, open_w, flare = h * 0.35, neck_z - 0.008, 0.010, 0.006, 0.022, 0.0
    elif kind == "dress":
        z_min, z_max, off, thick, open_w, flare = h * 0.24, neck_z - 0.010, 0.004, 0.003, 0.0, 0.022
    elif kind == "trousers":
        z_min, z_max, off, thick, open_w, flare = h * 0.05, h * 0.52, 0.008, 0.004, 0.0, 0.0
    else:  # sweater / collar
        z_min, z_max, off, thick, open_w, flare = h * 0.45, neck_z - 0.006, 0.011, 0.0075, 0.0, 0.0

    bm = bmesh.new()
    bm.from_mesh(body_obj.data)
    bm.verts.ensure_lookup_table()
    bm.faces.ensure_lookup_table()
    keep = {
        v.index
        for v in bm.verts
        if z_min <= v.co.z <= z_max and not (open_w > 0.0 and v.co.y < 0.0 and abs(v.co.x) < open_w)
    }
    bmesh.ops.delete(bm, geom=[f for f in bm.faces if not all(v.index in keep for v in f.verts)], context="FACES")
    bmesh.ops.delete(bm, geom=[v for v in bm.verts if len(v.link_faces) == 0], context="VERTS")
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    for v in bm.verts:
        v.normal_update()
    for v in bm.verts:
        extra = flare * (max(0.0, (z_max - v.co.z) / max(0.05, z_max - z_min)) ** 1.4) if flare > 0 else 0.0
        v.co += v.normal * (off + extra)
    for _ in range(2):
        bmesh.ops.smooth_vert(bm, verts=bm.verts[:], factor=0.42, use_axis_x=True, use_axis_y=True, use_axis_z=True)

    gname = gspec.get("id") or f"Garment_{kind}_{idx}"
    mesh = bpy.data.meshes.new(f"{gname}_mesh")
    bm.to_mesh(mesh)
    bm.free()
    mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    mesh.update()
    obj = bpy.data.objects.new(gname, mesh)
    bpy.context.collection.objects.link(obj)

    sol = obj.modifiers.new("Thick", "SOLIDIFY")
    sol.thickness = thick
    sol.offset = 0.8
    sol.use_rim = True
    bpy.context.view_layer.objects.active = obj
    try:
        bpy.ops.object.modifier_apply(modifier=sol.name)
    except Exception:
        pass

    mat = bpy.data.materials.new(f"{gname}_mat")
    bsdf = find_bsdf(mat)
    if bsdf is not None:
        bsdf.inputs["Base Color"].default_value = srgb_hex(gspec.get("baseColor"), "#345078")
        bsdf.inputs["Roughness"].default_value = 0.92 if gspec.get("weave") else 0.88
        if "Specular IOR Level" in bsdf.inputs and gspec.get("weave"):
            bsdf.inputs["Specular IOR Level"].default_value = 0.10
        bsdf.inputs["Sheen Weight"].default_value = clamp(gspec.get("sheen", 0.90), 0.0, 1.0)
        bsdf.inputs["Sheen Roughness"].default_value = 0.55

    # Attach cached CC0 PBR maps if present locally (supports pack.json + ambientCG *Color/*NormalGL names)
    pack_dir = resolve_pack_dir(packs_dir, gspec.get("materialPackRef") or "")
    if pack_dir is not None and bsdf is not None:
        try:
            maps = resolve_pbr_pack_maps(pack_dir)
            nt = mat.node_tree
            for slot, target_name, non_color in (("normal", "Normal", True), ("roughness", "Roughness", True)):
                fp = maps.get(slot)
                if fp is not None and fp.is_file():
                    img = bpy.data.images.load(str(fp), check_existing=True)
                    if non_color:
                        img.colorspace_settings.name = "Non-Color"
                    tex = nt.nodes.new("ShaderNodeTexImage")
                    tex.image = img
                    if slot == "normal":
                        nrm = nt.nodes.new("ShaderNodeNormalMap")
                        nt.links.new(tex.outputs["Color"], nrm.inputs["Color"])
                        nt.links.new(nrm.outputs["Normal"], bsdf.inputs["Normal"])
                    else:
                        nt.links.new(tex.outputs["Color"], bsdf.inputs["Roughness"])
        except Exception:
            pass

    obj.data.materials.append(mat)
    return obj


def build_round_glasses(landmarks: dict, acc_spec: dict, rig_obj: bpy.types.Object | None) -> list[bpy.types.Object]:
    """Generate clean, non-clipping fitted round spectacles seated ahead of eyes/nose bridge."""
    leye_c, reye_c = landmarks["leye_c"], landmarks["reye_c"]
    mid = 0.5 * (leye_c + reye_c)
    eye_half_sep = max(0.015, 0.5 * (leye_c - reye_c).length)
    lens_r = eye_half_sep * 0.94
    lens_cx = eye_half_sep * 1.12
    rim_t = max(0.001, eye_half_sep * 0.036)
    bridge_c = Vector((mid.x, mid.y - eye_half_sep * 0.85, mid.z - eye_half_sep * 0.08))

    mat_metal = bpy.data.materials.new("Accessory_GlassesFrame_mat")
    bsdf = find_bsdf(mat_metal)
    if bsdf is not None:
        bsdf.inputs["Base Color"].default_value = srgb_hex(acc_spec.get("color"), "#8D7A62")
        bsdf.inputs["Metallic"].default_value = clamp(acc_spec.get("metallic", 0.92), 0.0, 1.0)
        bsdf.inputs["Roughness"].default_value = clamp(acc_spec.get("roughness", 0.24), 0.02, 1.0)

    def make_wire(name: str, pts: list[Vector], cyclic: bool = False, depth: float = rim_t) -> bpy.types.Object:
        cd = bpy.data.curves.new(name, "CURVE")
        cd.dimensions = "3D"
        cd.bevel_depth = depth
        cd.bevel_resolution = 4
        sp = cd.splines.new("POLY")
        sp.points.add(len(pts) - 1)
        for i, p in enumerate(pts):
            sp.points[i].co = (p.x, p.y, p.z, 1.0)
        sp.use_cyclic_u = cyclic
        o = bpy.data.objects.new(name, cd)
        bpy.context.collection.objects.link(o)
        o.data.materials.append(mat_metal)
        # Convert curve to mesh so glTF exports reliably across Blender versions
        deps = bpy.context.evaluated_depsgraph_get()
        eval_o = o.evaluated_get(deps)
        mesh_data = bpy.data.meshes.new_from_object(eval_o)
        bpy.data.objects.remove(o, do_unlink=True)
        mobj = bpy.data.objects.new(name, mesh_data)
        bpy.context.collection.objects.link(mobj)
        mobj.data.materials.clear()
        mobj.data.materials.append(mat_metal)
        if rig_obj is not None and "head" in rig_obj.data.bones:
            mobj.parent = rig_obj
            mobj.parent_type = "BONE"
            mobj.parent_bone = "head"
            mobj.matrix_parent_inverse = (rig_obj.matrix_world @ rig_obj.pose.bones["head"].matrix).inverted()
        return mobj

    created: list[bpy.types.Object] = []
    for side, sx in (("L", 1.0), ("R", -1.0)):
        c = bridge_c + Vector((sx * lens_cx, 0.0, 0.0))
        rim_pts = [
            c + Vector((math.cos(2.0 * math.pi * i / 32) * lens_r * 1.02, -0.004 * sx * math.cos(2.0 * math.pi * i / 32), math.sin(2.0 * math.pi * i / 32) * lens_r * 0.94))
            for i in range(32)
        ]
        created.append(make_wire(f"Accessory_GlassesRim_{side}", rim_pts, cyclic=True))
        hinge = c + Vector((sx * lens_r * 1.02, 0.0, lens_r * 0.18))
        ear = mid + Vector((sx * eye_half_sep * 2.25, eye_half_sep * 2.1, 0.01))
        created.append(make_wire(f"Accessory_GlassesTemple_{side}", [hinge, hinge + Vector((0.0, eye_half_sep * 0.8, 0.0)), ear], cyclic=False, depth=rim_t * 0.85))
    bx = lens_cx - lens_r * 0.98
    created.append(make_wire(
        "Accessory_GlassesBridge",
        [bridge_c + Vector((-bx, 0.0, lens_r * 0.15)), bridge_c + Vector((0.0, -0.004, lens_r * 0.25)), bridge_c + Vector((bx, 0.0, lens_r * 0.15))],
        cyclic=False,
        depth=rim_t * 0.9,
    ))
    return created


def build_hair_preview_cap(scalp_obj: bpy.types.Object, hair_spec: dict, rig_obj: bpy.types.Object | None) -> bpy.types.Object:
    """Lightweight dark sculpted hair preview cap exported inside `.glb` for fast WebGL2 staging; automatically hidden by `blender-bridge.py` when Cycles Hair Curves activate."""
    bm = bmesh.new()
    bm.from_mesh(scalp_obj.data)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    for v in bm.verts:
        v.normal_update()
        v.co += v.normal * 0.008
    mesh = bpy.data.meshes.new("Character_HairPreviewCap_mesh")
    bm.to_mesh(mesh)
    bm.free()
    mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    cap = bpy.data.objects.new("Character_HairPreviewCap", mesh)
    bpy.context.collection.objects.link(cap)
    mel = clamp(hair_spec.get("melanin", 0.95), 0.0, 1.0)
    shade = clamp(0.18 * (1.0 - mel * 0.85), 0.01, 0.4)
    mat = bpy.data.materials.new("HairPreviewCap_mat")
    bsdf = find_bsdf(mat)
    if bsdf is not None:
        bsdf.inputs["Base Color"].default_value = (shade, shade * 0.72, shade * 0.55, 1.0)
        bsdf.inputs["Roughness"].default_value = 0.55
    cap.data.materials.append(mat)
    if rig_obj is not None and "head" in rig_obj.data.bones:
        cap.parent = rig_obj
        cap.parent_type = "BONE"
        cap.parent_bone = "head"
        cap.matrix_parent_inverse = (rig_obj.matrix_world @ rig_obj.pose.bones["head"].matrix).inverted()
    return cap


def forge_mpfb_character(spec: dict, packs_dir: Path) -> tuple[dict, list[str], list[str]]:
    HumanService, TargetService, LocationService = enable_mpfb(packs_dir)
    default_macro = TargetService.get_default_macro_info_dict()
    macro = dict(default_macro)
    eth = spec.get("ethnicity") or {}
    build = spec.get("bodyBuild") or {}
    macro.update({
        "age": clamp(spec.get("age", 0.45), 0.05, 1.0),
        "gender": clamp(spec.get("gender", 0.5), 0.0, 1.0),
        "weight": clamp(build.get("weight", 0.48), 0.0, 1.0),
        "muscle": clamp(build.get("muscle", 0.45), 0.0, 1.0),
        "proportions": clamp(build.get("proportions", 0.50), 0.0, 1.0),
        "race": {
            "asian": clamp(eth.get("eastAsian", 0.34), 0.0, 1.0),
            "caucasian": clamp(eth.get("caucasian", 0.33), 0.0, 1.0),
            "african": clamp(eth.get("african", 0.33), 0.0, 1.0),
        },
    })
    raw_human = HumanService.create_human(
        mask_helpers=False,
        detailed_helpers=True,
        extra_vertex_groups=True,
        feet_on_ground=True,
        scale=0.1,
        macro_detail_dict=macro,
    )

    ff = spec.get("facialFeatures") or {}
    eye_s = clamp(ff.get("eyeScale", 0.4), 0.0, 1.0)
    cheek_s = clamp(ff.get("cheekFullness", 0.2), 0.0, 1.0)
    nose_s = clamp(ff.get("noseSoftness", 0.2), 0.0, 1.0)
    smile_s = clamp(ff.get("smileRest", 0.3), 0.0, 1.0)
    apply_mpfb_targets(raw_human, TargetService, LocationService, {
        "eyes/l-eye-scale-incr": eye_s,
        "eyes/r-eye-scale-incr": eye_s,
        "eyes/l-eye-height2-incr": eye_s * 0.65,
        "eyes/r-eye-height2-incr": eye_s * 0.65,
        "cheek/l-cheek-volume-incr": cheek_s * 0.45,
        "cheek/r-cheek-volume-incr": cheek_s * 0.45,
        "nose/nose-scale-vert-decr": nose_s * 0.55,
        "nose/nose-scale-depth-decr": nose_s * 0.35,
        "mouth/mouth-angles-up": smile_s,
    })

    landmarks = stylize_mpfb_human(raw_human, spec)

    # Add MPFB2 53-bone game_engine skeleton & normalize bone names to canonical `pi3d-biped-v1`
    rig_obj = HumanService.add_builtin_rig(raw_human, "game_engine", import_weights=True)
    for bone in rig_obj.data.bones:
        if bone.name in GAME_ENGINE_TO_PI3D_BONE:
            bone.name = GAME_ENGINE_TO_PI3D_BONE[bone.name]
    for vg in raw_human.vertex_groups:
        if vg.name in GAME_ENGINE_TO_PI3D_BONE:
            vg.name = GAME_ENGINE_TO_PI3D_BONE[vg.name]
    bone_names = [b.name for b in rig_obj.data.bones]

    # Extract clean skin body & scalp (excluding helper geometry)
    body_obj = extract_submesh_by_vg(raw_human, "Character_Body", ["body"])
    scalp_obj = extract_submesh_by_vg(raw_human, "Character_Scalp", ["scalp"])
    scalp_obj.hide_render = True
    scalp_obj.hide_viewport = True

    paint_skin_zones(body_obj, landmarks, spec.get("skin") or {})
    body_obj.data.materials.append(build_skin_material("Character_Skin", spec.get("skin") or {}))
    transfer_weights_and_parent(body_obj, rig_obj, raw_human)
    shape_keys = add_arkit_shape_keys(body_obj, landmarks)

    # Eyes
    create_eye_pair(landmarks, spec.get("eyes") or {}, rig_obj)

    # Layered volumetric garments
    for idx, gspec in enumerate(spec.get("garments") or []):
        gobj = build_garment_shell(body_obj, gspec, landmarks, packs_dir, idx)
        transfer_weights_and_parent(gobj, rig_obj, raw_human)

    # Accessories (e.g. fitted round glasses)
    for acc in spec.get("accessories") or []:
        if isinstance(acc, dict) and acc.get("kind") == "round-glasses":
            build_round_glasses(landmarks, acc, rig_obj)

    # Lightweight WebGL preview hair cap (Cycles automatically replaces with native Hair Curves via .groom.json!)
    hair_spec = spec.get("hair") or {}
    if hair_spec.get("enabled", True):
        build_hair_preview_cap(scalp_obj, hair_spec, rig_obj)

    # Remove raw helper mesh before glTF export so exported `.glb` is clean & compact
    bpy.data.objects.remove(raw_human, do_unlink=True)
    bpy.data.objects.remove(scalp_obj, do_unlink=True)
    return landmarks, bone_names, shape_keys


def apply_rig_material_grade(grade: dict | None) -> None:
    """Apply non-destructive HSV skin/hair/iris re-grading & sanitize Metal-unsafe AO nodes across loaded materials."""
    for mat in bpy.data.materials:
        strip_metal_unsafe_ao_nodes(mat)
        if not isinstance(grade, dict):
            continue
        low = mat.name.lower()
        if any(tok in low for tok in ("skin", "head", "face", "body")):
            hue = grade.get("skinHue")
            sat = grade.get("skinSat")
            val = grade.get("skinVal")
            if hue is not None or sat is not None or val is not None:
                insert_hsv_grade_on_bsdf(mat, hue=hue if hue is not None else 0.5, sat=sat if sat is not None else 1.0, val=val if val is not None else 1.0)
        elif grade.get("hairColor") and any(tok in low for tok in ("hair", "brow")):
            bsdf = find_bsdf(mat)
            if bsdf is not None and not bsdf.inputs["Base Color"].is_linked:
                bsdf.inputs["Base Color"].default_value = srgb_hex(grade.get("hairColor"), "#1a1412")
        elif grade.get("irisColor") and "eye" in low and "cornea" not in low and "highlight" not in low:
            bsdf = find_bsdf(mat)
            if bsdf is not None and not bsdf.inputs["Base Color"].is_linked:
                bsdf.inputs["Base Color"].default_value = srgb_hex(grade.get("irisColor"), "#2e160a")


def forge_custom_or_stylized_character(spec: dict, workspace_root: Path, packs_dir: Path) -> tuple[dict, list[str], list[str]]:
    archetype = spec.get("archetype", "stylized-base")
    if archetype == "custom-mesh":
        custom_ref = spec.get("customBasePath") or spec.get("customHeadPath") or ""
        src_path = resolve_jailed_path(workspace_root, custom_ref, must_exist=True)
    elif archetype == "studio-rig":
        rig_ref = spec.get("studioRigPackRef") or "blender-studio:snow-v5"
        src_path = resolve_studio_blend(packs_dir, rig_ref)
    else:
        src_path = resolve_studio_blend(packs_dir, "blender-studio:human-base-meshes")

    before = set(bpy.data.objects)
    if src_path.suffix.lower() in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=str(src_path))
    elif src_path.suffix.lower() == ".blend":
        if archetype == "studio-rig":
            # Open full studio rig `.blend` so CloudRig/armature/textures stay intact, then remove stray lights/cameras/backdrops
            bpy.ops.wm.open_mainfile(filepath=str(src_path))
            for o in list(bpy.data.objects):
                if o.type in ("LIGHT", "CAMERA") or o.name.lower().startswith(("light", "lamp", "backdrop", "floor", "ground", "camera", "wgt-")):
                    bpy.data.objects.remove(o, do_unlink=True)
            before = set()
        else:
            gender = clamp(spec.get("gender", 0.5), 0.0, 1.0)
            want_body = "GEO-body_male_stylized" if gender >= 0.5 else "GEO-body_female_stylized"
            with bpy.data.libraries.load(str(src_path), link=False) as (src, dst):
                if want_body in src.objects:
                    wanted = [n for n in (want_body, f"{want_body}.eye.L", f"{want_body}.eye.R") if n in src.objects]
                else:
                    wanted = [n for n in src.objects if "stylized" in n.lower()][:3] or src.objects[:1]
                dst.objects = wanted
            for o in dst.objects:
                if o is not None:
                    bpy.context.collection.objects.link(o)
            # Capture world matrices BEFORE unparenting so child eye.L/eye.R never jump away from sockets!
            bpy.context.view_layer.update()
            newly = [o for o in bpy.data.objects if o not in before]
            world_mats = {o.name: o.matrix_world.copy() for o in newly}
            for o in newly:
                if o.type == "MESH":
                    o.parent = None
                    o.matrix_parent_inverse = Matrix.Identity(4)
                    o.matrix_world = Matrix.Identity(4)
                    o.data.transform(world_mats[o.name])
                    o.data.update()
    else:
        raise ValueError(f"Unsupported custom base mesh extension: {src_path.suffix}")

    imported = [o for o in bpy.data.objects if o not in before]
    # Optional custom sculpted head composite (workspace-jailed `.glb`/`.blend`)
    custom_head_ref = spec.get("customHeadPath")
    if isinstance(custom_head_ref, str) and custom_head_ref.strip() and archetype != "custom-mesh":
        head_path = resolve_jailed_path(workspace_root, custom_head_ref.strip(), must_exist=True)
        pre_head = set(bpy.data.objects)
        if head_path.suffix.lower() in (".glb", ".gltf"):
            bpy.ops.import_scene.gltf(filepath=str(head_path))
        elif head_path.suffix.lower() == ".blend":
            with bpy.data.libraries.load(str(head_path), link=False) as (src, dst):
                dst.objects = [n for n in src.objects]
            for o in dst.objects:
                if o is not None:
                    bpy.context.collection.objects.link(o)
        imported.extend([o for o in bpy.data.objects if o not in pre_head])

    meshes = [o for o in imported if o.type == "MESH" and not o.hide_render]
    if not meshes:
        meshes = [o for o in imported if o.type == "MESH"]
    if not meshes:
        raise RuntimeError(f"No mesh objects found in {src_path.name}")

    apply_rig_material_grade(spec.get("grade"))

    # Normalize overall height & ground feet at Z=0
    target_h = clamp(spec.get("heightMeters", 1.0), 0.4, 2.3)
    deps = bpy.context.evaluated_depsgraph_get()
    all_pts = []
    for o in meshes:
        eo = o.evaluated_get(deps)
        em = eo.to_mesh()
        for v in em.vertices:
            all_pts.append(eo.matrix_world @ v.co)
        eo.to_mesh_clear()
    min_z, max_z = min(p.z for p in all_pts), max(p.z for p in all_pts)
    scale_f = target_h / max(0.05, max_z - min_z)
    for o in imported:
        if o.parent is None:
            o.scale = Vector((o.scale.x * scale_f, o.scale.y * scale_f, o.scale.z * scale_f))
            o.location.z = (o.location.z - min_z) * scale_f
    bpy.context.view_layer.update()

    bone_names = [b.name for o in imported if o.type == "ARMATURE" for b in o.data.bones]
    shape_keys = sorted({kb.name for o in meshes if o.data.shape_keys for kb in o.data.shape_keys.key_blocks if kb.name != "Basis"})
    head_h = target_h / clamp(spec.get("headToBodyRatio", 3.5), 2.5, 8.5)
    landmarks = {
        "height": target_h,
        "head_height": head_h,
        "head_to_body_ratio": round(target_h / head_h, 2),
        "head_top": target_h,
        "head_c": Vector((0.0, 0.0, target_h - head_h * 0.5)),
        "neck_c": Vector((0.0, 0.0, target_h - head_h)),
        "leye_c": Vector((head_h * 0.14, -head_h * 0.32, target_h - head_h * 0.48)),
        "reye_c": Vector((-head_h * 0.14, -head_h * 0.32, target_h - head_h * 0.48)),
        "leye_r": head_h * 0.08,
        "reye_r": head_h * 0.08,
        "mouth_c": Vector((0.0, -head_h * 0.34, target_h - head_h * 0.72)),
        "eye_sep": head_h * 0.28,
    }

    # Build requested garments & accessories on stylized-base / custom-mesh bodies
    primary_body = max(meshes, key=lambda m: len(m.data.vertices))
    rig_obj = next((o for o in imported if o.type == "ARMATURE"), None)
    for idx, gspec in enumerate(spec.get("garments") or []):
        if isinstance(gspec, dict):
            build_garment_shell(primary_body, gspec, landmarks, packs_dir, idx)
    for acc in spec.get("accessories") or []:
        if isinstance(acc, dict) and acc.get("kind") == "round-glasses":
            build_round_glasses(landmarks, acc, rig_obj)

    return landmarks, bone_names, shape_keys


def main() -> int:
    args = parse_cli_args()
    workspace_root = Path.cwd().resolve()
    spec_path = resolve_jailed_path(workspace_root, args.spec, must_exist=True)
    out_glb = resolve_jailed_path(workspace_root, args.output, must_exist=False)
    if out_glb.suffix.lower() != ".glb":
        raise ValueError(f"Output must end with .glb: {args.output}")
    out_glb.parent.mkdir(parents=True, exist_ok=True)

    packs_dir = resolve_packs_dir(args.packs_dir)
    spec = json.loads(spec_path.read_text(encoding="utf-8"))

    bpy.ops.wm.read_factory_settings(use_empty=True)
    log_progress("forging character base (20%)")

    try:
        archetype = spec.get("archetype", "mpfb")
        if archetype == "mpfb":
            landmarks, bone_names, shape_keys = forge_mpfb_character(spec, packs_dir)
        else:
            landmarks, bone_names, shape_keys = forge_custom_or_stylized_character(spec, workspace_root, packs_dir)

        log_progress("exporting glb (70%)")
        bpy.ops.export_scene.gltf(
            filepath=str(out_glb),
            export_format="GLB",
            export_yup=True,
            export_skins=True,
            export_morph=True,
            export_materials="EXPORT",
            export_image_format="JPEG",
        )
        rel_glb = out_glb.relative_to(workspace_root).as_posix()
        print(f"PI3D_OUTPUT_FILE {rel_glb}", flush=True)

        # Write `.groom.json` sidecar so `blender-bridge.py` instantiates Blender 5.3 Hair Curves,
        # True Displacement & Micro-Fuzz automatically during offline Cycles/EEVEE rendering.
        groom_rel = args.groom_output.strip() or f"{rel_glb[:-4]}.groom.json"
        out_groom = resolve_jailed_path(workspace_root, groom_rel, must_exist=False)
        out_groom.parent.mkdir(parents=True, exist_ok=True)
        groom_doc = {
            "schema": "pi3d-character-groom/v1",
            "glbPath": rel_glb,
            "archetype": archetype,
            "rigStandard": spec.get("rigStandard", "pi3d-biped-v1"),
            "bones": bone_names,
            "shapeKeys": shape_keys,
            "landmarks": {
                "height": round(float(landmarks["height"]), 4),
                "headHeight": round(float(landmarks["head_height"]), 4),
                "headToBodyRatio": landmarks["head_to_body_ratio"],
                "eyeSep": round(float(landmarks["eye_sep"]), 4),
            },
            "hairGroom": spec.get("hair") or {},
            "garments": [
                {
                    "id": g.get("id") or f"Garment_{g.get('kind', 'sweater')}_{i}",
                    "kind": g.get("kind"),
                    "baseColor": g.get("baseColor"),
                    "darkColor": g.get("darkColor"),
                    "materialPackRef": g.get("materialPackRef"),
                    "weave": g.get("weave"),
                    "chunkyRibs": g.get("chunkyRibs", True),
                    "displacementScale": g.get("displacementScale", 0.006),
                    "sheen": g.get("sheen", 0.90),
                    "fuzz": g.get("fuzz"),
                }
                for i, g in enumerate(spec.get("garments") or [])
            ],
        }
        out_groom.write_text(json.dumps(groom_doc, indent=2) + "\n", encoding="utf-8")
        print(f"PI3D_OUTPUT_FILE {out_groom.relative_to(workspace_root).as_posix()}", flush=True)

        log_progress("character forge complete (100%)")
        return 0
    finally:
        if args.cleanup_spec == "1" and spec_path.name.startswith("_pi3d_forge_spec_"):
            try:
                spec_path.unlink(missing_ok=True)
            except Exception:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
