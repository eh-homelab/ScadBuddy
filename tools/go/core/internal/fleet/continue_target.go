package fleet

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	enumspb "go.temporal.io/api/enums/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/activity"
	"go.temporal.io/sdk/client"
	"go.temporal.io/sdk/temporal"
	"go.temporal.io/sdk/workflow"

	activityindex "github.com/eh-homelab/ScadBuddy/tools/go/core/internal/activity"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// A person's continue (#8693 part 2; spec 2026-11-26-fleet-session-registry-and-rotator-design
// §6.8) tells every live session, one machine's live sessions or one live session a text from
// `rotator`. Two routes start it: the fleet chat server's POST /api/continue, which is open to
// the LAN, asks core as caller fleet and always sends PersonContinueText; a signed-in person's
// POST /api/v1/fleet/continue (ContinuePublic) may send the person's own text. Neither names a
// sender, and caller fleet posts no free text (POST /virtual-messages stays service-only). Each
// continue is an ai_operations row, so Activity shows who sent what to which target.
//
// Each target is one Temporal workflow, ContinueWorkflow, with the id ContinueWorkflowID
// (#9633). The route starts it and answers at once; a start while it runs is refused. Its one
// activity tells the target's sessions in one batched write. Then the workflow sleeps until
// continueTargetEvery after its start, so the id stays taken: that is the once-a-minute limit,
// shared by every core replica. A continue that told no session ends at once and holds the
// target for no time.

const (
	// continueTargetEvery is how often one target may be continued.
	continueTargetEvery = time.Minute
	// ContinueWorkflow is the workflow of one target's continue.
	ContinueWorkflow = "FleetContinue"
	// ContinueActivity tells the target's live sessions.
	ContinueActivity = "fleet.continue_target"
	// ContinueFailedActivity finishes the continue's record failed, after ContinueActivity
	// failed for good.
	ContinueFailedActivity = "fleet.continue_failed"
	// ContinueOperationKind is the continue's ai_operations kind; Activity shows it as
	// agent.fleet_continue.
	ContinueOperationKind = "fleet_continue"
	// continueRunTimeout bounds a run: the activity's tries and backoff, then the minute's hold.
	continueRunTimeout = 15 * time.Minute
	// ContinueTextMax is the most characters a person's own continue text may have.
	ContinueTextMax = 4000
	// continueEscapeMax is the most bytes one character of the text can take in a JSON body:
	// a character outside the BMP written as an escaped surrogate pair, "\ud83d\ude00".
	continueEscapeMax = 12
	// continueBodyMax bounds the continue's body: a target, a time and a text of
	// ContinueTextMax characters at continueEscapeMax bytes each, so the text's own check
	// (on the decoded characters) refuses a long text, not the body's size.
	continueBodyMax = continueEscapeMax*ContinueTextMax + 1<<10
)

// ContinueWorkflowID is the workflow id of target (all, machine:<id> or session:<uuid>).
func ContinueWorkflowID(target string) string { return "fleet-continue-" + target }

// ContinueInput is the workflow's and the activity's input. SeenSince, when set, keeps only
// the sessions whose host was last seen at or after it. Text, when set, is told in place of
// PersonContinueText. OperationID, when set, is the continue's ai_operations row, which the
// run finishes. Person and PersonLabel, when set, are the signed-in person who sent it and the
// audit row's label of them (auth.PersonLabel); empty, the fleet chat server sent it.
type ContinueInput struct {
	Target      string     `json:"target"`
	SeenSince   *time.Time `json:"seen_since,omitempty"`
	Text        string     `json:"text,omitempty"`
	OperationID string     `json:"operation_id,omitempty"`
	Person      string     `json:"person,omitempty"`
	PersonLabel string     `json:"person_label,omitempty"`
}

// ContinueRunning says that target's continue runs: it started less than continueTargetEvery
// ago, or its activity's tries hold it open past that. RetryAt is its run's start plus
// continueTargetEvery, or the time of the answer when that is later (a run held open past the
// minute by its activity's tries, or a run that closed again before the second describe).
type ContinueRunning struct{ RetryAt time.Time }

// ContinueTooSoonDetail is the text of a ContinueRunning and the detail of the route's 429
// continue-too-soon.
const ContinueTooSoonDetail = "this target's last continue is still running or was less than a minute ago"

func (e *ContinueRunning) Error() string { return ContinueTooSoonDetail }

