"""The app on the hot path's backends (the S3 store, the native library and the native
slicer) with the fake printer linked over the LAN, for tests that run a native check,
slice or print, and the profile tree and settings it starts with."""

from __future__ import annotations

import base64
import json
import os
import shutil
import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
import respx
import trimesh
from fastapi.testclient import TestClient

from scadbuddy.api.deps import STATE_ATTR
from scadbuddy.bambuddy.trays import tray_spool_id
from scadbuddy.core.settings import Settings
from scadbuddy.filament.component import FILAMENT, Filament
from scadbuddy.filament.models import Material, Spool, SpoolCreate, SpoolEventAdd
from scadbuddy.filament.unknown_tray_rows import PoolUnknownTrays, UnknownSpoolRef
from scadbuddy.library.settings_store import S3Settings
from scadbuddy.main import create_app
from scadbuddy.printers.component import PRINTERS, Printers
from scadbuddy.printers.models import LanLink, PrinterCreate, PrinterPatch
from tests.api.conftest import set_fake_env
from tests.api.test_send import configure
from tests.conftest import write_openscad_3mf
from tests.slicing.conftest import PROFILES
from tests.support.fake_lan import FakeLan, running_fake_lan
from tests.support.fake_slicer import INTERNAL
from tests.support.printers import MERGED_BY

#: The fake printer's tagged tray (AMS 0 tray 0, its ``report.json``) and untagged one.
TAGGED_UUID = "5CADB0DDF1A7E5000000000000000001"
TAGGED = tray_spool_id(0, 0)
UNTAGGED = tray_spool_id(0, 1)

#: The presets the recorded H2C catalogue resolves the dialog's choices to (`body()`),
#: by their setting ids.
DIALOG_PRESETS = {
    "machine": ["GM042"],
    "process": ["GP243"],
    "filament": ["GFSG00_24", "GFSA05_21", "GFSA00", "GFSL99", "GFSG00"],
}
_LISTS = {"machine": "machine_list", "process": "process_list", "filament": "filament_list"}
_ROOTS = {
    "machine": "fdm_machine_root",
    "process": "fdm_process_root",
    "filament": "fdm_filament_root",
}


def app_state(client: TestClient) -> Any:
    """The app's state, its components and stores."""
    return getattr(client.app.state, STATE_ATTR)  # type: ignore[attr-defined]


def dialog_profiles(root: Path) -> Path:
    """The test vendor tree, plus one preset per id the dialog's plan names."""
    shutil.copytree(PROFILES, root)
    vendor_file = root / "BBL.json"
    vendor = json.loads(vendor_file.read_text())
    for kind, ids in DIALOG_PRESETS.items():
        for setting_id in ids:
            name = f"Dialog {setting_id}"
            doc = {
                "type": kind,
                "name": name,
                "inherits": _ROOTS[kind],
                "from": "system",
                "instantiation": "true",
                "setting_id": setting_id,
            }
            (root / "BBL" / kind / f"{name}.json").write_text(json.dumps(doc))
            vendor.setdefault(_LISTS[kind], []).append(
                {"name": name, "sub_path": f"{kind}/{name}.json"}
            )
    vendor_file.write_text(json.dumps(vendor))
    return root


@pytest.fixture
def kek_file(tmp_path: Path) -> Path:
    path = tmp_path / "kek"
    path.write_text(base64.b64encode(os.urandom(32)).decode())
    return path


def native_settings(
    settings: Settings, s3: S3Settings, kek_file: Path, profiles: Path, **extra: Any
) -> Settings:
    """``settings`` on the S3 store and the native slicer, with ``profiles`` as its tree."""
    return settings.model_copy(
        update={
            "store_backend": "s3",
            "store_s3_endpoint": s3.endpoint,
            "store_s3_bucket": s3.bucket,
            "store_s3_prefix": s3.prefix,
            "store_s3_access_key_id": s3.access_key_id,
            "store_s3_secret_access_key": s3.secret_access_key,
            "secret_key_file": kek_file,
            "api_internal_url": INTERNAL,
            "slicer_backend": "native",
            "slicer_profiles_dir": profiles,
            **extra,
        }
    )


