"""A file that cannot be laid out ends a slice, a send, a quote or an export as one typed
problem that names the file's fault and is not tried again (#10311)."""

from __future__ import annotations

import io
import json
import logging
import re
import struct
import zipfile
import zlib
from collections.abc import Iterator
from pathlib import Path
from xml.etree import ElementTree as ET

import pytest

from scadbuddy.bambuddy import layout_child, send
from scadbuddy.bambuddy.errors import tried_again
from scadbuddy.bambuddy.layout_child import ChildLayouts
from scadbuddy.bambuddy.operations import PREVIEW_SLICE_WHERE
from scadbuddy.bambuddy.send import (
    LAYOUT_FAULTS,
    LAYOUT_REFUSED_PROBLEM,
    LayoutRefusedError,
    Target,
    class_name,
    laid_out_for,
    layout_refusal,
    refused_layout,
    use_layouts,
)
from scadbuddy.bambuddy.tower_check import forget_laid_out, tower_check
from scadbuddy.core.problems import ApiError
from scadbuddy.render.bambu3mf import (
    ArchiveTooLargeError,
    PaintCodeTooLongError,
    PartSettingsUnwritableError,
    TooManyTrianglesError,
)
from scadbuddy.render.geometry import NoSuchPlateError, Unreadable3MFError
from scadbuddy.render.plate import DEFAULT_PLATE, plate_for
from scadbuddy.workflows.print_activities import raised_as
from scadbuddy.workflows.print_models import FAILED
from scadbuddy.workflows.problems import (
    OPERATION_UNEXPECTED_DETAIL,
    operation_unexpected_running_detail,
    problem_of,
)
from tests.support.part_settings import two_colours

#: Each exception a layout raises, the fault it is, the status, and words its problem
#: must hold.
RAISED: list[tuple[str, Exception, str, int, str]] = [
    (
        "an unreadable 3MF",
        Unreadable3MFError("ParseError: unclosed token: line 11662, column 5"),
        "layout_unreadable",
        422,
        "cannot be read",
    ),
    (
        "malformed XML",
        ET.ParseError("unclosed token: line 14, column 5"),
        "layout_unreadable",
        422,
        "cannot be read",
    ),
    (
        "not a zip",
        zipfile.BadZipFile("File is not a zip file"),
        "layout_unreadable",
        422,
        "cannot be read",
    ),
    (
        "a damaged entry",
        zlib.error("Error -3 while decompressing data: invalid stored block lengths"),
        "layout_unreadable",
        422,
        "cannot be read",
    ),
    (
        "text that is not UTF-8",
        UnicodeDecodeError("utf-8", b"\xff", 0, 1, "invalid start byte"),
        "layout_unreadable",
        422,
        "cannot be read",
    ),
    (
        "settings that are not JSON",
        json.JSONDecodeError("Expecting value", "{", 1),
        "layout_unreadable",
        422,
        "cannot be read",
    ),
    (
        "a cut-off entry",
        EOFError("Compressed file ended before the end-of-stream marker was reached"),
        "layout_unreadable",
        422,
        "cannot be read",
    ),
    (
        "a missing entry",
        KeyError("There is no item named '3D/3dmodel.model' in the archive"),
        "layout_unreadable",
        422,
        "cannot be read",
    ),
    (
        "content a reader refuses",
        ValueError("the build item has no transform"),
        "layout_unreadable",
        422,
        "cannot be read",
    ),
    (
        "an entry past its cap",
        ArchiveTooLargeError("3D/Objects/object_1.model inflates past 512 MiB"),
        "layout_too_large",
        422,
        "too large",
    ),
    (
        "too many triangles",
        TooManyTrianglesError("the model holds more than 5000000 triangles", "triangles"),
        "layout_too_large",
        422,
        "too large",
    ),
    (
        "a paint code past its cap",
        PaintCodeTooLongError("a paint code is longer than 4096 digits"),
        "layout_too_large",
        422,
        "too large",
    ),
    (
        "a zip that needs ZIP64",
        zipfile.LargeZipFile("Filesize would require ZIP64 extensions"),
        "layout_too_large",
        422,
        "too large",
    ),
    (
        "a plate the file lacks",
        NoSuchPlateError(3, 2),
        "layout_unsupported",
        422,
        "cannot be laid out",
    ),
    (
        "part settings the file cannot take",
        PartSettingsUnwritableError("model_settings.config is not well-formed"),
        "layout_unsupported",
        422,
        "cannot be laid out",
    ),
    (
        "a layout ScadBuddy does not have",
        NotImplementedError("a build item with a component of another file"),
        "layout_unsupported",
        422,
        "cannot be laid out",
    ),
    (
        "any other exception",
        RuntimeError("the solver gave no answer"),
        "layout_failed",
        500,
        "could not lay this file out",
    ),
]

