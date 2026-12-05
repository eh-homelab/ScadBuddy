"""Printing to a Bambuddy virtual printer (#9494): which ones the dialog lists, why one
cannot take a print, the route a run on one takes, and the TLS check against Bambuddy's
CA. No printer or virtual printer is contacted."""

from __future__ import annotations

import dataclasses
import hashlib
import io
import json
import socket
import ssl
import threading
import uuid
import zipfile
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, cast

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from temporalio.testing import ActivityEnvironment

from scadbuddy.bambuddy.filaments import SpoolOption
from scadbuddy.bambuddy.print_run import RunRefusalError, registry_printer, run_route
from scadbuddy.bambuddy.trays import tray_spool_id
from scadbuddy.filament.print_uses import SlotUse
from scadbuddy.library.settings_store import SettingsStore, StoredSettings
from scadbuddy.printers import virtual_dispatch
from scadbuddy.printers.lan import ca_context
from scadbuddy.printers.models import BambuddyView, PrinterRow
from scadbuddy.printers.print_activities import LanActivities, LanDeps
from scadbuddy.printers.reports import PrinterReportStore
from scadbuddy.printers.store import PrinterStore
from scadbuddy.printers.virtual_dispatch import (
    NEEDS_NATIVE_REFUSAL,
    NO_TARGET_REFUSAL,
    PROXY_REFUSAL,
    TooLargeToNarrowError,
    listed_plates,
    only_plate,
    queued_subtask_name,
    unprintable,
    virtual_targets,
    vp_address,
)
from scadbuddy.workflows.print_models import HandedWait, LanHandedStartInput

NOW = datetime.now(UTC)
TARGET = "5f0c3c5e-3b0e-4a44-9b43-2f0d0a3c1111"
VIRTUAL = "5f0c3c5e-3b0e-4a44-9b43-2f0d0a3c2222"
HOT_PATH = {"slicer_backend": "native", "library_backend": "native", "store_backend": "s3"}
REPORT = json.loads(
    (Path(__file__).parents[3] / "e2e-stack" / "fake-printer" / "report.json").read_text()
)["print"]


def target(**fields: Any) -> PrinterRow:
    base: dict[str, Any] = {
        "id": TARGET,
        "serial": "01P00A000009494",
        "name": "H2C",
        "model": "H2C",
        "bambuddy_printer_id": 1,
        "lan_host": "192.168.10.20",
        "lan_cert_sha256": "ab" * 32,
        "has_access_code": True,
        "created_at": NOW,
        "updated_at": NOW,
    }
    return PrinterRow.model_validate({**base, **fields})


def virtual(mode: str = "queue", **view: Any) -> PrinterRow:
    """Prod's virtual printer as `list_virtual_printers` read it on 2026-12-01: "Bambuddy",
    mode queue, model H2C, target the H2C, remote interface 192.168.10.9, running."""
    seen = {
        "seen_at": NOW,
        "name": "Bambuddy",
        "enabled": True,
        "running": True,
        "mode": mode,
        "remote_interface_ip": "192.168.10.9",
        **view,
    }
    return PrinterRow(
        id=VIRTUAL,
        serial="bambuddy-vp-1",
        name="Bambuddy",
        model="H2C",
        kind="bambuddy_virtual",
        bambuddy_vp_id=1,
        forwards_to=TARGET,
        vp_mode=mode,
        bambuddy_view=BambuddyView.model_validate(seen),
        created_at=NOW,
        updated_at=NOW,
    )


class Rows:
    def __init__(self, *rows: PrinterRow) -> None:
        self.rows = {row.id: row for row in rows}

    def get(self, printer_id: str, timeout: float | None = None) -> PrinterRow | None:
        return self.rows.get(printer_id)

    def opens_access_codes(self) -> bool:
        return True


class Reports:
    def __init__(self, seen_at: datetime | None = None) -> None:
        self.seen_at = seen_at or datetime.now(UTC)
        self.asked: list[str] = []

    def get(self, printer_id: str) -> tuple[dict[str, Any], datetime]:
        self.asked.append(printer_id)
        return dict(REPORT), self.seen_at


