"""The storefront's listings (#5282, spec 2026-11-02 §5.3): what the public site offers,
kept by the back office's Storefront page.

``ListingStore`` keeps the rows. An edit names the ``updated_at`` the editor read, so a
second editor's stale save is refused (409 ``listing_changed``), and an edit of a
published listing unpublishes it: a change is not live until the shop publishes again.

``publish`` checks the listing against its commit's schema and captures what a visitor's
render needs without git (plan point 2): the schema, the template's name and library
pins, and its source snapshot. A pipeline template's own inputs (``inputs``) are the
shop's (#5701, `pipeline_inputs.py`): publish checks them against the shape the template
declares, and the snapshot keeps them. A listing bounds ``model.scad``'s parameters only.
It copies each chosen media file into the content store. The snapshot and the media are
held in ``blob_refs`` under (:data:`HOLDER`, listing id) while the listing is published;
unpublishing, an edit and a delete drop that hold in the same transaction as the row, and
a failed publish drops every hold the row does not name. Publishes of one listing never
overlap (``begin_publish``), so a failing
one cannot drop the holds a running one took.

``public_listing`` is a published listing as the public site sees it (Task 6): its bounds
with each parameter's label and group, its filaments, and its media as presigned GETs
of `PUBLIC_MEDIA_TTL`. Only an S3 store presigns (`public_content`); on any other the
public routes answer 503, since the fault is the operator's.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import tarfile
import threading
import time
from collections.abc import Callable, Collection, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, Literal

import psycopg
from fastapi import status
from psycopg import Connection
from psycopg.rows import DictRow
from psycopg.types.json import Jsonb
from psycopg_pool import ConnectionPool
from pydantic import JsonValue, TypeAdapter

from scadbuddy.core.gitrepo import GitError, RevisionNotFoundError
from scadbuddy.core.paths import model_path
from scadbuddy.core.pg_pool import record_connection
from scadbuddy.core.problems import ApiError
from scadbuddy.crud.wire import NOT_CONFIGURED
from scadbuddy.library.catalogue import MediaNotFoundError, ModelNotFoundError
from scadbuddy.library.libraries import CheckoutFetcher
from scadbuddy.library.slugs import is_model_id
from scadbuddy.orders.models import Filament
from scadbuddy.orders.reference import ReferenceError, TemplateDeletedError, resolve_reference
from scadbuddy.orders.storefront.closest_colour import Swatch, closest_colour
from scadbuddy.orders.storefront.inputs import (
    InputReason,
    customer_filaments,
    effective_default,
    effective_materials,
    locked_colours,
    material_key,
    needs_material,
    printable_materials,
    printable_of,
    same_value,
    value_reason,
)
from scadbuddy.orders.storefront.inputs import sets_support as _sets_support
from scadbuddy.orders.storefront.pipeline_inputs import (
    PipelineFacts,
    check_set_params,
    check_shape,
    check_unexpected,
    pipeline_facts,
    settled_inputs,
)
from scadbuddy.orders.storefront.slice_profile import StorefrontSliceProfile, missing_materials
from scadbuddy.orders.storefront.wire import (
    FILE_PICTURE_ID,
    ChoiceBound,
    FileSnapshot,
    Listing,
    ListingFile,
    ListingInput,
    ListingMedia,
    ListingPage,
    ListingQuery,
    ListingRow,
    ListingSnapshot,
    ListingSort,
    NumberBound,
    ParamBound,
    PublicChoice,
    PublicFilament,
    PublicListing,
    PublicListingCard,
    PublicMedia,
    PublicNumber,
    PublicParam,
    PublicSlot,
    PublicText,
    Snapshot,
    TextBound,
    is_support,
    shown_label,
)
from scadbuddy.render.jobs import SnapshotUnavailableError, resolve_source, source_directory
from scadbuddy.render.runner import OpenSCADError, cached_schema, format_scad_value
from scadbuddy.render.schema import CustomizerSchema, Parameter, ParamValue
from scadbuddy.store.content_models import BlobScope
from scadbuddy.store.refs import BlobRefs
from scadbuddy.store.s3 import S3ContentBackend
from scadbuddy.storefront.wire import LISTING_ID, STOREFRONT_PROBLEMS, listing_preview_path

logger = logging.getLogger(__name__)

if TYPE_CHECKING:
    from scadbuddy.api.deps import AppState
    from scadbuddy.core.components import Core
    from scadbuddy.store.content import ContentStore
    from scadbuddy.store.snapshots import SnapshotStore

#: The ``blob_refs`` holder kind of a published listing's snapshot and media.
HOLDER: Final = "storefront_listing"
#: The ``blob_refs`` holder kind of what a file listing keeps past an edit and an
#: unpublish (#6710 §5.2, §5.4): the held copy of its file (``listing-file-<sha256>``),
#: dropped only by the listing's delete, a save that picks another file and a publish
#: that pins another sha256; and each picture the shop uploaded (``listing-media-<sha256>``),
#: dropped by a save or a pictures change that no longer names it, once it is older than
#: `KEPT_PICTURE_GRACE`.
KEPT_HOLDER: Final = "storefront_listing_kept"
#: How long an uploaded picture's hold is spared by a save that does not name it: a save
#: from another tab may not have the new id yet (#6710 §5.4).
KEPT_PICTURE_GRACE: Final = timedelta(hours=1)
#: The key prefix of a file listing's held copy, and of a listing's pictures.
FILE_COPY_PREFIX: Final = "listing-file-"
PICTURE_PREFIX: Final = "listing-media-"
#: Seconds to wait for the publish lock's own connection.
PUBLISH_LOCK_CONNECT_TIMEOUT: Final = 5
#: The most publishes one process runs at once, each holding one connection of its own
#: for its lock; one more is refused (503 ``listing_publish_busy``).
PUBLISH_LOCKS_MAX: Final = 2
#: The advisory lock a create takes, so two creates never take the same position.
POSITION_LOCK: Final = f"{HOLDER}:position"
#: The publish locks' name in `core/pg_pool.py`'s registry and in ``pg_stat_activity``.
PUBLISH_LOCKS_NAME: Final = "scadbuddy-storefront-publish"
#: How long a listing media URL the public site gets works.
PUBLIC_MEDIA_TTL: Final = timedelta(hours=1)
#: The public routes log the operator's text of ``storefront_needs_s3`` at most this
#: often (seconds).
NEEDS_S3_WARN_EVERY: Final = 60.0
#: When the public routes last logged it (`time.monotonic`), or None.
_needs_s3_warned: float | None = None

_COLUMNS = (
    "id, source, slug, commit, library_file, title, description, position, published, params,"
    " fixed, inputs, inputs_v, colours, media_ids, materials, snapshot, media, published_at,"
    " created_at, updated_at"
)
_NUMBERS = frozenset({"number", "integer", "slider"})
#: Each sort's columns, the last of each the id, so a page boundary never splits ties.
_SORTS: Final[Mapping[ListingSort, tuple[str, ...]]] = {
    "position": ("position", "id"),
    "title": ("lower(title)", "id"),
    "slug": ("slug", "position", "id"),
    "updated": ("updated_at", "id"),
}

type Pool = ConnectionPool[Connection[DictRow]]


def problem(status_code: int, slug: str, detail: str, **extensions: Any) -> ApiError:
    """A refusal under ``https://scadbuddy.dev/problems/storefront/<slug>``."""
    return ApiError(status_code, detail, type_=STOREFRONT_PROBLEMS + slug, **extensions)


def listing_not_found(listing_id: str) -> ApiError:
    return problem(status.HTTP_404_NOT_FOUND, "listing_not_found", f"no listing {listing_id!r}")


def needs_s3() -> ApiError:
    """409 ``storefront_needs_s3``."""
    return problem(
        status.HTTP_409_CONFLICT,
        "storefront_needs_s3",
        "the storefront needs store_backend s3: set it in Settings first",
    )


def _changed(listing_id: str) -> ApiError:
    return problem(
        status.HTTP_409_CONFLICT,
        "listing_changed",
        f"listing {listing_id!r} changed since it was read; load it again",
    )


def _like_escaped(text: str) -> str:
    """``text`` with LIKE's wildcards and its escape character taken literally."""
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def _listing(row: DictRow) -> Listing:
    return Listing.model_validate(row)


_SNAPSHOT: TypeAdapter[Snapshot] = TypeAdapter(Snapshot)


def _snapshot_keys(snapshot: Snapshot) -> list[str]:
    """The blobs a published snapshot holds under the listing, besides its media: a
    template's source snapshot, or a file's previews (its copy is a kept hold)."""
    if isinstance(snapshot, FileSnapshot):
        return list(snapshot.preview_keys)
    return [snapshot.snapshot_key]


