#!/usr/bin/env python3
"""
Deterministic, style-neutral Blender (>= 4.2) offline rendering bridge for `.pi3d` scenes.

- Runs strictly headless (`--background --factory-startup --disable-autoexec`).
- Aligns Three.js / glTF 2.0 right-handed Y-up coordinates into Blender Z-up via exact basis
  conjugation B = Rx(+90 deg), matching vertical FOV cameras, physical DoF, lights, HDRI,
  primitives, imported `.glb` assets, animations, sub-node transforms, and shape keys (morphs).
- Supports AgX / Khronos PBR Neutral / Standard color management, Principled BSDF PBR,
  Subsurface Scattering (SSS), Sheen, and generic procedural fine surface fuzz (hair strands).
- Auto-configures Apple Metal / OptiX / CUDA / HIP / oneAPI / CPU + OpenImageDenoise (Cycles)
  and Blender 4.2-5.x EEVEE compatibility.
- Strictly jails every referenced workspace asset inside the working directory.
"""

import argparse
import base64
import bisect
import copy
import hashlib
import json
import math
import os
import random
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

try:
    import resource
except ImportError:
    resource = None

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector
from mathutils.bvhtree import BVHTree


# Basis conversion: Three.js / glTF Y-up -> Blender Z-up
# (x, y, z)_three -> (x, -z, y)_blender; det(B) = +1 (preserves winding order)
BASIS_T2B = Matrix.Rotation(math.radians(90.0), 4, 'X')
BASIS_B2T = BASIS_T2B.inverted()


def log_progress(text: str) -> None:
    print(f"PI3D_PROGRESS {text}", flush=True)


def parse_cli_args() -> argparse.Namespace:
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []

    p = argparse.ArgumentParser(description="pi-3d headless Blender bridge")
    p.add_argument("--mode", choices=["frame", "sequence", "export_blend"], required=True)
    p.add_argument("--scene", required=True)
    p.add_argument("--output", default="")
    p.add_argument("--output-dir", default="")
    p.add_argument("--mp4-output", default="")
    p.add_argument("--engine", choices=["cycles", "eevee"], default="cycles")
    p.add_argument("--width", type=int, default=1280)
    p.add_argument("--height", type=int, default=720)
    p.add_argument("--time", type=float, default=0.0)
    p.add_argument("--fps", type=int, default=24)
    p.add_argument("--start-time", type=float, default=0.0)
    p.add_argument("--end-time", type=float, default=4.0)
    p.add_argument("--samples", type=int, default=32)
    p.add_argument("--denoise", default="1")
    p.add_argument("--device", choices=["auto", "metal", "cuda", "optix", "hip", "cpu"], default="auto")
    p.add_argument("--resume", default="0")
    p.add_argument("--transparent", default="0")
    p.add_argument("--safe-zone", default="0")
    p.add_argument("--pack-resources", default="1")
    p.add_argument("--cleanup-scene", default="0")
    p.add_argument("--scene-base-dir", default="")
    p.add_argument("--chunk", action="append", default=[])
    p.add_argument("--output-mode", choices=["mp4", "frames"], default="mp4")
    p.add_argument("--first-frame", type=int, default=-1)
    p.add_argument("--end-exclusive", type=int, default=-1)
    p.add_argument("--render-key", default="")
    p.add_argument("--manifest-output", default="")
    p.add_argument("--probe-only", default="0")
    p.add_argument("--bake-animation", default="0")
    p.add_argument("--overwrite", default="1")
    p.add_argument("--report-output", default="")
    p.add_argument("--sim-cache", default="")
    return p.parse_args(argv)


def clamp(v: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, float(v)))


def srgb_to_linear_channel(c: float) -> float:
    c = clamp(c, 0.0, 1.0)
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_to_linear_rgba(hex_str: str | None, fallback: str = "#808080", alpha: float = 1.0) -> tuple[float, float, float, float]:
    raw = (hex_str or fallback).strip()
    if not raw.startswith("#"):
        raw = fallback
    h = raw.lstrip("#")
    if len(h) == 3:
        h = "".join(ch * 2 for ch in h)
    if len(h) != 6:
        h = fallback.lstrip("#")
    try:
        r = int(h[0:2], 16) / 255.0
        g = int(h[2:4], 16) / 255.0
        b = int(h[4:6], 16) / 255.0
    except ValueError:
        r, g, b = 0.5, 0.5, 0.5
    return (
        srgb_to_linear_channel(r),
        srgb_to_linear_channel(g),
        srgb_to_linear_channel(b),
        clamp(alpha, 0.0, 1.0),
    )


def resolve_jailed_path(workspace_root: Path, ref: str, scene_base_dir: Path | None = None) -> Path | None:
    if not isinstance(ref, str):
        return None
    cleaned = ref.strip()
    if not cleaned or cleaned.startswith("data:") or cleaned.startswith("builtin:"):
        return None
    if "\0" in cleaned or "\\" in cleaned:
        return None
    ws_real = workspace_root.resolve()
    candidates = []
    if cleaned.startswith("./") or cleaned.startswith("../"):
        if scene_base_dir is not None:
            candidates.append((scene_base_dir / cleaned).resolve())
        candidates.append((ws_real / cleaned).resolve())
    else:
        candidates.append((ws_real / cleaned.lstrip("/")).resolve())
        if scene_base_dir is not None:
            candidates.append((scene_base_dir / cleaned.lstrip("/")).resolve())

    for cand in candidates:
        try:
            cand.relative_to(ws_real)
        except ValueError:
            continue
        if cand.is_file():
            return cand
    return None


def resolve_jailed_output(workspace_root: Path, rel_path: str) -> Path:
    ws_real = workspace_root.resolve()
    if not rel_path or "\0" in rel_path or "\\" in rel_path or rel_path.startswith("/") or ".." in Path(rel_path).parts:
        raise ValueError(f"Unsafe output path: {rel_path}")
    target = (ws_real / rel_path).resolve()
    target.relative_to(ws_real)
    return target


def three_trs_to_blender_matrix(pos, rot, scale) -> Matrix:
    px, py, pz = float(pos[0]), float(pos[1]), float(pos[2])
    rx, ry, rz = float(rot[0]), float(rot[1]), float(rot[2])
    sx, sy, sz = float(scale[0]), float(scale[1]), float(scale[2])
    # Three.js default Euler order is XYZ
    m_t = Matrix.Translation(Vector((px, py, pz)))
    m_r = Euler((rx, ry, rz), 'XYZ').to_matrix().to_4x4()
    m_s = Matrix.Diagonal(Vector((sx, sy, sz, 1.0)))
    m_three = m_t @ m_r @ m_s
    return BASIS_T2B @ m_three @ BASIS_B2T


def three_vec_to_blender(v) -> Vector:
    return Vector((float(v[0]), -float(v[2]), float(v[1])))


def set_bsdf_input(bsdf, names: list[str], value) -> None:
    for name in names:
        sock = bsdf.inputs.get(name)
        if sock is not None:
            try:
                sock.default_value = value
                return
            except Exception:
                continue


def get_bsdf_input(bsdf, names: list[str]):
    for name in names:
        sock = bsdf.inputs.get(name)
        if sock is not None:
            return sock
    return None


def find_bsdf(mat: bpy.types.Material | None):
    """Locale-safe Principled BSDF lookup (non-English Blender locales rename 'Principled BSDF')."""
    if mat is None or not getattr(mat, "node_tree", None):
        return None
    return next((n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED'), None)


def mix_rgba(nt, blend_type: str = "MIX", fac: float = 0.5, col_a=None, col_b=None, clamp_result: bool = True):
    """Blender 4.2+/5.x safe RGBA ShaderNodeMix using explicit socket indices (0=Fac, 6=A, 7=B, out 2=Result)."""
    n = nt.nodes.new("ShaderNodeMix")
    n.data_type = "RGBA"
    n.blend_type = blend_type
    n.clamp_factor = True
    n.clamp_result = clamp_result
    n.inputs[0].default_value = fac
    if col_a is not None:
        n.inputs[6].default_value = col_a
    if col_b is not None:
        n.inputs[7].default_value = col_b
    return n


def strip_metal_unsafe_ao_nodes(mat: bpy.types.Material | None) -> int:
    """
    Neutralize ShaderNodeAmbientOcclusion nodes that trigger ~9-16x unnormalized radiance blowup
    on Apple Silicon Cycles Metal GPUs (Blender 5.x). Replaces each AO node with its upstream Color
    socket or constant RGB value so material albedo stays physically accurate.
    """
    if mat is None or not getattr(mat, "node_tree", None):
        return 0
    nt = mat.node_tree
    removed = 0
    for n in list(nt.nodes):
        if n.type == 'AMBIENT_OCCLUSION':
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


def resolve_cached_pbr_pack_maps(pack_ref: str) -> dict[str, Path]:
    """Resolve locally cached CC0 PBR map paths from ~/.pi-3d/packs (supports both pack.json and ambientCG native names)."""
    if not isinstance(pack_ref, str) or ":" not in pack_ref:
        return {}
    source, rest = pack_ref.strip().split(":", 1)
    if source not in ("polyhaven", "ambientcg"):
        return {}
    asset_id, resolution = (rest.split("@", 1) if "@" in rest else (rest, ""))
    for seg in (source, asset_id, resolution):
        if ".." in seg or "/" in seg or "\\" in seg or "\0" in seg:
            return {}
    res = resolution or ("2K-JPG" if source == "ambientcg" else "4k" if asset_id == "knitted_fleece" else "2k")
    packs_root = Path(os.environ.get("PI3D_PACKS_DIR", "").strip() or (Path.home() / ".pi-3d" / "packs")).expanduser().resolve()
    cand = (packs_root / "pbr" / source / asset_id / res).resolve()
    try:
        cand.relative_to(packs_root)
    except ValueError:
        return {}
    if not cand.is_dir():
        return {}

    maps: dict[str, Path] = {}
    manifest = cand / "pack.json"
    if manifest.is_file():
        try:
            data = json.loads(manifest.read_text(encoding="utf-8"))
            raw_maps = data.get("maps") or {}
            for slot in ("color", "normal", "roughness", "displacement", "ao"):
                entry = raw_maps.get(slot)
                fname = entry.get("file") if isinstance(entry, dict) else entry
                if isinstance(fname, str) and fname and "/" not in fname and "\\" not in fname and ".." not in fname:
                    fp = cand / fname
                    if fp.is_file():
                        maps[slot] = fp
        except Exception:
            pass

    # Fallback discovery for ambientCG (*_Color.jpg / *_NormalGL.jpg) or normalized filenames (color.jpg / normal.jpg)
    for fp in sorted(cand.iterdir()):
        if not fp.is_file() or fp.suffix.lower() not in (".jpg", ".jpeg", ".png", ".webp", ".exr", ".tif", ".tiff"):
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
        elif "ao" not in maps and ("_ambientocclusion." in low or "_ao." in low):
            maps["ao"] = fp
    return maps


def apply_procedural_weave(
    mat: bpy.types.Material,
    bsdf,
    out_node,
    spec: dict,
    workspace_root: Path,
    scene_base_dir: Path | None,
    temp_dir: Path,
) -> bool:
    """
    Build style-neutral film-grade procedural 3D textile shaders verified on Blender 5.3 Cycles:
    - `v-stitch-knit` / `ribbed-knit`: interlocking V-stitch chevron heightfield, heather melange,
      crevice darkening, optional 4K normal blend, True Cycles Displacement, and soft brushed-wool sheen.
    - `tartan-plaid`: multi-band woven warp/weft tartan stripes with diagonal cotton twill bump.
    """
    weave = spec.get("weave")
    if not isinstance(weave, dict):
        return False
    pattern = str(weave.get("pattern") or "")
    if pattern not in ("v-stitch-knit", "ribbed-knit", "tartan-plaid"):
        return False

    nt = mat.node_tree
    base_rgba = hex_to_linear_rgba(spec.get("color"), "#345078", 1.0)
    yarn_rgb = base_rgba[:3]

    if pattern == "tartan-plaid":
        light_rgba = hex_to_linear_rgba(weave.get("heatherColor"), "#d2c2b2", 1.0)
        dark_rgba = hex_to_linear_rgba(weave.get("accentColor"), "#241a18", 1.0)
        accent_rgba = hex_to_linear_rgba(weave.get("tertiaryColor"), "#8f3232", 1.0)
        scale_u = clamp(weave.get("uStitches", 18.0), 2.0, 120.0)
        scale_v = clamp(weave.get("vCourses", 18.0), 2.0, 120.0)

        tc = nt.nodes.new("ShaderNodeTexCoord")
        mp = nt.nodes.new("ShaderNodeMapping")
        mp.inputs["Scale"].default_value = (scale_u, scale_u, scale_v)
        nt.links.new(tc.outputs["Object" if weave.get("projection") == "cylindrical" else "UV"], mp.inputs["Vector"])

        sep = nt.nodes.new("ShaderNodeSeparateXYZ")
        nt.links.new(mp.outputs["Vector"], sep.inputs["Vector"])
        if weave.get("projection") == "cylindrical":
            add_xy = nt.nodes.new("ShaderNodeMath")
            add_xy.operation = "ADD"
            nt.links.new(sep.outputs["X"], add_xy.inputs[0])
            mul_y = nt.nodes.new("ShaderNodeMath")
            mul_y.operation = "MULTIPLY"
            mul_y.inputs[1].default_value = 0.55
            nt.links.new(sep.outputs["Y"], mul_y.inputs[0])
            nt.links.new(mul_y.outputs["Value"], add_xy.inputs[1])
            u_sock = add_xy.outputs["Value"]
            v_sock = sep.outputs["Z"]
        else:
            u_sock = sep.outputs["X"]
            v_sock = sep.outputs["Y"]

        def stripe_band(val_sock, lo: float, hi: float):
            fr = nt.nodes.new("ShaderNodeMath")
            fr.operation = "FRACT"
            nt.links.new(val_sock, fr.inputs[0])
            s1 = nt.nodes.new("ShaderNodeMapRange")
            s1.clamp = True
            s1.inputs["From Min"].default_value = lo - 0.03
            s1.inputs["From Max"].default_value = lo + 0.03
            nt.links.new(fr.outputs["Value"], s1.inputs["Value"])
            s2 = nt.nodes.new("ShaderNodeMapRange")
            s2.clamp = True
            s2.inputs["From Min"].default_value = hi - 0.03
            s2.inputs["From Max"].default_value = hi + 0.03
            s2.inputs["To Min"].default_value = 1.0
            s2.inputs["To Max"].default_value = 0.0
            nt.links.new(fr.outputs["Value"], s2.inputs["Value"])
            prod = nt.nodes.new("ShaderNodeMath")
            prod.operation = "MULTIPLY"
            nt.links.new(s1.outputs["Result"], prod.inputs[0])
            nt.links.new(s2.outputs["Result"], prod.inputs[1])
            return prod.outputs["Value"]

        def avg2(a, b, mult: float = 0.88):
            ad = nt.nodes.new("ShaderNodeMath")
            ad.operation = "ADD"
            nt.links.new(a, ad.inputs[0])
            nt.links.new(b, ad.inputs[1])
            sc = nt.nodes.new("ShaderNodeMath")
            sc.operation = "MULTIPLY"
            sc.inputs[1].default_value = 0.5 * mult
            nt.links.new(ad.outputs["Value"], sc.inputs[0])
            return sc.outputs["Value"]

        c_fac = avg2(stripe_band(u_sock, 0.15, 0.42), stripe_band(v_sock, 0.15, 0.42), 0.90)
        d_fac = avg2(stripe_band(u_sock, 0.62, 0.78), stripe_band(v_sock, 0.62, 0.78), 0.88)
        r_fac = avg2(stripe_band(u_sock, 0.86, 0.93), stripe_band(v_sock, 0.86, 0.93), 0.85)

        m1 = mix_rgba(nt, "MIX", 0.0, base_rgba, light_rgba)
        nt.links.new(c_fac, m1.inputs[0])
        m2 = mix_rgba(nt, "MIX", 0.0, None, dark_rgba)
        nt.links.new(d_fac, m2.inputs[0])
        nt.links.new(m1.outputs[2], m2.inputs[6])
        m3 = mix_rgba(nt, "MIX", 0.0, None, accent_rgba)
        nt.links.new(r_fac, m3.inputs[0])
        nt.links.new(m2.outputs[2], m3.inputs[6])
        nt.links.new(m3.outputs[2], bsdf.inputs["Base Color"])

        twill = nt.nodes.new("ShaderNodeTexWave")
        twill.wave_type = "BANDS"
        twill.bands_direction = "DIAGONAL"
        twill.inputs["Scale"].default_value = 95.0
        nt.links.new(mp.outputs["Vector"], twill.inputs["Vector"])
        bump = nt.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.22
        bump.inputs["Distance"].default_value = 0.001
        nt.links.new(twill.outputs["Fac"], bump.inputs["Height"])
        nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])

        set_bsdf_input(bsdf, ["Roughness"], clamp(spec.get("roughness", 0.88), 0.4, 1.0))
        set_bsdf_input(bsdf, ["Specular IOR Level"], 0.14)
        set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], clamp(spec.get("sheen", 0.45), 0.0, 1.0))
        set_bsdf_input(bsdf, ["Sheen Roughness"], 0.60)
        return True

    # Interlocking 3D V-stitch knit & 2x2 ribbed knit
    rib_mode = pattern == "ribbed-knit"
    use_cyl = weave.get("projection") == "cylindrical"
    u_stitches = clamp(weave.get("uStitches", 46.0 if rib_mode else 52.0), 4.0, 200.0)
    v_courses = clamp(weave.get("vCourses", 48.0 if rib_mode else 84.0), 4.0, 200.0)
    disp_scale = clamp(weave.get("displacementScale", spec.get("displacementScale", 0.0046)), 0.0, 0.05)

    heather_rgba = (
        hex_to_linear_rgba(weave.get("heatherColor"), "#6a7f9c", 1.0)
        if weave.get("heatherColor")
        else (min(1.0, yarn_rgb[0] * 1.45 + 0.05), min(1.0, yarn_rgb[1] * 1.42 + 0.05), min(1.0, yarn_rgb[2] * 1.45 + 0.05), 1.0)
    )

    if hasattr(mat, "displacement_method"):
        try:
            mat.displacement_method = "BOTH"
        except Exception:
            pass

    tex_coord = nt.nodes.new("ShaderNodeTexCoord")
    if use_cyl:
        sep_o = nt.nodes.new("ShaderNodeSeparateXYZ")
        nt.links.new(tex_coord.outputs["Object"], sep_o.inputs["Vector"])
        atan = nt.nodes.new("ShaderNodeMath")
        atan.operation = "ARCTAN2"
        nt.links.new(sep_o.outputs["X"], atan.inputs[0])
        nt.links.new(sep_o.outputs["Y"], atan.inputs[1])
        u_norm = nt.nodes.new("ShaderNodeMath")
        u_norm.operation = "MULTIPLY"
        u_norm.inputs[1].default_value = 1.0 / (2.0 * math.pi)
        nt.links.new(atan.outputs["Value"], u_norm.inputs[0])
        u_in = u_norm.outputs["Value"]
        v_in = sep_o.outputs["Z"]
        uv_vec = tex_coord.outputs["Object"]
    else:
        sep = nt.nodes.new("ShaderNodeSeparateXYZ")
        nt.links.new(tex_coord.outputs["UV"], sep.inputs["Vector"])
        u_in = sep.outputs["X"]
        v_in = sep.outputs["Y"]
        uv_vec = tex_coord.outputs["UV"]

    su = nt.nodes.new("ShaderNodeMath")
    su.operation = "MULTIPLY"
    su.inputs[1].default_value = u_stitches * (1.25 if rib_mode else 1.0)
    nt.links.new(u_in, su.inputs[0])

    sv = nt.nodes.new("ShaderNodeMath")
    sv.operation = "MULTIPLY"
    sv.inputs[1].default_value = v_courses
    nt.links.new(v_in, sv.inputs[0])

    su_frac = nt.nodes.new("ShaderNodeMath")
    su_frac.operation = "FRACT"
    nt.links.new(su.outputs["Value"], su_frac.inputs[0])
    cx = nt.nodes.new("ShaderNodeMath")
    cx.operation = "SUBTRACT"
    cx.inputs[1].default_value = 0.5
    nt.links.new(su_frac.outputs["Value"], cx.inputs[0])
    abs_cx = nt.nodes.new("ShaderNodeMath")
    abs_cx.operation = "ABSOLUTE"
    nt.links.new(cx.outputs["Value"], abs_cx.inputs[0])

    v_shift = nt.nodes.new("ShaderNodeMath")
    v_shift.operation = "MULTIPLY"
    v_shift.inputs[1].default_value = 1.45
    nt.links.new(abs_cx.outputs["Value"], v_shift.inputs[0])
    sv_chev = nt.nodes.new("ShaderNodeMath")
    sv_chev.operation = "ADD"
    nt.links.new(sv.outputs["Value"], sv_chev.inputs[0])
    nt.links.new(v_shift.outputs["Value"], sv_chev.inputs[1])

    arm_ang = nt.nodes.new("ShaderNodeMath")
    arm_ang.operation = "MULTIPLY"
    arm_ang.inputs[1].default_value = math.pi * 2.0
    nt.links.new(abs_cx.outputs["Value"], arm_ang.inputs[0])
    arm_sin = nt.nodes.new("ShaderNodeMath")
    arm_sin.operation = "SINE"
    nt.links.new(arm_ang.outputs["Value"], arm_sin.inputs[0])
    arm_abs = nt.nodes.new("ShaderNodeMath")
    arm_abs.operation = "ABSOLUTE"
    nt.links.new(arm_sin.outputs["Value"], arm_abs.inputs[0])
    arm_h = nt.nodes.new("ShaderNodeMath")
    arm_h.operation = "POWER"
    arm_h.inputs[1].default_value = 0.75
    nt.links.new(arm_abs.outputs["Value"], arm_h.inputs[0])

    chev_ang = nt.nodes.new("ShaderNodeMath")
    chev_ang.operation = "MULTIPLY"
    chev_ang.inputs[1].default_value = math.pi * 2.0
    nt.links.new(sv_chev.outputs["Value"], chev_ang.inputs[0])
    chev_cos = nt.nodes.new("ShaderNodeMath")
    chev_cos.operation = "COSINE"
    nt.links.new(chev_ang.outputs["Value"], chev_cos.inputs[0])
    chev_h = nt.nodes.new("ShaderNodeMapRange")
    chev_h.inputs["From Min"].default_value = -1.0
    chev_h.inputs["From Max"].default_value = 1.0
    chev_h.inputs["To Min"].default_value = 0.28
    chev_h.inputs["To Max"].default_value = 1.0
    nt.links.new(chev_cos.outputs["Value"], chev_h.inputs["Value"])

    vstitch_h = nt.nodes.new("ShaderNodeMath")
    vstitch_h.operation = "MULTIPLY"
    nt.links.new(arm_h.outputs["Value"], vstitch_h.inputs[0])
    nt.links.new(chev_h.outputs["Result"], vstitch_h.inputs[1])
    height_out = vstitch_h.outputs["Value"]

    if rib_mode:
        rib_ang = nt.nodes.new("ShaderNodeMath")
        rib_ang.operation = "MULTIPLY"
        rib_ang.inputs[1].default_value = math.pi * 0.5
        nt.links.new(su.outputs["Value"], rib_ang.inputs[0])
        rib_cos = nt.nodes.new("ShaderNodeMath")
        rib_cos.operation = "COSINE"
        nt.links.new(rib_ang.outputs["Value"], rib_cos.inputs[0])
        rib_map = nt.nodes.new("ShaderNodeMapRange")
        rib_map.inputs["From Min"].default_value = -1.0
        rib_map.inputs["From Max"].default_value = 1.0
        rib_map.inputs["To Min"].default_value = 0.35
        rib_map.inputs["To Max"].default_value = 1.0
        nt.links.new(rib_cos.outputs["Value"], rib_map.inputs["Value"])
        comb_rib = nt.nodes.new("ShaderNodeMath")
        comb_rib.operation = "MULTIPLY"
        nt.links.new(vstitch_h.outputs["Value"], comb_rib.inputs[0])
        nt.links.new(rib_map.outputs["Result"], comb_rib.inputs[1])
        height_out = comb_rib.outputs["Value"]

    heather_noise = nt.nodes.new("ShaderNodeTexNoise")
    heather_noise.inputs["Scale"].default_value = 195.0
    heather_noise.inputs["Detail"].default_value = 10.0
    heather_noise.inputs["Roughness"].default_value = 0.78
    nt.links.new(uv_vec, heather_noise.inputs["Vector"])

    mix_heather = mix_rgba(nt, "MIX", 0.5, base_rgba, heather_rgba)
    nt.links.new(heather_noise.outputs["Fac"], mix_heather.inputs[0])

    crevice_ao = nt.nodes.new("ShaderNodeMapRange")
    crevice_ao.clamp = True
    crevice_ao.inputs["From Min"].default_value = 0.05
    crevice_ao.inputs["From Max"].default_value = 0.85
    crevice_ao.inputs["To Min"].default_value = 0.45
    crevice_ao.inputs["To Max"].default_value = 1.04
    nt.links.new(height_out, crevice_ao.inputs["Value"])

    comb_c = nt.nodes.new("ShaderNodeCombineColor")
    nt.links.new(crevice_ao.outputs["Result"], comb_c.inputs["Red"])
    nt.links.new(crevice_ao.outputs["Result"], comb_c.inputs["Green"])
    nt.links.new(crevice_ao.outputs["Result"], comb_c.inputs["Blue"])

    mix_crev = mix_rgba(nt, "MULTIPLY", 0.86, None, None)
    nt.links.new(mix_heather.outputs[2], mix_crev.inputs[6])
    nt.links.new(comb_c.outputs["Color"], mix_crev.inputs[7])
    nt.links.new(mix_crev.outputs[2], bsdf.inputs["Base Color"])

    bump_v = nt.nodes.new("ShaderNodeBump")
    bump_v.inputs["Strength"].default_value = 0.52
    bump_v.inputs["Distance"].default_value = 0.0032
    nt.links.new(height_out, bump_v.inputs["Height"])

    # Optional 4K knitted_fleece or workspace normal map blended underneath V-stitch height
    fleece_img = None
    if spec.get("normalMap"):
        fleece_img = load_image_from_ref(spec["normalMap"], workspace_root, scene_base_dir, temp_dir, non_color=True)
    if fleece_img is None:
        pack_maps = resolve_cached_pbr_pack_maps(spec.get("materialPackRef") or "polyhaven:knitted_fleece@4k")
        if "normal" in pack_maps:
            try:
                fleece_img = bpy.data.images.load(str(pack_maps["normal"]), check_existing=True)
                fleece_img.colorspace_settings.name = "Non-Color"
            except Exception:
                fleece_img = None
    if fleece_img is not None:
        mapping_pbr = nt.nodes.new("ShaderNodeMapping")
        mapping_pbr.inputs["Scale"].default_value = (12.0, 12.0, 12.0)
        nt.links.new(uv_vec, mapping_pbr.inputs["Vector"])
        tex_n = nt.nodes.new("ShaderNodeTexImage")
        tex_n.image = fleece_img
        if use_cyl:
            tex_n.projection = "BOX"
            tex_n.projection_blend = 0.25
        nt.links.new(mapping_pbr.outputs["Vector"], tex_n.inputs["Vector"])
        nmap = nt.nodes.new("ShaderNodeNormalMap")
        nmap.inputs["Strength"].default_value = 0.48
        nt.links.new(tex_n.outputs["Color"], nmap.inputs["Color"])
        nt.links.new(nmap.outputs["Normal"], bump_v.inputs["Normal"])

    nt.links.new(bump_v.outputs["Normal"], bsdf.inputs["Normal"])

    if disp_scale > 1e-6:
        disp = nt.nodes.new("ShaderNodeDisplacement")
        disp.inputs["Midlevel"].default_value = 0.5
        disp.inputs["Scale"].default_value = disp_scale
        nt.links.new(height_out, disp.inputs["Height"])
        nt.links.new(disp.outputs["Displacement"], out_node.inputs["Displacement"])

    set_bsdf_input(bsdf, ["Roughness"], clamp(spec.get("roughness", 0.94), 0.5, 1.0))
    set_bsdf_input(bsdf, ["Specular IOR Level"], 0.08)
    set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], clamp(spec.get("sheen", 0.94), 0.0, 1.0))
    set_bsdf_input(bsdf, ["Sheen Roughness"], clamp(spec.get("sheenRoughness", 0.60), 0.0, 1.0))
    set_bsdf_input(
        bsdf,
        ["Sheen Tint"],
        (
            min(1.0, yarn_rgb[0] * 1.45 + 0.14),
            min(1.0, yarn_rgb[1] * 1.42 + 0.12),
            min(1.0, yarn_rgb[2] * 1.45 + 0.12),
            1.0,
        ),
    )
    return True