// ContinueStarter starts a target's continue workflow and answers its id and run id, or a
// *ContinueRunning when one runs.
type ContinueStarter interface {
	Start(ctx context.Context, in ContinueInput) (id, runID string, err error)
}

// TemporalContinues is the ContinueStarter over a Temporal client, on Queue.
type TemporalContinues struct {
	Client client.Client
	Queue  string
	// now is the clock of a refusal's RetryAt; nil is time.Now.
	now func() time.Time
}

// Start starts target's workflow. The id conflict policy is FAIL, so a start while a run is
// open is refused; the reuse policy is ALLOW_DUPLICATE, so a start after it closed runs again.
func (s TemporalContinues) Start(ctx context.Context, in ContinueInput) (string, string, error) {
	id := ContinueWorkflowID(in.Target)
	for retried := false; ; retried = true {
		run, err := s.Client.ExecuteWorkflow(ctx, startOptions(id, s.Queue), ContinueWorkflow, in)
		if err == nil {
			return id, run.GetRunID(), nil
		}
		var started *serviceerror.WorkflowExecutionAlreadyStarted
		if !errors.As(err, &started) {
			return "", "", err
		}
		// The run that refused the start may close before the describe, or the describe may
		// fail: the start is then tried once more before the answer.
		d, err := s.Client.DescribeWorkflowExecution(ctx, id, "")
		info := d.GetWorkflowExecutionInfo()
		if err == nil && info.GetStatus() == enumspb.WORKFLOW_EXECUTION_STATUS_RUNNING || retried {
			if err != nil {
				return "", "", err
			}
			at, now := info.GetStartTime().AsTime().Add(continueTargetEvery), time.Now()
			if s.now != nil {
				now = s.now()
			}
			if at.Before(now) {
				at = now
			}
			return "", "", &ContinueRunning{RetryAt: at}
		}
	}
}

func startOptions(id, queue string) client.StartWorkflowOptions {
	return client.StartWorkflowOptions{
		ID:                                       id,
		TaskQueue:                                queue,
		WorkflowIDConflictPolicy:                 enumspb.WORKFLOW_ID_CONFLICT_POLICY_FAIL,
		WorkflowIDReusePolicy:                    enumspb.WORKFLOW_ID_REUSE_POLICY_ALLOW_DUPLICATE,
		WorkflowExecutionErrorWhenAlreadyStarted: true,
		WorkflowExecutionTimeout:                 continueRunTimeout,
	}
}

// ContinueTargetRoutes are caller fleet's continue route, under /api/v1/internal/crud/fleet:
// the fleet chat server's POST /api/continue, which anything on the LAN reaches with no sign-in,
// so it takes no text. With no starter (core has no Temporal) the route answers 503.
func ContinueTargetRoutes(pool *pgxpool.Pool, starter ContinueStarter) []crud.Route {
	c := &continueRoute{pool: pool, starter: starter}
	return []crud.Route{
		{Method: "POST", Path: "/continue", Handle: c.fromFleet, MaxBody: smallBodyMax},
	}
}

// ContinuePublic is a person's continue (class person): POST /api/v1/fleet/continue, which the
// Fleet page sends. It takes the person's own text too, and records the person as the
// continue's principal. With no starter it answers 503.
func ContinuePublic(pool *pgxpool.Pool, starter ContinueStarter) []auth.Public {
	c := &continueRoute{pool: pool, starter: starter}
	const path = "/api/v1/fleet/continue"
	return []auth.Public{{Pattern: "POST " + path, Handler: crud.Serve(c.fromPerson, continueBodyMax),
		Route: auth.Route{Class: "person", Template: path, PersonAlso: true}}}
}

type continueRoute struct {
	pool    *pgxpool.Pool
	starter ContinueStarter
}

// fleetPrincipal is the principal of a continue the fleet chat server sent: anything on the LAN
// reaches it with no sign-in, so no person is known.
const fleetPrincipal = "service:fleet"

// fromFleet is the fleet chat server's continue: a target and seen_since, never text. Its
// principal is fleetPrincipal.
func (c *continueRoute) fromFleet(r *http.Request, _ crud.Params) (any, error) {
	in, err := c.read(r, false)
	if err != nil {
		return nil, err
	}
	return c.start(r.Context(), in)
}

// fromPerson is a signed-in person's continue: a target, seen_since and text.
func (c *continueRoute) fromPerson(r *http.Request) (any, error) {
	principal, err := person(r.Context())
	if err != nil {
		return nil, err
	}
	in, err := c.read(r, true)
	if err != nil {
		return nil, err
	}
	in.Person, in.PersonLabel = principal, auth.PersonLabel(auth.CallerOf(r.Context()))
	return c.start(r.Context(), in)
}

