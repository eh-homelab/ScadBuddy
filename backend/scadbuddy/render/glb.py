from __future__ import annotations

import json
from collections.abc import Sequence
from pathlib import Path

import numpy as np
import trimesh
from pydantic import BaseModel

from scadbuddy.render.colours import stored_alpha
from scadbuddy.render.split import ColourPart, painted_pieces

# OpenSCAD is Z-up, glTF (and three.js) are Y-up.
Z_UP_TO_Y_UP = np.array(
    [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, -1.0, 0.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]
)


class BoundingBox(BaseModel):
    min: tuple[float, float, float]
    max: tuple[float, float, float]
    size: tuple[float, float, float]


#: The mesh extra holding a part's sRGB hex. ``baseColorFactor`` is linear, and
#: trimesh stores it in 8 bits, so the darks cannot be read back from it (#1319).
COLOUR_EXTRA = "scadbuddy_colour"
#: The mesh extra holding a translucent part's alpha byte (`ColourPart.alpha`), only
#: below 255. The material stays opaque: the viewer reads this one value
#: (`frontend/src/lib/glbColor.ts` `designOpacityOf`), as the covers do.
ALPHA_EXTRA = "scadbuddy_alpha"
#: The mesh extra holding the file's filament slot a part prints in, from 0
#: (`ColourPart.slot`), only when it is known: a file listing's page sets each mesh's
#: colour from the customer's pick for that slot (#6710 §8.2). A render's GLB has none.
SLOT_EXTRA = "scadbuddy_slot"


def _srgb_to_linear(channel: float) -> float:
    return channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4


def _linear_rgba(colour: str) -> list[float]:
    """``colour``, an sRGB hex, as the linear factor glTF's ``baseColorFactor`` is."""
    value = colour.lstrip("#")
    return [_srgb_to_linear(int(value[i : i + 2], 16) / 255) for i in (0, 2, 4)] + [1.0]


def bounding_box(parts: Sequence[ColourPart]) -> BoundingBox:
    """The box of the parts that print: a negative part is cut out, never placed."""
    printed = [part for part in parts if not part.negative] or list(parts)
    bounds = np.array([part.mesh.bounds for part in printed])
    low = bounds[:, 0, :].min(axis=0)
    high = bounds[:, 1, :].max(axis=0)
    return BoundingBox(
        min=(float(low[0]), float(low[1]), float(low[2])),
        max=(float(high[0]), float(high[1]), float(high[2])),
        size=(float(high[0] - low[0]), float(high[1] - low[1]), float(high[2] - low[2])),
    )


def footprint_box(parts: Sequence[ColourPart]) -> BoundingBox:
    """The box Arrange packs and places an object by: :func:`bounding_box`'s, widened
    in X and Y to its negative parts' reach. An arranged plate is one object to the
    slicer, which cuts a negative part out of all of it, so no neighbour may sit where
    a negative part reaches (#1863). Z stays the printed parts': the object sits on the
    plate by what prints."""
    box = bounding_box(parts)
    cuts = [part.mesh.bounds for part in parts if part.negative]
    if not cuts:
        return box
    low = np.minimum(np.array(box.min[:2]), np.min([c[0][:2] for c in cuts], axis=0))
    high = np.maximum(np.array(box.max[:2]), np.max([c[1][:2] for c in cuts], axis=0))
    return BoundingBox(
        min=(float(low[0]), float(low[1]), box.min[2]),
        max=(float(high[0]), float(high[1]), box.max[2]),
        size=(float(high[0] - low[0]), float(high[1] - low[1]), box.size[2]),
    )