def load_image_from_ref(ref: str, workspace_root: Path, scene_base_dir: Path | None, temp_dir: Path, non_color: bool = False):
    if not isinstance(ref, str) or not ref.strip():
        return None
    if ref.startswith("data:image/"):
        try:
            header, b64 = ref.split(",", 1)
            ext = ".png"
            if "jpeg" in header or "jpg" in header:
                ext = ".jpg"
            elif "webp" in header:
                ext = ".webp"
            raw = base64.b64decode(b64)
            tmp_file = temp_dir / f"tex_{abs(hash(ref)) % 10000000}{ext}"
            tmp_file.write_bytes(raw)
            img = bpy.data.images.load(str(tmp_file), check_existing=True)
            if non_color:
                img.colorspace_settings.name = 'Non-Color'
            return img
        except Exception:
            return None

    path = resolve_jailed_path(workspace_root, ref, scene_base_dir)
    if path is None:
        return None
    try:
        img = bpy.data.images.load(str(path), check_existing=True)
        if non_color:
            img.colorspace_settings.name = 'Non-Color'
        return img
    except Exception:
        return None


def build_pbr_material(
    name: str,
    mat_spec: dict | None,
    workspace_root: Path,
    scene_base_dir: Path | None,
    temp_dir: Path,
    unlit: bool = False,
    image_src: str | None = None,
) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    if bpy.app.version < (5, 0, 0):
        mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()

    out_node = nt.nodes.new("ShaderNodeOutputMaterial")
    out_node.location = (500, 0)

    spec = mat_spec or {}
    color_rgba = hex_to_linear_rgba(spec.get("color"), "#8b92a5", 1.0)
    opacity = clamp(spec.get("opacity", 1.0), 0.0, 1.0)

    if unlit:
        em = nt.nodes.new("ShaderNodeEmission")
        em.name = "Pi3DUnlitEmission"
        em.location = (180, 0)
        em.inputs["Color"].default_value = color_rgba
        em.inputs["Strength"].default_value = 1.0
        transp = nt.nodes.new("ShaderNodeBsdfTransparent")
        transp.location = (180, -160)
        mix = nt.nodes.new("ShaderNodeMixShader")
        mix.name = "Pi3DOpacityMix"
        mix.location = (360, 0)
        mix.inputs["Fac"].default_value = opacity
        nt.links.new(transp.outputs["BSDF"], mix.inputs[1])
        nt.links.new(em.outputs["Emission"], mix.inputs[2])
        nt.links.new(mix.outputs["Shader"], out_node.inputs["Surface"])
        src = image_src or spec.get("map")
        if src:
            img = load_image_from_ref(src, workspace_root, scene_base_dir, temp_dir, non_color=False)
            if img is not None:
                tex = nt.nodes.new("ShaderNodeTexImage")
                tex.location = (-160, 0)
                tex.image = img
                nt.links.new(tex.outputs["Color"], em.inputs["Color"])
                if opacity < 0.999 or img.depth == 32:
                    math_mul = nt.nodes.new("ShaderNodeMath")
                    math_mul.name = "Pi3DOpacityMul"
                    math_mul.operation = 'MULTIPLY'
                    math_mul.inputs[1].default_value = opacity
                    nt.links.new(tex.outputs["Alpha"], math_mul.inputs[0])
                    nt.links.new(math_mul.outputs["Value"], mix.inputs["Fac"])
        return mat

    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.location = (180, 0)
    nt.links.new(bsdf.outputs["BSDF"], out_node.inputs["Surface"])

    set_bsdf_input(bsdf, ["Base Color"], color_rgba)
    set_bsdf_input(bsdf, ["Metallic"], clamp(spec.get("metalness", 0.2), 0.0, 1.0))
    set_bsdf_input(bsdf, ["Roughness"], clamp(spec.get("roughness", 0.35), 0.02, 1.0))
    set_bsdf_input(bsdf, ["Alpha"], opacity)

    # Clearcoat
    clearcoat = clamp(spec.get("clearcoat", 0.0), 0.0, 1.0)
    if clearcoat > 0.0:
        set_bsdf_input(bsdf, ["Coat Weight", "Clearcoat"], clearcoat)
        set_bsdf_input(bsdf, ["Coat Roughness", "Clearcoat Roughness"], clamp(spec.get("clearcoatRoughness", 0.1), 0.0, 1.0))

    # Emissive
    emissive_int = clamp(spec.get("emissiveIntensity", 0.0), 0.0, 20.0)
    if spec.get("emissive") and emissive_int > 0.0:
        set_bsdf_input(bsdf, ["Emission Color", "Emission"], hex_to_linear_rgba(spec.get("emissive"), "#000000", 1.0))
        set_bsdf_input(bsdf, ["Emission Strength"], emissive_int)

    # Sheen (felt, cloth, plush grazing micro-highlight)
    sheen = clamp(spec.get("sheen", 0.0), 0.0, 1.0)
    if sheen > 0.0:
        set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], sheen)
        set_bsdf_input(bsdf, ["Sheen Roughness"], clamp(spec.get("sheenRoughness", 0.65), 0.0, 1.0))
        if spec.get("sheenColor"):
            set_bsdf_input(bsdf, ["Sheen Tint"], hex_to_linear_rgba(spec.get("sheenColor"), "#ffffff", 1.0))

    # Subsurface Scattering (skin, wax, wool, felt, organic props)
    subsurface = clamp(spec.get("subsurface", 0.0), 0.0, 1.0)
    if subsurface > 0.0:
        if hasattr(bsdf, "subsurface_method"):
            try:
                bsdf.subsurface_method = 'RANDOM_WALK'
            except Exception:
                pass
        set_bsdf_input(bsdf, ["Subsurface Weight", "Subsurface"], subsurface)
        set_bsdf_input(bsdf, ["Subsurface Scale"], clamp(spec.get("subsurfaceScale", 0.05), 0.0, 5.0))
        sss_rad = spec.get("subsurfaceRadius")
        if isinstance(sss_rad, (list, tuple)) and len(sss_rad) >= 3:
            set_bsdf_input(
                bsdf,
                ["Subsurface Radius"],
                (clamp(sss_rad[0], 0.0, 10.0), clamp(sss_rad[1], 0.0, 10.0), clamp(sss_rad[2], 0.0, 10.0)),
            )

    # Transmission / Glass
    transmission = clamp(spec.get("transmission", 0.0), 0.0, 1.0)
    if transmission > 0.0:
        set_bsdf_input(bsdf, ["Transmission Weight", "Transmission"], transmission)
    if spec.get("ior") is not None:
        set_bsdf_input(bsdf, ["IOR"], clamp(spec.get("ior", 1.5), 1.0, 2.333))

    # Optional UV mapping node
    uv_repeat = spec.get("uvRepeat")
    uv_offset = spec.get("uvOffset")
    mapping_out = None
    if uv_repeat or uv_offset:
        tc = nt.nodes.new("ShaderNodeTexCoord")
        tc.location = (-680, 0)
        mp = nt.nodes.new("ShaderNodeMapping")
        mp.location = (-480, 0)
        if isinstance(uv_repeat, (list, tuple)) and len(uv_repeat) >= 2:
            mp.inputs["Scale"].default_value = (float(uv_repeat[0]), float(uv_repeat[1]), 1.0)
        if isinstance(uv_offset, (list, tuple)) and len(uv_offset) >= 2:
            mp.inputs["Location"].default_value = (float(uv_offset[0]), float(uv_offset[1]), 0.0)
        nt.links.new(tc.outputs["UV"], mp.inputs["Vector"])
        mapping_out = mp.outputs["Vector"]

    # Procedural 3D textile weave (interlocking V-stitch knit, 2x2 ribbed knit, tartan plaid)
    if isinstance(spec.get("weave"), dict):
        if apply_procedural_weave(mat, bsdf, out_node, spec, workspace_root, scene_base_dir, temp_dir):
            return mat

    # Optional cached CC0 materialPackRef fallback when explicit map paths are omitted
    pack_maps = resolve_cached_pbr_pack_maps(spec.get("materialPackRef") or "")

    def attach_tex(ref_key: str, target_names: list[str], non_color: bool = False, y_pos: int = 0, is_normal: bool = False, pack_slot: str | None = None):
        src = spec.get(ref_key)
        img = load_image_from_ref(src, workspace_root, scene_base_dir, temp_dir, non_color=non_color) if src else None
        if img is None and pack_slot and pack_slot in pack_maps:
            try:
                img = bpy.data.images.load(str(pack_maps[pack_slot]), check_existing=True)
                if non_color:
                    img.colorspace_settings.name = 'Non-Color'
            except Exception:
                img = None
        if img is None:
            return
        tex = nt.nodes.new("ShaderNodeTexImage")
        tex.location = (-260, y_pos)
        tex.image = img
        if mapping_out is not None:
            nt.links.new(mapping_out, tex.inputs["Vector"])
        sock = get_bsdf_input(bsdf, target_names)
        if sock is None:
            return
        if is_normal:
            nrm = nt.nodes.new("ShaderNodeNormalMap")
            nrm.location = (-20, y_pos)
            nt.links.new(tex.outputs["Color"], nrm.inputs["Color"])
            nt.links.new(nrm.outputs["Normal"], sock)
        else:
            nt.links.new(tex.outputs["Color"], sock)

    attach_tex("map", ["Base Color"], non_color=False, y_pos=260, pack_slot="color")
    attach_tex("roughnessMap", ["Roughness"], non_color=True, y_pos=20, pack_slot="roughness")
    attach_tex("metalnessMap", ["Metallic"], non_color=True, y_pos=-200)
    attach_tex("normalMap", ["Normal"], non_color=True, y_pos=-420, is_normal=True, pack_slot="normal")
    attach_tex("emissiveMap", ["Emission Color", "Emission"], non_color=False, y_pos=-640)

    # True geometric Displacement (4K PBR height map -> Cycles/EEVEE Displacement output)
    disp_src = spec.get("displacementMap")
    disp_img = load_image_from_ref(disp_src, workspace_root, scene_base_dir, temp_dir, non_color=True) if disp_src else None
    if disp_img is None and "displacement" in pack_maps and spec.get("displacementScale", 0.0) > 0.0:
        try:
            disp_img = bpy.data.images.load(str(pack_maps["displacement"]), check_existing=True)
            disp_img.colorspace_settings.name = 'Non-Color'
        except Exception:
            disp_img = None
    if disp_img is not None:
        if hasattr(mat, "displacement_method"):
            try:
                mat.displacement_method = 'BOTH'
            except Exception:
                pass
        tex_d = nt.nodes.new("ShaderNodeTexImage")
        tex_d.location = (-260, -860)
        tex_d.image = disp_img
        if mapping_out is not None:
            nt.links.new(mapping_out, tex_d.inputs["Vector"])
        disp_node = nt.nodes.new("ShaderNodeDisplacement")
        disp_node.location = (180, -860)
        disp_node.inputs["Scale"].default_value = clamp(spec.get("displacementScale", 0.008), 0.0, 0.25)
        disp_node.inputs["Midlevel"].default_value = clamp(spec.get("displacementMidlevel", 0.5), 0.0, 1.0)
        nt.links.new(tex_d.outputs["Color"], disp_node.inputs["Height"])
        nt.links.new(disp_node.outputs["Displacement"], out_node.inputs["Displacement"])

    return mat


_HAIR_GN_CACHE: dict[str, bpy.types.NodeTree] | None = None


def load_builtin_hair_node_groups() -> dict[str, bpy.types.NodeTree]:
    """Load Blender 4.2+/5.x built-in Hair Curves Geometry Nodes assets on demand."""
    global _HAIR_GN_CACHE
    if _HAIR_GN_CACHE is not None:
        return _HAIR_GN_CACHE
    loaded: dict[str, bpy.types.NodeTree] = {}
    try:
        hair_blend = Path(bpy.utils.resource_path("LOCAL")) / "datafiles" / "assets" / "nodes" / "procedural_hair_node_assets.blend"
        if hair_blend.is_file():
            wanted = ["Frizz Hair Curves", "Hair Curves Noise", "Set Hair Curve Profile"]
            with bpy.data.libraries.load(str(hair_blend), link=False) as (src, dst):
                dst.node_groups = [n for n in wanted if n in src.node_groups and n not in bpy.data.node_groups]
            for n in wanted:
                if n in bpy.data.node_groups:
                    loaded[n] = bpy.data.node_groups[n]
    except Exception:
        pass
    _HAIR_GN_CACHE = loaded
    return loaded


def set_gn_modifier_input(mod: bpy.types.Modifier, key: str, value) -> None:
    """Version-proof Geometry Nodes modifier input setter (Blender 4.2-4.5 & 5.x)."""
    props = getattr(mod, "properties", None)
    inputs = getattr(props, "inputs", None) if props is not None else None
    if inputs is not None:
        try:
            inputs[key] = value
            return
        except Exception:
            try:
                setattr(inputs, key, value)
                return
            except Exception:
                pass
    try:
        mod[key] = value
    except Exception:
        pass


def attach_hair_curves_micro_fuzz(obj: bpy.types.Object, fuzz_spec: dict, base_mat: bpy.types.Material | None) -> bool:
    """Attach deterministic O(N) Blender 4.2+/5.x native Hair-Curve micro-fuzz for knit/wool/plush surfaces."""
    if not hasattr(bpy.data, "hair_curves"):
        return False
    try:
        strand_count = int(clamp(fuzz_spec.get("density", 8000), 100, 40000))
        length = clamp(fuzz_spec.get("length", 0.006), 0.001, 0.5)
        thickness = clamp(fuzz_spec.get("thickness", 0.00018), 0.00005, 0.05)
        roughness = clamp(fuzz_spec.get("roughness", 0.35), 0.0, 1.0)
        frizz = clamp(fuzz_spec.get("frizz", roughness * length * 0.65), 0.0, 0.05)
        seed = int(clamp(fuzz_spec.get("seed", 1), 0, 999999))

        rng = random.Random(seed)
        mesh = obj.data
        mesh.calc_loop_triangles()
        tris = []
        areas = []
        for tri in mesh.loop_triangles:
            v0 = mesh.vertices[tri.vertices[0]].co.copy()
            v1 = mesh.vertices[tri.vertices[1]].co.copy()
            v2 = mesh.vertices[tri.vertices[2]].co.copy()
            n = tri.normal.normalized()
            area = 0.5 * (v1 - v0).cross(v2 - v0).length
            if area > 1e-9:
                tris.append((v0, v1, v2, n))
                areas.append(area)
        if not tris:
            return False

        total_area = sum(areas)
        cdf = []
        acc = 0.0
        for a in areas:
            acc += a / total_area
            cdf.append(acc)

        n_pts = 4
        positions: list[float] = []
        radii: list[float] = []
        sizes = [n_pts] * strand_count
        for _ in range(strand_count):
            ti = min(len(tris) - 1, bisect.bisect_left(cdf, rng.random()))
            v0, v1, v2, n = tris[ti]
            u, v_b = rng.random(), rng.random()
            if u + v_b > 1.0:
                u, v_b = 1.0 - u, 1.0 - v_b
            cur = v0 + (v1 - v0) * u + (v2 - v0) * v_b
            slen = length * rng.uniform(0.55, 1.35)
            bend = Vector((rng.uniform(-1.0, 1.0), rng.uniform(-1.0, 1.0), rng.uniform(-1.0, 1.0)))
            if bend.length > 1e-5:
                bend.normalize()
            for s in range(n_pts):
                t = s / (n_pts - 1)
                if s > 0:
                    step_dir = (n * (1.0 - 0.55 * t) + bend * (0.75 * t)).normalized()
                    cur = cur + step_dir * (slen / (n_pts - 1))
                positions.extend((cur.x, cur.y, cur.z))
                radii.append(thickness * (1.0 - 0.70 * t))

        cdata = bpy.data.hair_curves.new(name=f"{obj.name}_MicroFuzz")
        cdata.add_curves(sizes)
        cdata.points.foreach_set("position", positions)
        if "radius" not in cdata.attributes:
            cdata.attributes.new("radius", "FLOAT", "POINT")
        cdata.attributes["radius"].data.foreach_set("value", radii)
        fuzz_obj = bpy.data.objects.new(name=f"{obj.name}_MicroFuzz", object_data=cdata)
        bpy.context.collection.objects.link(fuzz_obj)
        fuzz_obj.parent = obj

        fuzz_mat = bpy.data.materials.new(name=f"{obj.name}_FuzzMat")
        if bpy.app.version < (5, 0, 0):
            fuzz_mat.use_nodes = True
        bsdf = find_bsdf(fuzz_mat)
        if bsdf is not None:
            col = hex_to_linear_rgba(fuzz_spec.get("color"), "#f0e8dc", 1.0)
            if not fuzz_spec.get("color") and base_mat is not None and base_mat.node_tree:
                b_bsdf = find_bsdf(base_mat)
                if b_bsdf is not None and b_bsdf.inputs.get("Base Color") is not None:
                    base_c = tuple(b_bsdf.inputs["Base Color"].default_value)
                    col = (min(1.0, base_c[0] * 1.38 + 0.10), min(1.0, base_c[1] * 1.35 + 0.09), min(1.0, base_c[2] * 1.38 + 0.10), 1.0)
            set_bsdf_input(bsdf, ["Base Color"], col)
            set_bsdf_input(bsdf, ["Roughness"], 0.78)
            set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], 0.95)
            set_bsdf_input(bsdf, ["Sheen Roughness"], 0.42)
            set_bsdf_input(bsdf, ["Subsurface Weight", "Subsurface"], 0.85)
            set_bsdf_input(bsdf, ["Subsurface Scale"], 0.008)
        fuzz_obj.data.materials.append(fuzz_mat)

        ng_map = load_builtin_hair_node_groups()
        if "Frizz Hair Curves" in ng_map and frizz > 1e-5:
            m_fr = fuzz_obj.modifiers.new("FrizzFuzz", "NODES")
            m_fr.node_group = ng_map["Frizz Hair Curves"]
            set_gn_modifier_input(m_fr, "Input_3", 0.65)
            set_gn_modifier_input(m_fr, "Input_11", frizz)
            set_gn_modifier_input(m_fr, "Input_2", 0.4)
            set_gn_modifier_input(m_fr, "Input_8", seed + 13)
        return True
    except Exception:
        return False


def attach_procedural_fuzz(obj: bpy.types.Object, fuzz_spec: dict, base_mat: bpy.types.Material | None) -> None:
    """Attach deterministic fine-fiber fuzz using Blender 4.2+/5.x native Hair Curves (with particle fallback)."""
    if obj.type != 'MESH' or not isinstance(fuzz_spec, dict) or not fuzz_spec.get("enabled"):
        return
    engine = str(fuzz_spec.get("engine") or "hair-curves").lower()
    if engine != "particles" and attach_hair_curves_micro_fuzz(obj, fuzz_spec, base_mat):
        return
    try:
        density = int(clamp(fuzz_spec.get("density", 4000), 100, 40000))
        length = clamp(fuzz_spec.get("length", 0.025), 0.001, 0.5)
        thickness = clamp(fuzz_spec.get("thickness", 0.002), 0.0002, 0.05)
        roughness = clamp(fuzz_spec.get("roughness", 0.35), 0.0, 1.0)
        clump = clamp(fuzz_spec.get("clump", 0.15), -1.0, 1.0)
        seed = int(clamp(fuzz_spec.get("seed", 1), 0, 999999))

        mod = obj.modifiers.new(name="Pi3DFuzz", type='PARTICLE_SYSTEM')
        ps = mod.particle_system
        ps.seed = seed
        settings = ps.settings
        settings.type = 'HAIR'
        settings.use_advanced_hair = True
        parent_count = max(120, min(2500, density // 6))
        child_mult = max(1, min(20, density // parent_count))
        settings.count = parent_count
        settings.hair_length = length
        settings.hair_step = 4
        settings.root_radius = thickness
        settings.tip_radius = thickness * 0.25
        settings.radius_scale = 1.0
        settings.render_type = 'PATH'
        settings.child_type = 'INTERPOLATED'
        settings.rendered_child_count = child_mult
        settings.child_nbr = min(child_mult, 4)
        settings.roughness_1 = roughness * 0.02
        settings.roughness_2 = roughness * 0.025
        settings.roughness_endpoint = roughness * 0.03
        settings.clump_factor = clump

        if fuzz_spec.get("color"):
            fuzz_mat = bpy.data.materials.new(name=f"{obj.name}_FuzzMat")
            if bpy.app.version < (5, 0, 0):
                fuzz_mat.use_nodes = True
            bsdf = find_bsdf(fuzz_mat)
            if bsdf is not None:
                set_bsdf_input(bsdf, ["Base Color"], hex_to_linear_rgba(fuzz_spec.get("color"), "#ffffff", 1.0))
                set_bsdf_input(bsdf, ["Roughness"], 0.82)
                set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], 0.85)
                set_bsdf_input(bsdf, ["Sheen Roughness"], 0.55)
            obj.data.materials.append(fuzz_mat)
            settings.material = len(obj.data.materials)
        elif base_mat is not None and len(obj.data.materials) > 0:
            settings.material = 1
    except Exception:
        pass


def constrain_hair_to_head_envelope(pt: Vector, bvh: BVHTree | None, min_clear: float = 0.004, max_loft: float = 0.024) -> Vector:
    """Bidirectionally clamp hair control point to [min_clear, max_loft] from scalp surface (zero skull clipping, zero spike blowouts)."""
    if bvh is None:
        return pt
    loc, normal, _, dist = bvh.find_nearest(pt)
    if loc is None:
        return pt
    signed = (pt - loc).dot(normal)
    if signed < min_clear:
        return loc + normal * min_clear
    if dist > max_loft:
        return loc + (pt - loc).normalized() * max_loft
    return pt


def _hc_attach_hair_particles(
    obj: bpy.types.Object,
    name: str,
    parent_count: int = 800,
    child_count: int = 12,
    length: float = 0.012,
    root_radius: float = 0.0005,
    roughness: float = 0.48,
    clump: float = 0.28,
    brownian: float = 0.003,
    seed: int = 42,
    mat_index: int = 1,
) -> None:
    if obj.type != "MESH" or len(obj.data.polygons) == 0:
        return
    mod = obj.modifiers.new(name=name, type="PARTICLE_SYSTEM")
    ps = mod.particle_system
    ps.seed = int(seed)
    s = ps.settings
    s.type = "HAIR"
    s.use_advanced_hair = True
    if hasattr(s, "use_modifier_stack"):
        s.use_modifier_stack = True
    s.count = max(16, int(parent_count))
    s.hair_length = float(length)
    s.hair_step = 4
    s.render_type = "PATH"
    s.path_start = 0.0
    s.path_end = 1.0
    s.root_radius = float(root_radius)
    s.tip_radius = float(root_radius) * 0.16
    s.radius_scale = 1.0
    s.child_type = "INTERPOLATED"
    s.rendered_child_count = max(1, int(child_count))
    s.child_percent = min(max(1, int(child_count)), 4)
    s.clump_factor = float(clump)
    s.roughness_1 = float(roughness) * 0.011
    s.roughness_2 = float(roughness) * 0.016
    s.roughness_endpoint = float(roughness) * 0.022
    s.brownian_factor = float(brownian)
    s.material = int(mat_index)
    s.use_hair_bspline = True
    obj.show_instancer_for_render = True


def _hc_make_translucent_fuzz_mat(name: str, base_hex: str, trans_hex: str, trans_mix: float = 0.50) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    mix = nt.nodes.new("ShaderNodeMixShader")
    mix.inputs["Fac"].default_value = clamp(trans_mix, 0.0, 0.85)
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])

    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = hex_to_linear_rgba(base_hex, "#cccccc", 1.0)
    bsdf.inputs["Roughness"].default_value = 0.72
    set_bsdf_input(bsdf, ["Specular IOR Level", "Specular"], 0.24)
    set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], 1.0)
    set_bsdf_input(bsdf, ["Sheen Roughness"], 0.50)
    set_bsdf_input(bsdf, ["Sheen Tint"], hex_to_linear_rgba(trans_hex, "#ffffff", 1.0))

    trans = nt.nodes.new("ShaderNodeBsdfTranslucent")
    trans.inputs["Color"].default_value = hex_to_linear_rgba(trans_hex, "#ffffff", 1.0)

    nt.links.new(bsdf.outputs["BSDF"], mix.inputs[1])
    nt.links.new(trans.outputs["BSDF"], mix.inputs[2])
    return mat