def _drop_holds(conn: Connection[DictRow], listing_id: str, keep: Collection[str] = ()) -> None:
    conn.execute(
        "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = %s AND NOT (key = ANY(%s))",
        (HOLDER, listing_id, list(keep)),
    )


def file_copy_key(sha256: str) -> str:
    """The key of a file listing's held copy of the file whose content is ``sha256``."""
    return f"{FILE_COPY_PREFIX}{sha256}"


def picture_key(sha256: str) -> str:
    """The key a listing's picture of content ``sha256`` is held at (template media,
    a plate picture or an upload alike)."""
    return f"{PICTURE_PREFIX}{sha256}"


def _drop_kept_copies(conn: Connection[DictRow], listing_id: str, keep: str | None) -> None:
    """Drop the listing's kept holds on held copies of its file, but ``keep``'s."""
    conn.execute(
        "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = %s"
        " AND starts_with(key, %s) AND key IS DISTINCT FROM %s",
        (KEPT_HOLDER, listing_id, FILE_COPY_PREFIX, keep),
    )


def _drop_kept_pictures(
    conn: Connection[DictRow], listing_id: str, media_ids: Sequence[str]
) -> None:
    """Drop the listing's kept holds on uploaded pictures that ``media_ids`` does not name,
    each taken or refreshed more than `KEPT_PICTURE_GRACE` ago (#6710 §5.4)."""
    named = [picture_key(m.removeprefix("upload:")) for m in media_ids if m.startswith("upload:")]
    conn.execute(
        "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = %s"
        " AND starts_with(key, %s) AND NOT (key = ANY(%s)) AND created_at < now() - %s",
        (KEPT_HOLDER, listing_id, PICTURE_PREFIX, named, KEPT_PICTURE_GRACE),
    )


def _source_invalid(name: str, detail: str) -> ApiError:
    return problem(
        status.HTTP_422_UNPROCESSABLE_CONTENT, "listing_source_invalid", detail, name=name
    )


def check_source(body: ListingInput) -> None:
    """422 ``listing_source_invalid`` (with ``name``, the field) for a body whose fields
    do not fit its ``source`` (#6710 §4.1): a template needs ``slug``, a template's id whole,
    and ``commit``, and no ``library_file``; a file listing needs ``library_file``, no
    ``slug``, ``commit``, ``params``, ``fixed``, ``inputs`` or ``inputs_v``, and only
    `FILE_PICTURE_ID`s in ``media_ids``. The slug is checked here and not by the model,
    which a stored row is read by too."""
    if body.source == "template":
        for name in ("slug", "commit"):
            if getattr(body, name) is None:
                raise _source_invalid(name, f"a template listing needs its {name}")
        if not is_model_id(body.slug or ""):
            raise _source_invalid("slug", f"{body.slug!r} is not a template's id")
        if body.library_file is not None:
            raise _source_invalid("library_file", "a template listing names no library file")
        return
    if body.library_file is None:
        raise _source_invalid("library_file", "a file listing needs its library file")
    for name in ("slug", "commit", "params", "fixed", "inputs"):
        if getattr(body, name):
            raise _source_invalid(name, f"a file listing has no {name}")
    if body.inputs_v is not None:
        raise _source_invalid("inputs_v", "a file listing has no inputs_v")
    for media_id in body.media_ids:
        if FILE_PICTURE_ID.fullmatch(media_id) is None:
            raise _source_invalid(
                "media_ids",
                f"{media_id!r} is not a file listing's picture: plate:<n> or upload:<sha256>",
            )


def _stored_file(body: ListingInput) -> Jsonb | None:
    """A new row's ``library_file``: no pin, no request."""
    if body.library_file is None:
        return None
    fresh = ListingFile(id=body.library_file.id, library=body.library_file.library)
    return Jsonb(fresh.model_dump(mode="json"))


def _saved_file(body: ListingInput, stored: Any) -> tuple[Jsonb | None, bool]:
    """The row's ``library_file`` after a save of ``body`` over ``stored`` (the column
    as it was), and whether the save drops a pin (#6710 §4.1). The pin is the server's: a
    save keeps it unless the file's id or library changed, and then stores no pin and no
    request. ``repin`` is written only when the body names it."""
    asked = body.library_file
    before = None if stored is None else ListingFile.model_validate(stored)
    if asked is None:
        return None, before is not None
    if before is None or (before.id, before.library) != (asked.id, asked.library):
        return _stored_file(body), before is not None
    repin = before.repin if asked.repin is None else asked.repin
    return Jsonb(before.model_copy(update={"repin": repin}).model_dump(mode="json")), False


def _check_choices(body: ListingInput) -> None:
    """422 ``listing_choice_empty`` for a parameter offered with nothing to choose: a
    colour parameter whose listing has no filament checked, most often."""
    for name, bound in body.params.items():
        if isinstance(bound, ChoiceBound) and not bound.choices:
            raise problem(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "listing_choice_empty",
                f"{name!r} is offered with nothing to choose; for a colour parameter,"
                " choose at least one filament, or lock it",
                name=name,
            )


class _PublishLocks:
    """The publish locks' own connections: at most :data:`PUBLISH_LOCKS_MAX`, recorded in
    `core/pg_pool.py`'s registry as a pool of that size."""

    name = PUBLISH_LOCKS_NAME

    def __init__(self, conninfo: str) -> None:
        self.conninfo = conninfo
        self._open = 0
        self._lock = threading.Lock()
        record_connection(self)

    @property
    def max_size(self) -> int:
        return PUBLISH_LOCKS_MAX

    def open_connections(self) -> int:
        return self._open

    def take(self) -> bool:
        with self._lock:
            if self._open >= PUBLISH_LOCKS_MAX:
                return False
            self._open += 1
            return True

    def give_back(self) -> None:
        with self._lock:
            self._open -= 1


