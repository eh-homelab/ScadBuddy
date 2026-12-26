package printerrefill

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/api/workflowservice/v1"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/testsuite"
	"go.temporal.io/sdk/workflow"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// linkedID is a LAN-linked printer with the H2C's report; plainID one linked with a report
// that has no refill data; the seeded h2cID has no LAN link.
const (
	linkedID = "6a1b0c4e-5d2f-4a77-9a9b-31b598000002"
	plainID  = "6a1b0c4e-5d2f-4a77-9a9b-31b598000003"
)

// fakeCommands records what the route asked and answers as told.
type fakeCommands struct {
	started bool
	outcome *LanCommandOutcome
	err     error
	ids     []string
	runs    []LanCommandRun
	waits   []time.Duration
}

func (f *fakeCommands) Started(_ context.Context, id string) (bool, error) {
	f.ids = append(f.ids, id)
	return f.started, nil
}

func (f *fakeCommands) Run(_ context.Context, id string, run LanCommandRun, wait time.Duration) (*LanCommandOutcome, error) {
	f.ids = append(f.ids, id)
	f.runs = append(f.runs, run)
	f.waits = append(f.waits, wait)
	return f.outcome, f.err
}

func seedLinked(t *testing.T) *pgxpool.Pool {
	t.Helper()
	pool := seed(t)
	if _, err := pool.Exec(t.Context(), `INSERT INTO printers (id, serial, name, kind, lan_host, lan_cert_sha256,
			access_code_sealed, access_code_dek_sealed, access_code_kek_id)
		VALUES ($1, '31B-2', 'Linked', 'physical', '10.0.0.5', 'ab', '\x01', '\x02', 'k'),
			($2, '31B-3', 'Plain', 'physical', '10.0.0.6', 'cd', '\x01', '\x02', 'k')`, linkedID, plainID); err != nil {
		t.Fatal(err)
	}
	if _, err := pool.Exec(t.Context(), `INSERT INTO printer_reports (printer_id, report, seen_at)
		VALUES ($1, $2::jsonb, now()), ($3, '{"cfg": "D0181FDA99"}', now())`, linkedID, h2c, plainID); err != nil {
		t.Fatal(err)
	}
	return pool
}

