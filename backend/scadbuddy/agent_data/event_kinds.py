"""The event kinds that the assistant and the fleet publish (#11621;
`migrations_agent/*_assistant_events.sql`, `migrations/*_fleet_events.sql`). Ids and states
only: never a prompt, an answer, a tool's input, a message, a path or a login."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from scadbuddy.core.event_kinds import Area, EventKindSpec, RowFacts, row_event

_ASSISTANT: Area = "Assistant"
_FLEET: Area = "Fleet"

Tier = Literal["read", "write", "outward"]
TIERS = frozenset({"read", "write", "outward"})
#: `ai_approvals.decision` and `ai_questions.outcome`, as their CHECKs list them.
DECISIONS = frozenset({"approved", "denied", "expired", "cancelled"})
QUESTION_OUTCOMES = frozenset({"answered", "cancelled", "timed_out", "reconnected"})
REQUEST_KINDS = frozenset({"approval", "answer"})
REQUEST_OUTCOMES = frozenset(
    {"approved", "denied", "expired", "answered", "cancelled", "timed_out"}
)
TASK_STATES = frozenset({"active", "done", "cancelled", "failed"})
CREDENTIAL_STATES = frozenset({"active", "cooling_down", "disabled"})
REPORT_KINDS = frozenset({"rate_limit", "permanent", "transient", "recovery"})
COMMAND_STATES = frozenset({"pending", "claimed", "done", "failed"})
REMOTE_FOLDER_STATES = frozenset(
    {
        "starting",
        "connected",
        "waiting-for-person",
        "waiting-for-idle",
        "other-server",
        "failed",
    }
)
RUN_OUTCOMES = frozenset({"passed", "failed", "limited", "superseded", "refused"})


class ChatFacts(RowFacts):
    #: The assistant session.
    chat_id: UUID
    status: str | None
    #: What started it: `chat`, `mcp`, `analyzer` or `hook`.
    origin: str


class ApprovalFacts(RowFacts):
    approval_id: UUID
    chat_id: UUID | None = None
    tool: str
    tier: Tier
    decision: str | None = None


class QuestionFacts(RowFacts):
    question_id: UUID
    chat_id: UUID
    question_kind: Literal["question", "attention"]
    outcome: str | None = None


class InputRequestFacts(RowFacts):
    input_request_id: str
    chat_id: UUID
    request_kind: Literal["approval", "answer"]
    tool: str


class InputAnswerFacts(RowFacts):
    input_request_id: str
    chat_id: UUID
    request_kind: Literal["approval", "answer"]
    tool: str | None = None
    outcome: str


class BackgroundTaskFacts(RowFacts):
    background_task_id: str
    chat_id: UUID
    task_kind: Literal["cron", "wakeup", "monitor", "workflow"]
    state: str


class ToolAccessFacts(RowFacts):
    #: The tool, or `*` for all of its source's.
    tool_access_id: str
    source: str
    access: str


class AiSettingFacts(RowFacts):
    #: The setting's name.
    ai_setting_id: str


class AiCredentialFacts(RowFacts):
    ai_credential_id: str
    credential_kind: str | None = None
    state: str | None = None


class McpTokenFacts(RowFacts):
    mcp_token_id: UUID
    tier: Tier


class NotifyChannelFacts(RowFacts):
    notify_channel_id: UUID
    channel_kind: Literal["ntfy", "home_assistant"]


class PushSubscriptionFacts(RowFacts):
    push_subscription_id: UUID


class McpServerFacts(RowFacts):
    #: The name it was added under.
    mcp_server_id: str


class PluginFeedFacts(RowFacts):
    plugin_feed_id: int


class FleetMachineFacts(RowFacts):
    fleet_machine_id: str


class FleetSessionFacts(RowFacts):
    fleet_session_id: UUID
    machine_id: str


class MachineCommandFacts(RowFacts):
    machine_command_id: UUID
    machine_id: str
    command_kind: Literal["spawn", "send", "adopt"]
    state: str
    session_id: UUID | None = None


class MachineLoginFacts(RowFacts):
    #: The machine.
    machine_login_id: str
    credential_id: str | None = None


class RemoteFolderFacts(RowFacts):
    remote_folder_id: UUID
    machine_id: str
    #: How the folder's server stands, none until the machine reported it.
    state: str | None = None


class LoginReportFacts(RowFacts):
    login_report_id: UUID
    credential_id: str
    report_kind: str
    machine_id: str
    session_id: UUID | None = None


class LoginRotationFacts(RowFacts):
    login_rotation_id: UUID
    machine_id: str
    from_credential_id: str | None = None
    to_credential_id: str | None = None


class RotationTargetFacts(RowFacts):
    rotation_target_id: UUID
    credential_id: str | None = None


class TargetRotationFacts(RowFacts):
    target_rotation_id: UUID
    rotation_target_id: UUID
    from_credential_id: str | None = None
    to_credential_id: str


class TargetRunFacts(RowFacts):
    #: The CI run on GitHub.
    target_run_id: int
    rotation_target_id: UUID
    outcome: str | None = None


class FleetChannelFacts(RowFacts):
    #: The channel's name.
    fleet_channel_id: str


class FleetSenderFacts(RowFacts):
    #: The sender's name.
    fleet_sender_id: str


class FleetTerminalFacts(RowFacts):
    fleet_terminal_id: UUID
    session_id: UUID
    machine_id: str


EVENT_KINDS: list[EventKindSpec] = [
    row_event(
        "chat.waiting",
        "When a chat waits for a person",
        ChatFacts,
        area=_ASSISTANT,
        about="An assistant chat stopped for an answer or an approval.",
        actions=("updated",),
        matchable={"status": frozenset({"waiting_input", "waiting_approval"})},
    ),
    row_event(
        "chat.settled",
        "When a chat's turn ends",
        ChatFacts,
        area=_ASSISTANT,
        about="An assistant chat finished its turn, ended or failed.",
        actions=("updated",),
        matchable={"status": frozenset({"idle", "done", "failed"})},
    ),
    row_event(
        "approval.changed",
        "When an approval is asked or decided",
        ApprovalFacts,
        area=_ASSISTANT,
        about="The assistant asked a person to approve a tool's call, or the call was approved,"
        " denied, cancelled or left to expire.",
        actions=("created", "updated"),
        matchable={"decision": DECISIONS, "tier": TIERS},
    ),
    row_event(
        "question.changed",
        "When the assistant asks a question",
        QuestionFacts,
        area=_ASSISTANT,
        about="The assistant asked a person something, or its question was answered or closed.",
        actions=("created", "updated"),
        matchable={
            "outcome": QUESTION_OUTCOMES,
            "question_kind": frozenset({"question", "attention"}),
        },
    ),
    row_event(
        "input_request.made",
        "When a chat's workflow asks a person",
        InputRequestFacts,
        area=_ASSISTANT,
        about="A chat that runs as a workflow began to wait for an approval or an answer.",
        actions=("created",),
        matchable={"request_kind": REQUEST_KINDS},
    ),
    row_event(
        "input_request.answered",
        "When a chat's workflow has its answer",
        InputAnswerFacts,
        area=_ASSISTANT,
        about="What a chat's workflow waited for was approved, denied, answered or closed.",
        actions=("created",),
        matchable={"request_kind": REQUEST_KINDS, "outcome": REQUEST_OUTCOMES},
    ),
    row_event(
        "background_task.changed",
        "When a chat's background task changes",
        BackgroundTaskFacts,
        area=_ASSISTANT,
        about="Something a chat left running, such as a schedule or a monitor, was made, ended or"
        " failed.",
        actions=("created", "updated"),
        matchable={"state": TASK_STATES},
    ),
    row_event(
        "tool_access.changed",
        "When a tool's access changes",
        ToolAccessFacts,
        area=_ASSISTANT,
        about="What the assistant may do with a tool was changed.",
    ),
    row_event(
        "ai_setting.changed",
        "When an assistant setting changes",
        AiSettingFacts,
        area=_ASSISTANT,
        about="A setting of the assistant was written. The event names it, never its value.",
    ),
    row_event(
        "ai_credential.changed",
        "When an assistant login changes",
        AiCredentialFacts,
        area=_ASSISTANT,
        about="A login or a key that the assistant and the fleet use was added, removed or moved"
        " to a machine, or it hit its limit (`cooling_down`), stopped or works again.",
        matchable={"state": CREDENTIAL_STATES},
    ),
    row_event(
        "mcp_token.changed",
        "When an MCP token changes",
        McpTokenFacts,
        area=_ASSISTANT,
        about="A token that lets another assistant use ScadBuddy's tools was made or revoked.",
        matchable={"tier": TIERS},
    ),
    row_event(
        "notify_channel.changed",
        "When a notification channel changes",
        NotifyChannelFacts,
        area=_ASSISTANT,
        about="A way that ScadBuddy notifies a person was added, edited or removed, or its"
        " messages began or stopped failing (`last_error`).",
    ),
    row_event(
        "push_subscription.changed",
        "When a browser's notifications change",
        PushSubscriptionFacts,
        area=_ASSISTANT,
        about="A browser was signed up for notifications, or taken off.",
        actions=("created", "deleted"),
    ),
    row_event(
        "mcp_server.changed",
        "When a connected server changes",
        McpServerFacts,
        area=_ASSISTANT,
        about="A server whose tools the assistant uses was added, edited or removed, or its"
        " sign-in began or stopped working (`sign_in`).",
    ),
    row_event(
        "plugin_feed.changed",
        "When a plugin feed changes",
        PluginFeedFacts,
        area=_ASSISTANT,
        about="A feed that offers plugins was made, edited or deleted, or its list changed.",
    ),
    row_event(
        "fleet_machine.changed",
        "When a fleet machine changes",
        FleetMachineFacts,
        area=_FLEET,
        about="A machine joined the fleet, got another version of its service, or was removed.",
    ),
    row_event(
        "fleet_session.started",
        "When a fleet session starts",
        FleetSessionFacts,
        area=_FLEET,
        about="A coding session began, or began again, on one of the machines.",
        actions=("created", "updated"),
    ),
    row_event(
        "fleet_session.ended",
        "When a fleet session ends",
        FleetSessionFacts,
        area=_FLEET,
        about="A coding session on one of the machines stopped running.",
        actions=("updated",),
    ),
    row_event(
        "fleet_session.archived",
        "When a fleet session is archived",
        FleetSessionFacts,
        area=_FLEET,
        about="A person archived a session on the Fleet page, or brought it back.",
        actions=("archived", "restored"),
    ),
    row_event(
        "machine_command.changed",
        "When a machine is asked to do something",
        MachineCommandFacts,
        area=_FLEET,
        about="A person asked a machine to start, take over or write to a session, and it did so"
        " or failed.",
        actions=("created", "updated"),
        matchable={
            "command_kind": frozenset({"spawn", "send", "adopt"}),
            "state": COMMAND_STATES,
        },
    ),
    row_event(
        "machine_login.changed",
        "When a machine's login choice changes",
        MachineLoginFacts,
        area=_FLEET,
        about="A person chose, locked or unlocked the login that a machine uses.",
    ),
    row_event(
        "remote_folder.changed",
        "When a machine's Remote Control folder changes",
        RemoteFolderFacts,
        area=_FLEET,
        about="A person added, changed or removed a folder where a machine keeps a Remote Control"
        " server, or that server's state changed.",
        matchable={"state": REMOTE_FOLDER_STATES},
    ),
    row_event(
        "login_report.recorded",
        "When a machine reports on its login",
        LoginReportFacts,
        area=_FLEET,
        about="A session on a machine hit its login's limit, was refused, or works again.",
        actions=("created",),
        matchable={"report_kind": REPORT_KINDS},
    ),
    row_event(
        "login_rotation.changed",
        "When a machine moves to another login",
        LoginRotationFacts,
        area=_FLEET,
        about="A machine's sessions moved from one login to another, or the move was confirmed.",
        actions=("created", "updated"),
    ),
    row_event(
        "rotation_target.changed",
        "When a CI login target changes",
        RotationTargetFacts,
        area=_FLEET,
        about="A repository secret that the fleet keeps a working login in was added, edited or"
        " removed, or stopped working (`broken_at`).",
    ),
    row_event(
        "target_rotation.recorded",
        "When a CI login is replaced",
        TargetRotationFacts,
        area=_FLEET,
        about="The fleet put another login in a repository secret.",
        actions=("created",),
    ),
    row_event(
        "target_run.changed",
        "When a limited CI run is run again",
        TargetRunFacts,
        area=_FLEET,
        about="A CI run that a login's limit stopped was noted, run again or had its outcome.",
        actions=("created", "updated"),
        matchable={"outcome": RUN_OUTCOMES},
    ),
    row_event(
        "fleet_channel.changed",
        "When a fleet channel changes",
        FleetChannelFacts,
        area=_FLEET,
        about="A channel that sessions write in was made, or a session joined or left it.",
    ),
    row_event(
        "fleet_sender.changed",
        "When a fleet sender changes",
        FleetSenderFacts,
        area=_FLEET,
        about="A named sender that is not a session was added, edited or removed.",
    ),
    row_event(
        "fleet_terminal.changed",
        "When a session's terminal is opened",
        FleetTerminalFacts,
        area=_FLEET,
        about="A person opened a session's terminal in the browser, or it was closed.",
        actions=("created", "updated"),
    ),
]
