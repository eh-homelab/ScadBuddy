"""The plate document (#6275): read from a 3MF, written back as one, kept in the blob
store for an output or a library file."""

from __future__ import annotations

import hashlib
import io
import json
import os
import zipfile
from collections.abc import AsyncIterator, Iterator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, cast
from xml.etree import ElementTree as ET

import pytest
from temporalio.exceptions import ApplicationError

from scadbuddy.library.outputs import OutputNotFoundError, OutputStore, RoleRead
from scadbuddy.library.plate_documents import (
    OUTPUT_HAS_NO_MODEL,
    OUTPUT_NOT_FOUND,
    STORE_NOT_CONFIGURED,
    UNREADABLE_3MF,
    MakeInput,
    document_key,
    keep_document,
    make_document,
)
from scadbuddy.print_library.native import _read_upload
from scadbuddy.render.bambu3mf import PlateParts, plates_of, write_plates_3mf
from scadbuddy.render.plate_document import (
    DocGroup,
    PlateDocument,
    ProjectSettings,
    read_document,
    read_mesh,
    write_3mf,
)
from scadbuddy.render.split import ColourPart
from scadbuddy.store.content import ContentStore
from tests.support.fixtures import CANDIDATES, LFS_POINTER
from tests.support.plate_document_fixtures import (
    NAMES,
    arrange_output,
    bambu_project,
    box,
    build,
    declared_objects,
)
from tests.support.store import local_content, store_pool

CORE = "{http://schemas.microsoft.com/3dmanufacturing/core/2015/02}"


def _written(doc: PlateDocument, meshes: dict[str, bytes], **project: Any) -> bytes:
    out = io.BytesIO()
    write_3mf(doc, out, meshes=meshes, project=ProjectSettings(**project))
    return out.getvalue()


def _build_ids(payload: bytes) -> list[str]:
    """The ``scadbuddy_id`` of each ``<build>`` item's object, in build order."""
    with zipfile.ZipFile(io.BytesIO(payload)) as archive:
        root = ET.fromstring(archive.read("3D/3dmodel.model"))
        config = ET.fromstring(archive.read("Metadata/model_settings.config"))
    ids = {
        obj.get("id"): next(
            m.get("value") for m in obj.findall("metadata") if m.get("key") == "scadbuddy_id"
        )
        for obj in config.findall("object")
    }
    return [str(ids[item.get("objectid")]) for item in root.iter(f"{CORE}item")]


def test_an_output_reads_with_ids_in_build_order() -> None:
    doc = read_document(declared_objects()).document
    assert [plate.id for plate in doc.plates] == ["pl1"]
    assert doc.plates[0].objects == ["o1", "o2"]
    assert doc.objects["o1"].parts == ["o1.p1", "o1.p2"]
    assert doc.objects["o2"].parts == ["o2.p1"]
    assert [doc.parts[p].slot for p in ("o1.p1", "o1.p2", "o2.p1")] == [1, 2, 2]
    assert {part.volume_type for part in doc.parts.values()} == {"part"}
    assert doc.filaments == ["#FF0000", "#00FF00"]
    assert doc.process_overrides == {}


def test_each_slot_is_the_output_colour_of_its_place(tmp_path: Path) -> None:
    """Slot N's filament is the output's colour N, used or not: the print page draws a
    document's slot N in the colour the print gave design colour N (#6277)."""
    colours = ["#2850E0", "#FF0000", "#00FF00"]
    plate = PlateParts(
        (
            ColourPart(1, "red", colours[1], box(10, 10, 10)),
            ColourPart(2, "green", colours[2], box(8, 8, 8, at=(20, 0, 0))),
        ),
        (2, 3),
    )
    path = tmp_path / "out.3mf"
    write_plates_3mf([plate], colours, path, thumbnails=None)
    doc = read_document(path.read_bytes()).document
    assert doc.filaments == colours
    assert sorted(part.slot for part in doc.parts.values()) == [2, 3]


def test_an_arrange_output_keeps_each_plate_and_its_named_objects() -> None:
    doc = read_document(arrange_output()).document
    assert [plate.objects for plate in doc.plates] == [["o1", "o2"], ["o3"]]
    assert [doc.objects[o].name for o in ("o1", "o2", "o3")] == ["Coaster 1", "Coaster 2", "Sign"]
    assert [doc.parts[p].slot for p in doc.objects["o3"].parts] == [1, 2]