// read reads a continue's body: exactly one of {"all": true}, {"machine_id": …} or
// {"session_id": …}, with an optional "seen_since" (a date and time: only sessions last seen at
// or after it count and are told) and, when withText, an optional "text" (1 to ContinueTextMax
// characters, not all space: told in place of PersonContinueText); any other field is a 422.
// An unknown machine or session is a 404, and no starter a 503.
func (c *continueRoute) read(r *http.Request, withText bool) (ContinueInput, error) {
	fields := []string{"all", "machine_id", "session_id", "seen_since"}
	if withText {
		fields = append(fields, "text")
	}
	b, err := crud.ReadBody(r, fields...)
	if err != nil {
		return ContinueInput{}, err
	}
	all := b.OptBool("all")
	machine := b.OptText("machine_id", 64, 64, machinePattern)
	session := b.OptUUID("session_id")
	since := b.OptTime("seen_since")
	var text *string
	if withText {
		if text = b.OptText("text", 1, ContinueTextMax, nil); text != nil && strings.TrimSpace(*text) == "" {
			b.Fail([]string{"text"}, "the text is only space")
		}
	}
	if err := b.Err(); err != nil {
		return ContinueInput{}, err
	}
	given := 0
	for _, set := range []bool{all != nil, machine != nil, session != nil} {
		if set {
			given++
		}
	}
	if given != 1 || (all != nil && !*all) {
		return ContinueInput{}, httpx.Invalid(httpx.Issue{Loc: []string{"body"},
			Msg: `give exactly one of "all": true, machine_id or session_id`})
	}
	in := ContinueInput{Target: "all", SeenSince: since}
	switch {
	case machine != nil:
		in.Target = "machine:" + *machine
	case session != nil:
		in.Target = "session:" + strings.ToLower(*session)
	}
	if text != nil {
		in.Text = *text
	}
	if c.starter == nil {
		return ContinueInput{}, httpx.WithReason(http.StatusServiceUnavailable,
			"core has no Temporal, so it cannot send the continue", "continue-unavailable")
	}
	ctx := r.Context()
	if machine != nil {
		var known bool
		if err := c.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_machines WHERE id = $1)`,
			*machine).Scan(&known); err != nil {
			return ContinueInput{}, err
		}
		if !known {
			return ContinueInput{}, httpx.WithReason(http.StatusNotFound, "no fleet machine has that id", "unknown-machine")
		}
	}
	if session != nil {
		var known bool
		if err := c.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_session_hosts WHERE session_id = $1::uuid)`,
			strings.ToLower(*session)).Scan(&known); err != nil {
			return ContinueInput{}, err
		}
		if !known {
			return ContinueInput{}, httpx.WithReason(http.StatusNotFound, "no fleet session has that id", "unknown-session")
		}
	}
	return in, nil
}

