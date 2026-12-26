"""OpenTelemetry tracing for ScadBuddy's Python processes (spec 2026-10-01 §3, §4, §6).

Only the standard ``OTEL_*`` variables configure it. With no
``OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`` or ``OTEL_EXPORTER_OTLP_ENDPOINT``, or with
``OTEL_TRACES_EXPORTER`` naming anything but ``otlp``, the provider is installed with no
exporter: spans are created, so context still propagates, and dropped.
``OTEL_SDK_DISABLED=true`` installs nothing at all."""

from __future__ import annotations

import asyncio
import logging
import os
import socket
import sys
import time
import weakref
from collections.abc import Callable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from typing import TYPE_CHECKING, Any, Final

from opentelemetry import context, propagate, trace
from opentelemetry.context import Context
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor, SpanExporter
from opentelemetry.sdk.trace.sampling import Decision, ParentBased, Sampler, SamplingResult
from opentelemetry.trace import Link, Span, SpanKind, Status, StatusCode
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator
from opentelemetry.util.types import Attributes

from scadbuddy.core.trace_scrub import ScrubbingSpanExporter

if TYPE_CHECKING:
    from psycopg import Connection

    from scadbuddy.core.problems import ApiError

logger = logging.getLogger(__name__)

TRACER_NAME: Final = "scadbuddy"
#: Never traced (spec §6): set in code so no deployment can drop it.
#: Regexes searched against the full ``scheme://host/path`` URL, so each is anchored on
#: both ends: an unanchored ``/healthz`` would also drop ``/api/v1/models/healthz-x``.
EXCLUDED_URLS: Final = ",".join(
    f"^[a-z]+://[^/]+{path}$" for path in ("/healthz", "/telemetry/v1/traces")
)
_PROPAGATOR: Final = TraceContextTextMapPropagator()

# opentelemetry.util.types.AttributeValue is a chained assignment, which mypy rejects as a type.
type AttributeValue = (
    str | bool | int | float | Sequence[str] | Sequence[bool] | Sequence[int] | Sequence[float]
)


class NoParentlessClients(Sampler):
    """The root sampler: a ``CLIENT`` span with no parent is dropped (spec §6). psycopg
    makes one per query, and the background loops (the reconciler's poll, the event
    bus, the pool) have no parent span; each would otherwise be a trace of its own."""

    def should_sample(
        self,
        parent_context: Context | None,
        trace_id: int,
        name: str,
        kind: SpanKind | None = None,
        attributes: Attributes = None,
        links: Sequence[Link] | None = None,
        trace_state: trace.TraceState | None = None,
    ) -> SamplingResult:
        if kind is SpanKind.CLIENT:
            return SamplingResult(Decision.DROP)
        return SamplingResult(Decision.RECORD_AND_SAMPLE, attributes)

    def get_description(self) -> str:
        return "NoParentlessClients"


DEFAULT_SAMPLER: Final[Sampler] = ParentBased(root=NoParentlessClients())


def tracing_disabled() -> bool:
    return os.environ.get("OTEL_SDK_DISABLED", "").strip().lower() == "true"


def _traces_exporters() -> frozenset[str] | None:
    """``OTEL_TRACES_EXPORTER`` parsed once: the trimmed, lower-cased names of its comma
    list, or ``None`` when it is unset or empty. Both `_unsupported_exporter` and
    `traces_export_enabled` read it here, so they cannot disagree about a value."""
    raw = os.environ.get("OTEL_TRACES_EXPORTER", "").strip()
    if not raw:
        return None
    return frozenset(name.strip().lower() for name in raw.split(","))


def _unsupported_exporter() -> str | None:
    """``OTEL_TRACES_EXPORTER`` when it names neither ``otlp`` (the one exporter shipped)
    nor ``none``: such a value turns export off rather than being read as ``otlp``."""
    names = _traces_exporters()
    if names is None or "otlp" in names or names == {"none"}:
        return None
    return os.environ["OTEL_TRACES_EXPORTER"].strip()


