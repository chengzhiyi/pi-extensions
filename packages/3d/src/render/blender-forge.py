#!/usr/bin/env python3
"""
Deterministic, style-neutral headless Blender (>= 4.2 / 5.x) character forging script for `@chengzhiyi/pi-3d`.

- Runs strictly headless (`--background --factory-startup --disable-autoexec`).
- Supports style-neutral open-source character forging & import pathways (zero commercial image-to-3D dependencies):
  1. `handcrafted` (built-in, zero external download): zero-uncanny-valley stop-motion / designer-toy
     presets (`needle-felt`, `matte-clay`, `designer-vinyl`) with sculpted cheek/orbital/dimple head mesh,
     soulful bead eyes + softbox catchlights + 3D curved eyelids, feathered overlapping hair locks,
     continuous pole-free raglan sleeves, articulated 5-finger hands, canonical `pi3d-biped-v1` armature,
     and 16 ARKit core shape keys.
  2. `mpfb`: MPFB2 CC0 parametric quad-topology human (`hm08`) + smooth head-to-body ratio stylization
     + canonical `pi3d-biped-v1` skeleton + ARKit/FACS core shape keys.
  3. `stylized-base` / `studio-rig` / `custom-mesh`: Blender Studio cached rigs/base meshes
     (`~/.pi-3d/packs/blender-studio/`) or a workspace-jailed artist-sculpted `.glb`/`.blend` character/head.
- Emits a `.groom.json` sidecar so `blender-bridge.py` activates native Blender Cycles translucent backlit
  wool halos, Hair Curves, pole-free V-stitch knit displacement, brow fuzz, and Micro-Fuzz automatically.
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
from mathutils import Euler, Matrix, Vector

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
        kb.value = 0.0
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


def _hc_set_smooth(mesh: bpy.types.Mesh) -> None:
    if len(mesh.polygons) > 0:
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))


def _hc_make_mat(
    name: str,
    hex_col: str,
    roughness: float = 0.90,
    specular: float = 0.12,
    sheen: float = 0.85,
    subsurface: float = 0.0,
    subsurface_scale: float = 0.011,
    metallic: float = 0.0,
    coat: float = 0.0,
    coat_rough: float = 0.05,
    emission_hex: str | None = None,
    emission_strength: float = 0.0,
    alpha: float = 1.0,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    bsdf = find_bsdf(mat)
    if bsdf is not None:
        bsdf.inputs["Base Color"].default_value = srgb_hex(hex_col, "#cccccc", 1.0)
        bsdf.inputs["Roughness"].default_value = clamp(roughness, 0.01, 1.0)
        if "Specular IOR Level" in bsdf.inputs:
            bsdf.inputs["Specular IOR Level"].default_value = clamp(specular, 0.0, 1.0)
        if "Metallic" in bsdf.inputs:
            bsdf.inputs["Metallic"].default_value = clamp(metallic, 0.0, 1.0)
        if "Sheen Weight" in bsdf.inputs:
            bsdf.inputs["Sheen Weight"].default_value = clamp(sheen, 0.0, 1.0)
        if "Sheen Roughness" in bsdf.inputs:
            bsdf.inputs["Sheen Roughness"].default_value = 0.65
        if subsurface > 0.001 and "Subsurface Weight" in bsdf.inputs:
            bsdf.inputs["Subsurface Weight"].default_value = clamp(subsurface, 0.0, 1.0)
            if "Subsurface Scale" in bsdf.inputs:
                bsdf.inputs["Subsurface Scale"].default_value = clamp(subsurface_scale, 0.001, 0.08)
            if "Subsurface Radius" in bsdf.inputs:
                bsdf.inputs["Subsurface Radius"].default_value = (1.0, 0.38, 0.22)
        if coat > 0.001 and "Coat Weight" in bsdf.inputs:
            bsdf.inputs["Coat Weight"].default_value = clamp(coat, 0.0, 1.0)
            if "Coat Roughness" in bsdf.inputs:
                bsdf.inputs["Coat Roughness"].default_value = clamp(coat_rough, 0.005, 1.0)
        if emission_hex and emission_strength > 0.0 and "Emission Color" in bsdf.inputs:
            bsdf.inputs["Emission Color"].default_value = srgb_hex(emission_hex, "#ffffff", 1.0)
            if "Emission Strength" in bsdf.inputs:
                bsdf.inputs["Emission Strength"].default_value = float(emission_strength)
        if alpha < 0.999 and "Alpha" in bsdf.inputs:
            bsdf.inputs["Alpha"].default_value = clamp(alpha, 0.0, 1.0)
            if hasattr(mat, "blend_method"):
                mat.blend_method = "BLEND"
    return mat


def _hc_bind_to_bone(obj: bpy.types.Object, rig_obj: bpy.types.Object, bone_name: str) -> None:
    """Bind a handcrafted mesh rigidly to a canonical pi3d-biped-v1 bone via clean Armature vertex group."""
    if obj.type != "MESH" or bone_name not in rig_obj.data.bones:
        return
    vg = obj.vertex_groups.get(bone_name) or obj.vertex_groups.new(name=bone_name)
    all_idx = [v.index for v in obj.data.vertices]
    if all_idx:
        vg.add(all_idx, 1.0, "REPLACE")
    arm_mod = obj.modifiers.new("Armature", "ARMATURE")
    arm_mod.object = rig_obj
    obj.parent = rig_obj


def _hc_make_sphere(name: str, mat: bpy.types.Material, loc=(0, 0, 0), scale=(1, 1, 1), rot=(0, 0, 0), u_seg: int = 28, v_seg: int = 18) -> bpy.types.Object:
    mesh = bpy.data.meshes.new(f"{name}_mesh")
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=u_seg, v_segments=v_seg, radius=1.0)
    sx, sy, sz = scale
    rot_m = Euler(rot, "XYZ").to_matrix()
    t_vec = Vector(loc)
    for v in bm.verts:
        p = Vector((v.co.x * sx, v.co.y * sy, v.co.z * sz))
        v.co = (rot_m @ p) + t_vec
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(mesh)
    bm.free()
    _hc_set_smooth(mesh)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mat)
    return obj


def _hc_make_capsule(name: str, mat: bpy.types.Material, radius: float, length: float, loc=(0, 0, 0), rot=(0, 0, 0), scale=(1, 1, 1), segs: int = 20) -> bpy.types.Object:
    mesh = bpy.data.meshes.new(f"{name}_mesh")
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=max(10, segs // 2), radius=radius)
    half = max(0.001, length * 0.5)
    for v in bm.verts:
        v.co.z += half if v.co.z >= 0.0 else -half
    sx, sy, sz = scale
    rot_m = Euler(rot, "XYZ").to_matrix()
    t_vec = Vector(loc)
    for v in bm.verts:
        p = Vector((v.co.x * sx, v.co.y * sy, v.co.z * sz))
        v.co = (rot_m @ p) + t_vec
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(mesh)
    bm.free()
    _hc_set_smooth(mesh)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mat)
    return obj


def _hc_make_lathe(name: str, mat: bpy.types.Material, profile: list[tuple[float, float]], segs: int = 44, scale=(1, 1, 1), loc=(0, 0, 0)) -> bpy.types.Object:
    mesh = bpy.data.meshes.new(f"{name}_mesh")
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    cols = []
    for i in range(segs):
        a = 2.0 * math.pi * i / segs
        x_dir, y_dir = math.sin(a), -math.cos(a)
        col = [bm.verts.new((r * x_dir * scale[0] + loc[0], r * y_dir * scale[1] + loc[1], z * scale[2] + loc[2])) for (r, z) in profile]
        cols.append(col)
    for i in range(segs):
        inext = (i + 1) % segs
        u0, u1 = i / segs, (i + 1) / segs
        for j in range(len(profile) - 1):
            v0, v1 = profile[j][1], profile[j + 1][1]
            try:
                f = bm.faces.new((cols[i][j], cols[inext][j], cols[inext][j + 1], cols[i][j + 1]))
                for lp, uv in zip(f.loops, [(u0, v0), (u1, v0), (u1, v1), (u0, v1)]):
                    lp[uv_layer].uv = uv
            except ValueError:
                pass
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(mesh)
    bm.free()
    _hc_set_smooth(mesh)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mat)
    return obj


def _hc_make_torus(name: str, mat: bpy.types.Material, major: float, minor: float, loc=(0, 0, 0), rot=(0, 0, 0), scale=(1, 1, 1), u_seg: int = 40, v_seg: int = 14) -> bpy.types.Object:
    mesh = bpy.data.meshes.new(f"{name}_mesh")
    bm = bmesh.new()
    rot_m = Euler(rot, "XYZ").to_matrix()
    t_vec = Vector(loc)
    rings = []
    for i in range(u_seg):
        u = 2.0 * math.pi * i / u_seg
        cu, su = math.cos(u), math.sin(u)
        ring = []
        for j in range(v_seg):
            v = 2.0 * math.pi * j / v_seg
            cv, sv = math.cos(v), math.sin(v)
            p = Vector((((major + minor * cv) * cu) * scale[0], ((major + minor * cv) * su) * scale[1], (minor * sv) * scale[2]))
            ring.append(bm.verts.new((rot_m @ p) + t_vec))
        rings.append(ring)
    for i in range(u_seg):
        inext = (i + 1) % u_seg
        for j in range(v_seg):
            jnext = (j + 1) % v_seg
            bm.faces.new((rings[i][j], rings[inext][j], rings[inext][jnext], rings[i][jnext]))
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(mesh)
    bm.free()
    _hc_set_smooth(mesh)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mat)
    return obj


def _hc_make_tube_mesh(name: str, mat: bpy.types.Material, points: list[tuple[float, float, float]], radii: list[float], ring_segs: int = 20, catmull_sub: int = 3) -> bpy.types.Object:
    """Continuous smooth tapered MESH tube with pole-free cylindrical UVs (ideal for seamless raglan sleeves & curves)."""
    mesh = bpy.data.meshes.new(f"{name}_mesh")
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.new("UVMap")
    raw = [Vector(p) for p in points]
    pts: list[Vector] = []
    rads: list[float] = []
    for i in range(len(raw) - 1):
        p0 = raw[max(0, i - 1)]
        p1 = raw[i]
        p2 = raw[i + 1]
        p3 = raw[min(len(raw) - 1, i + 2)]
        r1, r2 = radii[i], radii[i + 1]
        steps = catmull_sub if i < len(raw) - 2 else catmull_sub + 1
        for k in range(steps):
            t = k / catmull_sub
            t2, t3 = t * t, t * t * t
            pos = 0.5 * ((2.0 * p1) + (-p0 + p2) * t + (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3) * t2 + (-p0 + 3.0 * p1 - 3.0 * p2 + p3) * t3)
            pts.append(pos)
            rads.append(r1 * (1.0 - t) + r2 * t)

    n = len(pts)
    tangents = []
    for i in range(n):
        tv = (pts[1] - pts[0]) if i == 0 else ((pts[-1] - pts[-2]) if i == n - 1 else (pts[i + 1] - pts[i - 1]))
        tangents.append(tv.normalized() if tv.length > 1e-6 else Vector((0, 0, -1)))

    ref = Vector((0, 0, 1)) if abs(tangents[0].z) < 0.9 else Vector((1, 0, 0))
    normal = tangents[0].cross(ref).normalized()
    binormal = tangents[0].cross(normal).normalized()

    v_coords = [0.0]
    for i in range(1, n):
        v_coords.append(v_coords[-1] + (pts[i] - pts[i - 1]).length)

    rings = []
    for i in range(n):
        if i > 0:
            rot_q = tangents[i - 1].rotation_difference(tangents[i])
            normal = (rot_q @ normal).normalized()
            binormal = tangents[i].cross(normal).normalized()
        ring = []
        r = max(0.0004, rads[i])
        for j in range(ring_segs):
            ang = 2.0 * math.pi * j / ring_segs
            off = normal * (math.cos(ang) * r) + binormal * (math.sin(ang) * r)
            ring.append(bm.verts.new(pts[i] + off))
        rings.append(ring)

    for i in range(n - 1):
        v0, v1 = v_coords[i], v_coords[i + 1]
        for j in range(ring_segs):
            jnext = (j + 1) % ring_segs
            f = bm.faces.new((rings[i][j], rings[i][jnext], rings[i + 1][jnext], rings[i + 1][j]))
            for lp, uv in zip(f.loops, [(j / ring_segs, v0), ((j + 1) / ring_segs, v0), ((j + 1) / ring_segs, v1), (j / ring_segs, v1)]):
                lp[uv_layer].uv = uv

    v_s = bm.verts.new(pts[0] - tangents[0] * (rads[0] * 0.35))
    v_e = bm.verts.new(pts[-1] + tangents[-1] * (rads[-1] * 0.30))
    for j in range(ring_segs):
        jnext = (j + 1) % ring_segs
        bm.faces.new((v_s, rings[0][jnext], rings[0][j]))
        bm.faces.new((v_e, rings[-1][j], rings[-1][jnext]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(mesh)
    bm.free()
    _hc_set_smooth(mesh)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mat)
    return obj


def _hc_make_sculpted_lock(name: str, mat: bpy.types.Material, points: list[tuple[float, float, float]], widths: list[float], thicknesses: list[float], head_center: Vector, ring_segs: int = 12) -> bpy.types.Object:
    mesh = bpy.data.meshes.new(f"{name}_mesh")
    bm = bmesh.new()
    pts = [Vector(p) for p in points]
    n = len(pts)
    rings = []
    for i in range(n):
        tv = (pts[1] - pts[0]) if i == 0 else ((pts[-1] - pts[-2]) if i == n - 1 else (pts[i + 1] - pts[i - 1]))
        tangent = tv.normalized() if tv.length > 1e-6 else Vector((0, 0, -1))
        rad_out = (pts[i] - head_center).normalized() if (pts[i] - head_center).length > 1e-5 else Vector((0, -1, 0))
        side = tangent.cross(rad_out)
        if side.length < 1e-5:
            side = Vector((1, 0, 0))
        side.normalize()
        normal_out = side.cross(tangent).normalized()
        w, th = widths[i], thicknesses[i]
        ring = []
        for j in range(ring_segs):
            ang = 2.0 * math.pi * j / ring_segs
            ca, sa = math.cos(ang), math.sin(ang)
            r_out_scale = 1.08 if sa > 0 else 0.58
            ring.append(bm.verts.new(pts[i] + side * (ca * w) + normal_out * (sa * th * r_out_scale)))
        rings.append(ring)

    for i in range(n - 1):
        for j in range(ring_segs):
            jnext = (j + 1) % ring_segs
            bm.faces.new((rings[i][j], rings[i][jnext], rings[i + 1][jnext], rings[i + 1][j]))

    v_s = bm.verts.new(pts[0] - (pts[1] - pts[0]).normalized() * (thicknesses[0] * 0.40))
    v_e = bm.verts.new(pts[-1] + (pts[-1] - pts[-2]).normalized() * (thicknesses[-1] * 0.50))
    for j in range(ring_segs):
        jnext = (j + 1) % ring_segs
        bm.faces.new((v_s, rings[0][jnext], rings[0][j]))
        bm.faces.new((v_e, rings[-1][j], rings[-1][jnext]))

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(mesh)
    bm.free()
    _hc_set_smooth(mesh)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mat)
    return obj


def _hc_make_lid_shell(name: str, mat: bpy.types.Material, center: Vector, radius: float, is_upper: bool, open_amt: float, joy: float, sad: float, side: int, is_child: bool) -> bpy.types.Object:
    mesh = bpy.data.meshes.new(f"{name}_mesh")
    bm = bmesh.new()
    r_out = radius * 1.075
    r_in = radius * 1.015
    u_seg, v_seg = 24, 10
    rings_out, rings_in = [], []
    for iv in range(v_seg + 1):
        t = iv / v_seg
        theta = (t * math.pi * 0.49) if is_upper else (math.pi - t * math.pi * 0.49)
        st, ct = math.sin(theta), math.cos(theta)
        ro, ri = [], []
        for iu in range(u_seg + 1):
            phi = -math.pi * 0.75 + (iu / u_seg) * (math.pi * 1.50)
            sx, sy = math.sin(phi), -math.cos(phi)
            ro.append(bm.verts.new((r_out * st * sx, r_out * st * sy, r_out * ct)))
            ri.append(bm.verts.new((r_in * st * sx, r_in * st * sy, r_in * ct)))
        rings_out.append(ro)
        rings_in.append(ri)
    for iv in range(v_seg):
        for iu in range(u_seg):
            bm.faces.new((rings_out[iv][iu], rings_out[iv][iu + 1], rings_out[iv + 1][iu + 1], rings_out[iv + 1][iu]))
            bm.faces.new((rings_in[iv][iu], rings_in[iv + 1][iu], rings_in[iv + 1][iu + 1], rings_in[iv][iu + 1]))
    for iu in range(u_seg):
        bm.faces.new((rings_out[v_seg][iu], rings_out[v_seg][iu + 1], rings_in[v_seg][iu + 1], rings_in[v_seg][iu]))

    if is_upper:
        rot_e = Euler((0.08 - open_amt * (0.98 if is_child else 0.90) + sad * 0.24, side * sad * 0.25, 0.0), "XYZ")
    else:
        rot_e = Euler(((0.94 if is_child else 0.85) - joy * (0.18 if is_child else 0.30) - (1.0 - open_amt) * 0.22, 0.0, 0.0), "XYZ")
    rot_m = rot_e.to_matrix()
    for v in bm.verts:
        v.co = (rot_m @ v.co) + center

    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(mesh)
    bm.free()
    _hc_set_smooth(mesh)
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    obj.data.materials.append(mat)
    return obj


def _hc_create_biped_armature(dims: dict) -> bpy.types.Object:
    """Create canonical `pi3d-biped-v1` armature with 5-finger bones sized accurately to handcrafted proportions."""
    arm_data = bpy.data.armatures.new("Pi3DHandcraftedRig")
    rig_obj = bpy.data.objects.new("Character_Armature", arm_data)
    bpy.context.collection.objects.link(rig_obj)
    bpy.context.view_layer.objects.active = rig_obj
    bpy.ops.object.mode_set(mode="EDIT")
    eb = arm_data.edit_bones

    def add_bone(name: str, head_pt, tail_pt, parent_name: str | None = None):
        b = eb.new(name)
        b.head = Vector(head_pt)
        t = Vector(tail_pt)
        if (t - b.head).length < 1e-4:
            t = b.head + Vector((0, 0, 0.02))
        b.tail = t
        if parent_name and parent_name in eb:
            b.parent = eb[parent_name]
        return b

    pelvis_z = dims["pelvis_z"]
    torso_top_z = dims["torso_top_z"]
    neck_z = dims["neck_z"]
    head_c = dims["head_c"]
    head_top = dims["head_top"]
    sho_x = dims["sho_x"]
    sho_z = dims["sho_z"]
    elb_x = dims["elb_x"]
    elb_z = dims["elb_z"]
    wri_x = dims["wri_x"]
    wri_z = dims["wri_z"]
    hip_x = dims["hip_x"]
    knee_z = dims["knee_z"]
    foot_z = dims["foot_z"]

    add_bone("root", (0, 0, 0), (0, 0, max(0.05, pelvis_z * 0.35)))
    add_bone("pelvis", (0, 0, pelvis_z), (0, 0, pelvis_z + (torso_top_z - pelvis_z) * 0.28), "root")
    add_bone("spine", (0, 0, pelvis_z + (torso_top_z - pelvis_z) * 0.28), (0, 0, pelvis_z + (torso_top_z - pelvis_z) * 0.62), "pelvis")
    add_bone("spine_mid", (0, 0, pelvis_z + (torso_top_z - pelvis_z) * 0.62), (0, 0, torso_top_z * 0.96), "spine")
    add_bone("chest", (0, 0, torso_top_z * 0.96), (0, 0, neck_z), "spine_mid")
    add_bone("neck", (0, 0, neck_z), (0, 0, head_c.z - dims["head_rz"] * 0.55), "chest")
    add_bone("head", (0, 0, head_c.z - dims["head_rz"] * 0.55), (0, 0, head_top), "neck")

    for side, s in (("l", 1.0), ("r", -1.0)):
        add_bone(f"shoulder_{side}", (s * sho_x * 0.35, 0, sho_z + 0.01), (s * sho_x, 0, sho_z), "chest")
        add_bone(f"upper_arm_{side}", (s * sho_x, 0, sho_z), (s * elb_x, -0.01, elb_z), f"shoulder_{side}")
        add_bone(f"elbow_{side}", (s * elb_x, -0.01, elb_z), (s * wri_x, -0.02, wri_z), f"upper_arm_{side}")
        hand_tip = (s * (wri_x + dims["hand_len"] * 0.25), -0.025, wri_z - dims["hand_len"])
        add_bone(f"hand_{side}", (s * wri_x, -0.02, wri_z), hand_tip, f"elbow_{side}")
        for fi, fname in enumerate(("thumb", "index", "middle", "ring", "pinky")):
            off_x = (fi - 2) * dims["hand_len"] * 0.14 * s
            fh = (s * wri_x + off_x, -0.022, wri_z - dims["hand_len"] * 0.55)
            ft = (s * wri_x + off_x, -0.026, wri_z - dims["hand_len"] * 1.05)
            add_bone(f"{fname}_01_{side}", fh, ft, f"hand_{side}")

        add_bone(f"hip_{side}", (s * hip_x, 0, pelvis_z), (s * hip_x, 0, knee_z), "pelvis")
        add_bone(f"knee_{side}", (s * hip_x, 0, knee_z), (s * hip_x, 0, foot_z), f"hip_{side}")
        add_bone(f"foot_{side}", (s * hip_x, 0, foot_z), (s * hip_x, -dims["foot_len"] * 0.65, foot_z * 0.35), f"knee_{side}")
        add_bone(f"toe_{side}", (s * hip_x, -dims["foot_len"] * 0.65, foot_z * 0.35), (s * hip_x, -dims["foot_len"], 0.0), f"foot_{side}")

    bpy.ops.object.mode_set(mode="OBJECT")
    return rig_obj


def forge_handcrafted_character(spec: dict, packs_dir: Path) -> tuple[dict, list[str], list[str], dict]:
    """
    Build a 100% style-neutral, zero-uncanny-valley handcrafted stop-motion / matte-clay / designer-vinyl
    character with canonical `pi3d-biped-v1` armature, 16 ARKit shape keys, soulful bead eyes + softbox
    catchlights + slim 3D curved eyelids, feathered hair locks, continuous pole-free raglan sleeves,
    and articulated 5-finger hands. Zero external downloads required.
    """
    hc = spec.get("handcrafted") if isinstance(spec.get("handcrafted"), dict) else {}
    craft_style = hc.get("craftStyle") or "needle-felt"
    collar_style = hc.get("collarStyle") or ("crew" if craft_style == "designer-vinyl" else "ribbed-mock")
    surface_imp = clamp(hc.get("surfaceImperfection", 0.65), 0.0, 1.0)
    catchlight_shape = hc.get("catchlightShape") or "softbox"
    mouth_dimples = bool(hc.get("mouthDimples", craft_style != "designer-vinyl"))
    expr = hc.get("expressionRest") if isinstance(hc.get("expressionRest"), dict) else {}

    age = clamp(spec.get("age", 0.45), 0.05, 1.0)
    is_child = age < 0.25
    target_h = clamp(spec.get("heightMeters", 0.82 if is_child else 1.66), 0.40, 2.30)
    target_ratio = clamp(spec.get("headToBodyRatio", 2.8 if is_child else 4.6), 2.0, 8.5)
    ff = spec.get("facialFeatures") if isinstance(spec.get("facialFeatures"), dict) else {}
    skin_spec = spec.get("skin") if isinstance(spec.get("skin"), dict) else {}
    eye_spec = spec.get("eyes") if isinstance(spec.get("eyes"), dict) else {}
    hair_spec = spec.get("hair") if isinstance(spec.get("hair"), dict) else {}
    garments = spec.get("garments") if isinstance(spec.get("garments"), list) else []

    primary_g = next((g for g in garments if isinstance(g, dict) and g.get("kind") in ("sweater", "cardigan", "dress")), None)
    trouser_g = next((g for g in garments if isinstance(g, dict) and g.get("kind") == "trousers"), None)
    collar_g = next((g for g in garments if isinstance(g, dict) and g.get("kind") == "collar"), None)

    sweater_hex = (primary_g or {}).get("baseColor") or ("#E5A63E" if is_child else "#325372")
    sweater_dark = (primary_g or {}).get("darkColor") or ("#B67617" if is_child else "#1A2E44")
    sweater_heather = ((primary_g or {}).get("weave") or {}).get("heatherColor") or ("#F8CC6E" if is_child else "#5880A3")
    pants_hex = (trouser_g or {}).get("baseColor") or (sweater_hex if is_child else "#363D48")
    collar_hex = (collar_g or {}).get("baseColor") or ("#F5E9D4" if collar_style == "scalloped-peter-pan" else sweater_dark)
    skin_hex = skin_spec.get("baseColor") or ("#F0C3A4" if is_child else "#E6B792")
    blush_hex = skin_spec.get("blushColor") or ("#EC7668" if is_child else "#DC6B56")
    lip_hex = skin_spec.get("lipColor") or ("#BD6A60" if is_child else "#A86657")
    iris_hex = eye_spec.get("irisOuterColor") or ("#7C3D1F" if is_child else "#6E361B")

    hair_mel = clamp(hair_spec.get("melanin", 0.88 if not is_child else 0.78), 0.0, 1.0)
    hair_hex = (spec.get("grade") or {}).get("hairColor") or ("#3B2116" if hair_mel < 0.82 else "#261710")
    hair_hi_hex = "#8F5D3E" if hair_mel < 0.82 else "#7D5236"
    hair_style = hair_spec.get("style") or ("none" if craft_style == "designer-vinyl" else ("feathered-bob" if is_child else "tousled-layered"))

    # Derive cohesive stop-motion / designer-toy proportions strictly from heightMeters & headToBodyRatio
    head_h = clamp(target_h / target_ratio, target_h * 0.14, target_h * 0.48)
    head_rz = head_h * 0.50
    head_rx = head_rz * (1.09 if is_child or craft_style == "designer-vinyl" else 0.92)
    head_ry = head_rz * (1.02 if is_child or craft_style == "designer-vinyl" else 0.88)

    body_below_head = max(0.18, target_h - head_h)
    foot_h = max(0.025, body_below_head * 0.065)
    leg_h = body_below_head * (0.36 if is_child else 0.47)
    pelvis_z = foot_h + leg_h
    torso_h = max(0.12, body_below_head - leg_h - head_rz * 0.14)
    torso_top_z = pelvis_z + torso_h
    neck_z = torso_top_z - torso_h * 0.02
    head_c = Vector((0.0, 0.0, target_h - head_rz))

    torso_r = head_rx * (0.84 if is_child else 1.24)
    hip_x = torso_r * 0.44
    sho_x = torso_r * 0.96
    sho_z = torso_top_z - torso_h * 0.16
    arm_len = torso_h * (0.84 if is_child else 0.94)
    arm_drop = math.radians(clamp(spec.get("relaxedArmDropDeg", 70.0), 10.0, 82.0))
    elb_x = sho_x + math.cos(arm_drop) * arm_len * 0.52
    elb_z = sho_z - math.sin(arm_drop) * arm_len * 0.52
    wri_x = sho_x + math.cos(arm_drop) * arm_len * 0.94
    wri_z = sho_z - math.sin(arm_drop) * arm_len * 0.94
    hand_len = head_rz * (0.48 if is_child else 0.56)

    dims = {
        "pelvis_z": pelvis_z,
        "torso_top_z": torso_top_z,
        "neck_z": neck_z,
        "head_c": head_c,
        "head_top": target_h,
        "head_rx": head_rx,
        "head_ry": head_ry,
        "head_rz": head_rz,
        "sho_x": sho_x,
        "sho_z": sho_z,
        "elb_x": elb_x,
        "elb_z": elb_z,
        "wri_x": wri_x,
        "wri_z": wri_z,
        "hand_len": hand_len,
        "hip_x": hip_x,
        "knee_z": foot_h + leg_h * 0.50,
        "foot_z": foot_h,
        "foot_len": head_ry * 0.58,
    }

    rig_obj = _hc_create_biped_armature(dims)

    # Craft-preset optical baseline for WebGL2 GLB preview (Cycles bridge upgrades further via .groom.json!)
    if craft_style == "designer-vinyl":
        skin_rough, skin_sheen, skin_sss, skin_coat = 0.54, 0.22, 0.12, 0.06
        garment_rough, garment_sheen = 0.56, 0.24
    elif craft_style == "matte-clay":
        skin_rough, skin_sheen, skin_sss, skin_coat = 0.78, 0.35, 0.22, 0.04
        garment_rough, garment_sheen = 0.82, 0.38
    else:  # needle-felt
        skin_rough, skin_sheen, skin_sss, skin_coat = 0.90, 0.90, clamp(skin_spec.get("subsurface", 0.30), 0.1, 0.6), 0.0
        garment_rough, garment_sheen = 0.95, 1.0

    face_mat = _hc_make_mat("HC_FaceSkin", skin_hex, roughness=skin_rough, sheen=skin_sheen, subsurface=skin_sss, coat=skin_coat)
    limb_mat = _hc_make_mat("HC_LimbSkin", skin_hex, roughness=skin_rough, sheen=skin_sheen, subsurface=skin_sss * 0.9, coat=skin_coat)
    torso_mat = _hc_make_mat("HC_GarmentTorso", sweater_hex, roughness=garment_rough, sheen=garment_sheen)
    sleeve_mat = _hc_make_mat("HC_GarmentSleeve", sweater_hex, roughness=garment_rough, sheen=garment_sheen)
    collar_mat = _hc_make_mat("HC_GarmentCollar", collar_hex, roughness=garment_rough, sheen=garment_sheen)
    pants_mat = _hc_make_mat("HC_GarmentPants", pants_hex, roughness=garment_rough, sheen=garment_sheen * 0.85)
    shoe_mat = _hc_make_mat("HC_Shoes", "#4A3A32" if not is_child else "#F5E9D4", roughness=0.88, sheen=0.75)
    hair_mat = _hc_make_mat("HC_HairWool", hair_hex, roughness=0.92 if craft_style != "designer-vinyl" else 0.42, sheen=0.95 if craft_style == "needle-felt" else 0.30, subsurface=0.18)
    brow_mat = _hc_make_mat("HC_BrowWool", hair_hex, roughness=0.90, sheen=0.85)
    lip_mat = _hc_make_mat("HC_Lips", lip_hex, roughness=0.92 if craft_style != "designer-vinyl" else 0.45, sheen=0.75)
    eye_mat = _hc_make_mat("HC_BeadEye", iris_hex, roughness=0.02, specular=0.96, sheen=0.0, coat=1.0, coat_rough=0.008)
    cl_main_mat = _hc_make_mat("HC_CatchlightMain", "#FFF7E8", roughness=0.03, emission_hex="#FFF7E8", emission_strength=3.8)
    cl_sub_mat = _hc_make_mat("HC_CatchlightSub", "#CFE6FF", roughness=0.03, emission_hex="#CFE6FF", emission_strength=2.0)

    # 1. Grounded Hips, Legs & Shoes (feet grounded cleanly at Z=0!)
    hips = _hc_make_sphere("Handcrafted_Hips", pants_mat, loc=(0, 0, pelvis_z), scale=(torso_r * 0.90, torso_r * 0.78, torso_h * 0.24))
    _hc_bind_to_bone(hips, rig_obj, "pelvis")

    thigh_r = torso_r * 0.34
    shin_r = torso_r * 0.28
    for side, s in (("l", 1.0), ("r", -1.0)):
        thigh = _hc_make_capsule(f"Handcrafted_Thigh_{side}", pants_mat, thigh_r, max(0.02, leg_h * 0.46), loc=(s * hip_x, 0, pelvis_z - leg_h * 0.25))
        _hc_bind_to_bone(thigh, rig_obj, f"hip_{side}")
        shin = _hc_make_capsule(f"Handcrafted_Shin_{side}", pants_mat, shin_r, max(0.02, leg_h * 0.46), loc=(s * hip_x, 0, foot_h + leg_h * 0.25))
        _hc_bind_to_bone(shin, rig_obj, f"knee_{side}")
        shoe = _hc_make_sphere(f"Handcrafted_Shoe_{side}", shoe_mat, loc=(s * hip_x, -dims["foot_len"] * 0.22, foot_h * 0.50), scale=(shin_r * 1.10, dims["foot_len"] * 0.58, foot_h * 0.50))
        _hc_bind_to_bone(shoe, rig_obj, f"foot_{side}")

    # 2. Dropped-Shoulder Knit Torso + Collar + Continuous Pole-Free Raglan Sleeves + 5-Finger Hands
    torso_prof = [
        (0.001, pelvis_z - torso_h * 0.06),
        (torso_r * 0.96, pelvis_z + torso_h * 0.06),
        (torso_r * 1.04, pelvis_z + torso_h * 0.34),
        (torso_r * 1.06, pelvis_z + torso_h * 0.62),
        (torso_r * 1.02, pelvis_z + torso_h * 0.78),
        (torso_r * 0.86, pelvis_z + torso_h * 0.89),
        (torso_r * 0.62, pelvis_z + torso_h * 0.96),
        (torso_r * 0.46, torso_top_z),
        (0.001, torso_top_z + torso_h * 0.02),
    ]
    torso_obj = _hc_make_lathe("Handcrafted_Torso", torso_mat, torso_prof, segs=56, scale=(1.04, 0.86, 1.0))
    sub_t = torso_obj.modifiers.new("SmoothTorso", "SUBSURF")
    sub_t.levels = 1
    sub_t.render_levels = 1
    bpy.context.view_layer.objects.active = torso_obj
    try:
        bpy.ops.object.modifier_apply(modifier=sub_t.name)
    except Exception:
        pass
    _hc_bind_to_bone(torso_obj, rig_obj, "spine_mid")

    if collar_style == "ribbed-mock":
        c1 = _hc_make_torus("Handcrafted_CollarLow", collar_mat, torso_r * 0.48, torso_r * 0.14, loc=(0, -torso_r * 0.03, torso_top_z - torso_h * 0.02), scale=(1.04, 0.94, 1.05))
        c2 = _hc_make_torus("Handcrafted_CollarHigh", collar_mat, torso_r * 0.42, torso_r * 0.12, loc=(0, -torso_r * 0.04, torso_top_z + torso_h * 0.05), scale=(1.02, 0.95, 1.0))
        _hc_bind_to_bone(c1, rig_obj, "chest")
        _hc_bind_to_bone(c2, rig_obj, "chest")
    elif collar_style == "scalloped-peter-pan":
        for i in range(10):
            ang = (i / 10.0) * math.pi * 2.0 + 0.30
            petal = _hc_make_sphere(
                f"Handcrafted_CollarPetal_{i}",
                collar_mat,
                loc=(math.sin(ang) * torso_r * 0.62, -math.cos(ang) * torso_r * 0.56, torso_top_z + torso_h * 0.015),
                scale=(torso_r * 0.27, torso_r * 0.26, torso_r * 0.090),
                rot=(-0.26, 0, ang),
                u_seg=22,
                v_seg=12,
            )
            _hc_bind_to_bone(petal, rig_obj, "chest")
    elif collar_style == "crew":
        c1 = _hc_make_torus("Handcrafted_CollarCrew", collar_mat, torso_r * 0.46, torso_r * 0.11, loc=(0, -torso_r * 0.03, torso_top_z - torso_h * 0.01), scale=(1.03, 0.94, 1.0))
        _hc_bind_to_bone(c1, rig_obj, "chest")

    slv_r_root = torso_r * 0.31
    slv_r_mid = torso_r * 0.27
    slv_r_end = torso_r * 0.22
    for side, s in (("l", 1.0), ("r", -1.0)):
        slv_pts = [
            (s * sho_x * 0.58, 0.004, sho_z - torso_h * 0.03),
            (s * sho_x * 0.92, -0.004, sho_z - torso_h * 0.08),
            (s * elb_x, -0.014, elb_z),
            (s * wri_x, -0.022, wri_z),
        ]
        slv = _hc_make_tube_mesh(f"Handcrafted_Sleeve_{side}", sleeve_mat, slv_pts, [slv_r_root, slv_r_mid * 1.04, slv_r_mid, slv_r_end], ring_segs=26)
        sub_s = slv.modifiers.new("SmoothSleeve", "SUBSURF")
        sub_s.levels = 1
        sub_s.render_levels = 1
        bpy.context.view_layer.objects.active = slv
        try:
            bpy.ops.object.modifier_apply(modifier=sub_s.name)
        except Exception:
            pass
        _hc_bind_to_bone(slv, rig_obj, f"upper_arm_{side}")

        # Articulated chubby 5-finger felt/clay/vinyl hand at wrist
        palm = _hc_make_sphere(f"Handcrafted_HandPalm_{side}", limb_mat, loc=(s * wri_x, -0.022, wri_z - hand_len * 0.36), scale=(hand_len * 0.34, hand_len * 0.22, hand_len * 0.38), u_seg=18, v_seg=14)
        _hc_bind_to_bone(palm, rig_obj, f"hand_{side}")
        for fi, (fx_r, fl_r, fr_r) in enumerate([(0.24, 0.36, 0.095), (0.08, 0.40, 0.098), (-0.08, 0.38, 0.095), (-0.23, 0.32, 0.085)]):
            fg = _hc_make_capsule(
                f"Handcrafted_Finger_{side}_{fi}",
                limb_mat,
                hand_len * fr_r,
                hand_len * fl_r,
                loc=(s * wri_x + s * fx_r * hand_len, -0.026, wri_z - hand_len * 0.72),
                rot=(0.32, 0, 0),
                segs=12,
            )
            _hc_bind_to_bone(fg, rig_obj, f"hand_{side}")
        thb = _hc_make_capsule(
            f"Handcrafted_Thumb_{side}",
            limb_mat,
            hand_len * 0.105,
            hand_len * 0.28,
            loc=(s * wri_x - s * hand_len * 0.30, -0.028, wri_z - hand_len * 0.44),
            rot=(0.25, s * 0.48, 0),
            segs=12,
        )
        _hc_bind_to_bone(thb, rig_obj, f"hand_{side}")

    # Short soft neck
    neck_mesh = _hc_make_capsule("Handcrafted_Neck", limb_mat, torso_r * 0.27, max(0.02, head_rz * 0.34), loc=(0, -0.004, torso_top_z + head_rz * 0.14))
    _hc_bind_to_bone(neck_mesh, rig_obj, "neck")

    # 3. Sculpted Zero-Uncanny-Valley Head Mesh (cheek fullness, recessed sockets, seamless button nose, subtle mouth-corner dimples!)
    cheek_full = clamp(ff.get("cheekFullness", 0.65 if is_child else 0.35), 0.0, 1.0)
    nose_soft = clamp(ff.get("noseSoftness", 0.65 if is_child else 0.45), 0.0, 1.0)

    def sculpt_head_local(nx: float, ny: float, nz: float) -> Vector:
        if craft_style == "designer-vinyl":
            # Smooth iconic bean/pill designer vinyl silhouette
            bean = 1.0 + 0.08 * math.exp(-(((nz + 0.20) * 2.5) ** 2)) - 0.04 * max(0.0, nz)
            x, y, z = nx * head_rx * bean, ny * head_ry, nz * head_rz
            front = max(0.0, -ny)
            if front > 0.1:
                nt = math.exp(-((x / (head_rx * 0.10)) ** 2 + ((z + head_rz * 0.16) / (head_rz * 0.08)) ** 2))
                y -= head_ry * 0.045 * nt * (front ** 1.5)
            return Vector((x, y, z))

        if is_child:
            cheek = 1.0 + (0.08 + 0.06 * cheek_full) * math.exp(-(((nz + 0.28) * 2.45) ** 2)) - 0.05 * max(0.0, nz)
            x, y, z = nx * head_rx * cheek, ny * head_ry * (1.0 - 0.02 * max(0.0, nz)), nz * head_rz
        else:
            jaw = 1.0 - 0.13 * max(0.0, -nz - 0.12) + (0.035 + 0.04 * cheek_full) * math.exp(-(((nz + 0.24) * 2.8) ** 2))
            x, y, z = nx * head_rx * jaw, ny * head_ry * (1.0 - 0.035 * max(0.0, -nz)), nz * head_rz * (1.0 + 0.015 * nz)

        front = max(0.0, -ny)
        if front > 0.04:
            ck_z = -head_rz * (0.24 if is_child else 0.15)
            ck_x = head_rx * 0.43
            ck_f = math.exp(-(((abs(x) - ck_x) / (head_rx * 0.31)) ** 2 + ((z - ck_z) / (head_rz * 0.24)) ** 2))
            y -= head_ry * (0.08 + 0.04 * cheek_full) * ck_f * front

            # Recessed soft orbital sockets so slim 3D eyelids seat seamlessly
            ex_l = head_rx * (0.35 if is_child else 0.33)
            ez_l = head_rz * (-0.10 if is_child else 0.01)
            er_l = head_rx * (0.22 if is_child else 0.19)
            sock = math.exp(-(((abs(x) - ex_l) / er_l) ** 2 + ((z - ez_l) / (er_l * 0.90)) ** 2))
            y += head_ry * 0.10 * sock * front

            # Seamless organic button nose
            nz_tip = -head_rz * (0.24 if is_child else 0.135)
            nw = head_rx * (0.095 + 0.02 * nose_soft)
            nh = head_rz * (0.090 + 0.02 * nose_soft)
            ntip = math.exp(-((x / nw) ** 2 + ((z - nz_tip) / nh) ** 2))
            nbridge = math.exp(-((x / (nw * 0.78)) ** 2 + ((z - (nz_tip + head_rz * 0.11)) / (head_rz * 0.13)) ** 2))
            y -= head_ry * ((0.105 if is_child else 0.132) * ntip + (0.028 if is_child else 0.042) * nbridge) * (front ** 1.5)

            # Soft sculpted chin & mouth pillow
            chin_z = -head_rz * 0.78
            chin = math.exp(-((x / (head_rx * 0.32)) ** 2 + ((z - chin_z) / (head_rz * 0.19)) ** 2))
            y -= head_ry * 0.045 * chin * front

            mz = -head_rz * (0.46 if is_child else 0.42)
            mpad = math.exp(-((x / (head_rx * 0.23)) ** 2 + ((z - mz) / (head_rz * 0.11)) ** 2))
            y -= head_ry * 0.025 * mpad * front

            # Subtle inward mouth-corner dimples so lips seat organically into felt/clay!
            if mouth_dimples:
                dm_x = head_rx * (0.16 if is_child else 0.19)
                dimple = math.exp(-(((abs(x) - dm_x) / (head_rx * 0.065)) ** 2 + ((z - mz) / (head_rz * 0.055)) ** 2))
                y += head_ry * 0.024 * dimple * front

        return Vector((x, y, z))

    def head_surf_front_y_local(x_q: float, z_q: float) -> float:
        nz = clamp(z_q / max(1e-5, head_rz), -0.96, 0.96)
        nx = clamp(x_q / max(1e-5, head_rx * 1.05), -0.95, 0.95)
        ny = -math.sqrt(max(0.01, 1.0 - nx * nx - nz * nz))
        return sculpt_head_local(nx, ny, nz).y

    head_mesh = bpy.data.meshes.new("Handcrafted_Head_mesh")
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=72, v_segments=56, radius=1.0)
    for v in bm.verts:
        v.co = sculpt_head_local(v.co.x, v.co.y, v.co.z) + head_c
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    bm.to_mesh(head_mesh)
    bm.free()
    _hc_set_smooth(head_mesh)
    head_obj = bpy.data.objects.new("Handcrafted_Head", head_mesh)
    bpy.context.collection.objects.link(head_obj)
    head_obj.data.materials.append(face_mat)

    # Bake object-space blush vertex colors onto Head for instant WebGL2 preview charm!
    attr = head_mesh.color_attributes.new(name="SkinZoneColor", type="BYTE_COLOR", domain="CORNER")
    base_v = Vector(srgb_hex(skin_hex)[:3])
    blush_v = Vector(srgb_hex(blush_hex)[:3])
    blush_str = clamp(skin_spec.get("blushStrength", 0.52 if is_child else 0.42), 0.0, 1.0)
    for poly in head_mesh.polygons:
        for li in poly.loop_indices:
            p = head_mesh.vertices[head_mesh.loops[li].vertex_index].co - head_c
            col = base_v.copy()
            if p.y < 0.0:
                ck = math.exp(-(((abs(p.x) - head_rx * 0.45) / (head_rx * 0.28)) ** 2 + ((p.z + head_rz * 0.20) / (head_rz * 0.20)) ** 2))
                col = col.lerp(blush_v, ck * blush_str)
            attr.data[li].color = (col.x, col.y, col.z, 1.0)

    # Ears
    for side, s in (("l", 1.0), ("r", -1.0)):
        ear = _hc_make_sphere(
            f"Handcrafted_Ear_{side}",
            limb_mat,
            loc=(head_c.x + s * head_rx * 0.96, head_c.y + head_ry * 0.05, head_c.z - head_rz * 0.12),
            scale=(head_rx * 0.15, head_ry * 0.16, head_rz * 0.21),
            rot=(0, 0, -s * 0.18),
        )
        _hc_bind_to_bone(ear, rig_obj, "head")

    # 4. Soulful Bead Eyes + Softbox/Round Twin Catchlights + Slim 3D Curved Eyelids + Clear Waterline Meniscus
    eye_scale_f = 0.85 + 0.35 * clamp(ff.get("eyeScale", 0.72 if is_child else 0.55), 0.0, 1.0)
    eye_r = head_rx * (0.148 if is_child else 0.126) * eye_scale_f
    ex_off = head_rx * (0.35 if is_child else 0.33)
    ez_off = head_rz * (-0.10 if is_child else 0.01)
    open_amt = clamp(expr.get("eyeOpen", 0.96 if is_child else 0.84), 0.15, 1.05)
    smile_amt = clamp(expr.get("smile", 0.45 if is_child else 0.30), -0.5, 1.0)
    tender_amt = clamp(expr.get("tender", 0.0 if is_child else 0.28), 0.0, 1.0)
    look_x = clamp(expr.get("lookX", 0.0), -1.0, 1.0)
    look_y = clamp(expr.get("lookY", 0.0), -1.0, 1.0)
    wetness = clamp(expr.get("wetness", 0.0 if is_child else 0.38), 0.0, 1.0)

    eye_centers: dict[str, Vector] = {}
    for side, s in (("l", 1.0), ("r", -1.0)):
        ey_local = head_surf_front_y_local(s * ex_off, ez_off) + eye_r * 0.28
        ec = head_c + Vector((s * ex_off, ey_local, ez_off))
        eye_centers[side] = ec
        eball = _hc_make_sphere(
            f"Handcrafted_EyeBall_{side}",
            eye_mat,
            loc=ec + Vector((look_x * eye_r * 0.22, 0.0, look_y * eye_r * 0.18)),
            scale=(eye_r, eye_r * 0.92, eye_r * 1.04),
            u_seg=28,
            v_seg=20,
        )
        _hc_bind_to_bone(eball, rig_obj, "head")

        # Softbox rounded-square or round primary catchlight + secondary cool sparkle
        cl_loc1 = ec + Vector((-0.33 * eye_r + look_x * eye_r * 0.20, -0.89 * eye_r, 0.33 * eye_r + look_y * eye_r * 0.16))
        if catchlight_shape == "softbox":
            cl1_m = bpy.data.meshes.new(f"Handcrafted_CatchMain_{side}_mesh")
            bm_c = bmesh.new()
            bmesh.ops.create_cube(bm_c, size=1.0)
            bmesh.ops.bevel(bm_c, geom=bm_c.edges[:], offset=0.28, segments=3, affect="EDGES", clamp_overlap=True)
            sx, sy, sz = eye_r * 0.34, eye_r * 0.12, eye_r * 0.30
            rot_cl = Euler((0.0, 0.0, -0.18), "XYZ").to_matrix()
            for v in bm_c.verts:
                v.co = (rot_cl @ Vector((v.co.x * sx, v.co.y * sy, v.co.z * sz))) + cl_loc1
            bmesh.ops.recalc_face_normals(bm_c, faces=bm_c.faces[:])
            bm_c.to_mesh(cl1_m)
            bm_c.free()
            _hc_set_smooth(cl1_m)
            cl1 = bpy.data.objects.new(f"Handcrafted_CatchMain_{side}", cl1_m)
            bpy.context.collection.objects.link(cl1)
            cl1.data.materials.append(cl_main_mat)
        else:
            cl1 = _hc_make_sphere(f"Handcrafted_CatchMain_{side}", cl_main_mat, loc=cl_loc1, scale=(eye_r * 0.18, eye_r * 0.08, eye_r * 0.19), u_seg=12, v_seg=8)
        _hc_bind_to_bone(cl1, rig_obj, "head")

        cl_loc2 = ec + Vector((0.29 * eye_r + look_x * eye_r * 0.20, -0.90 * eye_r, -0.24 * eye_r + look_y * eye_r * 0.16))
        cl2 = _hc_make_sphere(f"Handcrafted_CatchSub_{side}", cl_sub_mat, loc=cl_loc2, scale=(eye_r * 0.09, eye_r * 0.04, eye_r * 0.09), u_seg=10, v_seg=8)
        _hc_bind_to_bone(cl2, rig_obj, "head")

        if craft_style != "designer-vinyl":
            ulid = _hc_make_lid_shell(f"Handcrafted_UpperLid_{side}", limb_mat, ec, eye_r, True, open_amt, max(0.0, smile_amt), tender_amt, int(s), is_child)
            llid = _hc_make_lid_shell(f"Handcrafted_LowerLid_{side}", limb_mat, ec, eye_r, False, open_amt, max(0.0, smile_amt), tender_amt, int(s), is_child)
            _hc_bind_to_bone(ulid, rig_obj, "head")
            _hc_bind_to_bone(llid, rig_obj, "head")

        if wetness > 0.05:
            tear_mat = _hc_make_mat(f"HC_Tear_{side}", "#FFF7EC", roughness=0.01, specular=0.95, sheen=0.0, coat=1.0, coat_rough=0.008, alpha=0.45 * wetness)
            t_pts, t_rads = [], []
            for i in range(9):
                u = (i / 8.0) * 2.0 - 1.0
                px = u * eye_r * 0.56
                pz = -eye_r * (0.48 - 0.10 * u * u)
                py = -math.sqrt(max(1e-8, (eye_r * 1.005) ** 2 - px * px - pz * pz))
                t_pts.append((ec.x + px, ec.y + py, ec.z + pz))
                t_rads.append(eye_r * 0.025 * (0.30 + 0.70 * math.cos(u * math.pi * 0.5)))
            t_obj = _hc_make_tube_mesh(f"Handcrafted_Tear_{side}", tear_mat, t_pts, t_rads, ring_segs=8, catmull_sub=2)
            _hc_bind_to_bone(t_obj, rig_obj, "head")

    # 5. Tapered Eyebrows & Flush Tapered Dual Lips (MESH tubes -> clean glTF export + Cycles brow fuzz!)
    brow_thick = head_rx * (0.022 if is_child else 0.032) * (0.75 + 0.5 * clamp(ff.get("browThickness", 0.5), 0.0, 1.0))
    brow_asym = clamp(expr.get("browAsymmetry", 0.0), -1.0, 1.0)
    for side, s in (("l", 1.0), ("r", -1.0)):
        b_pts, b_rads = [], []
        for i in range(9):
            u = i / 8.0
            bx = s * head_rx * (0.16 + 0.30 * u)
            tender_dz = head_rz * 0.045 * tender_amt * ((1.0 - u) - 0.85 * u)
            asym_dz = head_rz * 0.025 * brow_asym * math.sin(math.pi * u) if s > 0 else 0.0
            bz = head_rz * (0.21 if is_child else 0.31) + head_rz * 0.038 * math.sin(math.pi * u) + tender_dz + asym_dz
            by = head_surf_front_y_local(bx, bz) - head_ry * 0.011
            b_pts.append((head_c.x + bx, head_c.y + by, head_c.z + bz))
            b_rads.append(brow_thick * (0.14 + 0.86 * (math.sin(math.pi * u) ** 0.72)))
        brow_obj = _hc_make_tube_mesh(f"Handcrafted_Brow_{side}", brow_mat, b_pts, b_rads, ring_segs=10, catmull_sub=2)
        _hc_bind_to_bone(brow_obj, rig_obj, "head")

    mouth_z_base = -head_rz * (0.47 if is_child else 0.42)
    half_mw = head_rx * (0.14 if is_child else 0.185)
    up_pts, lo_pts, lip_rads = [], [], []
    for i in range(11):
        u = (i / 10.0) * 2.0 - 1.0
        mx = u * half_mw
        arch = math.cos(u * math.pi * 0.5)
        mz = mouth_z_base + head_rz * 0.060 * smile_amt * (u * u - 0.42)
        my_u = head_surf_front_y_local(mx, mz + head_rz * 0.008 * arch) - head_ry * 0.008
        my_l = head_surf_front_y_local(mx, mz - head_rz * 0.010 * arch) - head_ry * 0.007
        up_pts.append((head_c.x + mx, head_c.y + my_u, head_c.z + mz + head_rz * 0.008 * arch))
        lo_pts.append((head_c.x + mx, head_c.y + my_l, head_c.z + mz - head_rz * 0.010 * arch))
        lip_rads.append(head_rx * 0.015 * (0.10 + 0.90 * (arch ** 0.80)))
    ulip = _hc_make_tube_mesh("Handcrafted_UpperLip", lip_mat, up_pts, lip_rads, ring_segs=8, catmull_sub=2)
    llip = _hc_make_tube_mesh("Handcrafted_LowerLip", lip_mat, lo_pts, [r * 1.12 for r in lip_rads], ring_segs=8, catmull_sub=2)
    _hc_bind_to_bone(ulip, rig_obj, "head")
    _hc_bind_to_bone(llip, rig_obj, "head")

    # 6. Feathered Sculpted Hair Crown + Overlapping Locks (Zero Helmet Shelf!)
    hair_lock_names: list[str] = []
    if hair_spec.get("enabled", True) and hair_style != "none":
        crown_mesh = bpy.data.meshes.new("Handcrafted_HairCrown_mesh")
        bm = bmesh.new()
        bmesh.ops.create_uvsphere(bm, u_segments=56, v_segments=42, radius=1.0)
        is_bob = hair_style in ("feathered-bob", "bob-bangs")
        for v in bm.verts:
            nx, ny, nz = v.co.x, v.co.y, v.co.z
            if is_bob:
                # Smooth rounded dome on top (no upper-corner horn tufts!) + soft inward-curling lower bell
                bell = 1.0 + 0.045 * math.exp(-(((nz + 0.28) * 2.2) ** 2)) - 0.14 * max(0.0, -nz - 0.44) - 0.055 * max(0.0, nz - 0.35)
                x = nx * head_rx * 1.11 * bell
                y = ny * head_ry * 1.13 * bell + head_ry * 0.10
                z = nz * head_rz * 1.04 + head_rz * 0.14
                if ny < -0.02 and abs(nx) < 0.86:
                    fw = clamp((-ny - 0.02) / 0.42, 0.0, 1.0); fs = fw * fw * (3.0 - 2.0 * fw)
                    sw = clamp((0.86 - abs(nx)) / 0.24, 0.0, 1.0); ss = sw * sw * (3.0 - 2.0 * sw)
                    zw = clamp((0.64 - nz) / 0.40, 0.0, 1.0); zs = zw * zw * (3.0 - 2.0 * zw)
                    tuck = fs * ss * zs
                    x *= (1.0 - 0.12 * tuck)
                    y += head_ry * 0.30 * tuck
                    z += head_rz * 0.20 * tuck * max(0.0, 0.30 - nz)
            else:
                x = nx * head_rx * 1.18
                y = ny * head_ry * 1.20 + head_ry * 0.15
                z = nz * head_rz * 0.96 + head_rz * 0.38
                if ny < -0.02 and nz < 0.44:
                    fw = clamp((-ny - 0.02) / 0.36, 0.0, 1.0); fs = fw * fw * (3.0 - 2.0 * fw)
                    sw = clamp((0.90 - abs(nx)) / 0.30, 0.0, 1.0); ss = sw * sw * (3.0 - 2.0 * sw)
                    fringe_z = head_rz * (0.64 - 0.23 * nx * nx)
                    z = z + (max(z, fringe_z) - z) * ss * fs
                    y += head_ry * 0.19 * fs * ss * max(0.0, 0.34 - nz)
                if ny > 0.15 and nz < 0.0:
                    z -= head_rz * 0.24 * max(0.0, ny - 0.15) * max(0.0, -nz)
                puff = head_rx * (0.072 * math.sin(nx * 6.0 + ny * 4.5 + nz * 4.0) + 0.042 * math.cos(nx * 11.0 - nz * 8.0 + ny * 3.0))
                rv = Vector((x, y - head_ry * 0.15, z - head_rz * 0.38))
                if rv.length > 1e-5:
                    rd = rv.normalized()
                    x += rd.x * puff; y += rd.y * puff; z += rd.z * puff
            v.co = Vector((x, y, z)) + head_c
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
        bm.to_mesh(crown_mesh)
        bm.free()
        _hc_set_smooth(crown_mesh)
        crown_obj = bpy.data.objects.new("Handcrafted_HairCrown", crown_mesh)
        bpy.context.collection.objects.link(crown_obj)
        crown_obj.data.materials.append(hair_mat)
        _hc_bind_to_bone(crown_obj, rig_obj, "head")

        # Overlapping feathered fringe/tousled wool locks
        if is_bob:
            lock_ratios = [
                (-0.76, -0.87, -0.20, 0.23, 0.088), (0.75, 0.87, -0.18, 0.23, 0.088),
                (-0.61, -0.72, 0.24, 0.24, 0.075), (-0.44, -0.51, 0.32, 0.24, 0.070),
                (-0.26, -0.32, 0.34, 0.25, 0.070), (-0.06, -0.12, 0.31, 0.26, 0.070),
                (0.10, 0.06, 0.37, 0.23, 0.065), (0.27, 0.36, 0.33, 0.25, 0.070),
                (0.46, 0.56, 0.29, 0.24, 0.070), (0.62, 0.73, 0.19, 0.23, 0.075),
                (-0.50, -0.58, 0.28, 0.14, 0.048), (-0.17, -0.22, 0.30, 0.15, 0.048),
                (0.20, 0.28, 0.29, 0.14, 0.048), (0.40, 0.49, 0.26, 0.14, 0.048),
            ]
            root_zr = 1.05
        else:
            lock_ratios = [
                (-0.64, -0.34, 0.53, 0.25, 0.085), (-0.41, -0.07, 0.47, 0.27, 0.085),
                (-0.15, 0.22, 0.46, 0.28, 0.090), (0.11, 0.48, 0.48, 0.27, 0.085),
                (0.38, 0.70, 0.51, 0.24, 0.080), (-0.24, 0.04, 0.43, 0.16, 0.060),
                (0.26, 0.54, 0.44, 0.15, 0.060), (-0.79, -0.89, 0.14, 0.18, 0.080),
                (0.77, 0.88, 0.13, 0.18, 0.080),
            ]
            root_zr = 1.02

        for idx, (sxr, exr, tzr, wr, thr) in enumerate(lock_ratios):
            pts, ws, ths = [], [], []
            # Follow true spherical dome curvature at lock root so outer side-locks NEVER poke out as 10:30/1:30 corner tufts!
            dome_root_z = root_zr * math.sqrt(max(0.18, 1.0 - (sxr * 0.86) ** 2))
            for k in range(7):
                t = k / 6.0
                px = head_rx * (sxr * (1.0 - t) + exr * t + (0.0 if is_bob else 0.06 * math.sin(math.pi * t)))
                pz = head_rz * (dome_root_z * (1.0 - t) + tzr * t + 0.07 * math.sin(math.pi * t))
                py = head_surf_front_y_local(px, clamp(pz, -head_rz * 0.4, head_rz * 0.90)) + head_ry * (0.08 * ((1.0 - t) ** 2) - 0.075 * math.sin(math.pi * t) - 0.012 * t)
                pts.append((head_c.x + px, head_c.y + py, head_c.z + pz))
                ws.append(head_rx * wr * max(0.22, 1.0 - 0.65 * (t ** 2.2)))
                ths.append(head_ry * thr * max(0.16, 1.0 - 0.80 * (t ** 1.9)))
            lname = f"Handcrafted_HairLock_{idx}"
            lk = _hc_make_sculpted_lock(lname, hair_mat, pts, ws, ths, head_c)
            _hc_bind_to_bone(lk, rig_obj, "head")
            hair_lock_names.append(lname)

        # Optional generic stitched felt hairclip/pin accent
        accent = hc.get("hairAccent")
        if isinstance(accent, dict) and accent.get("enabled"):
            side_s = -1.0 if accent.get("side") == "left" else 1.0
            clip_mat = _hc_make_mat("HC_HairAccent", accent.get("color", "#C42E24"), roughness=0.92, sheen=0.75)
            st_mat = _hc_make_mat("HC_HairAccentStitch", accent.get("stitchColor", "#FAF0DE"), roughness=0.86, sheen=0.80)
            c_loc = head_c + Vector((side_s * head_rx * 0.60, -head_ry * 0.90, head_rz * 0.46))
            c_rot = (0.24, side_s * 0.28, -side_s * 0.58)
            clip_b = _hc_make_capsule("Handcrafted_HairAccent", clip_mat, head_rx * 0.090, head_rx * 0.26, loc=c_loc, rot=(c_rot[0], c_rot[1] + math.pi * 0.5, c_rot[2]), scale=(1.0, 0.46, 1.0))
            _hc_bind_to_bone(clip_b, rig_obj, "head")
            rot_cm = Euler(c_rot, "XYZ").to_matrix()
            for sx_o in (-0.068, 0.0, 0.068):
                for ang_s in (0.78, -0.78):
                    p_st = c_loc + rot_cm @ Vector((sx_o * head_rx, -head_rx * 0.046, 0.0))
                    st = _hc_make_capsule(f"Handcrafted_AccentStitch_{sx_o:.2f}_{ang_s:.1f}", st_mat, head_rx * 0.013, head_rx * 0.046, loc=p_st, rot=(c_rot[0], c_rot[1] + ang_s, c_rot[2]), segs=8)
                    _hc_bind_to_bone(st, rig_obj, "head")

    # 7. Canonical ARKit Core Shape Keys on Head + Bind Head to `head` Bone
    landmarks = {
        "height": target_h,
        "head_height": head_h,
        "head_to_body_ratio": round(target_h / max(0.05, head_h), 2),
        "head_top": target_h,
        "head_c": head_c,
        "neck_c": Vector((0.0, 0.0, neck_z)),
        "leye_c": eye_centers["l"],
        "reye_c": eye_centers["r"],
        "leye_r": eye_r,
        "reye_r": eye_r,
        "mouth_c": head_c + Vector((0.0, head_surf_front_y_local(0.0, mouth_z_base), mouth_z_base)),
        "eye_sep": abs(eye_centers["l"].x - eye_centers["r"].x),
    }
    shape_keys = add_arkit_shape_keys(head_obj, landmarks)
    _hc_bind_to_bone(head_obj, rig_obj, "head")

    # 8. Optional Round Glasses (smooth 5-point saddle bridge + hinge lugs + Fresnel optical lenses!)
    for acc in spec.get("accessories") or []:
        if isinstance(acc, dict) and acc.get("kind") == "round-glasses":
            frame_mat = _hc_make_mat("HC_GlassesFrame", acc.get("color", "#2E221B"), roughness=clamp(acc.get("roughness", 0.30), 0.05, 1.0), metallic=clamp(acc.get("metallic", 0.78), 0.0, 1.0), sheen=0.0)
            lens_mat = _hc_make_mat("HC_GlassesLens", "#F4F8FF", roughness=0.02, specular=0.34, sheen=0.0, alpha=0.14)
            gz = head_surf_front_y_local(ex_off, ez_off) - head_ry * 0.16
            lens_r = ex_off * 0.84
            for side, s in (("l", 1.0), ("r", -1.0)):
                rim = _hc_make_torus(f"Handcrafted_GlassesRim_{side}", frame_mat, lens_r, head_rx * 0.013, loc=(head_c.x + s * ex_off, head_c.y + gz, head_c.z + ez_off), rot=(math.pi * 0.5, 0, -s * 0.14), u_seg=44, v_seg=10)
                _hc_bind_to_bone(rim, rig_obj, "head")
                lens = _hc_make_sphere(f"Handcrafted_GlassesLens_{side}", lens_mat, loc=(head_c.x + s * ex_off, head_c.y + gz + 0.001, head_c.z + ez_off), scale=(lens_r * 0.96, head_ry * 0.014, lens_r * 0.96), rot=(0, 0, -s * 0.14), u_seg=24, v_seg=12)
                lens.visible_shadow = False
                _hc_bind_to_bone(lens, rig_obj, "head")
                t_pts = [
                    (head_c.x + s * (ex_off + lens_r), head_c.y + gz + head_ry * 0.04, head_c.z + ez_off),
                    (head_c.x + s * head_rx * 0.90, head_c.y - head_ry * 0.44, head_c.z + ez_off + head_rz * 0.02),
                    (head_c.x + s * head_rx * 0.98, head_c.y + head_ry * 0.04, head_c.z + ez_off + head_rz * 0.03),
                    (head_c.x + s * head_rx * 0.95, head_c.y + head_ry * 0.24, head_c.z + ez_off - head_rz * 0.11),
                ]
                tmp = _hc_make_tube_mesh(f"Handcrafted_GlassesTemple_{side}", frame_mat, t_pts, [head_rx * 0.011] * 4, ring_segs=8, catmull_sub=2)
                _hc_bind_to_bone(tmp, rig_obj, "head")
            bx = max(0.004, ex_off - lens_r)
            b_pts = [
                (head_c.x - bx, head_c.y + gz - head_ry * 0.012, head_c.z + ez_off + head_rz * 0.01),
                (head_c.x - bx * 0.5, head_c.y + gz - head_ry * 0.032, head_c.z + ez_off + head_rz * 0.028),
                (head_c.x, head_c.y + gz - head_ry * 0.038, head_c.z + ez_off + head_rz * 0.035),
                (head_c.x + bx * 0.5, head_c.y + gz - head_ry * 0.032, head_c.z + ez_off + head_rz * 0.028),
                (head_c.x + bx, head_c.y + gz - head_ry * 0.012, head_c.z + ez_off + head_rz * 0.01),
            ]
            br = _hc_make_tube_mesh("Handcrafted_GlassesBridge", frame_mat, b_pts, [head_rx * 0.012] * 5, ring_segs=8, catmull_sub=2)
            _hc_bind_to_bone(br, rig_obj, "head")

    bone_names = [b.name for b in rig_obj.data.bones]
    handcrafted_meta = {
        "craftStyle": craft_style,
        "isChild": is_child,
        "surfaceImperfection": surface_imp,
        "translucentHalo": bool(hc.get("translucentHalo", craft_style == "needle-felt")),
        "browFuzz": bool(hc.get("browFuzz", craft_style == "needle-felt")),
        "skin": {"baseColor": skin_hex, "blushColor": blush_hex, "blushStrength": blush_str, "subsurface": skin_sss},
        "eyes": {"irisColor": iris_hex},
        "hair": {"baseColor": hair_hex, "highlightColor": hair_hi_hex, "lockNames": hair_lock_names},
        "garment": {"baseColor": sweater_hex, "darkColor": sweater_dark, "heatherColor": sweater_heather, "collarColor": collar_hex, "collarStyle": collar_style},
        "headLocal": {"center": [round(head_c.x, 4), round(head_c.y, 4), round(head_c.z, 4)], "rx": round(head_rx, 4), "ry": round(head_ry, 4), "rz": round(head_rz, 4)},
    }
    return landmarks, bone_names, shape_keys, handcrafted_meta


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
        handcrafted_meta = None
        if archetype == "handcrafted":
            landmarks, bone_names, shape_keys, handcrafted_meta = forge_handcrafted_character(spec, packs_dir)
        elif archetype == "mpfb":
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
            **({"handcrafted": handcrafted_meta} if handcrafted_meta is not None else {}),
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
