"""The print check's kept tower judgements (#10194): `bambuddy/print_run.py`
`_CHECK_TOWERS`, `_tower_ended` and `_room_for_tower`."""

from __future__ import annotations

import asyncio
from collections.abc import Iterator

import pytest

from scadbuddy.bambuddy import print_run
from scadbuddy.bambuddy.tower_check import TowerCheck

Key = tuple[str, str, str]


@pytest.fixture(autouse=True)
def _no_judgements() -> Iterator[None]:
    print_run.forget_tower_checks()
    yield
    print_run.forget_tower_checks()


def _key(name: str) -> Key:
    return (name, "H2C", "{}")


async def _judged(release: asyncio.Event | None = None) -> TowerCheck | None:
    if release is not None:
        await release.wait()
    return None


def _started(name: str, release: asyncio.Event | None = None) -> asyncio.Task[TowerCheck | None]:
    task = asyncio.get_running_loop().create_task(_judged(release))
    print_run._CHECK_TOWERS[_key(name)] = task
    return task


async def test_the_oldest_ended_judgements_go_past_the_cap_and_a_running_one_stays(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(print_run, "TOWERS_KEPT", 2)
    release = asyncio.Event()
    running = _started("running", release)
    ended = [_started(name) for name in ("first", "second", "third")]
    await asyncio.gather(*ended)

    print_run._tower_ended(_key("third"), ended[-1])

    # Past the cap of two, the two oldest ended ones go; the running one is not counted out.
    assert list(print_run._CHECK_TOWERS) == [_key("running"), _key("third")]
    release.set()
    await running


async def test_a_new_choice_takes_the_place_of_a_running_judgement_no_check_waits_for(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(print_run, "TOWERS_RUNNING", 2)
    release = asyncio.Event()
    waited = _started("waited", release)
    left = _started("left", release)
    print_run._TOWER_WAITERS[_key("waited")] += 1

    assert print_run._room_for_tower() is True

    assert list(print_run._CHECK_TOWERS) == [_key("waited")]
    with pytest.raises(asyncio.CancelledError):
        await left
    # Every running judgement is waited for: there is no room.
    other = _started("other", release)
    print_run._TOWER_WAITERS[_key("other")] += 1
    assert print_run._room_for_tower() is False
    assert list(print_run._CHECK_TOWERS) == [_key("waited"), _key("other")]
    release.set()
    await asyncio.gather(waited, other)
