package fleet

import (
	"context"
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

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// A person's continue (#8693 part 2; spec 2026-11-26-fleet-session-registry-and-rotator-design
// §6.8): the fleet chat server's POST /api/continue, which is open to the LAN, asks core as
// caller fleet to tell every live session, one machine's live sessions or one live session
// a text from `rotator`: the person's own text when the body gives one, else
// PersonContinueText. The body names no sender, and caller fleet may post a text only here, as
// `rotator` to live sessions (POST /virtual-messages stays service-only).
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
	// continueRunTimeout bounds a run: the activity's tries and backoff, then the minute's hold.
	continueRunTimeout = 15 * time.Minute
	// ContinueTextMax is the most characters a person's own continue text may have.
	ContinueTextMax = 4000
	// continueBodyMax bounds the continue's body: a target, a time and the text in UTF-8.
	continueBodyMax = 4*ContinueTextMax + 1<<10
)

// ContinueWorkflowID is the workflow id of target (all, machine:<id> or session:<uuid>).
func ContinueWorkflowID(target string) string { return "fleet-continue-" + target }

// ContinueInput is the workflow's and the activity's input. SeenSince, when set, keeps only
// the sessions whose host was last seen at or after it. Text, when set, is told in place of
// PersonContinueText.
type ContinueInput struct {
	Target    string     `json:"target"`
	SeenSince *time.Time `json:"seen_since,omitempty"`
	Text      string     `json:"text,omitempty"`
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

// ContinueStarter starts a target's continue workflow and answers its id, or a
// *ContinueRunning when one runs.
type ContinueStarter interface {
	Start(ctx context.Context, in ContinueInput) (string, error)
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
func (s TemporalContinues) Start(ctx context.Context, in ContinueInput) (string, error) {
	id := ContinueWorkflowID(in.Target)
	for retried := false; ; retried = true {
		_, err := s.Client.ExecuteWorkflow(ctx, startOptions(id, s.Queue), ContinueWorkflow, in)
		var started *serviceerror.WorkflowExecutionAlreadyStarted
		if !errors.As(err, &started) {
			return id, err
		}
		// The run that refused the start may close before the describe, or the describe may
		// fail: the start is then tried once more before the answer.
		d, err := s.Client.DescribeWorkflowExecution(ctx, id, "")
		info := d.GetWorkflowExecutionInfo()
		if err == nil && info.GetStatus() == enumspb.WORKFLOW_EXECUTION_STATUS_RUNNING || retried {
			if err != nil {
				return "", err
			}
			at, now := info.GetStartTime().AsTime().Add(continueTargetEvery), time.Now()
			if s.now != nil {
				now = s.now()
			}
			if at.Before(now) {
				at = now
			}
			return "", &ContinueRunning{RetryAt: at}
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

// ContinueTargetRoutes are caller fleet's continue route, under /api/v1/internal/crud/fleet.
// With no starter (core has no Temporal) the route answers 503.
func ContinueTargetRoutes(pool *pgxpool.Pool, starter ContinueStarter) []crud.Route {
	c := &continueRoute{pool: pool, starter: starter}
	return []crud.Route{
		{Method: "POST", Path: "/continue", Handle: c.continueTarget, MaxBody: continueBodyMax},
	}
}

type continueRoute struct {
	pool    *pgxpool.Pool
	starter ContinueStarter
}

// continueTarget starts the target's continue and answers {workflow_id, sessions}: the
// workflow's id and how many live sessions with a fleet agent the target has now, which the
// workflow tells. The body is exactly one of {"all": true}, {"machine_id": …} or
// {"session_id": …}, with an optional "seen_since" (a date and time: only sessions last seen
// at or after it count and are told) and an optional "text" (1 to ContinueTextMax characters,
// not all space: told in place of PersonContinueText); any other field is a 422. An unknown machine or session is a 404; a target
// whose continue runs (one that told a session, started less than a minute ago or held open by
// its activity's tries) is a 429 continue-too-soon with retry_at and Retry-After, and tells no one.
func (c *continueRoute) continueTarget(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "all", "machine_id", "session_id", "seen_since", "text")
	if err != nil {
		return nil, err
	}
	all := b.OptBool("all")
	machine := b.OptText("machine_id", 64, 64, machinePattern)
	session := b.OptUUID("session_id")
	since := b.OptTime("seen_since")
	text := b.OptText("text", 1, ContinueTextMax, nil)
	if text != nil && strings.TrimSpace(*text) == "" {
		b.Fail([]string{"text"}, "the text is only space")
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	given := 0
	for _, set := range []bool{all != nil, machine != nil, session != nil} {
		if set {
			given++
		}
	}
	if given != 1 || (all != nil && !*all) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body"},
			Msg: `give exactly one of "all": true, machine_id or session_id`})
	}
	var target string
	switch {
	case machine != nil:
		target = "machine:" + *machine
	case session != nil:
		target = "session:" + strings.ToLower(*session)
	default:
		target = "all"
	}
	if c.starter == nil {
		return nil, httpx.WithReason(http.StatusServiceUnavailable,
			"core has no Temporal, so it cannot send the continue", "continue-unavailable")
	}
	ctx := r.Context()
	if machine != nil {
		var known bool
		if err := c.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_machines WHERE id = $1)`,
			*machine).Scan(&known); err != nil {
			return nil, err
		}
		if !known {
			return nil, httpx.WithReason(http.StatusNotFound, "no fleet machine has that id", "unknown-machine")
		}
	}
	if session != nil {
		var known bool
		if err := c.pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_session_hosts WHERE session_id = $1::uuid)`,
			strings.ToLower(*session)).Scan(&known); err != nil {
			return nil, err
		}
		if !known {
			return nil, httpx.WithReason(http.StatusNotFound, "no fleet session has that id", "unknown-session")
		}
	}
	in := ContinueInput{Target: target, SeenSince: since}
	if text != nil {
		in.Text = *text
	}
	filter, args := targetFilter(in)
	var sessions int
	if err := c.pool.QueryRow(ctx, `SELECT count(DISTINCT a.session_id) FROM fleet_agents a
		JOIN fleet_session_hosts h ON h.session_id = a.session_id AND h.live
		WHERE `+filter, args...).Scan(&sessions); err != nil {
		return nil, err
	}
	id, err := c.starter.Start(ctx, in)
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
	return map[string]any{"workflow_id": id, "sessions": sessions}, nil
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
// a sleep until continueTargetEvery after the run's start. It answers how many it told.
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
// in.SeenSince, when set) in.Text, or PersonContinueText when it is empty, in one transaction that holds sendLock only for the batched write, writes the audit row
// fleet.continue-person, and announces the messages on the bus. Each message carries run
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
		if told, sent, err = toldInRun(ctx, tx, run); err != nil || len(told) > 0 {
			return err
		}
		text := in.Text
		if text == "" {
			text = PersonContinueText
		}
		if told, sent, err = tellAllFromRotator(ctx, tx, sessions, text, run); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
			principal_label, outcome, detail, started_at, finished_at)
			VALUES ('credential', 'fleet.continue-person', 'http', 'service', $1, 'fleet chat server', 'ok', $2, now(), now())`,
			Caller, fmt.Sprintf("target %s: %d session(s) told%s", shortTarget(in.Target), len(told), ownText(in.Text)))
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
