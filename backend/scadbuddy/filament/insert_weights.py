"""An insert's empty weight from weighing new, unused spools (#7280, plan
`docs/superpowers/plans/2026-11-23-insert-empty-weight-from-new-spool.md`) or empty ones
(#7300).

A new spool holds its label weight of filament (R-7280-1), so a reading of it gives its
empty spool and insert: ``reading - label weight``. A spool whose filament is used up is
its empty spool and insert, so its reading is the weight itself (#7300). Each accepted
reading is one row of `filament_insert_weight_readings`, at most one of each kind per spool
(R-7280-2), and the insert's ``empty_weight_g`` is the mean of its rows of that kind,
rounded half up (D4): basis ``derived`` for new spools, ``weighed_empty`` for empty ones.
Several empty weighings average, as new spools' do. An empty spool's weighing is the
better number (makers overfill a new spool by about 10-30 g), so its offer is checked by
default over a ``derived`` weight, and a new spool's is not over a ``weighed_empty`` one.

The check only reads. Nothing changes the insert until a person (or the agent for one)
accepts (R-7280-4). Accepting books no ledger event: the weighing itself stays
``POST /filament/spools/{id}/events`` (R-7280-7), sent after the accept (D3).
"""

from __future__ import annotations

import math
from collections.abc import Callable, Sequence
from typing import TYPE_CHECKING, Any
from uuid import UUID

from psycopg import Connection
from psycopg.rows import DictRow

from scadbuddy.filament import ledger
from scadbuddy.filament import models as m
from scadbuddy.filament.catalog import read_on

if TYPE_CHECKING:
    from scadbuddy.filament.spools import FilamentSpoolStore

Conn = Connection[DictRow]

#: How far grams may be from the label weight and still be "full" (D2).
FULL_TOLERANCE_G = 0.5
#: How a placeholder's note begins, in any case, after leading space (R-7280-3).
PLACEHOLDER_NOTE = "placeholder weight"
#: The basis each kind of reading gives an insert's weight (#7300).
BASIS: dict[m.InsertReadingKind, m.InsertWeightBasis] = {
    "new_spool": "derived",
    "empty_spool": "weighed_empty",
}

_USED_KINDS = frozenset({ledger.PRINT_STARTED, ledger.PRINT_ENDED})
_USED_SOURCES = frozenset({ledger.PRINT_ESTIMATE, ledger.PRINT_ACTUAL})


class NoInsertWeightOfferError(Exception):
    """An accept when the check has no offer now; ``reason`` says why."""

    def __init__(self, reason: m.NoOfferReason) -> None:
        super().__init__(f"no insert weight offer: {reason}")
        self.reason: m.NoOfferReason = reason


class InsertWeightChangedError(Exception):
    """An accept that names another weight than the mean under the locks (#7450-2):
    another spool's accept or delete moved it since the offer was read."""

    def __init__(self, new_empty_weight_g: int) -> None:
        super().__init__(f"the insert weight is now {new_empty_weight_g} g")
        self.new_empty_weight_g = new_empty_weight_g


def is_placeholder(basis: str, note: str | None) -> bool:
    """Whether an insert's weight is a placeholder: its basis, or its note (R-7280-3).
    The catalog's ``placeholder`` column is the same rule in SQL."""
    return basis == "placeholder" or (note or "").lstrip().lower().startswith(PLACEHOLDER_NOTE)


# `check_on` uses `consumed` and `full` separately so it can name `used` before `not_full`.
def unused(events: Sequence[m.SpoolEvent], *, grams_left: float | None, label: int) -> bool:
    """Whether a spool is new by D2: no event uses filament and its grams left still
    equal the label weight."""
    return full(grams_left, label) and not consumed(events, label)


def full(grams_left: float | None, label: int) -> bool:
    """Whether the grams left equal the label weight (D2), within the tolerance and at its
    edge (#7449-3). No grams left is full: a spool made without them and never weighed holds
    its label weight, and `consumed` rules out one that was used (#7449-1)."""
    return grams_left is None or abs(grams_left - label) <= FULL_TOLERANCE_G


def consumed(events: Sequence[m.SpoolEvent], label: int) -> bool:
    """Whether an event shows use (D2): a print, a print's grams, a delta down, or a
    reading below the label weight."""
    for event in events:
        if event.kind in _USED_KINDS or event.source in _USED_SOURCES:
            return True
        if event.delta_g is not None and event.delta_g < 0:
            return True
        reading = ledger.reading(event, label)
        if reading is not None and reading < label - FULL_TOLERANCE_G:
            return True
    return False


