"""#10293: a native print check has a large file's facts read in a fact worker before
its own readers ask (`print_run.check_print`, `render/file_facts.py` `warm`). The API
test app serves the print queue itself, so it has no fact workers and lays out in
threads: the test sets both, as the API beside a print worker has them."""

from __future__ import annotations

from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from scadbuddy.bambuddy import filaments3mf, send
from scadbuddy.bambuddy.layout_child import ChildLayouts
from scadbuddy.bambuddy.send import use_layouts
from scadbuddy.render import bambu3mf
from scadbuddy.render.file_facts import FactWorkers, use_fact_workers
from tests.api.test_print_part_settings import native_check, native_marks
from tests.api.test_send import make_output
from tests.support.fake_lan import FakeLan
from tests.support.native_app import fake_lan as fake_lan  # the fixtures the native check runs on
from tests.support.native_app import held_spool, lan_row
from tests.support.native_app import kek_file as kek_file
from tests.support.native_app import native_app as native_app
from tests.support.native_app import two_colours as two_colours

pytestmark = [pytest.mark.requires_postgres, pytest.mark.usefixtures("recorded_sb_spools")]


@pytest.fixture
def as_the_api_beside_a_print_worker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[FactWorkers]:
    """Child layouts and fact workers, and no file small enough for a thread."""
    monkeypatch.setattr(send, "THREAD_LAYOUT_BYTES", 0)
    monkeypatch.setattr(send, "THREAD_LAYOUT_INFLATED", 0)
    jobs = tmp_path / "layout-jobs"
    jobs.mkdir()
    layouts = use_layouts(ChildLayouts(concurrent=2, directory=jobs, kept=tmp_path, boxes=True))
    workers = FactWorkers(workers=1)
    facts = use_fact_workers(workers)
    bambu3mf.forget_layouts()
    filaments3mf.forget_filaments()
    try:
        yield workers
    finally:
        use_fact_workers(facts)
        workers.close()
        use_layouts(layouts)
        bambu3mf.forget_layouts()
        filaments3mf.forget_filaments()


@native_marks
def test_a_native_check_reads_a_large_files_facts_in_a_fact_worker(
    native_app: TestClient,
    model: str,
    fake_lan: FakeLan,
    as_the_api_beside_a_print_worker: FactWorkers,
) -> None:
    """The check answers as it does with its own readers, the file's facts came from
    one worker read, and a second check of the same file asks no worker."""
    workers = as_the_api_beside_a_print_worker
    row = lan_row(native_app, fake_lan)
    held_spool(native_app)
    output = make_output(native_app, model)

    first = native_check(native_app, output, row)
    again = native_check(native_app, output, row)

    assert workers.read == 1
    assert first["errors"] == again["errors"]
    assert "cannot be read" not in " ".join(first["errors"])