def test_each_mesh_is_a_blob_the_document_points_at() -> None:
    read = read_document(declared_objects())
    for part in read.document.parts.values():
        assert part.mesh.mediaType == "model/3mf"
        data = read.meshes[part.mesh.name]
        assert part.mesh.name == "plate_mesh-" + hashlib.sha256(data).hexdigest()
        mesh, paint = read_mesh(data)
        assert len(mesh.faces) == 12 and paint is None
    # No bytes inside the document.
    assert len(read.document.model_dump_json()) < 8000


def test_read_write_read_keeps_ids_transforms_slots_volume_types_and_settings() -> None:
    read = read_document(declared_objects())
    doc = read.document.model_copy(deep=True)
    doc.objects["o1"].transform = [0, 1, 0, -1, 0, 0, 0, 0, 1, 40.5, 60.25, 0]
    doc.objects["o1"].settings = {"wall_loops": "3"}
    doc.objects["o1"].group = "g1"
    doc.objects["o2"].group = "g1"
    doc.groups = {"g1": DocGroup(id="g1", name="Pair", objects=["o1", "o2"])}
    doc.parts["o1.p2"].transform = [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1.5]
    doc.parts["o1.p2"].settings = {"sparse_infill_density": "40%"}
    doc.parts["o2.p1"].volume_type = "modifier"
    doc.parts["o2.p1"].slot = 1
    doc.plates[0].name = "Main"
    doc.plates[0].settings = {"bed_type": "cool_plate"}
    doc.process_overrides = {"layer_height": "0.16"}

    again = read_document(_written(doc, read.meshes))

    assert again.document == doc
    assert set(again.meshes) == set(read.meshes)


def test_a_document_written_twice_is_the_same_file() -> None:
    read = read_document(arrange_output())
    once = _written(read.document, read.meshes)
    assert read_document(once).document == read.document
    assert _written(read_document(once).document, read.meshes) == once


def _with_empty_second_plate(payload: bytes) -> bytes:
    """``payload`` with an empty plate 2 put before its plate 2, which becomes plate 3."""
    source = zipfile.ZipFile(io.BytesIO(payload))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        for info in source.infolist():
            data = source.read(info.filename)
            if info.filename == "Metadata/model_settings.config":
                text = data.decode()
                second = ' <plate>\n  <metadata key="plater_id" value="2"/>'
                assert text.count(second) == 1
                text = text.replace(
                    second,
                    ' <plate>\n  <metadata key="plater_id" value="2"/>\n'
                    '  <metadata key="plater_name" value="Spare"/>\n </plate>\n'
                    + second.replace('value="2"', 'value="3"'),
                )
                data = text.encode()
            archive.writestr(info, data)
    return out.getvalue()


def test_an_empty_plate_is_left_out_and_the_document_writes_back() -> None:
    payload = _with_empty_second_plate(arrange_output())
    read = read_document(payload)
    doc = read.document
    assert [plate.id for plate in doc.plates] == ["pl1", "pl3"]
    assert [plate.objects for plate in doc.plates] == [["o1", "o2"], ["o3"]]
    # #10796: each plate keeps its index in the file, as the library lists the file's plates.
    assert [plate.index for plate in doc.plates] == [1, 3]
    assert [entry.index for entry in plates_of(io.BytesIO(payload))] == [1, 2, 3]
    # The writer numbers the plates it writes in order, so the written file's are 1 and 2.
    again = read_document(_written(doc, read.meshes)).document
    assert [plate.index for plate in again.plates] == [1, 2]
    renumbered = [plate.model_copy(update={"index": at}) for at, plate in enumerate(doc.plates, 1)]
    assert again == doc.model_copy(update={"plates": renumbered})


@pytest.mark.parametrize("payload", [arrange_output, bambu_project], ids=["arrange", "bambu"])
def test_the_library_lists_a_files_plates_in_the_documents_order(payload: Any) -> None:
    """The library drawer opens the document's plate at the place the library lists it
    (`frontend/src/components/library/LibraryFileDetails.tsx`, #10793)."""
    data = payload()
    listed, _ = _read_upload(io.BytesIO(data))
    doc = read_document(data).document
    assert [f"pl{plate.index}" for plate in listed] == [plate.id for plate in doc.plates]