class ListingStore:
    def __init__(self, pool: Pool) -> None:
        self.pool = pool
        conninfo = pool.conninfo
        self._publish_locks = _PublishLocks(conninfo if isinstance(conninfo, str) else "")

    def create(self, body: ListingInput) -> Listing:
        """A new listing, unpublished, after every other one; 422
        ``listing_choice_empty`` for a choice with nothing to choose, and `check_shape`'s
        for its ``inputs``."""
        check_source(body)
        _check_choices(body)
        check_shape(body.inputs)
        with self.pool.connection() as conn, conn.transaction():
            conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (POSITION_LOCK,))
            row = conn.execute(
                "INSERT INTO storefront_listings"
                " (source, library_file, slug, commit, title, description, position, params,"
                " fixed, inputs, inputs_v, colours, media_ids, materials)"
                " VALUES (%s, %s, %s, %s, %s, %s,"
                " (SELECT coalesce(max(position) + 1, 0) FROM storefront_listings),"
                f" %s, %s, %s, %s, %s, %s, %s) RETURNING {_COLUMNS}",
                (body.source, _stored_file(body), *self._fields(body)),
            ).fetchone()
        assert row is not None
        return _listing(row)

    @staticmethod
    def _fields(body: ListingInput) -> tuple[object, ...]:
        dumped = body.model_dump(mode="json")
        return (
            body.slug,
            body.commit,
            body.title,
            body.description,
            Jsonb(dumped["params"]),
            Jsonb(dumped["fixed"]),
            Jsonb(dumped["inputs"]),
            body.inputs_v,
            body.colours,
            body.media_ids,
            body.materials,
        )

    def update(
        self, listing_id: str, body: ListingInput, *, expected_updated_at: datetime
    ) -> Listing:
        """The listing replaced by ``body``, and unpublished; 409 ``listing_changed``
        when it changed after ``expected_updated_at`` was read, 404 when it is gone, 422
        ``listing_choice_empty`` for a choice with nothing to choose, 422
        ``listing_source_invalid`` for a body that does not fit its source, and
        `check_shape`'s for its ``inputs``. A file
        listing's pin stays unless the save picks another file (`_saved_file`); then the
        hold on its held copy goes in the same transaction. An uploaded picture
        ``media_ids`` no longer names loses its hold (`_drop_kept_pictures`)."""
        check_source(body)
        _check_choices(body)
        check_shape(body.inputs)
        with self.pool.connection() as conn, conn.transaction():
            stored = conn.execute(
                "SELECT library_file FROM storefront_listings WHERE id = %s AND updated_at = %s"
                " FOR UPDATE",
                (listing_id, expected_updated_at),
            ).fetchone()
            if stored is None:
                raise self._refusal(conn, listing_id)
            library_file, unpinned = _saved_file(body, stored["library_file"])
            row = conn.execute(
                "UPDATE storefront_listings SET source = %s, library_file = %s,"
                " slug = %s, commit = %s, title = %s,"
                " description = %s, params = %s, fixed = %s, inputs = %s, inputs_v = %s,"
                " colours = %s, media_ids = %s, materials = %s, published = false,"
                " snapshot = NULL, media = '[]', published_at = NULL,"
                " updated_at = clock_timestamp()"
                f" WHERE id = %s AND updated_at = %s RETURNING {_COLUMNS}",
                (
                    body.source,
                    library_file,
                    *self._fields(body),
                    listing_id,
                    expected_updated_at,
                ),
            ).fetchone()
            if row is None:
                raise self._refusal(conn, listing_id)
            _drop_holds(conn, listing_id)
            if unpinned:
                _drop_kept_copies(conn, listing_id, None)
            _drop_kept_pictures(conn, listing_id, body.media_ids)
        return _listing(row)

    def set_media(
        self, listing_id: str, media_ids: Sequence[str], *, expected_updated_at: datetime
    ) -> Listing:
        """The listing's pictures set to ``media_ids`` (#6213), and nothing else: a published
        listing stays published with what it last published until it is published again. 409
        ``listing_changed`` when it changed after ``expected_updated_at`` was read, 404 when it
        is gone."""
        with self.pool.connection() as conn, conn.transaction():
            row = conn.execute(
                "UPDATE storefront_listings SET media_ids = %s, updated_at = clock_timestamp()"
                f" WHERE id = %s AND updated_at = %s RETURNING {_COLUMNS}",
                (list(media_ids), listing_id, expected_updated_at),
            ).fetchone()
            if row is None:
                raise self._refusal(conn, listing_id)
            _drop_kept_pictures(conn, listing_id, media_ids)
        return _listing(row)

    @staticmethod
    def _refusal(conn: Connection[DictRow], listing_id: str) -> ApiError:
        found = conn.execute(
            "SELECT 1 FROM storefront_listings WHERE id = %s", (listing_id,)
        ).fetchone()
        return listing_not_found(listing_id) if found is None else _changed(listing_id)

    def get(self, listing_id: str) -> Listing | None:
        with self.pool.connection() as conn:
            row = conn.execute(
                f"SELECT {_COLUMNS} FROM storefront_listings WHERE id = %s", (listing_id,)
            ).fetchone()
        return None if row is None else _listing(row)

    def published(
        self, *, limit: int, after: tuple[int, str] | None = None, query: str | None = None
    ) -> list[Listing]:
        """At most ``limit`` published listings, in the shop's order (position, then id),
        after the listing at ``after`` (its position and id), whose title has ``query`` in
        it, any case (#6154). Keyset paging on ``storefront_listings_published_order``, so
        a later page costs what the first does."""
        where = ["published"]
        args: list[Any] = []
        if after is not None:
            where.append("(position, id) > (%s, %s)")
            args.extend(after)
        if query:
            where.append("title ILIKE %s ESCAPE '\\'")
            args.append("%" + _like_escaped(query) + "%")
        args.append(limit)
        with self.pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_COLUMNS} FROM storefront_listings WHERE {' AND '.join(where)}"
                " ORDER BY position, id LIMIT %s",
                args,
            ).fetchall()
        return [_listing(row) for row in rows]

    def at_commits(self, pairs: Collection[tuple[str, str]]) -> list[Listing]:
        """The listings at any of ``pairs`` (slug, commit), in one query; none for none."""
        if not pairs:
            return []
        slugs, commits = zip(*sorted(pairs), strict=True)
        with self.pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_COLUMNS} FROM storefront_listings"
                " WHERE (slug, commit) IN (SELECT * FROM unnest(%s::text[], %s::text[]))"
                " ORDER BY position, id",
                (list(slugs), list(commits)),
            ).fetchall()
        return [_listing(row) for row in rows]

    def all(self) -> list[Listing]:
        """Every listing, in the shop's order."""
        with self.pool.connection() as conn:
            rows = conn.execute(
                f"SELECT {_COLUMNS} FROM storefront_listings ORDER BY position, id"
            ).fetchall()
        return [_listing(row) for row in rows]

    def page(self, query: ListingQuery) -> ListingPage:
        """One page of the listings that match ``query`` (#6157), how many match, and how
        many there are in all (``places``). Each row's ``place`` is its place in the shop's
        whole order, filtered or not."""
        where: list[str] = []
        args: list[object] = []
        if query.q.strip():
            # ILIKE on the raw pattern: Postgres folds the case of both sides the same way.
            pattern = f"%{_like_escaped(query.q.strip())}%"
            where.append("(title ILIKE %s OR slug ILIKE %s OR library_file->>'filename' ILIKE %s)")
            args += [pattern, pattern, pattern]
        if query.status is not None:
            where.append("published" if query.status == "published" else "NOT published")
        if query.slug:
            where.append("slug = ANY(%s)")
            args.append(query.slug)
        if query.material:
            where.append(
                "EXISTS (SELECT 1 FROM filaments f WHERE f.id = ANY(colours)"
                " AND upper(f.material) = ANY(%s))"
            )
            args.append([material.upper() for material in query.material])
        filtered = f"WHERE {' AND '.join(where)}" if where else ""
        direction = "DESC" if query.dir == "desc" else "ASC"
        order = ", ".join(f"{column} {direction}" for column in _SORTS[query.sort])
        matches = " AND ".join(where) or "TRUE"
        # One snapshot for the counts and the rows, so a write between them cannot make the
        # total disagree with the page.
        with self.pool.connection() as conn, conn.transaction():
            conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            counts = conn.execute(
                f"SELECT count(*) FILTER (WHERE {matches}) AS n, count(*) AS places"
                " FROM storefront_listings",
                args,
            ).fetchone()
            rows = conn.execute(
                "SELECT id, source, slug, commit, library_file->>'filename' AS filename, title,"
                " place, published, media_ids,"
                " media_ids[1] AS media_id, published_at, updated_at FROM ("
                "  SELECT *, row_number() OVER (ORDER BY position, id) AS place"
                "  FROM storefront_listings"
                f") ranked {filtered} ORDER BY {order} LIMIT %s OFFSET %s",
                [*args, query.limit, query.offset],
            ).fetchall()
        assert counts is not None
        return ListingPage(
            items=[ListingRow.model_validate(row) for row in rows],
            total=counts["n"],
            places=counts["places"],
            limit=query.limit,
            offset=query.offset,
        )

    def move(self, listing_id: str, place: int) -> Listing:
        """The listing put at ``place`` (from 1; past the end is last) in the shop's
        order (#6157); the others keep their order around it. 404 when it is gone."""
        with self.pool.connection() as conn, conn.transaction():
            conn.execute("SELECT pg_advisory_xact_lock(hashtextextended(%s, 0))", (POSITION_LOCK,))
            ids = [
                row["id"]
                for row in conn.execute(
                    "SELECT id FROM storefront_listings ORDER BY position, id FOR UPDATE"
                ).fetchall()
            ]
            if listing_id not in ids:
                raise listing_not_found(listing_id)
            ids.remove(listing_id)
            ids.insert(min(place, len(ids) + 1) - 1, listing_id)
            conn.execute(
                "UPDATE storefront_listings SET position = given.position - 1"
                " FROM unnest(%s::text[]) WITH ORDINALITY AS given(id, position)"
                " WHERE storefront_listings.id = given.id"
                " AND storefront_listings.position IS DISTINCT FROM given.position - 1",
                (ids,),
            )
            row = conn.execute(
                f"SELECT {_COLUMNS} FROM storefront_listings WHERE id = %s", (listing_id,)
            ).fetchone()
        assert row is not None
        return _listing(row)

    def reorder(self, ids: Sequence[str]) -> list[Listing]:
        """Every listing, in the order of ``ids``. ``ids`` must name each listing once:
        an order made from a list that has since gained or lost one is 409
        ``listing_changed``."""
        with self.pool.connection() as conn, conn.transaction():
            rows = conn.execute(
                "SELECT id FROM storefront_listings ORDER BY id FOR UPDATE"
            ).fetchall()
            if len(set(ids)) != len(ids) or {row["id"] for row in rows} != set(ids):
                raise problem(
                    status.HTTP_409_CONFLICT,
                    "listing_changed",
                    "the order must name every listing once; load the listings again",
                )
            conn.execute(
                "UPDATE storefront_listings SET position = given.position - 1"
                " FROM unnest(%s::text[]) WITH ORDINALITY AS given(id, position)"
                " WHERE storefront_listings.id = given.id",
                (list(ids),),
            )
        return self.all()

    def delete(self, listing_id: str) -> None:
        """Remove an unpublished listing; 409 ``listing_published`` while it is
        published, 404 when it is gone."""
        with self.pool.connection() as conn, conn.transaction():
            row = conn.execute(
                "SELECT published FROM storefront_listings WHERE id = %s FOR UPDATE",
                (listing_id,),
            ).fetchone()
            if row is None:
                raise listing_not_found(listing_id)
            if row["published"]:
                raise problem(
                    status.HTTP_409_CONFLICT,
                    "listing_published",
                    f"listing {listing_id!r} is published; unpublish it first",
                )
            conn.execute("DELETE FROM storefront_listings WHERE id = %s", (listing_id,))
            _drop_holds(conn, listing_id)
            conn.execute(
                "DELETE FROM blob_refs WHERE holder_kind = %s AND holder_id = %s",
                (KEPT_HOLDER, listing_id),
            )

    def mark_published(
        self,
        listing_id: str,
        *,
        snapshot: Snapshot,
        media: Sequence[ListingMedia],
        expected_updated_at: datetime,
    ) -> Listing:
        """The listing published with what ``publish`` captured (its effective values in
        ``snapshot.fixed``; the row's ``fixed`` is left as the shop set it). Holds of the listing
        on any blob other than the snapshot and ``media`` are dropped (a republish's
        old ones). A file listing's pin is written in the same transaction (#6710 §4.1:
        its sha256 and filename, and no request), and its kept holds on other copies of
        its file are dropped. 409 ``listing_changed`` when it changed after it was read."""
        pin = None
        if isinstance(snapshot, FileSnapshot):
            pin = Jsonb({"pinned": snapshot.sha256, "repin": False, "filename": snapshot.filename})
        with self.pool.connection() as conn, conn.transaction():
            row = conn.execute(
                "UPDATE storefront_listings SET snapshot = %s, media = %s,"
                " library_file = CASE WHEN %s::jsonb IS NULL THEN library_file"
                "  ELSE library_file || %s::jsonb END,"
                " published = true, published_at = clock_timestamp(),"
                " updated_at = clock_timestamp()"
                f" WHERE id = %s AND updated_at = %s RETURNING {_COLUMNS}",
                (
                    Jsonb(snapshot.model_dump(mode="json", by_alias=True)),
                    Jsonb([item.model_dump(mode="json") for item in media]),
                    pin,
                    pin,
                    listing_id,
                    expected_updated_at,
                ),
            ).fetchone()
            if row is None:
                raise self._refusal(conn, listing_id)
            keep = [*_snapshot_keys(snapshot), *(m.blob_key for m in media)]
            _drop_holds(conn, listing_id, keep)
            if isinstance(snapshot, FileSnapshot):
                _drop_kept_copies(conn, listing_id, snapshot.copy_key)
        return _listing(row)

    def mark_unpublished(self, listing_id: str) -> Listing:
        """The listing taken off the public site, and its holds dropped; 404 when it is
        gone."""
        with self.pool.connection() as conn, conn.transaction():
            row = conn.execute(
                "UPDATE storefront_listings SET published = false, snapshot = NULL,"
                " media = '[]', published_at = NULL, updated_at = clock_timestamp()"
                f" WHERE id = %s RETURNING {_COLUMNS}",
                (listing_id,),
            ).fetchone()
            if row is None:
                raise listing_not_found(listing_id)
            _drop_holds(conn, listing_id)
        return _listing(row)

    def release_unheld(self, listing_id: str) -> None:
        """Drop every hold of the listing on a blob its row does not name, under the row
        lock: after a failed publish, whose copies are held but never recorded. A
        published listing keeps its snapshot and media; an unpublished one keeps
        nothing (an edit's own drop may have run before the publish took its holds). A file
        listing keeps the held copy its row pins, and loses any other one a publish took
        (#6710 §5.2)."""
        with self.pool.connection() as conn, conn.transaction():
            row = conn.execute(
                "SELECT published, snapshot, media, library_file FROM storefront_listings"
                " WHERE id = %s FOR UPDATE",
                (listing_id,),
            ).fetchone()
            keep: list[str] = []
            if row is not None and row["published"]:
                stored = _SNAPSHOT.validate_python(row["snapshot"])
                keep = [*_snapshot_keys(stored), *(m["blob_key"] for m in row["media"])]
            _drop_holds(conn, listing_id, keep)
            found = None if row is None else row["library_file"]
            pinned = None if found is None else found.get("pinned")
            _drop_kept_copies(conn, listing_id, None if pinned is None else file_copy_key(pinned))

    def begin_publish(self, listing_id: str) -> Callable[[], None]:
        """Take the listing's publish lock, or 409 ``listing_publishing`` when another
        publish of it runs: publishes of one listing never overlap, so a failing one
        never drops the holds a running one took. The lock is a session advisory lock on
        a connection of its own, never the rows pool's: a publish's git, schema build and
        uploads take seconds, and publishes running at once would otherwise keep the
        pooled connections every other route needs. At most :data:`PUBLISH_LOCKS_MAX`
        such connections are open at once; one more publish is 503
        ``listing_publish_busy``. The returned function unlocks and closes it; closing
        the connection alone also ends the lock."""
        locks = self._publish_locks
        if not locks.take():
            raise problem(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "listing_publish_busy",
                f"{PUBLISH_LOCKS_MAX} listings are being published already;"
                " try again when one is done",
            )
        try:
            conninfo = self.pool.conninfo
            conn = psycopg.connect(
                conninfo() if callable(conninfo) else conninfo,
                autocommit=True,
                connect_timeout=PUBLISH_LOCK_CONNECT_TIMEOUT,
                application_name=PUBLISH_LOCKS_NAME,
            )
        except BaseException:
            locks.give_back()
            raise
        key = (f"{HOLDER}:{listing_id}",)
        try:
            row = conn.execute(
                "SELECT pg_try_advisory_lock(hashtextextended(%s, 0))", key
            ).fetchone()
            if row is None or not row[0]:
                raise problem(
                    status.HTTP_409_CONFLICT,
                    "listing_publishing",
                    f"listing {listing_id!r} is being published; try again when it is done",
                )
        except BaseException:
            conn.close()
            locks.give_back()
            raise

        def end() -> None:
            try:
                conn.execute("SELECT pg_advisory_unlock(hashtextextended(%s, 0))", key)
            finally:
                conn.close()
                locks.give_back()

        return end

    def filament_colours(self) -> dict[str, str]:
        """Each price-book filament not archived, by id: its colour (``#RRGGBB``)."""
        with self.pool.connection() as conn:
            rows = conn.execute(
                "SELECT id, colour FROM filaments WHERE archived_at IS NULL"
            ).fetchall()
        return {row["id"]: row["colour"] for row in rows}

    def filament_materials(self) -> dict[str, str]:
        """Each price-book filament not archived, by id: its material (#6153, #6258)."""
        with self.pool.connection() as conn:
            rows = conn.execute(
                "SELECT id, material FROM filaments WHERE archived_at IS NULL"
            ).fetchall()
        return {row["id"]: row["material"] for row in rows}

    def support_filaments(self) -> set[str]:
        """The ids of the price-book filaments not archived whose material is a support
        material (`wire.py` `is_support`, #6152)."""
        with self.pool.connection() as conn:
            rows = conn.execute(
                "SELECT id, material FROM filaments WHERE archived_at IS NULL"
            ).fetchall()
        return {row["id"] for row in rows if is_support(row["material"])}