IDS = [row[0] for row in RAISED]


@pytest.fixture(autouse=True)
def _own_layouts() -> Iterator[None]:
    """Each test starts with the layouts in a thread of this process."""
    previous = use_layouts(None)
    forget_laid_out()
    yield
    use_layouts(previous)
    forget_laid_out()


def _checked(refused: ApiError, error: Exception, reason: str, code: int, words: str) -> None:
    assert isinstance(refused, LayoutRefusedError)
    assert (refused.status, refused.type) == (code, LAYOUT_REFUSED_PROBLEM)
    assert refused.extensions["reason"] == reason
    said = refused.extensions["layout_detail"]
    assert said.startswith(type(error).__qualname__)
    assert said in refused.detail
    assert words in refused.detail
    assert "not sliced or sent" in refused.detail
    assert "Bambuddy" not in refused.detail
    assert "\n" not in refused.detail
    # Not tried again: the next attempt would read the same file.
    assert not tried_again(refused)
    failure = raised_as(refused, FAILED)
    assert failure.non_retryable
    # What an operation or a run records for the activity that raised it.
    recorded = problem_of(failure, unexpected=OPERATION_UNEXPECTED_DETAIL)
    assert (recorded.status, recorded.type, recorded.detail) == (
        code,
        LAYOUT_REFUSED_PROBLEM,
        refused.detail,
    )
    assert recorded.extensions["reason"] == reason


@pytest.mark.parametrize(("error", "reason", "code", "words"), [r[1:] for r in RAISED], ids=IDS)
async def test_an_exception_of_the_layout_is_one_typed_refusal(
    error: Exception, reason: str, code: int, words: str
) -> None:
    """The send, the native copy (a preview slice, a print's plan, an order's quote) and
    the printer export all lay out through `laid_out_for`: what it raises is what each
    ends with."""

    def layout(_payload: bytes, _target: Target) -> bytes:
        raise error

    with pytest.raises(LayoutRefusedError) as raised:
        await laid_out_for(b"a file", Target(DEFAULT_PLATE), layout)

    _checked(raised.value, error, reason, code, words)
    assert raised.value.__cause__ is error


@pytest.mark.parametrize(("error", "reason", "code", "words"), [r[1:] for r in RAISED], ids=IDS)
def test_a_childs_exception_is_the_same_refusal(
    error: Exception, reason: str, code: int, words: str
) -> None:
    """The child sends its exception's class names and text (`layout_child.main`), and
    the worker makes the refusal the thread makes."""
    names = [class_name(each) for each in type(error).__mro__]

    from_child = layout_refusal(names, str(error))
    in_thread = refused_layout(error)

    _checked(from_child, error, reason, code, words)
    assert (from_child.status, from_child.detail, from_child.extensions) == (
        in_thread.status,
        in_thread.detail,
        in_thread.extensions,
    )