def offer_reason(reading: float, label: int) -> m.NoOfferReason | None:
    """Why ``reading`` of a new spool gives no insert weight, else ``None``: the derived
    weight must be above 0 and at most the label weight (R-7280-1)."""
    derived = reading - label
    if derived <= 0:
        return "not_above_label"
    if derived > label:
        return "derived_too_heavy"
    return None


#: A shortfall within this share of the label weight reads as a tared scale by default.
TARED_SHARE = 0.10


def below_label(
    reading_g: float, label: int, empty_g: int
) -> tuple[float, list[m.BelowLabelResolution], m.BelowLabelResolutionKind]:
    """A new spool's reading under its label weight (#7683, spec §5.3): the shortfall,
    the resolutions in order (``tared`` always; ``short`` and ``label_wrong`` only when the
    reading is at least the empty weight) and the default (``tared`` for a shortfall within
    `TARED_SHARE` of the label, else ``short``, else ``tared``)."""
    shortfall = label - reading_g
    found = [m.BelowLabelResolution(kind="tared", filament_g=reading_g)]
    filament = reading_g - empty_g
    if filament >= 0:
        found.append(m.BelowLabelResolution(kind="short", filament_g=filament))
        found.append(
            m.BelowLabelResolution(
                kind="label_wrong",
                filament_g=filament,
                new_label_weight_g=max(1, math.floor(filament + 0.5)),
            )
        )
    default: m.BelowLabelResolutionKind = "tared"
    if shortfall > TARED_SHARE * label and len(found) > 1:
        default = "short"
    return shortfall, found, default


def mean_weight(derived: Sequence[float]) -> int:
    """The mean of the readings, rounded half up (D4)."""
    return math.floor(sum(derived) / len(derived) + 0.5)


def checked_by_default(basis: str, placeholder: bool, kind: m.InsertReadingKind) -> bool:
    """An offer is checked only over a placeholder or an earlier weight of its own kind
    (R-7280-4); an empty spool's also over a derived one (#7300)."""
    if kind == "empty_spool":
        return placeholder or basis in ("derived", "weighed_empty")
    return placeholder or basis == "derived"


def _others(conn: Conn, insert_id: UUID, spool_id: UUID, kind: m.InsertReadingKind) -> list[float]:
    """The insert's readings of ``kind`` from other spools."""
    return [
        row["derived_g"]
        for row in conn.execute(
            "SELECT derived_g FROM filament_insert_weight_readings"
            " WHERE insert_type_id = %s AND kind = %s AND spool_id <> %s",
            (insert_id, kind, spool_id),
        ).fetchall()
    ]


def check_on(
    conn: Conn, spool_id: UUID, reading_g: float, *, empty: bool = False, lock: bool = False
) -> m.InsertWeightCheck | None:
    """Check ``reading_g`` of a spool against its insert; ``None`` for no such spool.
    With ``empty`` the reading is of the spool with its filament used up (#7300).
    With ``lock``, the spool's row and then its insert's are locked (`accept_on`)."""
    spool = conn.execute(
        "SELECT s.archived_at IS NOT NULL AS archived, s.grams_left,"
        " coalesce(s.label_weight_g, t.label_weight_g) AS label_weight_g,"
        " coalesce(s.insert_type_id, t.insert_type_id) AS insert_type_id"
        " FROM filament_spools s LEFT JOIN filament_spool_types t ON t.id = s.type_id"
        f" WHERE s.id = %s{' FOR UPDATE OF s' if lock else ''}",
        (spool_id,),
    ).fetchone()
    if spool is None:
        return None
    insert: dict[str, Any] | None = None
    if spool["insert_type_id"] is not None:
        insert = conn.execute(
            "SELECT id, name, empty_weight_g, empty_weight_basis, note,"
            " archived_at IS NOT NULL AS archived"
            f" FROM filament_insert_types WHERE id = %s{' FOR UPDATE' if lock else ''}",
            (spool["insert_type_id"],),
        ).fetchone()

    def answer(
        reason: m.NoOfferReason | None, offer: m.InsertWeightOffer | None = None
    ) -> m.InsertWeightCheck:
        weight = None if insert is None else insert["empty_weight_g"]
        check = m.InsertWeightCheck(
            offer=offer,
            reason=reason,
            insert_type_id=None if insert is None else insert["id"],
            empty_weight_g=weight,
            filament_g=None if weight is None else reading_g - weight,
        )
        if reason == "below_label":
            assert label is not None and weight is not None
            check.shortfall_g, check.resolutions, check.default = below_label(
                reading_g, label, weight
            )
        return check

    label: int | None = spool["label_weight_g"]
    # A used-up spool is often archived before it is weighed empty, so `empty` is checked
    # on an archived spool too (#10763).
    if spool["archived"] and not empty:
        return answer("archived")
    if insert is None:
        return answer("no_insert")
    if empty:
        return _empty_check(conn, spool_id, reading_g, label, insert, answer)
    if label is None:
        return answer("no_label_weight")
    if consumed(ledger.events(conn, spool_id), label):
        return answer("used")
    if not full(spool["grams_left"], label):
        return answer("not_full")
    if reading_g < label - FULL_TOLERANCE_G:
        return answer("below_label")
    # An archived insert keeps its weight for the filament, but takes no new one (#7449-4).
    # A reading under the label still gets its resolutions: none of them writes the insert.
    if insert["archived"]:
        return answer("no_insert")
    reason = offer_reason(reading_g, label)
    if reason is not None:
        return answer(reason)
    others = _others(conn, insert["id"], spool_id, "new_spool")
    derived = reading_g - label
    new_weight = mean_weight([*others, derived])
    if new_weight < 1:  # the table's CHECK (empty_weight_g > 0); #7449-2
        return answer("mean_below_1g")
    placeholder = is_placeholder(insert["empty_weight_basis"], insert["note"])
    offer = m.InsertWeightOffer(
        insert_type_id=insert["id"],
        insert_name=insert["name"],
        spool_id=spool_id,
        reading_g=reading_g,
        label_weight_g=label,
        derived_g=derived,
        current_empty_weight_g=insert["empty_weight_g"],
        current_basis=insert["empty_weight_basis"],
        placeholder=placeholder,
        new_empty_weight_g=new_weight,
        sample_count=len(others) + 1,
        checked_by_default=checked_by_default(
            insert["empty_weight_basis"], placeholder, "new_spool"
        ),
    )
    return answer(None, offer)