# -- publish ---------------------------------------------------------------------------


def _unprocessable(slug: str, detail: str, name: str | None = None) -> ApiError:
    extensions = {} if name is None else {"name": name}
    return problem(status.HTTP_422_UNPROCESSABLE_CONTENT, slug, detail, **extensions)


def _takes(parameter: Parameter, value: ParamValue) -> bool:
    try:
        format_scad_value(parameter, value)
    except ValueError:
        return False
    return True


def _whole_multiple(step: float, of: float) -> bool:
    """Whether ``step`` is a whole number of ``of``s, to a float's rounding. A schema
    step of 0 or less constrains nothing."""
    if of <= 0:
        return True
    times = step / of
    return times >= 1 - 1e-9 and abs(times - round(times)) < 1e-9


def _on_grid(offset: float, step: float) -> bool:
    """Whether ``offset`` is a whole number of ``step``s, to a float's rounding."""
    times = offset / step
    return abs(times - round(times)) < 1e-9


def _check_colour(name: str, value: ParamValue, colours: Collection[str]) -> None:
    """``value`` as the colour of one of the listing's filaments, or 422."""
    if not isinstance(value, str) or value.casefold() not in {c.casefold() for c in colours}:
        raise _unprocessable(
            "listing_colour_unknown",
            f"{name!r} is {value!r}, which is not the colour of a listing filament",
            name,
        )


