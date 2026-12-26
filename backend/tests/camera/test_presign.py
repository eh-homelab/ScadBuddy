"""The recorder's presigned segment URLs (#7329, `camera/presign.py`) match botocore's, and
the `camera` queue's worker signs only what core sealed and never stops the recording."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from unittest import mock

import botocore.session
import pytest
from botocore.config import Config
from pydantic import SecretStr
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.camera import recorder
from scadbuddy.camera.activities import CameraActivities
from scadbuddy.camera.presign import PresignRefusedError, presign_gets
from scadbuddy.camera.presign_seal import (
    EXPORT,
    MIN_SECRET_CHARS,
    STILL,
    TIMELAPSE,
    SealRefusedError,
    open_request,
    open_response,
    seal_key,
    seal_request,
    seal_response,
)
from scadbuddy.camera.recorder import serve_camera_queue, serves_camera_queue
from tests.camera.support import settings as recorder_settings

NOW = datetime(2026, 12, 14, 9, 30, 5, tzinfo=UTC)
KEYS = [
    "camera/7f6876fe-546e-432b-b155-9e4cb6a6eab7/2026/12/14/093001.250000.mp4",
    "prod/camera/a94c3a42-66d5-432a-b819-4f7df1079f50/2026/12/14/093005.250000.mp4",
]


@pytest.mark.parametrize(
    "endpoint", ["https://atl1.digitaloceanspaces.com", "http://127.0.0.1:9000"]
)
def test_each_url_is_botocores(endpoint: str) -> None:
    signed = presign_gets(
        endpoint=endpoint,
        bucket="eh-scadbuddy-camera",
        region="us-east-1",
        access_key="AKIDEXAMPLE",
        secret_key="wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
        keys=KEYS,
        expires_s=21600,
        now=NOW,
    )
    # botocore names its client's methods at runtime, so they have no static type.
    client: Any = botocore.session.get_session().create_client(
        "s3",
        endpoint_url=endpoint,
        region_name="us-east-1",
        aws_access_key_id="AKIDEXAMPLE",
        aws_secret_access_key="wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
        config=Config(s3={"addressing_style": "path"}, signature_version="s3v4"),
    )
    with mock.patch("botocore.auth.get_current_datetime", return_value=NOW.replace(tzinfo=None)):
        theirs = [
            client.generate_presigned_url(
                "get_object",
                Params={"Bucket": "eh-scadbuddy-camera", "Key": key},
                ExpiresIn=21600,
            )
            for key in KEYS
        ]
    ours = [
        f"{signed.base}{key}?{signed.query}&X-Amz-Signature={sig}"
        for key, sig in zip(KEYS, signed.signatures, strict=True)
    ]
    assert ours == theirs
    assert signed.expires_at == datetime(2026, 12, 14, 15, 30, 5, tzinfo=UTC)


@pytest.mark.parametrize(
    ("keys", "expires_s"),
    [
        (["../x.mp4"], 60),
        (["camera/a b.mp4"], 60),
        (["camera//x.mp4"], 60),
        (KEYS, 0),
        (KEYS, 8 * 86400),
    ],
)
def test_a_key_or_lifetime_it_does_not_sign_is_refused(keys: list[str], expires_s: int) -> None:
    with pytest.raises(PresignRefusedError):
        presign_gets(
            endpoint="https://atl1.digitaloceanspaces.com",
            bucket="b",
            region="us-east-1",
            access_key="a",
            secret_key="s",
            keys=keys,
            expires_s=expires_s,
            now=NOW,
        )


PRESIGN_SECRET = "presign-secret-of-core-and-the-recorders-0001"
SEGMENT = "rec/camera/7f6876fe-546e-432b-b155-9e4cb6a6eab7/2026/12/14/093001.250000.mp4"


def _ask(keys: list[str], expires_s: int = 600, issued_at: float | None = None) -> dict[str, Any]:
    plain = {"keys": keys, "expires_s": expires_s, "issued_at": int(issued_at or time.time())}
    return {"v": 1, "sealed": seal_request(seal_key(PRESIGN_SECRET), plain)}


def _activities() -> CameraActivities:
    return CameraActivities(recorder_settings(camera_presign_key=SecretStr(PRESIGN_SECRET)))


async def test_the_activity_signs_a_sealed_request_and_seals_its_answer() -> None:
    ask = _ask([SEGMENT])
    answer = await ActivityEnvironment().run(_activities().presign, ask)
    assert set(answer) == {"v", "sealed"} and "X-Amz" not in answer["sealed"]
    nonce, _ = open_request(seal_key(PRESIGN_SECRET), ask["sealed"])
    signed = open_response(seal_key(PRESIGN_SECRET), nonce, answer["sealed"])
    assert signed["base"].endswith("/") and len(signed["signatures"]) == 1
    assert "X-Amz-Expires=600" in signed["query"]


def _refused_with_a_wrong_mac() -> dict[str, Any]:
    ask = _ask([SEGMENT])
    raw = bytearray(base64.b64decode(ask["sealed"]))
    raw[-1] ^= 1
    return {"v": 1, "sealed": base64.b64encode(bytes(raw)).decode()}


@pytest.mark.parametrize(
    "ask",
    [
        pytest.param({"keys": [SEGMENT], "expires_s": 600}, id="no seal"),
        pytest.param(_refused_with_a_wrong_mac(), id="wrong tag"),
        pytest.param(
            {
                "v": 1,
                "sealed": seal_request(
                    seal_key("another-secret-that-is-long-enough-000000"),
                    {"keys": [SEGMENT], "expires_s": 600, "issued_at": int(time.time())},
                ),
            },
            id="another key",
        ),
        pytest.param(_ask(["rec/other/secret.bin"]), id="not a segment"),
        pytest.param(
            _ask(["camera/7f6876fe-546e-432b-b155-9e4cb6a6eab7/2026/12/14/093001.250000.mp4"]),
            id="outside the prefix",
        ),
        pytest.param(_ask([SEGMENT], expires_s=6 * 3600 + 1), id="too long a life"),
        pytest.param(_ask([SEGMENT], issued_at=time.time() - 3600), id="too old"),
        pytest.param({"v": 2, "sealed": "x"}, id="another version"),
    ],
)
async def test_the_activity_refuses_what_core_did_not_seal(ask: dict[str, Any]) -> None:
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(_activities().presign, ask)
    assert refused.value.type == "invalid_input" and refused.value.non_retryable


async def test_a_recorder_with_no_presign_key_signs_nothing() -> None:
    with pytest.raises(ApplicationError) as refused:
        await ActivityEnvironment().run(
            CameraActivities(recorder_settings()).presign, _ask([SEGMENT])
        )
    assert refused.value.type == "invalid_input"


VECTORS = Path(__file__).parents[1] / "fixtures" / "camera-presign-seal-vectors.json"


def _vectors() -> dict[str, Any]:
    key = seal_key(PRESIGN_SECRET)
    request_nonce = bytes(range(12))
    request = {"keys": [SEGMENT, "é \u2028"], "expires_s": 21600, "issued_at": 1765704605}
    response = {"base": "https://s3/b/", "query": "X-Amz-Expires=21600", "signatures": ["ab"]}
    return {
        "secret": PRESIGN_SECRET,
        "key_hex": key.hex(),
        "request": request,
        "request_nonce_hex": request_nonce.hex(),
        "sealed_request": seal_request(key, request, request_nonce),
        "response": response,
        "sealed_response": seal_response(key, request_nonce, response, bytes(range(12, 24))),
        # #10490: camera_export's envelope, the same plaintexts under its own associated data.
        "sealed_export_request": seal_request(key, request, request_nonce, purpose=EXPORT),
        "sealed_export_response": seal_response(
            key, request_nonce, response, bytes(range(12, 24)), purpose=EXPORT
        ),
        "sealed_timelapse_request": seal_request(key, request, request_nonce, purpose=TIMELAPSE),
        "sealed_timelapse_response": seal_response(
            key, request_nonce, response, bytes(range(12, 24)), purpose=TIMELAPSE
        ),
        # #9925: camera_still's.
        "sealed_still_request": seal_request(key, request, request_nonce, purpose=STILL),
        "sealed_still_response": seal_response(
            key, request_nonce, response, bytes(range(12, 24)), purpose=STILL
        ),
    }


def test_the_seal_vectors_are_what_python_writes() -> None:
    """Go's `seal.go` reads these (`seal_test.go`), so both sides open each other's values.
    `UPDATE_CAMERA_PRESIGN_SEAL_VECTORS=1` writes the file again."""
    want = _vectors()
    if os.environ.get("UPDATE_CAMERA_PRESIGN_SEAL_VECTORS"):
        VECTORS.write_text(json.dumps(want, indent=2, ensure_ascii=False) + "\n")
    assert json.loads(VECTORS.read_text()) == want
    key = bytes.fromhex(want["key_hex"])
    assert open_request(key, want["sealed_request"])[1] == want["request"]
    assert open_response(key, bytes(range(12)), want["sealed_response"]) == want["response"]
    with pytest.raises(SealRefusedError):
        open_response(key, bytes(12), want["sealed_response"])
    export_request = want["sealed_export_request"]
    assert open_request(key, export_request, purpose=EXPORT)[1] == want["request"]
    assert (
        open_response(key, bytes(range(12)), want["sealed_export_response"], purpose=EXPORT)
        == want["response"]
    )
    timelapse_request = want["sealed_timelapse_request"]
    assert open_request(key, timelapse_request, purpose=TIMELAPSE)[1] == want["request"]
    assert (
        open_response(key, bytes(range(12)), want["sealed_timelapse_response"], purpose=TIMELAPSE)
        == want["response"]
    )
    assert open_request(key, want["sealed_still_request"], purpose=STILL)[1] == want["request"]
    assert (
        open_response(key, bytes(range(12)), want["sealed_still_response"], purpose=STILL)
        == want["response"]
    )


def test_one_activitys_envelope_does_not_open_as_the_others() -> None:
    """A presign request is no export request, and an export's answer no presign's."""
    key = seal_key(PRESIGN_SECRET)
    nonce = bytes(range(12))
    with pytest.raises(SealRefusedError):
        open_request(key, seal_request(key, {"a": 1}, nonce), purpose=EXPORT)
    with pytest.raises(SealRefusedError):
        open_request(key, seal_request(key, {"a": 1}, nonce, purpose=EXPORT))
    with pytest.raises(SealRefusedError):
        open_response(key, nonce, seal_response(key, nonce, {"a": 1}, purpose=EXPORT))
    with pytest.raises(SealRefusedError):
        open_request(key, seal_request(key, {"a": 1}, nonce, purpose=EXPORT), purpose=TIMELAPSE)
    with pytest.raises(SealRefusedError):
        open_request(key, seal_request(key, {"a": 1}, nonce, purpose=TIMELAPSE), purpose=STILL)


class _Worker:
    """A worker that runs until it is shut down, as temporalio's does."""

    def __init__(self, _client: Any = None, **options: Any) -> None:
        self.ended = asyncio.Event()
        self.options = options
        self.task_queue = options.get("task_queue", "camera")

    async def run(self) -> None:
        await self.ended.wait()

    async def shutdown(self) -> None:
        self.ended.set()