def traces_export_enabled() -> bool:
    """Whether spans are exported over OTLP: an endpoint is set
    (``OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`` or ``OTEL_EXPORTER_OTLP_ENDPOINT``), the SDK
    is not disabled, and ``OTEL_TRACES_EXPORTER`` is empty or names ``otlp`` (trimmed,
    any case, alone or in a comma list)."""
    if tracing_disabled():
        return False
    names = _traces_exporters()
    if names is not None and "otlp" not in names:
        return False
    return any(
        os.environ.get(name, "").strip()
        for name in ("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT")
    )


#: The providers `build_provider` made: every exporter on them is behind the scrub.
_OWN_PROVIDERS: Final[weakref.WeakSet[TracerProvider]] = weakref.WeakSet()


def build_provider(
    service_name: str,
    *,
    version: str,
    revision: str,
    inprocess_worker: bool = False,
    exporter: SpanExporter | None = None,
) -> TracerProvider:
    """The process's provider. ``exporter`` is for tests; otherwise the OTLP/HTTP one,
    and only when `traces_export_enabled`. The exporter reads the endpoint and header
    variables itself, so nothing is passed to it. Whatever exports is behind
    `ScrubbingSpanExporter`."""
    attributes: dict[str, AttributeValue] = {
        "service.name": service_name,
        "service.version": version,
        "service.instance.id": socket.gethostname(),
        "scadbuddy.revision": revision,
    }
    if inprocess_worker:
        attributes["scadbuddy.worker.inprocess"] = True
    # Resource.create merges OTEL_RESOURCE_ATTRIBUTES; the attributes given here win.
    resource = Resource.create(attributes)
    sampler = None if os.environ.get("OTEL_TRACES_SAMPLER") else DEFAULT_SAMPLER
    provider = TracerProvider(resource=resource, sampler=sampler)
    _OWN_PROVIDERS.add(provider)
    if (unsupported := _unsupported_exporter()) is not None:
        logger.warning(
            "OTEL_TRACES_EXPORTER=%r names no exporter ScadBuddy ships (only otlp); "
            "traces are not exported",
            unsupported,
        )
    if exporter is None and traces_export_enabled():
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

        exporter = OTLPSpanExporter()
    if exporter is not None:
        provider.add_span_processor(BatchSpanProcessor(ScrubbingSpanExporter(exporter)))
    return provider


def adopt_provider(provider: TracerProvider) -> TracerProvider:
    """Count ``provider`` as ScadBuddy's own, so `configure_tracing` keeps it: only for
    one built elsewhere whose every exporter is behind `ScrubbingSpanExporter` (the
    tests')."""
    _OWN_PROVIDERS.add(provider)
    return provider


def _instrument_libraries() -> None:
    from opentelemetry.instrumentation.psycopg import PsycopgInstrumentor

    instrumentor = PsycopgInstrumentor()
    if not instrumentor.is_instrumented_by_opentelemetry:
        instrumentor.instrument(enable_commenter=False)


def configure_tracing(
    service_name: str,
    *,
    version: str,
    revision: str,
    inprocess_worker: bool = False,
    instrument_database: bool = True,
) -> None:
    """Once per process, before anything that traces is built. A provider already set
    (an earlier `create_app` in the same process, or one `adopt_provider` took) is kept.
    One that neither made (``opentelemetry-instrument``, an auto-configurator) exports
    without ScadBuddy's scrub (spec §6), so the process refuses to start (#1193).
    ``instrument_database`` False is for a process that holds no database, such as the
    storefront edge (#8239): it then instruments no Postgres driver."""
    propagate.set_global_textmap(_PROPAGATOR)
    if tracing_disabled():
        return
    current = trace.get_tracer_provider()
    if isinstance(current, TracerProvider) and current not in _OWN_PROVIDERS:
        raise RuntimeError(
            "a TracerProvider ScadBuddy did not build is already installed (for example "
            "by opentelemetry-instrument); its exporters do not scrub spans (spec §6). "
            "Run the process without it"
        )
    if not isinstance(current, TracerProvider):
        trace.set_tracer_provider(
            build_provider(
                service_name,
                version=version,
                revision=revision,
                inprocess_worker=inprocess_worker,
            )
        )
    if instrument_database:
        _instrument_libraries()


