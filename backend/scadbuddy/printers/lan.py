"""ScadBuddy's own LAN connection to a Bambu printer (#3823, plan 2026-10-16, Task 4).

The protocol facts, each cited:

- MQTT over TLS on ``<host>:8883``, user ``bblp``, password the LAN access code; the
  printer publishes on ``device/<serial>/report`` and takes commands on
  ``device/<serial>/request``; ``pushing.pushall`` asks for the whole state, and the P1
  series otherwise reports only what changed; ``print.project_file`` starts a 3MF
  already on the printer (OpenBambuAPI `mqtt.md`,
  https://github.com/Doridian/OpenBambuAPI/blob/main/mqtt.md, read 2026-10-18).
- The file goes over implicit FTPS on ``<host>:990``, user ``bblp`` (OpenBambuAPI
  `ftp.md`, same date). ha-bambulab's ``ImplicitFTP_TLS`` wraps the control socket at
  connect and wraps each data connection reusing the control connection's TLS session
  (https://github.com/greghesp/ha-bambulab, ``pybambu/bambu_client.py``, read
  2026-10-18). Unlike ha-bambulab, the data connection is unwrapped before it closes,
  and the FTPS context stops at TLS 1.2: a printer serves its FTPS at 1.2 only
  (Bambuddy ``backend/app/services/virtual_printer/ftp_server.py:702-713`` at
  maziggy/bambuddy ``0d427510``, read 2026-10-18), and a data connection closed without
  ``close_notify`` under 1.3 is cut short (measured on PR #4177's fake printer and in
  ``tests/printers/test_lan_ftps.py``: 200,000 bytes sent, 98,304 arrived).

Which directory a 3MF goes in and the ``url`` the printer then accepts are not
documented there; Task 7 measured them (`UPLOAD_DIR`, `file_url`) on an H2C, firmware
01.02.00.00, on 2026-10-24: a 3MF stored at ``/<name>`` and named ``ftp://<name>`` in
`project_file_command`, with the four ids ``"0"`` and no ``ams_mapping2``, was answered
``result: SUCCESS`` and ``RUNNING`` 1.8 s later (`tests/printers/test_lan_live.py`).
Once it started, the printer moved the file to ``/cache/<name>.gcode.3mf``: ``/<name>``
is gone, so a start that is tried again uploads again rather than naming it.
Bambuddy does the same (``print_scheduler.py`` "Upload to root directory (not
/cache/)", ``bambu_mqtt.py`` ``start_print``: ``"url": f"ftp://{filename}"``, read in
the deployed image 2026-10-24).

The printer's certificate is self-signed and names no host, so verification is by pin,
never off: `fetch_cert_sha256` reads the leaf certificate's SHA-256 once, when the user
types the access code, and every later connection checks the presented certificate
against it right after the handshake (`pinned_context`). Every connection dials the
address `address.lan_address` checks at that moment (a private LAN address). Nothing here connects
unpinned except `fetch_cert_sha256`, which sends nothing, and a Bambuddy virtual printer's
connections, which are checked against Bambuddy's CA instead (`ca_context`, #9494). No log
record, exception or ``repr`` here carries the access code.
"""

from __future__ import annotations

import asyncio
import ftplib
import hashlib
import hmac
import json
import logging
import re
import socket
import ssl
import threading
from collections.abc import AsyncIterator, Callable
from contextlib import AsyncExitStack, suppress
from datetime import UTC, datetime
from io import BytesIO
from typing import Any, BinaryIO

import aiomqtt

from scadbuddy.bambuddy.options import LanCalibrations
from scadbuddy.printers.address import lan_address
from scadbuddy.printers.lan_commands import matches
from scadbuddy.printers.lan_models import LanReport, ProjectFile

MQTT_PORT = 8883
FTPS_PORT = 990
USERNAME = "bblp"
_SHA256 = re.compile(r"^[0-9a-f]{64}$")
#: How long an FTPS command or block may wait.
FTP_TIMEOUT = 30.0
FTP_BLOCK = 64 * 1024
#: Where a 3MF is stored for ``print.project_file`` (Task 7, measured; module docstring).
UPLOAD_DIR = "/"
#: How long an upload waits for the printer's answer to its ``close_notify``. Some
#: printers never send one (ha-bambulab skips the unwrap for that reason); the ``226``
#: reply, not the close, says the file arrived.
UNWRAP_TIMEOUT = 5.0
#: MQTT keepalive: paho sends a PINGREQ after this long with no traffic and closes the
#: link at its next check without a PINGRESP, so a live link has had inbound traffic
#: within two keepalives (paho 2.1 ``_check_keepalive``). The watch stamps its touch
#: with that bound (`watch.LINK_PROOF`).
KEEPALIVE = 10
#: How long an MQTT connect, or any one MQTT operation, may take (aiomqtt's ``timeout``).
MQTT_TIMEOUT = 10.0
#: What a `LanPrinter.request` with a deadline keeps of it for the close: its reply wait
#: ends this long before the deadline, and the close ends by the deadline.
CLOSE_RESERVE = 0.5

