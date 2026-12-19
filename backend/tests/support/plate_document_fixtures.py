"""The 3MFs the plate document is tested on (#6275), and the writer of their copies in
`test-fixtures/plate-document/` (Git LFS):

- ``arrange-output.3mf``: two plates as Arrange writes them, ScadBuddy's own writer.
- ``declared-objects.3mf``: one plate of a template's declared objects, the same writer.
- ``bambu-modifier-two-instances.3mf``: a Bambu Studio project, laid out as Bambu Studio
  02.08 saves one: one object of a part and a modifier, placed twice, one instance on
  each of two plates, with a process of its own.

Write the copies again with ``uv run python -m tests.support.plate_document_fixtures``
from ``backend/``.
"""

from __future__ import annotations

import io
import json
import tempfile
import zipfile
from pathlib import Path

import trimesh

from scadbuddy.render.bambu3mf import PlateParts, write_plates_3mf
from scadbuddy.render.split import ColourPart

CORE = "http://schemas.microsoft.com/3dmanufacturing/core/2015/02"
PROD = "http://schemas.microsoft.com/3dmanufacturing/production/2015/06"
NAMES = (
    "arrange-output.3mf",
    "declared-objects.3mf",
    "bambu-modifier-two-instances.3mf",
)
#: Where the copies are kept, beside `backend/`.
FIXTURE_DIR = Path(__file__).resolve().parents[3] / "test-fixtures" / "plate-document"


def box(
    x: float, y: float, z: float, at: tuple[float, float, float] = (0, 0, 0)
) -> trimesh.Trimesh:
    mesh: trimesh.Trimesh = trimesh.creation.box(extents=(x, y, z))
    mesh.apply_translation((x / 2 + at[0], y / 2 + at[1], z / 2 + at[2]))
    return mesh


def _written(plates: list[PlateParts], colours: list[str], name: str) -> bytes:
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "out.3mf"
        write_plates_3mf(plates, colours, path, thumbnails=None, model_name=name)
        return path.read_bytes()


def arrange_output() -> bytes:
    """Plate 1: two copies of a one-colour piece; plate 2: one two-colour piece."""
    red, blue = "#FF0000", "#0000FF"
    first = PlateParts(
        (
            ColourPart(0, "red", red, box(20, 20, 5)),
            ColourPart(0, "red", red, box(20, 20, 5, at=(30, 0, 0))),
        ),
        (1, 1),
        objects=(1, 2),
        names=("Coaster 1", "Coaster 2"),
    )
    second = PlateParts(
        (
            ColourPart(0, "red", red, box(30, 10, 4)),
            ColourPart(1, "blue", blue, box(30, 10, 2, at=(0, 0, 4))),
        ),
        (1, 2),
        objects=(1, 1),
        names=("Sign",),
    )
    return _written([first, second], [red, blue], "Arranged")


def declared_objects() -> bytes:
    """One plate: object 1 of two colours, object 2 of one."""
    red, green = "#FF0000", "#00FF00"
    plate = PlateParts(
        (
            ColourPart(0, "red", red, box(10, 10, 10)),
            ColourPart(1, "green", green, box(10, 10, 2, at=(0, 0, 10))),
            ColourPart(1, "green", green, box(8, 8, 8, at=(20, 0, 0))),
        ),
        (1, 2, 2),
        objects=(1, 1, 2),
    )
    return _written([plate], [red, green], "Declared")


def _mesh_xml(mesh: trimesh.Trimesh, object_id: int) -> str:
    vertices = "".join(f'<vertex x="{v[0]}" y="{v[1]}" z="{v[2]}"/>' for v in mesh.vertices)
    triangles = "".join(f'<triangle v1="{f[0]}" v2="{f[1]}" v3="{f[2]}"/>' for f in mesh.faces)
    return (
        f'<object id="{object_id}" type="model"><mesh><vertices>{vertices}</vertices>'
        f"<triangles>{triangles}</triangles></mesh></object>"
    )