#: Why a default is outside its bounds, as the shop reads it (`value_reason`, #6144).
_WHY: dict[InputReason, str] = {
    "unknown": "the template has no such parameter",
    "locked": "the parameter is locked",
    "range": "it is outside the minimum and maximum",
    "step": "it is not on the step",
    "choice": "it is not one of the choices",
    "length": "it is longer than the maximum length",
    "colour": "no listing filament has that colour",
}


def _check_default(parameter: Parameter, bound: ParamBound, colours: Collection[str]) -> None:
    """The value an unpicked render of ``parameter`` takes (`effective_default`) as one
    the listing allows, or 422: ``listing_colour_unknown`` for a colour no listing
    filament has, else ``listing_default_invalid`` (#6144). A render would refuse it."""
    name = parameter.name
    value = effective_default(parameter, bound)
    if value is None:
        return
    if parameter.type == "color":
        _check_colour(name, value, colours)
    reason = value_reason(parameter, bound, value, {c.casefold() for c in colours})
    if reason is not None:
        whose = "the listing's" if bound.default is not None else "the template's"
        raise _unprocessable(
            "listing_default_invalid",
            f"{name!r} starts at {whose} default {value!r}, outside its bounds: {_WHY[reason]}",
            name,
        )


def _check_bound(parameter: Parameter, bound: ParamBound, colours: Collection[str]) -> None:
    """``bound`` as a subset of what the schema lets ``parameter`` take, or 422."""
    name = parameter.name
    outside = _unprocessable(
        "listing_bounds_outside_schema",
        f"the bounds of {name!r} are not inside what its schema allows",
        name,
    )
    if parameter.type == "color":
        if not isinstance(bound, ChoiceBound):
            raise outside
        for choice in bound.choices:
            _check_colour(name, choice, colours)
        return
    if isinstance(bound, NumberBound):
        if parameter.type not in _NUMBERS or bound.min > bound.max:
            raise outside
        if not (_takes(parameter, bound.min) and _takes(parameter, bound.max)):
            raise outside
        if parameter.type == "integer" and not all(
            float(n).is_integer() for n in (bound.min, bound.max, bound.step or 1)
        ):
            raise outside
        # On a schema with a step, the customer's values stay on its grid: a step that
        # is a whole number of the schema's, from a least value on the grid.
        if parameter.step is not None and parameter.step > 0:
            if bound.step is None or not _whole_multiple(bound.step, parameter.step):
                raise outside
            origin = parameter.min if parameter.min is not None else 0.0
            if not _on_grid(bound.min - origin, parameter.step):
                raise outside
        return
    if isinstance(bound, TextBound):
        if parameter.type != "string" or parameter.options:
            raise outside
        if parameter.max_length is not None and bound.max_length > parameter.max_length:
            raise outside
        return
    # A choice: a font or a template's own `file` samples are never offered to the public.
    if parameter.type in ("file", "font") or not all(_takes(parameter, c) for c in bound.choices):
        raise outside


def checked_fixed(
    schema: CustomizerSchema,
    body: ListingInput,
    colours: Mapping[str, str],
    supports: Collection[str] = (),
) -> dict[str, ParamValue]:
    """The listing checked against ``schema`` and the price book's ``colours`` (by
    filament id), and every value a render of it uses that the customer does not choose:
    its fixed values, and every parameter it does not name at the schema's default
    (plan point 13). Raises the 422 of the first fault.

    A colour a customer may pick, or one the shop locked or left at its default, must be
    a listing filament's (plan point 12). A parameter in the source's hidden group is
    never in ``schema`` (`render/schema.py` `build_schema` leaves it out), so it is
    neither checked nor fixed here: a render takes it from the source.

    Support stays the shop's (#6152): a parameter whose name, caption, group or shown
    label sets support (`SUPPORT_PARAM`, `_sets_support`) is never offered (422
    ``listing_support_offered``), a customer's colour choice is never a support
    filament's (``supports``, by id), and a support colour the shop locked, or left at
    its default, is not checked against the listing's colours."""
    for filament_id in body.colours:
        if filament_id not in colours:
            raise _unprocessable(
                "listing_colour_unknown",
                f"{filament_id!r} is not a filament of the price book",
            )
    by_name = {parameter.name: parameter for parameter in schema.parameters}
    for name in [*body.params, *body.fixed]:
        if name not in by_name:
            raise _unprocessable(
                "listing_param_unknown", f"the template has no parameter {name!r}", name
            )
    for name, bound in body.params.items():
        if _sets_support(by_name[name], shown_label(name, bound.label, by_name[name].caption)):
            raise _unprocessable(
                "listing_support_offered",
                f"{name!r} sets support, which the shop chooses; lock it instead of offering it",
                name,
            )
    offered = [colours[filament_id] for filament_id in body.colours]
    pickable = [colours[f] for f in body.colours if f not in supports]
    for name, bound in body.params.items():
        _check_bound(by_name[name], bound, pickable)
        _check_default(by_name[name], bound, pickable)
    for name, value in body.fixed.items():
        if name in body.params:
            raise _unprocessable(
                "listing_fixed_invalid", f"{name!r} is both fixed and offered", name
            )
        if not _takes(by_name[name], value):
            raise _unprocessable("listing_fixed_invalid", f"{name!r} does not take {value!r}", name)
    fixed = dict(body.fixed)
    for parameter in schema.parameters:
        if parameter.name in body.params or parameter.name in fixed:
            continue
        if parameter.initial is not None and _takes(parameter, parameter.initial):
            fixed[parameter.name] = parameter.initial
    for name, value in fixed.items():
        parameter = by_name[name]
        if parameter.type == "color" and not _sets_support(
            parameter, shown_label(name, None, parameter.caption)
        ):
            _check_colour(name, value, offered)
    return fixed


def check_materials(
    body: ListingInput, materials: Mapping[str, str], allowed: Collection[str]
) -> None:
    """422 ``listing_material_not_allowed`` (with ``name``, the filament id) for a
    listing filament whose material (``materials``, by id) is not one of ``allowed``,
    casefolded (#6258: the listing's materials, else the shop's default). A support
    material is the shop's choice and never offered (#6152), so it is not checked: a
    locked support colour still needs its filament."""
    wanted = {material_key(m) for m in allowed}
    for filament_id in body.colours:
        material = materials.get(filament_id)
        if material is None or is_support(material):
            continue  # `checked_fixed` refuses a filament the price book lacks.
        if material_key(material) not in wanted:
            raise _unprocessable(
                "listing_material_not_allowed",
                f"{filament_id!r} is {material}, which this listing does not allow; allow"
                f" {material} or take the filament out",
                filament_id,
            )


def check_locked_colours(
    schema: CustomizerSchema,
    fixed: Mapping[str, ParamValue],
    body: ListingInput,
    colours: Mapping[str, str],
    materials: Mapping[str, str],
    allowed: Sequence[str],
) -> None:
    """422 ``listing_locked_colours_unprintable`` (with ``names``, the locked colour
    parameters) when none of ``allowed`` is printable (`printable_materials`, ``fixed``
    as `checked_fixed` answers it, the listing's customer filaments from ``colours`` and
    ``materials``, by id): none offers every colour the shop locked and a choice of each
    offered colour parameter. So an offered parameter with no choice in a lock's
    material causes it too. A print is made of one material (#6258), and a render would
    refuse every visitor (#6302 review)."""
    locks = locked_colours(schema, fixed, body.params)
    by_name = {p.name: p for p in schema.parameters}
    offers_colour = any(
        (p := by_name.get(n)) is not None and p.type == "color" for n in body.params
    )
    if not locks and not offers_colour:
        return
    offered = [
        (materials[f], colours[f])
        for f in body.colours
        if f in materials and f in colours and not is_support(materials[f])
    ]
    if printable_of(schema, fixed, body.params, offered, allowed):
        return
    names = list(locks)
    raise problem(
        status.HTTP_422_UNPROCESSABLE_CONTENT,
        "listing_locked_colours_unprintable",
        "no allowed material offers every locked colour"
        + (f" ({', '.join(names)})" if names else "")
        + " and a choice of each offered colour; add them in one material, or unlock one",
        names=names,
    )


