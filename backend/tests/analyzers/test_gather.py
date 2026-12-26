"""The analysis's inputs as gather reads them, without the app; the output's 3MF from
the blob store with a database."""

from __future__ import annotations

import hashlib
import json
import zipfile
from collections.abc import AsyncGenerator
from contextlib import AsyncExitStack
from pathlib import Path
from typing import Any

import pytest

from scadbuddy.analyzers import gather
from scadbuddy.analyzers.context import AnalysisContext, AnalysisRequest
from scadbuddy.analyzers.gather import _read_choices, _read_library_geometry, gather_context
from scadbuddy.analyzers.runner import run_checks
from scadbuddy.bambuddy.models import (
    FilamentRequirements,
    LibraryFile,
    LibraryPlates,
    NozzleChoice,
)
from scadbuddy.library.outputs import MODEL_NAME
from scadbuddy.library.settings_store import ModelPrintChoices, StoredSettings
from scadbuddy.render.bambu3mf import PROJECT_SETTINGS_NAME, write_bambu_3mf
from scadbuddy.render.split import ColourPart
from scadbuddy.store.content_models import BlobMissingError
from tests.analyzers.conftest import tee
from tests.support.output_blobs import blob_output


@pytest.mark.requires_postgres
async def test_gather_model_3mf_temp_file_lives_through_analysis(
    tmp_path: Path, pg_conninfo: str
) -> None:
    """#7256: with the 3MF only in the blob store, gather hands the analyzers its
    temporary file, which lives until the caller's stack closes."""
    async with blob_output(tmp_path, pg_conninfo) as output:
        (output.directory / MODEL_NAME).unlink()
        async with AsyncExitStack() as stack:
            context = await gather_context(
                outputs=output.store,
                settings=StoredSettings(),
                slug=output.meta.slug,
                params={},
                request=AnalysisRequest(),
                meta=output.meta,
                stack=stack,
            )
            path = context.model_3mf
            assert path is not None and path.is_file()
            assert path.parent != output.directory
            assert context.geometry is not None
            run_checks(context)
            assert path.is_file()
        assert not path.exists()


def test_a_remembered_pair_of_two_flows_is_analysed_as_one() -> None:
    """#4398 review: the analysis falls back to the remembered choices, as the dialog
    reopens on them, and so with one flow (#4272), not the pair stored before it."""
    context = AnalysisContext(slug="m", params={}, request=AnalysisRequest())
    mixed = [NozzleChoice(size="0.4", flow="high_flow"), NozzleChoice(size="0.4")]
    _read_choices(context, StoredSettings(), ModelPrintChoices(nozzles=mixed), None)
    assert context.choices is not None
    assert [nozzle.flow for nozzle in context.choices.nozzles] == ["high_flow", "high_flow"]


class NativeFile:
    """The served native library with one 3MF in it, as `LibraryReads`."""

    def __init__(self, content: bytes) -> None:
        self.content = content

    async def library_file(self, file_id: int) -> LibraryFile:
        return LibraryFile(
            id=file_id,
            filename="tee.3mf",
            file_type="3mf",
            file_hash=hashlib.sha256(self.content).hexdigest(),
        )

    async def library_plates(self, file_id: int) -> LibraryPlates:
        return LibraryPlates(file_id=file_id, plates=[])

    async def download_library_file(self, file_id: int) -> AsyncGenerator[bytes]:
        yield self.content

    async def filament_requirements(
        self, file_id: int, *, plate_id: int | None = None
    ) -> FilamentRequirements:
        return FilamentRequirements(file_id=file_id, filename="tee.3mf", plate_id=plate_id)


def _supported_tee(tmp_path: Path) -> NativeFile:
    """A T whose bar overhangs its stem, in a file whose author turned supports on."""
    plain, path = tmp_path / "plain.3mf", tmp_path / "tee.3mf"
    write_bambu_3mf([ColourPart(1, "Color 1", "#FFFFFF", tee())], plain, thumbnails=None)
    author = {
        "enable_support": "1",
        "different_settings_to_system": ["enable_support", "", ""],
        "filament_type": ["PLA"],
    }
    with zipfile.ZipFile(plain) as old, zipfile.ZipFile(path, "w") as new:
        for name in old.namelist():
            content = old.read(name)
            if name == PROJECT_SETTINGS_NAME:
                content = json.dumps({**json.loads(content), **author}).encode()
            new.writestr(name, content)
    return NativeFile(path.read_bytes())


async def _native_findings(tmp_path: Path, **request: Any) -> tuple[AnalysisContext, set[str]]:
    """What the checks report on that file, read with no Bambuddy client."""
    context = AnalysisContext(
        slug=None, params={}, request=AnalysisRequest(**request), library_file_id=1
    )
    native = _supported_tee(tmp_path)
    await _read_library_geometry(context, None, tmp_path / "cache", 1, None, None, native)
    diagnostics, _ = run_checks(context)
    return context, {finding.id for finding in diagnostics}


async def test_a_native_files_own_supports_end_its_support_findings(tmp_path: Path) -> None:
    """The author's settings (#11654) are read from the native library too, where there is
    no Bambuddy client."""
    context, found = await _native_findings(tmp_path)
    assert context.file_process == {"enable_support": "1"}
    assert "SB1003" not in found
    _, presets_alone = await _native_findings(tmp_path, file_settings=False)
    assert "SB1003" in presets_alone


@pytest.mark.parametrize(
    "error", [zipfile.BadZipFile("no"), ValueError("no"), OSError("full"), BlobMissingError("key")]
)
async def test_a_file_whose_settings_cannot_be_read_keeps_its_mesh_findings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, error: Exception
) -> None:
    async def fails(*_args: Any, **_kwargs: Any) -> None:
        raise error

    monkeypatch.setattr(gather, "library_filaments", fails)
    context, found = await _native_findings(tmp_path)
    assert context.geometry is not None
    assert "SB1003" in found
