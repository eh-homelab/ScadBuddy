"""A shipment's tracking page (#9411, `orders/tracking.py`)."""

from __future__ import annotations

import pytest

from scadbuddy.orders.tracking import tracking_url

UPS = "https://www.ups.com/track?tracknum="


@pytest.mark.parametrize(
    ("carrier", "tracking", "page"),
    [
        ("UPS", "1Z999AA10123456784", UPS + "1Z999AA10123456784"),
        (None, "1z 999 aa1 01 2345 6784", UPS + "1Z999AA10123456784"),
        ("Post", "1Z999AA10123456784", UPS + "1Z999AA10123456784"),
        (" ups ", "H1234567890", UPS + "H1234567890"),
        ("UPS", "a/b?c", UPS + "A%2FB%3FC"),
        ("Post", "T1", None),
        (None, "1Z999AA1012345678", None),
        ("UPS", None, None),
        ("UPS", "   ", None),
    ],
)
def test_a_tracking_number_links_to_its_carriers_page(
    carrier: str | None, tracking: str | None, page: str | None
) -> None:
    assert tracking_url(carrier, tracking) == page
