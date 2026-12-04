"""#9626: `api/deps.py` `Permits`, a semaphore whose limit a saved setting changes live."""

from __future__ import annotations

import asyncio

import pytest

from scadbuddy.api.deps import Permits


async def test_it_admits_up_to_the_limit_then_waits() -> None:
    permits = Permits(2)
    await permits.acquire()
    await permits.acquire()
    assert permits.locked()
    waiter = asyncio.create_task(permits.acquire())
    await asyncio.sleep(0)
    assert not waiter.done()
    permits.release()
    await waiter
    assert permits.held == 2


async def test_a_larger_limit_lets_the_waiters_in_at_once() -> None:
    permits = Permits(1)
    await permits.acquire()
    waiters = [asyncio.create_task(permits.acquire()) for _ in range(2)]
    await asyncio.sleep(0)
    permits.resize(3)
    await asyncio.gather(*waiters)
    assert permits.held == 3 and permits.locked()


async def test_a_smaller_limit_takes_no_permit_back_and_gives_none_until_below_it() -> None:
    permits = Permits(3)
    for _ in range(3):
        await permits.acquire()
    permits.resize(1)
    assert permits.held == 3 and permits.locked()
    waiter = asyncio.create_task(permits.acquire())
    permits.release()
    permits.release()
    await asyncio.sleep(0)
    assert not waiter.done()
    permits.release()
    await waiter
    assert permits.held == 1


async def test_a_cancelled_waiter_hands_its_permit_on() -> None:
    permits = Permits(1)
    await permits.acquire()
    cancelled = asyncio.create_task(permits.acquire())
    second = asyncio.create_task(permits.acquire())
    await asyncio.sleep(0)
    # The permit is given to the first waiter, which is cancelled before it runs.
    permits.release()
    cancelled.cancel()
    with pytest.raises(asyncio.CancelledError):
        await cancelled
    await second
    assert permits.held == 1


async def test_it_is_an_async_context_manager() -> None:
    permits = Permits(1)
    async with permits:
        assert permits.locked()
    assert not permits.locked()
