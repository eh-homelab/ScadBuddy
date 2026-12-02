"""The stock errors Python names (#7067; #6949 K1 Task 16, R-K1-16).

Go (scadbuddy-core) is the one writer of the stock tables (design §6.1a): an order's parts
leave and come back through `workflows/order_stock.py`, which calls Go's activities
`inventory.Take`, `inventory.GiveBack`, `inventory.Recost` and `inventory.Repoint`, and
what stock costs (a take, an order item's parts, an item's value) is Go's
(`tools/go/core/internal/costing/stock.go`, asked through `inventory.Cost`, #9301). The
errors stay, as the offers and the problem map name them.
`tests/test_no_python_stock_writes.py` keeps it so."""

from __future__ import annotations

from psycopg import Connection
from psycopg.rows import DictRow

Conn = Connection[DictRow]


class ItemNotFound(LookupError):  # noqa: N818
    """No such item."""


class FilamentItemRefused(ValueError):  # noqa: N818
    """Items of a `filament` kind wait for phase 3 (#7068; the plan's Ruling 9)."""


class LotNotFound(LookupError):  # noqa: N818
    """No such lot, or not a lot of the item."""


class LotEmpty(ValueError):  # noqa: N818
    """The named lot has no stock on hand. A named lot is taken or refused, never
    silently replaced by another (R-P2-14)."""


class UnitNotFound(LookupError):  # noqa: N818
    """No such unit."""


class LocationNotFound(LookupError):  # noqa: N818
    """No such location (`filament_locations`)."""


class WrongTracking(ValueError):  # noqa: N818
    """A lot call on a unit item, or a unit call on a lot item."""


class ItemNotCounted(ValueError):  # noqa: N818
    """The item's kind has tracking `none`: no lots, units or moves (Ruling 1)."""


class BadQuantity(ValueError):  # noqa: N818
    """A quantity or a cost out of range: below 0 (or 0 where a move needs one), more than
    six decimal places, a fraction of an `each` item, or past what `numeric(20,6)` holds
    (a quantity, a lot's stock, or a move's amount)."""


class UnitInstalled(ValueError):  # noqa: N818
    """The unit is fitted in another; install and remove are #7278's."""


class SerialExists(ValueError):  # noqa: N818
    """Another unit of the item has that serial."""
