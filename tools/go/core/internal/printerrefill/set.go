package printerrefill

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// The switch: PUT /api/v1/printers/{printer_id}/refill {"enabled": bool} turns a LAN-linked
// printer's auto-refill on or off. The printer does the switching. Core sends Bambu Studio's
// command through Python's LanCommand workflow on the bambuddy queue, as the K-profile and AMS
// slot routes do (backend/scadbuddy/workflows/lan_command.py start_lan_commands), and answers
// as they do (backend/scadbuddy/printers/native.py command_response): 200 with the run's
// LanCommandOutcome, or 202 with its workflow_id, which Python's
// GET /api/v1/printers/{printer_id}/commands/{command_id} follows.
//
// The command is Bambu Studio's, read at commit 9d78c04efd9d0bb9354c1b7ee547a291c5d9f50e:
// src/slic3r/GUI/DeviceManager.cpp MachineObject::command_ams_switch_filament (L2027-L2039)
// publishes {"print": {"command": "print_option", "sequence_id": "<n>",
// "auto_switch_filament": <bool>}} and waits for no reply; the printer's own state comes back as
// cfg bit 18 (L4848-L4850), which Studio ignores for HOLD_TIME_3SEC after a send
// (DeviceManager.hpp). Bambuddy v1.3.1 sends the same shape
// (https://github.com/maziggy/bambuddy/blob/d3be761f3bd0b6bac78045dc53599331d64c3672/backend/app/services/bambu_mqtt.py#L7104-L7155,
// _set_print_option and set_ams_filament_backup), and OpenBambuAPI's mqtt.md gives the
// request's shape under "print.print_option"
// (https://github.com/Doridian/OpenBambuAPI/blob/cc383a2c96576a9f53391c879acfb8dca5c534e4/mqtt.md).
// So the command is a write: sent once, and confirmed false when no reply matches it.

const (
	// Kind is the middle part of the switch's workflow ids (lan_command.py LanCommandKind).
	Kind = "refill-set"
	// WorkflowName is lan_command.py LAN_COMMAND_WORKFLOW.
	WorkflowName = "LanCommand"
	// commandName is the payload's command, which a reply must echo.
	commandName = "print_option"
	// The waits of print_models.py: LAN_REPLY_WAIT_AMS for the reply, LAN_ROUTE_WAIT_S for the
	// route, and lan.py MQTT_TIMEOUT plus LAN_COMMAND_MARGIN, which lan_command_models.py
	// command_timeout adds to a write's one wait.
	replyWait    = 2 * time.Second
	routeWait    = 10 * time.Second
	mqttTimeout  = 10 * time.Second
	commandSlack = 2 * time.Second
	// runTimeout is lan_command_models.py run_timeout of the switch's one write.
	runTimeout = mqttTimeout + replyWait + commandSlack
	// keyHashChars is lan_command.py KEY_HASH_CHARS; maxKeyChars is crud/idempotency.py's.
	keyHashChars = 32
	maxKeyChars  = 200
	// setBodyMax bounds the body.
	setBodyMax = 1 << 10
)

// The Temporal failure types of print_models.py that the route answers.
const (
	failedType      = "PrintFailed"
	unsureType      = "PrintLanUnsure"
	refusedType     = "PrintLanRefused"
	noAnswerType    = "lan_no_answer"
	certChangedType = "lan_cert_changed"
)

const keyRequiredProblem = "https://scadbuddy.dev/problems/crud/idempotency-key-required"

// LanCommandInput is lan_command_models.py LanCommandInput.
type LanCommandInput struct {
	PrinterID string         `json:"printer_id"`
	Name      string         `json:"name"`
	Payload   map[string]any `json:"payload"`
	WaitS     float64        `json:"wait_s"`
	Kind      string         `json:"kind"`
}

// LanCommandRun is lan_command_models.py LanCommandRun.
type LanCommandRun struct {
	Commands []LanCommandInput `json:"commands"`
	Answer   map[string]any    `json:"answer"`
}

// LanCommandReply is lan_command_models.py LanCommandReply: confirmed is whether the printer
// answered, reply the print object it answered with, as it came.
type LanCommandReply struct {
	Confirmed  bool            `json:"confirmed"`
	Reply      json.RawMessage `json:"reply"`
	ReceivedAt *string         `json:"received_at"`
}

// LanCommandOutcome is lan_command_models.py LanCommandOutcome, the 200's body.
type LanCommandOutcome struct {
	Replies []LanCommandReply `json:"replies"`
}

// Pending is lan_command_models.py LanCommandPending, the 202's body.
type Pending struct {
	WorkflowID string `json:"workflow_id"`
}

// LanCommands runs a LanCommandRun.
type LanCommands interface {
	// Started says whether a run with id exists, open or closed.
	Started(ctx context.Context, id string) (bool, error)
	// Run starts run under id, joins the open run of id or reads the closed one's outcome, and
	// waits for it at most wait: its outcome, or nil while it runs. A failure the route answers
	// is an *httpx.Problem.
	Run(ctx context.Context, id string, run LanCommandRun, wait time.Duration) (*LanCommandOutcome, error)
}

