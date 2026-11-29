"""`BlobUpload` (#8741): one upload of a blob through core's area ``blobs``, as one workflow.

The render worker stores its pieces and outputs through core (#8584,
`store/api_uploads.py`). Each upload is one run of this workflow, id
``blob-upload:<kind>:<sha256>`` (`upload_workflow_id`), so two callers that upload the same
bytes share one run: the second start joins the first (``USE_EXISTING``), and a start after
the run ended runs it again (``ALLOW_DUPLICATE``).

The run does three activities: ``begin`` asks core for an upload, ``put`` sends the bytes to
the presigned URL, ``commit`` asks core to check and keep them. Temporal's retry policy
tries each one again after a passing failure. When ``commit`` answers ``upload_expired`` or
``upload_not_received``, the run asks for a new upload with a new ``begin``, at most
`MAX_BEGINS` times. A size or sha256 mismatch (core's 409) fails the run, with no retry.
A begin that core declines ends the run with ``declined``: the caller then stores the blob
with the store's keys.

The bytes are on the caller's worker only: the caller spools them to a file there, and the
activities run on that worker's own task queue (``BlobUploadInput.activity_queue``), never
on another. The input names the file by its name only, never a path, and each activity
takes only a name of its spool's own pattern, inside its spool (`UploadActivities.spooled`).
A put reads the file from its start on every attempt. The upload's URL and
headers carry a signature, so they never enter the history: ``begin`` keeps them in the
worker's memory and ``put`` reads them there by the upload's id. A put that finds no grant
(``grant_lost``) also asks for a new upload. Each activity must start within
`START_WITHIN`: when the worker that holds the bytes is gone, the run fails quickly and the
caller's activity, which Temporal retries, starts a new run.

The workflow runs on the render queue's versioned worker, PINNED like the render's own
workflows: a run never moves to another build, and nothing but a render worker Deployment
starts one (`ApiUploads.bind`), so no replay histories are kept for it.
"""

from __future__ import annotations

from contextlib import suppress
from datetime import timedelta

from pydantic import BaseModel
from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.exceptions import ActivityError, ApplicationError

BLOB_UPLOAD_WORKFLOW = "BlobUpload"
BEGIN_ACTIVITY = "blob_upload_begin"
PUT_ACTIVITY = "blob_upload_put"
COMMIT_ACTIVITY = "blob_upload_commit"
RELEASE_ACTIVITY = "blob_upload_release"
WORKFLOW_PREFIX = "blob-upload:"
#: The new uploads one run may ask for after core took no bytes, the first included.
MAX_BEGINS = 3
#: An activity not started within this went to a worker that is gone (its bytes too).
START_WITHIN = timedelta(seconds=60)
#: A begin waits at most `api_uploads.BEGIN_BUDGET` (10 s) inside the client, plus a request.
BEGIN_TIMEOUT = timedelta(seconds=45)
PUT_HEARTBEAT = timedelta(seconds=60)
RELEASE_TIMEOUT = timedelta(seconds=30)
MIB = 1 << 20

#: A passing failure of a begin or a commit (a 5xx past the client's budget, a timeout).
CRUD_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=1),
    backoff_coefficient=2.0,
    maximum_interval=timedelta(seconds=30),
    maximum_attempts=3,
)
#: A put's transport failure, 5xx or 429; each attempt sends the bytes from their start.
PUT_RETRY = RetryPolicy(
    initial_interval=timedelta(seconds=1),
    backoff_coefficient=2.0,
    maximum_interval=timedelta(seconds=30),
    maximum_attempts=5,
)
RELEASE_RETRY = RetryPolicy(maximum_attempts=3)


def upload_workflow_id(kind: str, sha256: str) -> str:
    return f"{WORKFLOW_PREFIX}{kind}:{sha256}"


def wait_s(size: int) -> float:
    """A PUT's or a commit's request bound in seconds: two minutes, plus a second per MiB."""
    return 120.0 + size / MIB


#: The margin past an activity's last request, so a request that starts at the end of
#: its budget still ends inside the activity's `start_to_close_timeout`.
REQUEST_MARGIN_S = 30.0


def put_timeout(size: int) -> timedelta:
    return timedelta(seconds=wait_s(size) + REQUEST_MARGIN_S)


def commit_timeout(size: int) -> timedelta:
    """The client's commit budget (`api_uploads.COMMIT_BUDGET`, 120 s, plus one request's
    `wait_s`), one whole request that starts at that budget's end, and `REQUEST_MARGIN_S`
    past that request."""
    return timedelta(seconds=120 + 2 * wait_s(size) + REQUEST_MARGIN_S)


