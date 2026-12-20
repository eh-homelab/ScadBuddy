"""A shipment's tracking page (#9411): the carrier's page for a tracking number, or None.

A carrier is known by the shipment's carrier name or by the number's own form. Each entry
of ``CARRIERS`` is one carrier; another carrier (FedEx, USPS, #7363) is one more entry.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import quote


@dataclass(frozen=True)
class Carrier:
    #: The carrier names a shipment may record, lowercase.
    names: tuple[str, ...]
    #: The carrier's number form, matched against the number with its spaces removed.
    number: re.Pattern[str]
    #: The tracking page, with ``{}`` for the number.
    page: str


#: UPS: `1Z` and 16 letters or digits; the page is the one #9411 names.
CARRIERS: tuple[Carrier, ...] = (
    Carrier(
        names=("ups",),
        number=re.compile(r"1Z[0-9A-Z]{16}"),
        page="https://www.ups.com/track?tracknum={}",
    ),
)

_SPACES = re.compile(r"\s+")


def tracking_url(carrier: str | None, tracking: str | None) -> str | None:
    """The tracking page of ``tracking``: the named carrier's, else the carrier whose
    number form it has; None for a number of no known carrier."""
    if not tracking:
        return None
    number = _SPACES.sub("", tracking).upper()
    if not number:
        return None
    name = (carrier or "").strip().lower()
    for known in CARRIERS:
        if name in known.names or known.number.fullmatch(number):
            return known.page.format(quote(number, safe=""))
    return None
