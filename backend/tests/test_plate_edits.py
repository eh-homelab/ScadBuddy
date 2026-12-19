"""A plate edit saved as a new output (#6276): `library/plate_edits.py`."""

from __future__ import annotations

import uuid
from collections.abc import Callable, Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from temporalio.exceptions import ApplicationError

from scadbuddy.library import plate_edits
from scadbuddy.library.outputs import OutputStore
from scadbuddy.library.plate_edits import (
    INVALID_INPUT,
    ITEM_NOT_FOUND,
    MODEL_NOT_FOUND,
    NOT_ITEM_OUTPUT,
    OP_REFUSED,
    ORDER_REFUSED,
    SLUG_REQUIRED,
    EditInput,
    EditOutput,
    OrderRevisions,
    _result,
    plate_edit_activities,
    rule_warnings,
    save_edit,
)
from scadbuddy.orders.component import OrdersComponent
from scadbuddy.orders.lifecycle import LifecycleError
from scadbuddy.orders.models import Actor
from scadbuddy.orders.store import OrderStore
from scadbuddy.payments.component import PaymentsComponent
from scadbuddy.render.job_models import Job, now
from scadbuddy.render.plate_document import PlateDocument, read_document
from tests.conftest import PgPool
from tests.orders.test_lifecycle import BY, Shop, resolved
from tests.support.plate_document_fixtures import declared_objects
from tests.support.row_outputs import output_store
from tests.support.store import store_pool

pytestmark = pytest.mark.requires_postgres

#: A profile tree that does not exist: the rules take `plate_profiles.CLEARANCES`.
NO_PROFILES = Path("/nonexistent/slicer-profiles")


@pytest.fixture
def outputs(pg_conninfo: str, tmp_path: Path) -> Iterator[OutputStore]:
    with store_pool(pg_conninfo) as pool:
        yield output_store(tmp_path, pool)


async def _no_native() -> None:
    return None


def _exists(slug: str) -> bool:
    return slug == "coaster"


#: Each revision `_REVISED` was asked for: (item, source, output, actor).
REVISED: list[tuple[str, str, str, str]] = []


class _Revised:
    """Revisions that check nothing and note each one asked for in :data:`REVISED`."""

    async def check(self, item_id: str, source: str | None, output_id: str) -> None:
        return None

    async def add(self, item_id: str, source: str, output_id: str, actor: str) -> None:
        REVISED.append((item_id, source, output_id, actor))


_revised = _Revised()


@pytest.fixture(autouse=True)
def _no_revisions() -> Iterator[None]:
    REVISED.clear()
    yield
    REVISED.clear()


async def _source(outputs: OutputStore, tmp_path: Path) -> str:
    """A saved output whose model is `declared_objects`: o1 of two parts, o2 of one."""
    root = tmp_path / "source"
    job = Job(
        id="job-source",
        slug="coaster",
        model_version="abc123",
        state="done",
        created_at=now(),
        result=_result(declared_objects(), 1, root, "abc123"),
    )
    meta = await outputs.save(job, inputs={}, blobs_root=root)
    return meta.id


async def _model(outputs: OutputStore, output_id: str) -> bytes:
    data = await outputs.model_3mf(output_id)
    assert data is not None
    return data


async def _save(
    outputs: OutputStore, source: dict[str, Any], *ops: dict[str, Any], **more: Any
) -> EditOutput:
    body = EditInput.model_validate(
        {"output_id": uuid.uuid4().hex, "source": source, "ops": list(ops), **more}
    )
    return await save_edit(body, outputs, _no_native, _exists, _revised, NO_PROFILES)


async def test_an_edit_is_a_new_output_and_the_source_does_not_change(
    outputs: OutputStore, tmp_path: Path
) -> None:
    source = await _source(outputs, tmp_path)
    before = await _model(outputs, source)

    saved = await _save(
        outputs,
        {"output_id": source},
        {"op": "move", "ids": ["o2"], "delta": [40, 0, 0]},
        name="Moved",
    )

    assert saved.output_id != source and saved.warnings == []
    assert await _model(outputs, source) == before
    meta = outputs.get(saved.output_id)
    assert (meta.slug, meta.name, meta.model_version) == ("coaster", "Moved", "abc123")
    assert outputs.arranged_from(saved.output_id) == [source]
    doc = read_document(await _model(outputs, saved.output_id)).document
    assert doc.objects["o2"].transform[9] == pytest.approx(
        read_document(before).document.objects["o2"].transform[9] + 40
    )