func put(t *testing.T, p *pgxpool.Pool, commands LanCommands, printer, key, body string) (int, map[string]any) {
	t.Helper()
	route := Public(p, nil, commands)[Area][1]
	mux := http.NewServeMux()
	mux.Handle(route.Pattern, route.Handler)
	req := httptest.NewRequest(http.MethodPut, "/api/v1/printers/"+printer+"/refill", strings.NewReader(body))
	if key != "" {
		req.Header.Set("Idempotency-Key", key)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	out := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

// The id is lan_command.py lan_command_id's: sha256("press-1")[:32] in hex, as Python's
// hashlib gives it.
func TestTheSwitchsIDIsPythons(t *testing.T) {
	if got := WorkflowID(linkedID, "press-1"); got != "lan-command-"+linkedID+"-refill-set-1f1b859e14249259ae7544885856e874" {
		t.Fatal(got)
	}
}

// The switch sends Studio's print_option as one write and answers the run's outcome.
func TestTheSwitchSendsStudiosCommandAndAnswersItsOutcome(t *testing.T) {
	p := seedLinked(t)
	f := &fakeCommands{outcome: &LanCommandOutcome{Replies: []LanCommandReply{{Confirmed: true, Reply: json.RawMessage(`{"result":"success"}`)}}}}
	code, body := put(t, p, f, linkedID, "press-1", `{"enabled": false}`)
	replies, _ := body["replies"].([]any)
	if code != 200 || len(replies) != 1 || replies[0].(map[string]any)["confirmed"] != true {
		t.Fatalf("%d %v", code, body)
	}
	if len(f.runs) != 1 || f.ids[1] != WorkflowID(linkedID, "press-1") || f.waits[0] != 10*time.Second {
		t.Fatalf("runs %v ids %v waits %v", f.runs, f.ids, f.waits)
	}
	got, _ := json.Marshal(f.runs[0])
	want := `{"commands":[{"printer_id":"` + linkedID + `","name":"print_option","payload":{"print":{"auto_switch_filament":false,` +
		`"command":"print_option","sequence_id":"0"}},"wait_s":2,"kind":"write"}],"answer":null}`
	if string(got) != want {
		t.Errorf("run\n%s\nwant\n%s", got, want)
	}
}

// A run still open past the wait is the 202 that Python's command read follows.
func TestAnOpenRunIs202WithItsWorkflowID(t *testing.T) {
	p := seedLinked(t)
	code, body := put(t, p, &fakeCommands{}, linkedID, "press-2", `{"enabled": true}`)
	if code != 202 || body["workflow_id"] != WorkflowID(linkedID, "press-2") {
		t.Fatalf("%d %v", code, body)
	}
}

// The refusals before anything is sent.
func TestTheSwitchRefusesBeforeItSends(t *testing.T) {
	p := seedLinked(t)
	cases := []struct {
		name, printer, key, body string
		commands                 *fakeCommands
		status                   int
		code                     string
	}{
		{"no key", linkedID, "", `{"enabled": true}`, &fakeCommands{}, 428, ""},
		{"no enabled", linkedID, "k", `{}`, &fakeCommands{}, 422, ""},
		{"enabled not a bool", linkedID, "k", `{"enabled": "yes"}`, &fakeCommands{}, 422, ""},
		{"another field", linkedID, "k", `{"enabled": true, "slot": 1}`, &fakeCommands{}, 422, ""},
		{"not a uuid", "nope", "k", `{"enabled": true}`, &fakeCommands{}, 422, ""},
		{"unknown printer", "00000000-0000-4000-8000-0000000000ff", "k", `{"enabled": true}`, &fakeCommands{}, 404, "printer_not_found"},
		{"no LAN link", h2cID, "k", `{"enabled": true}`, &fakeCommands{}, 409, "not_lan_linked"},
		{"no refill data", plainID, "k", `{"enabled": true}`, &fakeCommands{}, 409, "refill_not_supported"},
		{"no Temporal", linkedID, "k", `{"enabled": true}`, nil, 503, "writes_not_configured"},
	}
	for _, c := range cases {
		var commands LanCommands
		if c.commands != nil {
			commands = c.commands
		}
		code, body := put(t, p, commands, c.printer, c.key, c.body)
		if code != c.status || (c.code != "" && (body["code"] != c.code || body["reason"] != c.code)) {
			t.Errorf("%s: %d %v", c.name, code, body)
		}
		if c.commands != nil && len(c.commands.runs) != 0 {
			t.Errorf("%s: sent %v", c.name, c.commands.runs)
		}
	}
}

// A key sent again joins its first run even when the report no longer shows refill data.
func TestAKeySentAgainJoinsItsRun(t *testing.T) {
	p := seedLinked(t)
	f := &fakeCommands{started: true, outcome: &LanCommandOutcome{Replies: []LanCommandReply{{Reply: json.RawMessage("null")}}}}
	if code, body := put(t, p, f, plainID, "k", `{"enabled": true}`); code != 200 || len(f.runs) != 1 {
		t.Fatalf("%d %v %v", code, body, f.runs)
	}
}

// A run's refusal is its problem.
func TestARunsRefusalIsTheAnswer(t *testing.T) {
	p := seedLinked(t)
	f := &fakeCommands{err: refused(409, "busy", "printer_refused")}
	if code, body := put(t, p, f, linkedID, "k", `{"enabled": true}`); code != 409 || body["code"] != "printer_refused" || body["detail"] != "busy" {
		t.Fatalf("%d %v", code, body)
	}
}

// lanCommandError runs a workflow named LanCommand whose one activity is fn, as
// lan_command.py LanCommandWorkflow schedules it, and gives the workflow's failure. With no
// fn the workflow waits an hour on the test clock instead, for its timeout or cancel.
func lanCommandError(t *testing.T, timeout time.Duration, fn func(context.Context, LanCommandInput) (LanCommandReply, error), cancel bool) error {
	t.Helper()
	env := (&testsuite.WorkflowTestSuite{}).NewTestWorkflowEnvironment()
	env.RegisterWorkflowWithOptions(func(ctx workflow.Context, run LanCommandRun) (LanCommandOutcome, error) {
		ctx = workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
			StartToCloseTimeout: 12 * time.Second, RetryPolicy: &temporal.RetryPolicy{MaximumAttempts: 1},
		})
		var reply LanCommandReply
		if fn == nil {
			return LanCommandOutcome{}, workflow.Sleep(ctx, time.Hour)
		}
		err := workflow.ExecuteActivity(ctx, "lan_command", run.Commands[0]).Get(ctx, &reply)
		return LanCommandOutcome{Replies: []LanCommandReply{reply}}, err
	}, workflow.RegisterOptions{Name: WorkflowName})
	if fn != nil {
		env.RegisterActivityWithOptions(fn, activity.RegisterOptions{Name: "lan_command"})
	}
	if timeout > 0 {
		// The test clock enforces a run timeout only; the server's execution timeout fails the
		// run the same way, as a TimeoutError.
		env.SetWorkflowRunTimeout(timeout)
	}
	if cancel {
		env.RegisterDelayedCallback(env.CancelWorkflow, time.Second)
	}
	env.ExecuteWorkflow(WorkflowName, SwitchRun(linkedID, true))
	return env.GetWorkflowError()
}

