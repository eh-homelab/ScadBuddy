"""Printing to a Bambuddy virtual printer (#9494): which ones the dialog lists, why one
cannot take a print, the route a run on one takes, and the TLS check against Bambuddy's
CA. No printer or virtual printer is contacted."""

from __future__ import annotations

import json
import socket
import ssl
import threading
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from scadbuddy.bambuddy.print_run import RunRefusalError, registry_printer, run_route
from scadbuddy.library.settings_store import StoredSettings
from scadbuddy.printers.lan import ca_context
from scadbuddy.printers.models import BambuddyView, PrinterRow
from scadbuddy.printers.virtual_dispatch import (
    NEEDS_NATIVE_REFUSAL,
    NO_TARGET_REFUSAL,
    PROXY_REFUSAL,
    unprintable,
    virtual_targets,
    vp_address,
)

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
