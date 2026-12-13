"""#10295: a detail the print dialog shows for a print whose route the server does not
know names no queue of Bambuddy's. A LAN print is on the printer and in ScadBuddy's own
queue, and Bambuddy is an optional integration."""

from __future__ import annotations

import pytest

from scadbuddy.api import print_batches, printing


@pytest.mark.parametrize(
    "detail",
    [printing.RUN_RECORD_EXPIRED, print_batches.NOT_A_RUN, print_batches.NOT_STARTED_AGAIN],
)
def test_a_detail_for_a_print_of_unknown_route_names_the_printer_not_bambuddy(
    detail: str,
) -> None:
    assert "Bambuddy" not in detail
    assert "the printer and its print queue" in detail
