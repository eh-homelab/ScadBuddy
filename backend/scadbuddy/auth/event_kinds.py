"""The event kinds that sign-ins, tokens, devices and settings publish (#11620;
`migrations/*_access_events.sql`). Ids and names only: never a secret, a hash, a person's
address or a setting's value."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict

from scadbuddy.core.event_kinds import Area, EventKindSpec, RowFacts, row_event

_AREA: Area = "Settings and sign-in"


class SignedInFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    session_kind: Literal["login", "break_glass"]


class BreakGlassCodeFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    step: Literal["made", "used"]


class LoginChangedFacts(BaseModel):
    model_config = ConfigDict(extra="ignore", frozen=True)

    step: Literal["made", "changed"]


class SettingFacts(RowFacts):
    #: The setting's name.
    setting_id: str


class DeviceFacts(RowFacts):
    device_id: UUID


class AccessTokenFacts(RowFacts):
    access_token_id: str
    scope: Literal["read", "write", "fleet", "transcripts"]


class ServiceCallerFacts(RowFacts):
    #: The service's name.
    service_caller_id: str


EVENT_KINDS: list[EventKindSpec] = [
    EventKindSpec(
        "auth.signed_in",
        "When a person signs in",
        SignedInFacts,
        {},
        {"session_kind": frozenset({"login", "break_glass"})},
        area=_AREA,
        about="A person signed in, with the login page or with a break-glass code. The event does"
        " not say who.",
    ),
    EventKindSpec(
        "auth.break_glass_code",
        "When a break-glass code is made or used",
        BreakGlassCodeFacts,
        {},
        {"step": frozenset({"made", "used"})},
        area=_AREA,
        about="A one-time code that signs in without the login provider was made or used.",
    ),
    EventKindSpec(
        "auth.login_changed",
        "When the login setup changes",
        LoginChangedFacts,
        {},
        {"step": frozenset({"made", "changed"})},
        area=_AREA,
        about="How people sign in to ScadBuddy was set up another way.",
    ),
    row_event(
        "setting.changed",
        "When a setting changes",
        SettingFacts,
        area=_AREA,
        about="A setting was written. The event names it and never holds its value. What the print"
        " dialog remembers of a print, such as its project, raises none.",
    ),
    row_event(
        "access_token.changed",
        "When an access token changes",
        AccessTokenFacts,
        area=_AREA,
        about="A person made or revoked an access token of theirs.",
        actions=("created", "updated"),
        matchable={"scope": frozenset({"read", "write", "fleet", "transcripts"})},
    ),
    row_event(
        "service_caller.suspended",
        "When a service is suspended",
        ServiceCallerFacts,
        area=_AREA,
        about="One of ScadBuddy's own services was shut out (`created`), or let in again"
        " (`deleted`).",
        actions=("created", "deleted"),
    ),
    row_event(
        "device.changed",
        "When a paired device changes",
        DeviceFacts,
        area="Devices",
        about="A phone was paired with ScadBuddy, renamed, set up another way or removed.",
    ),
]
