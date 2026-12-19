from __future__ import annotations

import asyncio
import os
import shutil
import threading
import time
from collections.abc import Mapping, Sequence
from dataclasses import replace
from pathlib import Path
from typing import cast

import manifold3d
import numpy as np
import pytest
import trimesh
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import StatusCode

from scadbuddy.core.config import Config, load_config
from scadbuddy.render import jobs
from scadbuddy.render import solids as solids_module
from scadbuddy.render.colours import CSS_COLOURS
from scadbuddy.render.geometry import edge_defects, edge_kinds, split_colours
from scadbuddy.render.runner import OpenSCADError, ProcessOutput
from scadbuddy.render.schema import CustomizerSchema, ParamValue
from scadbuddy.render.solids import (
    SPLIT_FALLBACK,
    WHOLE_LESS_OTHERS,
    WHOLE_TOO_LARGE,
    WRAPPER_PREFIX,
    SolidRender,
    apart_where_touching,
    render_solids,
    solid_file,
    solid_mesh,
    targets_for,
    whole_less_others,
    wrapper_source,
)
from scadbuddy.render.split import ColourPart
from tests.conftest import FIXTURES

#: 28 distinct colours: the most an AMS template can declare (#282).
MANY_COLOURS = [f"#0000{index:02X}" for index in range(1, 29)]


def test_css_table_is_openscads_own_colour_list() -> None:
    assert len(CSS_COLOURS) == 147
    assert CSS_COLOURS["red"] == "#FF0000"
    assert CSS_COLOURS["gray"] == CSS_COLOURS["grey"] == "#808080"
    assert CSS_COLOURS["hotpink"] == "#FF69B4"
    assert all(value == value.upper() and len(value) == 7 for value in CSS_COLOURS.values())


def test_targets_cover_every_way_a_model_can_write_the_colour() -> None:
    assert targets_for("#ff0000") == ["#FF0000", "name:red"]
    assert targets_for("#808080") == ["#808080", "name:gray", "name:grey"]
    assert targets_for("#123456") == ["#123456"]


def test_wrapper_shadows_color_and_includes_the_model() -> None:
    source = wrapper_source("model.scad")
    assert "module color(c, alpha = 1)" in source
    assert source.endswith("include <model.scad>\n")


@pytest.mark.requires_openscad
async def test_named_and_vector_colours_each_render_as_a_closed_solid(tmp_path: Path) -> None:
    model = tmp_path / "named_colours.scad"
    shutil.copy(FIXTURES / "named_colours.scad", model)
    work = tmp_path / "work"
    work.mkdir()

    solids = await render_solids(
        model, CustomizerSchema(), {}, ["#FF0000", "#0080FF"], work, config=load_config()
    )

    assert solids.warnings == []
    assert sorted(solids.meshes) == ["#0080FF", "#FF0000"]
    assert all(mesh.is_watertight for mesh in solids.meshes.values())
    assert round(float(solids.meshes["#FF0000"].volume), 3) == 1000.0
    assert round(float(solids.meshes["#0080FF"].volume), 3) == 125.0


@pytest.mark.requires_openscad
async def test_a_colour_the_model_never_uses_is_reported_not_raised(tmp_path: Path) -> None:
    model = tmp_path / "named_colours.scad"
    shutil.copy(FIXTURES / "named_colours.scad", model)
    work = tmp_path / "work"
    work.mkdir()

    solids = await render_solids(
        model, CustomizerSchema(), {}, ["#ABCDEF"], work, config=load_config()
    )

    assert solids.meshes == {}
    assert len(solids.warnings) == 1
    assert solids.warnings[0].startswith("#ABCDEF: no closed solid")


@pytest.mark.requires_openscad
async def test_a_lone_rotate_extrude_colour_exports_as_its_own_solid(
    tmp_path: Path,
) -> None:
    """#952: spinning-top's stem, alone in its colour, is a rotate_extrude that touches
    the axis. OpenSCAD 2026.11.23 could not write it as a 3MF (an `EXPORT-ERROR` and a
    0-byte file, exit 0); 2026.12.07 writes it. A refused export is still an
    `OpenSCADError` (`tests/test_runner.py`, with a stand-in binary), and an
    `OpenSCADError` is still a colour's fallback (the stand-in tests in this file)."""
    model = tmp_path / "lone_lathe.scad"
    shutil.copy(FIXTURES / "lone_lathe.scad", model)
    work = tmp_path / "work"
    work.mkdir()

    solids = await render_solids(
        model, CustomizerSchema(), {}, ["#E53935", "#1E88E5"], work, config=load_config()
    )

    assert sorted(solids.meshes) == ["#1E88E5", "#E53935"]
    assert solids.warnings == []