// start starts in's continue and answers {workflow_id, sessions}: the workflow's id and how
// many live sessions with a fleet agent the target has now, which the workflow tells. It records
// the continue as an ai_operations row of kind ContinueOperationKind, so it shows in Activity
// with its sender (in.Person, else fleetPrincipal), the target, seen_since and the default text
// or own_text; the workflow finishes the row. A target
// whose continue runs (one that told a session, started less than a minute ago or held open by
// its activity's tries) is a 429 continue-too-soon with retry_at and Retry-After, tells no one
// and records nothing.
func (c *continueRoute) start(ctx context.Context, in ContinueInput) (any, error) {
	principal := in.Person
	if principal == "" {
		principal = fleetPrincipal
	}
	filter, args := targetFilter(in)
	var sessions int
	if err := c.pool.QueryRow(ctx, `SELECT count(DISTINCT a.session_id) FROM fleet_agents a
		JOIN fleet_session_hosts h ON h.session_id = a.session_id AND h.live
		WHERE `+filter, args...).Scan(&sessions); err != nil {
		return nil, err
	}
	request := map[string]any{"target": in.Target, "sessions": sessions}
	if in.SeenSince != nil {
		request["seen_since"] = in.SeenSince.UTC().Format(time.RFC3339Nano)
	}
	// A person's own text is not kept here, as the audit row does not keep it (ownText): the
	// record and its Activity row have no expiry, so they say only that the person wrote it. The
	// text stays in the told messages.
	if in.Text != "" {
		request["own_text"] = true
	} else {
		request["text"] = PersonContinueText
		request["default_text"] = true
	}
	requestJSON, err := json.Marshal(request)
	if err != nil {
		return nil, err
	}
	if err := CloseStaleContinues(ctx, c.pool); err != nil {
		slog.ErrorContext(ctx, "stale continue records were not closed", "error", err)
	}
	// The row's run id is a placeholder until the start answers the real one: the workflow may
	// finish the row first, by its id.
	if err := c.pool.QueryRow(ctx, `INSERT INTO ai_operations (id, kind, subject, operation_key,
		status, request, workflow_id, workflow_run_id, principal)
		SELECT o.id, $1, $2, '', 'running', $3::jsonb, $4, 'pending:' || o.id, $5
		FROM (SELECT gen_random_uuid()::text AS id) o RETURNING id`,
		ContinueOperationKind, in.Target, string(requestJSON), ContinueWorkflowID(in.Target), principal).
		Scan(&in.OperationID); err != nil {
		return nil, err
	}
	id, runID, err := c.starter.Start(ctx, in)
	if err != nil {
		c.unstarted(ctx, in.OperationID, err)
	}
	var running *ContinueRunning
	if errors.As(err, &running) {
		p := httpx.WithReason(http.StatusTooManyRequests,
			ContinueTooSoonDetail, "continue-too-soon")
		p.Extensions = append(p.Extensions, httpx.Field{Key: "retry_at", Value: running.RetryAt.UTC().Format(time.RFC3339Nano)})
		p.Headers = map[string]string{"Retry-After": strconv.Itoa(max(1, int(time.Until(running.RetryAt).Seconds()+0.999)))}
		return nil, p
	}
	if err != nil {
		return nil, err
	}
	if err := pgx.BeginFunc(ctx, c.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `UPDATE ai_operations SET workflow_run_id = $2 WHERE id = $1`,
			in.OperationID, runID); err != nil {
			return err
		}
		activityindex.IngestOperation(ctx, tx, in.OperationID)
		return nil
	}); err != nil {
		// The continue runs; only its record's run id is wrong.
		slog.ErrorContext(ctx, "a continue's record did not take its run id", "operation", in.OperationID, "error", err)
	}
	return map[string]any{"workflow_id": id, "sessions": sessions}, nil
}

// unstarted handles the record of a continue whose start failed: a refusal because the target's
// continue runs removes it (nothing happened), any other failure finishes it failed.
func (c *continueRoute) unstarted(ctx context.Context, op string, cause error) {
	var running *ContinueRunning
	bg := context.WithoutCancel(ctx)
	err := pgx.BeginFunc(bg, c.pool, func(tx pgx.Tx) error {
		if errors.As(cause, &running) {
			_, err := tx.Exec(bg, `DELETE FROM ai_operations WHERE id = $1`, op)
			return err
		}
		return finishOperation(bg, tx, op, nil, continueUnstarted)
	})
	if err != nil {
		slog.ErrorContext(ctx, "a continue's record was not closed", "operation", op, "error", err)
	}
}

// continueUnstarted is the failure of a continue whose start failed. A start that failed late
// (a deadline on ExecuteWorkflow) may still have started the run, so the run's own finish
// replaces it.
const continueUnstarted = "the continue could not be started"

// continueAbandoned is the failure of a continue whose run ended without finishing its record:
// the run's timeout, a terminate, a failure activity that failed too, or a worker that predates
// records. A run that finishes it after all replaces it.
const continueAbandoned = "the continue's run ended without finishing it"

// CloseStaleContinues finishes failed every continue record still running after
// continueRunTimeout. Its run, which starts after the record, has then ended or is about to: one
// still waiting for its start's run id is continueUnstarted (core stopped between the record and
// the start), any other continueAbandoned. Each continue runs it, and so does the fleet's
// periodic TextExpiryActivity, so a record closes within TextExpiryEvery of the run's timeout.
func CloseStaleContinues(ctx context.Context, pool *pgxpool.Pool) error {
	bg := context.WithoutCancel(ctx)
	return pgx.BeginFunc(bg, pool, func(tx pgx.Tx) error {
		rows, err := tx.Query(bg, `SELECT id, workflow_run_id LIKE 'pending:%' FROM ai_operations
			WHERE kind = $1 AND status = 'running' AND created_at < now() - $2::interval
			ORDER BY created_at FOR UPDATE SKIP LOCKED`, ContinueOperationKind, continueRunTimeout)
		if err != nil {
			return err
		}
		type stale struct {
			id      string
			pending bool
		}
		ops, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (stale, error) {
			var s stale
			return s, r.Scan(&s.id, &s.pending)
		})
		if err != nil {
			return err
		}
		for _, op := range ops {
			failure := continueAbandoned
			if op.pending {
				failure = continueUnstarted
			}
			if err := finishOperation(bg, tx, op.id, nil, failure); err != nil {
				return err
			}
		}
		return nil
	})
}