func failing(err error) func(context.Context, LanCommandInput) (LanCommandReply, error) {
	return func(context.Context, LanCommandInput) (LanCommandReply, error) { return LanCommandReply{}, err }
}

// The activity's failures map to the problems lan_command.py _problem gives them.
func TestARunsFailureIsPythonsProblem(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
		code   string
		detail string
	}{
		{"refused", temporal.NewNonRetryableApplicationError("the printer said no", refusedType, nil), 409, "printer_refused", "the printer said no"},
		{"no answer", temporal.NewNonRetryableApplicationError("silent", noAnswerType, nil), 502, "printer_no_answer", "silent"},
		{"unsure", temporal.NewNonRetryableApplicationError("unreachable", unsureType, nil), 502, "printer_unreachable", "unreachable"},
		{"cert", temporal.NewNonRetryableApplicationError("new cert", certChangedType, nil), 409, "printer_cert_changed", "new cert"},
		{"not linked", temporal.NewNonRetryableApplicationError("x", failedType, nil,
			map[string]any{"type": "about:blank", "status": 409, "title": "Print refused", "detail": "H2C is not linked"}), 409, "not_lan_linked", "H2C is not linked"},
		{"no kek", temporal.NewNonRetryableApplicationError("x", failedType, nil,
			map[string]any{"status": 503, "title": "x", "detail": "no key"}), 503, "lan_unavailable", "no key"},
	}
	for _, c := range cases {
		_, err := Answer(lanCommandError(t, 0, failing(c.err), false), SwitchRun(linkedID, true))
		var p *httpx.Problem
		if !errors.As(err, &p) || p.Status != c.status || p.Detail != c.detail || p.Extensions[0].Value != c.code {
			t.Errorf("%s: %v %+v", c.name, err, p)
		}
	}
	// Another failure is no problem of the route's: it is the run's error (a 500).
	other := lanCommandError(t, 0, failing(temporal.NewNonRetryableApplicationError("bug", "ValueError", nil)), false)
	if _, err := Answer(other, SwitchRun(linkedID, true)); !errors.Is(err, other) {
		t.Errorf("other: %v", err)
	}
}

// A write whose run timed out whole, or was cancelled, may have reached the printer: it is
// confirmed false. A read's is 502 printer_no_answer.
func TestARunThatEndedUnfinishedIsUnconfirmed(t *testing.T) {
	timedOut := lanCommandError(t, 14*time.Second, nil, false)
	cancelled := lanCommandError(t, 0, nil, true)
	for name, failure := range map[string]error{"timed out": timedOut, "cancelled": cancelled} {
		out, err := Answer(failure, SwitchRun(linkedID, true))
		if err != nil || out == nil || len(out.Replies) != 1 || out.Replies[0].Confirmed {
			t.Errorf("%s: %v %+v", name, err, out)
		}
		read := SwitchRun(linkedID, true)
		read.Commands[0].Kind = "read"
		var p *httpx.Problem
		if _, err := Answer(failure, read); !errors.As(err, &p) || p.Status != 502 || p.Extensions[0].Value != "printer_no_answer" {
			t.Errorf("%s read: %v", name, err)
		}
	}
}