@pytest.mark.requires_openscad
async def test_the_wrapper_is_removed_from_the_model_directory(tmp_path: Path) -> None:
    model = tmp_path / "named_colours.scad"
    shutil.copy(FIXTURES / "named_colours.scad", model)
    work = tmp_path / "work"
    work.mkdir()

    await render_solids(model, CustomizerSchema(), {}, ["#FF0000"], work, config=load_config())

    assert sorted(p.name for p in tmp_path.iterdir()) == ["named_colours.scad", "work"]


# Bounded concurrency for the per-colour wrapper renders (#282).


def _colour_of(extra_defines: Sequence[str]) -> str:
    """The colour a wrapper render was asked for, read back off its ``-D``."""
    return extra_defines[1].split('"')[1]


def _box(size: int) -> list[ColourPart]:
    """A split result whose volume says which render it came from."""
    return [ColourPart(1, "part", "#000000", trimesh.creation.box(extents=(size, 1, 1)))]


def _solid_index(path: Path) -> int:
    return int(path.stem.removeprefix("solid_"))


class FakeRenders:
    """Stands in for `render_3mf`: each colour's render takes ``delays[colour]`` (or
    ``delay``) seconds, and the peak number running at once is recorded."""

    def __init__(self, delay: float = 0.05) -> None:
        self.delay = delay
        self.delays: dict[str, float] = {}
        self.fail: dict[str, BaseException] = {}
        self.active = 0
        self.peak = 0
        self.started: list[str] = []
        self.cancelled: list[str] = []
        #: When set, each render waits here instead of sleeping, until this many have
        #: started; the last to start wakes them all in one go.
        self.together = 0
        self._all_started = asyncio.Event()

    async def render_3mf(
        self,
        scad_path: Path,
        schema: CustomizerSchema,
        params: Mapping[str, ParamValue],
        out_path: Path,
        *,
        config: Config,
        extra_defines: Sequence[str] = (),
        failure_is_fallback: bool = False,
    ) -> ProcessOutput:
        assert failure_is_fallback
        colour = _colour_of(extra_defines)
        assert scad_path.name.startswith(WRAPPER_PREFIX)
        assert scad_path.is_file()
        self.started.append(colour)
        self.active += 1
        self.peak = max(self.peak, self.active)
        try:
            if self.together:
                if len(self.started) == self.together:
                    self._all_started.set()
                await self._all_started.wait()
            else:
                await asyncio.sleep(self.delays.get(colour, self.delay))
            if colour in self.fail:
                raise self.fail[colour]
        except asyncio.CancelledError:
            self.cancelled.append(colour)
            raise
        finally:
            self.active -= 1
        return ProcessOutput(returncode=0, log_tail=[], duration_s=0.0)


@pytest.fixture
def fake(monkeypatch: pytest.MonkeyPatch) -> FakeRenders:
    renders = FakeRenders()
    monkeypatch.setattr(solids_module, "render_3mf", renders.render_3mf)
    monkeypatch.setattr(solids_module, "split_by_material", lambda p: _box(_solid_index(p)))
    return renders


def _model(tmp_path: Path) -> tuple[Path, Path]:
    model = tmp_path / "model.scad"
    model.write_text("cube(1);\n", encoding="utf-8")
    work = tmp_path / "work"
    work.mkdir()
    return model, work


async def test_solids_come_back_in_colour_order_whatever_order_they_finish_in(
    fake: FakeRenders, tmp_path: Path
) -> None:
    model, work = _model(tmp_path)
    colours = MANY_COLOURS[:6]
    # The first colour is the slowest and the last the fastest: they finish in the
    # reverse of the order they were asked for.
    fake.delays = {colour: 0.02 * (len(colours) - rank) for rank, colour in enumerate(colours)}
    fake.fail[colours[2]] = OpenSCADError("openscad exited with 1", [])

    result = await render_solids(
        model, CustomizerSchema(), {}, colours, work, config=Config(solid_concurrency=6)
    )

    assert fake.peak == 6
    assert list(result.meshes) == [c for c in colours if c != colours[2]]
    assert [round(float(m.volume)) for m in result.meshes.values()] == [1, 2, 4, 5, 6]
    # An OpenSCAD failure is still that colour's fallback (spec §6.3), not the job's.
    assert result.warnings == [
        f"{colours[2]}: no closed solid (openscad exited with 1); {SPLIT_FALLBACK}"
    ]


@pytest.mark.parametrize("slots", [1, 3, 4])
async def test_no_more_than_the_configured_colours_render_at_once(
    slots: int, fake: FakeRenders, tmp_path: Path
) -> None:
    model, work = _model(tmp_path)

    result = await render_solids(
        model, CustomizerSchema(), {}, MANY_COLOURS, work, config=Config(solid_concurrency=slots)
    )

    assert fake.peak == slots
    assert list(result.meshes) == MANY_COLOURS
    assert result.warnings == []