async def with_inputs_version(core: Core, body: ListingInput) -> ListingInput:
    """``body`` as a save keeps it: a pipeline template's inputs with no version are of its
    commit's ``INPUTS_VERSION`` (#5701), which the row keeps, so a publish at a later commit
    migrates them. Unchanged for a template or a revision that cannot be read: publish
    refuses those. `check_source`'s 422 comes first, so no path is made of a slug that is
    not a template's id; and the commit is one of the template's in the history, as
    `resolve_reference` asks, whatever export of it is on the volume."""
    check_source(body)
    slug, commit = body.slug, body.commit
    if not body.inputs or body.inputs_v is not None or slug is None or commit is None:
        return body

    def known() -> bool:
        return (
            core.catalogue.exists(slug)
            and core.history.available
            and core.history.touched(core.history.resolve(commit), model_path(slug))
        )

    try:
        if not await asyncio.to_thread(known):
            return body
        directory, _ = await source_directory(slug, commit, paths=core.paths, history=core.history)
    except (
        GitError,
        RevisionNotFoundError,
        SnapshotUnavailableError,
        tarfile.TarError,
        OSError,
    ) as error:
        logger.warning(
            "the inputs version of %s@%s was not read: %s", slug, commit, type(error).__name__
        )
        return body
    facts = await asyncio.to_thread(pipeline_facts, directory, slug)
    if facts is None or facts.inputs_version is None:
        return body
    return body.model_copy(update={"inputs_v": facts.inputs_version})


async def _commit_facts(
    core: Core, slug: str, commit: str
) -> tuple[ListingSnapshot, PipelineFacts | None]:
    """The commit's schema, pipeline flag, name and library pins, without the snapshot
    key and the inputs, and what it declares of its pipeline (None with no pipeline); 422
    ``listing_reference`` for a slug or commit that is not a revision of a template."""
    fetcher = CheckoutFetcher(core.libraries, core.installs, core.checkouts)
    try:
        resolved = await resolve_reference(
            core.catalogue,
            core.history,
            core.outputs,
            paths=core.paths,
            config=core.config,
            fetcher=fetcher,
            slug=slug,
            commit=commit,
            inputs=None,
            output_id=None,
        )
        source = await resolve_source(
            slug, commit, paths=core.paths, history=core.history, fetcher=fetcher
        )
    except (ReferenceError, TemplateDeletedError) as error:
        raise _unprocessable("listing_reference", str(error)) from None
    except (GitError, RevisionNotFoundError) as error:
        raise _unprocessable("listing_reference", f"{slug}@{commit}: {error}") from None
    try:
        schema = await cached_schema(
            source.scad, source.schema_cache, config=source.configure(core.config)
        )
    except (OSError, OpenSCADError) as error:
        raise ApiError(
            status.HTTP_503_SERVICE_UNAVAILABLE, f"the schema could not be built: {error}"
        ) from None
    pipeline = await asyncio.to_thread(pipeline_facts, source.scad.parent, slug)
    reference = resolved.reference
    snapshot = ListingSnapshot(
        schema=schema,
        pipeline=pipeline is not None,
        template_name=reference.template_name,
        libraries=list(reference.libraries),
        snapshot_key="",
    )
    return snapshot, pipeline


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


async def _copy_media(
    core: Core, refs: BlobRefs, listing: Listing, slug: str, title: str
) -> list[ListingMedia]:
    """Each chosen media file stored as ``listing-media-<sha256>`` and held."""
    content = core.store.content
    assert content is not None
    copied: list[ListingMedia] = []
    for media_id in listing.media_ids:
        try:
            view, path = await asyncio.to_thread(core.catalogue.media_item, slug, media_id)
        except (MediaNotFoundError, ModelNotFoundError):
            raise _unprocessable(
                "listing_media_unknown", f"the template has no media {media_id!r}"
            ) from None
        key = f"listing-media-{await asyncio.to_thread(_sha256, path)}"
        data = await asyncio.to_thread(path.open, "rb")
        try:
            await content.put(
                "media",
                data,
                name=view.file,
                scope=BlobScope(slug=slug, title=title),
                key=key,
            )
        finally:
            await asyncio.to_thread(data.close)
        await asyncio.to_thread(refs.add, key, HOLDER, listing.id)
        copied.append(
            ListingMedia(
                blob_key=key,
                kind=view.kind,
                media_type=view.content_type,
                caption=view.caption,
                media_id=media_id,
            )
        )
    return copied


def check_sliceable(
    profile: StorefrontSliceProfile | None,
    listing: ListingInput,
    materials: Mapping[str, str],
) -> None:
    """422 ``listing_material_unsliceable``, with ``materials``, when the shop slice
    profile has no filament type for a material of the listing's filaments (``materials``, by
    filament id). A support material needs none, and with no profile nothing is checked:
    the listing is then shown with no price (#6153)."""
    missing = missing_materials(profile, (materials[f] for f in listing.colours if f in materials))
    if missing:
        raise problem(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "listing_material_unsliceable",
            "the shop slice profile has no filament type for "
            + ", ".join(missing)
            + ": add one in Settings > Shop > Pricing",
            materials=missing,
        )


async def publish(core: AppState, store: ListingStore, listing_id: str) -> Listing:
    """The listing checked against its commit and published (see the module's notes).
    409 ``storefront_needs_s3`` unless the store is S3; 422 ``listing_param_unknown``,
    ``listing_bounds_outside_schema``, ``listing_fixed_invalid``,
    ``listing_default_invalid``, ``listing_colour_unknown``, ``listing_media_unknown``,
    ``listing_material_not_allowed`` (`check_materials`, #6258),
    ``listing_locked_colours_unprintable`` (`check_locked_colours`, #6302 review),
    ``listing_reference`` for a listing its commit or the price book does not back,
    `pipeline_inputs.py`'s for a pipeline template's inputs (#5701),
    ``listing_material_unsliceable`` for a material the shop slice profile has no filament
    type for (#6153); 409 ``listing_changed`` when it was edited while it was being
    published; 409 ``listing_publishing`` while another
    publish of it runs (it is refused, not queued); 503 ``listing_publish_busy`` while
    :data:`PUBLISH_LOCKS_MAX` other publishes run. A file listing is checked and kept as
    `file_listings.py` `publish_file` says (#6710 §5)."""
    listing = await asyncio.to_thread(store.get, listing_id)
    if listing is None:
        raise listing_not_found(listing_id)
    snapshots = core.store.snapshots
    # The public site serves listing media as presigned GETs, and a visitor's render
    # reads the snapshot from the content store (plan).
    if core.store.backend != "s3" or snapshots is None:
        raise needs_s3()
    end = await asyncio.to_thread(store.begin_publish, listing.id)
    try:
        return await _publish(core, store, listing, snapshots)
    finally:
        await asyncio.to_thread(end)


async def _publish(
    core: AppState, store: ListingStore, listing: Listing, snapshots: SnapshotStore
) -> Listing:
    if listing.source == "library_file":
        # Here, not at the top: that module builds on this one.
        from scadbuddy.orders.storefront.file_listings import publish_file

        return await publish_file(core, store, listing)
    assert listing.slug is not None and listing.commit is not None
    facts, pipeline = await _commit_facts(core, listing.slug, listing.commit)
    inputs: dict[str, JsonValue] = {}
    if pipeline is None:
        check_unexpected(listing)
    else:
        inputs = await settled_inputs(
            core.render, listing, listing.slug, listing.commit, pipeline, facts.schema_
        )
        check_set_params(listing, facts.schema_, pipeline.sets_params)
        # `settled_inputs` refuses a pipeline whose version cannot be read.
        assert pipeline.inputs_version is not None
    colours = await asyncio.to_thread(store.filament_colours)
    supports = await asyncio.to_thread(store.support_filaments)
    fixed = checked_fixed(facts.schema_, listing, colours, supports)
    materials = await asyncio.to_thread(store.filament_materials)
    shop = (await asyncio.to_thread(core.settings_store.snapshot)).runtime.storefront_materials
    allowed = effective_materials(listing, shop)
    check_materials(listing, materials, allowed)
    check_locked_colours(facts.schema_, fixed, listing, colours, materials, allowed)
    profile = (await asyncio.to_thread(core.settings_store.load)).storefront_slice_profile
    check_sliceable(profile, listing, materials)
    refs = BlobRefs(core.projection.pool)
    try:
        key = await snapshots.ensure(listing.slug, listing.commit)
        await asyncio.to_thread(refs.add, key, HOLDER, listing.id)
        media = await _copy_media(core, refs, listing, listing.slug, facts.template_name)
        return await asyncio.to_thread(
            store.mark_published,
            listing.id,
            snapshot=facts.model_copy(
                update={
                    "snapshot_key": key,
                    "fixed": fixed,
                    "inputs": inputs,
                    "inputs_version": 0 if pipeline is None else pipeline.inputs_version,
                }
            ),
            media=media,
            expected_updated_at=listing.updated_at,
        )
    except BaseException:
        await asyncio.to_thread(store.release_unheld, listing.id)
        raise


