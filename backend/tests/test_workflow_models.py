"""piece_key and the Projection payload (spec 2026-09-27 §3.4)."""

from __future__ import annotations

import re
import uuid

import pytest
from pydantic import ValidationError
from temporalio import workflow

from scadbuddy.render.glb import BoundingBox
from scadbuddy.render.job_models import PLATE_WRITER, JobResult, PartInfo, render_key
from scadbuddy.render.schema import ParamValue
from scadbuddy.workflows.ctx import piece_writer
from scadbuddy.workflows.models import (
    PLATE_WRITER_PATCHES,
    Failure,
    PieceRequest,
    Projection,
    piece_key,
)

HEX64 = re.compile(r"^[0-9a-f]{64}$")


def _result() -> JobResult:
    return JobResult(
        model_3mf="blobs/k/model.3mf",
        preview_glb="blobs/k/preview.glb",
        parts=[PartInfo(name="Color 1", colour="#FF0000", extruder=1, watertight=True)],
        bbox_mm=BoundingBox(min=(0, 0, 0), max=(1, 1, 1), size=(1, 1, 1)),
    )


def test_piece_key_is_stable_under_key_order_and_differs_by_input() -> None:
    base = piece_key("demo", "abc1234", "model.scad", {"width": 1, "height": 2})
    reordered = piece_key("demo", "abc1234", "model.scad", {"height": 2, "width": 1})
    assert HEX64.match(base)
    assert base == reordered

    assert piece_key("other", "abc1234", "model.scad", {"width": 1, "height": 2}) != base
    assert piece_key("demo", "def456", "model.scad", {"width": 1, "height": 2}) != base
    assert piece_key("demo", "abc1234", "other.scad", {"width": 1, "height": 2}) != base
    assert piece_key("demo", "abc1234", "model.scad", {"width": 9, "height": 2}) != base


def test_piece_key_differs_from_render_key_but_both_are_hex64() -> None:
    params = {"width": 1, "height": 2}
    piece = piece_key("demo", "abc1234", "model.scad", params)
    render = render_key("demo", params, "abc1234")

    assert HEX64.match(piece)
    assert HEX64.match(render)
    assert piece != render


def test_projection_round_trips_through_json() -> None:
    job_id = uuid.uuid4().hex
    projection = Projection(
        job_id=job_id,
        slug="demo",
        state="done",
        steps=None,
        result=_result(),
        failure=Failure(error="boom", log_tail=["ERROR: boom"]),
        blob_key="blobs/k",
    )

    dumped = projection.model_dump(mode="json")
    restored = Projection.model_validate(dumped)

    assert restored == projection
    assert restored.result is not None
    assert restored.result.model_3mf == "blobs/k/model.3mf"
    assert restored.failure is not None
    assert restored.failure.error == "boom"


def test_a_piece_request_carries_its_own_key() -> None:
    params: dict[str, ParamValue] = {"width": 1, "height": 2}
    key = piece_key("demo", "abc1234", "model.scad", params)
    request = PieceRequest(slug="demo", revision="abc1234", params=params, piece_key=key)

    assert PieceRequest.model_validate(request.model_dump(mode="json")) == request


def test_a_piece_key_names_its_writer() -> None:
    """#9663: a piece an older `PLATE_WRITER` wrote is not reused, so the writer is in the
    key; writer 0 keys a piece as builds before it did, and a request keyed so (a run
    recorded before then, replayed) is still taken."""
    params: dict[str, ParamValue] = {"width": 1}
    legacy = piece_key("demo", "abc1234", "model.scad", params, writer=0)
    current = piece_key("demo", "abc1234", "model.scad", params)

    assert legacy != current
    assert current == piece_key("demo", "abc1234", "model.scad", params, writer=PLATE_WRITER)
    for key in (legacy, current):
        PieceRequest(slug="demo", revision="abc1234", params=params, piece_key=key)
    with pytest.raises(ValidationError, match="does not match"):
        PieceRequest(
            slug="demo",
            revision="abc1234",
            params=params,
            piece_key=piece_key("demo", "abc1234", "model.scad", params, writer=PLATE_WRITER + 1),
        )