def test_the_address_is_the_remote_interface_else_a_bound_one() -> None:
    assert vp_address("192.168.10.9", "10.0.0.5") == "192.168.10.9"
    assert vp_address(None, "10.0.0.5") == "10.0.0.5"
    assert vp_address("", "0.0.0.0") is None
    assert vp_address(None, None) is None


def test_prods_virtual_printer_can_take_a_print() -> None:
    assert unprintable(virtual(), target()) is None
    [listed] = virtual_targets([target(), virtual()], native=True)
    assert listed.printer == VIRTUAL and listed.target == TARGET
    # Listed by its own name, as any printer is; the mode is only a detail.
    assert listed.name == "Bambuddy" and listed.mode == "queue"
    assert listed.model == "H2C" and listed.reason is None


def test_a_virtual_printer_turned_off_or_stopped_is_not_listed() -> None:
    assert virtual_targets([target(), virtual(enabled=False)], native=True) == []
    assert virtual_targets([target(), virtual(running=False)], native=True) == []


def test_a_listed_virtual_printer_says_why_it_cannot_take_a_print() -> None:
    assert unprintable(virtual("proxy"), target()) == PROXY_REFUSAL
    assert unprintable(virtual(), None) == NO_TARGET_REFUSAL
    no_code = unprintable(virtual(), target(has_access_code=False))
    assert no_code is not None and "no LAN access code" in no_code
    nowhere = unprintable(virtual(remote_interface_ip=None, bind_ip="0.0.0.0"), target())
    assert nowhere is not None and "no address" in nowhere
    [listed] = virtual_targets([virtual("proxy"), target()], native=True)
    assert listed.reason == PROXY_REFUSAL


def test_off_the_hot_paths_backends_a_virtual_printer_is_listed_with_why_not() -> None:
    """#9494 review: on Bambuddy's backends a run on one is always refused, so the dialog
    must not offer it as printable. Its own reason still comes first."""
    [listed] = virtual_targets([target(), virtual()], native=False)
    assert listed.reason == NEEDS_NATIVE_REFUSAL
    [proxy] = virtual_targets([target(), virtual("proxy")], native=False)
    assert proxy.reason == PROXY_REFUSAL


async def test_off_the_hot_paths_backends_a_read_refuses_a_virtual_printer() -> None:
    """#9494 review: Arrange, a quote and the dialog's check on Bambuddy's backends must
    refuse it as the run does, not judge its target over Bambuddy's path."""
    with pytest.raises(RunRefusalError) as refused:
        await registry_printer(
            VIRTUAL,
            None,
            StoredSettings.model_validate({}),
            Rows(target(), virtual()),  # type: ignore[arg-type]
        )
    assert "its own slicer" in refused.value.detail
    row, bambuddy_id = await registry_printer(
        VIRTUAL,
        None,
        StoredSettings.model_validate(HOT_PATH),
        Rows(target(), virtual()),  # type: ignore[arg-type]
    )
    assert row is not None and row.id == TARGET and bambuddy_id == 1


async def test_a_run_on_a_virtual_printer_is_planned_on_its_target() -> None:
    reports = Reports()
    route = await run_route(
        StoredSettings.model_validate(HOT_PATH),
        Rows(target(), virtual()),  # type: ignore[arg-type]
        reports,  # type: ignore[arg-type]
        printer=VIRTUAL,
        printer_id=None,
    )
    assert route.via is not None and route.via.id == VIRTUAL
    assert route.row is not None and route.row.id == TARGET
    assert route.native and route.path == "native" and route.printer_id == 1
    assert route.status is not None
    assert reports.asked == [TARGET]


async def test_a_target_set_to_bambuddys_path_still_plans_the_hand_over() -> None:
    route = await run_route(
        StoredSettings.model_validate(HOT_PATH),
        Rows(target(preferred_path="bambuddy"), virtual()),  # type: ignore[arg-type]
        Reports(),  # type: ignore[arg-type]
        printer=VIRTUAL,
        printer_id=None,
    )
    assert route.native and route.via is not None