def run_timeout(size: int) -> timedelta:
    """The whole run's bound: `MAX_BEGINS` uploads with their retries fit well inside it."""
    return timedelta(minutes=30, seconds=3 * size / MIB)


class BlobUploadInput(BaseModel):
    kind: str
    sha256: str
    size: int
    #: The spooled file's name (never a path) in the spool of the worker that polls
    #: ``activity_queue``.
    name: str
    activity_queue: str


class BeginInput(BaseModel):
    kind: str
    sha256: str
    size: int


class Begun(BaseModel):
    """An upload's id, or why core declined the blob (``declined``)."""

    upload_id: str | None = None
    declined: str | None = None


class PutInput(BaseModel):
    upload_id: str
    name: str
    size: int


class Sent(BaseModel):
    """``restart``: no bytes went up, and a new upload is needed (``grant_lost``)."""

    restart: str | None = None


class CommitInput(BaseModel):
    upload_id: str
    kind: str
    sha256: str
    size: int


class Committed(BaseModel):
    """``restart``: core took no bytes (``upload_expired``, ``upload_not_received``)."""

    restart: str | None = None


class BlobUploadResult(BaseModel):
    """``declined``: core does not take the blob, and nothing was stored. ``begins``: the
    uploads the run asked for."""

    declined: str | None = None
    begins: int = 0


@workflow.defn(name=BLOB_UPLOAD_WORKFLOW)
class BlobUpload:
    @workflow.run
    async def run(self, upload: BlobUploadInput) -> BlobUploadResult:
        try:
            return await self._upload(upload)
        finally:
            # The spooled file, on the worker that holds it. A release that fails leaves the
            # file to a later start's sweep (`api_uploads._sweep`), which removes it once it
            # is older than `api_uploads.STALE_AFTER`.
            with suppress(ActivityError):
                await workflow.execute_activity(
                    RELEASE_ACTIVITY,
                    upload.name,
                    task_queue=upload.activity_queue,
                    start_to_close_timeout=RELEASE_TIMEOUT,
                    schedule_to_start_timeout=START_WITHIN,
                    retry_policy=RELEASE_RETRY,
                )

    async def _upload(self, upload: BlobUploadInput) -> BlobUploadResult:
        restarts: list[str] = []
        for begins in range(1, MAX_BEGINS + 1):
            begun = await workflow.execute_activity(
                BEGIN_ACTIVITY,
                BeginInput(kind=upload.kind, sha256=upload.sha256, size=upload.size),
                result_type=Begun,
                task_queue=upload.activity_queue,
                start_to_close_timeout=BEGIN_TIMEOUT,
                schedule_to_start_timeout=START_WITHIN,
                retry_policy=CRUD_RETRY,
            )
            if begun.declined is not None or begun.upload_id is None:
                return BlobUploadResult(declined=begun.declined or "no_upload", begins=begins)
            sent = await workflow.execute_activity(
                PUT_ACTIVITY,
                PutInput(upload_id=begun.upload_id, name=upload.name, size=upload.size),
                result_type=Sent,
                task_queue=upload.activity_queue,
                start_to_close_timeout=put_timeout(upload.size),
                schedule_to_start_timeout=START_WITHIN,
                heartbeat_timeout=PUT_HEARTBEAT,
                retry_policy=PUT_RETRY,
            )
            restart = sent.restart
            if restart is None:
                committed = await workflow.execute_activity(
                    COMMIT_ACTIVITY,
                    CommitInput(
                        upload_id=begun.upload_id,
                        kind=upload.kind,
                        sha256=upload.sha256,
                        size=upload.size,
                    ),
                    result_type=Committed,
                    task_queue=upload.activity_queue,
                    start_to_close_timeout=commit_timeout(upload.size),
                    schedule_to_start_timeout=START_WITHIN,
                    retry_policy=CRUD_RETRY,
                )
                if committed.restart is None:
                    return BlobUploadResult(begins=begins)
                restart = committed.restart
            restarts.append(restart)
            workflow.logger.warning(
                "core took no bytes for an upload; asking for another",
                extra={"kind": upload.kind, "reason": restart},
            )
        raise ApplicationError(
            f"core took no bytes after {MAX_BEGINS} uploads: {', '.join(restarts)}",
            type="restarts_exhausted",
            non_retryable=True,
        )