def _check_pictures(
    core: AppState, slug: str, media_ids: Sequence[str], kept: Collection[str] = ()
) -> None:
    """422 ``listing_media_duplicate`` for an id named twice, ``listing_media_unknown``
    for one the template does not have (or whose file is missing), and
    ``listing_media_not_image`` for a video not in ``kept``. The store shows a listing's
    video (publish takes one, as Save draft does), but this route adds images only; a
    video the listing already shows is ``kept`` and stays, so a listing with one can
    still have its pictures changed here (#6290)."""
    seen: set[str] = set()
    for media_id in media_ids:
        if media_id in seen:
            raise _unprocessable("listing_media_duplicate", f"media {media_id!r} is named twice")
        seen.add(media_id)
        try:
            view, _path = core.catalogue.media_item(slug, media_id)
        except (MediaNotFoundError, ModelNotFoundError):
            raise _unprocessable(
                "listing_media_unknown", f"the template has no media {media_id!r}", name=media_id
            ) from None
        if view.kind != "image" and media_id not in kept:
            raise _unprocessable(
                "listing_media_not_image",
                f"media {media_id!r} is a {view.kind}, not an image",
                name=media_id,
            )


async def change_media(
    core: AppState,
    store: ListingStore,
    listing_id: str,
    media_ids: Sequence[str],
    *,
    expected_updated_at: datetime,
) -> Listing:
    """The listing's pictures set to ``media_ids`` (#6213), each an image of its
    template or a video the listing already shows (#6290), in the order to show them. A
    draft stays a draft. A published listing is published again at once, so it stays on
    the public site and shows the new pictures; when that publish is refused, the
    pictures are kept and the public site shows what was last published (the listing's
    ``media``, each with its ``media_id``) until the next publish. Refusals: 404
    ``listing_not_found``, 409 ``listing_changed``, the 422s of `_check_pictures`, and
    those of `publish`. A refusal that comes after the pictures were written says so with
    the extension ``pictures_saved: true`` (any failure of the republish that is not a
    refusal is 500 ``listing_republish_failed`` with it), so a client never has to guess
    whether its change landed."""
    listing = await asyncio.to_thread(store.get, listing_id)
    if listing is None:
        raise listing_not_found(listing_id)
    # The cheap check first: a stale read is refused before any media is read.
    if listing.updated_at != expected_updated_at:
        raise _changed(listing_id)
    if listing.slug is None:
        # A file listing's pictures (#6710): checked whole when it is published.
        from scadbuddy.orders.storefront.file_listings import check_file_pictures

        check_file_pictures(media_ids)
    else:
        await asyncio.to_thread(
            _check_pictures, core, listing.slug, media_ids, frozenset(listing.media_ids)
        )
    changed = await asyncio.to_thread(
        store.set_media, listing_id, media_ids, expected_updated_at=expected_updated_at
    )
    if not changed.published:
        return changed
    try:
        return await publish(core, store, listing_id)
    except ApiError as refused:
        refused.extensions["pictures_saved"] = True
        raise
    except Exception as error:
        raise problem(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            "listing_republish_failed",
            "the pictures were saved, but publishing the listing again failed;"
            " the store shows the last published pictures",
            pictures_saved=True,
        ) from error


async def unpublish(store: ListingStore, listing_id: str) -> Listing:
    """The listing off the public site; its hold on the snapshot and the media goes with
    it, so the sweep may take them once nothing else holds them."""
    return await asyncio.to_thread(store.mark_unpublished, listing_id)


# -- the public site's view (#5282 Task 6) ----------------------------------------------


def public_content(core: Core) -> ContentStore:
    """The S3 content store the public site's media is presigned on. On any other the
    fault is the operator's, not the visitor's: 503 ``storefront_needs_s3`` with a
    plain text and reason ``not_configured`` (the edge's client answers it at once),
    and the operator's text logged at most once a minute."""
    global _needs_s3_warned
    content = core.store.content
    if (
        core.store.backend == "s3"
        and content is not None
        and isinstance(content.backend, S3ContentBackend)
    ):
        return content
    now = time.monotonic()
    if _needs_s3_warned is None or now - _needs_s3_warned >= NEEDS_S3_WARN_EVERY:
        _needs_s3_warned = now
        logger.warning("the public storefront is off: set store_backend to s3 in Settings")
    raise problem(
        status.HTTP_503_SERVICE_UNAVAILABLE,
        "storefront_needs_s3",
        "The shop is not available right now.",
        reason=NOT_CONFIGURED,
    )


def _public_param(
    name: str, bound: ParamBound, by_name: Mapping[str, Parameter], colours: Collection[str]
) -> PublicParam:
    """``bound`` with what the page shows. A colour's choices keep only ``colours`` (the
    listing filaments the price book still has and a customer may pick, never a support
    material, `customer_filaments`, #6152; casefolded), and its ``default`` only
    when it is one of them. ``default`` is what a render takes while the customer picks
    none (`effective_default`); a choice's outside its choices, or a number's outside its
    range or off its step, is not shown (#6144)."""
    parameter = by_name.get(name)
    shown = {
        "label": shown_label(name, bound.label, parameter.caption if parameter else None),
        "group": parameter.group if parameter is not None else "",
        "colour": parameter is not None and parameter.type == "color",
    }
    fields = {**bound.model_dump(), **shown}
    # What an unpicked render takes (#6144): the page preselects it.
    start = effective_default(parameter, bound) if parameter is not None else bound.default
    fields["default"] = start
    if isinstance(bound, TextBound):
        fields["placeholder"] = start if isinstance(start, str) and start.strip() else None
    if isinstance(bound, ChoiceBound) and shown["colour"]:
        # Each colour once, the first spelling kept (#6299 review). The page picks a
        # filament and sends its own spelling, so the prepare run (#6237) takes each
        # filament's spelling, not this one.
        kept: dict[str, str] = {}
        for c in bound.choices:
            if isinstance(c, str) and c.casefold() in colours:
                kept.setdefault(c.casefold(), c)
        fields["choices"] = list(kept.values())
        if not (isinstance(start, str) and start.casefold() in colours):
            fields["default"] = None
    elif isinstance(bound, ChoiceBound) and not any(
        same_value(choice, start) for choice in bound.choices if start is not None
    ):
        # Publish refuses such a default; a listing saved before #6144 may still hold one.
        fields["default"] = None
    elif (
        isinstance(bound, NumberBound)
        and parameter is not None
        and start is not None
        and value_reason(parameter, bound, start, colours) is not None
    ):
        # The same for a number outside its range or off its step (#6144).
        fields["default"] = None
    if isinstance(bound, NumberBound):
        return PublicNumber.model_validate(fields)
    if isinstance(bound, ChoiceBound):
        return PublicChoice.model_validate(fields)
    return PublicText.model_validate(fields)


async def _media_url(content: ContentStore, listing_id: str, key: str) -> str | None:
    """A presigned GET of the held blob ``key``, or None (logged, never with a URL) when
    the index lost it. It reads the index only: the listing holds the blob, so no HEAD
    is needed."""
    stat = await asyncio.to_thread(content.index.get, key)
    if stat is None or stat.ref.backend != content.name:
        logger.warning(
            "listing %s names media %s, which the blob index does not have; left out",
            listing_id,
            key,
            extra={"listing_id": listing_id, "blob_key": key},
        )
        return None
    backend = content.backend
    assert isinstance(backend, S3ContentBackend)
    return await backend.presign_get(stat.ref.backend_id, PUBLIC_MEDIA_TTL)


def listing_cursor(listing: Listing) -> str:
    """The public list's cursor after ``listing``: its position and id, as hex of JSON."""
    return json.dumps([listing.position, listing.id], separators=(",", ":")).encode().hex()