@pytest.mark.parametrize(
    ("rows", "settings", "asked", "says"),
    [
        ((target(), virtual("proxy")), HOT_PATH, None, "proxy"),
        ((virtual(),), HOT_PATH, None, "no target printer"),
        ((target(), virtual()), {}, None, "its own slicer"),
        ((target(), virtual()), HOT_PATH, "bambuddy", "over the LAN only"),
    ],
)
async def test_a_run_a_virtual_printer_cannot_take_is_refused(
    rows: tuple[PrinterRow, ...], settings: dict[str, str], asked: Any, says: str
) -> None:
    with pytest.raises(RunRefusalError) as refused:
        await run_route(
            StoredSettings.model_validate(settings),
            Rows(*rows),  # type: ignore[arg-type]
            Reports(),  # type: ignore[arg-type]
            printer=VIRTUAL,
            printer_id=None,
            asked=asked,
        )
    assert says in refused.value.detail


async def test_a_stale_target_report_is_refused() -> None:
    with pytest.raises(RunRefusalError) as refused:
        await run_route(
            StoredSettings.model_validate(HOT_PATH),
            Rows(target(), virtual()),  # type: ignore[arg-type]
            Reports(datetime.now(UTC) - timedelta(hours=2)),  # type: ignore[arg-type]
            printer=VIRTUAL,
            printer_id=None,
        )
    assert "has not reported over the LAN" in refused.value.detail


# ── the CA check ─────────────────────────────────────────────────────────────────


def _name(common: str) -> x509.Name:
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common)])


def _ca(common: str) -> tuple[ec.EllipticCurvePrivateKey, x509.Certificate]:
    key = ec.generate_private_key(ec.SECP256R1())
    cert = (
        x509.CertificateBuilder()
        .subject_name(_name(common))
        .issuer_name(_name(common))
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(NOW - timedelta(days=1))
        .not_valid_after(NOW + timedelta(days=30))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=True,
                crl_sign=True,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .sign(key, hashes.SHA256())
    )
    return key, cert


def _leaf(
    ca_key: ec.EllipticCurvePrivateKey, ca: x509.Certificate
) -> tuple[ec.EllipticCurvePrivateKey, x509.Certificate]:
    """A leaf as Bambuddy signs one: CN the virtual printer's serial, no host name."""
    key = ec.generate_private_key(ec.SECP256R1())
    cert = (
        x509.CertificateBuilder()
        .subject_name(_name("09400A391800001"))
        .issuer_name(ca.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(NOW - timedelta(days=1))
        .not_valid_after(NOW + timedelta(days=30))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .sign(ca_key, hashes.SHA256())
    )
    return key, cert


def _pem(cert: x509.Certificate) -> str:
    return cert.public_bytes(serialization.Encoding.PEM).decode()


def _handshake(tmp_path: Path, trusted: str) -> None:
    """A TLS handshake with a server that presents a leaf of Bambuddy's CA and the CA
    as its chain, as a virtual printer does; ``trusted`` is the client's CA."""
    ca_key, ca = _ca("Bambuddy CA")
    key, leaf = _leaf(ca_key, ca)
    chain = tmp_path / "chain.pem"
    chain.write_text(_pem(leaf) + _pem(ca))
    key_file = tmp_path / "key.pem"
    key_file.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_context.load_cert_chain(chain, key_file)
    near, far = socket.socketpair()
    far.settimeout(5)
    near.settimeout(5)

    def serve() -> None:
        try:
            with server_context.wrap_socket(far, server_side=True):
                pass
        except (ssl.SSLError, OSError):
            pass

    server = threading.Thread(target=serve)
    server.start()
    try:
        context = ca_context(trusted.replace("CA_PEM", _pem(ca)))
        with context.wrap_socket(near):
            pass
    finally:
        server.join(5)


def test_a_leaf_bambuddys_ca_signed_is_trusted(tmp_path: Path) -> None:
    _handshake(tmp_path, "CA_PEM")


def test_a_leaf_another_ca_signed_is_refused(tmp_path: Path) -> None:
    _, other = _ca("Another CA")
    with pytest.raises(ssl.SSLCertVerificationError):
        _handshake(tmp_path, _pem(other))


def test_the_target_reports_a_queued_file_by_its_name_less_the_suffix() -> None:
    """#9500: Bambuddy uploads a queued file to the target as ``derive_remote_filename``
    names it, and starts it with that name less ``.3mf`` and ``.gcode`` as its
    ``subtask_name`` (v1.3.2, `virtual_dispatch` module docstring)."""
    assert queued_subtask_name("scadbuddy-0a1b2c3d-p1.3mf") == "scadbuddy-0a1b2c3d-p1"
    assert queued_subtask_name("scadbuddy-0a1b2c3d-p2-c3.3mf") == "scadbuddy-0a1b2c3d-p2-c3"
    assert queued_subtask_name("Cube plate.gcode.3mf.3mf") == "Cube_plate"


def _plate(index: int, grams: str) -> str:
    return (
        f'  <plate>\n    <metadata key="index" value="{index}"/>\n'
        f'    <filament id="{index}" type="PLA" used_m="1.20" used_g="{grams}"/>\n  </plate>\n'
    )


def _slice_info(*plates: str) -> str:
    """Bambu Studio's ``slice_info.config`` shape (``bbs_3mf.cpp``
    ``_add_slice_info_config_file_to_archive``): one ``<plate>`` per sliced plate."""
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n<config>\n  <header>\n'
        '    <header_item key="X-BBL-Client-Type" value="slicer"/>\n  </header>\n'
        + "".join(plates)
        + "</config>\n"
    )