def _hc_make_craft_skin_mat(name: str, hc_meta: dict, use_vcol_blush: bool = True) -> bpy.types.Material:
    craft_style = str(hc_meta.get("craftStyle") or "needle-felt")
    imp = clamp(hc_meta.get("surfaceImperfection", 0.65), 0.0, 1.0)
    skin_cfg = hc_meta.get("skin") or {}
    head_local = hc_meta.get("headLocal") or {}
    base_hex = skin_cfg.get("baseColor") or "#E6B792"
    blush_hex = skin_cfg.get("blushColor") or "#DC6B56"
    blush_str = clamp(skin_cfg.get("blushStrength", 0.52), 0.0, 1.0)

    mat = bpy.data.materials.new(name=name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.subsurface_method = "RANDOM_WALK"
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    tc = nt.nodes.new("ShaderNodeTexCoord")
    mottle = nt.nodes.new("ShaderNodeTexNoise")
    mottle.inputs["Scale"].default_value = 56.0 if craft_style == "needle-felt" else 28.0
    mottle.inputs["Detail"].default_value = 9.0
    mottle.inputs["Roughness"].default_value = 0.68
    nt.links.new(tc.outputs["Object"], mottle.inputs["Vector"])

    # Base skin + optional subtle warm/cool handmade mottling (immune to glTF vertex-color renaming!)
    rgb_base = nt.nodes.new("ShaderNodeRGB")
    rgb_base.outputs[0].default_value = hex_to_linear_rgba(base_hex, "#E6B792", 1.0)
    base_sock = rgb_base.outputs[0]

    if imp > 0.05 and craft_style != "designer-vinyl":
        hsv = nt.nodes.new("ShaderNodeHueSaturation")
        hsv.inputs["Value"].default_value = 0.90
        hsv.inputs["Saturation"].default_value = 1.06
        nt.links.new(base_sock, hsv.inputs["Color"])
        cmix = nt.nodes.new("ShaderNodeMix")
        cmix.data_type = "RGBA"
        mf = nt.nodes.new("ShaderNodeMath"); mf.operation = "MULTIPLY"; mf.inputs[1].default_value = 0.22 * imp
        nt.links.new(mottle.outputs["Fac"], mf.inputs[0])
        nt.links.new(mf.outputs["Value"], cmix.inputs["Factor"])
        nt.links.new(base_sock, cmix.inputs["A"])
        nt.links.new(hsv.outputs["Color"], cmix.inputs["B"])
        base_sock = cmix.outputs["Result"]

    # Procedural object-space Gaussian cheek + nose-tip airbrushed blush (works identically after glTF round-trip!)
    if use_vcol_blush and blush_str > 0.01:
        hc_c = head_local.get("center") or [0.0, 0.0, 0.0]
        rx = max(0.05, float(head_local.get("rx", 0.16)))
        ry = max(0.05, float(head_local.get("ry", 0.15)))
        rz = max(0.05, float(head_local.get("rz", 0.16)))
        # Center object coordinates around head_c
        vsub = nt.nodes.new("ShaderNodeVectorMath"); vsub.operation = "SUBTRACT"
        vsub.inputs[1].default_value = (float(hc_c[0]), float(hc_c[1]), float(hc_c[2]))
        nt.links.new(tc.outputs["Object"], vsub.inputs[0])
        sep = nt.nodes.new("ShaderNodeSeparateXYZ")
        nt.links.new(vsub.outputs["Vector"], sep.inputs["Vector"])
        abs_x = nt.nodes.new("ShaderNodeMath"); abs_x.operation = "ABSOLUTE"
        nt.links.new(sep.outputs["X"], abs_x.inputs[0])

        def _g3(cx_sock, cx_v, s_x, cy_v, s_y, cz_v, s_z):
            sx = nt.nodes.new("ShaderNodeMath"); sx.operation = "SUBTRACT"; sx.inputs[1].default_value = cx_v
            nt.links.new(cx_sock, sx.inputs[0])
            dx = nt.nodes.new("ShaderNodeMath"); dx.operation = "DIVIDE"; dx.inputs[1].default_value = s_x
            nt.links.new(sx.outputs["Value"], dx.inputs[0])
            qx = nt.nodes.new("ShaderNodeMath"); qx.operation = "POWER"; qx.inputs[1].default_value = 2.0
            nt.links.new(dx.outputs["Value"], qx.inputs[0])

            sy = nt.nodes.new("ShaderNodeMath"); sy.operation = "SUBTRACT"; sy.inputs[1].default_value = cy_v
            nt.links.new(sep.outputs["Y"], sy.inputs[0])
            dy = nt.nodes.new("ShaderNodeMath"); dy.operation = "DIVIDE"; dy.inputs[1].default_value = s_y
            nt.links.new(sy.outputs["Value"], dy.inputs[0])
            qy = nt.nodes.new("ShaderNodeMath"); qy.operation = "POWER"; qy.inputs[1].default_value = 2.0
            nt.links.new(dy.outputs["Value"], qy.inputs[0])

            sz = nt.nodes.new("ShaderNodeMath"); sz.operation = "SUBTRACT"; sz.inputs[1].default_value = cz_v
            nt.links.new(sep.outputs["Z"], sz.inputs[0])
            dz = nt.nodes.new("ShaderNodeMath"); dz.operation = "DIVIDE"; dz.inputs[1].default_value = s_z
            nt.links.new(sz.outputs["Value"], dz.inputs[0])
            qz = nt.nodes.new("ShaderNodeMath"); qz.operation = "POWER"; qz.inputs[1].default_value = 2.0
            nt.links.new(dz.outputs["Value"], qz.inputs[0])

            a1 = nt.nodes.new("ShaderNodeMath"); a1.operation = "ADD"
            nt.links.new(qx.outputs["Value"], a1.inputs[0]); nt.links.new(qy.outputs["Value"], a1.inputs[1])
            a2 = nt.nodes.new("ShaderNodeMath"); a2.operation = "ADD"
            nt.links.new(a1.outputs["Value"], a2.inputs[0]); nt.links.new(qz.outputs["Value"], a2.inputs[1])
            neg = nt.nodes.new("ShaderNodeMath"); neg.operation = "MULTIPLY"; neg.inputs[1].default_value = -1.0
            nt.links.new(a2.outputs["Value"], neg.inputs[0])
            ex = nt.nodes.new("ShaderNodeMath"); ex.operation = "EXPONENT"
            nt.links.new(neg.outputs["Value"], ex.inputs[0])
            return ex.outputs["Value"]

        cheek_g = _g3(abs_x.outputs["Value"], rx * 0.46, rx * 0.30, -ry * 0.78, ry * 0.56, -rz * 0.20, rz * 0.22)
        nose_g = _g3(abs_x.outputs["Value"], 0.0, rx * 0.18, -ry * 0.96, ry * 0.34, -rz * 0.16, rz * 0.15)
        cs = nt.nodes.new("ShaderNodeMath"); cs.operation = "MULTIPLY"; cs.inputs[1].default_value = blush_str
        nt.links.new(cheek_g, cs.inputs[0])
        ns = nt.nodes.new("ShaderNodeMath"); ns.operation = "MULTIPLY"; ns.inputs[1].default_value = blush_str * 0.45
        nt.links.new(nose_g, ns.inputs[0])
        bt = nt.nodes.new("ShaderNodeMath"); bt.operation = "MAXIMUM"
        nt.links.new(cs.outputs["Value"], bt.inputs[0]); nt.links.new(ns.outputs["Value"], bt.inputs[1])

        bmix = nt.nodes.new("ShaderNodeMix"); bmix.data_type = "RGBA"
        bmix.inputs["B"].default_value = hex_to_linear_rgba(blush_hex, "#DC6B56", 1.0)
        nt.links.new(bt.outputs["Value"], bmix.inputs["Factor"])
        nt.links.new(base_sock, bmix.inputs["A"])
        nt.links.new(bmix.outputs["Result"], bsdf.inputs["Base Color"])
    else:
        nt.links.new(base_sock, bsdf.inputs["Base Color"])

    if craft_style == "needle-felt":
        f1 = nt.nodes.new("ShaderNodeTexNoise")
        f1.inputs["Scale"].default_value = 180.0; f1.inputs["Detail"].default_value = 10.0; f1.inputs["Roughness"].default_value = 0.74
        nt.links.new(tc.outputs["Object"], f1.inputs["Vector"])
        f2 = nt.nodes.new("ShaderNodeTexNoise")
        f2.inputs["Scale"].default_value = 460.0; f2.inputs["Detail"].default_value = 7.0; f2.inputs["Roughness"].default_value = 0.68
        nt.links.new(tc.outputs["Object"], f2.inputs["Vector"])
        fa = nt.nodes.new("ShaderNodeMath"); fa.operation = "ADD"
        nt.links.new(f1.outputs["Fac"], fa.inputs[0]); nt.links.new(f2.outputs["Fac"], fa.inputs[1])
        bmp = nt.nodes.new("ShaderNodeBump")
        bmp.inputs["Strength"].default_value = 0.14 + 0.08 * imp
        bmp.inputs["Distance"].default_value = 0.0022
        nt.links.new(fa.outputs["Value"], bmp.inputs["Height"])
        nt.links.new(bmp.outputs["Normal"], bsdf.inputs["Normal"])
        bsdf.inputs["Roughness"].default_value = 0.90
        set_bsdf_input(bsdf, ["Specular IOR Level", "Specular"], 0.10)
        set_bsdf_input(bsdf, ["Subsurface Weight", "Subsurface"], clamp(skin_cfg.get("subsurface", 0.30), 0.1, 0.6))
        set_bsdf_input(bsdf, ["Subsurface Scale"], 0.013)
        set_bsdf_input(bsdf, ["Subsurface Radius"], (1.0, 0.38, 0.22))
        set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], 0.92)
        set_bsdf_input(bsdf, ["Sheen Roughness"], 0.65)
        set_bsdf_input(bsdf, ["Sheen Tint"], hex_to_linear_rgba("#FFEDD9", "#ffffff", 1.0))
    elif craft_style == "matte-clay":
        clay_n = nt.nodes.new("ShaderNodeTexWave")
        clay_n.wave_type = "RINGS"
        clay_n.inputs["Scale"].default_value = 26.0
        clay_n.inputs["Distortion"].default_value = 6.5
        clay_n.inputs["Detail"].default_value = 4.0
        nt.links.new(tc.outputs["Object"], clay_n.inputs["Vector"])
        bmp = nt.nodes.new("ShaderNodeBump")
        bmp.inputs["Strength"].default_value = 0.05 + 0.07 * imp
        bmp.inputs["Distance"].default_value = 0.0014
        nt.links.new(clay_n.outputs["Fac"], bmp.inputs["Height"])
        nt.links.new(bmp.outputs["Normal"], bsdf.inputs["Normal"])
        bsdf.inputs["Roughness"].default_value = 0.76
        set_bsdf_input(bsdf, ["Specular IOR Level", "Specular"], 0.22)
        set_bsdf_input(bsdf, ["Subsurface Weight", "Subsurface"], 0.24)
        set_bsdf_input(bsdf, ["Subsurface Scale"], 0.011)
        set_bsdf_input(bsdf, ["Subsurface Radius"], (1.0, 0.40, 0.24))
        set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], 0.35)
    else:  # designer-vinyl (soft satin-matte designer toy finish, NOT shiny plastic!)
        bsdf.inputs["Roughness"].default_value = 0.54
        set_bsdf_input(bsdf, ["Specular IOR Level", "Specular"], 0.24)
        set_bsdf_input(bsdf, ["Coat Weight"], 0.05)
        set_bsdf_input(bsdf, ["Coat Roughness"], 0.35)
        set_bsdf_input(bsdf, ["Subsurface Weight", "Subsurface"], 0.14)
        set_bsdf_input(bsdf, ["Subsurface Scale"], 0.009)
        set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], 0.24)
    return mat


def _hc_make_clear_optical_lens_mat(name: str) -> bpy.types.Material:
    """Crystal-clear thin spectacle lens (Transparent + faint Fresnel Glossy sheen, ZERO milky internal reflection!)."""
    mat = bpy.data.materials.new(name=name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    mix = nt.nodes.new("ShaderNodeMixShader")
    trans = nt.nodes.new("ShaderNodeBsdfTransparent")
    trans.inputs["Color"].default_value = (1.0, 1.0, 1.0, 1.0)
    gloss = nt.nodes.new("ShaderNodeBsdfGlossy")
    gloss.inputs["Color"].default_value = hex_to_linear_rgba("#F2F7FF", "#ffffff", 1.0)
    gloss.inputs["Roughness"].default_value = 0.04
    lw = nt.nodes.new("ShaderNodeLayerWeight")
    lw.inputs["Blend"].default_value = 0.12
    mul = nt.nodes.new("ShaderNodeMath"); mul.operation = "MULTIPLY"; mul.inputs[1].default_value = 0.14
    nt.links.new(lw.outputs["Fresnel"], mul.inputs[0])
    nt.links.new(mul.outputs["Value"], mix.inputs["Fac"])
    nt.links.new(trans.outputs["BSDF"], mix.inputs[1])
    nt.links.new(gloss.outputs["BSDF"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])
    return mat


def _hc_make_plush_felt_mat(name: str, base_hex: str) -> bpy.types.Material:
    """Soft tactile matte wool-felt material for Peter Pan scalloped collars & stitched accents."""
    mat = bpy.data.materials.new(name=name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    tc = nt.nodes.new("ShaderNodeTexCoord")
    n = nt.nodes.new("ShaderNodeTexNoise"); n.inputs["Scale"].default_value = 210.0; n.inputs["Detail"].default_value = 8.0
    nt.links.new(tc.outputs["Object"], n.inputs["Vector"])
    bmp = nt.nodes.new("ShaderNodeBump"); bmp.inputs["Strength"].default_value = 0.24; bmp.inputs["Distance"].default_value = 0.0028
    nt.links.new(n.outputs["Fac"], bmp.inputs["Height"])
    nt.links.new(bmp.outputs["Normal"], bsdf.inputs["Normal"])
    c = hex_to_linear_rgba(base_hex, "#F5E9D4", 1.0)
    bsdf.inputs["Base Color"].default_value = c
    bsdf.inputs["Roughness"].default_value = 0.94
    set_bsdf_input(bsdf, ["Specular IOR Level", "Specular"], 0.08)
    set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], 0.92)
    set_bsdf_input(bsdf, ["Sheen Roughness"], 0.65)
    set_bsdf_input(bsdf, ["Sheen Tint"], c)
    return mat


def _hc_make_vstitch_knit_mat(name: str, base_hex: str, dark_hex: str, heather_hex: str, use_uv: bool = True, stitch_scale: float = 34.0, displacement_scale: float = 0.0022) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    tc = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    if use_uv:
        nt.links.new(tc.outputs["UV"], sep.inputs["Vector"])
        u_arc = nt.nodes.new("ShaderNodeMath"); u_arc.operation = "MULTIPLY"; u_arc.inputs[1].default_value = stitch_scale * 0.44
        nt.links.new(sep.outputs["X"], u_arc.inputs[0])
        z_src = sep.outputs["Y"]
    else:
        nt.links.new(tc.outputs["Object"], sep.inputs["Vector"])
        ang = nt.nodes.new("ShaderNodeMath"); ang.operation = "ARCTAN2"
        nt.links.new(sep.outputs["X"], ang.inputs[0])
        ny = nt.nodes.new("ShaderNodeMath"); ny.operation = "MULTIPLY"; ny.inputs[1].default_value = -1.0
        nt.links.new(sep.outputs["Y"], ny.inputs[0])
        nt.links.new(ny.outputs["Value"], ang.inputs[1])
        u_arc = nt.nodes.new("ShaderNodeMath"); u_arc.operation = "MULTIPLY"; u_arc.inputs[1].default_value = 0.16 * stitch_scale
        nt.links.new(ang.outputs["Value"], u_arc.inputs[0])
        z_src = sep.outputs["Z"]

    u_fr = nt.nodes.new("ShaderNodeMath"); u_fr.operation = "FRACT"
    nt.links.new(u_arc.outputs["Value"], u_fr.inputs[0])
    u_sub = nt.nodes.new("ShaderNodeMath"); u_sub.operation = "SUBTRACT"; u_sub.inputs[1].default_value = 0.5
    nt.links.new(u_fr.outputs["Value"], u_sub.inputs[0])
    u_tri = nt.nodes.new("ShaderNodeMath"); u_tri.operation = "ABSOLUTE"
    nt.links.new(u_sub.outputs["Value"], u_tri.inputs[0])

    z_sc = nt.nodes.new("ShaderNodeMath"); z_sc.operation = "MULTIPLY"; z_sc.inputs[1].default_value = stitch_scale * 1.45
    nt.links.new(z_src, z_sc.inputs[0])
    chev_s = nt.nodes.new("ShaderNodeMath"); chev_s.operation = "MULTIPLY"; chev_s.inputs[1].default_value = 1.75
    nt.links.new(u_tri.outputs["Value"], chev_s.inputs[0])
    z_chev = nt.nodes.new("ShaderNodeMath"); z_chev.operation = "ADD"
    nt.links.new(z_sc.outputs["Value"], z_chev.inputs[0]); nt.links.new(chev_s.outputs["Value"], z_chev.inputs[1])

    u_ang = nt.nodes.new("ShaderNodeMath"); u_ang.operation = "MULTIPLY"; u_ang.inputs[1].default_value = math.pi * 2.0
    nt.links.new(u_arc.outputs["Value"], u_ang.inputs[0])
    u_cos = nt.nodes.new("ShaderNodeMath"); u_cos.operation = "COSINE"
    nt.links.new(u_ang.outputs["Value"], u_cos.inputs[0])
    u_rib = nt.nodes.new("ShaderNodeMapRange"); u_rib.inputs["From Min"].default_value = -1.0; u_rib.inputs["From Max"].default_value = 1.0
    nt.links.new(u_cos.outputs["Value"], u_rib.inputs["Value"])

    z_ang = nt.nodes.new("ShaderNodeMath"); z_ang.operation = "MULTIPLY"; z_ang.inputs[1].default_value = math.pi * 2.0
    nt.links.new(z_chev.outputs["Value"], z_ang.inputs[0])
    z_cos = nt.nodes.new("ShaderNodeMath"); z_cos.operation = "COSINE"
    nt.links.new(z_ang.outputs["Value"], z_cos.inputs[0])
    z_rib = nt.nodes.new("ShaderNodeMapRange"); z_rib.inputs["From Min"].default_value = -1.0; z_rib.inputs["From Max"].default_value = 1.0
    nt.links.new(z_cos.outputs["Value"], z_rib.inputs["Value"])

    loop_m = nt.nodes.new("ShaderNodeMath"); loop_m.operation = "MULTIPLY"
    nt.links.new(u_rib.outputs["Result"], loop_m.inputs[0]); nt.links.new(z_rib.outputs["Result"], loop_m.inputs[1])
    rib_w = nt.nodes.new("ShaderNodeMath"); rib_w.operation = "MULTIPLY"; rib_w.inputs[1].default_value = 0.35
    nt.links.new(u_rib.outputs["Result"], rib_w.inputs[0])
    loop_h = nt.nodes.new("ShaderNodeMath"); loop_h.operation = "ADD"
    nt.links.new(loop_m.outputs["Value"], loop_h.inputs[0]); nt.links.new(rib_w.outputs["Value"], loop_h.inputs[1])

    yarn_f = nt.nodes.new("ShaderNodeTexNoise")
    yarn_f.inputs["Scale"].default_value = 280.0; yarn_f.inputs["Detail"].default_value = 10.0; yarn_f.inputs["Roughness"].default_value = 0.80
    nt.links.new(tc.outputs["Object"], yarn_f.inputs["Vector"])
    heather = nt.nodes.new("ShaderNodeTexNoise")
    heather.inputs["Scale"].default_value = 46.0; heather.inputs["Detail"].default_value = 8.0
    nt.links.new(tc.outputs["Object"], heather.inputs["Vector"])

    col1 = nt.nodes.new("ShaderNodeMix"); col1.data_type = "RGBA"
    col1.inputs["A"].default_value = hex_to_linear_rgba(dark_hex, "#1A2E44", 1.0)
    col1.inputs["B"].default_value = hex_to_linear_rgba(base_hex, "#325372", 1.0)
    vc = nt.nodes.new("ShaderNodeClamp")
    nt.links.new(loop_h.outputs["Value"], vc.inputs["Value"])
    nt.links.new(vc.outputs["Result"], col1.inputs["Factor"])

    col2 = nt.nodes.new("ShaderNodeMix"); col2.data_type = "RGBA"
    col2.inputs["B"].default_value = hex_to_linear_rgba(heather_hex, "#5880A3", 1.0)
    hf = nt.nodes.new("ShaderNodeMath"); hf.operation = "MULTIPLY"; hf.inputs[1].default_value = 0.38
    nt.links.new(heather.outputs["Fac"], hf.inputs[0])
    nt.links.new(hf.outputs["Value"], col2.inputs["Factor"])
    nt.links.new(col1.outputs["Result"], col2.inputs["A"])
    nt.links.new(col2.outputs["Result"], bsdf.inputs["Base Color"])

    b_add = nt.nodes.new("ShaderNodeMath"); b_add.operation = "ADD"
    fw = nt.nodes.new("ShaderNodeMath"); fw.operation = "MULTIPLY"; fw.inputs[1].default_value = 0.34
    nt.links.new(yarn_f.outputs["Fac"], fw.inputs[0])
    nt.links.new(loop_h.outputs["Value"], b_add.inputs[0]); nt.links.new(fw.outputs["Value"], b_add.inputs[1])

    bmp = nt.nodes.new("ShaderNodeBump"); bmp.inputs["Strength"].default_value = 0.80; bmp.inputs["Distance"].default_value = 0.0058
    nt.links.new(b_add.outputs["Value"], bmp.inputs["Height"])
    nt.links.new(bmp.outputs["Normal"], bsdf.inputs["Normal"])

    if displacement_scale > 1e-5:
        disp = nt.nodes.new("ShaderNodeDisplacement")
        disp.inputs["Midlevel"].default_value = 0.5
        disp.inputs["Scale"].default_value = clamp(displacement_scale, 0.0, 0.01)
        nt.links.new(b_add.outputs["Value"], disp.inputs["Height"])
        nt.links.new(disp.outputs["Displacement"], out.inputs["Displacement"])
        if hasattr(mat, "displacement_method"):
            try:
                mat.displacement_method = "BUMP"
            except Exception:
                pass

    bsdf.inputs["Roughness"].default_value = 0.96
    set_bsdf_input(bsdf, ["Specular IOR Level", "Specular"], 0.08)
    set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], 1.0)
    set_bsdf_input(bsdf, ["Sheen Roughness"], 0.68)
    set_bsdf_input(bsdf, ["Sheen Tint"], hex_to_linear_rgba(heather_hex, "#ffffff", 1.0))
    return mat


def _hc_make_hair_felt_mat(name: str, base_hex: str, hi_hex: str) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    tc = nt.nodes.new("ShaderNodeTexCoord")
    n1 = nt.nodes.new("ShaderNodeTexNoise"); n1.inputs["Scale"].default_value = 95.0; n1.inputs["Detail"].default_value = 12.0; n1.inputs["Roughness"].default_value = 0.84
    nt.links.new(tc.outputs["Object"], n1.inputs["Vector"])
    n2 = nt.nodes.new("ShaderNodeTexNoise"); n2.inputs["Scale"].default_value = 280.0; n2.inputs["Detail"].default_value = 8.0; n2.inputs["Roughness"].default_value = 0.80
    nt.links.new(tc.outputs["Object"], n2.inputs["Vector"])

    cm = nt.nodes.new("ShaderNodeMix"); cm.data_type = "RGBA"
    cm.inputs["A"].default_value = hex_to_linear_rgba(base_hex, "#261710", 1.0)
    cm.inputs["B"].default_value = hex_to_linear_rgba(hi_hex, "#7D5236", 1.0)
    f = nt.nodes.new("ShaderNodeMath"); f.operation = "MULTIPLY"; f.inputs[1].default_value = 0.52
    nt.links.new(n1.outputs["Fac"], f.inputs[0])
    nt.links.new(f.outputs["Value"], cm.inputs["Factor"])
    nt.links.new(cm.outputs["Result"], bsdf.inputs["Base Color"])

    bs = nt.nodes.new("ShaderNodeMath"); bs.operation = "ADD"
    nt.links.new(n1.outputs["Fac"], bs.inputs[0]); nt.links.new(n2.outputs["Fac"], bs.inputs[1])
    bmp = nt.nodes.new("ShaderNodeBump"); bmp.inputs["Strength"].default_value = 0.76; bmp.inputs["Distance"].default_value = 0.0056
    nt.links.new(bs.outputs["Value"], bmp.inputs["Height"])
    nt.links.new(bmp.outputs["Normal"], bsdf.inputs["Normal"])

    bsdf.inputs["Roughness"].default_value = 0.96
    set_bsdf_input(bsdf, ["Specular IOR Level", "Specular"], 0.12)
    set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], 1.0)
    set_bsdf_input(bsdf, ["Sheen Roughness"], 0.56)
    set_bsdf_input(bsdf, ["Sheen Tint"], hex_to_linear_rgba(hi_hex, "#7D5236", 1.0))
    set_bsdf_input(bsdf, ["Subsurface Weight", "Subsurface"], 0.24)
    set_bsdf_input(bsdf, ["Subsurface Scale"], 0.011)
    set_bsdf_input(bsdf, ["Subsurface Radius"], (1.0, 0.55, 0.28))
    return mat