async def test_two_saves_of_one_source_are_two_outputs(
    outputs: OutputStore, tmp_path: Path
) -> None:
    source = await _source(outputs, tmp_path)
    op = {"op": "drop_to_bed", "ids": ["o1"]}

    first = await _save(outputs, {"output_id": source}, op)
    second = await _save(outputs, {"output_id": source}, op)

    assert first.output_id != second.output_id
    assert outputs.existing([first.output_id, second.output_id, source]) == {
        first.output_id,
        second.output_id,
        source,
    }


async def test_a_save_sent_again_answers_the_output_it_wrote(
    outputs: OutputStore, tmp_path: Path
) -> None:
    source = await _source(outputs, tmp_path)
    body = EditInput.model_validate(
        {
            "output_id": uuid.uuid4().hex,
            "source": {"output_id": source},
            "ops": [{"op": "delete", "ids": ["o2"]}],
        }
    )

    first = await save_edit(body, outputs, _no_native, _exists, _revised, NO_PROFILES)
    written = await _model(outputs, first.output_id)
    again = await save_edit(body, outputs, _no_native, _exists, _revised, NO_PROFILES)

    assert again == first
    assert await _model(outputs, first.output_id) == written
    assert len(outputs.ids_for("coaster")) == 2


async def test_an_unknown_setting_is_saved_with_a_warning(
    outputs: OutputStore, tmp_path: Path
) -> None:
    source = await _source(outputs, tmp_path)
    values = {"layer_height": "0.12", "not_a_bambu_key": "7"}

    saved = await _save(
        outputs, {"output_id": source}, {"op": "set_settings", "id": "o1", "values": values}
    )

    assert [(w.kind, w.objects) for w in saved.warnings] == [("unknown_setting", ["o1"])]
    assert "not_a_bambu_key" in saved.warnings[0].detail
    doc = read_document(await _model(outputs, saved.output_id)).document
    assert doc.objects["o1"].settings.items() >= values.items()


async def test_copies_past_the_bed_are_a_warning(outputs: OutputStore, tmp_path: Path) -> None:
    source = await _source(outputs, tmp_path)
    _, check = _activities(outputs)

    checked = await check(
        {
            "source": {"output_id": source},
            "ops": [{"op": "duplicate", "id": "o1", "count": 40}],
        }
    )

    found = [w for w in checked.warnings if w.kind == "off_plate"]
    assert len(found) == 1
    assert found[0].objects


async def test_an_operation_that_cannot_apply_saves_nothing(
    outputs: OutputStore, tmp_path: Path
) -> None:
    source = await _source(outputs, tmp_path)

    with pytest.raises(ApplicationError) as raised:
        await _save(
            outputs,
            {"output_id": source},
            {"op": "drop_to_bed", "ids": ["o1"]},
            {"op": "delete", "ids": ["o9"]},
        )

    assert raised.value.type == OP_REFUSED and raised.value.non_retryable
    assert "operation 1" in str(raised.value)
    assert outputs.ids_for("coaster") == [source]


@pytest.mark.parametrize(
    ("more", "refusal"),
    [({}, SLUG_REQUIRED), ({"slug": "no-such-model"}, MODEL_NOT_FOUND)],
)
async def test_a_library_files_edit_is_filed_under_a_template_that_exists(
    outputs: OutputStore, more: dict[str, str], refusal: str
) -> None:
    with pytest.raises(ApplicationError) as raised:
        await _save(outputs, {"library_file_id": 1_000_000_001}, **more)

    assert raised.value.type == refusal and raised.value.non_retryable


def test_objects_too_close_by_object_are_a_rule_warning() -> None:
    read = read_document(declared_objects())
    doc: PlateDocument = read.document.model_copy(
        update={"process_overrides": {"print_sequence": "by object"}}
    )

    warnings = rule_warnings(doc, read.meshes, "H2C", profiles=NO_PROFILES)

    assert [(w.kind, w.plate, w.rule) for w in warnings] == [
        ("rule", doc.plates[0].id, "hull_clearance")
    ]
    assert sorted(warnings[0].objects) == ["o1", "o2"]
    assert rule_warnings(doc, read.meshes, None, profiles=NO_PROFILES) == []


