from __future__ import annotations

import io
import json
import logging
from collections.abc import Iterator

import pytest

from scadbuddy.core.logging import configure_logging


@pytest.fixture
def captured() -> Iterator[io.StringIO]:
    root = logging.getLogger()
    handlers, level = root.handlers, root.level
    yield io.StringIO()
    root.handlers = handlers
    root.setLevel(level)
    for name in ("httpx", "httpcore"):
        logging.getLogger(name).setLevel(logging.NOTSET)


def test_httpx_request_lines_never_reach_a_handler(captured: io.StringIO) -> None:
    configure_logging("DEBUG")
    handler = logging.getLogger().handlers[0]
    assert isinstance(handler, logging.StreamHandler)
    handler.setStream(captured)
    for name in ("httpx", "httpcore"):
        logging.getLogger(name).info("HTTP Request: GET https://x/?X-Amz-Signature=abc")
        logging.getLogger(name).debug("send_request_headers")
        logging.getLogger(name).warning("pool timeout")
    lines = [json.loads(line) for line in captured.getvalue().splitlines()]
    assert [(r["logger"], r["level"]) for r in lines] == [
        ("httpx", "WARNING"),
        ("httpcore", "WARNING"),
    ]