def _hc_make_soulful_eye_mat(name: str, iris_hex: str) -> bpy.types.Material:
    mat = bpy.data.materials.new(name=name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    tc = nt.nodes.new("ShaderNodeTexCoord")
    sep = nt.nodes.new("ShaderNodeSeparateXYZ")
    nt.links.new(tc.outputs["Generated"], sep.inputs["Vector"])
    dx = nt.nodes.new("ShaderNodeMath"); dx.operation = "SUBTRACT"; dx.inputs[1].default_value = 0.5
    nt.links.new(sep.outputs["X"], dx.inputs[0])
    dz = nt.nodes.new("ShaderNodeMath"); dz.operation = "SUBTRACT"; dz.inputs[1].default_value = 0.5
    nt.links.new(sep.outputs["Z"], dz.inputs[0])
    x2 = nt.nodes.new("ShaderNodeMath"); x2.operation = "POWER"; x2.inputs[1].default_value = 2.0
    nt.links.new(dx.outputs["Value"], x2.inputs[0])
    z2 = nt.nodes.new("ShaderNodeMath"); z2.operation = "POWER"; z2.inputs[1].default_value = 2.0
    nt.links.new(dz.outputs["Value"], z2.inputs[0])
    r2 = nt.nodes.new("ShaderNodeMath"); r2.operation = "ADD"
    nt.links.new(x2.outputs["Value"], r2.inputs[0]); nt.links.new(z2.outputs["Value"], r2.inputs[1])
    r = nt.nodes.new("ShaderNodeMath"); r.operation = "SQRT"
    nt.links.new(r2.outputs["Value"], r.inputs[0])

    ramp = nt.nodes.new("ShaderNodeValToRGB")
    e0 = ramp.color_ramp.elements[0]; e0.position = 0.18; e0.color = hex_to_linear_rgba("#040202", "#040202", 1.0)
    e1 = ramp.color_ramp.elements[1]; e1.position = 0.30; e1.color = hex_to_linear_rgba(iris_hex, "#6E361B", 1.0)
    e2 = ramp.color_ramp.elements.new(0.43); e2.color = hex_to_linear_rgba("#1C0C06", "#1C0C06", 1.0)
    e3 = ramp.color_ramp.elements.new(0.49); e3.color = hex_to_linear_rgba("#DDD2C5", "#DDD2C5", 1.0)
    nt.links.new(r.outputs["Value"], ramp.inputs["Fac"])
    nt.links.new(ramp.outputs["Color"], bsdf.inputs["Base Color"])

    set_bsdf_input(bsdf, ["Emission Color"], hex_to_linear_rgba(iris_hex, "#6E361B", 1.0))
    set_bsdf_input(bsdf, ["Emission Strength"], 0.14)
    bsdf.inputs["Roughness"].default_value = 0.016
    set_bsdf_input(bsdf, ["Specular IOR Level", "Specular"], 0.96)
    set_bsdf_input(bsdf, ["Coat Weight"], 1.0)
    set_bsdf_input(bsdf, ["Coat Roughness"], 0.005)
    return mat


def apply_handcrafted_cycles_upgrades(oid: str, imported_objs: list[bpy.types.Object], hc_meta: dict) -> None:
    """
    Upgrade forged `handcrafted` GLB meshes in-place for Cycles offline renders:
    - Tactile needle-felt / matte-clay / designer-vinyl skin + translucent peach velvet rim fuzz
    - Dual-layer hair particles (dense felt body + translucent spun-gold backlit halo)
    - Short wool micro-fuzz on eyebrows
    - Pole-free V-stitch chunky knit + wool pilling wisps on torso, sleeves, and collar
    - Clean optical glasses lenses & shadow-free cornea catchlights
    """
    craft_style = str(hc_meta.get("craftStyle") or "needle-felt")
    use_halo = bool(hc_meta.get("translucentHalo", craft_style == "needle-felt"))
    use_brow_fuzz = bool(hc_meta.get("browFuzz", craft_style == "needle-felt"))
    hair_cfg = hc_meta.get("hair") or {}
    g_cfg = hc_meta.get("garment") or {}
    eye_cfg = hc_meta.get("eyes") or {}

    face_mat = _hc_make_craft_skin_mat(f"{oid}_HC_FaceCycles", hc_meta, use_vcol_blush=True)
    limb_mat = _hc_make_craft_skin_mat(f"{oid}_HC_LimbCycles", hc_meta, use_vcol_blush=False)
    face_fuzz_mat = _hc_make_translucent_fuzz_mat(f"{oid}_HC_FaceFuzz", "#F5D2B8", "#FFEBD4", trans_mix=0.64)
    eye_mat = _hc_make_soulful_eye_mat(f"{oid}_HC_EyeCycles", eye_cfg.get("irisColor") or "#6E361B")
    hair_mat = _hc_make_hair_felt_mat(f"{oid}_HC_HairCycles", hair_cfg.get("baseColor") or "#261710", hair_cfg.get("highlightColor") or "#7D5236")
    hair_halo_mat = _hc_make_translucent_fuzz_mat(f"{oid}_HC_HairHalo", hair_cfg.get("highlightColor") or "#5D3724", "#EE9F4D", trans_mix=0.52)

    g_base = g_cfg.get("baseColor") or "#325372"
    g_dark = g_cfg.get("darkColor") or "#1A2E44"
    g_heather = g_cfg.get("heatherColor") or "#5880A3"
    g_collar = g_cfg.get("collarColor") or g_dark
    g_collar_style = str(g_cfg.get("collarStyle") or "ribbed-mock")

    is_knit = craft_style == "needle-felt"
    torso_mat = _hc_make_vstitch_knit_mat(f"{oid}_HC_TorsoKnit", g_base, g_dark, g_heather, use_uv=True, stitch_scale=34.0) if is_knit else None
    collar_mat = (
        _hc_make_plush_felt_mat(f"{oid}_HC_CollarCream", g_collar)
        if g_collar_style == "scalloped-peter-pan"
        else (_hc_make_vstitch_knit_mat(f"{oid}_HC_CollarKnit", g_collar, g_dark, g_heather, use_uv=False, stitch_scale=44.0) if is_knit else None)
    )
    garment_halo_mat = _hc_make_translucent_fuzz_mat(f"{oid}_HC_GarmentHalo", g_base, g_heather, trans_mix=0.46)
    collar_halo_mat = _hc_make_translucent_fuzz_mat(f"{oid}_HC_CollarHalo", g_collar, "#FFF8EC", trans_mix=0.50) if g_collar_style == "scalloped-peter-pan" else garment_halo_mat
    lens_clear_mat = _hc_make_clear_optical_lens_mat(f"{oid}_HC_ClearLens")

    for idx, imp in enumerate(imported_objs):
        if imp.type != "MESH":
            continue
        bn = strip_blender_dup_suffix(imp.name).lower()

        # Guarantee non-Basis shape keys stay at 0.0 unless explicitly driven by timeline morphWeights!
        if imp.data.shape_keys:
            for kb in imp.data.shape_keys.key_blocks:
                if kb.name != "Basis":
                    kb.value = 0.0

        if bn == "handcrafted_head":
            imp.data.materials.clear()
            imp.data.materials.append(face_mat)
            if craft_style == "needle-felt" and use_halo:
                imp.data.materials.append(face_fuzz_mat)
                _hc_attach_hair_particles(imp, "HC_FaceMicroFuzz", parent_count=820, child_count=6, length=0.0028, root_radius=0.00014, roughness=0.45, clump=0.0, brownian=0.0006, seed=130, mat_index=2)
        elif bn.startswith(("handcrafted_ear_", "handcrafted_neck", "handcrafted_hand", "handcrafted_finger", "handcrafted_thumb", "handcrafted_upperlid", "handcrafted_lowerlid")):
            imp.data.materials.clear()
            imp.data.materials.append(limb_mat)
        elif bn.startswith("handcrafted_eyeball_"):
            imp.data.materials.clear()
            imp.data.materials.append(eye_mat)
        elif bn.startswith("handcrafted_catch"):
            imp.visible_shadow = False
            imp.visible_diffuse = False
            imp.visible_glossy = False
        elif bn.startswith("handcrafted_tear_"):
            imp.visible_shadow = False
            imp.visible_diffuse = False
        elif bn.startswith("handcrafted_glasseslens_"):
            imp.visible_shadow = False
            imp.visible_diffuse = False
            imp.data.materials.clear()
            imp.data.materials.append(lens_clear_mat)
        elif bn.startswith("handcrafted_brow_"):
            if craft_style != "designer-vinyl":
                imp.data.materials.clear()
                imp.data.materials.append(hair_mat)
                if use_brow_fuzz:
                    _hc_attach_hair_particles(imp, f"HC_BrowFuzz_{idx}", parent_count=95, child_count=6, length=0.0038, root_radius=0.00032, roughness=0.45, clump=0.20, brownian=0.0012, seed=170 + idx, mat_index=1)
        elif bn == "handcrafted_haircrown":
            if craft_style != "designer-vinyl":
                imp.data.materials.clear()
                imp.data.materials.append(hair_mat)
                if craft_style == "needle-felt":
                    imp.data.materials.append(hair_halo_mat)
                    _hc_attach_hair_particles(imp, "HC_CrownBody", parent_count=1150, child_count=16, length=0.013, root_radius=0.00058, roughness=0.46, clump=0.42, brownian=0.0036, seed=201, mat_index=1)
                    if use_halo:
                        _hc_attach_hair_particles(imp, "HC_CrownHalo", parent_count=640, child_count=12, length=0.022, root_radius=0.00028, roughness=0.72, clump=0.14, brownian=0.0080, seed=202, mat_index=2)
        elif bn.startswith("handcrafted_hairlock_"):
            if craft_style != "designer-vinyl":
                imp.data.materials.clear()
                imp.data.materials.append(hair_mat)
                if craft_style == "needle-felt":
                    imp.data.materials.append(hair_halo_mat)
                    _hc_attach_hair_particles(imp, f"HC_LockBody_{idx}", parent_count=200, child_count=12, length=0.012, root_radius=0.00048, roughness=0.56, clump=0.28, brownian=0.0038, seed=220 + idx, mat_index=1)
                    if use_halo:
                        _hc_attach_hair_particles(imp, f"HC_LockHalo_{idx}", parent_count=75, child_count=8, length=0.018, root_radius=0.00026, roughness=0.70, clump=0.12, brownian=0.0062, seed=260 + idx, mat_index=2)
        elif bn in ("handcrafted_torso", "handcrafted_sleeve_l", "handcrafted_sleeve_r") and is_knit and torso_mat is not None:
            imp.data.materials.clear()
            imp.data.materials.append(torso_mat)
            imp.data.materials.append(garment_halo_mat)
            p_cnt = 980 if bn == "handcrafted_torso" else 360
            _hc_attach_hair_particles(imp, f"HC_KnitFuzz_{idx}", parent_count=p_cnt, child_count=10, length=0.0060, root_radius=0.00044, roughness=0.62, clump=0.22, brownian=0.0022, seed=310 + idx, mat_index=1)
            if use_halo:
                _hc_attach_hair_particles(imp, f"HC_KnitPilling_{idx}", parent_count=max(140, p_cnt // 3), child_count=6, length=0.014, root_radius=0.00026, roughness=0.80, clump=0.10, brownian=0.0052, seed=340 + idx, mat_index=2)
        elif bn.startswith("handcrafted_collar") and is_knit and collar_mat is not None:
            imp.data.materials.clear()
            imp.data.materials.append(collar_mat)
            imp.data.materials.append(collar_halo_mat)
            _hc_attach_hair_particles(imp, f"HC_CollarFuzz_{idx}", parent_count=120, child_count=6, length=0.0040, root_radius=0.00032, roughness=0.50, seed=380 + idx, mat_index=2)

    for mat in bpy.data.materials:
        strip_metal_unsafe_ao_nodes(mat)


def attach_hair_groom(
    oid: str,
    anchor: bpy.types.Object,
    imported_objs: list[bpy.types.Object],
    groom_spec: dict,
    workspace_root: Path,
    scene_base_dir: Path | None,
    temp_dir: Path | None = None,
) -> None:
    """Instantiate O(N) envelope-clumped Blender 5.3 Hair Curves, handcrafted stop-motion halos, and sidecar garment weaves/fuzz on a character GLB."""
    if not isinstance(groom_spec, dict):
        return
    try:
        merged = dict(groom_spec)
        sidecar: dict = {}
        groom_ref = groom_spec.get("groomPath")
        if isinstance(groom_ref, str) and groom_ref.strip():
            gfile = resolve_jailed_path(workspace_root, groom_ref.strip(), scene_base_dir)
            if gfile is not None:
                sidecar = json.loads(gfile.read_text(encoding="utf-8"))
                if isinstance(sidecar.get("hairGroom"), dict):
                    merged = {**sidecar["hairGroom"], **groom_spec}

        # Built-in `handcrafted` stop-motion / clay / vinyl pathway (uses translucent wool halos & V-stitch knit upgrades!)
        if sidecar.get("archetype") == "handcrafted" or isinstance(sidecar.get("handcrafted"), dict):
            hc_meta = sidecar.get("handcrafted") if isinstance(sidecar.get("handcrafted"), dict) else {}
            apply_handcrafted_cycles_upgrades(oid, imported_objs, hc_meta)
            return

        if not groom_spec.get("enabled") or not hasattr(bpy.data, "hair_curves"):
            return

        # Apply sidecar garment procedural 3D weave & micro-fuzz to matching garment meshes inside imported GLB
        sidecar_garments = sidecar.get("garments") if isinstance(sidecar.get("garments"), list) else []
        if sidecar_garments:
            by_id = {str(g.get("id") or "").lower(): g for g in sidecar_garments if isinstance(g, dict)}
            for imp in imported_objs:
                if imp.type != 'MESH':
                    continue
                base_name = strip_blender_dup_suffix(imp.name).lower()
                g_cfg = by_id.get(base_name)
                if g_cfg is None:
                    continue
                if isinstance(g_cfg.get("weave"), dict):
                    gmat = build_pbr_material(
                        f"{oid}_{imp.name}_WeaveMat",
                        {
                            "color": g_cfg.get("baseColor") or "#345078",
                            "materialPackRef": g_cfg.get("materialPackRef"),
                            "displacementScale": g_cfg.get("displacementScale", 0.0046),
                            "sheen": g_cfg.get("sheen", 0.92),
                            "weave": g_cfg["weave"],
                        },
                        workspace_root,
                        scene_base_dir,
                        temp_dir or Path(tempfile.gettempdir()),
                    )
                    imp.data.materials.clear()
                    imp.data.materials.append(gmat)
                    sub = imp.modifiers.new(name="Pi3DWeaveSubdiv", type='SUBSURF')
                    sub.levels = 1
                    sub.render_levels = 2
                if isinstance(g_cfg.get("fuzz"), dict) and g_cfg["fuzz"].get("enabled"):
                    base_m = imp.data.materials[0] if len(imp.data.materials) > 0 else None
                    attach_procedural_fuzz(imp, g_cfg["fuzz"], base_m)

        # Hide lightweight WebGL preview hair cap when native Cycles Hair Curves activate
        cap_mesh_obj = None
        for imp in imported_objs:
            if imp.type == 'MESH' and "hairpreviewcap" in imp.name.lower():
                cap_mesh_obj = imp
                imp.hide_render = True
                imp.hide_viewport = True

        # Find source scalp / head mesh to root curves onto
        source_mesh_obj = cap_mesh_obj
        target_sub = str(merged.get("targetSubNode") or "head").lower()
        if source_mesh_obj is None:
            for imp in imported_objs:
                if imp.type == 'MESH' and (target_sub in imp.name.lower() or "body" in imp.name.lower()):
                    source_mesh_obj = imp
                    break
        if source_mesh_obj is None:
            source_mesh_obj = next((imp for imp in imported_objs if imp.type == 'MESH'), None)
        if source_mesh_obj is None:
            return

        style = str(merged.get("style") or "short-layered")
        strand_count = int(clamp(merged.get("strandCount", 12000), 500, 40000))
        clump_strength = clamp(merged.get("clump", 0.82), 0.0, 1.0)
        radius = clamp(merged.get("radius", 0.0006), 0.0001, 0.005)
        seed = int(clamp(merged.get("seed", 42), 0, 999999))

        rng = random.Random(seed)
        mesh = source_mesh_obj.data
        mesh.calc_loop_triangles()
        all_z = [v.co.z for v in mesh.vertices]
        if not all_z:
            return
        max_z, min_z = max(all_z), min(all_z)
        crown_cut = max_z - max(0.06, (max_z - min_z) * (0.85 if cap_mesh_obj else 0.14))

        tris = []
        areas = []
        for tri in mesh.loop_triangles:
            v0 = mesh.vertices[tri.vertices[0]].co.copy()
            v1 = mesh.vertices[tri.vertices[1]].co.copy()
            v2 = mesh.vertices[tri.vertices[2]].co.copy()
            if (v0.z + v1.z + v2.z) / 3.0 < crown_cut:
                continue
            n = tri.normal.normalized()
            area = 0.5 * (v1 - v0).cross(v2 - v0).length
            if area > 1e-9:
                tris.append((v0, v1, v2, n))
                areas.append(area)
        if not tris:
            return

        total_area = sum(areas)
        cdf = []
        acc = 0.0
        for a in areas:
            acc += a / total_area
            cdf.append(acc)

        bm_head = bmesh.new()
        bm_head.from_mesh(mesh)
        head_bvh = BVHTree.FromBMesh(bm_head)
        bm_head.free()
        max_loft = 0.055 if style in ("bob-bangs", "long-straight", "ponytail") else 0.020

        n_pts = 9 if style == "bob-bangs" else 7
        strand_len_base = 0.14 if style == "bob-bangs" else 0.065 if style == "short-layered" else 0.24
        positions: list[float] = []
        radii: list[float] = []
        sizes = [n_pts] * strand_count
        for _ in range(strand_count):
            ti = min(len(tris) - 1, bisect.bisect_left(cdf, rng.random()))
            v0, v1, v2, n = tris[ti]
            u, v_b = rng.random(), rng.random()
            if u + v_b > 1.0:
                u, v_b = 1.0 - u, 1.0 - v_b
            cur = v0 + (v1 - v0) * u + (v2 - v0) * v_b
            slen = strand_len_base * rng.uniform(0.75, 1.18)
            step = slen / (n_pts - 1)
            for s in range(n_pts):
                t = s / (n_pts - 1)
                if s > 0:
                    arch = max(0.0, 1.0 - t * 2.4)
                    dir_v = (n * (0.28 * arch) + Vector((0.0, 0.0, -0.95))).normalized()
                    cur = constrain_hair_to_head_envelope(cur + dir_v * step, head_bvh, min_clear=0.003, max_loft=max_loft)
                positions.extend((cur.x, cur.y, cur.z))
                radii.append(radius * (1.0 - 0.80 * (t ** 1.25)))

        # O(N) spatial hash clumping for cohesive sculpted hair locks
        if clump_strength > 0.01:
            cell = 0.015
            stride = n_pts * 3
            csum: dict[tuple[int, int, int], list[float]] = {}
            ccnt: dict[tuple[int, int, int], int] = {}
            keys = []
            for i in range(strand_count):
                b = i * stride
                k = (int(math.floor(positions[b] / cell)), int(math.floor(positions[b + 1] / cell)), int(math.floor(positions[b + 2] / cell)))
                keys.append(k)
                if k not in csum:
                    csum[k] = [0.0] * stride
                    ccnt[k] = 0
                acc_v = csum[k]
                for j in range(stride):
                    acc_v[j] += positions[b + j]
                ccnt[k] += 1
            cavg = {k: [v / ccnt[k] for v in vec] for k, vec in csum.items()}
            for i in range(strand_count):
                if (i % 23) == 0:
                    continue
                b = i * stride
                avg = cavg[keys[i]]
                for s in range(1, n_pts):
                    t = s / (n_pts - 1)
                    w = clump_strength * (t ** 1.05)
                    off = s * 3
                    positions[b + off] += (avg[off] - positions[b + off]) * w
                    positions[b + off + 1] += (avg[off + 1] - positions[b + off + 1]) * w
                    positions[b + off + 2] += (avg[off + 2] - positions[b + off + 2]) * w

        cdata = bpy.data.hair_curves.new(name=f"{oid}_HairCurves")
        cdata.add_curves(sizes)
        cdata.points.foreach_set("position", positions)
        if "radius" not in cdata.attributes:
            cdata.attributes.new("radius", "FLOAT", "POINT")
        cdata.attributes["radius"].data.foreach_set("value", radii)
        hair_obj = bpy.data.objects.new(name=f"{oid}_HairCurves", object_data=cdata)
        bpy.context.collection.objects.link(hair_obj)
        hair_obj.parent = source_mesh_obj

        # Principled Hair BSDF (Chiang Melanin model)
        hmat = bpy.data.materials.new(name=f"{oid}_HairBSDF")
        if bpy.app.version < (5, 0, 0):
            hmat.use_nodes = True
        hnt = hmat.node_tree
        hnt.nodes.clear()
        hout = hnt.nodes.new("ShaderNodeOutputMaterial")
        hb = hnt.nodes.new("ShaderNodeBsdfHairPrincipled")
        hb.model = "CHIANG"
        hb.parametrization = "MELANIN"
        hb.inputs["Melanin"].default_value = clamp(merged.get("melanin", 0.95), 0.0, 1.0)
        hb.inputs["Melanin Redness"].default_value = clamp(merged.get("melaninRedness", 0.16), 0.0, 1.0)
        hb.inputs["Roughness"].default_value = clamp(merged.get("roughness", 0.25), 0.05, 1.0)
        hb.inputs["Radial Roughness"].default_value = 0.40
        hb.inputs["Coat"].default_value = clamp(merged.get("coat", 0.35), 0.0, 1.0)
        hb.inputs["Random Color"].default_value = 0.22
        hnt.links.new(hb.outputs["BSDF"], hout.inputs["Surface"])
        hair_obj.data.materials.append(hmat)

        ng_map = load_builtin_hair_node_groups()
        noise_amt = clamp(merged.get("noise", 0.0015), 0.0, 0.02)
        frizz_amt = clamp(merged.get("frizz", 0.0010), 0.0, 0.02)
        if "Hair Curves Noise" in ng_map and noise_amt > 1e-5:
            mn = hair_obj.modifiers.new("WaveNoise", "NODES")
            mn.node_group = ng_map["Hair Curves Noise"]
            set_gn_modifier_input(mn, "Input_3", 0.25)
            set_gn_modifier_input(mn, "Input_14", noise_amt)
            set_gn_modifier_input(mn, "Input_11", 16.0)
            set_gn_modifier_input(mn, "Input_8", seed + 7)
        if "Frizz Hair Curves" in ng_map and frizz_amt > 1e-5:
            mf = hair_obj.modifiers.new("FlyawayFrizz", "NODES")
            mf.node_group = ng_map["Frizz Hair Curves"]
            set_gn_modifier_input(mf, "Input_3", 0.12)
            set_gn_modifier_input(mf, "Input_11", frizz_amt)
            set_gn_modifier_input(mf, "Input_2", 0.35)
            set_gn_modifier_input(mf, "Input_8", seed + 11)
    except Exception:
        pass


def transform_mesh_three_to_blender(mesh: bpy.types.Mesh) -> None:
    """Convert newly created primitive vertices defined in Three.js Y-up space to Blender Z-up space."""
    mesh.transform(BASIS_T2B)
    mesh.update()


def create_primitive_mesh(obj_id: str, obj_type: str, geom: dict) -> bpy.types.Mesh:
    mesh = bpy.data.meshes.new(name=f"{obj_id}_mesh")
    bm = bmesh.new()

    if obj_type in ("box", "roundedBox", "badge", "macWindow", "macFolder"):
        w = float(geom.get("width", 1.0))
        h = float(geom.get("height", 1.0 if obj_type != "badge" else 0.6))
        d = float(geom.get("depth", 1.0 if obj_type in ("box", "roundedBox") else 0.06))
        bmesh.ops.create_cube(bm, size=1.0, matrix=Matrix.Diagonal((w, h, d, 1.0)))
        if obj_type == "roundedBox":
            rad = clamp(geom.get("radius", min(w, h, d) * 0.12), 0.002, min(w, h, d) * 0.45)
            segs = int(clamp(geom.get("segments", 4), 1, 12))
            bmesh.ops.bevel(
                bm,
                geom=bm.edges[:] + bm.verts[:],
                offset=rad,
                offset_type='OFFSET',
                segments=segs,
                profile=0.5,
                affect='EDGES',
                clamp_overlap=True,
            )
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    elif obj_type == "sphere":
        r = float(geom.get("radius", 0.5))
        segs = int(clamp(geom.get("segments", 32), 8, 96))
        bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=max(6, segs // 2), radius=r)
        # create_uvsphere aligns poles along Z; rotate so poles align along Three.js Y before B transform
        bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(math.radians(-90.0), 3, 'X'))
    elif obj_type in ("icosahedron", "icosphere"):
        r = float(geom.get("radius", 0.5))
        subdiv = int(clamp(geom.get("segments", 2), 1, 4))
        bmesh.ops.create_icosphere(bm, subdivisions=subdiv, radius=r)
    elif obj_type == "cylinder":
        rt = float(geom.get("radiusTop", geom.get("radius", 0.5)))
        rb = float(geom.get("radiusBottom", geom.get("radius", 0.5)))
        h = float(geom.get("height", 1.0))
        segs = int(clamp(geom.get("segments", 32), 6, 96))
        bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=segs, radius1=rb, radius2=rt, depth=h)
        bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(math.radians(-90.0), 3, 'X'))
    elif obj_type == "cone":
        r = float(geom.get("radius", 0.5))
        h = float(geom.get("height", 1.0))
        segs = int(clamp(geom.get("segments", 32), 6, 96))
        bmesh.ops.create_cone(bm, cap_ends=True, cap_tris=False, segments=segs, radius1=r, radius2=0.0, depth=h)
        bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(math.radians(-90.0), 3, 'X'))
    elif obj_type == "capsule":
        r = float(geom.get("radius", 0.35))
        length = float(geom.get("length", 0.6))
        segs = int(clamp(geom.get("segments", 24), 8, 64))
        half_len = length * 0.5
        # Build cylinder body + top/bottom hemisphere caps cleanly via UV sphere split
        bmesh.ops.create_uvsphere(bm, u_segments=segs, v_segments=max(8, segs // 2), radius=r)
        for v in bm.verts:
            if v.co.z >= 0:
                v.co.z += half_len
            else:
                v.co.z -= half_len
        bmesh.ops.rotate(bm, verts=bm.verts[:], matrix=Matrix.Rotation(math.radians(-90.0), 3, 'X'))
    elif obj_type in ("plane", "photoPlate", "displaySurface"):
        w = float(geom.get("width", 1.0))
        h = float(geom.get("height", 1.0))
        hw, hh = w * 0.5, h * 0.5
        v0 = bm.verts.new((-hw, -hh, 0.0))
        v1 = bm.verts.new((hw, -hh, 0.0))
        v2 = bm.verts.new((hw, hh, 0.0))
        v3 = bm.verts.new((-hw, hh, 0.0))
        face = bm.faces.new((v0, v1, v2, v3))
        uv_layer = bm.loops.layers.uv.verify()
        uvs = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)]
        for loop, uv in zip(face.loops, uvs):
            loop[uv_layer].uv = uv
    elif obj_type == "ring":
        ir = float(geom.get("innerRadius", 0.35))
        orr = float(geom.get("outerRadius", 0.6))
        segs = int(clamp(geom.get("segments", 32), 8, 96))
        inner_v = []
        outer_v = []
        for i in range(segs):
            a = 2.0 * math.pi * i / segs
            ca, sa = math.cos(a), math.sin(a)
            inner_v.append(bm.verts.new((ca * ir, sa * ir, 0.0)))
            outer_v.append(bm.verts.new((ca * orr, sa * orr, 0.0)))
        for i in range(segs):
            j = (i + 1) % segs
            bm.faces.new((inner_v[i], outer_v[i], outer_v[j], inner_v[j]))
    elif obj_type == "torus":
        major = float(geom.get("radius", 0.5))
        minor = float(geom.get("tube", 0.16))
        u_segs = int(clamp(geom.get("segments", 32), 8, 96))
        v_segs = max(8, u_segs // 2)
        rings = []
        for i in range(u_segs):
            u = 2.0 * math.pi * i / u_segs
            cu, su = math.cos(u), math.sin(u)
            ring = []
            for j in range(v_segs):
                v = 2.0 * math.pi * j / v_segs
                cv, sv = math.cos(v), math.sin(v)
                x = (major + minor * cv) * cu
                y = (major + minor * cv) * su
                z = minor * sv
                ring.append(bm.verts.new((x, y, z)))
            rings.append(ring)
        for i in range(u_segs):
            inext = (i + 1) % u_segs
            for j in range(v_segs):
                jnext = (j + 1) % v_segs
                bm.faces.new((rings[i][j], rings[inext][j], rings[inext][jnext], rings[i][jnext]))
    elif obj_type == "lathe":
        pts = geom.get("points") or [[0.0, -0.5], [0.45, -0.2], [0.35, 0.3], [0.0, 0.5]]
        segs = int(clamp(geom.get("segments", 32), 6, 96))
        phi_start = float(geom.get("phiStart", 0.0))
        phi_len = float(geom.get("phiLength", 2.0 * math.pi))
        closed = abs(phi_len - 2.0 * math.pi) < 1e-3
        cols = []
        steps = segs if closed else segs + 1
        for i in range(steps):
            a = phi_start + (phi_len * i / segs)
            sa, ca = math.sin(a), math.cos(a)
            col = [bm.verts.new((float(p[0]) * sa, float(p[1]), float(p[0]) * ca)) for p in pts]
            cols.append(col)
        for i in range(segs):
            inext = (i + 1) % len(cols)
            for j in range(len(pts) - 1):
                try:
                    bm.faces.new((cols[i][j], cols[inext][j], cols[inext][j + 1], cols[i][j + 1]))
                except ValueError:
                    pass
    elif obj_type == "extrude":
        pts = geom.get("points") or [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5]]
        depth = float(geom.get("depth", 0.4))
        verts = [bm.verts.new((float(p[0]), float(p[1]), -depth * 0.5)) for p in pts]
        if len(verts) >= 3:
            face = bm.faces.new(verts)
            ret = bmesh.ops.extrude_face_region(bm, geom=[face])
            ext_verts = [g for g in ret["geom"] if isinstance(g, bmesh.types.BMVert)]
            bmesh.ops.translate(bm, verts=ext_verts, vec=Vector((0.0, 0.0, depth)))
            bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    elif obj_type == "tube":
        path = geom.get("path") or [[-0.6, 0.0, 0.0], [0.0, 0.4, 0.0], [0.6, 0.0, 0.0]]
        rad = float(geom.get("radius", 0.08))
        ring_segs = 12
        rings = []
        for idx, pt in enumerate(path):
            p = Vector((float(pt[0]), float(pt[1]), float(pt[2])))
            if idx < len(path) - 1:
                nxt = Vector((float(path[idx + 1][0]), float(path[idx + 1][1]), float(path[idx + 1][2])))
                tangent = (nxt - p).normalized()
            else:
                prv = Vector((float(path[idx - 1][0]), float(path[idx - 1][1]), float(path[idx - 1][2])))
                tangent = (p - prv).normalized()
            if tangent.length < 1e-6:
                tangent = Vector((0.0, 1.0, 0.0))
            ref = Vector((0.0, 1.0, 0.0)) if abs(tangent.y) < 0.9 else Vector((1.0, 0.0, 0.0))
            n1 = tangent.cross(ref).normalized()
            n2 = tangent.cross(n1).normalized()
            ring = []
            for s in range(ring_segs):
                a = 2.0 * math.pi * s / ring_segs
                pos = p + (n1 * math.cos(a) + n2 * math.sin(a)) * rad
                ring.append(bm.verts.new(pos))
            rings.append(ring)
        for i in range(len(rings) - 1):
            for s in range(ring_segs):
                sn = (s + 1) % ring_segs
                bm.faces.new((rings[i][s], rings[i + 1][s], rings[i + 1][sn], rings[i][sn]))
    else:
        # Generic sculpted fallback (e.g. mascot / unknown primitive)
        bmesh.ops.create_uvsphere(bm, u_segments=24, v_segments=16, radius=0.45)

    bm.to_mesh(mesh)
    bm.free()

    # Smooth shading on curved primitives
    if obj_type in ("sphere", "icosphere", "cylinder", "cone", "capsule", "torus", "lathe", "tube", "roundedBox", "mascot"):
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))

    transform_mesh_three_to_blender(mesh)
    return mesh


def setup_world(scene_doc: dict, workspace_root: Path, scene_base_dir: Path | None, transparent: bool) -> None:
    scene = bpy.context.scene
    scene.render.film_transparent = transparent

    env = scene_doc.get("environment") or {}
    preset = env.get("preset", "studio")
    env_intensity = clamp(env.get("envIntensity", 0.9), 0.0, 5.0)
    bg = scene_doc.get("background", "#0e1116")

    world = bpy.data.worlds.new("Pi3DWorld")
    scene.world = world
    if bpy.app.version < (5, 0, 0):
        world.use_nodes = True
    nt = world.node_tree
    nt.nodes.clear()

    out = nt.nodes.new("ShaderNodeOutputWorld")
    out.location = (520, 0)

    # Separate lighting background from camera-visible background so background color matches Three.js
    lp = nt.nodes.new("ShaderNodeLightPath")
    lp.location = (0, 220)
    mix = nt.nodes.new("ShaderNodeMixShader")
    mix.location = (320, 0)

    cam_bg = nt.nodes.new("ShaderNodeBackground")
    cam_bg.location = (100, -120)
    bg_hex = "#0e1116" if bg in ("auto", "transparent") else bg
    cam_bg.inputs["Color"].default_value = hex_to_linear_rgba(bg_hex, "#0e1116", 1.0)
    cam_bg.inputs["Strength"].default_value = 1.0

    light_bg = nt.nodes.new("ShaderNodeBackground")
    light_bg.location = (100, 80)

    hdr_path_ref = env.get("hdrPath")
    hdr_file = resolve_jailed_path(workspace_root, hdr_path_ref, scene_base_dir) if hdr_path_ref else None
    if hdr_file is not None:
        try:
            env_tex = nt.nodes.new("ShaderNodeTexEnvironment")
            env_tex.location = (-220, 80)
            env_tex.image = bpy.data.images.load(str(hdr_file), check_existing=True)
            nt.links.new(env_tex.outputs["Color"], light_bg.inputs["Color"])
            light_bg.inputs["Strength"].default_value = env_intensity
        except Exception:
            hdr_file = None

    if hdr_file is None:
        preset_colors = {
            "studio": ("#b8c6db", "#2d3748", 0.55),
            "sunset": ("#ff9a5a", "#2b1d3d", 0.65),
            "night": ("#1e2948", "#070b14", 0.25),
            "minimal": ("#eef2f6", "#cfd8e3", 0.70),
            "dawn": ("#ffd6a5", "#354f7a", 0.60),
        }
        top_hex, bot_hex, mult = preset_colors.get(preset, preset_colors["studio"])
        tc = nt.nodes.new("ShaderNodeTexCoord")
        tc.location = (-560, 80)
        sep = nt.nodes.new("ShaderNodeSeparateXYZ")
        sep.location = (-380, 80)
        ramp = nt.nodes.new("ShaderNodeValToRGB")
        ramp.location = (-160, 80)
        ramp.color_ramp.elements[0].position = 0.0
        ramp.color_ramp.elements[0].color = hex_to_linear_rgba(bot_hex, "#1a202c", 1.0)
        ramp.color_ramp.elements[1].position = 0.65
        ramp.color_ramp.elements[1].color = hex_to_linear_rgba(top_hex, "#cbd5e1", 1.0)
        map_z = nt.nodes.new("ShaderNodeMapRange")
        map_z.location = (-270, 80)
        map_z.inputs["From Min"].default_value = -0.35
        map_z.inputs["From Max"].default_value = 0.85
        nt.links.new(tc.outputs["Generated"], sep.inputs["Vector"])
        nt.links.new(sep.outputs["Z"], map_z.inputs["Value"])
        nt.links.new(map_z.outputs["Result"], ramp.inputs["Fac"])
        nt.links.new(ramp.outputs["Color"], light_bg.inputs["Color"])
        light_bg.inputs["Strength"].default_value = env_intensity * mult

    nt.links.new(lp.outputs["Is Camera Ray"], mix.inputs["Fac"])
    nt.links.new(light_bg.outputs["Background"], mix.inputs[1])
    nt.links.new(cam_bg.outputs["Background"], mix.inputs[2])
    nt.links.new(mix.outputs["Shader"], out.inputs["Surface"])

    # Floor plane when enabled
    floor = env.get("floor") or {}
    if floor.get("enabled"):
        floor_y = float(floor.get("y", 0.0))
        floor_mesh = create_primitive_mesh("__pi3d_floor__", "plane", {"width": 80.0, "height": 80.0})
        floor_obj = bpy.data.objects.new("__pi3d_floor__", floor_mesh)
        bpy.context.collection.objects.link(floor_obj)
        floor_obj.matrix_basis = three_trs_to_blender_matrix([0.0, floor_y, 0.0], [-math.pi * 0.5, 0.0, 0.0], [1.0, 1.0, 1.0])
        f_mat = build_pbr_material(
            "__pi3d_floor_mat__",
            {
                "color": floor.get("color", "#1f2430"),
                "roughness": clamp(floor.get("roughness", 0.85), 0.05, 1.0),
                "metalness": 0.0,
            },
            workspace_root,
            scene_base_dir,
            Path(tempfile.gettempdir()),
        )
        floor_obj.data.materials.append(f_mat)