logger = logging.getLogger(__name__)
#: paho's own logger, for aiomqtt: at DEBUG it logs the SUBSCRIBE topic, which names the
#: serial, so it never goes below WARNING whatever the process's level.
_MQTT_LOGGER = logging.getLogger("scadbuddy.printers.lan.mqtt")
_MQTT_LOGGER.setLevel(logging.WARNING)


class FileTooLargeError(Exception):
    """A download past its ``max_bytes``: the read stops there."""

    def __init__(self, max_bytes: int) -> None:
        super().__init__(f"the file is larger than {max_bytes} bytes")
        self.max_bytes = max_bytes


class DownloadCancelledError(Exception):
    """A download whose caller stopped waiting (a cancelled `LanPrinter.download`): its
    session is cut, and its thread stops and closes the connection."""


class CertificateMismatchError(ssl.SSLError):
    """The printer presented a certificate other than the one pinned when it was linked
    (a firmware reset, or another device at that address). Re-link it to pin again."""

    def __init__(self) -> None:
        super().__init__(
            "the printer's certificate is not the one pinned when it was linked;"
            " link it again to trust the new one"
        )


def cert_sha256(der: bytes) -> str:
    return hashlib.sha256(der).hexdigest()


def fetch_cert_sha256(host: str, port: int = MQTT_PORT, timeout: float = 5.0) -> str:
    """The SHA-256 (hex) of the DER leaf certificate ``host:port`` presents, read with
    verification off for this one read: what the LAN link pins."""
    pem = ssl.get_server_certificate((host, port), timeout=timeout)
    return cert_sha256(ssl.PEM_cert_to_DER_cert(pem))


def _pinned_socket_class(expected: str) -> type[ssl.SSLSocket]:
    class PinnedSocket(ssl.SSLSocket):
        def do_handshake(self, block: bool = False) -> None:
            super().do_handshake(block)
            der = self.getpeercert(binary_form=True)
            if der is None or not hmac.compare_digest(cert_sha256(der), expected):
                self.close()
                raise CertificateMismatchError()

    return PinnedSocket


def pinned_context(cert_sha256_hex: str) -> ssl.SSLContext:
    """A client context that trusts exactly the certificate whose SHA-256 is given.

    The TLS layer verifies nothing (``CERT_NONE``, no hostname check: the certificate is
    self-signed and names no host); the socket class it makes checks the fingerprint as
    soon as each handshake completes, and a mismatch closes the connection and raises
    `CertificateMismatchError` before anything is sent. paho and ftplib both wrap
    through the context, so the MQTT connection and every FTPS connection are pinned."""
    expected = cert_sha256_hex.lower()
    if not _SHA256.match(expected):
        raise ValueError("a certificate pin is a SHA-256 in hex")
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    context.sslsocket_class = _pinned_socket_class(expected)
    return context


def ftps_context(cert_sha256_hex: str) -> ssl.SSLContext:
    """`pinned_context`, at most TLS 1.2: a printer's FTPS is 1.2 only (Bambuddy
    ``virtual_printer/ftp_server.py:702-713`` at ``0d427510``), and under 1.3 a data
    connection's unread session tickets cut an upload short."""
    context = pinned_context(cert_sha256_hex)
    context.maximum_version = ssl.TLSVersion.TLSv1_2
    return context


def ca_context(ca_pem: str) -> ssl.SSLContext:
    """A client context that trusts only certificates ``ca_pem`` signed: a Bambuddy
    virtual printer's (#9494). Bambuddy signs each virtual printer's leaf with one CA of
    its own and serves the leaf with that CA as its chain, and it makes a new leaf each
    time the virtual printer starts (``CertificateService.generate_certificates`` and
    ``VirtualPrinterInstance.generate_certificates``, maziggy/bambuddy v1.3.2, commit
    b7d894b5), so a pin of the leaf would fail after any restart. The leaf names the
    virtual printer's serial, not its address, so the host name is not checked."""
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_mode = ssl.CERT_REQUIRED
    context.load_verify_locations(cadata=ca_pem)
    return context


def file_url(remote_name: str) -> str:
    """The ``url`` ``print.project_file`` takes for a file in `UPLOAD_DIR` (Task 7)."""
    return f"ftp://{remote_name}"


def pushall_command() -> dict[str, Any]:
    return {"pushing": {"sequence_id": "0", "command": "pushall"}}