def test_a_bambu_project_keeps_its_modifier_and_both_instances() -> None:
    read = read_document(bambu_project())
    doc = read.document
    assert [plate.objects for plate in doc.plates] == [["o1"], ["o2"]]
    assert doc.plates[0].name == "Left" and doc.plates[1].name is None
    assert doc.plates[0].settings == {"bed_type": "textured_plate"}
    for object_id in ("o1", "o2"):
        obj = doc.objects[object_id]
        assert obj.name == "Bracket"
        assert obj.settings == {"wall_loops": "4"}
        body, modifier = (doc.parts[p] for p in obj.parts)
        assert (body.name, body.volume_type, body.slot) == ("Bracket body", "part", 1)
        assert body.settings == {}
        assert (modifier.name, modifier.volume_type, modifier.slot) == ("Infill box", "modifier", 2)
        assert modifier.settings == {"sparse_infill_density": "60%"}
        assert modifier.transform == [0, 1, 0, -1, 0, 0, 0, 0, 1, 2, 3, 1]
        assert body.mesh != modifier.mesh
    assert doc.objects["o1"].transform == [1, 0, 0, 0, 1, 0, 0, 0, 1, 60, 70, 5]
    assert doc.objects["o2"].transform == [0, 1, 0, -1, 0, 0, 0, 0, 1, 200, 120, 5]
    assert doc.parts["o1.p1"].mesh == doc.parts["o2.p1"].mesh
    assert doc.filaments == ["#F2754E", "#2850E0"]
    # Another slicer's process is the file's base, not ScadBuddy's overrides.
    assert doc.process_overrides == {}

    written = _written(doc, read.meshes, base=read.project)
    again = read_document(written)
    assert again.document == doc
    with zipfile.ZipFile(io.BytesIO(written)) as archive:
        project = json.loads(archive.read("Metadata/project_settings.config"))
        config = archive.read("Metadata/model_settings.config").decode()
    assert project["print_settings_id"] == "0.20mm Standard @BBL H2C"
    assert project["layer_height"] == "0.2"
    assert project["filament_colour"] == ["#F2754E", "#2850E0"]
    assert 'subtype="modifier_part"' in config
    assert "source_file" not in config


def test_the_build_follows_the_documents_object_order() -> None:
    read = read_document(declared_objects())
    doc = read.document.model_copy(deep=True)
    doc.plates[0].objects = ["o2", "o1"]
    written = _written(doc, read.meshes)
    assert _build_ids(written) == ["o2", "o1"]
    assert read_document(written).document.plates[0].objects == ["o2", "o1"]


def test_an_objects_id_stays_when_another_is_removed() -> None:
    read = read_document(arrange_output())
    doc = read.document.model_copy(deep=True)
    doc.plates[0].objects.remove("o1")
    del doc.objects["o1"]
    for part_id in read.document.objects["o1"].parts:
        del doc.parts[part_id]
    again = read_document(_written(doc, read.meshes)).document
    assert [plate.objects for plate in again.plates] == [["o2"], ["o3"]]
    assert again.objects["o3"].parts == ["o3.p1", "o3.p2"]


def test_a_new_object_takes_a_free_id() -> None:
    read = read_document(arrange_output())
    doc = read.document.model_copy(deep=True)
    copy = doc.objects["o2"].model_copy(deep=True, update={"id": "o9"})
    copy.parts = []
    doc.objects["o9"] = copy
    for part_id in doc.objects["o2"].parts:
        part = doc.parts[part_id].model_copy(update={"id": "o9." + part_id.split(".")[1]})
        doc.parts[part.id] = part
        copy.parts.append(part.id)
    doc.plates[1].objects.append("o9")
    again = read_document(_written(doc, read.meshes)).document
    assert again.plates[1].objects == ["o3", "o9"]
    assert again.objects["o9"].parts == ["o9.p1"]


@pytest.mark.parametrize(
    ("change", "message"),
    [
        (lambda doc: doc.plates[0].objects.pop(), "not both on a plate"),
        (lambda doc: doc.plates[0].objects.append("o1"), "placed twice"),
        (lambda doc: doc.objects["o1"].parts.append("o1.p7"), "which is not there"),
        (lambda doc: setattr(doc.parts["o1.p1"], "slot", 3), "slot 3"),
    ],
)
def test_a_document_that_cannot_be_written_is_refused(change: Any, message: str) -> None:
    read = read_document(declared_objects())
    doc = read.document.model_copy(deep=True)
    change(doc)
    with pytest.raises(ValueError, match=message):
        _written(doc, read.meshes)


def _fixture(name: str) -> bytes:
    named = os.environ.get("SCADBUDDY_TEST_FIXTURES")
    roots = (Path(named),) if named else CANDIDATES
    for root in roots:
        path = root / "plate-document" / name
        if path.is_file():
            data = path.read_bytes()
            if not data.startswith(LFS_POINTER):
                return data
    if named:
        pytest.fail(f"test-fixtures/plate-document/{name} is missing or an LFS pointer")
    pytest.skip(f"test-fixtures/plate-document/{name} is missing or an LFS pointer")