def setup_lights(scene_doc: dict) -> dict[str, tuple[bpy.types.Object, str, float]]:
    light_map: dict[str, tuple[bpy.types.Object, str, float]] = {}
    ambient_boost = 0.0
    for idx, spec in enumerate(scene_doc.get("lights") or []):
        lid = str(spec.get("id") or f"light_{idx}")
        ltype = str(spec.get("type") or "directional")
        color = hex_to_linear_rgba(spec.get("color"), "#ffffff", 1.0)[:3]
        intensity = float(spec.get("intensity", 1.0))

        if ltype in ("ambient", "hemisphere"):
            ambient_boost += intensity * 0.35
            # Add a broad soft top fill area light for hemisphere/ambient warmth
            ldata = bpy.data.lights.new(name=lid, type='AREA')
            ldata.color = color
            ldata.energy = max(0.0, intensity * 45.0)
            ldata.size = 16.0
            lobj = bpy.data.objects.new(name=lid, object_data=ldata)
            bpy.context.collection.objects.link(lobj)
            lobj.location = Vector((0.0, 0.0, 10.0))
            light_map[lid] = (lobj, ltype, 45.0)
            continue

        pos = spec.get("position") or [4.0, 6.0, 4.0]
        target = spec.get("target") or [0.0, 0.0, 0.0]
        pos_b = three_vec_to_blender(pos)
        tgt_b = three_vec_to_blender(target)
        direction = tgt_b - pos_b
        if direction.length < 1e-5:
            direction = Vector((0.0, 0.0, -1.0))

        if ltype == "directional":
            ldata = bpy.data.lights.new(name=lid, type='SUN')
            ldata.color = color
            # Calibrate Three.js DirectionalLight intensity to Blender SUN W/m^2
            scale = 2.4
            ldata.energy = max(0.0, intensity * scale)
            ldata.angle = math.radians(2.2)
            lobj = bpy.data.objects.new(name=lid, object_data=ldata)
            bpy.context.collection.objects.link(lobj)
            lobj.location = pos_b
            lobj.rotation_mode = 'QUATERNION'
            lobj.rotation_quaternion = direction.to_track_quat('-Z', 'Y')
            light_map[lid] = (lobj, ltype, scale)
        elif ltype == "point":
            ldata = bpy.data.lights.new(name=lid, type='POINT')
            ldata.color = color
            scale = 65.0
            ldata.energy = max(0.0, intensity * scale)
            ldata.shadow_soft_size = 0.25
            lobj = bpy.data.objects.new(name=lid, object_data=ldata)
            bpy.context.collection.objects.link(lobj)
            lobj.location = pos_b
            light_map[lid] = (lobj, ltype, scale)
        elif ltype == "spot":
            ldata = bpy.data.lights.new(name=lid, type='SPOT')
            ldata.color = color
            scale = 90.0
            ldata.energy = max(0.0, intensity * scale)
            ldata.spot_size = math.pi / 2.5
            ldata.spot_blend = 0.35
            ldata.shadow_soft_size = 0.25
            lobj = bpy.data.objects.new(name=lid, object_data=ldata)
            bpy.context.collection.objects.link(lobj)
            lobj.location = pos_b
            lobj.rotation_mode = 'QUATERNION'
            lobj.rotation_quaternion = direction.to_track_quat('-Z', 'Y')
            light_map[lid] = (lobj, ltype, scale)

    return light_map


def build_camera_world_matrix(pos, target, roll_rad: float = 0.0) -> Matrix:
    """Construct exact Three.js PerspectiveCamera world matrix mapped into Blender world coordinates."""
    eye = Vector((float(pos[0]), float(pos[1]), float(pos[2])))
    tgt = Vector((float(target[0]), float(target[1]), float(target[2])))
    forward = tgt - eye
    if forward.length < 1e-6:
        forward = Vector((0.0, 0.0, -1.0))
    else:
        forward.normalize()
    z_axis = -forward
    world_up = Vector((0.0, 1.0, 0.0))
    if abs(z_axis.dot(world_up)) > 0.999:
        world_up = Vector((0.0, 0.0, -1.0))
    x_axis = world_up.cross(z_axis).normalized()
    y_axis = z_axis.cross(x_axis).normalized()

    m_three = Matrix((
        (x_axis.x, y_axis.x, z_axis.x, eye.x),
        (x_axis.y, y_axis.y, z_axis.y, eye.y),
        (x_axis.z, y_axis.z, z_axis.z, eye.z),
        (0.0, 0.0, 0.0, 1.0),
    ))
    if abs(roll_rad) > 1e-6:
        m_three = m_three @ Matrix.Rotation(roll_rad, 4, 'Z')
    # Blender camera natively looks along local -Z with local +Y up: B @ M_three
    return BASIS_T2B @ m_three


def setup_camera(scene_doc: dict) -> bpy.types.Object:
    cam_data = bpy.data.cameras.new(name="Pi3DCamera")
    cam_data.sensor_fit = 'VERTICAL'
    cam_data.sensor_height = 24.0
    cam_data.clip_start = 0.05
    cam_data.clip_end = 500.0
    cam_obj = bpy.data.objects.new(name="Pi3DCamera", object_data=cam_data)
    bpy.context.collection.objects.link(cam_obj)
    bpy.context.scene.camera = cam_obj
    return cam_obj


def apply_camera_state(cam_obj: bpy.types.Object, cam_state: dict, scene_doc: dict, obj_map: dict[str, bpy.types.Object]) -> None:
    pos = cam_state.get("position") or [0.0, 2.5, 6.0]
    target = cam_state.get("target") or [0.0, 0.0, 0.0]
    fov_deg = clamp(cam_state.get("fov", 42.0), 8.0, 140.0)
    roll = float(cam_state.get("roll", 0.0) or 0.0)

    cam_obj.data.sensor_fit = 'VERTICAL'
    cam_obj.data.angle = math.radians(fov_deg)
    cam_obj.matrix_world = build_camera_world_matrix(pos, target, roll)

    dof_cfg = (scene_doc.get("render") or {}).get("dof") or {}
    if dof_cfg.get("enabled"):
        cam_obj.data.dof.use_dof = True
        focus_dist = cam_state.get("focusDistance")
        if focus_dist is None:
            focus_dist = dof_cfg.get("focusDistance")
        if focus_dist is None and dof_cfg.get("focusTargetId"):
            tgt_obj = obj_map.get(str(dof_cfg["focusTargetId"]))
            if tgt_obj is not None:
                focus_dist = (tgt_obj.matrix_world.translation - cam_obj.matrix_world.translation).length
        if focus_dist is None:
            focus_dist = (three_vec_to_blender(target) - three_vec_to_blender(pos)).length
        cam_obj.data.dof.focus_distance = max(0.05, float(focus_dist))
        dof_fstop = dof_cfg.get("fstop")
        if dof_fstop is not None:
            fstop = clamp(float(dof_fstop), 0.95, 16.0)
        else:
            aperture = cam_state.get("aperture")
            if aperture is None:
                aperture = dof_cfg.get("aperture", 0.02)
            fstop = clamp(0.056 / max(float(aperture), 0.002), 0.95, 16.0)
        cam_obj.data.dof.aperture_fstop = fstop
        cam_obj.data.dof.aperture_blades = int(clamp(dof_cfg.get("blades", 7), 0, 12))
    else:
        cam_obj.data.dof.use_dof = False


def setup_cinema_lighting_preset(scene_doc: dict) -> list[bpy.types.Object]:
    """Optional calibrated style-neutral cinema lighting rig synthesized in Blender (`stopmotion-warm-cool`, `vinyl-studio-rim`, `clay-softbox`)."""
    render_cfg = scene_doc.get("render") or {}
    preset = str(render_cfg.get("lightingPreset") or "none")
    if preset not in ("stopmotion-warm-cool", "vinyl-studio-rim", "clay-softbox"):
        return []

    cam_cfg = scene_doc.get("camera") or {}
    tgt_three = cam_cfg.get("target") or [0.0, 1.0, 0.0]
    tgt_b = three_vec_to_blender(tgt_three)

    def add_area(name: str, offset_b: tuple[float, float, float], color_hex: str, energy: float, size: float) -> bpy.types.Object:
        ld = bpy.data.lights.new(name=name, type="AREA")
        ld.shape = "DISK"
        ld.size = float(size)
        ld.color = hex_to_linear_rgba(color_hex, "#ffffff", 1.0)[:3]
        ld.energy = float(energy)
        lo = bpy.data.objects.new(name=name, object_data=ld)
        bpy.context.collection.objects.link(lo)
        lo.location = tgt_b + Vector(offset_b)
        direction = tgt_b - lo.location
        lo.rotation_mode = "QUATERNION"
        lo.rotation_quaternion = (direction if direction.length > 1e-5 else Vector((0, 0, -1))).to_track_quat("-Z", "Y")
        return lo

    if preset == "stopmotion-warm-cool":
        return [
            add_area("__pi3d_preset_key_warm", (1.02, -1.28, 0.62), "#FFD19D", 82.0, 0.72),
            add_area("__pi3d_preset_rim_amber", (0.72, 0.96, 0.68), "#FF9A36", 285.0, 0.58),
            add_area("__pi3d_preset_rim_cool", (-1.42, 0.88, 0.44), "#5D96E0", 62.0, 1.12),
            add_area("__pi3d_preset_bounce_warm", (-0.48, -1.10, -0.30), "#FFE3C2", 12.0, 1.00),
        ]
    if preset == "vinyl-studio-rim":
        return [
            add_area("__pi3d_preset_key_soft", (0.85, -1.45, 0.80), "#FFF4E8", 68.0, 1.05),
            add_area("__pi3d_preset_rim_ice", (-1.20, 0.95, 0.55), "#5EB4FF", 150.0, 0.85),
            add_area("__pi3d_preset_rim_gold", (1.15, 0.85, 0.48), "#FFAE4C", 135.0, 0.75),
        ]
    # clay-softbox
    return [
        add_area("__pi3d_preset_softbox_top", (0.45, -1.15, 1.05), "#FFF0DC", 90.0, 1.45),
        add_area("__pi3d_preset_softbox_fill", (-1.25, -0.85, 0.40), "#D8E6F8", 38.0, 1.35),
        add_area("__pi3d_preset_softbox_rim", (0.65, 1.15, 0.72), "#FFC178", 120.0, 0.85),
    ]


def setup_compositor_postfx(scene_doc: dict) -> None:
    """Wire Blender 4.2 & 5.3 compatible subtle Fog Glow / Bloom halation when `render.bloom.enabled` is true."""
    bloom = (scene_doc.get("render") or {}).get("bloom") or {}
    if not bloom.get("enabled"):
        return
    try:
        scene = bpy.context.scene
        threshold = clamp(bloom.get("threshold", 1.35), 0.1, 5.0)
        strength = clamp(bloom.get("strength", 0.22), 0.0, 1.5)
        radius = clamp(bloom.get("radius", 0.55), 0.1, 2.0)

        if hasattr(scene, "compositing_node_group") and bpy.app.version >= (5, 0, 0):
            ng = bpy.data.node_groups.new("Pi3DCompositor", "CompositorNodeTree")
            ng.interface.new_socket(name="Image", in_out="OUTPUT", socket_type="NodeSocketColor")
            scene.compositing_node_group = ng
            rl = ng.nodes.new("CompositorNodeRLayers")
            gl = ng.nodes.new("CompositorNodeGlare")
            if "Type" in gl.inputs:
                try_set_enum(gl.inputs["Type"], "default_value", ["Fog Glow", "Bloom", "FOG_GLOW"])
            if "Quality" in gl.inputs:
                try_set_enum(gl.inputs["Quality"], "default_value", ["MEDIUM", "Medium", "HIGH", "High"])
            if "Threshold" in gl.inputs:
                gl.inputs["Threshold"].default_value = threshold
            if "Strength" in gl.inputs:
                gl.inputs["Strength"].default_value = strength
            if "Size" in gl.inputs:
                gl.inputs["Size"].default_value = clamp(radius, 0.1, 1.0)
            out_n = ng.nodes.new("NodeGroupOutput")
            ng.links.new(rl.outputs["Image"], gl.inputs["Image"])
            ng.links.new(gl.outputs["Image"], out_n.inputs["Image"])
        else:
            scene.use_nodes = True
            nt = scene.node_tree
            nt.nodes.clear()
            rl = nt.nodes.new("CompositorNodeRLayers")
            gl = nt.nodes.new("CompositorNodeGlare")
            try_set_enum(gl, "glare_type", ["FOG_GLOW", "BLOOM"])
            gl.threshold = threshold
            gl.mix = clamp(strength - 1.0, -0.95, 0.2)
            gl.size = int(clamp(round(radius * 7), 6, 9))
            comp = nt.nodes.new("CompositorNodeComposite")
            nt.links.new(rl.outputs["Image"], gl.inputs["Image"])
            nt.links.new(gl.outputs["Image"], comp.inputs["Image"])
    except Exception:
        pass


def apply_stop_motion_boil(step_idx: int, sm_cfg: dict) -> None:
    """Apply subtle deterministic per-step particle hair seed micro-boil for handcrafted stop-motion cadence."""
    boil = clamp(sm_cfg.get("subtleBoil", 0.0), 0.0, 1.0)
    if boil <= 1e-4:
        return
    base_seed = int(sm_cfg.get("seed", 17))
    for obj in bpy.data.objects:
        if obj.type != "MESH":
            continue
        for ps in getattr(obj, "particle_systems", []):
            if getattr(ps.settings, "type", "") == "HAIR":
                ps.seed = (base_seed + step_idx * 31 + hash(obj.name) % 997) & 0x7FFFFFFF
                if hasattr(ps.settings, "brownian_factor"):
                    ps.settings.brownian_factor = max(0.0005, ps.settings.brownian_factor * (1.0 + 0.08 * boil * (((step_idx % 3) - 1))))


def try_set_enum(obj, attr: str, candidates: list[str]) -> str | None:
    for val in candidates:
        try:
            setattr(obj, attr, val)
            return val
        except (TypeError, ValueError):
            continue
    return None


def configure_render_engine(args: argparse.Namespace, scene_doc: dict) -> None:
    scene = bpy.context.scene
    scene.render.resolution_x = int(clamp(args.width, 160, 3840))
    scene.render.resolution_y = int(clamp(args.height, 120, 2160))
    scene.render.resolution_percentage = 100
    if hasattr(scene.render.image_settings, "media_type"):
        scene.render.image_settings.media_type = 'IMAGE'
    scene.render.image_settings.file_format = 'PNG'
    scene.render.image_settings.color_mode = 'RGBA' if args.transparent == "1" else 'RGB'
    scene.render.image_settings.color_depth = '8'
    scene.render.use_file_extension = True
    if hasattr(scene.render, "hair_type"):
        try:
            scene.render.hair_type = 'STRIP'
            scene.render.hair_subdiv = 2
        except Exception:
            pass

    # Color management: AgX / ACES / Khronos PBR Neutral / Standard (try_set_enum avoids dynamic OCIO enum_items quirks)
    tm = ((scene_doc.get("environment") or {}).get("toneMapping") or "aces").lower()
    if tm == "none":
        vt = try_set_enum(scene.view_settings, "view_transform", ["Standard"])
    elif tm == "neutral":
        vt = try_set_enum(scene.view_settings, "view_transform", ["Khronos PBR Neutral", "AgX", "Standard"])
    else:
        vt = try_set_enum(scene.view_settings, "view_transform", ["AgX", "ACES 2.0", "ACES 1.3", "Filmic", "Standard"])

    if vt == "AgX":
        try_set_enum(scene.view_settings, "look", ["AgX - Medium High Contrast", "AgX - Base Contrast", "None"])

    grade = (scene_doc.get("render") or {}).get("grade") or {}
    exposure_mult = clamp(grade.get("exposure", 1.0), 0.1, 4.0)
    scene.view_settings.exposure = math.log2(exposure_mult)

    samples = int(clamp(args.samples, 1, 512))
    denoise = args.denoise != "0"

    if args.engine == "cycles":
        scene.render.engine = 'CYCLES'
        scene.cycles.samples = samples
        scene.cycles.use_adaptive_sampling = True
        scene.cycles.adaptive_threshold = 0.02
        scene.cycles.max_bounces = 8
        scene.cycles.diffuse_bounces = 4
        scene.cycles.glossy_bounces = 4
        scene.cycles.transmission_bounces = 6
        scene.cycles.transparent_max_bounces = 8
        scene.cycles.use_denoising = denoise
        if denoise:
            try:
                scene.cycles.denoiser = 'OPENIMAGEDENOISE'
                scene.cycles.denoising_input_passes = 'RGB_ALBEDO_NORMAL'
            except Exception:
                pass

        # Configure GPU acceleration (Apple Metal / OptiX / CUDA / HIP / oneAPI) with CPU fallback
        chosen_device = "CPU"
        if args.device != "cpu":
            try:
                prefs = bpy.context.preferences.addons['cycles'].preferences
                order = (
                    [args.device.upper()]
                    if args.device != "auto"
                    else ["METAL", "OPTIX", "CUDA", "HIP", "ONEAPI"]
                )
                for backend_type in order:
                    try:
                        prefs.compute_device_type = backend_type
                        prefs.get_devices()
                        gpu_devices = [d for d in prefs.devices if d.type == backend_type]
                        if gpu_devices:
                            for d in prefs.devices:
                                d.use = d.type == backend_type
                            scene.cycles.device = 'GPU'
                            chosen_device = backend_type
                            break
                    except Exception:
                        continue
            except Exception:
                pass
        if chosen_device == "CPU":
            scene.cycles.device = 'CPU'
        elif denoise and hasattr(scene.cycles, "denoising_use_gpu"):
            try:
                scene.cycles.denoising_use_gpu = True
            except Exception:
                pass
        if chosen_device == "METAL":
            # Guard every loaded material against Blender 5.x Metal ShaderNodeAmbientOcclusion radiance blowup
            for mat in bpy.data.materials:
                strip_metal_unsafe_ao_nodes(mat)
        log_progress(f"engine=cycles device={chosen_device} samples={samples} denoise={int(denoise)}")
    else:
        chosen_eevee = try_set_enum(scene.render, "engine", ["BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"]) or "BLENDER_EEVEE"
        if hasattr(scene, "eevee"):
            try:
                scene.eevee.taa_render_samples = samples
            except Exception:
                pass
            if hasattr(scene.eevee, "use_raytracing"):
                try:
                    scene.eevee.use_raytracing = True
                except Exception:
                    pass
        log_progress(f"engine={chosen_eevee} samples={samples}")


def strip_blender_dup_suffix(name: str) -> str:
    return re.sub(r"\.\d{3}$", "", name)


def build_scene_objects(
    scene_doc: dict,
    workspace_root: Path,
    scene_base_dir: Path | None,
    temp_dir: Path,
):
    obj_map: dict[str, bpy.types.Object] = {}
    glb_children_map: dict[str, list[bpy.types.Object]] = {}
    glb_subnode_rest: dict[str, tuple[Vector, Euler, Vector]] = {}
    glb_actions_map: dict[str, list[bpy.types.Action]] = {}
    glb_action_targets: dict[str, dict[str, list[tuple[bpy.types.Object, object | None]]]] = {}

    # Pass 1: create all objects
    for spec in scene_doc.get("objects") or []:
        oid = str(spec.get("id"))
        otype = str(spec.get("type") or "box")
        geom = spec.get("geometry") or {}
        mat_spec = spec.get("material")

        if otype == "group":
            bobj = bpy.data.objects.new(name=oid, object_data=None)
            bobj.empty_display_type = 'PLAIN_AXES'
            bpy.context.collection.objects.link(bobj)
            obj_map[oid] = bobj
        elif otype == "glb":
            anchor = bpy.data.objects.new(name=oid, object_data=None)
            anchor.empty_display_type = 'PLAIN_AXES'
            bpy.context.collection.objects.link(anchor)
            obj_map[oid] = anchor

            asset_ref = geom.get("assetPath")
            glb_path = resolve_jailed_path(workspace_root, asset_ref, scene_base_dir) if asset_ref else None
            if glb_path is not None:
                before_objs = set(bpy.data.objects)
                before_actions = set(bpy.data.actions)
                bpy.ops.import_scene.gltf(filepath=str(glb_path))
                imported = [o for o in bpy.data.objects if o not in before_objs]
                imported_actions = [a for a in bpy.data.actions if a not in before_actions]
                glb_children_map[oid] = imported
                glb_actions_map[oid] = imported_actions
                targets_by_action: dict[str, list[tuple[bpy.types.Object, object | None]]] = {}
                for imp in imported:
                    ad = imp.animation_data
                    if ad is not None:
                        if ad.action is not None:
                            slot = getattr(ad, "action_slot", None)
                            targets_by_action.setdefault(ad.action.name, []).append((imp, slot))
                        for track in list(ad.nla_tracks):
                            for strip in list(track.strips):
                                if strip.action is not None:
                                    slot = getattr(strip, "action_slot", None)
                                    targets_by_action.setdefault(strip.action.name, []).append((imp, slot))
                glb_action_targets[oid] = targets_by_action
                for imp in imported:
                    if imp.parent is None:
                        imp.parent = anchor
                    rest_euler = (
                        imp.rotation_quaternion.to_euler('XYZ')
                        if imp.rotation_mode == 'QUATERNION'
                        else imp.rotation_euler.copy()
                    )
                    rest_tuple = (
                        imp.location.copy(),
                        rest_euler,
                        imp.scale.copy(),
                    )
                    glb_subnode_rest[f"{oid}::{imp.name}"] = rest_tuple
                    base_imp_name = strip_blender_dup_suffix(imp.name)
                    if base_imp_name != imp.name:
                        glb_subnode_rest.setdefault(f"{oid}::{base_imp_name}", rest_tuple)
                    # Sanitize Metal-unsafe ShaderNodeAmbientOcclusion on imported GLB materials
                    if imp.type == 'MESH':
                        for slot in imp.material_slots:
                            strip_metal_unsafe_ao_nodes(slot.material)
                    # Optional material overrides (e.g. weave/fuzz/subsurface/sheen) on imported GLB meshes
                    if imp.type == 'MESH' and isinstance(mat_spec, dict):
                        if isinstance(mat_spec.get("weave"), dict):
                            wmat = build_pbr_material(
                                f"{oid}_{imp.name}_WeaveMat",
                                mat_spec,
                                workspace_root,
                                scene_base_dir,
                                temp_dir,
                            )
                            imp.data.materials.clear()
                            imp.data.materials.append(wmat)
                            sub_lvl = int(clamp(mat_spec.get("subdivisionLevel", 2), 0, 4))
                            if sub_lvl > 0:
                                sub = imp.modifiers.new(name="Pi3DSubdiv", type='SUBSURF')
                                sub.levels = min(sub_lvl, 2)
                                sub.render_levels = sub_lvl
                        if isinstance(mat_spec.get("fuzz"), dict) and mat_spec["fuzz"].get("enabled"):
                            base_m = imp.data.materials[0] if len(imp.data.materials) > 0 else None
                            attach_procedural_fuzz(imp, mat_spec["fuzz"], base_m)
                        if any(k in mat_spec for k in ("subsurface", "sheen", "sheenColor", "sheenRoughness")):
                            for slot in imp.material_slots:
                                if slot.material and slot.material.node_tree:
                                    bsdf = find_bsdf(slot.material)
                                    if bsdf is not None:
                                        if "subsurface" in mat_spec:
                                            set_bsdf_input(bsdf, ["Subsurface Weight", "Subsurface"], clamp(mat_spec["subsurface"], 0.0, 1.0))
                                            if "subsurfaceScale" in mat_spec:
                                                set_bsdf_input(bsdf, ["Subsurface Scale"], clamp(mat_spec["subsurfaceScale"], 0.0, 5.0))
                                            if isinstance(mat_spec.get("subsurfaceRadius"), (list, tuple)) and len(mat_spec["subsurfaceRadius"]) >= 3:
                                                r = mat_spec["subsurfaceRadius"]
                                                set_bsdf_input(bsdf, ["Subsurface Radius"], (float(r[0]), float(r[1]), float(r[2])))
                                        if "sheen" in mat_spec:
                                            set_bsdf_input(bsdf, ["Sheen Weight", "Sheen"], clamp(mat_spec["sheen"], 0.0, 1.0))
                                        if "sheenRoughness" in mat_spec:
                                            set_bsdf_input(bsdf, ["Sheen Roughness"], clamp(mat_spec["sheenRoughness"], 0.0, 1.0))
                                        if mat_spec.get("sheenColor"):
                                            set_bsdf_input(bsdf, ["Sheen Tint"], hex_to_linear_rgba(mat_spec["sheenColor"], "#ffffff", 1.0))
                if isinstance(spec.get("hairGroom"), dict) and (spec["hairGroom"].get("enabled") or spec["hairGroom"].get("groomPath")):
                    attach_hair_groom(oid, anchor, imported, spec["hairGroom"], workspace_root, scene_base_dir, temp_dir)
        else:
            mesh = create_primitive_mesh(oid, otype, geom)
            bobj = bpy.data.objects.new(name=oid, object_data=mesh)
            bpy.context.collection.objects.link(bobj)
            is_unlit = otype == "photoPlate" and geom.get("unlit", True) is not False
            img_src = geom.get("imageSrc") if otype == "photoPlate" else None
            mat = build_pbr_material(
                f"{oid}_mat",
                mat_spec,
                workspace_root,
                scene_base_dir,
                temp_dir,
                unlit=is_unlit,
                image_src=img_src,
            )
            bobj.data.materials.append(mat)
            if isinstance(mat_spec, dict) and (mat_spec.get("displacementMap") or mat_spec.get("weave") or mat_spec.get("subdivisionLevel")):
                default_sub = 2 if (mat_spec.get("displacementMap") or mat_spec.get("weave")) else 0
                sub_lvl = int(clamp(mat_spec.get("subdivisionLevel", default_sub), 0, 4))
                if sub_lvl > 0:
                    sub = bobj.modifiers.new(name="Pi3DSubdiv", type='SUBSURF')
                    sub.levels = min(sub_lvl, 2)
                    sub.render_levels = sub_lvl
            if isinstance(mat_spec, dict) and isinstance(mat_spec.get("fuzz"), dict) and mat_spec["fuzz"].get("enabled"):
                attach_procedural_fuzz(bobj, mat_spec["fuzz"], mat)
            obj_map[oid] = bobj

    # Pass 2: wire parent-child relationships & initial static transforms
    for spec in scene_doc.get("objects") or []:
        oid = str(spec.get("id"))
        bobj = obj_map.get(oid)
        if bobj is None:
            continue
        pid = spec.get("parentId")
        if pid and pid in obj_map:
            bobj.parent = obj_map[pid]
        bobj.matrix_basis = three_trs_to_blender_matrix(
            spec.get("position") or [0.0, 0.0, 0.0],
            spec.get("rotation") or [0.0, 0.0, 0.0],
            spec.get("scale") or [1.0, 1.0, 1.0],
        )
        visible = spec.get("visible", True) is not False
        bobj.hide_render = not visible
        bobj.hide_viewport = not visible

    return obj_map, glb_children_map, glb_subnode_rest, glb_actions_map, glb_action_targets


def apply_material_opacity(mat: bpy.types.Material | None, opacity: float) -> None:
    if mat is None or not getattr(mat, "node_tree", None):
        return
    alpha = clamp(opacity, 0.0, 1.0)
    nt = mat.node_tree
    mul_node = nt.nodes.get("Pi3DOpacityMul")
    if mul_node is not None and len(mul_node.inputs) > 1:
        mul_node.inputs[1].default_value = alpha
        return
    mix_node = nt.nodes.get("Pi3DOpacityMix")
    if mix_node is not None:
        mix_node.inputs["Fac"].default_value = alpha
        return
    for node in nt.nodes:
        if node.type == 'BSDF_PRINCIPLED':
            set_bsdf_input(node, ["Alpha"], alpha)


def apply_object_opacity(bobj: bpy.types.Object, opacity: float, glb_children: list[bpy.types.Object] | None = None) -> None:
    alpha = clamp(opacity, 0.0, 1.0)
    if bobj.type == 'MESH' and bobj.data and getattr(bobj.data, "materials", None):
        for mat in bobj.data.materials:
            apply_material_opacity(mat, alpha)
    if glb_children:
        for child in glb_children:
            if child.type == 'MESH' and child.data and getattr(child.data, "materials", None):
                for mat in child.data.materials:
                    apply_material_opacity(mat, alpha)


def resolve_glb_action(actions: list[bpy.types.Action], clip_name: str) -> bpy.types.Action | None:
    if not actions:
        return None
    if clip_name == "*":
        return actions[0]
    for action in actions:
        if action.name == clip_name:
            return action
    for action in actions:
        if strip_blender_dup_suffix(action.name) == clip_name:
            return action
    return None