def _sliced(info: str | None) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
        if info is not None:
            archive.writestr("Metadata/slice_info.config", info)
        archive.writestr("Metadata/plate_1.gcode", "; plate 1\n" * 500)
        archive.writestr("Metadata/plate_2.gcode", "; plate 2\n" * 500)
        archive.writestr("3D/3dmodel.model", "<model/>")
    return out.getvalue()


def test_a_hand_over_keeps_the_plates_own_entry_alone() -> None:
    """#9500: a queue virtual printer queues each plate ``slice_info.config`` lists, so a
    file that lists two goes with its plate's own alone. Every other member is as it was,
    and the MD5 and size are the copy's."""
    original = _sliced(_slice_info(_plate(1, "3.50"), _plate(2, "7.25")))
    assert listed_plates(io.BytesIO(original)) == [1, 2]
    out = io.BytesIO()
    copied = only_plate(io.BytesIO(original), 2, out)
    assert copied is not None
    data = out.getvalue()
    assert copied == (hashlib.md5(data, usedforsecurity=False).hexdigest(), len(data))
    assert listed_plates(io.BytesIO(data)) == [2]
    with (
        zipfile.ZipFile(io.BytesIO(original)) as before,
        zipfile.ZipFile(io.BytesIO(data)) as after,
    ):
        assert after.namelist() == before.namelist()
        for name in before.namelist():
            if name != "Metadata/slice_info.config":
                assert after.read(name) == before.read(name)
                assert after.getinfo(name).compress_type == zipfile.ZIP_DEFLATED
        assert b'used_g="7.25"' in after.read("Metadata/slice_info.config")


def test_a_file_that_lists_its_plate_alone_goes_as_it_is() -> None:
    """A native slice lists its plate alone (`virtual_dispatch` module docstring): it, a
    file with no ``slice_info.config``, and a plate the file does not list go
    unchanged."""
    native = _sliced(_slice_info(_plate(2, "7.25")))
    both = _sliced(_slice_info(_plate(1, "3.50"), _plate(2, "7.25")))
    for payload, plate in ((native, 2), (_sliced(None), 1), (both, 3)):
        out = io.BytesIO()
        assert only_plate(io.BytesIO(payload), plate, out) is None
        assert out.getvalue() == b""