#: The most an empty spool with its insert may weigh (#7300): a heavier reading is a spool
#: that still holds filament, so it never sets an insert's weight, label weight or not.
EMPTY_SPOOL_MAX_G = 1000


def _empty_check(
    conn: Conn,
    spool_id: UUID,
    reading_g: float,
    label: int | None,
    insert: dict[str, Any],
    answer: Callable[[m.NoOfferReason | None, m.InsertWeightOffer | None], m.InsertWeightCheck],
) -> m.InsertWeightCheck:
    """`check_on` of an empty spool's reading (#7300): the reading is the weight. It needs
    no label weight and no unused spool; an archived insert takes none, and a reading
    above the label weight, or above `EMPTY_SPOOL_MAX_G`, is no empty spool
    (``derived_too_heavy``)."""
    if insert["archived"]:
        return answer("no_insert", None)
    if reading_g > EMPTY_SPOOL_MAX_G or (label is not None and reading_g > label):
        return answer("derived_too_heavy", None)
    others = _others(conn, insert["id"], spool_id, "empty_spool")
    new_weight = mean_weight([*others, reading_g])
    if new_weight < 1:  # the table's CHECK (empty_weight_g > 0)
        return answer("mean_below_1g", None)
    placeholder = is_placeholder(insert["empty_weight_basis"], insert["note"])
    return answer(
        None,
        m.InsertWeightOffer(
            kind="empty_spool",
            insert_type_id=insert["id"],
            insert_name=insert["name"],
            spool_id=spool_id,
            reading_g=reading_g,
            label_weight_g=label,
            derived_g=reading_g,
            current_empty_weight_g=insert["empty_weight_g"],
            current_basis=insert["empty_weight_basis"],
            placeholder=placeholder,
            new_empty_weight_g=new_weight,
            sample_count=len(others) + 1,
            checked_by_default=checked_by_default(
                insert["empty_weight_basis"], placeholder, "empty_spool"
            ),
        ),
    )