def configure_glb_nla_clips(
    glb_clips: list[dict],
    fps: float,
    glb_children_map: dict[str, list[bpy.types.Object]],
    glb_actions_map: dict[str, list[bpy.types.Action]],
    glb_action_targets: dict[str, dict[str, list[tuple[bpy.types.Object, object | None]]]],
) -> None:
    if not glb_clips:
        return

    # Group clips by GLB object ID so multiple GLBs evaluate at independent times without clobbering each other
    clips_by_oid: dict[str, list[dict]] = {}
    for entry in glb_clips:
        oid = str(entry.get("objectId") or "")
        if oid:
            clips_by_oid.setdefault(oid, []).append(entry)

    scene = bpy.context.scene
    safe_fps = max(1.0, float(fps))
    scene.render.fps = max(1, int(round(safe_fps)))

    for oid, entries in clips_by_oid.items():
        children = glb_children_map.get(oid) or []
        own_actions = glb_actions_map.get(oid) or []
        targets_map = glb_action_targets.get(oid) or {}
        if not children or not own_actions:
            continue

        # Clear existing active action and NLA tracks on this GLB's objects before pushing deterministic frame strips
        for imp in children:
            if imp.animation_data is not None:
                imp.animation_data.action = None
                imp.animation_data.use_nla = True
                for track in list(imp.animation_data.nla_tracks):
                    imp.animation_data.nla_tracks.remove(track)

        for idx, entry in enumerate(entries):
            clip_name = str(entry.get("clip") or "*")
            clip_time = float(entry.get("clipTime", 0.0))
            weight = clamp(entry.get("weight", 1.0), 0.0, 1.0)
            loop = entry.get("loop", True) is not False
            if weight <= 1e-4:
                continue

            action = resolve_glb_action(own_actions, clip_name)
            if action is None:
                continue

            a_start, a_end = action.frame_range
            a_span = max(0.0, float(a_end) - float(a_start))
            raw_offset = max(0.0, clip_time) * safe_fps
            if loop and a_span > 1e-6:
                eval_frame = float(a_start) + (raw_offset % a_span)
            elif a_span > 1e-6:
                eval_frame = clamp(float(a_start) + raw_offset, float(a_start), float(a_end))
            else:
                eval_frame = float(a_start)

            # Prefer the exact object(s) & action_slot(s) wired by the glTF importer for this action
            recorded_targets = targets_map.get(action.name)
            if recorded_targets:
                target_pairs = recorded_targets
            else:
                target_pairs = [(imp, None) for imp in children if imp.type in ('ARMATURE', 'MESH', 'EMPTY')]

            seen_objs = set()
            for imp, recorded_slot in target_pairs:
                if imp in seen_objs:
                    continue
                seen_objs.add(imp)
                if imp.animation_data is None:
                    imp.animation_data_create()
                ad = imp.animation_data
                ad.use_nla = True
                track = ad.nla_tracks.new()
                track.name = f"Pi3DClip_{idx}_{clip_name}"
                try:
                    strip = track.strips.new(name=f"Strip_{idx}", start=1, action=action)
                except Exception:
                    continue
                if hasattr(strip, "action_slot"):
                    chosen_slot = recorded_slot
                    if chosen_slot is None:
                        suitable = list(getattr(strip, "action_suitable_slots", []) or [])
                        if suitable:
                            chosen_slot = suitable[0]
                        else:
                            slots = list(getattr(action, "slots", []) or [])
                            if slots:
                                chosen_slot = slots[0]
                    if chosen_slot is not None:
                        try:
                            strip.action_slot = chosen_slot
                        except Exception:
                            pass
                strip.use_animated_time = False
                strip.action_frame_start = eval_frame
                strip.action_frame_end = eval_frame + 1.0
                strip.frame_start = 1.0
                strip.frame_end = 2.0
                strip.extrapolation = 'HOLD'
                strip.blend_type = 'REPLACE'
                if weight >= 0.999:
                    strip.use_animated_influence = False
                    strip.influence = 1.0
                else:
                    strip.use_animated_influence = True
                    strip.influence = weight
                    try:
                        strip.keyframe_insert(data_path="influence", frame=1)
                    except Exception:
                        pass

    # Single unified frame evaluation across all GLBs
    scene.frame_set(1)


def apply_evaluated_frame(
    eval_entry: dict,
    scene_doc: dict,
    cam_obj: bpy.types.Object,
    obj_map: dict[str, bpy.types.Object],
    glb_children_map: dict[str, list[bpy.types.Object]],
    glb_subnode_rest: dict[str, tuple[Vector, Euler, Vector]],
    glb_actions_map: dict[str, list[bpy.types.Action]],
    glb_action_targets: dict[str, dict[str, list[tuple[bpy.types.Object, object | None]]]],
    light_map: dict[str, tuple[bpy.types.Object, str, float]],
) -> None:
    frame = eval_entry.get("frame") or {}
    fps = float((scene_doc.get("timeline") or {}).get("fps") or 24.0)

    # 1. Object transforms, visibility, and dynamic opacity
    vis_overrides = frame.get("visibilityOverrides") or {}
    for oid, tf in (frame.get("objects") or {}).items():
        bobj = obj_map.get(oid)
        if bobj is None:
            continue
        bobj.matrix_basis = three_trs_to_blender_matrix(
            tf.get("position") or [0.0, 0.0, 0.0],
            tf.get("rotation") or [0.0, 0.0, 0.0],
            tf.get("scale") or [1.0, 1.0, 1.0],
        )
        if "opacity" in tf and tf["opacity"] is not None:
            apply_object_opacity(bobj, float(tf["opacity"]), glb_children_map.get(oid))
        if oid in vis_overrides:
            vis = bool(vis_overrides[oid])
            bobj.hide_render = not vis
            bobj.hide_viewport = not vis

    # 2. GLB embedded animation clips (isolated per-GLB via NLA strips so multi-GLB times/weights never collide)
    configure_glb_nla_clips(
        eval_entry.get("glbClips") or [],
        fps,
        glb_children_map,
        glb_actions_map,
        glb_action_targets,
    )

    # 3. GLB sub-node & pose-bone transform offsets
    active_clip_oids = {str(e.get("objectId") or "") for e in (eval_entry.get("glbClips") or []) if isinstance(e, dict)}
    if frame.get("subNodes"):
        for oid, children in glb_children_map.items():
            if oid in active_clip_oids:
                continue
            for imp in children:
                if imp.type == 'ARMATURE' and imp.pose:
                    for pb in imp.pose.bones:
                        pb.location = Vector((0.0, 0.0, 0.0))
                        pb.rotation_mode = 'XYZ'
                        pb.rotation_euler = Euler((0.0, 0.0, 0.0), 'XYZ')
                        pb.scale = Vector((1.0, 1.0, 1.0))
    for key, tf in (frame.get("subNodes") or {}).items():
        if "::" not in key:
            continue
        oid, sub_name = key.split("::", 1)
        for imp in glb_children_map.get(oid, []):
            if imp.type == 'ARMATURE' and imp.pose and sub_name in imp.pose.bones:
                pbone = imp.pose.bones[sub_name]
                rot = tf.get("rotation") or [0.0, 0.0, 0.0]
                pos_off = three_vec_to_blender(tf.get("position") or [0.0, 0.0, 0.0])
                scl = tf.get("scale") or [1.0, 1.0, 1.0]
                pbone.rotation_mode = 'XYZ'
                delta_eul = Euler((float(rot[0]), -float(rot[2]), float(rot[1])), 'XYZ')
                base_eul = pbone.matrix_basis.to_euler('XYZ')
                pbone.location = pbone.location + pos_off
                pbone.rotation_euler = Euler((base_eul.x + delta_eul.x, base_eul.y + delta_eul.y, base_eul.z + delta_eul.z), 'XYZ')
                pbone.scale = Vector((pbone.scale.x * float(scl[0]), pbone.scale.y * float(scl[2]), pbone.scale.z * float(scl[1])))
                continue
            if imp.name != sub_name and strip_blender_dup_suffix(imp.name) != sub_name:
                continue
            rest = glb_subnode_rest.get(f"{oid}::{imp.name}") or glb_subnode_rest.get(key)
            if rest is not None:
                pos_off = three_vec_to_blender(tf.get("position") or [0.0, 0.0, 0.0])
                rot = tf.get("rotation") or [0.0, 0.0, 0.0]
                scl = tf.get("scale") or [1.0, 1.0, 1.0]
                imp.location = rest[0] + pos_off
                imp.rotation_mode = 'XYZ'
                imp.rotation_euler = Euler((rest[1].x + rot[0], rest[1].y - rot[2], rest[1].z + rot[1]), 'XYZ')
                imp.scale = Vector((rest[2].x * scl[0], rest[2].y * scl[2], rest[2].z * scl[1]))

    # 4. Morph target / shape key weights
    morphs = frame.get("morphWeights") or {}
    if morphs:
        for key, weight in morphs.items():
            if "::" not in key:
                continue
            oid, rest_key = key.split("::", 1)
            mesh_filter, morph_name = (rest_key.split("#", 1) if "#" in rest_key else (None, rest_key))
            w_val = clamp(float(weight), 0.0, 1.0)
            for imp in glb_children_map.get(oid, []):
                if imp.type != 'MESH' or not imp.data.shape_keys:
                    continue
                if (
                    mesh_filter
                    and imp.name != mesh_filter
                    and strip_blender_dup_suffix(imp.name) != mesh_filter
                    and imp.data.name != mesh_filter
                    and strip_blender_dup_suffix(imp.data.name) != mesh_filter
                ):
                    continue
                kb = imp.data.shape_keys.key_blocks.get(morph_name)
                if kb is not None:
                    kb.value = w_val

    # 5. Dynamic light intensity overrides
    for lid, intensity in (frame.get("lightIntensities") or {}).items():
        if lid in light_map:
            lobj, _, scale = light_map[lid]
            lobj.data.energy = max(0.0, float(intensity) * scale)

    # 6. Camera pose + DoF (after object transforms are updated so focusTargetId is exact)
    bpy.context.view_layer.update()
    cam_state = frame.get("camera") or scene_doc.get("camera") or {}
    apply_camera_state(cam_obj, cam_state, scene_doc, obj_map)


def fallback_evaluated_entry(scene_doc: dict, t: float) -> dict:
    """Fallback evaluator when blender-bridge.py is called directly on a raw `.pi3d` file."""
    objects_state = {}
    for obj in scene_doc.get("objects") or []:
        objects_state[str(obj.get("id"))] = {
            "position": obj.get("position") or [0.0, 0.0, 0.0],
            "rotation": obj.get("rotation") or [0.0, 0.0, 0.0],
            "scale": obj.get("scale") or [1.0, 1.0, 1.0],
            "opacity": (obj.get("material") or {}).get("opacity", 1.0),
        }
    return {
        "time": t,
        "frame": {
            "time": t,
            "camera": scene_doc.get("camera") or {"position": [0, 2.5, 6], "target": [0, 0, 0], "fov": 42},
            "objects": objects_state,
            "subNodes": {},
            "morphWeights": {},
            "visibilityOverrides": {},
            "lightIntensities": {},
        },
        "glbClips": [],
    }


def expand_chunk_frames(chunk_doc: dict) -> list[dict]:
    """Expand a `pi3d-blender-chunk/v1` baseFrame + field-level delta list into full evaluated frames."""
    base = chunk_doc.get("baseFrame")
    if not isinstance(base, dict):
        raise ValueError("Chunk descriptor missing baseFrame")
    frames: list[dict] = []
    current = copy.deepcopy(base)
    frames.append(copy.deepcopy(current))

    for delta in chunk_doc.get("deltas") or []:
        next_entry = {
            "time": delta.get("time", current.get("time", 0.0)),
            "frame": {
                "time": delta.get("time", current.get("time", 0.0)),
                "camera": copy.deepcopy(delta["camera"]) if "camera" in delta else copy.deepcopy(current["frame"].get("camera") or {}),
                "objects": copy.deepcopy(current["frame"].get("objects") or {}),
                "subNodes": copy.deepcopy(current["frame"].get("subNodes") or {}),
                "morphWeights": copy.deepcopy(current["frame"].get("morphWeights") or {}),
                "visibilityOverrides": copy.deepcopy(current["frame"].get("visibilityOverrides") or {}),
                "lightIntensities": copy.deepcopy(current["frame"].get("lightIntensities") or {}),
            },
            "glbClips": copy.deepcopy(delta["glbClips"]) if "glbClips" in delta else copy.deepcopy(current.get("glbClips") or []),
        }
        for oid, od in (delta.get("objects") or {}).items():
            cur_obj = next_entry["frame"]["objects"].setdefault(
                oid,
                {"position": [0.0, 0.0, 0.0], "rotation": [0.0, 0.0, 0.0], "scale": [1.0, 1.0, 1.0]},
            )
            for prop in ("position", "rotation", "scale", "opacity"):
                if prop in od:
                    cur_obj[prop] = copy.deepcopy(od[prop])
        for sub_key, val in (delta.get("subNodes") or {}).items():
            if val is None:
                next_entry["frame"]["subNodes"].pop(sub_key, None)
            else:
                next_entry["frame"]["subNodes"][sub_key] = copy.deepcopy(val)
        for key, field in (
            ("morphWeights", "morphWeights"),
            ("visibilityOverrides", "visibilityOverrides"),
            ("lightIntensities", "lightIntensities"),
        ):
            for k, v in (delta.get(key) or {}).items():
                if v is None:
                    next_entry["frame"][field].pop(k, None)
                else:
                    next_entry["frame"][field][k] = v
        frames.append(next_entry)
        current = next_entry

    return frames


PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
PNG_IEND = b"\x00\x00\x00\x00IEND\xaeB`\x82"


def verify_png_file(path: Path, expected_w: int, expected_h: int) -> tuple[bool, int, str]:
    """Verify PNG signature, IHDR dimensions, IEND trailer, and compute SHA-256."""
    try:
        if not path.is_file():
            return False, 0, ""
        data = path.read_bytes()
        if len(data) < 64 or not data.startswith(PNG_MAGIC) or data[12:16] != b"IHDR":
            return False, len(data), ""
        if not data.endswith(PNG_IEND):
            return False, len(data), ""
        w, h = struct.unpack(">II", data[16:24])
        if w != expected_w or h != expected_h:
            return False, len(data), ""
        return True, len(data), hashlib.sha256(data).hexdigest()
    except Exception:
        return False, 0, ""


def atomic_write_json(path: Path, payload: object) -> tuple[int, str]:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, indent=2) + "\n"
    raw = text.encode("utf-8")
    part = path.parent / f".{path.name}.part.{os.getpid()}.tmp"
    try:
        part.write_bytes(raw)
        os.replace(part, path)
    finally:
        if part.exists():
            try:
                part.unlink()
            except Exception:
                pass
    return len(raw), hashlib.sha256(raw).hexdigest()


def _pid_is_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except Exception:
        return False


def acquire_output_lock(out_dir: Path, meta: dict) -> Path:
    out_dir.mkdir(parents=True, exist_ok=True)
    lock_path = out_dir / ".pi3d_render.lock"
    for _ in range(2):
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
            try:
                payload = json.dumps({**meta, "pid": os.getpid(), "startedAt": time.time()}).encode("utf-8")
                os.write(fd, payload)
            finally:
                os.close(fd)
            return lock_path
        except FileExistsError:
            try:
                existing = json.loads(lock_path.read_text(encoding="utf-8"))
                owner_pid = int(existing.get("pid") or 0)
            except Exception:
                owner_pid = 0
            if owner_pid and _pid_is_alive(owner_pid):
                raise RuntimeError(f"Output directory is locked by active render process PID {owner_pid}: {lock_path}")
            # Stale lock from crashed process -> recover atomically
            try:
                lock_path.unlink()
            except FileNotFoundError:
                pass
    raise RuntimeError(f"Failed to acquire output directory lock: {lock_path}")


def release_output_lock(lock_path: Path | None) -> None:
    if lock_path is None:
        return
    try:
        if lock_path.exists():
            existing = json.loads(lock_path.read_text(encoding="utf-8"))
            if int(existing.get("pid") or 0) == os.getpid():
                lock_path.unlink()
    except Exception:
        pass


def collect_process_stats(out_dir: Path, load_sec: float, frame_durations: list[float], rendered: int, resumed: int) -> dict:
    peak_rss = 0
    if resource is not None:
        try:
            ru = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            peak_rss = int(ru) if sys.platform == "darwin" else int(ru) * 1024
        except Exception:
            peak_rss = 0
    free_disk = 0
    try:
        free_disk = int(shutil.disk_usage(out_dir).free)
    except Exception:
        free_disk = 0
    sorted_durs = sorted(frame_durations)
    median_sec = 0.0
    p95_sec = 0.0
    if sorted_durs:
        mid = len(sorted_durs) // 2
        median_sec = sorted_durs[mid] if len(sorted_durs) % 2 == 1 else (sorted_durs[mid - 1] + sorted_durs[mid]) / 2.0
        p95_idx = min(len(sorted_durs) - 1, max(0, int(math.ceil(0.95 * len(sorted_durs))) - 1))
        p95_sec = sorted_durs[p95_idx]
    return {
        "loadSec": round(load_sec, 4),
        "framesRendered": rendered,
        "framesResumed": resumed,
        "medianFrameSec": round(median_sec, 4),
        "p95FrameSec": round(p95_sec, 4),
        "peakRssBytes": peak_rss,
        "freeDiskBytes": free_disk,
    }


# ---------------------------------------------------------------------------
# P1 / T10: Deterministic Instancing, Spatial Partitions & Screen-Space LOD
# ---------------------------------------------------------------------------

class Mulberry32:
    """Bit-for-bit identical mirror of TS `createMulberry32` in `instancing.ts`."""

    def __init__(self, seed: int):
        self.a = int(seed) & 0xFFFFFFFF

    def next(self) -> float:
        self.a = (self.a + 0x6D2B79F5) & 0xFFFFFFFF
        a = self.a
        t = ((a ^ (a >> 15)) * (1 | a)) & 0xFFFFFFFF
        t = ((t + (((t ^ (t >> 7)) * (61 | t)) & 0xFFFFFFFF)) & 0xFFFFFFFF) ^ t
        t &= 0xFFFFFFFF
        return ((t ^ (t >> 14)) & 0xFFFFFFFF) / 4294967296.0


def _pick_weighted_proto(protos: list[dict], u: float) -> int:
    if len(protos) <= 1:
        return 0
    total = sum(max(0.01, float(p.get("weight", 1.0))) for p in protos)
    acc = 0.0
    target = u * total
    for idx, p in enumerate(protos):
        acc += max(0.01, float(p.get("weight", 1.0)))
        if target <= acc:
            return idx
    return len(protos) - 1


def expand_instance_group_py(group_spec: dict) -> list[dict]:
    """Deterministic Python mirror of TS `expandInstanceGroup`."""
    protos = group_spec.get("prototypes") or []
    if not protos:
        return []
    out: list[dict] = []
    sc = group_spec.get("scatter")
    if isinstance(sc, dict):
        mode = str(sc.get("mode") or "grid")
        raw_count = sc.get("count")
        count = max(1, min(50000, int(raw_count) if raw_count is not None else 16))
        raw_seed = sc.get("seed")
        rng = Mulberry32(int(raw_seed) if raw_seed is not None else 42)
        rot_range = sc.get("rotationRange") or {}
        rot_min = rot_range.get("min") or [0.0, 0.0, 0.0]
        rot_max = rot_range.get("max") or [0.0, 0.0, 0.0]
        scale_range = sc.get("scaleRange") or [1.0, 1.0]
        scale_lo = float(scale_range[0])
        scale_hi = float(scale_range[1]) if len(scale_range) > 1 else scale_lo
        jitter = sc.get("jitterPosition") or [0.0, 0.0, 0.0]
        align_y = sc.get("alignY")
        raw_min_spacing = sc.get("minSpacing")
        min_spacing = float(raw_min_spacing) if raw_min_spacing is not None else 0.0
        min_spacing_sq = min_spacing * min_spacing if min_spacing > 0 else 0.0
        accepted_xz: list[tuple[float, float]] = []

        for i in range(count):
            x = 0.0
            y = float(align_y) if align_y is not None else 0.0
            z = 0.0
            if mode == "grid":
                g = sc.get("grid") or {}
                cols = max(1, int(g.get("cols") or math.ceil(math.sqrt(count))))
                rows = max(1, int(g.get("rows") or math.ceil(count / cols)))
                sx = float(g.get("spacingX", 1.5))
                sz = float(g.get("spacingZ", 1.5))
                origin = g.get("origin") or [
                    -((cols - 1) * sx) * 0.5,
                    float(align_y) if align_y is not None else 0.0,
                    -((rows - 1) * sz) * 0.5,
                ]
                col = i % cols
                row = i // cols
                x = float(origin[0]) + col * sx + (rng.next() * 2.0 - 1.0) * float(jitter[0])
                base_y = float(align_y) if align_y is not None else float(origin[1])
                y = base_y + (rng.next() * 2.0 - 1.0) * float(jitter[1])
                z = float(origin[2]) + row * sz + (rng.next() * 2.0 - 1.0) * float(jitter[2])
            elif mode == "ring":
                r = sc.get("ring") or {}
                center = r.get("center") or [0.0, 0.0, 0.0]
                r_in = float(r.get("innerRadius", 2.0))
                r_out = float(r.get("outerRadius", 8.0))
                angle = rng.next() * math.pi * 2.0
                radius = math.sqrt(r_in * r_in + rng.next() * (r_out * r_out - r_in * r_in))
                x = float(center[0]) + math.cos(angle) * radius + (rng.next() * 2.0 - 1.0) * float(jitter[0])
                base_y = float(align_y) if align_y is not None else float(center[1])
                y = base_y + (rng.next() * 2.0 - 1.0) * float(jitter[1])
                z = float(center[2]) + math.sin(angle) * radius + (rng.next() * 2.0 - 1.0) * float(jitter[2])
            elif mode == "line":
                ln = sc.get("line") or {}
                start = ln.get("start") or [-5.0, 0.0, 0.0]
                end = ln.get("end") or [5.0, 0.0, 0.0]
                t = i / (count - 1) if count > 1 else 0.5
                x = float(start[0]) + (float(end[0]) - float(start[0])) * t + (rng.next() * 2.0 - 1.0) * float(jitter[0])
                base_y = float(align_y) if align_y is not None else (float(start[1]) + (float(end[1]) - float(start[1])) * t)
                y = base_y + (rng.next() * 2.0 - 1.0) * float(jitter[1])
                z = float(start[2]) + (float(end[2]) - float(start[2])) * t + (rng.next() * 2.0 - 1.0) * float(jitter[2])
            else:
                b = sc.get("bounds") or {}
                bmin = b.get("min") or [-10.0, 0.0, -10.0]
                bmax = b.get("max") or [10.0, 0.0, 10.0]
                max_attempts = 16 if min_spacing_sq > 0 else 1
                placed = False
                for attempt in range(max_attempts):
                    cx = float(bmin[0]) + rng.next() * (float(bmax[0]) - float(bmin[0]))
                    cy = float(align_y) if align_y is not None else float(bmin[1]) + rng.next() * (float(bmax[1]) - float(bmin[1]))
                    cz = float(bmin[2]) + rng.next() * (float(bmax[2]) - float(bmin[2]))
                    if min_spacing_sq <= 0:
                        x, y, z = cx, cy, cz
                        placed = True
                        break
                    too_close = False
                    for ax, az in accepted_xz:
                        dx = cx - ax
                        dz = cz - az
                        if dx * dx + dz * dz < min_spacing_sq:
                            too_close = True
                            break
                    if not too_close or attempt == max_attempts - 1:
                        x, y, z = cx, cy, cz
                        placed = True
                        break
                if placed and min_spacing_sq > 0:
                    accepted_xz.append((x, z))

            rx = float(rot_min[0]) + rng.next() * (float(rot_max[0]) - float(rot_min[0]))
            ry = float(rot_min[1]) + rng.next() * (float(rot_max[1]) - float(rot_min[1]))
            rz = float(rot_min[2]) + rng.next() * (float(rot_max[2]) - float(rot_min[2]))
            s = scale_lo + rng.next() * (scale_hi - scale_lo)
            p_idx = _pick_weighted_proto(protos, rng.next())
            inst_seed = int(math.floor(rng.next() * 0x7FFFFFFF))
            out.append({
                "index": len(out),
                "prototypeIndex": p_idx,
                "prototypeId": str(protos[p_idx].get("id") or f"proto-{p_idx + 1}"),
                "position": [round(x, 6), round(y, 6), round(z, 6)],
                "rotation": [round(rx, 6), round(ry, 6), round(rz, 6)],
                "scale": [round(s, 6), round(s, 6), round(s, 6)],
                "seed": inst_seed,
            })

    for item in group_spec.get("instances") or []:
        if not isinstance(item, dict):
            continue
        p_idx = max(0, min(len(protos) - 1, int(item.get("prototypeIndex") or 0)))
        pos = item.get("position") or [0.0, 0.0, 0.0]
        rot = item.get("rotation") or [0.0, 0.0, 0.0]
        scl = item.get("scale") or [1.0, 1.0, 1.0]
        out.append({
            "index": len(out),
            "prototypeIndex": p_idx,
            "prototypeId": str(protos[p_idx].get("id") or f"proto-{p_idx + 1}"),
            "position": [round(float(pos[0]), 6), round(float(pos[1]), 6), round(float(pos[2]), 6)],
            "rotation": [round(float(rot[0]), 6), round(float(rot[1]), 6), round(float(rot[2]), 6)],
            "scale": [round(float(scl[0]), 6), round(float(scl[1]), 6), round(float(scl[2]), 6)],
            "seed": int(item.get("seed") if item.get("seed") is not None else len(out)),
        })
    return out


def _point_to_aabb_distance(pt: list[float], bmin: list[float], bmax: list[float]) -> float:
    dx = max(float(bmin[0]) - pt[0], 0.0, pt[0] - float(bmax[0]))
    dy = max(float(bmin[1]) - pt[1], 0.0, pt[1] - float(bmax[1]))
    dz = max(float(bmin[2]) - pt[2], 0.0, pt[2] - float(bmax[2]))
    return math.sqrt(dx * dx + dy * dy + dz * dz)


def _select_lod_tier_py(lods: list[dict] | None, screen_frac: float, prev_tier: int | None, default_hyst: float) -> int:
    if not lods:
        return 0
    selected = len(lods) - 1
    for idx, tier in enumerate(lods):
        hyst = float(tier.get("hysteresis") if tier.get("hysteresis") is not None else default_hyst)
        thresh = float(tier.get("minScreenFraction", 0.0))
        if prev_tier is not None:
            if prev_tier <= idx:
                thresh = max(0.0, thresh - hyst)
            else:
                thresh = min(1.0, thresh + hyst)
        if screen_frac >= thresh:
            selected = idx
            break
    return selected


def _create_instance_on_points_gn(name: str, proto_obj: bpy.types.Object) -> bpy.types.NodeTree:
    """Package-reviewed Geometry Nodes template instancing a shared prototype mesh on point-cloud vertices."""
    ng = bpy.data.node_groups.new(name=name, type='GeometryNodeTree')
    ng.interface.new_socket(name="Geometry", in_out='INPUT', socket_type='NodeSocketGeometry')
    ng.interface.new_socket(name="Geometry", in_out='OUTPUT', socket_type='NodeSocketGeometry')

    n_in = ng.nodes.new("NodeGroupInput")
    n_out = ng.nodes.new("NodeGroupOutput")
    n_info = ng.nodes.new("GeometryNodeObjectInfo")
    n_info.inputs["Object"].default_value = proto_obj
    if "As Instance" in n_info.inputs:
        n_info.inputs["As Instance"].default_value = True

    n_rot = ng.nodes.new("GeometryNodeInputNamedAttribute")
    n_rot.data_type = 'FLOAT_VECTOR'
    n_rot.inputs["Name"].default_value = "pi3d_rot"

    n_scl = ng.nodes.new("GeometryNodeInputNamedAttribute")
    n_scl.data_type = 'FLOAT_VECTOR'
    n_scl.inputs["Name"].default_value = "pi3d_scale"

    n_iop = ng.nodes.new("GeometryNodeInstanceOnPoints")
    ng.links.new(n_in.outputs["Geometry"], n_iop.inputs["Points"])
    ng.links.new(n_info.outputs["Geometry"], n_iop.inputs["Instance"])
    ng.links.new(n_rot.outputs["Attribute"], n_iop.inputs["Rotation"])
    ng.links.new(n_scl.outputs["Attribute"], n_iop.inputs["Scale"])
    ng.links.new(n_iop.outputs["Instances"], n_out.inputs["Geometry"])
    return ng


def _create_collection_instance_on_points_gn(name: str, proto_col: bpy.types.Collection) -> bpy.types.NodeTree:
    """Package-reviewed Geometry Nodes template instancing a shared GLB prototype collection on point-cloud vertices."""
    ng = bpy.data.node_groups.new(name=name, type='GeometryNodeTree')
    ng.interface.new_socket(name="Geometry", in_out='INPUT', socket_type='NodeSocketGeometry')
    ng.interface.new_socket(name="Geometry", in_out='OUTPUT', socket_type='NodeSocketGeometry')

    n_in = ng.nodes.new("NodeGroupInput")
    n_out = ng.nodes.new("NodeGroupOutput")
    n_info = ng.nodes.new("GeometryNodeCollectionInfo")
    n_info.inputs["Collection"].default_value = proto_col
    if "Separate Children" in n_info.inputs:
        n_info.inputs["Separate Children"].default_value = False
    if "Reset Children" in n_info.inputs:
        n_info.inputs["Reset Children"].default_value = False

    n_rot = ng.nodes.new("GeometryNodeInputNamedAttribute")
    n_rot.data_type = 'FLOAT_VECTOR'
    n_rot.inputs["Name"].default_value = "pi3d_rot"

    n_scl = ng.nodes.new("GeometryNodeInputNamedAttribute")
    n_scl.data_type = 'FLOAT_VECTOR'
    n_scl.inputs["Name"].default_value = "pi3d_scale"

    n_iop = ng.nodes.new("GeometryNodeInstanceOnPoints")
    ng.links.new(n_in.outputs["Geometry"], n_iop.inputs["Points"])
    out_sock = n_info.outputs.get("Instances") or n_info.outputs.get("Geometry") or n_info.outputs[0]
    ng.links.new(out_sock, n_iop.inputs["Instance"])
    ng.links.new(n_rot.outputs["Attribute"], n_iop.inputs["Rotation"])
    ng.links.new(n_scl.outputs["Attribute"], n_iop.inputs["Scale"])
    ng.links.new(n_iop.outputs["Instances"], n_out.inputs["Geometry"])
    return ng