async def test_the_camera_queue_never_stops_the_recording() -> None:
    """A Temporal that refuses the connection is tried again; the stop ends the worker."""
    stop = asyncio.Event()
    made: list[_Worker] = []

    async def worker_of(_settings: Any) -> Any:
        if not made:
            made.append(_Worker())
            raise RuntimeError("temporal is not answering")
        worker = _Worker()
        made.append(worker)
        return worker

    serving = asyncio.create_task(
        serve_camera_queue(recorder_settings(), stop, worker_of, retry_s=0.01)
    )
    for _ in range(200):
        if len(made) == 2:
            break
        await asyncio.sleep(0.01)
    assert len(made) == 2 and not serving.done()
    stop.set()
    await asyncio.wait_for(serving, 1)
    assert made[1].ended.is_set()


async def test_a_recorder_takes_one_timelapse_at_a_time_from_their_own_queue(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A recorder that makes a timelapse leaves the next one to a free recorder, and still signs
    and exports (#11758). Core starts them on this queue (`timelapse_test.go`)."""
    made: list[_Worker] = []

    def worker(client: Any, **options: Any) -> _Worker:
        made.append(_Worker(client, **options))
        return made[-1]

    async def client(_settings: Any) -> None:
        return None

    monkeypatch.setattr(recorder, "Worker", worker)
    monkeypatch.setattr(recorder, "_temporal_client", client)
    stop = asyncio.Event()
    serving = asyncio.create_task(serve_camera_queue(recorder_settings(), stop))
    for _ in range(200):
        if len(made) == 2:
            break
        await asyncio.sleep(0.01)
    stop.set()
    await asyncio.wait_for(serving, 1)
    queues = {w.task_queue: w.options for w in made}
    assert set(queues) == {"camera", "camera-timelapse"}
    assert queues["camera-timelapse"]["max_concurrent_activities"] == 1
    names = {q: [a.__name__ for a in o["activities"]] for q, o in queues.items()}
    assert names["camera-timelapse"] == ["timelapse"]
    assert "timelapse" not in names["camera"]
    assert all(w.ended.is_set() for w in made)


def test_the_camera_queue_needs_an_address_and_a_long_enough_key(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A key ``seal_key`` would refuse leaves the recorder recording, with a warning."""
    long_key = SecretStr("k" * MIN_SECRET_CHARS)
    assert serves_camera_queue(
        recorder_settings(temporal_address="t:7233", camera_presign_key=long_key)
    )
    assert not serves_camera_queue(recorder_settings(camera_presign_key=long_key))
    assert not serves_camera_queue(recorder_settings(temporal_address="t:7233"))
    short = SecretStr("k" * (MIN_SECRET_CHARS - 1))
    with caplog.at_level("WARNING"):
        assert not serves_camera_queue(
            recorder_settings(temporal_address="t:7233", camera_presign_key=short)
        )
    assert "shorter than" in caplog.text