def tray_profiles(root: Path) -> Path:
    """The dialog's profile tree (`dialog_profiles`), plus a generic PLA for the H2C's
    0.4 nozzle under the untagged tray's ``tray_info_idx`` (``GFL99``), as the image's
    tree has one (Bambu Studio's ``Generic PLA @BBL H2C``), and each H2C preset again for
    the H3C, which Bambu Studio names alike."""
    dialog_profiles(root)
    name = "Generic PLA @BBL H2C"
    doc = {
        "type": "filament",
        "name": name,
        "inherits": "fdm_filament_root",
        "from": "system",
        "instantiation": "true",
        "setting_id": "GFSL99_00",
        "filament_id": "GFL99",
        "compatible_printers": ["Bambu Lab H2C 0.4 nozzle"],
    }
    (root / "BBL" / "filament" / f"{name}.json").write_text(json.dumps(doc))
    vendor_file = root / "BBL.json"
    vendor = json.loads(vendor_file.read_text())
    vendor["filament_list"].append({"name": name, "sub_path": f"filament/{name}.json"})
    for kind in ("machine", "process", "filament"):
        for entry in list(vendor[f"{kind}_list"]):
            if "H2C" not in entry["name"]:
                continue
            text = (root / "BBL" / entry["sub_path"]).read_text()
            twin = json.loads(text.replace("H2C", "H3C"))
            if "setting_id" in twin:
                twin["setting_id"] += "_H3C"
            sub_path = entry["sub_path"].replace("H2C", "H3C")
            (root / "BBL" / sub_path).write_text(json.dumps(twin))
            vendor[f"{kind}_list"].append({"name": twin["name"], "sub_path": sub_path})
    vendor_file.write_text(json.dumps(vendor))
    return root


@pytest.fixture
def two_colours(fake_openscad: str) -> None:
    """The fake openscad renders two colours, so the plan prints from two trays."""
    directory = Path(fake_openscad).parent
    shifted = trimesh.creation.box(extents=(4, 4, 4))
    shifted.apply_translation((0, 0, 5))
    drawn = write_openscad_3mf(
        directory / "drawn-two.3mf",
        [
            ("Color 1", "#F5547CFF", trimesh.creation.box(extents=(10, 10, 5))),
            ("Color 2", "#FFFFFFFF", shifted),
        ],
    )
    set_fake_env(directory, "FAKE_3MF", str(drawn))


@pytest.fixture
def native_app(
    request: pytest.FixtureRequest,
    model: str,
    settings: Settings,
    s3: S3Settings,
    kek_file: Path,
    tmp_path: Path,
    two_colours: None,
) -> Iterator[TestClient]:
    """The app on the hot path's backends, with Bambuddy configured (`configure`), or,
    parametrised ``False`` (``indirect``), with no ``bambuddy_url`` at all (AC2)."""
    profiles = tray_profiles(tmp_path / "profiles")
    app_settings = native_settings(settings, s3, kek_file, profiles, library_backend="native")
    with respx.mock(assert_all_called=False) as router:
        # Loopback (moto's S3, the fake slicer's transfers) passes through; Bambuddy is
        # answered by nothing outside the window, so a call there fails too.
        router.route(host="127.0.0.1").pass_through()
        with TestClient(create_app(app_settings)) as client:
            if getattr(request, "param", True):
                configure(client)
            else:
                assert app_state(client).settings_store.load().bambuddy_url is None
            yield client