def test_a_file_too_large_to_inflate_is_refused_before_any_copy(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The members' declared sizes bound what `only_plate` inflates: over
    `NARROW_INFLATED_MAX`, it writes nothing."""
    both = _sliced(_slice_info(_plate(1, "3.50"), _plate(2, "7.25")))
    with zipfile.ZipFile(io.BytesIO(both)) as archive:
        total = sum(member.file_size for member in archive.infolist())
    monkeypatch.setattr(virtual_dispatch, "NARROW_INFLATED_MAX", total - 1)
    out = io.BytesIO()
    with pytest.raises(TooLargeToNarrowError):
        only_plate(io.BytesIO(both), 2, out)
    assert out.getvalue() == b""
    monkeypatch.setattr(virtual_dispatch, "NARROW_INFLATED_MAX", total)
    assert only_plate(io.BytesIO(both), 2, out) is not None


class ScriptedReports:
    """The target's stored reports, one per read, the last one again once they run out."""

    def __init__(self, reports: Sequence[tuple[dict[str, Any], datetime] | None]) -> None:
        self.reports = list(reports)
        self.reads = 0

    def get(self, printer_id: str) -> tuple[dict[str, Any], datetime] | None:
        self.reads += 1
        return self.reports.pop(0) if len(self.reports) > 1 else self.reports[0]


class Uses:
    def __init__(self) -> None:
        self.recorded: list[tuple[str, str, list[SlotUse]]] = []

    async def record_uses(self, run_id: str, subtask: str, uses: Sequence[SlotUse]) -> int:
        self.recorded.append((run_id, subtask, list(uses)))
        return len(uses)

    async def settle_uses(self, run_id: str, stages: Sequence[str]) -> bool:
        return False


async def test_a_handed_copy_starts_when_the_targets_report_names_it() -> None:
    """#9500: a copy a queue virtual printer took is a LAN start once the target's own
    report names it, whichever copy that is, at that report's time. Its use of the SB
    spool in its tray is booked then, as ``lan_print`` books one. A report of another
    print books nothing."""
    spool = uuid.uuid4()
    option = SpoolOption(
        spool_id=tray_spool_id(0, 1), material="PLA", tray_only=True, sb_spool_id=spool
    )
    first = HandedWait(
        subtask_name="scadbuddy-run9500-p1",
        plate_id=1,
        spools={1: option},
        grams_by_slot={1: 3.5, 2: 1.0},
        length_by_slot={1: 1.2},
        sliced_library_file_id=77,
    )
    second = first.model_copy(update={"subtask_name": "scadbuddy-run9500-p1-c2"})
    at = datetime(2026, 12, 4, 9, 30, tzinfo=UTC)
    reports = ScriptedReports(
        [
            None,
            (dict(REPORT, gcode_state="RUNNING", subtask_name="someone-elses"), at),
            (dict(REPORT, gcode_state="RUNNING", subtask_name=second.subtask_name), at),
        ]
    )
    uses = Uses()
    deps = LanDeps(
        printers=cast(PrinterStore, None),
        settings_store=cast(SettingsStore, None),
        reports=cast(PrinterReportStore, reports),
        uses=uses,
        wait_poll=0,
    )
    started = await ActivityEnvironment().run(
        LanActivities(deps).lan_handed_start,
        LanHandedStartInput(printer=TARGET, run_id="run-9500", waiting=[first, second]),
    )
    assert reports.reads == 3
    assert started.subtask_name == second.subtask_name and started.started_at == at
    assert (started.run_id, started.plate_id) == ("run-9500", 1)
    assert started.grams_by_slot == {1: 3.5, 2: 1.0}
    assert started.sliced_library_file_id == 77
    [(run_id, subtask, booked)] = uses.recorded
    assert (run_id, subtask) == ("run-9500", second.subtask_name)
    assert booked == [
        SlotUse(slot_id=1, spool_id=spool, grams=3.5, plate_started_at=at, length_m=1.2)
    ]


def _handed_deps(reports: ScriptedReports) -> LanDeps:
    return LanDeps(
        printers=cast(PrinterStore, None),
        settings_store=cast(SettingsStore, None),
        reports=cast(PrinterReportStore, reports),
        uses=Uses(),
        wait_poll=0,
    )


async def test_an_earlier_print_of_the_same_name_is_not_the_copys_start() -> None:
    """#9834: the target still names the copy's ``subtask_name`` from an earlier print
    of that file, and the watch keeps its report's time newer than the hand-over. That
    print running, or ended, is not this copy's start; the copy starts once a report
    shows it running after one that showed it ended."""
    wait = HandedWait(subtask_name="scadbuddy-run9834-p1", plate_id=1, named_before=True)
    named = dict(REPORT, subtask_name=wait.subtask_name)
    at = datetime(2026, 12, 4, 9, 0, tzinfo=UTC)
    reports = ScriptedReports(
        [
            (dict(named, gcode_state="RUNNING"), at),
            (dict(named, gcode_state="FINISH"), at + timedelta(seconds=10)),
            (dict(named, gcode_state="FINISH"), at + timedelta(seconds=20)),
            (dict(named, gcode_state="PREPARE"), at + timedelta(seconds=30)),
        ]
    )
    beats: list[Any] = []
    env = ActivityEnvironment()
    env.on_heartbeat = lambda *details: beats.append(details)
    started = await env.run(
        LanActivities(_handed_deps(reports)).lan_handed_start,
        LanHandedStartInput(printer=TARGET, run_id="run-9834", waiting=[wait]),
    )
    assert reports.reads == 4
    assert started.subtask_name == wait.subtask_name
    assert started.started_at == at + timedelta(seconds=30)
    assert beats == [([],), ([wait.subtask_name],), ([wait.subtask_name],)]


async def test_a_retried_wait_keeps_the_earlier_prints_end() -> None:
    """#9834: an attempt tried again after its last heartbeat saw the earlier print end
    takes the copy's next running report as its start."""
    wait = HandedWait(subtask_name="scadbuddy-run9834-p1", plate_id=1, named_before=True)
    at = datetime(2026, 12, 4, 9, 0, tzinfo=UTC)
    running = dict(REPORT, gcode_state="RUNNING", subtask_name=wait.subtask_name)
    env = ActivityEnvironment()
    env.info = dataclasses.replace(env.info, heartbeat_details=[[wait.subtask_name]])
    started = await env.run(
        LanActivities(_handed_deps(ScriptedReports([(running, at)]))).lan_handed_start,
        LanHandedStartInput(printer=TARGET, run_id="run-9834", waiting=[wait]),
    )
    assert started.started_at == at


async def test_a_copy_that_starts_and_ends_between_two_reads_is_matched_by_its_task_id() -> None:
    """#9878: the target reads ``FINISH`` under the copy's name for its earlier print, and
    ``FINISH`` again for the copy, which started and ended between two reads. The copy's
    report names another ``task_id`` than the earlier print's, so it is the start."""
    wait = HandedWait(
        subtask_name="scadbuddy-run9878-p1", plate_id=1, named_before=True, task_before="9091"
    )
    named = dict(REPORT, subtask_name=wait.subtask_name, gcode_state="FINISH")
    at = datetime(2026, 12, 5, 9, 0, tzinfo=UTC)
    reports = ScriptedReports(
        [
            (dict(named, task_id="9091"), at),
            (dict(named, task_id="9092"), at + timedelta(seconds=10)),
        ]
    )
    started = await ActivityEnvironment().run(
        LanActivities(_handed_deps(reports)).lan_handed_start,
        LanHandedStartInput(printer=TARGET, run_id="run-9878", waiting=[wait]),
    )
    assert reports.reads == 2
    assert started.subtask_name == wait.subtask_name
    assert started.started_at == at + timedelta(seconds=10)


class _WaitedError(Exception):
    """Ends a ``lan_handed_start`` that would wait for the workflow's bound."""


@pytest.mark.parametrize(
    ("task_before", "later"),
    [("9091", "9091"), (None, "9092"), ("9091", "0"), ("9091", None)],
)
async def test_a_short_copy_is_not_matched_without_a_new_task_id(
    task_before: str | None, later: str | None
) -> None:
    """#9878: without a ``task_id`` known on both sides that differs, a ``FINISH`` then
    ``FINISH`` under the copy's name is its earlier print still: no start is recorded, and
    the wait goes on to the workflow's bound."""
    wait = HandedWait(
        subtask_name="scadbuddy-run9878-p1",
        plate_id=1,
        named_before=True,
        task_before=task_before,
    )
    named = dict(REPORT, subtask_name=wait.subtask_name, gcode_state="FINISH", task_id="9091")
    second = {key: value for key, value in named.items() if key != "task_id"}
    if later is not None:
        second["task_id"] = later
    at = datetime(2026, 12, 5, 9, 0, tzinfo=UTC)
    reports = ScriptedReports([(named, at), (second, at + timedelta(seconds=10))])
    deps = _handed_deps(reports)
    beats: list[Any] = []

    def beat(*details: Any) -> None:
        beats.append(details)
        if len(beats) == 3:
            raise _WaitedError

    env = ActivityEnvironment()
    env.on_heartbeat = beat
    with pytest.raises(_WaitedError):
        await env.run(
            LanActivities(deps).lan_handed_start,
            LanHandedStartInput(printer=TARGET, run_id="run-9878", waiting=[wait]),
        )
    assert reports.reads == 3
    assert cast(Uses, deps.uses).recorded == []