def test_every_plate_writer_has_its_own_patch_id() -> None:
    """#9797: a raised `PLATE_WRITER` needs its own patch id, or a run recorded at the
    writer before it would replay with a new piece key (a different `piece-<key>` child
    workflow id) and fail as nondeterministic."""
    assert max(PLATE_WRITER_PATCHES) == PLATE_WRITER
    assert 0 not in PLATE_WRITER_PATCHES
    assert len(set(PLATE_WRITER_PATCHES.values())) == len(PLATE_WRITER_PATCHES)


def test_a_run_keys_its_pieces_with_the_newest_writer_it_recorded(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#9797: a new run records the newest writer's patch and keys with `PLATE_WRITER`; a
    replayed run keys with the newest writer it recorded, or 0 when it recorded none; and
    `PieceRequest` takes each of those keys."""
    recorded: set[str] = set()
    monkeypatch.setattr(workflow, "patched", lambda patch_id: patch_id in recorded)
    assert piece_writer() == 0
    for writer, patch_id in PLATE_WRITER_PATCHES.items():
        recorded = {patch_id}
        assert piece_writer() == writer
    recorded = set(PLATE_WRITER_PATCHES.values())
    assert piece_writer() == PLATE_WRITER

    params: dict[str, ParamValue] = {"width": 1}
    for writer in (0, *PLATE_WRITER_PATCHES):
        key = piece_key("demo", "abc1234", "model.scad", params, writer=writer)
        PieceRequest(slug="demo", revision="abc1234", params=params, piece_key=key)


def test_a_revision_less_piece_request_is_keyed_by_its_scope() -> None:
    """#642: a live source's piece is its job's own, so its key names the job."""
    key = piece_key("demo", "job:1", "model.scad", {"width": 1})
    request = PieceRequest(
        slug="demo", revision=None, scope="job:1", params={"width": 1}, piece_key=key
    )
    assert PieceRequest.model_validate(request.model_dump(mode="json")) == request

    with pytest.raises(ValidationError, match="does not match"):
        PieceRequest(
            slug="demo",
            revision=None,
            scope="job:2",
            params={"width": 1},
            piece_key=key,
        )


def test_a_piece_request_at_a_revision_takes_no_scope() -> None:
    with pytest.raises(ValidationError, match="takes no scope"):
        PieceRequest(
            slug="demo",
            revision="abc1234",
            scope="job:1",
            piece_key=piece_key("demo", "abc1234", "model.scad", {}),
        )


def test_a_piece_request_with_neither_a_revision_nor_a_scope_is_refused() -> None:
    """#870: such a piece would be shared across jobs, the hazard #642 closed."""
    with pytest.raises(ValidationError, match="needs a scope"):
        PieceRequest(
            slug="demo",
            revision=None,
            piece_key=piece_key("demo", None, "model.scad", {}),
        )


def test_a_piece_request_with_another_requests_key_is_refused() -> None:
    other = piece_key("demo", "abc1234", "model.scad", {"width": 9, "height": 2})

    with pytest.raises(ValidationError, match="does not match"):
        PieceRequest(
            slug="demo", revision="abc1234", params={"width": 1, "height": 2}, piece_key=other
        )


@pytest.mark.parametrize(
    ("slug", "revision"),
    [
        ("../escape", None),
        ("Demo", None),
        ("demo", "not-a-commit"),
        ("demo", "../HEAD"),
        # `$` also matches before a final newline; the anchors must not let one through.
        ("demo\n", None),
        ("demo", "a" * 40 + "\n"),
    ],
)
def test_a_piece_request_refuses_a_slug_or_revision_the_api_would(
    slug: str, revision: str | None
) -> None:
    with pytest.raises(ValidationError):
        PieceRequest(
            slug=slug,
            revision=revision,
            piece_key=piece_key(slug, revision, "model.scad", {}),
        )


def test_a_piece_request_takes_a_builtin_at_a_revision() -> None:
    PieceRequest(
        slug="builtin:demo",
        revision="a" * 40,
        piece_key=piece_key("builtin:demo", "a" * 40, "model.scad", {}),
    )