@pytest.fixture
def fake_lan(
    native_app: TestClient, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[FakeLan]:
    """The fake printer, run in the app's own loop.

    It answers the print check's unknown-tray read with no trays (#7143). The fake
    printer reports filled trays with no spool (the untagged ones), and the printer
    watch's capture records each as an unknown tray, so a check that ran after the
    capture would refuse and one that ran before it would not: the result would depend on
    runner speed. These suites test the native hot path; the block has its own tests
    (`tests/printers/test_unknown_spool_block.py`)."""

    async def no_trays(self: PoolUnknownTrays, printer_id: str) -> list[UnknownSpoolRef]:
        return []

    monkeypatch.setattr(PoolUnknownTrays, "blocking", no_trays)
    assert native_app.portal is not None
    with native_app.portal.wrap_async_context_manager(
        running_fake_lan(tmp_path / "printer", monkeypatch, print_seconds=2.0)
    ) as lan:
        yield lan


def printers_of(client: TestClient) -> Printers:
    printers: Printers = app_state(client).components.get(PRINTERS)
    return printers


def call_in_loop(client: TestClient, fn: Any, *args: Any, **kwargs: Any) -> Any:
    """``await fn(*args, **kwargs)`` in the app's loop, from a test with no loop."""
    assert client.portal is not None

    async def run() -> Any:
        return await fn(*args, **kwargs)

    return client.portal.call(run)


def lan_row(
    client: TestClient,
    lan: FakeLan,
    *,
    preferred_path: str = "native",
    bambuddy_printer_id: int | None = None,
    model: str = "H2C",
) -> str:
    """A registry row of ``model`` linked to the fake printer over the LAN (and to a Bambuddy
    printer with ``bambuddy_printer_id``), its watch started, and its first report in."""
    printers = printers_of(client)
    row = printers.store.create(PrinterCreate(serial=lan.serial, name=f"Fake {model}", model=model))
    printers.store.link_lan(
        row.id,
        LanLink(host=lan.host, access_code=lan.access_code),
        cert_sha256=lan.cert_sha256,
    )
    if bambuddy_printer_id is not None:
        printers.store.link_bambuddy(row.id, bambuddy_printer_id, by=MERGED_BY)
    printers.store.patch(row.id, PrinterPatch(preferred_path=preferred_path))  # type: ignore[arg-type]
    call_in_loop(client, printers.watches.ensure, row.id)
    deadline = time.monotonic() + 30
    while printers.reports.get(row.id) is None:
        assert time.monotonic() < deadline, "the watch wrote no report"
        time.sleep(0.1)
    return row.id


def held_spool(client: TestClient, *, remaining_g: float = 640.0) -> Spool:
    """SB spool #N in the tagged tray: pink PLA, weighed, its tag bound (#6262), as a
    person or the Bambuddy pull leaves it (outside AC1)."""
    filament: Filament = app_state(client).components.get(FILAMENT)
    pla = next(
        row.id
        for row in filament.catalog.list("materials")
        if isinstance(row, Material) and row.name == "PLA"
    )
    spool = filament.spools.create(
        SpoolCreate(material_id=pla, rgba="#F5547CFF", colour_name="Hot Pink"), actor="test"
    )
    filament.spools.add_event(
        spool.id, SpoolEventAdd(kind="weighed", grams=remaining_g), actor="test"
    )
    filament.spools.bind_tag(spool.id, tray_uuid=TAGGED_UUID, kind="bambu_mifare", actor="test")
    return spool


def run_body(row: str, filaments: dict[str, Any]) -> dict[str, Any]:
    """The dialog's request on the native path: the row, its trays and a 0.4 nozzle."""
    slots = {slot["slot_id"] for slot in filaments["slots"]}
    trays = {1: TAGGED, 2: UNTAGGED}
    return {
        "printer": row,
        "copies": 1,
        "filament_plan": {
            "slots": [{"slot_id": slot, "spool_id": trays[slot]} for slot in sorted(slots)]
        },
        "choices": {"nozzles": [{"size": "0.4"}], "tier": "standard"},
    }