def test_the_rules_read_the_profile_tree_they_are_given(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    read = read_document(declared_objects())
    roots: list[Path] = []

    def found(printer_model: str | None, *, root: Path) -> None:
        roots.append(root)

    monkeypatch.setattr(plate_edits, "clearances_for", found)

    assert rule_warnings(read.document, read.meshes, "H2C", profiles=tmp_path) == []
    assert roots == [tmp_path]


async def test_an_order_item_gets_a_revision_only_when_named(
    outputs: OutputStore, tmp_path: Path
) -> None:
    source = await _source(outputs, tmp_path)
    op = {"op": "drop_to_bed", "ids": ["o1"]}

    plain = await _save(outputs, {"output_id": source}, op)
    assert REVISED == []

    named = await _save(
        outputs, {"output_id": source}, op, order_item_id="item-1", actor="person@example"
    )
    assert [("item-1", source, named.output_id, "person@example")] == REVISED
    assert named.output_id != plain.output_id


class _Refusing(_Revised):
    async def check(self, item_id: str, source: str | None, output_id: str) -> None:
        raise ApplicationError("moved", NOT_ITEM_OUTPUT, type=ORDER_REFUSED, non_retryable=True)


async def test_an_edit_the_item_refuses_saves_nothing(outputs: OutputStore, tmp_path: Path) -> None:
    source = await _source(outputs, tmp_path)
    body = EditInput.model_validate(
        {
            "output_id": uuid.uuid4().hex,
            "source": {"output_id": source},
            "ops": [{"op": "drop_to_bed", "ids": ["o1"]}],
            "order_item_id": "item-1",
        }
    )

    with pytest.raises(ApplicationError) as raised:
        await save_edit(body, outputs, _no_native, _exists, _Refusing(), NO_PROFILES)

    assert raised.value.type == ORDER_REFUSED
    assert outputs.existing([body.output_id]) == set()
    assert REVISED == []


class _Lifecycle:
    def __init__(self, refusal: LifecycleError | None = None) -> None:
        self.calls: list[tuple[str, str, Actor, str, str]] = []
        self.refusal = refusal

    def add_revision(
        self, order_id: str, item_id: str, by: Actor, *, output_id: str, from_output: str
    ) -> None:
        if self.refusal is not None:
            raise self.refusal
        self.calls.append((order_id, item_id, by, output_id, from_output))

    def check_revision(
        self, order_id: str, item_id: str, *, output_id: str, from_output: str
    ) -> None:
        if self.refusal is not None:
            raise self.refusal


class _Linking:
    def __init__(self) -> None:
        self.orders: list[str] = []

    async def run_linking(self, order_id: str, call: Callable[[], object]) -> object:
        self.orders.append(order_id)
        return call()


def _revisions_with(
    items: dict[str, str | None], lifecycle: _Lifecycle, linking: _Linking
) -> OrderRevisions:
    """`OrderRevisions` over items by id (each with the output it names) on order ``ord-1``."""
    store = SimpleNamespace(
        item=lambda item_id: (
            SimpleNamespace(order_id="ord-1", output_id=items[item_id])
            if item_id in items
            else None
        )
    )
    orders = SimpleNamespace(store=store, lifecycle=lifecycle)
    payments = SimpleNamespace(service=linking)
    return OrderRevisions(cast(OrdersComponent, orders), cast(PaymentsComponent, payments))


async def test_the_revision_is_linked_and_checked_against_the_source() -> None:
    lifecycle, linking = _Lifecycle(), _Linking()
    revisions = _revisions_with({"item-1": "src-1"}, lifecycle, linking)

    await revisions.add("item-1", "src-1", "out-1", "person@example")
    await revisions.add("item-1", "src-1", "out-2", "service:agent")

    assert lifecycle.calls == [
        ("ord-1", "item-1", Actor(kind="browser", principal="person@example"), "out-1", "src-1"),
        ("ord-1", "item-1", Actor(kind="agent", principal="service:agent"), "out-2", "src-1"),
    ]
    assert linking.orders == ["ord-1", "ord-1"]
    with pytest.raises(ApplicationError) as raised:
        await revisions.add("item-9", "src-1", "out-1", "person@example")
    assert raised.value.type == ITEM_NOT_FOUND and raised.value.non_retryable


async def test_the_check_takes_only_an_edit_of_the_items_output() -> None:
    revisions = _revisions_with({"item-1": "src-1"}, _Lifecycle(), _Linking())

    await revisions.check("item-1", "src-1", "out-1")
    # Sent again after the revision named the new output.
    await revisions.check("item-1", "src-1", "src-1")
    for source in ("src-other", None):
        with pytest.raises(ApplicationError) as raised:
            await revisions.check("item-1", source, "out-1")
        assert raised.value.type == ORDER_REFUSED and raised.value.non_retryable
        assert raised.value.details == (NOT_ITEM_OUTPUT,)
    with pytest.raises(ApplicationError) as missing:
        await revisions.check("item-9", "src-1", "out-1")
    assert missing.value.type == ITEM_NOT_FOUND


async def test_a_lifecycle_refusal_keeps_its_slug() -> None:
    refusal = LifecycleError("item_custom", "a custom item has no design")
    revisions = _revisions_with({"item-1": None}, _Lifecycle(refusal), _Linking())

    with pytest.raises(ApplicationError) as raised:
        await revisions.add("item-1", "out-1", "out-2", "person@example")

    assert raised.value.type == ORDER_REFUSED and raised.value.non_retryable
    assert raised.value.details == ("item_custom",)


async def test_the_check_refuses_what_the_lifecycle_refuses() -> None:
    refusal = LifecycleError("order_cancelled", "order O-1 is cancelled")
    revisions = _revisions_with({"item-1": "src-1"}, _Lifecycle(refusal), _Linking())

    with pytest.raises(ApplicationError) as raised:
        await revisions.check("item-1", "src-1", "out-1")

    assert raised.value.type == ORDER_REFUSED and raised.value.non_retryable
    assert raised.value.details == ("order_cancelled",)


async def test_a_revision_the_order_refuses_saves_no_output(
    outputs: OutputStore, tmp_path: Path, pg_pool: PgPool
) -> None:
    """#10859: an ended order and a settled item refuse the revision before the edit
    saves its output, so no output is left behind."""
    source = await _source(outputs, tmp_path)
    shop = Shop(OrderStore(pg_pool))
    ended = shop.order()
    of_ended = shop.lifecycle.add_item(ended.id, BY, resolved(), output_id=source, quantity=1)
    shop.lifecycle.cancel_order(ended.id, BY)
    still_open = shop.order()
    settled = shop.lifecycle.add_item(still_open.id, BY, resolved(), output_id=source, quantity=1)
    shop.item(still_open)  # keeps the order open once `settled` is cancelled
    shop.lifecycle.cancel_item(still_open.id, settled.id, BY)
    orders = SimpleNamespace(store=shop.rows, lifecycle=shop.lifecycle)
    revisions = OrderRevisions(
        cast(OrdersComponent, orders), cast(PaymentsComponent, SimpleNamespace())
    )

    for item_id, slug in ((of_ended.id, "order_cancelled"), (settled.id, "item_not_open")):
        body = EditInput.model_validate(
            {
                "output_id": uuid.uuid4().hex,
                "source": {"output_id": source},
                "ops": [{"op": "drop_to_bed", "ids": ["o1"]}],
                "order_item_id": item_id,
            }
        )
        with pytest.raises(ApplicationError) as raised:
            await save_edit(body, outputs, _no_native, _exists, revisions, NO_PROFILES)
        assert raised.value.type == ORDER_REFUSED
        assert raised.value.details == (slug,)
        assert outputs.existing([body.output_id]) == set()


def _activities(outputs: OutputStore) -> list[Callable[..., Any]]:
    made = plate_edit_activities(
        lambda: outputs, _no_native, _exists, lambda: _revised, lambda: NO_PROFILES
    )
    return cast(list[Callable[..., Any]], made)


async def test_the_check_answers_the_warnings_and_saves_nothing(
    outputs: OutputStore, tmp_path: Path
) -> None:
    source = await _source(outputs, tmp_path)
    _, check = _activities(outputs)
    values = {"not_a_bambu_key": "1"}

    checked = await check(
        {
            "source": {"output_id": source},
            "ops": [{"op": "set_settings", "id": "o2", "values": values}],
        }
    )

    assert [(w.kind, w.objects) for w in checked.warnings] == [("unknown_setting", ["o2"])]
    assert outputs.ids_for("coaster") == [source]


@pytest.mark.parametrize(
    "raw",
    [
        [],
        {"source": {"output_id": "a1"}, "ops": [{"op": "fly"}]},
        {"source": {}, "ops": []},
        {"output_id": "not-hex", "source": {"output_id": "a1"}, "ops": []},
    ],
)
async def test_an_input_that_is_not_an_edit_is_invalid_input(
    outputs: OutputStore, raw: Any
) -> None:
    save, _ = _activities(outputs)

    with pytest.raises(ApplicationError) as raised:
        await save(raw)

    assert raised.value.type == INVALID_INPUT and raised.value.non_retryable
