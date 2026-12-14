"""The recorder's presigned segment URLs (#7329, `camera/presign.py`) match botocore's, and
the `camera` queue's worker that serves them never stops the recording."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import Any
from unittest import mock

import botocore.session
import pytest
from botocore.config import Config
from temporalio.exceptions import ApplicationError
from temporalio.testing import ActivityEnvironment

from scadbuddy.camera.activities import CameraActivities
from scadbuddy.camera.presign import PresignRefusedError, presign_gets
from scadbuddy.camera.recorder import serve_camera_queue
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


async def test_the_activity_signs_only_the_recorders_keys() -> None:
    activities = CameraActivities(recorder_settings(camera_s3_prefix="prod"))
    env = ActivityEnvironment()
    signed = await env.run(activities.presign, {"keys": [KEYS[1]], "expires_s": 600})
    assert signed["base"].endswith("/") and len(signed["signatures"]) == 1
    assert "X-Amz-Expires=600" in signed["query"]
    for bad in ({"keys": [KEYS[0]], "expires_s": 600}, {"keys": [], "expires_s": 0}, {"k": 1}):
        with pytest.raises(ApplicationError) as refused:
            await env.run(activities.presign, bad)
        assert refused.value.type == "invalid_input" and refused.value.non_retryable


class _Worker:
    """A worker that runs until it is shut down, as temporalio's does."""

    def __init__(self) -> None:
        self.ended = asyncio.Event()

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