#: A three-way calibration on the wire (#8725): off 0, on 1, auto 2. Bambu Studio's
#: ``PrintOption::getValueInt``
#: (https://github.com/bambulab/BambuStudio/blob/23a33758933e712c6041e1f8f135f7d6b50004aa/src/slic3r/GUI/SelectMachine.cpp#L9261-L9272)
#: and Bambuddy's ``_tristate_wire``
#: (https://github.com/maziggy/bambuddy/blob/0d4275107a7349eb34019c7db3e809b20dc4a927/backend/app/services/bambu_mqtt.py#L6110-L6113).
CALIBRATION_WIRE: dict[str, int] = {"off": 0, "on": 1, "auto": 2}


def calibration_fields(calibrations: LanCalibrations, *, dual_nozzle: bool) -> dict[str, Any]:
    """The ``project_file`` keys of the four calibrations (#8725), as Bambuddy's
    ``start_print`` sends them
    (https://github.com/maziggy/bambuddy/blob/0d4275107a7349eb34019c7db3e809b20dc4a927/backend/app/services/bambu_mqtt.py#L6125-L6156).

    - Bed levelling: the bool ``bed_leveling`` (one L; true only for ``on``) and the int
      ``auto_bed_leveling``.
    - Flow dynamics: the bool ``flow_cali`` (true only for ``on``) and the int
      ``extrude_cali_flag``, with ``extrude_cali_manual_mode`` 0.
    - Nozzle offset: the int ``nozzle_offset_cali``; 0 on a printer with one nozzle, as
      Bambuddy sends it. The H3C's rack takes it (``support_nozzle_offset_calibration`` in
      Bambu Studio's ``resources/printers/N10.json`` at v02.09.02.65, and Bambuddy v1.4.0
      sends it there), so ``dual_nozzle`` is true for it.
    - Vibration: the bool ``vibration_cali``.

    Bambu Studio gives its print job the same bool and int pairs (``set_print_config``,
    https://github.com/bambulab/BambuStudio/blob/23a33758933e712c6041e1f8f135f7d6b50004aa/src/slic3r/GUI/SelectMachine.cpp#L3822-L3834).
    Its network plugin writes the JSON, and that plugin is not open source. Bambuddy's
    virtual printer reads these key names from the ``project_file`` that Bambu Studio sends
    (https://github.com/maziggy/bambuddy/blob/0d4275107a7349eb34019c7db3e809b20dc4a927/backend/app/services/virtual_printer/manager.py#L132-L155).
    OpenBambuAPI shows only the bools, and spells bed levelling ``bed_levelling``
    (https://github.com/Doridian/OpenBambuAPI/blob/cc383a2c96576a9f53391c879acfb8dca5c534e4/mqtt.md#L842).
    This sends the key that Bambu Studio sends.

    Measured on the H2C (OTA 01.03.00.00, AHB 02.04.11.98) on 2026-11-29, as #4978
    measured the AMS mapping: a one-colour sliced file from the printer's ``/cache``,
    ``ams_mapping`` [9], ``dual_nozzle`` true. The default start (``auto``, ``auto``,
    ``auto``, vibration on) was ``PREPARE`` at 1.8 s and ``RUNNING`` at 3.7 s, with ``stg``
    [79, 29, 13, 74, 72, 4, 54, 39, 8, 14, 1, 3]. The all-``on`` start (``bed_leveling``
    true, ``auto_bed_leveling`` 1, ``flow_cali`` true, ``extrude_cali_flag`` 1,
    ``nozzle_offset_cali`` 1) was ``PREPARE`` at 1.8 s, with ``stg``
    [29, 13, 74, 72, 4, 54, 39, 8, 14, 1, 3]. Both stage lists queue nozzle offset (39),
    flow dynamics (8), bed levelling (1) and the vibration sweep (3). Each was stopped at
    once."""
    return {
        "bed_leveling": calibrations.bed_levelling == "on",
        "auto_bed_leveling": CALIBRATION_WIRE[calibrations.bed_levelling],
        "flow_cali": calibrations.flow_cali == "on",
        "extrude_cali_flag": CALIBRATION_WIRE[calibrations.flow_cali],
        "extrude_cali_manual_mode": 0,
        "nozzle_offset_cali": (
            CALIBRATION_WIRE[calibrations.nozzle_offset_cali] if dual_nozzle else 0
        ),
        "vibration_cali": calibrations.vibration_cali,
    }