def failure_class(error: BaseException) -> str:
    """What a span says failed (spec §6): never the message, which carries values.
    `ApiError`'s module imports psycopg, which the processes with no database do not ship
    (#5295), so it is read from ``sys.modules`` and never imported here: until something
    has loaded that module, no `ApiError` exists."""
    problems = sys.modules.get("scadbuddy.core.problems")
    api_error: type[ApiError] | None = getattr(problems, "ApiError", None)
    if api_error is not None and isinstance(error, api_error):
        return f"http-{error.status}" if error.type == "about:blank" else error.type
    return type(error).__name__


def _record_failure(current: Span, error: Exception) -> None:
    """Only an `Exception` fails a span: a `BaseException` such as
    `asyncio.CancelledError` (a superseded render) ends it UNSET, since its job settles
    `cancelled`, not `failed` (spec §6). The scrubbing exporter drops the message."""
    current.set_attribute("scadbuddy.failure_class", failure_class(error))
    current.record_exception(error)
    current.set_status(Status(StatusCode.ERROR))


def annotate(attributes: Mapping[str, AttributeValue]) -> None:
    """Adds spec §6's ``scadbuddy.*`` attributes to the current span: in an activity,
    the interceptor's ``RunActivity:*``. A key needs no prefix."""
    current = trace.get_current_span()
    for name, value in attributes.items():
        current.set_attribute(f"scadbuddy.{name}", value)


@contextmanager
def span(
    name: str,
    *,
    kind: SpanKind = SpanKind.INTERNAL,
    attributes: Mapping[str, AttributeValue] | None = None,
    links: Sequence[Link] = (),
    parent: Context | None = None,
) -> Iterator[Span]:
    """A span of our own, made current, a child of ``parent`` or, with none given, of the
    current span. On an `Exception` it records the exception, sets
    ERROR and adds `scadbuddy.failure_class` (`_record_failure`); the SDK's own handling
    is off, so nothing else decides what fails a span."""
    tracer = trace.get_tracer(TRACER_NAME)
    with tracer.start_as_current_span(
        name,
        context=parent,
        kind=kind,
        attributes=attributes,
        links=links,
        record_exception=False,
        set_status_on_exception=False,
    ) as current:
        try:
            yield current
        except Exception as error:
            _record_failure(current, error)
            raise


@contextmanager
def root_span(name: str) -> Iterator[Span]:
    """`span` as the root of a trace of its own, with a link to the current span. For each
    step of an activity that lasts for hours: as its children the steps would make one trace
    of tens of thousands of spans, which Tempo's compactor holds in memory whole (#11833)."""
    here = trace.get_current_span().get_span_context()
    with span(name, links=[Link(here)] if here.is_valid else (), parent=Context()) as current:
        yield current


@contextmanager
def detached_span(
    name: str,
    *,
    kind: SpanKind = SpanKind.INTERNAL,
    attributes: Mapping[str, AttributeValue] | None = None,
) -> Iterator[Span]:
    """Like `span`, but the span is never made current: its parent is the current span
    at entry and nothing else sees it as current. That makes it safe to exit from another
    task or context than the one that entered it, which a span held across the
    ``yield`` of an async context manager (a streamed response closed by the response
    body) needs: detaching a context token in a different context fails."""
    tracer = trace.get_tracer(TRACER_NAME)
    current = tracer.start_span(name, kind=kind, attributes=attributes)
    try:
        yield current
    except Exception as error:
        _record_failure(current, error)
        raise
    finally:
        current.end()


#: How long a `traced_thread` call waited for a free thread of the loop's default
#: executor, the pool behind every ``asyncio.to_thread`` (#7245). The span's duration
#: less this is the time the call ran.
THREAD_WAIT_ATTRIBUTE: Final = "scadbuddy.thread_wait_ms"