// finishOperation finishes the running ai_operations row op: succeeded with {"told": told}, or
// failed with {"message": failure} when failure is set, and mirrors it into Activity. A success
// also replaces a continueUnstarted or continueAbandoned failure: that run went on after all.
func finishOperation(ctx context.Context, tx pgx.Tx, op string, told *int, failure string) error {
	var err error
	if failure != "" {
		_, err = tx.Exec(ctx, `UPDATE ai_operations SET status = 'failed', finished_at = now(),
			error = jsonb_build_object('message', $2::text) WHERE id = $1 AND status = 'running'`, op, failure)
	} else {
		_, err = tx.Exec(ctx, `UPDATE ai_operations SET status = 'succeeded', finished_at = now(), error = NULL,
			result = jsonb_build_object('told', $2::int) WHERE id = $1
			AND (status = 'running' OR (status = 'failed' AND error->>'message' IN ($3, $4)))`,
			op, *told, continueUnstarted, continueAbandoned)
	}
	if err != nil {
		return err
	}
	activityindex.IngestOperation(ctx, tx, op)
	return nil
}

// targetFilter is the WHERE clause over fleet_session_hosts h that picks in's rows, and its
// two arguments: the target's id and SeenSince (null keeps every row).
func targetFilter(in ContinueInput) (string, []any) {
	since := `($2::timestamptz IS NULL OR h.last_seen >= $2)`
	if id, ok := strings.CutPrefix(in.Target, "machine:"); ok {
		return `h.machine_id = $1 AND ` + since, []any{id, in.SeenSince}
	}
	if id, ok := strings.CutPrefix(in.Target, "session:"); ok {
		return `h.session_id = $1::uuid AND ` + since, []any{id, in.SeenSince}
	}
	return `$1::text IS NULL AND ` + since, []any{nil, in.SeenSince}
}

// ContinueRun is the workflow ContinueWorkflow: the activity, then, when it told a session,
// a sleep until continueTargetEvery after the run's start. It answers how many it told. When the
// activity fails for good, ContinueFailedActivity finishes the continue's record failed.
func ContinueRun(ctx workflow.Context, in ContinueInput) (int, error) {
	actx := workflow.WithActivityOptions(ctx, workflow.ActivityOptions{
		StartToCloseTimeout: 2 * time.Minute,
		RetryPolicy: &temporal.RetryPolicy{
			InitialInterval:    2 * time.Second,
			BackoffCoefficient: 2,
			MaximumInterval:    30 * time.Second,
			MaximumAttempts:    5,
		},
	})
	var told int
	if err := workflow.ExecuteActivity(actx, ContinueActivity, in).Get(ctx, &told); err != nil {
		// A run started with a record finishes it failed; a run started before records has none,
		// so its history gains no command.
		if in.OperationID != "" {
			if ferr := workflow.ExecuteActivity(actx, ContinueFailedActivity, in).Get(ctx, nil); ferr != nil {
				workflow.GetLogger(ctx).Error("a failed continue's record was not finished",
					"operation", in.OperationID, "error", ferr)
			}
		}
		return 0, err
	}
	if told == 0 {
		return 0, nil
	}
	if wait := workflow.GetInfo(ctx).WorkflowStartTime.Add(continueTargetEvery).Sub(workflow.Now(ctx)); wait > 0 {
		if err := workflow.Sleep(ctx, wait); err != nil {
			return told, err
		}
	}
	return told, nil
}

// Continues tells a target's sessions, as the activity ContinueActivity.
type Continues struct {
	Pool *pgxpool.Pool
}

// Activity is Tell as the activity ContinueActivity, keyed by its workflow run's id.
func (c *Continues) Activity(ctx context.Context, in ContinueInput) (int, error) {
	return c.Tell(ctx, in, activity.GetInfo(ctx).WorkflowExecution.RunID)
}