// SwitchRun is the run that sets printer's auto-refill to enabled.
func SwitchRun(printer string, enabled bool) LanCommandRun {
	return LanCommandRun{Commands: []LanCommandInput{{
		PrinterID: printer,
		Name:      commandName,
		// The activity replaces sequence_id as it sends (print_activities.py lan_command).
		Payload: map[string]any{"print": map[string]any{
			"command": commandName, "sequence_id": "0", "auto_switch_filament": enabled,
		}},
		WaitS: replyWait.Seconds(),
		Kind:  "write",
	}}}
}

// WorkflowID is lan_command.py lan_command_id for the switch and key.
func WorkflowID(printer, key string) string {
	sum := sha256.Sum256([]byte(key))
	return "lan-command-" + printer + "-" + Kind + "-" + hex.EncodeToString(sum[:])[:keyHashChars]
}

// refused is a refusal with its code under both names the clients read: code, as Python's
// command routes write it, and reason, as core's routes write it.
func refused(status int, detail, code string) *httpx.Problem {
	return &httpx.Problem{Status: status, Detail: detail, Extensions: []httpx.Field{{Key: "code", Value: code}, {Key: "reason", Value: code}}}
}

func set(w http.ResponseWriter, r *http.Request, pool *pgxpool.Pool, commands LanCommands) {
	values := r.Header.Values("Idempotency-Key")
	if len(values) == 0 {
		httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusPreconditionRequired, Type: keyRequiredProblem,
			Detail: "This write needs an Idempotency-Key header. Nothing was done."})
		return
	}
	key := values[0]
	if n := utf8.RuneCountInString(key); n < 1 || n > maxKeyChars {
		httpx.WriteProblem(w, r, httpx.Invalid(httpx.Issue{Loc: []string{"header", "Idempotency-Key"},
			Msg: fmt.Sprintf("the Idempotency-Key is 1 to %d characters", maxKeyChars)}))
		return
	}
	crud.Serve(func(r *http.Request) (any, error) { return switchRefill(r, pool, commands, key) }, setBodyMax).ServeHTTP(w, r)
}

func switchRefill(r *http.Request, pool *pgxpool.Pool, commands LanCommands, key string) (any, error) {
	printer := r.PathValue("printer_id")
	if !crud.IsUUID(printer) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"path", "printer_id"}, Msg: "Input should be a valid UUID"})
	}
	printer = strings.ToLower(printer)
	body, err := crud.ReadBody(r, "enabled")
	if err != nil {
		return nil, err
	}
	enabled := body.RequiredBool("enabled")
	if err := body.Err(); err != nil {
		return nil, err
	}
	row, err := lanRow(r.Context(), pool, printer)
	if errors.Is(err, errNoPrinter) {
		return nil, refused(http.StatusNotFound, "no printer has this id", "printer_not_found")
	}
	if err != nil {
		return nil, err
	}
	if !row.linked {
		return nil, refused(http.StatusConflict, row.name+" is not linked over the LAN, so ScadBuddy cannot reach its"+
			" auto-refill. Link it in Settings > Printers.", "not_lan_linked")
	}
	if commands == nil {
		return nil, refused(http.StatusServiceUnavailable, "core has no Temporal address, so it cannot send the"+
			" printer a command. Nothing was sent.", "writes_not_configured")
	}
	id := WorkflowID(printer, key)
	// A key sent again joins its first run or reads its outcome, whatever the report says now
	// (lan_command.py lan_command_exists).
	again, err := commands.Started(r.Context(), id)
	if err != nil {
		return nil, err
	}
	if !again && !row.supported {
		return nil, refused(http.StatusConflict, row.name+"'s stored report shows no auto-refill, so ScadBuddy sends"+
			" no switch. Nothing was sent.", "refill_not_supported")
	}
	outcome, err := commands.Run(r.Context(), id, SwitchRun(printer, enabled), routeWait)
	if err != nil {
		return nil, err
	}
	if outcome == nil {
		return &crud.Reply{Status: http.StatusAccepted, Value: Pending{WorkflowID: id}}, nil
	}
	return outcome, nil
}

type lanPrinter struct {
	name              string
	linked, supported bool
}

// lanRow is the printer's name, whether it is LAN-linked as printers/models.py
// PrinterRow.lan_linked decides it, and whether its stored report shows auto-refill
// (Supported; false with no report). It is errNoPrinter when the registry holds no such
// printer.
func lanRow(ctx context.Context, pool *pgxpool.Pool, printer string) (lanPrinter, error) {
	ctx, cancel := context.WithTimeout(ctx, readTimeout)
	defer cancel()
	var out lanPrinter
	var report []byte
	err := pool.QueryRow(ctx, `SELECT p.name,
			p.kind = 'physical' AND COALESCE(p.lan_host, '') <> '' AND COALESCE(p.lan_cert_sha256, '') <> ''
				AND p.access_code_sealed IS NOT NULL,
			r.report
		FROM printers AS p LEFT JOIN printer_reports AS r ON r.printer_id = p.id WHERE p.id = $1::uuid`,
		printer).Scan(&out.name, &out.linked, &report)
	if errors.Is(err, pgx.ErrNoRows) {
		return out, errNoPrinter
	}
	if err != nil {
		return out, readError{err}
	}
	out.supported = report != nil && Decode(report).Supported
	return out, nil
}