@pytest.mark.parametrize("name", NAMES)
def test_each_kept_fixture_reads_as_its_generator_writes_it(name: str) -> None:
    kept = read_document(_fixture(name))
    made = read_document(build()[name])
    assert kept.document == made.document
    assert kept.meshes == made.meshes


# The blob store: an output saved before documents gets its document on its first read.


@pytest.fixture
def content(pg_conninfo: str, tmp_path: Path) -> Iterator[ContentStore]:
    with store_pool(pg_conninfo) as pool:
        yield local_content(tmp_path / "store", pool)


@pytest.mark.requires_postgres
async def test_keep_document_makes_it_once_and_again_when_a_mesh_is_gone(
    content: ContentStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data = declared_objects()
    source = tmp_path / "model.3mf"
    source.write_bytes(data)
    sha = hashlib.sha256(data).hexdigest()

    key = await keep_document(content, sha, source)

    assert key == document_key(sha) == f"plate_document-v2-{sha}"
    stat = await content.stat(key)
    assert stat is not None and stat.ref.kind == "plate_document"
    doc = PlateDocument.model_validate_json(await content.read(stat.ref))
    assert doc == read_document(data).document
    names = {part.mesh.name for part in doc.parts.values()}
    for name in names:
        found = await content.stat(name)
        assert found is not None and found.ref.kind == "plate_mesh"

    puts: list[str] = []
    put = content.put

    async def counted(kind: Any, data: Any, **kwargs: Any) -> Any:
        puts.append(kwargs["name"])
        return await put(kind, data, **kwargs)

    monkeypatch.setattr(content, "put", counted)
    assert await keep_document(content, sha, source) == key
    assert puts == []

    gone = sorted(names)[0]
    await content.delete(gone)
    assert await keep_document(content, sha, source) == key
    assert gone in puts and key in puts
    assert await content.stat(gone) is not None


class _Outputs:
    """The part of `OutputStore` the activity reads."""

    def __init__(self, content: ContentStore, models: dict[str, Path | None]) -> None:
        self.bytes = type("Bytes", (), {"content": content})()
        self.models = models

    def get(self, output_id: str) -> object:
        if output_id not in self.models:
            raise OutputNotFoundError(output_id)
        return object()

    @asynccontextmanager
    async def _read(self, path: Path | None) -> AsyncIterator[RoleRead]:
        sha = hashlib.sha256(path.read_bytes()).hexdigest() if path is not None else None
        yield RoleRead(path, sha)

    def read_role(self, output_id: str, role: str) -> Any:
        assert role == "model"
        return self._read(self.models.get(output_id))


async def _no_native() -> None:
    return None


@pytest.mark.requires_postgres
async def test_an_older_output_gets_its_document_on_first_read(
    content: ContentStore, tmp_path: Path
) -> None:
    good = tmp_path / "good.3mf"
    good.write_bytes(arrange_output())
    broken = tmp_path / "broken.3mf"
    broken.write_bytes(b"not a zip")
    outputs = cast(OutputStore, _Outputs(content, {"a1": good, "b2": None, "c3": broken}))

    made = await make_document(MakeInput(output_id="a1"), outputs, _no_native)

    assert made.key == document_key(hashlib.sha256(good.read_bytes()).hexdigest())
    assert await content.stat(made.key) is not None
    for output_id, expected in (
        ("zz", OUTPUT_NOT_FOUND),
        ("b2", OUTPUT_HAS_NO_MODEL),
        ("c3", UNREADABLE_3MF),
    ):
        with pytest.raises(ApplicationError) as raised:
            await make_document(MakeInput(output_id=output_id), outputs, _no_native)
        assert raised.value.type == expected and raised.value.non_retryable


async def test_an_output_with_no_blob_store_is_refused_as_store_not_configured(
    tmp_path: Path,
) -> None:
    model = tmp_path / "model.3mf"
    model.write_bytes(declared_objects())
    outputs = _Outputs(cast(ContentStore, None), {"a1": model})

    with pytest.raises(ApplicationError) as raised:
        await make_document(MakeInput(output_id="a1"), cast(OutputStore, outputs), _no_native)

    assert raised.value.type == STORE_NOT_CONFIGURED and raised.value.non_retryable


def test_the_activity_takes_exactly_one_source() -> None:
    with pytest.raises(ValueError, match="exactly one"):
        MakeInput()
    with pytest.raises(ValueError, match="exactly one"):
        MakeInput(output_id="a", library_file_id=1_000_000_001)