def project_file_command(file: ProjectFile, sequence_id: str) -> dict[str, Any]:
    """``print.project_file``; the four ids are ``"0"`` for a local print (`mqtt.md`).
    ``nozzle_mapping`` only when there is one (hot-path Task 8, `nozzle_mapping.py`), and
    ``ams_mapping2`` only for an AMS-3H (#10333, `ams_mapping.py`), whose trays need it: the
    H2C took a flat ``ams_mapping`` alone as unmapped for its AMS-HT, the other unit whose
    trays are not ``ams_id * 4 + slot`` (`.claude/skills/h2c-print-from-scadbuddy/SKILL.md`,
    HMS ``0703_8012``). The
    calibrations are `calibration_fields`."""
    rack: dict[str, Any] = {}
    if file.nozzle_mapping is not None:
        rack["nozzle_mapping"] = list(file.nozzle_mapping)
    if file.ams_mapping2 is not None:
        rack["ams_mapping2"] = [dict(slot) for slot in file.ams_mapping2]
    return {
        "print": {
            "command": "project_file",
            "sequence_id": sequence_id,
            "url": file.url,
            "param": file.param,
            "subtask_name": file.subtask_name,
            "use_ams": file.use_ams,
            "ams_mapping": list(file.ams_mapping),
            "bed_type": file.bed_type,
            **calibration_fields(file.calibrations, dual_nozzle=file.dual_nozzle),
            "timelapse": file.timelapse,
            "layer_inspect": file.layer_inspect,
            "md5": file.md5,
            "project_id": "0",
            "profile_id": "0",
            "task_id": "0",
            "subtask_id": "0",
            **rack,
        }
    }


#: A tray's RFID keys (`spools.models.clean_tag_uid`, `clean_tray_uuid`).
TAG_KEYS = ("tag_uid", "tray_uuid")


def merge_report(previous: dict[str, Any] | None, delta: dict[str, Any]) -> dict[str, Any]:
    """``delta``'s ``print`` keys over ``previous``'s, a new dict. A key a delta leaves
    out keeps its last value. ``ams`` is merged by `_merge_ams`; every other key,
    ``vt_tray`` and ``vir_slot`` (the external holders) among them, is replaced whole."""
    merged = {**(previous or {}), **delta}
    old, new = (previous or {}).get("ams"), delta.get("ams")
    if isinstance(old, dict) and isinstance(new, dict):
        merged["ams"] = _merge_ams(old, new)
    return merged