def accept_on(
    conn: Conn,
    spool_id: UUID,
    reading_g: float,
    *,
    empty: bool = False,
    expected_g: int | None = None,
) -> m.InsertWeightAccepted | None:
    """Keep ``reading_g`` as the spool's row of its kind (``empty``: an empty spool's,
    #7300) and set its insert's weight to the mean of the insert's rows of that kind, basis
    ``derived`` or ``weighed_empty``; ``None`` for no such spool. Every condition is
    checked again under the row locks (D3); `NoInsertWeightOfferError` when none is met
    now. With ``expected_g`` (the offer's ``new_empty_weight_g``), a mean that differs under
    the locks is `InsertWeightChangedError` and nothing is written (#7450-2). A spool's
    second accept replaces its row, and a row of the spool's old insert moves to its new
    one; the old insert keeps its weight (D5). Run it in a transaction."""
    check = check_on(conn, spool_id, reading_g, empty=empty, lock=True)
    if check is None:
        return None
    offer = check.offer
    if offer is None:
        assert check.reason is not None
        raise NoInsertWeightOfferError(check.reason)
    if expected_g is not None and offer.new_empty_weight_g != expected_g:
        raise InsertWeightChangedError(offer.new_empty_weight_g)
    conn.execute(
        "INSERT INTO filament_insert_weight_readings"
        " (insert_type_id, spool_id, kind, reading_g, label_weight_g, derived_g)"
        " VALUES (%s, %s, %s, %s, %s, %s)"
        " ON CONFLICT (spool_id, kind) DO UPDATE SET insert_type_id = EXCLUDED.insert_type_id,"
        " reading_g = EXCLUDED.reading_g, label_weight_g = EXCLUDED.label_weight_g,"
        " derived_g = EXCLUDED.derived_g, created_at = now()",
        (
            offer.insert_type_id,
            spool_id,
            offer.kind,
            reading_g,
            offer.label_weight_g,
            offer.derived_g,
        ),
    )
    conn.execute(
        "UPDATE filament_insert_types SET empty_weight_g = %s,"
        " empty_weight_basis = %s, updated_at = now() WHERE id = %s",
        (offer.new_empty_weight_g, BASIS[offer.kind], offer.insert_type_id),
    )
    insert = read_on(conn, "insert-types", offer.insert_type_id)
    assert isinstance(insert, m.InsertType)
    return m.InsertWeightAccepted(
        insert_type=insert,
        empty_weight_g=insert.empty_weight_g,
        sample_count=insert.derived_count,
        filament_g=reading_g - insert.empty_weight_g,
    )


def forget_spool_on(conn: Conn, spool_id: UUID) -> None:
    """Take a spool's rows out of its inserts' means before the spool is deleted (#7450-1).
    Each insert's row is locked first, in id order, as `accept_on` locks it, so an accept
    of another spool of the insert reads the rows after this. Only a ``derived`` or
    ``weighed_empty`` weight is the mean of its kind's rows (#7300); a person's or a
    placeholder weight stays. With no row of the kind left the weight stays as it was and
    nothing new is set (plan ruling R-7450-1). Run it in the delete's transaction."""
    rows = conn.execute(
        "SELECT insert_type_id, kind FROM filament_insert_weight_readings WHERE spool_id = %s"
        " ORDER BY insert_type_id",
        (spool_id,),
    ).fetchall()
    bases: dict[UUID, str | None] = {}
    for row in rows:
        if row["insert_type_id"] not in bases:
            insert = conn.execute(
                "SELECT empty_weight_basis FROM filament_insert_types WHERE id = %s FOR UPDATE",
                (row["insert_type_id"],),
            ).fetchone()
            bases[row["insert_type_id"]] = None if insert is None else insert["empty_weight_basis"]
    conn.execute("DELETE FROM filament_insert_weight_readings WHERE spool_id = %s", (spool_id,))
    for row in rows:
        kind: m.InsertReadingKind = row["kind"]
        if bases[row["insert_type_id"]] != BASIS[kind]:
            continue
        left = [
            r["derived_g"]
            for r in conn.execute(
                "SELECT derived_g FROM filament_insert_weight_readings"
                " WHERE insert_type_id = %s AND kind = %s",
                (row["insert_type_id"], kind),
            ).fetchall()
        ]
        if not left:
            continue
        conn.execute(
            "UPDATE filament_insert_types SET empty_weight_g = %s, updated_at = now()"
            " WHERE id = %s",
            (mean_weight(left), row["insert_type_id"]),
        )


class InsertWeightStore:
    """`check_on` and `accept_on`, each in a transaction of the spools store's pool.
    Synchronous: callers run it in a thread."""

    def __init__(self, spools: FilamentSpoolStore) -> None:
        self._spools = spools

    def check(
        self, spool_id: UUID, reading_g: float, *, empty: bool = False
    ) -> m.InsertWeightCheck | None:
        with self._spools.transaction() as conn:
            return check_on(conn, spool_id, reading_g, empty=empty)

    def accept(
        self,
        spool_id: UUID,
        reading_g: float,
        *,
        empty: bool = False,
        expected_g: int | None = None,
    ) -> m.InsertWeightAccepted | None:
        with self._spools.transaction() as conn:
            return accept_on(conn, spool_id, reading_g, empty=empty, expected_g=expected_g)