// TemporalLanCommands is LanCommands over a Temporal client, on Queue (the bambuddy queue).
type TemporalLanCommands struct {
	Client client.Client
	Queue  string
}

// Started describes id: a NotFound is false.
func (t TemporalLanCommands) Started(ctx context.Context, id string) (bool, error) {
	_, err := t.Client.DescribeWorkflowExecution(ctx, id, "")
	var missing *serviceerror.NotFound
	if errors.As(err, &missing) {
		return false, nil
	}
	return err == nil, err
}

// Run starts run as start_lan_commands does: USE_EXISTING joins the open run of id, and
// REJECT_DUPLICATE makes a closed one's id answer that run (the SDK takes Temporal's
// already-started answer as the run's handle), so the printer gets the command once.
func (t TemporalLanCommands) Run(ctx context.Context, id string, run LanCommandRun, wait time.Duration) (*LanCommandOutcome, error) {
	handle, err := t.Client.ExecuteWorkflow(ctx, client.StartWorkflowOptions{
		ID:                       id,
		TaskQueue:                t.Queue,
		WorkflowExecutionTimeout: runTimeout,
		WorkflowIDConflictPolicy: enumspb.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING,
		WorkflowIDReusePolicy:    enumspb.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE,
	}, WorkflowName, run)
	if err != nil {
		return nil, err
	}
	waitCtx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	var out LanCommandOutcome
	err = handle.Get(waitCtx, &out)
	if err == nil {
		return &out, nil
	}
	if ctx.Err() == nil && waitCtx.Err() != nil {
		return nil, nil
	}
	return Answer(err, run)
}

// Answer is lan_command.py _answer for a run that failed: a run that timed out whole, or was
// cancelled or terminated, is confirmed false for each of its commands when all are writes,
// which may have reached the printer, else 502 printer_no_answer; any other failure is
// Problem's.
func Answer(err error, run LanCommandRun) (*LanCommandOutcome, error) {
	cause := firstCause(err)
	// A cancel reaches the running activity first, so the run fails with it.
	if activityErr, ok := cause.(*temporal.ActivityError); ok {
		if canceled, ok := errors.Unwrap(activityErr).(*temporal.CanceledError); ok {
			cause = canceled
		}
	}
	switch cause.(type) {
	case *temporal.TimeoutError, *temporal.CanceledError, *temporal.TerminatedError:
	default:
		return nil, Problem(err)
	}
	out := &LanCommandOutcome{Replies: []LanCommandReply{}}
	for _, command := range run.Commands {
		if command.Kind == "read" {
			return nil, noAnswer("The printer did not answer over the LAN.")
		}
		out.Replies = append(out.Replies, LanCommandReply{Confirmed: false, Reply: json.RawMessage("null")})
	}
	return out, nil
}

// firstCause is the workflow failure's cause, or err when it is no workflow failure.
func firstCause(err error) error {
	var failed *temporal.WorkflowExecutionError
	if errors.As(err, &failed) {
		if cause := errors.Unwrap(failed); cause != nil {
			return cause
		}
	}
	return err
}

func noAnswer(detail string) *httpx.Problem {
	return refused(http.StatusBadGateway, detail, "printer_no_answer")
}

// runError is lan_command.py PrintRunError's fields that Problem reads.
type runError struct {
	Status int    `json:"status"`
	Detail string `json:"detail"`
}

// Problem is lan_command.py _problem: a refusal 409 printer_refused, no answer 502
// printer_no_answer, a printer that could not be reached 502 printer_unreachable, another
// certificate 409 printer_cert_changed, and the printer row's refusals with their detail: 409
// not_lan_linked and 503 lan_unavailable. Any other failure is err itself.
func Problem(err error) error {
	cause := firstCause(err)
	if activityErr, ok := cause.(*temporal.ActivityError); ok {
		cause = errors.Unwrap(activityErr)
	}
	if _, ok := cause.(*temporal.TimeoutError); ok {
		return noAnswer("The printer did not answer over the LAN.")
	}
	app, ok := cause.(*temporal.ApplicationError)
	if !ok {
		return err
	}
	switch app.Type() {
	case refusedType:
		return refused(http.StatusConflict, app.Message(), "printer_refused")
	case noAnswerType:
		return noAnswer(app.Message())
	case unsureType:
		return refused(http.StatusBadGateway, app.Message(), "printer_unreachable")
	case certChangedType:
		return refused(http.StatusConflict, app.Message(), "printer_cert_changed")
	case failedType:
		var detail runError
		if app.HasDetails() && app.Details(&detail) == nil {
			switch detail.Status {
			case http.StatusConflict:
				return refused(http.StatusConflict, detail.Detail, "not_lan_linked")
			case http.StatusServiceUnavailable:
				return refused(http.StatusServiceUnavailable, detail.Detail, "lan_unavailable")
			}
		}
	}
	return err
}