async def test_a_failing_colour_fails_the_render_and_cancels_its_siblings(
    fake: FakeRenders, tmp_path: Path
) -> None:
    model, work = _model(tmp_path)
    colours = MANY_COLOURS[:8]
    fake.delays = dict.fromkeys(colours, 30.0)
    fake.delays[colours[1]] = 0.05
    fake.fail[colours[1]] = RuntimeError("the solid's 3MF is corrupt")

    started = time.monotonic()
    # The error the job records is the colour's own, not an ExceptionGroup's.
    with pytest.raises(RuntimeError, match="the solid's 3MF is corrupt"):
        async with asyncio.timeout(10):
            await render_solids(
                model, CustomizerSchema(), {}, colours, work, config=Config(solid_concurrency=4)
            )

    assert time.monotonic() - started < 5
    # The three siblings in flight were cancelled; the four waiting never started.
    assert fake.started == colours[:4]
    assert sorted(fake.cancelled) == [colours[0], colours[2], colours[3]]
    assert fake.active == 0
    assert not list(tmp_path.glob(f"{WRAPPER_PREFIX}*"))


async def test_a_second_colour_failing_at_once_is_logged_not_lost(
    fake: FakeRenders, tmp_path: Path, caplog: pytest.LogCaptureFixture
) -> None:
    model, work = _model(tmp_path)
    colours = MANY_COLOURS[:2]
    fake.fail = {colours[0]: RuntimeError("first broke"), colours[1]: RuntimeError("second broke")}
    # Both raise in the same turn of the event loop, before the TaskGroup can cancel
    # either. Two equal sleeps did that only while their timers fired together; under
    # load the first failure cancelled the second before it raised (#1617).
    fake.together = len(colours)

    with pytest.raises(RuntimeError, match="broke") as raised:
        await render_solids(
            model, CustomizerSchema(), {}, colours, work, config=Config(solid_concurrency=2)
        )

    logged = [r.exc_info[1] for r in caplog.records if r.exc_info is not None]
    assert len(logged) == 1
    assert {str(raised.value), str(logged[0])} == {"first broke", "second broke"}


