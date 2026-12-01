"""Resolving a library to a pin (#93), shared by ``PUT /models/{slug}/libraries/{name}``
and the create routes that take ``libraries`` (#169).

Its own module because the library routes import the model routes' guards, so the
model routes cannot import the library routes back.
"""

from __future__ import annotations

import contextlib
import logging
import re
from collections.abc import AsyncIterator, Callable, Iterable, Iterator, Sequence
from functools import partial

from fastapi import status

from scadbuddy.core.paths import DataPaths
from scadbuddy.core.problems import ApiError
from scadbuddy.library.catalogue import Catalogue, ModelMeta
from scadbuddy.library.includes import Candidates, PinFixer
from scadbuddy.library.libraries import (
    NAME_PATTERN,
    CheckoutGate,
    InstallPermits,
    LibraryDeclarationError,
    LibraryError,
    LibraryFetchError,
    LibraryNotFoundError,
    LibraryResolverUnavailableError,
    LibraryStore,
    ModelLibrary,
    declared_libraries,
)
from scadbuddy.library.lsp_diagnostics import LspDiagnostic
from scadbuddy.operations.kinds import to_thread_to_end
from scadbuddy.render.diagnostics import Diagnostic

logger = logging.getLogger(__name__)

#: The most curated libraries one create may pin (#444). The create holds
#: :meth:`CheckoutGate.pinning` across every clone, so removals wait on all of them;
#: the gate is not taken per library, because a removal between two of one create's
#: installs could delete a checkout the create has cloned but not yet recorded.
MAX_CREATE_LIBRARIES = 16


@contextlib.contextmanager
def _pin_refusals() -> Iterator[None]:
    """A pin's library errors as the route answers them."""
    try:
        yield
    except LibraryNotFoundError as error:
        raise ApiError(
            status.HTTP_404_NOT_FOUND,
            f"{error.args[0]!r} is not in the catalogue; give a url to pin it from",
        ) from None
    except LibraryFetchError as error:
        raise ApiError(status.HTTP_502_BAD_GATEWAY, str(error)) from None
    except LibraryResolverUnavailableError as error:
        raise ApiError(status.HTTP_503_SERVICE_UNAVAILABLE, str(error)) from None
    except LibraryError as error:
        raise ApiError(status.HTTP_422_UNPROCESSABLE_CONTENT, str(error)) from None


def check_pin(name: str, *, url: str | None, ref: str | None, libraries: LibraryStore) -> None:
    """:func:`resolve_pin`'s refusals that need no clone and no lookup, answered the
    same way."""
    with _pin_refusals():
        libraries.check(name, url=url, ref=ref)


async def resolve_pin(
    name: str,
    *,
    url: str | None,
    ref: str | None,
    libraries: LibraryStore,
    installs: InstallPermits,
) -> ModelLibrary:
    """Clone ``name`` at ``ref`` and return the pin. The caller holds
    :meth:`CheckoutGate.pinning` until the pin is recorded."""
    with _pin_refusals():
        # A clone is a network fetch; off the loop, and a bounded number at a time.
        # A cancel waits for the clone, so the slot and the caller's gate stay held.
        async with installs.permit():
            return await to_thread_to_end(partial(libraries.resolve, name, url=url, ref=ref))


def require_library_names(names: Iterable[str]) -> None:
    """A 422 naming each of ``names`` that is not a usable library name.

    The one refusal for a malformed name, whichever body carried it (#437): the
    multipart form's fields are checked here as given, and the JSON body's pattern
    mismatches are routed here from its validation error.
    """
    malformed = [name for name in dict.fromkeys(names) if not re.fullmatch(NAME_PATTERN, name)]
    if malformed:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"not a usable library name: {', '.join(repr(name) for name in malformed)}",
            libraries=malformed,
        )


@contextlib.asynccontextmanager
async def pinned_at_create(
    names: Sequence[str],
    meta: ModelMeta,
    *,
    libraries: LibraryStore,
    installs: InstallPermits,
    checkouts: CheckoutGate,
) -> AsyncIterator[ModelMeta]:
    """``meta`` with the curated ``names`` pinned at the catalogue's ref, for a create
    to record in its first commit and parse-check against (#169).

    Every name is checked against the catalogue, and their number against
    :data:`MAX_CREATE_LIBRARIES`, before anything is cloned; one the ``meta`` already
    pins (a dropped ``model.json``) keeps that pin. The gate is held until the block
    exits, so no removal deletes a checkout before the create has recorded it.
    """
    wanted = [
        name for name in dict.fromkeys(names) if all(pin.name != name for pin in meta.libraries)
    ]
    require_library_names(wanted)
    if len(wanted) > MAX_CREATE_LIBRARIES:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"a create pins at most {MAX_CREATE_LIBRARIES} libraries, not {len(wanted)}; "
            "pin the rest once the model is created",
            libraries=wanted,
        )
    if not wanted:
        yield meta
        return
    unknown = [name for name in wanted if name not in libraries.catalogue]
    if unknown:
        raise ApiError(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            f"not in the library catalogue: {', '.join(unknown)}; "
            "pin another library by URL once the model is created",
            libraries=unknown,
        )
    async with checkouts.pinning():
        pins = [
            await resolve_pin(name, url=None, ref=None, libraries=libraries, installs=installs)
            for name in wanted
        ]
        yield meta.model_copy(update={"libraries": [*meta.libraries, *pins]})


def pin_fixer(
    slug: str, catalogue: Catalogue, paths: DataPaths, libraries: LibraryStore
) -> PinFixer:
    """The fixes for ``slug``'s missing library files, against the pins it has now
    (#8638). It reads model.json files: call it, and its ``fix``, off the loop."""
    return PinFixer(
        declared_libraries(paths.model_dir(slug)),
        candidates=Candidates(catalogue=libraries.entries(), pin_index=catalogue.library_pin_index),
        libraries_root=paths.libraries,
    )


def with_pin_fixes[Fixable: (Diagnostic, LspDiagnostic)](
    items: list[Fixable],
    target_of: Callable[[Fixable], str | None],
    make_fixer: Callable[[], PinFixer],
) -> list[Fixable]:
    """``items``, each one ``target_of`` names a missing file for with its pin fix
    (#8638). Reads model.json files, so it runs off the loop, and only when some item
    names a file. A model.json that cannot be read, or a fix that fails, gives no fix,
    not a failure: the diagnostics are the answer, the fix is extra."""
    targets = [target_of(item) for item in items]
    if not any(targets):
        return items
    try:
        fixer = make_fixer()
    except (LibraryDeclarationError, OSError, ValueError):
        logger.warning("no pin fixes: the model's libraries could not be read", exc_info=True)
        return items
    fixed: list[Fixable] = []
    for at, (item, target) in enumerate(zip(items, targets, strict=True)):
        if not target:
            fixed.append(item)
            continue
        # A fix reads the pin index from Postgres and walks the checkouts on the
        # volume. Any failure there stops the fixes. The items from here keep no fix,
        # so a failed read does not run again for each item.
        try:
            fix = fixer.fix(target)
        except Exception:
            logger.warning("no pin fixes: a pin fix failed", exc_info=True)
            fixed.extend(items[at:])
            return fixed
        fixed.append(item.model_copy(update={"fix": fix}))
    return fixed