def write_glb(parts: Sequence[ColourPart], out_path: Path) -> BoundingBox:
    # A negative part is cut out by the slicer: the preview shows what prints, painting
    # included: one mesh per colour a painted part prints in (#3956).
    parts = painted_pieces([part for part in parts if not part.negative])
    if not parts:
        raise ValueError("a GLB needs at least one colour part")
    scene = trimesh.Scene()
    for part in parts:
        mesh = part.mesh.copy()
        mesh.apply_transform(Z_UP_TO_Y_UP)
        mesh.metadata[COLOUR_EXTRA] = part.colour
        if part.alpha < 255:
            mesh.metadata[ALPHA_EXTRA] = part.alpha
        if part.slot is not None:
            mesh.metadata[SLOT_EXTRA] = part.slot
        mesh.visual = trimesh.visual.TextureVisuals(
            material=trimesh.visual.material.PBRMaterial(
                name=part.name,
                baseColorFactor=_linear_rgba(part.colour),
                metallicFactor=0.0,
                roughnessFactor=0.8,
            )
        )
        scene.add_geometry(mesh, geom_name=part.name)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(scene.export(file_type="glb", include_normals=False))
    return bounding_box(parts)


def _colour_of(mesh: trimesh.Trimesh) -> str:
    colour = mesh.metadata.get(COLOUR_EXTRA)
    if isinstance(colour, str):
        return colour
    # A preview from before #1319, which wrote the sRGB bytes as the factor.
    material = getattr(mesh.visual, "material", None)
    factor = getattr(material, "baseColorFactor", None)
    if factor is None:
        return "#FFFFFF"
    rgb = np.asarray(factor).ravel()[:3]
    if rgb.dtype.kind == "f" and float(rgb.max(initial=0.0)) <= 1.0:
        rgb = np.rint(rgb * 255)
    return "#" + "".join(f"{int(channel):02X}" for channel in rgb)


#: glTF's primitive mode for a triangle list, the mode a primitive with none has.
_TRIANGLES = 4


def glb_triangles(path: Path) -> int:
    """How many triangles the meshes of the GLB at ``path`` hold, from its JSON chunk
    alone: what a read budget compares before trimesh loads the buffers. Each mesh is
    counted once, however many nodes place it."""
    with path.open("rb") as file:
        header = file.read(20)
        if len(header) < 20 or header[:4] != b"glTF" or header[16:20] != b"JSON":
            raise ValueError(f"{path.name} is not a GLB")
        document = json.loads(file.read(int.from_bytes(header[12:16], "little")))
    accessors = document.get("accessors", [])
    count = 0
    for mesh in document.get("meshes", []):
        for primitive in mesh.get("primitives", []):
            if primitive.get("mode", _TRIANGLES) != _TRIANGLES:
                continue
            index = primitive.get("indices", primitive.get("attributes", {}).get("POSITION"))
            if index is not None:
                count += int(accessors[index]["count"]) // 3
    return count


def read_glb(path: Path) -> list[ColourPart]:
    """The parts a preview written by :func:`write_glb` holds, back in OpenSCAD's
    Z-up millimetres: what a job or a saved output can be re-drawn from without
    another OpenSCAD run. Watertightness is not what the preview is for; the
    parts' meshes are only good for drawing."""
    scene = trimesh.load(path, file_type="glb", force="scene")
    if not isinstance(scene, trimesh.Scene):  # `force="scene"` promises one
        raise ValueError(f"{path.name} is not a glTF scene")
    y_up_to_z_up = np.linalg.inv(Z_UP_TO_Y_UP)
    parts: list[ColourPart] = []
    for index, node in enumerate(scene.graph.nodes_geometry, start=1):
        transform, geometry_name = scene.graph[node]
        geometry = scene.geometry[geometry_name]
        if not isinstance(geometry, trimesh.Trimesh) or len(geometry.faces) == 0:
            continue
        mesh = geometry.copy()
        mesh.apply_transform(y_up_to_z_up @ transform)
        parts.append(
            ColourPart(
                index,
                str(geometry_name),
                _colour_of(geometry),
                mesh,
                alpha=stored_alpha(geometry.metadata.get(ALPHA_EXTRA)),
            )
        )
    return parts