def cursor_after(cursor: str) -> tuple[int, str]:
    """The position and id a `listing_cursor` names; 422 ``listing_cursor_invalid`` for
    any other text."""
    try:
        position, listing_id = json.loads(bytes.fromhex(cursor))
    except (UnicodeDecodeError, ValueError, TypeError):
        position = listing_id = None
    if (
        not isinstance(position, int)
        or isinstance(position, bool)
        # ``position`` is an ``integer`` column: a cursor past it was never given out.
        or not -(2**31) <= position < 2**31
        or not isinstance(listing_id, str)
        or not LISTING_ID.fullmatch(listing_id)
    ):
        raise problem(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "listing_cursor_invalid",
            "This page of designs is not one the shop gave out.",
        )
    return position, listing_id


@dataclass(frozen=True)
class _Offered:
    """What a visitor of a published listing is offered (`_offered`)."""

    #: The effective materials (`effective_materials`), in order.
    materials: list[str]
    #: Their customer filaments, in the listing's order (never support, #6152).
    filaments: list[Filament]
    params: dict[str, PublicParam]
    #: Whether a render can be made: a printable material (or no colour to print), and
    #: a colour left for every colour parameter (the page's `colourGone`).
    available: bool
    #: A file listing's parts (#6710 §6.1); empty for a template.
    slots: list[PublicSlot] = field(default_factory=list)


def _offered_file(
    listing: Listing,
    snapshot: FileSnapshot,
    filaments: Mapping[str, Filament],
    shop_materials: Sequence[str],
) -> _Offered:
    """A file listing's materials, filaments and parts (#6710 §6.1, §6.2). Each offered
    slot takes any colour of the print's one material (`file_prices.py` `file_choice`), so
    a material is printable when the listing offers a customer filament of it, and the
    listing is available when one is. Each part starts at the colour closest to the file's
    own (`closest_colour.py`) among the first printable material's filaments."""
    effective = effective_materials(listing, shop_materials)
    offered = customer_filaments(listing, filaments, effective)
    first = next(
        (
            [f for f in offered if material_key(f.material) == material_key(m)]
            for m in effective
            if any(material_key(f.material) == material_key(m) for f in offered)
        ),
        [],
    )
    candidates = [Swatch(hex=f.colour, name=f.colour_name, alpha=f.alpha) for f in first]
    slots: list[PublicSlot] = []
    for number, part in enumerate(snapshot.offered, start=1):
        index = closest_colour(Swatch(hex=part.colour, name=None), candidates)
        slots.append(
            PublicSlot(
                slot=part.slot,
                label=f"Part {number}",
                default=None if index is None else first[index].id,
            )
        )
    return _Offered(
        materials=effective, filaments=offered, params={}, available=bool(first), slots=slots
    )


def page_colours(
    listing: Listing, filaments: Mapping[str, Filament], shop_materials: Sequence[str]
) -> dict[int, str] | None:
    """The filament of each part a visitor's page of the published file ``listing`` opens
    on (#7523): the page knows a part by its colour (`fileParts.ts` `partFilaments`), so it
    takes the first filament of the part's default colour in the default's material. None
    when a part has none: the listing cannot be ordered."""
    snapshot = listing.file_snapshot
    assert snapshot is not None
    shown = _offered_file(listing, snapshot, filaments, shop_materials)
    by_id = {f.id: f for f in shown.filaments}
    colours: dict[int, str] = {}
    for part in shown.slots:
        if part.default is None:
            return None
        start = by_id[part.default]
        colours[part.slot] = next(
            f.id
            for f in shown.filaments
            if f.colour.casefold() == start.colour.casefold()
            and material_key(f.material) == material_key(start.material)
        )
    return colours


def _offered(
    listing: Listing, filaments: Mapping[str, Filament], shop_materials: Sequence[str]
) -> _Offered:
    """The public listing's materials, filaments and parameters. The filaments and the
    choices come from the printable materials only (#6302 review): the same filaments
    and live materials a render takes (`printable_materials` of `effective_materials`),
    so a visitor never sees a colour that can only clash, and a listing no render can
    make reads as unavailable. The materials stay the effective list. The parameters are in
    the schema's order. A file listing's are `_offered_file`'s."""
    if (file := listing.file_snapshot) is not None:
        return _offered_file(listing, file, filaments, shop_materials)
    by_name = {p.name: p for p in listing.design[2].schema_.parameters}
    effective = effective_materials(listing, shop_materials)
    printable = printable_materials(listing, filaments, effective)
    offered = customer_filaments(listing, filaments, printable)
    colours = {f.colour.casefold() for f in offered}
    # The template's order (#8141): ``listing.params`` comes from a `jsonb` column, which
    # keeps no key order. A name the schema lacks goes last, in the stored order.
    place = {name: index for index, name in enumerate(by_name)}
    ordered = sorted(listing.params.items(), key=lambda item: place.get(item[0], len(place)))
    params = {name: _public_param(name, b, by_name, colours) for name, b in ordered}
    gone = any(isinstance(p, PublicChoice) and p.colour and not p.choices for p in params.values())
    available = (bool(printable) or not needs_material(listing)) and not gone
    return _Offered(materials=effective, filaments=offered, params=params, available=available)


async def public_card(
    content: ContentStore,
    listing: Listing,
    filaments: Mapping[str, Filament],
    shop_materials: Sequence[str],
) -> PublicListingCard:
    """``listing`` as a card of the public list (#6154): its first picture as the one
    presigned GET, and whether it can be ordered (`_offered`: a printable material, and a
    filament a customer may pick for every colour it offers, #6258, #6302 review)."""
    assert listing.snapshot is not None
    available = _offered(listing, filaments, shop_materials).available
    image = None
    for item in listing.media:
        if item.kind != "image":
            continue
        url = await _media_url(content, listing.id, item.blob_key)
        if url is not None:
            image = PublicMedia(url=url, kind=item.kind, caption=item.caption)
            break
    return PublicListingCard(
        id=listing.id,
        title=listing.title,
        description=listing.description,
        image=image,
        available=available,
    )


async def public_listing(
    content: ContentStore,
    listing: Listing,
    filaments: Mapping[str, Filament],
    shop_materials: Sequence[str],
) -> PublicListing:
    """The published ``listing`` as the public site shows it: each bound with its
    schema label and group, its effective materials (the listing's, else
    ``shop_materials``, #6258), the listing's filaments the price book still has
    (``filaments``, by id) and a customer may pick (never a support material, and only
    of those materials, `customer_filaments`, #6152, #6258), and each media file as a
    presigned GET of `PUBLIC_MEDIA_TTL`. A media file the index lost is left out, and
    logged."""
    assert listing.snapshot is not None
    shown = _offered(listing, filaments, shop_materials)
    media: list[PublicMedia] = []
    for item in listing.media:
        url = await _media_url(content, listing.id, item.blob_key)
        if url is not None:
            media.append(PublicMedia(url=url, kind=item.kind, caption=item.caption))
    file = listing.file_snapshot
    previews = (
        [listing_preview_path(listing.id, plate) for plate in file.previews]
        if file is not None
        else []
    )
    return PublicListing(
        id=listing.id,
        source=listing.source,
        title=listing.title,
        description=listing.description,
        params=shown.params,
        colours=[
            PublicFilament(
                id=f.id,
                colour=f.colour,
                colour_name=f.colour_name,
                material=f.material,
                alpha=f.alpha,
                extra_colours=f.extra_colours,
                effect=f.effect,
                subtype=f.subtype,
                brand=f.brand,
            )
            for f in shown.filaments
        ],
        materials=shown.materials,
        available=shown.available,
        media=media,
        updated_at=listing.updated_at,
        slots=shown.slots,
        previews=previews,
    )


def published_listing(
    store: ListingStore,
    listing_id: str,
    *,
    source: Literal["template", "library_file"] | None = "template",
) -> Listing:
    """The listing, when it is published and sells ``source`` (either, for None); 404
    ``listing_not_found`` for an unpublished or unknown one alike, so a visitor cannot tell
    them apart, and for an id that is not one, before any lookup. A published one that
    sells the other source is 409 ``listing_changed``: the shop switched it since the
    page read it, and the page loads it again (#6710). The public page takes either."""
    listing = store.get(listing_id) if LISTING_ID.fullmatch(listing_id) else None
    if listing is None or not listing.published or listing.snapshot is None:
        raise no_such_listing()
    if source is not None and listing.source != source:
        raise page_outdated()
    return listing


def no_such_listing() -> ApiError:
    """404 ``listing_not_found``, as a visitor reads it."""
    return problem(status.HTTP_404_NOT_FOUND, "listing_not_found", "There is no such listing.")


def page_outdated() -> ApiError:
    """409 ``listing_changed``, as a visitor reads it: the listing moved since its page
    read it."""
    return problem(
        status.HTTP_409_CONFLICT, "listing_changed", "This listing has changed. Load it again."
    )
