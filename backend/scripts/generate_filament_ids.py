#!/usr/bin/env python3
"""Regenerate the Bambu filament id table from Bambu Studio's own profiles (#10307).

The printer names the filament a hotend last ran, and an AMS tray's spool, by a Bambu
Studio ``filament_id`` (``GFA00``). Each system profile in
``resources/profiles/BBL/filament/*.json`` that declares one is a row: its ``name`` less
the `` @base`` suffix, and its ``filament_type`` resolved through its ``inherits`` chain.
Nothing here is typed in by hand.

It writes one JSON file, then a byte copy of it for Go core (which embeds its own package's
files only); ``tools/go/core/internal/filamentids`` tests that the two stay equal.

Usage::

    uv run python scripts/generate_filament_ids.py          # the Dockerfile's pinned tag
    uv run python scripts/generate_filament_ids.py <path>   # a local checkout

``<path>`` may be a BambuStudio checkout at that tag or the ``resources/profiles/BBL``
directory inside one; the file names the pinned tag as its source either way.
"""

from __future__ import annotations

import io
import json
import re
import sys
import tarfile
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
OUTPUT = ROOT / "backend" / "scadbuddy" / "bambuddy" / "filament_ids.json"
GO_COPY = ROOT / "tools" / "go" / "core" / "internal" / "filamentids" / "filament_ids.json"
FILAMENT_DIR = "resources/profiles/BBL/filament/"


def pinned_version() -> str:
    """The Dockerfile's ``BAMBU_STUDIO_VERSION``: the slicer the image ships."""
    text = (ROOT / "Dockerfile").read_text(encoding="utf-8")
    found = re.search(r"^ARG BAMBU_STUDIO_VERSION=(\S+)$", text, re.MULTILINE)
    if found is None:
        raise SystemExit("the Dockerfile names no BAMBU_STUDIO_VERSION")
    return found.group(1)


def read_tag(version: str) -> dict[str, dict[str, Any]]:
    url = f"https://codeload.github.com/bambulab/BambuStudio/tar.gz/refs/tags/v{version}"
    with urllib.request.urlopen(url) as response:
        data = response.read()
    profiles: dict[str, dict[str, Any]] = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for member in archive:
            _, _, rest = member.name.partition("/")
            if member.isfile() and rest.startswith(FILAMENT_DIR) and rest.endswith(".json"):
                handle = archive.extractfile(member)
                if handle is not None:
                    profiles[Path(rest).stem] = json.load(handle)
    return profiles


def read_dir(path: Path) -> dict[str, dict[str, Any]]:
    directory = path / FILAMENT_DIR if (path / FILAMENT_DIR).is_dir() else path / "filament"
    if not directory.is_dir():
        raise SystemExit(f"no filament profiles under {path}")
    profiles = {
        file.stem: json.loads(file.read_text(encoding="utf-8"))
        for file in sorted(directory.glob("*.json"))
    }
    return profiles


def resolved(profiles: dict[str, dict[str, Any]], name: str, key: str) -> Any:
    """``key`` of the profile ``name``, or of the first profile up its ``inherits`` chain
    that sets it."""
    by_name = {profile.get("name", stem): profile for stem, profile in profiles.items()}
    seen: set[str] = set()
    while name and name not in seen:
        seen.add(name)
        profile = by_name.get(name)
        if profile is None:
            return None
        if key in profile:
            return profile[key]
        name = str(profile.get("inherits") or "")
    return None


def table(profiles: dict[str, dict[str, Any]]) -> dict[str, dict[str, str]]:
    rows: dict[str, dict[str, str]] = {}
    for stem, profile in sorted(profiles.items()):
        filament_id = profile.get("filament_id")
        if profile.get("from") != "system" or not isinstance(filament_id, str) or not filament_id:
            continue
        name = str(profile.get("name", stem)).removesuffix(" @base")
        kind = resolved(profiles, str(profile.get("name", stem)), "filament_type")
        material = kind[0] if isinstance(kind, list) and kind else kind
        if not isinstance(material, str) or not material:
            raise SystemExit(f"{name} has no filament_type")
        if filament_id in rows and rows[filament_id]["name"] != name:
            raise SystemExit(f"{filament_id} names both {rows[filament_id]['name']} and {name}")
        rows[filament_id] = {"name": name, "material": material}
    return dict(sorted(rows.items()))


def main() -> None:
    version = pinned_version()
    profiles = read_dir(Path(sys.argv[1])) if len(sys.argv) > 1 else read_tag(version)
    document = {
        "source": f"bambulab/BambuStudio v{version} {FILAMENT_DIR}*.json",
        "generator": "backend/scripts/generate_filament_ids.py",
        "filament_ids": table(profiles),
    }
    text = json.dumps(document, indent=2, ensure_ascii=False) + "\n"
    for path in (OUTPUT, GO_COPY):
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    print(f"wrote {len(document['filament_ids'])} ids to {OUTPUT} and {GO_COPY}")


if __name__ == "__main__":
    main()
