"""Helpers for tests that read or build a two-colour 3MF and its per-part settings."""

from __future__ import annotations

import io
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

import trimesh

from scadbuddy.render.bambu3mf import MODEL_SETTINGS_NAME, write_bambu_3mf
from scadbuddy.render.split import ColourPart


def two_colours(tmp_path: Path) -> bytes:
    base = trimesh.creation.box((40, 40, 4))
    block = trimesh.creation.box((20, 20, 6))
    block.apply_translation((0, 0, 5))
    out = tmp_path / "model.3mf"
    write_bambu_3mf(
        [ColourPart(1, "Color 1", "#FFFFFF", base), ColourPart(2, "Color 2", "#800080", block)],
        out,
        thumbnails=None,
    )
    return out.read_bytes()


def model_settings(payload: bytes) -> str:
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        return archive.read(MODEL_SETTINGS_NAME).decode()


def part_values(settings: str, key: str) -> list[tuple[int | None, list[str]]]:
    """Each printed part's slot (its ``extruder``, else its object's) and its values for
    ``key``, read with ElementTree rather than the writer's own regexes."""
    found: list[tuple[int | None, list[str]]] = []
    for obj in ET.fromstring(settings).iter("object"):
        own_metadata = obj.findall("metadata")
        own = next(
            (int(m.get("value", "")) for m in own_metadata if m.get("key") == "extruder"), None
        )
        for part in obj.iter("part"):
            if part.get("subtype", "normal_part") != "normal_part":
                continue
            metadata = part.findall("metadata")
            slot = next(
                (int(m.get("value", "")) for m in metadata if m.get("key") == "extruder"), own
            )
            found.append((slot, [m.get("value", "") for m in metadata if m.get("key") == key]))
    return found