def _update_point_cloud_mesh(
    mesh: bpy.types.Mesh,
    coords: list[tuple[float, float, float]],
    rots: list[tuple[float, float, float]],
    scales: list[tuple[float, float, float]],
) -> None:
    mesh.clear_geometry()
    if not coords:
        mesh.update()
        return
    mesh.from_pydata(coords, [], [])
    rot_attr = mesh.attributes.get("pi3d_rot") or mesh.attributes.new(name="pi3d_rot", type='FLOAT_VECTOR', domain='POINT')
    scl_attr = mesh.attributes.get("pi3d_scale") or mesh.attributes.new(name="pi3d_scale", type='FLOAT_VECTOR', domain='POINT')
    flat_rot = [c for v in rots for c in v]
    flat_scl = [c for v in scales for c in v]
    rot_attr.data.foreach_set("vector", flat_rot)
    scl_attr.data.foreach_set("vector", flat_scl)
    mesh.update()


def build_instance_groups_runtime(
    scene_doc: dict,
    workspace_root: Path,
    scene_base_dir: Path | None,
    temp_dir: Path,
) -> dict:
    """Build shared prototype meshes + Geometry Nodes point-cloud instancers (constant mesh count w.r.t. instance count)."""
    groups = scene_doc.get("instanceGroups") or []
    partitions = {str(p.get("id")): p for p in (scene_doc.get("partitions") or []) if isinstance(p, dict) and p.get("id")}
    runtime = {
        "groups": [],
        "partitions": partitions,
        "uniquePrototypeMeshes": 0,
    }
    if not groups:
        return runtime

    proto_col = bpy.data.collections.new("Pi3D_Prototypes")

    for grp in groups:
        if not isinstance(grp, dict) or grp.get("visible") is False:
            continue
        gid = str(grp.get("id") or "inst-group")
        protos = grp.get("prototypes") or []
        expanded = expand_instance_group_py(grp)
        if not protos or not expanded:
            continue

        buckets: dict[tuple[int, int], bpy.types.Object] = {}
        proto_meta: list[dict] = []

        for p_idx, proto in enumerate(protos):
            pid = str(proto.get("id") or f"proto-{p_idx}")
            raw_lods = [t for t in (proto.get("lods") or []) if isinstance(t, dict)]
            lods = sorted(raw_lods, key=lambda t: float(t.get("minScreenFraction") or 0.0), reverse=True)
            tier_specs = lods if lods else [{}]
            raw_br = proto.get("boundingRadius")
            proto_meta.append({
                "id": pid,
                "boundingRadius": float(raw_br) if raw_br is not None else 0.75,
                "lods": lods,
                "tierCount": len(tier_specs),
            })

            for t_idx, tier in enumerate(tier_specs):
                ptype = str(tier.get("type") or proto.get("type") or "box")
                pgeom = tier.get("geometry") if isinstance(tier.get("geometry"), dict) else (proto.get("geometry") or {})
                pmat = tier.get("material") if isinstance(tier.get("material"), dict) else proto.get("material")

                gn_tree = None
                if ptype == "glb":
                    asset_ref = pgeom.get("assetPath")
                    glb_path = resolve_jailed_path(workspace_root, asset_ref, scene_base_dir) if asset_ref else None
                    if glb_path is not None:
                        before_objs = set(bpy.data.objects)
                        before_meshes = set(bpy.data.meshes)
                        bpy.ops.import_scene.gltf(filepath=str(glb_path))
                        imported = [o for o in bpy.data.objects if o not in before_objs]
                        new_meshes = [m for m in bpy.data.meshes if m not in before_meshes]
                        glb_col = bpy.data.collections.new(f"ProtoCol_{gid}_{pid}_lod{t_idx}")
                        for imp in imported:
                            for col in list(imp.users_collection):
                                col.objects.unlink(imp)
                            glb_col.objects.link(imp)
                        runtime["uniquePrototypeMeshes"] += max(1, len(new_meshes))
                        gn_tree = _create_collection_instance_on_points_gn(f"GN_{gid}_{pid}_lod{t_idx}", glb_col)

                if gn_tree is None:
                    mesh = create_primitive_mesh(f"{gid}_{pid}_lod{t_idx}_mesh", ptype, pgeom)
                    mat = build_pbr_material(
                        f"{gid}_{pid}_lod{t_idx}_mat",
                        pmat,
                        workspace_root,
                        scene_base_dir,
                        temp_dir,
                    )
                    mesh.materials.append(mat)
                    proto_obj = bpy.data.objects.new(name=f"Proto_{gid}_{pid}_lod{t_idx}", object_data=mesh)
                    proto_col.objects.link(proto_obj)
                    runtime["uniquePrototypeMeshes"] += 1
                    gn_tree = _create_instance_on_points_gn(f"GN_{gid}_{pid}_lod{t_idx}", proto_obj)

                pc_mesh = bpy.data.meshes.new(name=f"PC_{gid}_{pid}_lod{t_idx}")
                pc_obj = bpy.data.objects.new(name=f"Inst_{gid}_{pid}_lod{t_idx}", object_data=pc_mesh)
                bpy.context.collection.objects.link(pc_obj)
                mod = pc_obj.modifiers.new(name="Pi3DInstanceOnPoints", type='NODES')
                mod.node_group = gn_tree
                buckets[(p_idx, t_idx)] = pc_obj

        raw_hyst = grp.get("lodHysteresis")
        runtime["groups"].append({
            "id": gid,
            "partitionId": grp.get("partitionId"),
            "lodHysteresis": float(raw_hyst) if raw_hyst is not None else 0.015,
            "expanded": expanded,
            "protoMeta": proto_meta,
            "buckets": buckets,
            "prevLods": [None] * len(expanded),
        })

    return runtime


def update_instance_groups_for_frame(
    inst_runtime: dict,
    cam_pos_three: list[float],
    fov_deg: float,
    wind_instances_by_group: dict[str, list[list[float]]] | None = None,
) -> dict:
    """Update spatial partitions, screen-space LOD tiers (with hysteresis), and wind sway per frame."""
    partitions = inst_runtime.get("partitions") or {}
    active_parts: list[str] = []
    culled_parts: list[str] = []
    culled_set: set[str] = set()
    for pid, part in partitions.items():
        if part.get("enabled") is False:
            culled_parts.append(pid)
            culled_set.add(pid)
            continue
        bounds = part.get("bounds") or {}
        bmin = bounds.get("min") or [-10.0, -5.0, -10.0]
        bmax = bounds.get("max") or [10.0, 15.0, 10.0]
        dist = _point_to_aabb_distance(cam_pos_three, bmin, bmax)
        max_d = part.get("maxDistance")
        max_d_val = None
        if isinstance(max_d, (int, float)) and not isinstance(max_d, bool) and math.isfinite(float(max_d)) and float(max_d) >= 0.0:
            max_d_val = float(max_d)
        if max_d_val is not None and dist > max_d_val:
            culled_parts.append(pid)
            culled_set.add(pid)
        else:
            active_parts.append(pid)

    half_fov_rad = math.radians(clamp(fov_deg, 5.0, 160.0)) * 0.5
    tan_half = max(1e-4, math.tan(half_fov_rad))

    total_instances = 0
    active_instances = 0
    lod_counts: dict[str, int] = {}

    for grp in inst_runtime.get("groups") or []:
        gid = grp["id"]
        part_id = grp.get("partitionId")
        is_culled = bool(part_id and part_id in culled_set)
        expanded = grp["expanded"]
        total_instances += len(expanded)

        bucket_data: dict[tuple[int, int], tuple[list, list, list]] = {
            key: ([], [], []) for key in grp["buckets"].keys()
        }
        wind_list = (wind_instances_by_group or {}).get(gid)

        if not is_culled:
            proto_meta = grp["protoMeta"]
            prev_lods = grp["prevLods"]
            hyst = grp["lodHysteresis"]
            for idx, rec in enumerate(expanded):
                p_idx = rec["prototypeIndex"]
                pm = proto_meta[p_idx]
                pos = rec["position"]
                rot = rec["rotation"]
                scl = rec["scale"]
                dx = pos[0] - cam_pos_three[0]
                dy = pos[1] - cam_pos_three[1]
                dz = pos[2] - cam_pos_three[2]
                dist = max(1e-4, math.sqrt(dx * dx + dy * dy + dz * dz))
                max_scl = max(abs(scl[0]), abs(scl[1]), abs(scl[2]))
                screen_frac = (pm["boundingRadius"] * max_scl) / (dist * tan_half)
                tier_idx = _select_lod_tier_py(pm["lods"], screen_frac, prev_lods[idx], hyst)
                prev_lods[idx] = tier_idx
                lod_key = f"lod{tier_idx}"
                lod_counts[lod_key] = lod_counts.get(lod_key, 0) + 1
                active_instances += 1

                rx_three = rot[0]
                ry_three = rot[1]
                rz_three = rot[2]
                if wind_list and idx < len(wind_list):
                    rx_three += float(wind_list[idx][0])
                    rz_three += float(wind_list[idx][1])

                m_b = three_trs_to_blender_matrix(pos, [rx_three, ry_three, rz_three], scl)
                loc_b, quat_b, scl_b = m_b.decompose()
                eul_b = quat_b.to_euler('XYZ')
                coords, rots, scales = bucket_data[(p_idx, tier_idx)]
                coords.append((loc_b.x, loc_b.y, loc_b.z))
                rots.append((eul_b.x, eul_b.y, eul_b.z))
                scales.append((scl_b.x, scl_b.y, scl_b.z))

        for key, pc_obj in grp["buckets"].items():
            coords, rots, scales = bucket_data[key]
            _update_point_cloud_mesh(pc_obj.data, coords, rots, scales)
            pc_obj.hide_render = len(coords) == 0
            pc_obj.hide_viewport = len(coords) == 0

    return {
        "totalInstances": total_instances,
        "activeInstances": active_instances,
        "uniquePrototypeMeshes": int(inst_runtime.get("uniquePrototypeMeshes", 0)),
        "totalBlenderMeshes": len(bpy.data.meshes),
        "activePartitions": sorted(active_parts),
        "culledPartitions": sorted(culled_parts),
        "lodCounts": lod_counts,
    }


# ---------------------------------------------------------------------------
# P1 / T11: Continuous Natural Scene Simulation Cache Applier
# ---------------------------------------------------------------------------

def build_simulation_runtime(
    scene_doc: dict,
    sim_cache_doc: dict | None,
    workspace_root: Path,
    scene_base_dir: Path | None,
    temp_dir: Path,
) -> dict:
    """Create shared Geometry Nodes droplet instancers for fountain simulations from pre-baked sim cache."""
    runtime = {
        "cache": sim_cache_doc,
        "fountains": {},
    }
    if not isinstance(sim_cache_doc, dict):
        return runtime

    sims_by_id = {str(s.get("id")): s for s in (scene_doc.get("simulations") or []) if isinstance(s, dict) and s.get("id")}
    sim_entries = sim_cache_doc.get("simulations") or {}
    proto_col = bpy.data.collections.new("Pi3D_SimPrototypes")

    for sid, entry in sim_entries.items():
        if not isinstance(entry, dict) or entry.get("kind") != "fountain":
            continue
        spec = sims_by_id.get(sid) or {}
        drop_mesh = create_primitive_mesh(f"SimDrop_{sid}_mesh", "icosphere", {"radius": 1.0, "segments": 1})
        water_mat_spec = spec.get("material") or {
            "color": "#c8ecff",
            "roughness": 0.06,
            "metalness": 0.0,
            "transmission": 0.85,
            "ior": 1.333,
            "clearcoat": 1.0,
        }
        drop_mat = build_pbr_material(f"SimDrop_{sid}_mat", water_mat_spec, workspace_root, scene_base_dir, temp_dir)
        drop_mesh.materials.append(drop_mat)
        proto_obj = bpy.data.objects.new(name=f"SimDropProto_{sid}", object_data=drop_mesh)
        proto_col.objects.link(proto_obj)

        pc_mesh = bpy.data.meshes.new(name=f"SimFountainPC_{sid}")
        pc_obj = bpy.data.objects.new(name=f"Pi3DFountain_{sid}", object_data=pc_mesh)
        bpy.context.collection.objects.link(pc_obj)
        gn_tree = _create_instance_on_points_gn(f"GN_Fountain_{sid}", proto_obj)
        mod = pc_obj.modifiers.new(name="Pi3DFountainDroplets", type='NODES')
        mod.node_group = gn_tree
        runtime["fountains"][sid] = pc_obj

    return runtime


def apply_simulation_frame(
    sim_runtime: dict,
    global_frame: int,
    scene_doc: dict,
    obj_map: dict[str, bpy.types.Object],
) -> tuple[dict[str, list[list[float]]], dict[str, str]]:
    """Apply pre-baked continuous simulation state for `global_frame`; returns `(wind_instances, frame_digests)`."""
    cache = sim_runtime.get("cache")
    if not isinstance(cache, dict):
        return {}, {}

    sim_entries = cache.get("simulations") or {}
    wind_instances: dict[str, list[list[float]]] = {}
    frame_digests: dict[str, str] = {}
    sims_by_id = {str(s.get("id")): s for s in (scene_doc.get("simulations") or []) if isinstance(s, dict) and s.get("id")}

    for sid, entry in sim_entries.items():
        if not isinstance(entry, dict):
            continue
        frames = entry.get("frames") or []
        if not frames:
            continue
        f_idx = max(0, min(len(frames) - 1, int(global_frame)))
        fr = frames[f_idx]
        if not isinstance(fr, dict):
            continue
        digest = fr.get("stateDigest")
        if isinstance(digest, str):
            frame_digests[sid] = digest

        kind = entry.get("kind")
        if kind == "wind":
            for bid, body in (fr.get("windBodies") or {}).items():
                bobj = obj_map.get(bid)
                if bobj is None or not isinstance(body, dict):
                    continue
                bend = body.get("bendRotation") or [0.0, 0.0, 0.0]
                sway = body.get("swayOffset") or [0.0, 0.0, 0.0]
                loc, quat, scl = bobj.matrix_basis.decompose()
                delta_loc = three_vec_to_blender(sway)
                delta_quat = three_trs_to_blender_matrix([0.0, 0.0, 0.0], bend, [1.0, 1.0, 1.0]).to_quaternion()
                bobj.matrix_basis = Matrix.LocRotScale(loc + delta_loc, delta_quat @ quat, scl)
            for gid, bends in (fr.get("windInstances") or {}).items():
                wind_instances[gid] = bends
        elif kind == "fountain":
            pc_obj = sim_runtime["fountains"].get(sid)
            if pc_obj is None:
                continue
            droplets = fr.get("fountainDroplets") or []
            coords: list[tuple[float, float, float]] = []
            rots: list[tuple[float, float, float]] = []
            scales: list[tuple[float, float, float]] = []
            for d in droplets:
                p = d.get("p") or [0.0, 0.0, 0.0]
                r = max(0.004, float(d.get("r", 0.04)))
                pt_b = three_vec_to_blender(p)
                coords.append((pt_b.x, pt_b.y, pt_b.z))
                rots.append((0.0, 0.0, 0.0))
                scales.append((r, r, r))
            _update_point_cloud_mesh(pc_obj.data, coords, rots, scales)
            pc_obj.hide_render = len(coords) == 0
            pc_obj.hide_viewport = len(coords) == 0
        elif kind == "water":
            spec = sims_by_id.get(sid) or {}
            tid = str(spec.get("targetId") or "")
            wstate = fr.get("water") or {}
            wobj = obj_map.get(tid)
            if wobj is not None and isinstance(wstate, dict):
                wlevel = float(wstate.get("waterLevel", 0.0))
                amp = float(wstate.get("rippleAmplitude", 0.0))
                phase = float(wstate.get("phase", 0.0))
                loc, quat, scl = wobj.matrix_basis.decompose()
                wobj.matrix_basis = Matrix.LocRotScale(
                    Vector((loc.x, loc.y, wlevel + math.sin(phase) * amp * 0.25)),
                    quat,
                    scl,
                )

    return wind_instances, frame_digests


# ---------------------------------------------------------------------------
# P1 / T09: .blend Animation Baking & Compatibility Report
# ---------------------------------------------------------------------------

def _audit_blend_export_compatibility(
    scene_doc: dict,
    baked_animation: bool,
    fps: int,
    first_frame: int,
    end_exclusive: int,
    missing_assets: list[str],
    packed_images: int,
) -> dict:
    supported_props = {
        "position", "rotation", "scale", "opacity", "morphWeight", "preset",
        "activeCamera", "cameraPosition", "cameraTarget", "cameraFov",
        "cameraRoll", "cameraFocusDistance", "cameraAperture",
    }
    baked_channels: list[str] = []
    if baked_animation:
        baked_channels = [
            "objects.location", "objects.rotation_euler", "objects.scale",
            "objects.visibility", "camera.transform", "camera.lens",
            "camera.dof.focus_distance", "camera.dof.aperture_fstop", "lights.energy",
        ]
        if any((o.get("type") == "glb") for o in (scene_doc.get("objects") or [])):
            baked_channels.extend(["glb.subNodes", "glb.shapeKeys", "glb.poseBones"])

    baked_constraints: list[dict] = []
    unsupported_items: list[dict] = []

    for track in (scene_doc.get("timeline") or {}).get("tracks") or []:
        prop = str(track.get("property") or "")
        tid = str(track.get("id") or "track")
        if prop not in supported_props:
            unsupported_items.append({
                "category": "track",
                "id": tid,
                "reason": f'Track property "{prop}" has no native Blender F-curve mapping.',
                "handling": "unsupported_omitted",
            })
        elif not baked_animation:
            unsupported_items.append({
                "category": "track",
                "id": tid,
                "reason": f'Track "{tid}" ({prop}) was not baked because bakeAnimation=false.',
                "handling": "unsupported_omitted",
            })

    for ct in (scene_doc.get("timeline") or {}).get("clipTracks") or []:
        if not baked_animation:
            unsupported_items.append({
                "category": "track",
                "id": str(ct.get("id") or "clipTrack"),
                "reason": f'GLB clipTrack "{ct.get("clip")}" on "{ct.get("objectId")}" was not baked because bakeAnimation=false.',
                "handling": "unsupported_omitted",
            })

    if not baked_animation:
        for obj in scene_doc.get("objects") or []:
            ga = obj.get("glbAnimation")
            if obj.get("type") == "glb" and isinstance(ga, dict) and ga.get("clip") and ga.get("enabled") is not False:
                unsupported_items.append({
                    "category": "track",
                    "id": f'{obj.get("id")}.glbAnimation',
                    "reason": f'GLB embedded animation "{ga.get("clip")}" on "{obj.get("id")}" was not baked because bakeAnimation=false.',
                    "handling": "unsupported_omitted",
                })

    inst_group_ids = {str(g.get("id") or "") for g in (scene_doc.get("instanceGroups") or []) if isinstance(g, dict)}
    for sim in scene_doc.get("simulations") or []:
        if not isinstance(sim, dict):
            continue
        sid = str(sim.get("id") or "sim")
        skind = str(sim.get("kind") or "")
        if skind == "fountain":
            unsupported_items.append({
                "category": "simulation",
                "id": sid,
                "reason": (
                    "Fountain droplet point-cloud simulation is exported as static last-frame geometry in .blend rather than an animated point cache."
                    if baked_animation
                    else "Fountain droplet simulation is exported as a single-frame snapshot (bakeAnimation=false)."
                ),
                "handling": "partial",
            })
        elif skind == "wind":
            targets = [str(t) for t in (sim.get("targetIds") or [])]
            if not baked_animation:
                unsupported_items.append({
                    "category": "simulation",
                    "id": sid,
                    "reason": "Wind simulation is only evaluated at snapshot time (bakeAnimation=false).",
                    "handling": "unsupported_omitted",
                })
            elif any(t in inst_group_ids for t in targets):
                unsupported_items.append({
                    "category": "simulation",
                    "id": sid,
                    "reason": "Wind sway on instanceGroups is applied to static point-cloud attributes rather than animated per-instance F-curves in .blend.",
                    "handling": "partial",
                })
        elif skind == "water" and not baked_animation:
            unsupported_items.append({
                "category": "simulation",
                "id": sid,
                "reason": "Water surface simulation is only evaluated at snapshot time (bakeAnimation=false).",
                "handling": "unsupported_omitted",
            })

    if baked_animation:
        for grp in scene_doc.get("instanceGroups") or []:
            if not isinstance(grp, dict):
                continue
            has_multi_lod = any(len(p.get("lods") or []) > 1 for p in (grp.get("prototypes") or []) if isinstance(p, dict))
            if has_multi_lod or grp.get("partitionId"):
                unsupported_items.append({
                    "category": "object",
                    "id": str(grp.get("id") or "inst-group"),
                    "reason": "Dynamic per-frame LOD tier / partition switching on instanceGroups is frozen to the final baked frame in static Geometry Nodes point clouds.",
                    "handling": "partial",
                })

    for c in scene_doc.get("constraints") or []:
        cid = str(c.get("id") or "constraint")
        ckind = str(c.get("type") or c.get("kind") or "unknown")
        if baked_animation:
            baked_constraints.append({
                "id": cid,
                "kind": ckind,
                "note": f"Evaluated per frame into object/bone F-curves rather than live Blender {ckind} constraint modifier.",
            })
            unsupported_items.append({
                "category": "constraint",
                "id": cid,
                "reason": f'Live rig constraint "{ckind}" is baked as per-frame F-curves, not a native Blender constraint modifier.',
                "handling": "baked_as_keyframes",
            })
        else:
            unsupported_items.append({
                "category": "constraint",
                "id": cid,
                "reason": f'Rig constraint "{ckind}" is only applied at snapshot time (bakeAnimation=false).',
                "handling": "unsupported_omitted",
            })

    for obj in scene_doc.get("objects") or []:
        oid = str(obj.get("id") or "obj")
        if obj.get("type") == "displaySurface":
            unsupported_items.append({
                "category": "object",
                "id": oid,
                "reason": "displaySurface dynamic Canvas2D desktop UI & nested render-to-texture exported as static proxy mesh.",
                "handling": "unsupported_omitted",
            })
        if obj.get("displaySpace"):
            unsupported_items.append({
                "category": "object",
                "id": oid,
                "reason": "displaySpace screen-crossing aperture masking is not representable as native Blender geometry.",
                "handling": "unsupported_omitted",
            })

    for inter in scene_doc.get("interactions") or []:
        unsupported_items.append({
            "category": "interaction",
            "id": str(inter.get("id") or "interaction"),
            "reason": "Interactive click trigger is runtime-only and omitted from .blend export.",
            "handling": "unsupported_omitted",
        })

    if ((scene_doc.get("render") or {}).get("stopMotion") or {}).get("enabled"):
        unsupported_items.append({
            "category": "render",
            "id": "render.stopMotion",
            "reason": "Procedural stopMotion boil is applied during offline frame rendering, not baked as mesh modifiers.",
            "handling": "unsupported_omitted",
        })

    dedup_missing = sorted(set(missing_assets))
    baked_frames = max(0, end_exclusive - first_frame) if baked_animation else 0
    return {
        "schema": "pi3d-blend-export-report/v1",
        "bakedAnimation": baked_animation,
        "fps": fps,
        "firstFrame": first_frame,
        "endExclusive": end_exclusive,
        "bakedFrames": baked_frames,
        "bakedChannels": baked_channels,
        "bakedConstraints": baked_constraints,
        "unsupportedItems": unsupported_items,
        "missingAssets": dedup_missing,
        "packedImages": packed_images,
        "completeExport": len(unsupported_items) == 0 and len(dedup_missing) == 0,
    }


def _set_decomposed_trs_and_keyframe(
    bobj: bpy.types.Object,
    matrix: Matrix,
    frame_num: int,
    prev_eulers: dict[str, Euler],
    key: str,
    keyframe_visibility: bool = True,
) -> None:
    loc, quat, scl = matrix.decompose()
    eul = quat.to_euler('XYZ')
    if key in prev_eulers:
        eul.make_compatible(prev_eulers[key])
    prev_eulers[key] = eul.copy()
    bobj.rotation_mode = 'XYZ'
    bobj.location = loc
    bobj.rotation_euler = eul
    bobj.scale = scl
    bobj.keyframe_insert(data_path="location", frame=frame_num)
    bobj.keyframe_insert(data_path="rotation_euler", frame=frame_num)
    bobj.keyframe_insert(data_path="scale", frame=frame_num)
    if keyframe_visibility:
        bobj.keyframe_insert(data_path="hide_render", frame=frame_num)
        bobj.keyframe_insert(data_path="hide_viewport", frame=frame_num)