async def traced_thread[T, *Ts](
    name: str,
    func: Callable[[*Ts], T],
    /,
    *args: *Ts,
    attributes: Mapping[str, AttributeValue] | None = None,
) -> T:
    """``asyncio.to_thread(func, *args)`` inside a span ``name`` (#7245). The span says
    how long the call waited for a thread (`THREAD_WAIT_ATTRIBUTE`): a trace then shows
    a full pool apart from slow work. The thread runs in a copy of the current context,
    so a span that ``func`` opens is a child of this one."""
    with span(name, attributes=attributes) as current:
        handed = time.monotonic()

        def run() -> tuple[float, T]:
            waited = time.monotonic() - handed
            return waited, func(*args)

        # The wait is recorded here, on the awaiting task, not in the thread: a cancelled
        # await ends the span while the thread still runs, and a write then would hit an
        # ended span.
        waited, result = await asyncio.to_thread(run)
        current.set_attribute(THREAD_WAIT_ATTRIBUTE, round(waited * 1000, 3))
        return result


def current_traceparent() -> str | None:
    """The current span's ``traceparent``, when it is valid and sampled (spec §4)."""
    span_context = trace.get_current_span().get_span_context()
    if not (span_context.is_valid and span_context.trace_flags.sampled):
        return None
    carrier: dict[str, str] = {}
    _PROPAGATOR.inject(carrier)
    return carrier.get("traceparent")


def _context_from(traceparent: str | None) -> Context | None:
    if not traceparent:
        return None
    extracted = _PROPAGATOR.extract({"traceparent": traceparent})
    if not trace.get_current_span(extracted).get_span_context().is_valid:
        return None
    return extracted


def link_to(traceparent: str | None) -> Link | None:
    extracted = _context_from(traceparent)
    if extracted is None:
        return None
    return Link(trace.get_current_span(extracted).get_span_context())


@contextmanager
def use_traceparent(traceparent: str | None) -> Iterator[None]:
    """Run the block as a child of ``traceparent``, or unchanged without a valid one."""
    extracted = _context_from(traceparent)
    if extracted is None:
        yield
        return
    token = context.attach(extracted)
    try:
        yield
    finally:
        context.detach(token)


__all__ = [
    "COMMIT_SPAN",
    "DEFAULT_SAMPLER",
    "THREAD_WAIT_ATTRIBUTE",
    "TRACER_NAME",
    "adopt_provider",
    "build_provider",
    "configure_tracing",
    "current_traceparent",
    "detached_span",
    "failure_class",
    "link_to",
    "root_span",
    "span",
    "traced_thread",
    "traced_transaction",
    "traces_export_enabled",
    "tracing_disabled",
    "use_traceparent",
]


#: The span of a write's COMMIT (`traced_transaction`, #7389): prod's commits take 1-2 s,
#: and untraced they showed as a gap after a request's last query.
COMMIT_SPAN: Final = "db.commit"


@contextmanager
def traced_transaction(conn: Connection[Any]) -> Iterator[None]:
    """``conn.transaction()``, its COMMIT inside the span `COMMIT_SPAN`, which records no
    value. A block that raises rolls back outside the span, and the error goes on. On a
    connection already in a transaction it is a savepoint, whose release commits nothing,
    so it gets no span. That includes a connection out of autocommit that has already run
    a statement (implicitly ``INTRANS``): the commit of that outer transaction, made by
    its owner, is not traced here either."""
    from psycopg.pq import TransactionStatus

    if conn.info.transaction_status != TransactionStatus.IDLE:
        with conn.transaction():
            yield
        return
    transaction = conn.transaction()
    transaction.__enter__()
    try:
        yield
    except BaseException as error:
        if not transaction.__exit__(type(error), error, error.__traceback__):
            raise
        return
    with span(COMMIT_SPAN):
        transaction.__exit__(None, None, None)