// startClient is the Temporal client the switch's TemporalLanCommands calls.
type startClient struct {
	client.Client
	described error
	options   client.StartWorkflowOptions
	workflow  any
	args      []any
	run       client.WorkflowRun
}

func (c *startClient) DescribeWorkflowExecution(context.Context, string, string) (*workflowservice.DescribeWorkflowExecutionResponse, error) {
	return &workflowservice.DescribeWorkflowExecutionResponse{}, c.described
}

func (c *startClient) ExecuteWorkflow(_ context.Context, o client.StartWorkflowOptions, w any, args ...any) (client.WorkflowRun, error) {
	c.options, c.workflow, c.args = o, w, args
	return c.run, nil
}

// blockedRun is a run that never ends.
type blockedRun struct{ client.WorkflowRun }

func (blockedRun) Get(ctx context.Context, _ any) error {
	<-ctx.Done()
	return ctx.Err()
}

// doneRun is a run that ended with its outcome.
type doneRun struct{ client.WorkflowRun }

func (doneRun) Get(_ context.Context, out any) error {
	return json.Unmarshal([]byte(`{"replies":[{"confirmed":true,"reply":{"result":"success"},"received_at":"2026-12-22T10:00:00Z"}]}`), out)
}

// failedRun is a run that ended with err, as the SDK's handle gives it.
type failedRun struct {
	client.WorkflowRun
	err error
}

func (r failedRun) Get(context.Context, any) error { return r.err }

// The route answers the problem of a run that failed: TemporalLanCommands.Run gives the
// WorkflowExecutionError of handle.Get to Answer (#11412).
func TestAFailedTemporalRunIsTheRoutesProblem(t *testing.T) {
	p := seedLinked(t)
	failure := lanCommandError(t, 0, failing(temporal.NewNonRetryableApplicationError("the printer said no", refusedType, nil)), false)
	var ended *temporal.WorkflowExecutionError
	if !errors.As(failure, &ended) {
		t.Fatalf("%T %v", failure, failure)
	}
	lan := TemporalLanCommands{Client: &startClient{run: failedRun{err: failure}}, Queue: "bambuddy"}
	code, body := put(t, p, lan, linkedID, "k", `{"enabled": true}`)
	if code != 409 || body["code"] != "printer_refused" || body["detail"] != "the printer said no" {
		t.Fatalf("%d %v", code, body)
	}
}

// The start is start_lan_commands': the LanCommand workflow on the bambuddy queue, one run per
// id, bounded by run_timeout; an open run past the wait is nil.
func TestTheTemporalStartIsPythons(t *testing.T) {
	c := &startClient{run: blockedRun{}}
	lan := TemporalLanCommands{Client: c, Queue: "bambuddy"}
	out, err := lan.Run(context.Background(), "lan-command-x", SwitchRun(linkedID, true), 10*time.Millisecond)
	if out != nil || err != nil {
		t.Fatalf("%v %v", out, err)
	}
	o := c.options
	if o.ID != "lan-command-x" || o.TaskQueue != "bambuddy" || c.workflow != WorkflowName || o.WorkflowExecutionTimeout != 14*time.Second ||
		o.WorkflowIDConflictPolicy != enumspb.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING ||
		o.WorkflowIDReusePolicy != enumspb.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE || o.WorkflowExecutionErrorWhenAlreadyStarted {
		t.Errorf("options %+v workflow %v", o, c.workflow)
	}
	if len(c.args) != 1 {
		t.Errorf("args %v", c.args)
	}
	c.run = doneRun{}
	out, err = lan.Run(context.Background(), "lan-command-x", SwitchRun(linkedID, true), time.Second)
	if err != nil || out == nil || !out.Replies[0].Confirmed || *out.Replies[0].ReceivedAt != "2026-12-22T10:00:00Z" {
		t.Fatalf("%+v %v", out, err)
	}
	if started, err := lan.Started(context.Background(), "x"); !started || err != nil {
		t.Errorf("described: %v %v", started, err)
	}
	c.described = serviceerror.NewNotFound("none")
	if started, err := lan.Started(context.Background(), "x"); started || err != nil {
		t.Errorf("not found: %v %v", started, err)
	}
	c.described = serviceerror.NewUnavailable("down")
	if _, err := lan.Started(context.Background(), "x"); err == nil {
		t.Error("an unavailable Temporal is no answer")
	}
}