def bambu_project() -> bytes:
    """Object 3: part 1 (a box, extruder 1) and part 2 (a modifier, extruder 2, with an
    infill of its own), placed twice; instance 0 on plate 1, instance 1 on plate 2."""
    body = box(20, 20, 10, at=(-10, -10, -5))
    modifier = box(10, 10, 4, at=(-5, -5, -2))
    root = (
        f'<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US"'
        f' xmlns="{CORE}" xmlns:p="{PROD}">'
        '<metadata name="Application">BambuStudio-02.08.02.61</metadata>'
        '<metadata name="BambuStudio:3mfVersion">1</metadata>'
        "<resources>"
        '<object id="3" p:UUID="00000003-61cb-4c03-9d28-80fed5dfa1dc" type="model">'
        "<components>"
        '<component p:path="/3D/Objects/object_1.model" objectid="1"'
        ' transform="1 0 0 0 1 0 0 0 1 0 0 0"/>'
        '<component p:path="/3D/Objects/object_1.model" objectid="2"'
        ' transform="0 1 0 -1 0 0 0 0 1 2 3 1"/>'
        "</components></object></resources>"
        '<build p:UUID="2c7c17d8-22b5-4d84-8835-1976022ea369">'
        '<item objectid="3" transform="1 0 0 0 1 0 0 0 1 60 70 5" printable="1"/>'
        '<item objectid="3" transform="0 1 0 -1 0 0 0 0 1 200 120 5" printable="1"/>'
        "</build></model>"
    )
    objects = (
        f'<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xmlns="{CORE}"'
        f' xmlns:p="{PROD}"><resources>{_mesh_xml(body, 1)}{_mesh_xml(modifier, 2)}'
        "</resources><build/></model>"
    )
    settings = (
        '<?xml version="1.0" encoding="UTF-8"?>\n<config>'
        '<object id="3">'
        '<metadata key="name" value="Bracket"/>'
        '<metadata key="extruder" value="1"/>'
        '<metadata key="wall_loops" value="4"/>'
        '<part id="1" subtype="normal_part">'
        '<metadata key="name" value="Bracket body"/>'
        '<metadata key="matrix" value="1 0 0 0 0 1 0 0 0 0 1 0 0 0 0 1"/>'
        '<metadata key="source_file" value="bracket.stl"/>'
        '<metadata key="source_object_id" value="0"/>'
        '<metadata key="source_volume_id" value="0"/>'
        '<metadata key="extruder" value="1"/>'
        "</part>"
        '<part id="2" subtype="modifier_part">'
        '<metadata key="name" value="Infill box"/>'
        '<metadata key="extruder" value="2"/>'
        '<metadata key="sparse_infill_density" value="60%"/>'
        "</part>"
        "</object>"
        "<plate>"
        '<metadata key="plater_id" value="1"/>'
        '<metadata key="plater_name" value="Left"/>'
        '<metadata key="locked" value="false"/>'
        '<metadata key="bed_type" value="textured_plate"/>'
        '<metadata key="thumbnail_file" value="Metadata/plate_1.png"/>'
        '<model_instance><metadata key="object_id" value="3"/>'
        '<metadata key="instance_id" value="0"/>'
        '<metadata key="identify_id" value="77"/></model_instance>'
        "</plate>"
        "<plate>"
        '<metadata key="plater_id" value="2"/>'
        '<metadata key="plater_name" value=""/>'
        '<metadata key="locked" value="false"/>'
        '<model_instance><metadata key="object_id" value="3"/>'
        '<metadata key="instance_id" value="1"/>'
        '<metadata key="identify_id" value="78"/></model_instance>'
        "</plate>"
        "</config>"
    )
    project = {
        "filament_colour": ["#F2754E", "#2850E0"],
        "filament_type": ["PLA", "PETG"],
        "print_settings_id": "0.20mm Standard @BBL H2C",
        "printer_settings_id": "Bambu Lab H2C 0.4 nozzle",
        "filament_settings_id": ["Bambu PLA Basic @BBL H2C", "Bambu PETG HF @BBL H2C"],
        "nozzle_diameter": ["0.4", "0.4"],
        "printable_height": "325",
        "layer_height": "0.2",
        "sparse_infill_density": "15%",
    }
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in (
            ("3D/3dmodel.model", root),
            ("3D/Objects/object_1.model", objects),
            ("Metadata/model_settings.config", settings),
            ("Metadata/project_settings.config", json.dumps(project, indent=4)),
        ):
            archive.writestr(zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0)), data)
    return buffer.getvalue()


def build() -> dict[str, bytes]:
    return {
        "arrange-output.3mf": arrange_output(),
        "declared-objects.3mf": declared_objects(),
        "bambu-modifier-two-instances.3mf": bambu_project(),
    }


if __name__ == "__main__":
    FIXTURE_DIR.mkdir(parents=True, exist_ok=True)
    for name, data in build().items():
        (FIXTURE_DIR / name).write_bytes(data)
        print(FIXTURE_DIR / name)