// Tell tells in's target's live sessions that have a fleet agent (last seen at or after
// in.SeenSince, when set) in.Text, or PersonContinueText when it is empty, in one transaction
// that holds sendLock only for the batched write, writes the audit row fleet.continue-person
// (principal in.Person when set, else the fleet chat server), and announces the messages on the bus. Each message carries run
// (continue_run): a try of a run that already told its sessions tells no one again and
// announces the messages it finds. It answers how many sessions the run told.
func (c *Continues) Tell(ctx context.Context, in ContinueInput, run string) (int, error) {
	filter, args := targetFilter(in)
	var told []toldMessage
	var sent []recipient
	err := pgx.BeginFunc(ctx, c.Pool, func(tx pgx.Tx) error {
		// A live row is a running session; its fleet agent is its fleet chat inbox.
		rows, err := tx.Query(ctx, `SELECT DISTINCT a.session_id::text FROM fleet_agents a
			JOIN fleet_session_hosts h ON h.session_id = a.session_id AND h.live
			WHERE `+filter+` ORDER BY 1`, args...)
		if err != nil {
			return err
		}
		sessions, err := pgx.CollectRows(rows, pgx.RowTo[string])
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, sendLock); err != nil {
			return err
		}
		if told, sent, err = toldInRun(ctx, tx, run); err != nil {
			return err
		}
		if len(told) > 0 {
			return c.finished(ctx, tx, in, len(told))
		}
		text := in.Text
		if text == "" {
			text = PersonContinueText
		}
		if told, sent, err = tellAllFromRotator(ctx, tx, sessions, text, run); err != nil {
			return err
		}
		if err := c.finished(ctx, tx, in, len(told)); err != nil {
			return err
		}
		kind, id, label := "service", Caller, "fleet chat server"
		if in.Person != "" {
			kind, id, label = "person", in.Person, in.PersonLabel
		}
		_, err = tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
			principal_label, outcome, detail, started_at, finished_at)
			VALUES ('credential', 'fleet.continue-person', 'http', $1, $2, $3, 'ok', $4, now(), now())`,
			kind, id, label, fmt.Sprintf("target %s: %d session(s) told%s", shortTarget(in.Target), len(told), ownText(in.Text)))
		return err
	})
	if err != nil {
		return 0, err
	}
	if err := announceAll(ctx, c.Pool, told, sent); err != nil {
		return 0, err
	}
	if len(told) > 0 {
		slog.InfoContext(ctx, "a person's continue told its sessions", "target", shortTarget(in.Target), "sessions", len(told))
	}
	return len(told), nil
}

// finished finishes in's record, when it has one, succeeded with told.
func (c *Continues) finished(ctx context.Context, tx pgx.Tx, in ContinueInput, told int) error {
	if in.OperationID == "" {
		return nil
	}
	return finishOperation(ctx, tx, in.OperationID, &told, "")
}

// Failed finishes in's record failed, as the activity ContinueFailedActivity.
func (c *Continues) Failed(ctx context.Context, in ContinueInput) error {
	if in.OperationID == "" {
		return nil
	}
	return pgx.BeginFunc(ctx, c.Pool, func(tx pgx.Tx) error {
		return finishOperation(ctx, tx, in.OperationID, nil, "the continue could not be sent")
	})
}

// toldInRun are the messages that run already wrote, and their recipients.
func toldInRun(ctx context.Context, tx pgx.Tx, run string) ([]toldMessage, []recipient, error) {
	rows, err := tx.Query(ctx, `SELECT m.seq, m.to_session::text, a.handle FROM fleet_messages m
		JOIN fleet_agents a ON a.session_id = m.to_session WHERE m.continue_run = $1 ORDER BY m.seq`, run)
	if err != nil {
		return nil, nil, err
	}
	return collectTold(rows)
}

// RegisterContinue registers the workflow and its activity on w.
func RegisterContinue(w WorkerRegistry, c *Continues) {
	w.RegisterWorkflowWithOptions(ContinueRun, workflow.RegisterOptions{Name: ContinueWorkflow})
	w.RegisterActivityWithOptions(c.Activity, activity.RegisterOptions{Name: ContinueActivity})
	w.RegisterActivityWithOptions(c.Failed, activity.RegisterOptions{Name: ContinueFailedActivity})
}

// ownText is the audit detail's note that the person wrote the text: never the text itself.
func ownText(text string) string {
	if text == "" {
		return ""
	}
	return ", the person's own text"
}

// shortTarget is target as an audit row names it: a machine id cut to 12 characters, as the
// machine's continue names it.
func shortTarget(target string) string {
	if id, ok := strings.CutPrefix(target, "machine:"); ok && len(id) > 12 {
		return "machine:" + id[:12]
	}
	return target
}