def _merge_ams(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    """The ``ams`` block's keys over the old ones. Its units are the delta's when it
    lists them, each merged over the old unit of its ``id``: the H2C sends every unit in
    every report (`tests/printers/test_lan_live.py`), so a unit a list leaves out is
    unplugged. A block with no unit list keeps the old units."""
    merged = {**old, **new}
    units = new.get("ams")
    if isinstance(units, list):
        before = _by_id(old.get("ams"))
        merged["ams"] = [
            _merge_unit(before[unit["id"]], unit)
            if isinstance(unit, dict) and unit.get("id") in before
            else unit
            for unit in units
        ]
    return merged


def _by_id(entries: Any) -> dict[Any, dict[str, Any]]:
    if not isinstance(entries, list):
        return {}
    return {e["id"]: e for e in entries if isinstance(e, dict) and e.get("id") is not None}


def _merge_unit(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    """A unit's keys over the old ones, its trays merged by ``id`` (`_merge_tray`); a
    tray the delta does not list is kept."""
    merged = {**old, **new}
    trays = new.get("tray")
    if isinstance(trays, list):
        before = _by_id(old.get("tray"))
        listed = {t.get("id") for t in trays if isinstance(t, dict)}
        merged["tray"] = [
            _merge_tray(before[tray["id"]], tray)
            if isinstance(tray, dict) and tray.get("id") in before
            else tray
            for tray in trays
        ] + [tray for tray_id, tray in before.items() if tray_id not in listed]
    return merged


def _merge_tray(old: dict[str, Any], new: dict[str, Any]) -> dict[str, Any]:
    """A tray's keys over the old ones (#6897).

    A tray with no material (no ``tray_type``, or a blank one) is taken as sent: the H2C
    reports a pulled or not yet read spool as ``{id, state}``
    (`tests/printers/fixtures/lan-tray-reinsert-h2c.json`), so nothing of the old spool
    survives it.

    Else a key the delta leaves out keeps its value, and the RFID keys (`TAG_KEYS`) keep
    their last real value when the delta's are zero, empty or absent and the tray still
    holds the same material: Bambuddy's slot configure (``ams_filament_setting``) leaves
    the tray showing no tag while the spool stays, and Bambuddy's own merge keeps the tag
    for that reason (``bambu_mqtt.py`` ``_handle_ams_data``, "Periodic AMS updates often
    include empty RFID fields"). A real tag in the delta replaces the old one; a tray of
    another material takes the delta's keys, or none."""
    material = _material(new)
    if not material:
        return new
    merged = {**old, **new}
    if material == _material(old):
        for key in TAG_KEYS:
            if not _real_tag(new.get(key)) and _real_tag(old.get(key)):
                merged[key] = old[key]
    else:
        for key in TAG_KEYS:
            if key in new:
                merged[key] = new[key]
            else:
                merged.pop(key, None)
    return merged


def _material(tray: dict[str, Any]) -> str:
    value = tray.get("tray_type")
    return value.strip() if isinstance(value, str) else ""


def _real_tag(value: Any) -> bool:
    """A tag value with a hex digit other than 0 (zeros are Bambu's "no tag")."""
    return isinstance(value, str) and any(c not in "0" for c in value.strip())


class ImplicitFtpTls(ftplib.FTP_TLS):
    """FTPS with TLS from the first byte (port 990), as ha-bambulab's
    ``ImplicitFTP_TLS``: the control socket is wrapped in the (pinned) context as soon
    as it is set, and each data connection reuses its TLS session.

    `cut` stops the session from another thread (a cancelled `LanPrinter.download`): it
    shuts down the control socket and the current data connection, so a read blocked in
    either raises at once. It uses ``shutdown``, not ``close``: on Linux a ``close`` does
    not wake a ``recv`` another thread is blocked in, and the reading thread still owns
    the close. A socket set after the cut is shut down as it is registered. Only a TCP
    connect still in progress is not cut; it waits at most `FTP_TIMEOUT`. A data
    connection is let go at the final reply, or at the session's `close` when the
    transfer raised and no final reply came. So a cut touches only live sockets, or a
    data connection already closed and not yet let go, whose ``OSError`` `_shut`
    ignores (#6055)."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        self._sock: Any = None
        self._data: socket.socket | None = None
        self._lock = threading.Lock()
        self.is_cut = False
        super().__init__(*args, **kwargs)

    @property
    def sock(self) -> Any:
        return self._sock

    @sock.setter
    def sock(self, value: Any) -> None:
        if value is None or isinstance(value, ssl.SSLSocket):
            self._register("_sock", value)
            return
        self._register("_sock", value)
        wrapped = self.context.wrap_socket(value, do_handshake_on_connect=False)
        self._register("_sock", wrapped)
        wrapped.do_handshake()

    def ntransfercmd(
        self, cmd: str, rest: int | str | None = None
    ) -> tuple[socket.socket, int | None]:
        conn, size = ftplib.FTP.ntransfercmd(self, cmd, rest)
        self._register("_data", conn)
        if self._prot_p:  # type: ignore[attr-defined]
            session = self.sock.session if isinstance(self.sock, ssl.SSLSocket) else None
            conn = self.context.wrap_socket(conn, session=session, do_handshake_on_connect=False)
            self._register("_data", conn)
            conn.do_handshake()
        return conn, size

    def voidresp(self) -> str:
        """Each transfer ends here, after the data connection closes: its final reply
        (the ``226``). Every other reply passes here too, with no data connection."""
        self._register("_data", None)
        return super().voidresp()

    def close(self) -> None:
        try:
            super().close()
        finally:
            self._register("_data", None)

    def _register(self, slot: str, value: socket.socket | None) -> None:
        with self._lock:
            setattr(self, slot, value)
            if self.is_cut and value is not None:
                _shut(value)

    def cut(self) -> None:
        """Stop the session now; safe to call from any thread, and more than once."""
        with self._lock:
            self.is_cut = True
            for held in (self._sock, self._data):
                if held is not None:
                    _shut(held)


def _shut(held: socket.socket) -> None:
    """Shut down ``held``'s connection both ways. It is the plain socket call, not
    `ssl.SSLSocket.shutdown`, which also drops the TLS object a reading thread uses."""
    with suppress(OSError):  # already closed, or not yet connected
        socket.socket.shutdown(held, socket.SHUT_RDWR)


class LanPrinter:
    """One printer over the LAN. Each call opens its own connection; reconnecting after
    a dropped one is the caller's (the watch's activity retries)."""

    def __init__(
        self,
        host: str,
        serial: str,
        access_code: str,
        cert_sha256: str,
        *,
        ca_pem: str | None = None,
    ) -> None:
        self.host = host
        self.serial = serial
        self._access_code = access_code
        self.cert_sha256 = cert_sha256
        #: A Bambuddy virtual printer's CA (`ca_context`), checked in place of the pin.
        self.ca_pem = ca_pem

    def _context(self) -> ssl.SSLContext:
        if self.ca_pem is not None:
            return ca_context(self.ca_pem)
        return pinned_context(self.cert_sha256)

    def __repr__(self) -> str:
        return f"LanPrinter(host={self.host!r})"

    @property
    def report_topic(self) -> str:
        return f"device/{self.serial}/report"

    @property
    def request_topic(self) -> str:
        return f"device/{self.serial}/request"

    async def _client(self) -> aiomqtt.Client:
        """A client for the address `lan_address` checks now: every connect is checked
        again, and dials that address, never the name."""
        return aiomqtt.Client(
            await lan_address(self.host),
            MQTT_PORT,
            username=USERNAME,
            password=self._access_code,
            tls_context=self._context(),
            # The pin or the CA is the check; the certificate names no host.
            tls_insecure=True,
            timeout=MQTT_TIMEOUT,
            keepalive=KEEPALIVE,
            logger=_MQTT_LOGGER,
        )

    async def probe(self, timeout: float = 10.0) -> LanReport:
        """Connect, ask for the whole state, and return the first report."""
        async with asyncio.timeout(timeout):
            async for report in self.reports():
                return report
        raise ConnectionError("the printer closed the connection before it reported")

    async def reports(
        self,
        connected: asyncio.Event | None = None,
        *,
        command: dict[str, Any] | None = None,
    ) -> AsyncIterator[LanReport]:
        """Each report, merged over the ones before, for as long as the connection
        lasts. A message that is not a JSON object with a ``print`` object is skipped.
        ``connected`` is set once the printer has taken the login and the subscription:
        the evidence it is there, before it has said anything. ``command`` is published
        after the ``pushall`` on the same connection, so what it does is reported here
        without a second one (a LAN start, `print_activities.lan_print`)."""
        merged: dict[str, Any] | None = None
        async with await self._client() as client:
            await client.subscribe(self.report_topic)
            if connected is not None:
                connected.set()
            await client.publish(self.request_topic, json.dumps(pushall_command()))
            if command is not None:
                await client.publish(self.request_topic, json.dumps(command))
            async for message in client.messages:
                delta = _print_of(message.payload)
                if delta is None:
                    continue
                merged = merge_report(merged, delta)
                yield LanReport(serial=self.serial, received_at=datetime.now(UTC), print=merged)

    async def request(
        self,
        command: dict[str, Any],
        *,
        name: str,
        seq: str,
        wait: float,
        until: float | None = None,
    ) -> dict[str, Any] | None:
        """Publish ``command`` on a connection of its own and return the first raw
        ``print`` object that answers it (`lan_commands.matches` on ``name`` and ``seq``),
        never merged with another report (#7276). It subscribes before it publishes, so a
        fast reply is not missed. Nothing here writes a report: the printer's watch keeps
        those (`PrinterReportStore`).

        Connect, subscribe and publish share one `MQTT_TIMEOUT` (P30), and what fails
        before the publish is called is raised: nothing was sent. From the publish call on
        the printer may have the command, so a failure or a timeout there, no reply within
        ``wait`` seconds (or by ``until``, the event loop's time, less `CLOSE_RESERVE`),
        or a dropped connection is ``None``. The close ends by ``until`` (else within
        `MQTT_TIMEOUT`); a close that fails or overruns keeps the reply. A connect that
        never got in (cut by `MQTT_TIMEOUT` or failed inside ``__aenter__``) is shut by
        force, as a cut close is (`_force_close`, P31), in one close queued on the loop. A
        cut does not stop aiomqtt's connect in its executor thread. When that connect still
        runs, it queues the close itself when it ends; else the cut queues it
        (`_close_late_connect`, #7616)."""
        loop = asyncio.get_running_loop()
        may_be_sent = False
        reply: dict[str, Any] | None = None
        stack = AsyncExitStack()
        made: aiomqtt.Client | None = None
        try:
            async with asyncio.timeout(MQTT_TIMEOUT):
                made = await self._client()
                cut = _close_late_connect(made)
                try:
                    client = await stack.enter_async_context(made)
                except BaseException:
                    # aiomqtt leaves the socket open when its wait for the CONNACK is
                    # cancelled or times out: nothing was entered, so no close would run.
                    # The cut queues one close on the loop, or lets the connect thread
                    # queue it when that thread still runs (`_close_late_connect`, #7616).
                    cut()
                    raise
                await client.subscribe(self.report_topic)
                may_be_sent = True
                await client.publish(self.request_topic, json.dumps(command))
            left = wait if until is None else min(wait, until - CLOSE_RESERVE - loop.time())
            reply = await self._reply(client, name, seq, max(left, 0.0))
        except (aiomqtt.MqttError, ConnectionError, OSError, TimeoutError):
            if not may_be_sent:
                raise
        finally:
            await _close(stack, made, MQTT_TIMEOUT if until is None else until - loop.time())
        return reply

    @staticmethod
    async def _reply(
        client: aiomqtt.Client, name: str, seq: str, wait: float
    ) -> dict[str, Any] | None:
        """The first message that answers ``name`` under ``seq`` within ``wait``, else
        ``None``; a drop is raised to `request`."""
        try:
            async with asyncio.timeout(wait):
                async for message in client.messages:
                    reply = _print_of(message.payload)
                    if reply is not None and matches(reply, name, seq):
                        return reply
        except TimeoutError:
            return None
        return None

    async def publish(self, command: dict[str, Any]) -> None:
        async with await self._client() as client:
            await client.publish(self.request_topic, json.dumps(command))

    async def upload(self, data: BinaryIO, remote_name: str) -> str:
        """Send ``data`` over implicit FTPS as ``remote_name`` (a path on the printer;
        in `UPLOAD_DIR`, Task 7) and return the md5 (hex) of what was
        sent, which ``print.project_file`` names."""
        address = await lan_address(self.host)
        return await asyncio.to_thread(self._upload, address, data, remote_name)

    async def download(self, remote_name: str, *, max_bytes: int | None = None) -> bytes:
        """``remote_name``'s bytes, read over implicit FTPS (the live test's probe file,
        and the print watcher's copy of a LAN-only printer's job, #4699). Past
        ``max_bytes`` the read stops with `FileTooLargeError`.

        A cancel (a caller's ``wait_for`` that ran out) does not wait for the thread: it
        cuts the session (`ImplicitFtpTls.cut`), so a login or ``RETR`` blocked on the
        printer raises at once, and the thread closes the connection. Only a TCP connect
        still in progress runs on, for at most `FTP_TIMEOUT` (#6049)."""
        address = await lan_address(self.host)
        session = self._session()
        try:
            return await asyncio.to_thread(self._download, address, remote_name, max_bytes, session)
        except asyncio.CancelledError:
            session.cut()
            raise

    def _session(self) -> ImplicitFtpTls:
        """A new FTPS session, not yet connected."""
        if self.ca_pem is not None:
            context = ca_context(self.ca_pem)
            # A virtual printer's FTPS is TLS 1.2 only, as a printer's
            # (``VirtualPrinterFTPServer.start``, maziggy/bambuddy v1.3.2).
            context.maximum_version = ssl.TLSVersion.TLSv1_2
        else:
            context = ftps_context(self.cert_sha256)
        return ImplicitFtpTls(context=context, timeout=FTP_TIMEOUT)

    def _ftps(self, address: str, ftp: ImplicitFtpTls | None = None) -> ImplicitFtpTls:
        """``ftp`` (else a new session) logged in and protected on ``address``; the
        caller closes it."""
        if ftp is None:
            ftp = self._session()
        try:
            ftp.connect(address, FTPS_PORT)
            ftp.login(USERNAME, self._access_code)
            ftp.prot_p()
        except BaseException:
            ftp.close()
            raise
        return ftp

    def _download(
        self,
        address: str,
        remote_name: str,
        max_bytes: int | None = None,
        session: ImplicitFtpTls | None = None,
    ) -> bytes:
        ftp = self._ftps(address, session)
        try:
            out = BytesIO()

            def write(block: bytes) -> None:
                if ftp.is_cut:
                    raise DownloadCancelledError
                out.write(block)
                if max_bytes is not None and out.tell() > max_bytes:
                    raise FileTooLargeError(max_bytes)

            if ftp.is_cut:
                raise DownloadCancelledError
            ftp.retrbinary(f"RETR {remote_name}", write)
            if ftp.is_cut:
                raise DownloadCancelledError
            return out.getvalue()
        finally:
            ftp.close()

    def _upload(self, address: str, data: BinaryIO, remote_name: str) -> str:
        md5 = hashlib.md5(usedforsecurity=False)
        ftp = self._ftps(address)
        try:
            ftp.voidcmd("TYPE I")
            conn = ftp.transfercmd(f"STOR {remote_name}")
            try:
                while block := data.read(FTP_BLOCK):
                    conn.sendall(block)
                    md5.update(block)
                _close_data(conn)
            finally:
                conn.close()
            ftp.voidresp()  # the 226: the printer has the whole file
        finally:
            ftp.close()
        return md5.hexdigest()


async def _close(stack: AsyncExitStack, client: aiomqtt.Client | None, budget: float) -> None:
    """Close a request's MQTT client within ``budget`` seconds. A close that fails or
    overruns is logged, never raised: what the request read stands. A close the budget
    cut is finished by force: its socket is shut at once."""
    try:
        async with asyncio.timeout(max(budget, 0.0)):
            await stack.aclose()
    except (aiomqtt.MqttError, ConnectionError, OSError, TimeoutError) as error:
        logger.info(
            "a LAN command's connection did not close cleanly",
            extra={"error": type(error).__name__},
        )
        if isinstance(error, TimeoutError) and client is not None:
            _force_close(client)


def _close_late_connect(client: aiomqtt.Client) -> Callable[[], None]:
    """Wrap ``client``'s connect, and return the cut for it. The cut queues exactly one
    `_force_close` of ``client`` on the loop, after every ``add_reader`` and ``add_writer``
    that the connect queued.

    aiomqtt's ``__aenter__`` runs paho's blocking connect in an executor thread
    (``await loop.run_in_executor(None, self._client_connect)``, aiomqtt 2.5.1
    ``client.py:779``; ``_client_connect`` at ``client.py:752``). A cut does not stop that
    thread. The thread does not register the socket itself: it queues ``add_reader`` and
    ``add_writer`` on the loop with ``call_soon_threadsafe`` (aiomqtt 2.5.1
    ``client.py:704`` and ``:738``). A close that runs before they are queued frees the fd.
    Then the loop registers a closed fd number (EBADF) or another socket's. For the same
    reason, the thread must not close the socket itself.

    So the close goes on the loop, and one lock orders the cut against the thread:

    - The thread has not started: the cut queues the close. When the thread starts, it
      sees the cut and does not connect.
    - The thread runs: the cut queues nothing. When the connect ends, the thread queues the
      close. ``call_soon_threadsafe`` keeps FIFO order, so the close runs after every
      registration that the thread queued. This includes one that the thread was about to
      queue when the cut came (``client.py:704`` reads ``sock.fileno()`` before it queues
      ``add_reader``).
    - The thread has finished: its registrations are queued, so the cut queues the close.

    This sets an attribute on this one instance only, and reaches into aiomqtt's private
    names, as `_force_close` does (#7616)."""
    loop = asyncio.get_running_loop()
    lock = threading.Lock()
    started = finished = is_cut = False
    connect = client._client_connect

    def connect_then_close_if_cut() -> None:
        nonlocal started, finished
        with lock:
            if is_cut:
                return  # the cut queued the close
            started = True
        try:
            connect()
        finally:
            with lock:
                finished = True
                close = is_cut
            if close:
                with suppress(RuntimeError):  # the loop is closed
                    loop.call_soon_threadsafe(_force_close, client)

    def cut() -> None:
        nonlocal is_cut
        with lock:
            is_cut = True
            running = started and not finished
        if not running:
            loop.call_soon(_force_close, client)

    client._client_connect = connect_then_close_if_cut  # type: ignore[method-assign]
    return cut


def _force_close(client: aiomqtt.Client) -> None:
    """Shut ``client``'s socket at once. A cancelled disconnect, or a connect cut while it
    waits for the CONNACK, leaves the socket open for seconds, holding one of the printer's
    few LAN client slots. A connect cut while paho still connects in aiomqtt's executor
    thread may have no socket yet: when that thread ends, it queues this close on the loop
    for the socket it made (`_close_late_connect`). This reaches into aiomqtt's private paho
    client (aiomqtt 2.x); `tests/printers/test_fake_printer.py` cuts all three against a
    real broker, so a release that renames these fails there rather than doing nothing.

    The socket closes first. A ``disconnect`` on an open socket queues its DISCONNECT, and
    aiomqtt queues an ``add_writer`` for it with ``call_soon_threadsafe`` (aiomqtt 2.5.1
    ``client.py:738``). That ran after the close, on a closed fd (EBADF), and the DISCONNECT
    never went out. With no socket, ``disconnect`` only marks paho disconnected (#7616)."""
    with suppress(Exception):
        paho = client._client
        paho._sock_close()
        paho.disconnect()


def _close_data(conn: socket.socket) -> None:
    """End the data connection's TLS cleanly, so the printer reads every byte and not
    a truncation (the >128 KiB fix). A printer that never answers the ``close_notify``,
    or drops TCP instead, is logged, not a failure: `UNWRAP_TIMEOUT` bounds the wait,
    and the ``226`` that follows decides (#4186 review I5)."""
    if not isinstance(conn, ssl.SSLSocket):
        return
    conn.settimeout(UNWRAP_TIMEOUT)
    try:
        conn.unwrap()
    except (OSError, ssl.SSLError) as error:
        logger.info(
            "the printer did not answer the upload's close_notify; its 226 decides",
            extra={"error": type(error).__name__},
        )


def _print_of(payload: Any) -> dict[str, Any] | None:
    if not isinstance(payload, (bytes, bytearray, str)):
        return None
    try:
        body = json.loads(payload)
    except ValueError:
        return None
    if not isinstance(body, dict):
        return None
    report = body.get("print")
    return report if isinstance(report, dict) else None