async def test_the_solid_mesh_is_parsed_off_the_event_loop(
    fake: FakeRenders, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    model, work = _model(tmp_path)
    threads: list[int] = []

    def split(path: Path) -> list[ColourPart]:
        threads.append(threading.get_ident())
        # Two parts, so the concatenate runs in the same thread too.
        return _box(1) + _box(2)

    monkeypatch.setattr(solids_module, "split_by_material", split)

    result = await render_solids(
        model, CustomizerSchema(), {}, MANY_COLOURS[:3], work, config=Config(solid_concurrency=3)
    )

    assert len(threads) == 3
    assert threading.get_ident() not in threads
    assert [round(float(m.volume)) for m in result.meshes.values()] == [3, 3, 3]


def _fake_openscad(tmp_path: Path, body: str) -> str:
    binary = tmp_path / "fake-openscad"
    binary.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
    binary.chmod(0o755)
    return str(binary)


async def test_a_colour_waiting_for_a_slot_is_not_charged_against_its_timeout(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The real runner: each wrapper render gets the whole `render_timeout` from the
    moment its own process starts, so five 0.4 s renders one at a time -- 2 s in all
    -- each fit a 1 s timeout."""
    monkeypatch.setattr(solids_module, "split_by_material", lambda p: _box(_solid_index(p)))
    model, work = _model(tmp_path)
    colours = MANY_COLOURS[:5]
    config = Config(
        openscad=_fake_openscad(tmp_path, "sleep 0.4"),
        data_dir=tmp_path / "data",
        render_timeout=1.0,
        solid_concurrency=1,
    )

    result = await render_solids(model, CustomizerSchema(), {}, colours, work, config=config)

    assert result.warnings == []
    assert list(result.meshes) == colours


async def test_each_colour_is_a_solid_span_with_its_export_beneath(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, spans: InMemorySpanExporter
) -> None:
    monkeypatch.setattr(solids_module, "split_by_material", lambda p: _box(_solid_index(p)))
    model, work = _model(tmp_path)
    config = Config(openscad=_fake_openscad(tmp_path, "exit 0"), data_dir=tmp_path / "data")

    await render_solids(model, CustomizerSchema(), {}, MANY_COLOURS[:2], work, config=config)

    finished = spans.get_finished_spans()
    solid_spans = [s for s in finished if s.name == "render.solid"]
    assert sorted(
        cast(int, (s.attributes or {})["scadbuddy.colour_index"]) for s in solid_spans
    ) == [1, 2]
    exports = [s for s in finished if s.name == "openscad.export"]
    assert len(exports) == 2
    for solid_span in solid_spans:
        assert solid_span.context is not None
        assert [
            e
            for e in exports
            if e.parent is not None and e.parent.span_id == solid_span.context.span_id
        ]


class _ParseError(Exception):
    pass


async def test_a_colours_mesh_parse_is_inside_its_solid_span_and_fails_it(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, spans: InMemorySpanExporter
) -> None:
    # Review 5 of #1064: the parse is the colour's work, so its time and its failure
    # (a real job failure, not a fallback) belong to that colour's span.
    def split(path: Path) -> list[ColourPart]:
        if _solid_index(path) == 2:
            raise _ParseError
        return _box(_solid_index(path))

    monkeypatch.setattr(solids_module, "split_by_material", split)
    model, work = _model(tmp_path)
    config = Config(openscad=_fake_openscad(tmp_path, "exit 0"), data_dir=tmp_path / "data")

    with pytest.raises(_ParseError):
        await render_solids(model, CustomizerSchema(), {}, MANY_COLOURS[:2], work, config=config)

    by_index = {
        (s.attributes or {})["scadbuddy.colour_index"]: s
        for s in spans.get_finished_spans()
        if s.name == "render.solid"
    }
    failed = by_index[2]
    assert failed.status.status_code is StatusCode.ERROR
    assert (failed.attributes or {})["scadbuddy.failure_class"] == "_ParseError"
    assert "scadbuddy.openscad.exit_code" not in (failed.attributes or {})


async def test_a_colour_that_times_out_falls_back_without_failing_its_siblings(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path, spans: InMemorySpanExporter
) -> None:
    monkeypatch.setattr(solids_module, "split_by_material", lambda p: _box(_solid_index(p)))
    model, work = _model(tmp_path)
    colours = MANY_COLOURS[:3]
    config = Config(
        openscad=_fake_openscad(tmp_path, f"case \"$*\" in *'{colours[1]}'*) exec sleep 30;; esac"),
        data_dir=tmp_path / "data",
        render_timeout=0.5,
        solid_concurrency=3,
    )

    result = await render_solids(model, CustomizerSchema(), {}, colours, work, config=config)

    assert list(result.meshes) == [colours[0], colours[2]]
    assert result.warnings == [
        f"{colours[1]}: no closed solid (openscad timed out after 0.5s); {SPLIT_FALLBACK}"
    ]
    # #1134: the export says why the colour fell back, and still ends UNSET.
    exports = [s for s in spans.get_finished_spans() if s.name == "openscad.export"]
    timed_out = [
        s
        for s in exports
        if (s.attributes or {}).get("scadbuddy.failure_class") == "RenderTimeoutError"
    ]
    assert len(timed_out) == 1
    assert {s.status.status_code for s in exports} == {StatusCode.UNSET}


async def test_cancelled_siblings_leave_no_openscad_running(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """The real runner: when one colour fails the job, the `openscad` processes of
    the colours still rendering are killed, not left holding the CPU."""
    pids = tmp_path / "pids"
    pids.touch()
    colours = MANY_COLOURS[:4]
    # The first colour waits until its three siblings are running, then exits and
    # its split fails; the siblings would sleep for 30 s.
    body = (
        f"case \"$*\" in *'{colours[0]}'*)\n"
        f'  while [ "$(wc -l < {pids})" -lt 3 ]; do sleep 0.05; done; exit 0;;\n'
        "esac\n"
        f"echo $$ >> {pids}\n"
        "exec sleep 30"
    )

    def split(path: Path) -> list[ColourPart]:
        raise RuntimeError(f"cannot read {path.name}")

    monkeypatch.setattr(solids_module, "split_by_material", split)
    model, work = _model(tmp_path)
    config = Config(
        openscad=_fake_openscad(tmp_path, body),
        data_dir=tmp_path / "data",
        render_timeout=20.0,
        solid_concurrency=4,
    )

    with pytest.raises(RuntimeError, match=r"cannot read solid_1\.3mf"):
        async with asyncio.timeout(10):
            await render_solids(model, CustomizerSchema(), {}, colours, work, config=config)

    running = [int(line) for line in pids.read_text(encoding="utf-8").split()]
    assert len(running) == 3
    for pid in running:
        with pytest.raises(ProcessLookupError):
            os.kill(pid, 0)
    assert not list(tmp_path.glob(f"{WRAPPER_PREFIX}*"))


@pytest.mark.requires_openscad
async def test_a_sixteen_colour_model_renders_the_same_solids_at_any_concurrency(
    tmp_path: Path,
) -> None:
    """dollhouse-kit's window piece has 16 live colours: rendered four at a time the
    solids are the ones a one-at-a-time render gives, in the same order."""
    colours = [f"#{index * 15:02X}{255 - index * 15:02X}40" for index in range(16)]
    model = tmp_path / "sixteen.scad"
    model.write_text(
        "".join(
            f'color("{colour}") translate([{index * 3}, 0, 0]) cube([2, 2, {index + 1}]);\n'
            for index, colour in enumerate(colours)
        ),
        encoding="utf-8",
    )
    config = load_config()
    results = []
    for slots in (1, 4):
        work = tmp_path / f"work-{slots}"
        work.mkdir()
        results.append(
            await render_solids(
                model,
                CustomizerSchema(),
                {},
                colours,
                work,
                config=replace(config, solid_concurrency=slots),
            )
        )

    one, four = results
    assert one.warnings == four.warnings == []
    assert list(one.meshes) == list(four.meshes) == colours
    assert all(mesh.is_watertight for mesh in four.meshes.values())
    volumes = [round(float(mesh.volume), 3) for mesh in four.meshes.values()]
    assert volumes == [round(float(mesh.volume), 3) for mesh in one.meshes.values()]
    assert volumes == [4.0 * (index + 1) for index in range(16)]


def _welded_boxes(*corners: tuple[float, float, float]) -> trimesh.Trimesh:
    """Unit boxes at ``corners``, their vertices shared by coordinate, as OpenSCAD's
    3MF export writes solids that touch."""
    boxes = [trimesh.creation.box(bounds=np.array([c, np.add(c, 1)])) for c in corners]
    joined = cast(trimesh.Trimesh, trimesh.util.concatenate(boxes))
    unique, inverse = np.unique(joined.vertices, axis=0, return_inverse=True)
    return trimesh.Trimesh(unique, inverse.reshape(-1)[joined.faces], process=False)


def _touching(mesh: trimesh.Trimesh) -> int:
    _, inverse = np.unique(mesh.vertices, axis=0, return_inverse=True)
    welded = inverse.reshape(-1)[np.asarray(mesh.faces)]
    return int(edge_kinds(welded, np.asarray(mesh.faces)).touching.sum())


def _edge_uses(mesh: trimesh.Trimesh) -> set[int]:
    """How many triangles name each edge by the mesh's own vertex indices, as a slicer
    counts them: a closed surface gives 2 for every edge."""
    _, uses = np.unique(np.sort(mesh.edges, axis=1), axis=0, return_counts=True)
    return set(uses.tolist())


def test_solids_that_touch_along_an_edge_get_their_own_vertices() -> None:
    """#10176: two cubes of one colour that share an edge came out of the wrapper
    render with that edge on four triangles by index; each cube gets its own copy of
    the edge, and nothing moves."""
    shared = _welded_boxes((0, 0, 0), (1, 1, 0))
    assert edge_defects(shared) == (0, 1)

    apart = apart_where_touching(shared)

    assert edge_defects(apart) == (0, 0)
    assert _edge_uses(apart) == {2}
    assert _touching(apart) == 1
    assert len(apart.vertices) == len(shared.vertices) + 2
    assert np.array_equal(np.unique(apart.vertices, axis=0), np.unique(shared.vertices, axis=0))
    assert float(apart.volume) == pytest.approx(2.0)


def test_stacked_boxes_that_touch_along_a_line_are_parted_into_closed_boxes() -> None:
    """Two stacks of unit boxes whose corners meet along a vertical line. Each box keeps
    its own faces where it stands on the one below, so those edges are on four
    triangles too, two of them in one plane."""
    shared = _welded_boxes((0, 0, 0), (0, 0, 1), (1, 1, 0), (1, 1, 1))
    assert edge_defects(shared)[1] > 0

    apart = apart_where_touching(shared)

    assert edge_defects(apart) == (0, 0)
    assert _edge_uses(apart) == {2}
    assert float(apart.volume) == pytest.approx(4.0)


def _column(x: float, y: float) -> trimesh.Trimesh:
    """One closed 1 x 1 x 2 solid at ``(x, y)`` with a ring of vertices at z 1: two unit
    boxes with the faces between them taken out, as one united slab of the owl's."""
    boxes = [
        trimesh.creation.box(bounds=np.array([(x, y, z), (x + 1, y + 1, z + 1)])) for z in (0, 1)
    ]
    joined = cast(trimesh.Trimesh, trimesh.util.concatenate(boxes))
    unique, inverse = np.unique(joined.vertices, axis=0, return_inverse=True)
    faces = inverse.reshape(-1)[joined.faces]
    inside = np.all(np.isclose(unique[faces][:, :, 2], 1.0), axis=1)
    return trimesh.Trimesh(unique, faces[~inside], process=False)


def test_a_vertex_partway_along_a_touching_line_is_parted_whatever_its_index() -> None:
    """The review of #10566: two united columns that touch along a vertical line, with a
    vertex at z 1 on it numbered below both its neighbours on the line. The triangles
    round it are grouped by the solid they belong to, not by the order the vertices
    are visited in, so no edge is left open."""
    columns = cast(trimesh.Trimesh, trimesh.util.concatenate([_column(0, 0), _column(1, 1)]))
    unique, inverse = np.unique(columns.vertices, axis=0, return_inverse=True)
    middle = int(np.flatnonzero(np.all(np.isclose(unique, (1, 1, 1)), axis=1))[0])
    rank = np.arange(len(unique))
    rank[middle], rank[0] = 0, middle
    vertices = np.empty_like(unique)
    vertices[rank] = unique
    shared = trimesh.Trimesh(vertices, rank[inverse.reshape(-1)[columns.faces]], process=False)
    assert shared.is_volume is False
    assert edge_defects(shared) == (0, 2)

    apart = apart_where_touching(shared)

    assert edge_defects(apart) == (0, 0)
    assert _edge_uses(apart) == {2}
    assert _touching(apart) == 2
    assert len(apart.vertices) == len(shared.vertices) + 3
    assert float(apart.volume) == pytest.approx(4.0)


@pytest.mark.parametrize("seed", range(8))
def test_parting_does_not_depend_on_the_vertex_order(seed: int) -> None:
    """The review of #10566: the same solids, numbered in any order, are parted alike."""
    columns = cast(trimesh.Trimesh, trimesh.util.concatenate([_column(0, 0), _column(1, 1)]))
    unique, inverse = np.unique(columns.vertices, axis=0, return_inverse=True)
    rank = np.random.default_rng(seed).permutation(len(unique))
    vertices = np.empty_like(unique)
    vertices[rank] = unique
    shared = trimesh.Trimesh(vertices, rank[inverse.reshape(-1)[columns.faces]], process=False)

    apart = apart_where_touching(shared)

    assert _edge_uses(apart) == {2}
    assert len(apart.vertices) == len(shared.vertices) + 3


def _shared_edge(mesh: trimesh.Trimesh) -> tuple[int, int]:
    """The ends of the one edge of ``mesh`` that four triangles name."""
    edges, uses = np.unique(np.sort(mesh.edges, axis=1), axis=0, return_counts=True)
    a, b = edges[uses == 4][0].tolist()
    return int(a), int(b)


def test_a_face_that_repeats_a_vertex_is_left_out_of_the_parting() -> None:
    """#10591: a mesh with a face ``(a, a, b)`` on an edge four triangles share is
    parted as the same mesh without it, and that face keeps its indices."""
    boxes = _welded_boxes((0, 0, 0), (1, 1, 0))
    a, b = _shared_edge(boxes)
    faces = np.concatenate([np.asarray(boxes.faces), [[a, a, b]]])
    shared = trimesh.Trimesh(boxes.vertices, faces, process=False)

    apart = apart_where_touching(shared)

    assert len(apart.vertices) == len(shared.vertices) + 2
    assert np.asarray(apart.faces)[-1].tolist() == [a, a, b]
    rest = trimesh.Trimesh(apart.vertices, np.asarray(apart.faces)[:-1], process=False)
    assert _edge_uses(rest) == {2}


def test_a_touching_edge_of_no_length_leaves_its_ends_as_they_are() -> None:
    """#10591: when the two ends of an edge four triangles share are at one point,
    the triangles round it cannot be ordered, so neither end is parted."""
    boxes = _welded_boxes((0, 0, 0), (1, 1, 0))
    a, b = _shared_edge(boxes)
    vertices = np.array(boxes.vertices)
    vertices[b] = vertices[a]
    shared = trimesh.Trimesh(vertices, boxes.faces, process=False)

    assert apart_where_touching(shared) is shared


def test_a_mesh_with_no_touching_edge_is_kept_as_it_is() -> None:
    box = trimesh.creation.box(extents=(1, 1, 1))
    assert apart_where_touching(box) is box


def test_the_solid_mesh_parts_where_solids_touch(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    shared = _welded_boxes((0, 0, 0), (1, 1, 0))
    monkeypatch.setattr(
        solids_module, "split_by_material", lambda path: [ColourPart(1, "p", "#000000", shared)]
    )

    mesh = solid_mesh(tmp_path / "solid_1.3mf")

    assert mesh is not None
    assert edge_defects(mesh) == (0, 0)


# A colour with no solid of its own gets the whole model less the other colours' (#10745).


def _split(
    whole: manifold3d.Manifold, colours: Sequence[tuple[str, tuple[float, ...]]]
) -> list[ColourPart]:
    """``whole`` split by colour as the raw render's materials split it: each triangle is
    the first colour whose box (x0, y0, z0, x1, y1, z1) holds its centre, else the last
    colour's. Each part is an open surface, as `split_by_material` leaves it."""
    mesh = whole.to_mesh64()
    vertices = np.asarray(mesh.vert_properties, dtype=np.float64)[:, :3]
    faces = np.asarray(mesh.tri_verts, dtype=np.int64)
    centres = vertices[faces].mean(axis=1)
    owner = np.full(len(faces), len(colours) - 1)
    for index in reversed(range(len(colours) - 1)):
        low, high = np.array(colours[index][1][:3]), np.array(colours[index][1][3:])
        inside = ((centres >= low - 1e-9) & (centres <= high + 1e-9)).all(axis=1)
        owner[inside] = index
    parts = []
    for index, (colour, _) in enumerate(colours):
        part = trimesh.Trimesh(vertices, faces[owner == index], process=False)
        part.remove_unreferenced_vertices()
        parts.append(ColourPart(index + 1, f"Color {index + 1}", colour, part))
    return parts


def _cube(low: tuple[float, float, float], size: tuple[float, float, float]) -> manifold3d.Manifold:
    return manifold3d.Manifold.cube(size).translate(low)


def _trimesh(solid: manifold3d.Manifold) -> trimesh.Trimesh:
    mesh = solid.to_mesh64()
    return trimesh.Trimesh(
        np.asarray(mesh.vert_properties, dtype=np.float64)[:, :3],
        np.asarray(mesh.tri_verts, dtype=np.int64),
        process=False,
    )


#: A 10 mm body with a 2 mm eye half sunk into its side, as the owl of #10745 holds its
#: eyes: the body's open split has a hole where the eye meets it.
BODY = _cube((0, 0, 0), (10, 10, 10))
EYE = _cube((9, 4, 4), (2, 2, 2))
EYE_BOX = (9.0, 4.0, 4.0, 11.0, 6.0, 6.0)


def _fallback(colour: str) -> str:
    return f"{colour}: no closed solid (openscad timed out after 120s); {SPLIT_FALLBACK}"


def test_a_colour_with_no_solid_gets_the_whole_model_less_the_other_colours() -> None:
    parts = _split(BODY + EYE, [("#0000FF", EYE_BOX), ("#003366", ())])
    solids = SolidRender(meshes={"#0000FF": _trimesh(EYE)}, warnings=[_fallback("#003366")])

    made = whole_less_others(parts, solids)

    body = made.meshes["#003366"]
    assert edge_defects(body) == (0, 0)
    # The body less the half of the eye inside it: 1000 - 2 x 2 x 1.
    assert float(body.volume) == pytest.approx(996.0)
    assert made.meshes["#0000FF"] is solids.meshes["#0000FF"]
    assert made.warnings == [
        f"#003366: no closed solid (openscad timed out after 120s); {WHOLE_LESS_OTHERS}"
    ]
    # The analysis checks its edges and runs the floating check (`split_colours`).
    assert split_colours(made.warnings, ["#0000FF", "#003366"]) == set()


def test_colours_with_no_solid_each_get_the_pieces_that_carry_their_surface() -> None:
    far = _cube((20, 0, 0), (3, 3, 3))
    parts = _split(
        BODY + EYE + far,
        [("#0000FF", EYE_BOX), ("#00FF00", (20.0, 0.0, 0.0, 23.0, 3.0, 3.0)), ("#003366", ())],
    )
    solids = SolidRender(
        meshes={"#0000FF": _trimesh(EYE)},
        warnings=[_fallback("#00FF00"), _fallback("#003366")],
    )

    made = whole_less_others(parts, solids)

    assert float(made.meshes["#003366"].volume) == pytest.approx(996.0)
    assert float(made.meshes["#00FF00"].volume) == pytest.approx(27.0)
    assert not any(warning.endswith(SPLIT_FALLBACK) for warning in made.warnings)


def test_colours_with_no_solid_that_share_a_piece_keep_their_split_meshes() -> None:
    # The two colours touch: the whole less the eye is one piece that carries both their
    # surfaces, and nothing says where one ends and the other starts.
    next_to = _cube((10, 0, 0), (3, 3, 3))
    parts = _split(
        BODY + EYE + next_to,
        [("#0000FF", EYE_BOX), ("#00FF00", (10.0, 0.0, 0.0, 13.0, 3.0, 3.0)), ("#003366", ())],
    )
    solids = SolidRender(
        meshes={"#0000FF": _trimesh(EYE)},
        warnings=[_fallback("#00FF00"), _fallback("#003366")],
    )

    made = whole_less_others(parts, solids)

    assert sorted(made.meshes) == ["#0000FF"]
    assert made.warnings == solids.warnings


def test_a_boolean_that_raises_keeps_the_split_meshes(monkeypatch: pytest.MonkeyPatch) -> None:
    """A failed colour is a fallback, never a failed job (spec §6.3)."""
    parts = _split(BODY + EYE, [("#0000FF", EYE_BOX), ("#003366", ())])
    solids = SolidRender(meshes={"#0000FF": _trimesh(EYE)}, warnings=[_fallback("#003366")])

    def refuse(*args: object) -> manifold3d.Manifold:
        raise RuntimeError("boolean failed")

    monkeypatch.setattr(manifold3d.Manifold, "batch_boolean", staticmethod(refuse))

    assert whole_less_others(parts, solids) is solids


def _triangles(parts: Sequence[ColourPart], solids: SolidRender) -> int:
    return sum(len(part.mesh.faces) for part in parts) + sum(
        len(mesh.faces) for mesh in solids.meshes.values()
    )


def test_a_model_past_the_triangle_bound_keeps_its_split_mesh_and_says_why(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """#10747: the booleans run on the models whose own render already ran too long, in a
    thread a cancelled job cannot stop; past the bound they do not run at all."""
    parts = _split(BODY + EYE, [("#0000FF", EYE_BOX), ("#003366", ())])
    solids = SolidRender(meshes={"#0000FF": _trimesh(EYE)}, warnings=[_fallback("#003366")])
    triangles = _triangles(parts, solids)
    monkeypatch.setattr(solids_module, "WHOLE_LESS_OTHERS_MAX_TRIANGLES", triangles - 1)

    def ran(*args: object) -> manifold3d.Manifold:
        raise AssertionError("the booleans ran")

    monkeypatch.setattr(manifold3d.Manifold, "batch_boolean", staticmethod(ran))

    made = whole_less_others(parts, solids)

    assert sorted(made.meshes) == ["#0000FF"]
    assert made.warnings == [
        "#003366: no closed solid (openscad timed out after 120s); too large to make from "
        f"the whole model: {triangles} triangles, more than {triangles - 1}; {SPLIT_FALLBACK}"
    ]
    # Still a split part to the analysis: its edges are not checked as a solid's.
    assert split_colours(made.warnings, ["#0000FF", "#003366"]) == {"#003366"}


def test_past_the_triangle_bound_only_the_missing_colours_fallbacks_name_the_bound(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    far = _cube((20, 0, 0), (3, 3, 3))
    parts = _split(
        BODY + EYE + far,
        [("#0000FF", EYE_BOX), ("#00FF00", (20.0, 0.0, 0.0, 23.0, 3.0, 3.0)), ("#003366", ())],
    )
    # A missing colour's warning that is not its fallback stays as it is.
    other = "#003366: the colour is named twice in the source"
    solids = SolidRender(
        meshes={"#0000FF": _trimesh(EYE)},
        warnings=[_fallback("#00FF00"), other, _fallback("#003366")],
    )
    triangles = _triangles(parts, solids)
    monkeypatch.setattr(solids_module, "WHOLE_LESS_OTHERS_MAX_TRIANGLES", triangles - 1)

    made = whole_less_others(parts, solids)

    bound = WHOLE_TOO_LARGE.format(triangles=triangles, limit=triangles - 1)
    assert sorted(made.meshes) == ["#0000FF"]
    assert made.warnings == [
        f"#00FF00: no closed solid (openscad timed out after 120s); {bound}; {SPLIT_FALLBACK}",
        other,
        f"#003366: no closed solid (openscad timed out after 120s); {bound}; {SPLIT_FALLBACK}",
    ]
    assert split_colours(made.warnings, ["#0000FF", "#00FF00", "#003366"]) == {
        "#00FF00",
        "#003366",
    }


def test_a_model_at_the_triangle_bound_gets_its_solid(monkeypatch: pytest.MonkeyPatch) -> None:
    parts = _split(BODY + EYE, [("#0000FF", EYE_BOX), ("#003366", ())])
    solids = SolidRender(meshes={"#0000FF": _trimesh(EYE)}, warnings=[_fallback("#003366")])
    monkeypatch.setattr(solids_module, "WHOLE_LESS_OTHERS_MAX_TRIANGLES", _triangles(parts, solids))

    made = whole_less_others(parts, solids)

    assert float(made.meshes["#003366"].volume) == pytest.approx(996.0)
    assert made.warnings == [
        f"#003366: no closed solid (openscad timed out after 120s); {WHOLE_LESS_OTHERS}"
    ]


def test_split_parts_that_do_not_close_into_a_whole_model_are_kept() -> None:
    # Only the body's split is given: alone it is open where the eye was.
    parts = _split(BODY + EYE, [("#0000FF", EYE_BOX), ("#003366", ())])[1:]
    solids = SolidRender(meshes={}, warnings=[_fallback("#003366")])

    made = whole_less_others(parts, solids)

    assert made.meshes == {}
    assert made.warnings == solids.warnings


async def test_the_solids_stage_gives_a_colour_whose_render_failed_a_closed_solid(
    fake: FakeRenders, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    """Through `jobs.solid_parts`: the body's wrapper render fails and the eye's renders,
    and the body part the 3MF is written from is closed, not the open split."""
    preview = _split(BODY + EYE, [("#0000FF", EYE_BOX), ("#003366", ())])
    fake.fail["#003366"] = OpenSCADError("openscad timed out after 120s", [])
    monkeypatch.setattr(
        solids_module,
        "split_by_material",
        lambda path: [ColourPart(1, "Color 1", "#0000FF", _trimesh(EYE))],
    )
    model, work = _model(tmp_path)

    parts, warnings = await jobs.solid_parts(
        model, CustomizerSchema(), {}, preview, work, config=Config(solid_concurrency=2)
    )

    body = next(part for part in parts if part.colour == "#003366")
    assert edge_defects(body.mesh) == (0, 0)
    assert float(body.mesh.volume) == pytest.approx(996.0)
    # The layout reads a solid part back from its position's file (`jobs._part_sources`).
    monkeypatch.undo()
    kept = solid_mesh(solid_file(work, 2))
    assert kept is not None
    assert edge_defects(kept) == (0, 0)
    assert float(kept.volume) == pytest.approx(996.0)
    assert warnings == [
        f"#003366: no closed solid (openscad timed out after 120s); {WHOLE_LESS_OTHERS}"
    ]