def bake_animation_to_blend(
    frames_to_bake: list[dict],
    first_frame: int,
    fps: int,
    scene_doc: dict,
    cam_obj: bpy.types.Object,
    obj_map: dict[str, bpy.types.Object],
    glb_children_map: dict[str, list[bpy.types.Object]],
    glb_subnode_rest: dict[str, tuple[Vector, Euler, Vector]],
    glb_actions_map: dict[str, list[bpy.types.Action]],
    glb_action_targets: dict[str, dict[str, list[tuple[bpy.types.Object, object | None]]]],
    light_map: dict[str, tuple[bpy.types.Object, str, float]],
    inst_runtime: dict,
    sim_runtime: dict,
) -> None:
    """Two-pass GLB-safe animation baker.

    Pass 1 evaluates every frame (including GLB NLA clips, sub-node offsets, morphs, and simulations)
    into memory WITHOUT writing keyframes yet so `configure_glb_nla_clips` calling `scene.frame_set(1)`
    can never clobber previously inserted F-curves.
    Pass 2 strips temporary NLA strips on GLB children and writes clean editable F-curves with Euler
    continuity across `[first_frame, first_frame + len(frames_to_bake))`.
    """
    scene = bpy.context.scene
    scene.render.fps = max(1, min(120, int(fps)))
    scene.render.fps_base = 1.0
    scene.frame_start = first_frame
    scene.frame_end = first_frame + max(0, len(frames_to_bake) - 1)
    total = len(frames_to_bake)

    # Identify GLB child objects that may be animated via clips, subNodes, or shape keys
    glb_animated_objs: list[bpy.types.Object] = []
    glb_armatures: list[bpy.types.Object] = []
    glb_shape_meshes: list[bpy.types.Object] = []
    seen_glb_ids: set[int] = set()
    for oid, children in glb_children_map.items():
        for imp in children:
            pid = id(imp)
            if pid in seen_glb_ids:
                continue
            seen_glb_ids.add(pid)
            if imp.type == 'ARMATURE' and imp.pose:
                glb_armatures.append(imp)
            glb_animated_objs.append(imp)
            if imp.type == 'MESH' and imp.data and getattr(imp.data, "shape_keys", None):
                glb_shape_meshes.append(imp)

    # Pass 1: Sample evaluated state per frame cleanly
    sampled_frames: list[dict] = []
    for idx, entry in enumerate(frames_to_bake):
        frame_num = first_frame + idx
        apply_evaluated_frame(
            entry,
            scene_doc,
            cam_obj,
            obj_map,
            glb_children_map,
            glb_subnode_rest,
            glb_actions_map,
            glb_action_targets,
            light_map,
        )
        wind_inst, _ = apply_simulation_frame(sim_runtime, frame_num, scene_doc, obj_map)
        cam_state = (entry.get("frame") or {}).get("camera") or scene_doc.get("camera") or {}
        if inst_runtime.get("groups"):
            update_instance_groups_for_frame(
                inst_runtime,
                cam_state.get("position") or [0.0, 2.5, 6.0],
                float(cam_state.get("fov", 42.0)),
                wind_inst,
            )
        bpy.context.view_layer.update()

        obj_samples: dict[str, tuple[Matrix, bool, bool, list[tuple[object, float]]]] = {}
        for oid, bobj in obj_map.items():
            opacities: list[tuple[object, float]] = []
            if bobj.type == 'MESH' and bobj.data and getattr(bobj.data, "materials", None):
                for mat in bobj.data.materials:
                    if mat and mat.node_tree:
                        mul_node = mat.node_tree.nodes.get("Pi3DOpacityMul")
                        if mul_node is not None and len(mul_node.inputs) > 1:
                            opacities.append((mul_node.inputs[1], float(mul_node.inputs[1].default_value)))
            obj_samples[oid] = (bobj.matrix_basis.copy(), bool(bobj.hide_render), bool(bobj.hide_viewport), opacities)

        cam_sample = (
            cam_obj.matrix_world.copy(),
            float(cam_obj.data.lens),
            bool(cam_obj.data.dof.use_dof),
            float(cam_obj.data.dof.focus_distance),
            float(cam_obj.data.dof.aperture_fstop),
        )
        light_samples = {lid: float(lobj.data.energy) for lid, (lobj, _, _) in light_map.items()}

        bone_samples: dict[int, dict[str, tuple[Vector, object, Vector]]] = {}
        for arm in glb_armatures:
            bmap: dict[str, tuple[Vector, object, Vector]] = {}
            for pbone in arm.pose.bones:
                loc, quat, scl = pbone.matrix_basis.decompose()
                bmap[pbone.name] = (loc.copy(), quat.copy(), scl.copy())
            bone_samples[id(arm)] = bmap

        glb_obj_samples: dict[int, tuple[Vector, object, Vector]] = {}
        for imp in glb_animated_objs:
            loc, quat, scl = imp.matrix_basis.decompose()
            glb_obj_samples[id(imp)] = (loc.copy(), quat.copy(), scl.copy())

        shape_samples: dict[int, dict[str, float]] = {}
        for smesh in glb_shape_meshes:
            kblocks = smesh.data.shape_keys.key_blocks
            shape_samples[id(smesh)] = {
                kb.name: float(kb.value) for kb in kblocks if kb.name != "Basis"
            }

        sampled_frames.append({
            "frame_num": frame_num,
            "objects": obj_samples,
            "camera": cam_sample,
            "lights": light_samples,
            "bones": bone_samples,
            "glb_objs": glb_obj_samples,
            "shapes": shape_samples,
        })

        if total > 0 and (idx == 0 or idx == total - 1 or (idx + 1) % max(1, total // 10) == 0):
            pct = int(round(((idx + 1) / total) * 40))
            log_progress(f"export_blend sampling frame {idx + 1}/{total} ({pct}%)")

    # Pass 2: Strip temporary NLA clips on GLB children so baked F-curves have clean ownership
    for imp in glb_animated_objs:
        if imp.animation_data is not None:
            imp.animation_data.action = None
            imp.animation_data.use_nla = False
            for track in list(imp.animation_data.nla_tracks):
                imp.animation_data.nla_tracks.remove(track)

    prev_eulers: dict[str, Euler] = {}
    for idx, snap in enumerate(sampled_frames):
        frame_num = snap["frame_num"]
        scene.frame_set(frame_num)

        for oid, bobj in obj_map.items():
            mat_b, hide_r, hide_v, opacities = snap["objects"][oid]
            bobj.hide_render = hide_r
            bobj.hide_viewport = hide_v
            _set_decomposed_trs_and_keyframe(bobj, mat_b, frame_num, prev_eulers, f"obj:{oid}", True)
            for sock, val in opacities:
                sock.default_value = val
                sock.keyframe_insert(data_path="default_value", frame=frame_num)

        cam_m, cam_lens, cam_use_dof, cam_focus, cam_fstop = snap["camera"]
        _set_decomposed_trs_and_keyframe(cam_obj, cam_m, frame_num, prev_eulers, "camera", False)
        cam_obj.data.lens = cam_lens
        cam_obj.data.keyframe_insert(data_path="lens", frame=frame_num)
        cam_obj.data.dof.use_dof = cam_use_dof
        cam_obj.data.keyframe_insert(data_path="dof.use_dof", frame=frame_num)
        if cam_use_dof:
            cam_obj.data.dof.focus_distance = cam_focus
            cam_obj.data.dof.aperture_fstop = cam_fstop
            cam_obj.data.keyframe_insert(data_path="dof.focus_distance", frame=frame_num)
            cam_obj.data.keyframe_insert(data_path="dof.aperture_fstop", frame=frame_num)

        for lid, (lobj, _, _) in light_map.items():
            lobj.data.energy = snap["lights"][lid]
            lobj.data.keyframe_insert(data_path="energy", frame=frame_num)

        for arm in glb_armatures:
            bmap = snap["bones"].get(id(arm)) or {}
            for bname, (loc, quat, scl) in bmap.items():
                pbone = arm.pose.bones.get(bname)
                if pbone is None:
                    continue
                pbone.rotation_mode = 'XYZ'
                eul = quat.to_euler('XYZ')
                ekey = f"bone:{id(arm)}:{bname}"
                if ekey in prev_eulers:
                    eul.make_compatible(prev_eulers[ekey])
                prev_eulers[ekey] = eul.copy()
                pbone.location = loc
                pbone.rotation_euler = eul
                pbone.scale = scl
                pbone.keyframe_insert(data_path="location", frame=frame_num)
                pbone.keyframe_insert(data_path="rotation_euler", frame=frame_num)
                pbone.keyframe_insert(data_path="scale", frame=frame_num)

        for imp in glb_animated_objs:
            loc, quat, scl = snap["glb_objs"][id(imp)]
            imp.rotation_mode = 'XYZ'
            eul = quat.to_euler('XYZ')
            ekey = f"glbobj:{id(imp)}"
            if ekey in prev_eulers:
                eul.make_compatible(prev_eulers[ekey])
            prev_eulers[ekey] = eul.copy()
            imp.location = loc
            imp.rotation_euler = eul
            imp.scale = scl
            imp.keyframe_insert(data_path="location", frame=frame_num)
            imp.keyframe_insert(data_path="rotation_euler", frame=frame_num)
            imp.keyframe_insert(data_path="scale", frame=frame_num)

        for smesh in glb_shape_meshes:
            smap = snap["shapes"].get(id(smesh)) or {}
            for kname, kval in smap.items():
                kb = smesh.data.shape_keys.key_blocks.get(kname)
                if kb is not None:
                    kb.value = kval
                    kb.keyframe_insert(data_path="value", frame=frame_num)

        if total > 0 and (idx == 0 or idx == total - 1 or (idx + 1) % max(1, total // 10) == 0):
            pct = 40 + int(round(((idx + 1) / total) * 40))
            log_progress(f"export_blend baking frame {idx + 1}/{total} ({pct}%)")

    scene.frame_set(first_frame)
    bpy.context.view_layer.update()


def main() -> int:
    t_start = time.monotonic()
    args = parse_cli_args()
    workspace_root = Path.cwd().resolve()
    scene_path = resolve_jailed_path(workspace_root, args.scene)
    if scene_path is None:
        print(f"Scene file not found inside workspace: {args.scene}", file=sys.stderr, flush=True)
        return 2

    raw_data = json.loads(scene_path.read_text(encoding="utf-8"))
    if isinstance(raw_data, dict) and raw_data.get("schema") in ("pi3d-blender-render/v1", "pi3d-blender-static/v1"):
        scene_doc = raw_data["scene"]
        evaluated_frames = raw_data.get("evaluatedFrames") or []
    else:
        scene_doc = raw_data
        evaluated_frames = []

    chunk_doc = None
    chunk_args = [c for c in (args.chunk or []) if isinstance(c, str) and c]
    if chunk_args:
        evaluated_frames = []
        for c_arg in chunk_args:
            chunk_path = resolve_jailed_path(workspace_root, c_arg)
            if chunk_path is None:
                print(f"Chunk file not found inside workspace: {c_arg}", file=sys.stderr, flush=True)
                return 2
            c_doc = json.loads(chunk_path.read_text(encoding="utf-8"))
            if not isinstance(c_doc, dict) or c_doc.get("schema") != "pi3d-blender-chunk/v1":
                print(f"Invalid chunk schema in {c_arg}", file=sys.stderr, flush=True)
                return 2
            if chunk_doc is None:
                chunk_doc = c_doc
            evaluated_frames.extend(expand_chunk_frames(c_doc))

    sim_cache_doc = None
    if args.sim_cache:
        sim_cache_path = resolve_jailed_path(workspace_root, args.sim_cache)
        if sim_cache_path is None:
            print(f"Simulation cache file not found inside workspace: {args.sim_cache}", file=sys.stderr, flush=True)
            return 2
        sim_cache_doc = json.loads(sim_cache_path.read_text(encoding="utf-8"))
        if not isinstance(sim_cache_doc, dict) or sim_cache_doc.get("schema") != "pi3d-sim-cache/v1":
            print(f"Invalid simulation cache schema in {args.sim_cache}", file=sys.stderr, flush=True)
            return 2

    scene_base_dir = (
        (workspace_root / args.scene_base_dir).resolve()
        if args.scene_base_dir
        else scene_path.parent.resolve()
    )
    try:
        scene_base_dir.relative_to(workspace_root)
    except ValueError:
        scene_base_dir = workspace_root

    # Reset factory scene cleanly
    bpy.ops.wm.read_factory_settings(use_empty=True)
    temp_dir = Path(tempfile.mkdtemp(prefix="pi3d-blender-"))

    try:
        configure_render_engine(args, scene_doc)
        setup_compositor_postfx(scene_doc)
        setup_world(scene_doc, workspace_root, scene_base_dir, transparent=(args.transparent == "1"))
        light_map = setup_lights(scene_doc)
        setup_cinema_lighting_preset(scene_doc)
        cam_obj = setup_camera(scene_doc)
        obj_map, glb_children_map, glb_subnode_rest, glb_actions_map, glb_action_targets = build_scene_objects(
            scene_doc, workspace_root, scene_base_dir, temp_dir
        )
        inst_runtime = build_instance_groups_runtime(scene_doc, workspace_root, scene_base_dir, temp_dir)
        sim_runtime = build_simulation_runtime(scene_doc, sim_cache_doc, workspace_root, scene_base_dir, temp_dir)

        if args.mode == "export_blend":
            out_path = resolve_jailed_output(workspace_root, args.output)
            if out_path.suffix.lower() != ".blend":
                raise ValueError(f"export_blend requires a .blend output path: {args.output}")
            if out_path.exists() and args.overwrite == "0":
                print(
                    f"Refusing to overwrite existing .blend file (unidirectional handoff protects manual edits): {args.output}. Pass overwrite=true or choose a new outputPath.",
                    file=sys.stderr,
                    flush=True,
                )
                return 5
            out_path.parent.mkdir(parents=True, exist_ok=True)
            bake_anim = args.bake_animation == "1"
            fps = max(1, min(120, int(args.fps)))
            first_frame = args.first_frame if args.first_frame >= 0 else (int(chunk_doc.get("firstFrame", 0)) if chunk_doc else 0)
            if bake_anim:
                if evaluated_frames:
                    frames_to_bake = evaluated_frames
                    end_exclusive = args.end_exclusive if args.end_exclusive > first_frame else (first_frame + len(frames_to_bake))
                else:
                    end_exclusive = args.end_exclusive if args.end_exclusive > first_frame else max(first_frame + 1, int(round(float((scene_doc.get("timeline") or {}).get("duration", 4.0)) * fps)))
                    frames_to_bake = [
                        fallback_evaluated_entry(scene_doc, (first_frame + i) / fps)
                        for i in range(min(end_exclusive - first_frame, 7200))
                    ]
                bake_animation_to_blend(
                    frames_to_bake,
                    first_frame,
                    fps,
                    scene_doc,
                    cam_obj,
                    obj_map,
                    glb_children_map,
                    glb_subnode_rest,
                    glb_actions_map,
                    glb_action_targets,
                    light_map,
                    inst_runtime,
                    sim_runtime,
                )
            else:
                end_exclusive = first_frame + 1
                entry = evaluated_frames[0] if evaluated_frames else fallback_evaluated_entry(scene_doc, args.time)
                apply_evaluated_frame(
                    entry,
                    scene_doc,
                    cam_obj,
                    obj_map,
                    glb_children_map,
                    glb_subnode_rest,
                    glb_actions_map,
                    glb_action_targets,
                    light_map,
                )
                wind_inst, _ = apply_simulation_frame(sim_runtime, first_frame, scene_doc, obj_map)
                cam_state = (entry.get("frame") or {}).get("camera") or scene_doc.get("camera") or {}
                if inst_runtime.get("groups"):
                    update_instance_groups_for_frame(
                        inst_runtime,
                        cam_state.get("position") or [0.0, 2.5, 6.0],
                        float(cam_state.get("fov", 42.0)),
                        wind_inst,
                    )

            log_progress("export_blend packing (85%)")
            missing_assets: list[str] = []
            # Verify referenced external textures/HDRI/GLB exist on disk (objects + instanceGroups prototypes)
            def _check_asset_refs(g: dict | None, m: dict | None) -> None:
                g = g or {}
                m = m or {}
                for ref in (
                    g.get("assetPath"),
                    g.get("imageSrc"),
                    m.get("map"),
                    m.get("normalMap"),
                    m.get("roughnessMap"),
                    m.get("metalnessMap"),
                    m.get("aoMap"),
                    m.get("emissiveMap"),
                    m.get("displacementMap"),
                ):
                    if isinstance(ref, str) and ref.strip() and not ref.strip().startswith("data:"):
                        if resolve_jailed_path(workspace_root, ref, scene_base_dir) is None:
                            missing_assets.append(ref.strip())

            for obj_spec in scene_doc.get("objects") or []:
                _check_asset_refs(obj_spec.get("geometry"), obj_spec.get("material"))
            for grp_spec in scene_doc.get("instanceGroups") or []:
                for proto in (grp_spec.get("prototypes") or []):
                    _check_asset_refs(proto.get("geometry"), proto.get("material"))
                    for tier in (proto.get("lods") or []):
                        _check_asset_refs(tier.get("geometry"), tier.get("material"))
            hdr_ref = (scene_doc.get("environment") or {}).get("hdrPath")
            if isinstance(hdr_ref, str) and hdr_ref.strip():
                if resolve_jailed_path(workspace_root, hdr_ref, scene_base_dir) is None:
                    missing_assets.append(hdr_ref.strip())

            packed_images = 0
            if args.pack_resources != "0":
                try:
                    bpy.ops.file.pack_all()
                except Exception:
                    pass
                for img in bpy.data.images:
                    if img.name in ("Render Result", "Viewer Node"):
                        continue
                    if img.packed_file is not None:
                        packed_images += 1
                    elif img.filepath:
                        try:
                            img.pack()
                            if img.packed_file is not None:
                                packed_images += 1
                            else:
                                missing_assets.append(img.filepath)
                        except Exception:
                            missing_assets.append(img.filepath)

            bpy.ops.wm.save_as_mainfile(filepath=str(out_path))
            rel_out = out_path.relative_to(workspace_root).as_posix()
            report = _audit_blend_export_compatibility(
                scene_doc,
                bake_anim,
                fps,
                first_frame,
                end_exclusive,
                missing_assets,
                packed_images,
            )
            print(f"PI3D_EXPORT_REPORT {json.dumps(report)}", flush=True)
            if args.report_output:
                rep_path = resolve_jailed_output(workspace_root, args.report_output)
                rep_path.parent.mkdir(parents=True, exist_ok=True)
                atomic_write_json(rep_path, report)
                rel_rep = rep_path.relative_to(workspace_root).as_posix()
                print(f"PI3D_OUTPUT_FILE {rel_rep}", flush=True)
            log_progress("export_blend saved (100%)")
            print(f"PI3D_OUTPUT_FILE {rel_out}", flush=True)
            return 0

        if args.mode == "frame":
            out_path = resolve_jailed_output(workspace_root, args.output)
            out_path.parent.mkdir(parents=True, exist_ok=True)
            entry = evaluated_frames[0] if evaluated_frames else fallback_evaluated_entry(scene_doc, args.time)
            apply_evaluated_frame(
                entry,
                scene_doc,
                cam_obj,
                obj_map,
                glb_children_map,
                glb_subnode_rest,
                glb_actions_map,
                glb_action_targets,
                light_map,
            )
            scene_fps = max(1, int(round(float((scene_doc.get("timeline") or {}).get("fps") or args.fps or 24))))
            frame_idx_approx = int(round(args.time * scene_fps))
            wind_inst, sim_digests = apply_simulation_frame(sim_runtime, frame_idx_approx, scene_doc, obj_map)
            cam_state = (entry.get("frame") or {}).get("camera") or scene_doc.get("camera") or {}
            if inst_runtime.get("groups"):
                inst_stats = update_instance_groups_for_frame(
                    inst_runtime,
                    cam_state.get("position") or [0.0, 2.5, 6.0],
                    float(cam_state.get("fov", 42.0)),
                    wind_inst,
                )
                print(f"PI3D_INSTANCING_STATS {json.dumps(inst_stats)}", flush=True)
            if sim_digests:
                print(f"PI3D_SIM_DIGEST {frame_idx_approx} {json.dumps(sim_digests)}", flush=True)
            bpy.context.scene.render.filepath = str(out_path)
            log_progress("frame 1/1 (10%)")
            bpy.ops.render.render(write_still=True)
            rel_out = out_path.relative_to(workspace_root).as_posix()
            log_progress("frame 1/1 (100%)")
            print(f"PI3D_OUTPUT_IMAGE {rel_out}", flush=True)
            print(f"PI3D_OUTPUT_FILE {rel_out}", flush=True)
            return 0

        # Sequence mode
        out_dir = resolve_jailed_output(workspace_root, args.output_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        fps = max(1, min(120, int(args.fps)))
        width = int(clamp(args.width, 160, 3840))
        height = int(clamp(args.height, 120, 2160))
        use_frame_range = args.first_frame >= 0 and args.end_exclusive > args.first_frame
        first_frame = args.first_frame if use_frame_range else (int(chunk_doc.get("firstFrame", 0)) if chunk_doc else 0)
        render_key = (args.render_key or (chunk_doc.get("renderKey") if chunk_doc else "") or "").strip().lower()

        if evaluated_frames:
            frames_to_render = evaluated_frames
            end_exclusive = args.end_exclusive if use_frame_range else (first_frame + len(frames_to_render))
        elif use_frame_range:
            end_exclusive = args.end_exclusive
            count = end_exclusive - first_frame
            frames_to_render = [
                fallback_evaluated_entry(scene_doc, (first_frame + i) / fps)
                for i in range(min(count, 7200))
            ]
        else:
            count = max(1, int(math.floor((args.end_time - args.start_time) * fps + 1e-6)) + 1)
            frames_to_render = [
                fallback_evaluated_entry(scene_doc, args.start_time + i / fps)
                for i in range(min(count, 7200))
            ]
            end_exclusive = first_frame + len(frames_to_render)

        t_load_done = time.monotonic()
        load_sec = t_load_done - t_start

        lock_path: Path | None = None
        try:
            lock_path = acquire_output_lock(
                out_dir,
                {
                    "firstFrame": first_frame,
                    "endExclusive": end_exclusive,
                    "renderKey": render_key,
                },
            )
        except RuntimeError as lock_err:
            print(str(lock_err), file=sys.stderr, flush=True)
            return 4

        try:
            meta_path = out_dir / ".pi3d_frames_meta.json"
            frames_meta: dict[str, dict] = {}
            if meta_path.is_file():
                try:
                    loaded_meta = json.loads(meta_path.read_text(encoding="utf-8"))
                    if isinstance(loaded_meta, dict):
                        frames_meta = loaded_meta
                except Exception:
                    frames_meta = {}

            total = len(frames_to_render)
            rendered_paths: list[Path] = []
            verified_entries: list[dict] = []
            frame_durations: list[float] = []
            rendered_count = 0
            resumed_count = 0
            resume = args.resume == "1"
            sm_cfg = (scene_doc.get("render") or {}).get("stopMotion") or {}
            sm_enabled = bool(sm_cfg.get("enabled"))
            sm_step = max(1, min(4, int(sm_cfg.get("stepFrames", 2)))) if sm_enabled else 1
            last_step_bucket = -1
            last_rendered_step_file: Path | None = None

            # Optional probe-only subset (first, middle, last) for fast budget estimation
            probe_indices: set[int] | None = None
            if args.probe_only == "1" and total > 3:
                probe_indices = {0, total // 2, total - 1}

            for idx, entry in enumerate(frames_to_render):
                if probe_indices is not None and idx not in probe_indices:
                    continue
                global_frame = first_frame + idx
                frame_num = global_frame + 1
                frame_name = f"frame_{frame_num:06d}.png" if frame_num >= 10000 else f"frame_{frame_num:04d}.png"
                frame_file = out_dir / frame_name

                # Content-verified resume check (never trusts stale or truncated files)
                if resume and frame_file.is_file():
                    ok_png, f_bytes, f_sha = verify_png_file(frame_file, width, height)
                    meta_entry = frames_meta.get(str(global_frame))
                    key_matches = (
                        not render_key
                        or (
                            isinstance(meta_entry, dict)
                            and meta_entry.get("renderKey") == render_key
                            and meta_entry.get("sha256") == f_sha
                            and int(meta_entry.get("bytes") or 0) == f_bytes
                            and int(meta_entry.get("width") or 0) == width
                            and int(meta_entry.get("height") or 0) == height
                        )
                    )
                    if ok_png and key_matches:
                        rendered_paths.append(frame_file)
                        rec = {"frame": global_frame, "path": frame_name, "bytes": f_bytes, "sha256": f_sha}
                        verified_entries.append(rec)
                        resumed_count += 1
                        print(f"PI3D_FRAME_VERIFIED {json.dumps(rec)}", flush=True)
                        pct = int(round(((idx + 1) / total) * 100))
                        log_progress(f"frame {idx + 1}/{total} ({pct}%) [resumed]")
                        continue

                t_frame_start = time.monotonic()
                # Global frame-aligned stopMotion step bucket (chunk-boundary safe)
                step_bucket = global_frame // sm_step
                part_file = out_dir / f".{frame_name}.part.{os.getpid()}.png"
                if (
                    sm_enabled
                    and sm_step > 1
                    and step_bucket == last_step_bucket
                    and last_rendered_step_file is not None
                    and last_rendered_step_file.is_file()
                ):
                    shutil.copy2(last_rendered_step_file, part_file)
                    os.replace(part_file, frame_file)
                    ok_png, f_bytes, f_sha = verify_png_file(frame_file, width, height)
                    if not ok_png:
                        raise RuntimeError(f"Failed PNG verification after held-frame copy for frame {global_frame}")
                    rendered_paths.append(frame_file)
                    rec = {"frame": global_frame, "path": frame_name, "bytes": f_bytes, "sha256": f_sha}
                    verified_entries.append(rec)
                    frames_meta[str(global_frame)] = {**rec, "width": width, "height": height, "renderKey": render_key}
                    rendered_count += 1
                    frame_durations.append(time.monotonic() - t_frame_start)
                    print(f"PI3D_FRAME_VERIFIED {json.dumps(rec)}", flush=True)
                    pct = int(round(((idx + 1) / total) * 100))
                    log_progress(f"frame {idx + 1}/{total} ({pct}%) [held]")
                    continue

                bucket_local_idx = (step_bucket * sm_step) - first_frame
                if sm_enabled and sm_step > 1 and 0 <= bucket_local_idx < total:
                    step_entry = frames_to_render[bucket_local_idx]
                else:
                    step_entry = entry
                if sm_enabled:
                    apply_stop_motion_boil(step_bucket, sm_cfg)
                apply_evaluated_frame(
                    step_entry,
                    scene_doc,
                    cam_obj,
                    obj_map,
                    glb_children_map,
                    glb_subnode_rest,
                    glb_actions_map,
                    glb_action_targets,
                    light_map,
                )
                wind_inst, sim_digests = apply_simulation_frame(sim_runtime, global_frame, scene_doc, obj_map)
                cam_state = (step_entry.get("frame") or {}).get("camera") or scene_doc.get("camera") or {}
                if inst_runtime.get("groups"):
                    inst_stats = update_instance_groups_for_frame(
                        inst_runtime,
                        cam_state.get("position") or [0.0, 2.5, 6.0],
                        float(cam_state.get("fov", 42.0)),
                        wind_inst,
                    )
                    print(f"PI3D_INSTANCING_STATS {json.dumps(inst_stats)}", flush=True)
                if sim_digests:
                    print(f"PI3D_SIM_DIGEST {global_frame} {json.dumps(sim_digests)}", flush=True)
                bpy.context.scene.render.filepath = str(part_file)
                try:
                    bpy.ops.render.render(write_still=True)
                    ok_png, f_bytes, f_sha = verify_png_file(part_file, width, height)
                    if not ok_png:
                        raise RuntimeError(f"Rendered PNG failed decode/dimension verification for frame {global_frame}")
                    os.replace(part_file, frame_file)
                finally:
                    if part_file.exists():
                        try:
                            part_file.unlink()
                        except Exception:
                            pass

                rendered_paths.append(frame_file)
                rec = {"frame": global_frame, "path": frame_name, "bytes": f_bytes, "sha256": f_sha}
                verified_entries.append(rec)
                frames_meta[str(global_frame)] = {**rec, "width": width, "height": height, "renderKey": render_key}
                atomic_write_json(meta_path, frames_meta)
                rendered_count += 1
                frame_durations.append(time.monotonic() - t_frame_start)
                last_step_bucket = step_bucket
                last_rendered_step_file = frame_file
                print(f"PI3D_FRAME_VERIFIED {json.dumps(rec)}", flush=True)
                pct = int(round(((idx + 1) / total) * 100))
                log_progress(f"frame {idx + 1}/{total} ({pct}%)")

            stats = collect_process_stats(out_dir, load_sec, frame_durations, rendered_count, resumed_count)
            print(f"PI3D_STATS {json.dumps(stats)}", flush=True)

            if rendered_paths:
                first_rel = rendered_paths[0].relative_to(workspace_root).as_posix()
                print(f"PI3D_OUTPUT_IMAGE {first_rel}", flush=True)
                if len(rendered_paths) > 1:
                    last_rel = rendered_paths[-1].relative_to(workspace_root).as_posix()
                    print(f"PI3D_OUTPUT_IMAGE {last_rel}", flush=True)

            # Write verified per-chunk frame index JSON for parent orchestrator consumption
            if args.output_mode == "frames" or use_frame_range or chunk_doc is not None:
                chunk_idx_path = out_dir / f"_chunk_{first_frame}_{end_exclusive}.index.json"
                chunk_idx_doc = {
                    "schema": "pi-frame-sequence-index/v1",
                    "firstFrame": first_frame,
                    "endExclusive": end_exclusive,
                    "frames": verified_entries,
                }
                atomic_write_json(chunk_idx_path, chunk_idx_doc)
                rel_chunk_idx = chunk_idx_path.relative_to(workspace_root).as_posix()
                print(f"PI3D_CHUNK_INDEX {rel_chunk_idx}", flush=True)
                print(f"PI3D_OUTPUT_FILE {rel_chunk_idx}", flush=True)

                # Optional standalone complete manifest emission when --manifest-output is passed
                if args.manifest_output and probe_indices is None and len(verified_entries) == (end_exclusive - first_frame):
                    manifest_out = resolve_jailed_output(workspace_root, args.manifest_output)
                    frames_json_path = manifest_out.parent / "frames.json"
                    _, idx_sha = atomic_write_json(frames_json_path, chunk_idx_doc)
                    tm_val = ((scene_doc.get("environment") or {}).get("toneMapping") or "aces").lower()
                    vt_label = "Standard" if tm_val == "none" else ("Khronos PBR Neutral" if tm_val == "neutral" else "AgX")
                    eff_render_key = render_key or hashlib.sha256(
                        f"{first_frame}:{end_exclusive}:{fps}:{width}x{height}:{idx_sha}".encode("utf-8")
                    ).hexdigest()
                    manifest_doc = {
                        "schema": "pi-frame-sequence/v1",
                        "shotId": re.sub(r"[^A-Za-z0-9._-]+", "-", str(scene_doc.get("title") or "shot-01")).strip("-") or "shot-01",
                        "state": "complete",
                        "fps": fps,
                        "firstFrame": first_frame,
                        "endExclusive": end_exclusive,
                        "width": width,
                        "height": height,
                        "format": "png-rgba8" if args.transparent == "1" else "png-rgb8",
                        "colorSpace": "srgb",
                        "viewTransform": vt_label,
                        "renderKey": eff_render_key,
                        "framesIndex": "frames.json",
                        "indexSha256": idx_sha,
                    }
                    atomic_write_json(manifest_out, manifest_doc)
                    rel_manifest = manifest_out.relative_to(workspace_root).as_posix()
                    print(f"PI3D_OUTPUT_FILE {rel_manifest}", flush=True)

            # Optional MP4 muxing via system ffmpeg (skipped when --output-mode frames)
            if args.mp4_output and args.output_mode != "frames":
                mp4_path = resolve_jailed_output(workspace_root, args.mp4_output)
                mp4_path.parent.mkdir(parents=True, exist_ok=True)
                ffmpeg_bin = shutil.which("ffmpeg")
                if ffmpeg_bin:
                    cmd = [
                        ffmpeg_bin,
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-y",
                        "-framerate",
                        str(fps),
                        "-i",
                        str(out_dir / "frame_%04d.png"),
                        "-c:v",
                        "libx264",
                        "-pix_fmt",
                        "yuv420p",
                        "-crf",
                        "18",
                        "-movflags",
                        "+faststart",
                        str(mp4_path),
                    ]
                    proc = subprocess.run(cmd, capture_output=True, text=True)
                    if proc.returncode != 0:
                        print(f"ffmpeg mux failed: {proc.stderr}", file=sys.stderr, flush=True)
                        return 3
                    rel_mp4 = mp4_path.relative_to(workspace_root).as_posix()
                    print(f"PI3D_OUTPUT_FILE {rel_mp4}", flush=True)
                else:
                    print("ffmpeg not found on PATH; PNG sequence preserved without MP4 mux.", file=sys.stderr, flush=True)

            return 0
        finally:
            release_output_lock(lock_path)
    finally:
        shutil.rmtree(temp_dir, ignore_errors=True)
        if (
            args.cleanup_scene == "1"
            and scene_path.name.startswith("_pi3d_render_job_")
            and scene_path.suffix == ".json"
        ):
            try:
                scene_path.relative_to(workspace_root)
                scene_path.unlink(missing_ok=True)
            except Exception:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