def _cut(payload: bytes) -> bytes:
    """``payload`` with each object's model entry cut to half its length, as the retest's
    file: the XML ends in the middle of an element."""
    out = io.BytesIO()
    with (
        zipfile.ZipFile(io.BytesIO(payload)) as source,
        zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as copy,
    ):
        for info in source.infolist():
            data = source.read(info.filename)
            if info.filename.startswith("3D/Objects/") and info.filename.endswith(".model"):
                data = data[: len(data) // 2]
            copy.writestr(info.filename, data)
    return out.getvalue()


async def test_a_file_with_cut_off_models_is_refused_as_unreadable(tmp_path: Path) -> None:
    damaged = _cut(two_colours(tmp_path))

    with pytest.raises(LayoutRefusedError) as raised:
        await laid_out_for(damaged, Target(plate_for("H2C")))

    assert raised.value.extensions["reason"] == "layout_unreadable"
    assert raised.value.status == 422
    assert "unclosed token" in raised.value.detail


async def test_a_childs_layout_of_a_file_with_cut_off_models_is_the_same_refusal(
    tmp_path: Path,
) -> None:
    """The print worker lays out in a child process (#10237): the refusal crosses as the
    thread's, once, and nothing is kept."""
    damaged = _cut(two_colours(tmp_path))
    target = Target(plate_for("H2C"))
    with pytest.raises(LayoutRefusedError) as in_thread:
        await laid_out_for(damaged, target)
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    own = ChildLayouts(directory=jobs)
    use_layouts(own)

    with pytest.raises(LayoutRefusedError) as from_child:
        await laid_out_for(damaged, target)

    assert from_child.value.detail == in_thread.value.detail
    assert from_child.value.extensions == in_thread.value.extensions
    assert own.started == 1


async def test_an_exception_no_fault_names_is_refused_once_by_the_child(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_RAISES", "the build item has no transform")
    monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    use_layouts(ChildLayouts(directory=jobs))

    with pytest.raises(LayoutRefusedError) as raised:
        await laid_out_for(two_colours(tmp_path), Target(plate_for("H2C")))

    assert raised.value.extensions == {
        "reason": "layout_unreadable",
        "layout_detail": "ValueError: the build item has no transform",
    }


async def test_a_refusal_of_the_layouts_own_passes_unchanged() -> None:
    """An `ApiError` of the layout (a plate that does not fit, a failed repair) is its
    own problem already, and an out-of-memory read stays the caller's to say."""
    own = ApiError(409, "the plate does not fit")

    def refuses(_payload: bytes, _target: Target) -> bytes:
        raise own

    def out_of_memory(_payload: bytes, _target: Target) -> bytes:
        raise MemoryError

    with pytest.raises(ApiError) as raised:
        await laid_out_for(b"a file", Target(DEFAULT_PLATE), refuses)
    assert raised.value is own
    with pytest.raises(MemoryError):
        await laid_out_for(b"a file", Target(DEFAULT_PLATE), out_of_memory)


def test_every_listed_class_is_in_the_table_of_cases() -> None:
    """`LAYOUT_FAULTS` names each class by its module and name: every entry is a class a
    case of `RAISED` raises, so a class that moves or is renamed fails here."""
    raised = {class_name(type(row[1])) for row in RAISED}

    assert set(LAYOUT_FAULTS) == raised - {class_name(RuntimeError)}


@pytest.mark.parametrize("error", [re.error("bad escape"), struct.error("unpack requires 4 bytes")])
def test_a_class_of_a_listed_name_in_another_module_is_no_fault_of_the_file(
    error: Exception,
) -> None:
    """Only zlib's ``error`` is a damaged entry: another module's class of that name is a
    failure of the layout, with its traceback in the log."""
    refused = refused_layout(error)

    assert refused.extensions["reason"] == "layout_failed"
    assert refused.status == 500


async def test_each_refusal_of_a_thread_is_logged_with_its_traceback(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A ``ValueError`` reads as the file's fault, and may be ScadBuddy's own: the log
    keeps where it was raised."""

    def reads_badly(_payload: bytes, _target: Target) -> bytes:
        raise ValueError("the build item has no transform")

    def fails(_payload: bytes, _target: Target) -> bytes:
        raise RuntimeError("the solver gave no answer")

    def damaged(_payload: bytes, _target: Target) -> bytes:
        raise Unreadable3MFError("ParseError: unclosed token")

    with caplog.at_level(logging.WARNING, logger="scadbuddy.bambuddy.send"):
        for layout in (reads_badly, damaged, fails):
            with pytest.raises(LayoutRefusedError):
                await laid_out_for(b"a file", Target(DEFAULT_PLATE), layout)

    logged = [(record.levelno, record.getMessage(), record.exc_info) for record in caplog.records]
    # A bare ValueError may be a mistake of the code, so it is an error; a class a
    # reader raises for a damaged file is a warning.
    assert [(level, said) for level, said, _ in logged] == [
        (logging.ERROR, "a layout raised and is refused as layout_unreadable"),
        (logging.WARNING, "a layout raised and is refused as layout_unreadable"),
        (logging.ERROR, "a layout raised and is refused as layout_failed"),
    ]
    for _, _, raised in logged:
        assert raised is not None and raised[2] is not None
    assert isinstance(logged[0][2][1], ValueError)  # type: ignore[index]


async def test_each_refusal_of_a_child_is_logged_at_the_threads_level(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """The print worker's child path takes the thread's rule (#10340): a bare
    ``ValueError`` may be ScadBuddy's own mistake, so it is an error; a damaged file is a
    warning."""
    jobs = tmp_path / "jobs"
    jobs.mkdir()
    use_layouts(ChildLayouts(directory=jobs))
    damaged = _cut(two_colours(tmp_path))
    target = Target(plate_for("H2C"))

    with caplog.at_level(logging.WARNING, logger="scadbuddy.bambuddy.layout_child"):
        with pytest.raises(LayoutRefusedError):
            await laid_out_for(damaged, target)
        monkeypatch.setenv("SCADBUDDY_TEST_LAYOUT_RAISES", "the build item has no transform")
        monkeypatch.setattr(layout_child, "CHILD_MODULE", "tests.bambuddy.layout_child_raises")
        with pytest.raises(LayoutRefusedError):
            await laid_out_for(two_colours(tmp_path), target)

    raised = [
        record.levelno
        for record in caplog.records
        if record.getMessage().startswith("a layout raised:")
    ]
    assert raised == [logging.WARNING, logging.ERROR]


@pytest.mark.parametrize(
    ("reason", "kind", "level"),
    [
        ("layout_unreadable", class_name(ValueError), logging.ERROR),
        ("layout_unreadable", class_name(KeyError), logging.ERROR),
        ("layout_unreadable", class_name(UnicodeDecodeError), logging.WARNING),
        ("layout_unreadable", class_name(Unreadable3MFError), logging.WARNING),
        ("layout_too_large", class_name(ArchiveTooLargeError), logging.WARNING),
        ("layout_failed", class_name(RuntimeError), logging.ERROR),
    ],
)
def test_the_refusal_level_marks_what_may_be_scadbuddys_own_mistake(
    reason: str, kind: str, level: int
) -> None:
    assert send.refusal_level(reason, kind) == level


def test_a_long_or_many_lined_reason_is_cut_to_one_short_line() -> None:
    refused = refused_layout(ValueError("line one\nline two " + "x" * 2000))

    said = refused.extensions["layout_detail"]
    assert "\n" not in said
    assert len(said) <= send.LAYOUT_DETAIL_MAX
    assert said.startswith("ValueError: line one line two")


def test_the_tower_check_raises_the_refusal_of_a_file_it_cannot_lay_out(tmp_path: Path) -> None:
    """The print check judges the tower on the laid-out file: a file that cannot be laid
    out is the check's error, never a failed check."""
    damaged = _cut(two_colours(tmp_path))

    with pytest.raises(LayoutRefusedError) as raised:
        tower_check(
            damaged,
            plate_for("H2C"),
            choice=None,
            overrides={"enable_prime_tower": "1"},
            template={},
            plates=None,
        )

    assert raised.value.extensions["reason"] == "layout_unreadable"


def test_a_failed_preview_slice_names_no_service() -> None:
    """A background slice queues nothing anywhere, so its unexpected failure sends no one
    to Bambuddy (the retest's text on a LAN print)."""
    assert "Bambuddy" not in PREVIEW_SLICE_WHERE
    assert operation_unexpected_running_detail(PREVIEW_SLICE_WHERE) == (
        "ScadBuddy failed unexpectedly while doing this, so it may have been done. Check the"
        " slice summary of the print dialog before trying again; ScadBuddy's logs say what"
        " failed."
    )
