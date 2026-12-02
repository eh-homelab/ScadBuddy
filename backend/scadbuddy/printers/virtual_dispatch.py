"""Printing to one of Bambuddy's virtual printers (#9494; the owner's decision of
2026-12-01, which reverses #4972).

A run on a virtual printer is planned on its target, the registry printer it forwards to:
its model, its trays and its spools. Then the sliced plate goes to the virtual printer as
Bambu Studio sends a print to it: the 3MF over implicit FTPS, then ``print.project_file``
over MQTT with ``ams_mapping`` (`printers/print_activities.py` `lan_upload`,
``lan_hand_over``).

What a virtual printer answers, read in maziggy/bambuddy v1.3.2 (commit b7d894b5, the
image prod runs, read with ``kubectl -n bambuddy get deploy`` on 2026-12-01):

- FTPS: ``VirtualPrinterFTPServer`` ``cmd_STOR`` answers ``226`` once the whole file is on
  disk and opens as a ZIP, and only then hands it on (``on_file_received``): a ``queue``
  virtual printer adds it to Bambuddy's print queue, one item per plate the file's
  ``slice_info.config`` lists; an ``archive`` one archives it; a ``review`` one keeps it
  for a person to review. So the ``226`` is the hand-over, whatever MQTT says after it.
- MQTT: ``_send_print_response`` answers every ``project_file`` with ``result``
  ``SUCCESS`` and ``gcode_state`` ``PREPARE``, made up on the spot; the reports after it
  say ``FINISH``, or mirror the target's progress under ``FINISH``, and ``print_error`` is
  always 0 (``_send_status_report``). A virtual printer never reports ``RUNNING``.
- A ``queue`` virtual printer keeps the ``project_file``'s options (``ams_mapping``, the
  calibrations, ``nozzle_mapping``) for the file named by its ``file`` key, and waits for
  them up to 5 s after the upload (``on_print_command``, ``_add_to_print_queue``); later
  ones are stamped onto the queue item for 30 s (``_restamp_recent_queue_item``).
- A virtual printer with a target takes its target's access code: Bambuddy overwrites any
  other (``update_virtual_printer`` in ``backend/app/api/routes/virtual_printers.py``).
  ScadBuddy stores no virtual printer's own code, so only one with a target, whose target
  ScadBuddy holds the LAN access code of, can be printed to.
- A ``proxy`` virtual printer passes FTPS through to its target unchanged and ends MQTT's
  TLS under Bambuddy's own certificate (``tcp_proxy.py``): its two ports present two
  certificates, and a print through it is a print on its target, which the dialog already
  lists. It is not offered.
- Its address: ``remote_interface_ip`` when set, else ``bind_ip`` unless that is the any
  address (``_resolve_cert_and_advertise``, ``start_server``)."""

from __future__ import annotations

from pydantic import BaseModel

from scadbuddy.printers.models import PrinterRow

#: The modes a print is handed to (module docstring).
DISPATCH_MODES = frozenset({"queue", "archive", "review"})
#: ``bind_ip`` when the virtual printer listens on every address: not one to dial.
ANY_ADDRESS = "0.0.0.0"

PROXY_REFUSAL = (
    "it is a proxy for its target: print on the target, which a proxy only passes the"
    " print through to"
)
NO_TARGET_REFUSAL = (
    "it has no target printer here, so ScadBuddy does not know its access code: give it a"
    " target in Bambuddy"
)
NO_ADDRESS_REFUSAL = (
    "it has no address to send to: set its bind IP or remote interface IP in Bambuddy"
)
NOT_SYNCED_REFUSAL = "Bambuddy has not reported it yet: sync the printers in Settings"
NOT_LISTED_REFUSAL = "Bambuddy no longer lists it"
NEEDS_NATIVE_REFUSAL = (
    "ScadBuddy hands a print to one only with its own slicer, library and store: choose"
    " those in Settings, or print on its target"
)


def vp_address(remote_interface_ip: str | None, bind_ip: str | None) -> str | None:
    """Where a virtual printer is reached (module docstring): ``remote_interface_ip``,
    else ``bind_ip`` unless it is empty or `ANY_ADDRESS`."""
    if remote_interface_ip:
        return remote_interface_ip
    if bind_ip and bind_ip != ANY_ADDRESS:
        return bind_ip
    return None


def offered(row: PrinterRow) -> bool:
    """Whether the dialog lists ``row``: a virtual printer Bambuddy still lists as
    enabled and running."""
    view = row.bambuddy_view
    return (
        row.kind == "bambuddy_virtual"
        and row.bambuddy_active
        and view is not None
        and bool(view.enabled)
        and bool(view.running)
    )


def unprintable(row: PrinterRow, target: PrinterRow | None) -> str | None:
    """Why a run cannot be handed to the virtual printer ``row`` whose target is
    ``target``, or ``None`` when it can."""
    view = row.bambuddy_view
    if not row.bambuddy_active:
        return NOT_LISTED_REFUSAL
    if view is None:
        return NOT_SYNCED_REFUSAL
    if not view.enabled:
        return "it is turned off in Bambuddy"
    if view.running is False:
        return "it is not running in Bambuddy"
    mode = row.vp_mode or view.mode
    if mode == "proxy":
        return PROXY_REFUSAL
    if mode not in DISPATCH_MODES:
        return f"its mode {mode!r} is not one ScadBuddy prints to"
    if target is None:
        return NO_TARGET_REFUSAL
    if not target.has_access_code:
        return (
            f"{target.name}, its target, has no LAN access code here: link it over the LAN"
            " in Settings > Printers"
        )
    if vp_address(view.remote_interface_ip, view.bind_ip) is None:
        return NO_ADDRESS_REFUSAL
    return None


class VirtualTarget(BaseModel):
    """A virtual printer the print dialog lists among its printers, by its own name
    (#9494, the owner's comment of 2026-12-01 on the issue)."""

    #: Its registry row's id: what a run names as ``printer``.
    printer: str
    name: str
    #: Bambuddy's mode for it (``queue``, ``archive``, ``review``, ``proxy``): a detail
    #: the dialog may show beside the name.
    mode: str | None = None
    #: The registry printer it forwards to; trays and spools are that printer's.
    target: str | None = None
    model: str | None = None
    #: Why a run cannot be handed to it (`unprintable`); ``None`` when it can.
    reason: str | None = None


def virtual_targets(rows: list[PrinterRow], *, native: bool) -> list[VirtualTarget]:
    """Each virtual printer of ``rows`` the dialog lists (`offered`), with why a run
    cannot be handed to it when it cannot. ``native`` is whether the stored backends are
    the hot path's (`hot_path.native_backends`): off them no run can be handed to one,
    so each is listed with `NEEDS_NATIVE_REFUSAL`."""
    by_id = {row.id: row for row in rows}
    targets: list[VirtualTarget] = []
    for row in rows:
        if not offered(row):
            continue
        target = by_id.get(row.forwards_to) if row.forwards_to else None
        mode = row.vp_mode or (row.bambuddy_view.mode if row.bambuddy_view else None)
        targets.append(
            VirtualTarget(
                printer=row.id,
                name=row.name,
                mode=mode,
                target=target.id if target else None,
                model=target.model if target else row.model,
                reason=unprintable(row, target) or (None if native else NEEDS_NATIVE_REFUSAL),
            )
        )
    return targets
