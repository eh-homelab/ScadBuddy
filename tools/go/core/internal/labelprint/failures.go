package labelprint

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/activity"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// The record of a failed label print: one failed activity row of FailureKind, with the
// label count, the step that failed and the time each step took. A print the server accepts
// leaves none: settle removes one that a caller, or core's own timeout, recorded too early.
const (
	// FailureKind is the activity kind (backend/scadbuddy/filament/activity.py).
	FailureKind = "label_print"

	SourceWeb   = "web"
	SourcePhone = "phone"

	// The steps of a print. StepRequest is the web's own: the whole print request, as the
	// browser saw it.
	StepRender  = "render"
	StepUpload  = "upload"
	StepCheck   = "check"
	StepQueues  = "list_queues"
	StepSend    = "send"
	StepRequest = "print_request"

	// The headers the web adds to a print, for the record only: the attempt's id, how many
	// labels the PDF holds, and how long the PDF took.
	attemptHeader = "X-ScadBuddy-Label-Attempt"
	labelsHeader  = "X-ScadBuddy-Label-Count"
	renderHeader  = "X-ScadBuddy-Label-Render-Ms"

	recordTimeout  = 5 * time.Second
	maxFailureBody = 4 << 10
	maxLabels      = 10_000
	maxStepMS      = int64(24 * time.Hour / time.Millisecond)
)

var stepNames = map[string]string{
	StepRender: "Build the PDF", StepUpload: "Receive the PDF", StepCheck: "Check the job",
	StepQueues: "Read the print server's queues", StepSend: "Send to the print server",
	StepRequest: "Print request",
}

var attemptID = regexp.MustCompile(`^[0-9a-f]{32}$`)

// StepTime is how long one step of a print took.
type StepTime struct {
	Step string `json:"step"`
	MS   int64  `json:"ms"`
}

// Attempt is one try to print labels, timed step by step. Labels 0 is not known.
type Attempt struct {
	ID, Source, Principal, Queue string
	Labels, Bytes                int
	Steps                        []StepTime

	// reported is that the caller named the attempt, so it may report its failure too.
	reported bool
	step     string
	began    time.Time
}

// NewAttempt is an attempt with an id of its own.
func NewAttempt(source string, labels int) *Attempt {
	id := make([]byte, 16)
	_, _ = rand.Read(id)
	return &Attempt{ID: hex.EncodeToString(id), Source: source, Labels: labels}
}

// Begin ends the step that runs and starts step.
func (a *Attempt) Begin(step string) {
	a.end()
	a.step, a.began = step, time.Now()
}

func (a *Attempt) end() {
	if a.step != "" {
		a.Steps = append(a.Steps, StepTime{Step: a.step, MS: time.Since(a.began).Milliseconds()})
		a.step = ""
	}
}

// attemptOf is the attempt a print request's headers describe. A missing or bad header is
// left out: it never refuses a print.
func attemptOf(r *http.Request) *Attempt {
	a := NewAttempt(SourceWeb, 0)
	a.Queue = r.PathValue("queue")
	if id := r.Header.Get(attemptHeader); attemptID.MatchString(id) {
		a.ID, a.reported = id, true
	}
	if n, err := strconv.Atoi(r.Header.Get(labelsHeader)); err == nil && n > 0 && n <= maxLabels {
		a.Labels = n
	}
	if ms, err := strconv.ParseInt(r.Header.Get(renderHeader), 10, 64); err == nil && ms >= 0 && ms <= maxStepMS {
		a.Steps = append(a.Steps, StepTime{Step: StepRender, MS: ms})
	}
	return a
}

// RecordFailure keeps a's failure: the step that runs is the one that failed. It outlives the
// request, whose caller may be gone, and a record that cannot be written is only logged.
func (s *Service) RecordFailure(ctx context.Context, a *Attempt, cause error) {
	a.end()
	text := cause.Error()
	if errors.Is(ctx.Err(), context.Canceled) {
		text = "the caller or a proxy closed the request before it ended: " + text
	}
	s.record(ctx, a, text, false)
}

func (s *Service) record(ctx context.Context, a *Attempt, text string, keep bool) {
	if s.Pool == nil || len(a.Steps) == 0 {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), recordTimeout)
	defer cancel()
	row, err := a.row(ctx, text)
	if err == nil {
		row.KeepExisting = keep
		err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
			if err := lockAttempt(ctx, tx, row.SourceID); err != nil {
				return err
			}
			var accepted bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT FROM label_prints_accepted WHERE id = $1)`,
				row.SourceID).Scan(&accepted); err != nil || accepted {
				return err
			}
			_, err := activity.Write(ctx, tx, row)
			return err
		})
	}
	if err != nil {
		slog.ErrorContext(ctx, "a failed label print could not be recorded", "attempt", a.ID, "error", err.Error())
	}
}

// settle notes that the server accepted the attempt whose row id is id, and removes the
// failure recorded for it. A record that comes later finds the note and writes nothing. It
// runs beside the print's answer, which does not wait for the database.
func (s *Service) settle(ctx context.Context, id string) {
	if s.Pool == nil {
		return
	}
	s.settling.Go(func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), recordTimeout)
		defer cancel()
		err := pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
			if err := lockAttempt(ctx, tx, id); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO label_prints_accepted (id) VALUES ($1) ON CONFLICT DO NOTHING`, id); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `DELETE FROM label_prints_accepted WHERE accepted_at < now() - interval '1 day'`); err != nil {
				return err
			}
			return activity.Delete(ctx, tx, FailureKind+":"+id)
		})
		if err != nil {
			slog.ErrorContext(ctx, "an accepted label print could not be noted", "row", id, "error", err.Error())
		}
	})
}

// lockAttempt makes a record and a settle of one attempt take turns, on every pod.
func lockAttempt(ctx context.Context, tx pgx.Tx, id string) error {
	_, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, FailureKind+":"+id)
	return err
}

// row is the activity row of a's failure, in the shape the Activity page draws
// (backend/scadbuddy/activity/detail.py: stages and a summary).
func (a *Attempt) row(ctx context.Context, text string) (*activity.Row, error) {
	failed := a.Steps[len(a.Steps)-1]
	stages := make([]map[string]any, len(a.Steps))
	for i, st := range a.Steps {
		status := "succeeded"
		if i == len(a.Steps)-1 {
			status = "failed"
		}
		stages[i] = map[string]any{"name": fmt.Sprintf("%s (%s)", stepNames[st.Step], seconds(st.MS)), "status": status}
	}
	facets := map[string]any{"step": failed.Step}
	request := map[string]any{"source": a.Source, "failed_step": failed.Step, "steps": a.Steps}
	title := "Print labels"
	if a.Labels > 0 {
		facets["labels"], request["labels"] = a.Labels, a.Labels
		title = fmt.Sprintf("Print %d labels", a.Labels)
		if a.Labels == 1 {
			title = "Print 1 label"
		}
	}
	if a.Queue != "" {
		facets["queue"], request["queue"] = clip(a.Queue), clip(a.Queue)
	}
	if a.Bytes > 0 {
		request["bytes"] = a.Bytes
	}
	detail, err := httpx.Marshal(map[string]any{
		"summary": fmt.Sprintf("Failed at \"%s\" after %s.", stepNames[failed.Step], seconds(failed.MS)),
		"stages":  stages, "request": request, "error": map[string]any{"detail": clip(text)},
	})
	if err != nil {
		return nil, err
	}
	facetText, err := httpx.Marshal(facets)
	if err != nil {
		return nil, err
	}
	principal := a.principal(ctx)
	id := rowID(principal, a.ID)
	return &activity.Row{
		ID: FailureKind + ":" + id, Kind: FailureKind, Subject: clip(a.Queue), Status: "failed",
		Title: title, Source: FailureKind, SourceID: id, Detail: string(detail),
		Facets: string(facetText), Principal: principal,
	}, nil
}

// principal is who a belongs to: its own, else ctx's caller, else "browser".
func (a *Attempt) principal(ctx context.Context) string {
	if a.Principal != "" {
		return a.Principal
	}
	if p := auth.CallerOf(ctx).Principal; p != "" {
		return p
	}
	return "browser"
}

// rowID is the row's id for principal's attempt. The attempt's id comes from the request, so
// the principal is part of the row's: a caller reaches its own rows only.
func rowID(principal, attempt string) string {
	sum := sha256.Sum256([]byte(principal + "\n" + attempt))
	return hex.EncodeToString(sum[:16])
}

func seconds(ms int64) string { return fmt.Sprintf("%.1f s", float64(ms)/1000) }

// failureReport is the body of POST failuresPath.
type failureReport struct {
	Attempt string     `json:"attempt"`
	Queue   string     `json:"queue"`
	Labels  int        `json:"labels"`
	Steps   []StepTime `json:"steps"`
	Error   string     `json:"error"`
}

// serveFailure keeps the failure of a print as the browser saw it: a PDF that did not build,
// or a print request with no answer, which core may never have had. The last step is the one
// that failed. Core's own record of the same attempt says more, so it stays. A print that the
// server accepted gets no row (settle).
func (s *Service) serveFailure(w http.ResponseWriter, r *http.Request) {
	var in failureReport
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxFailureBody))
	if err := dec.Decode(&in); err != nil || dec.Decode(new(any)) != io.EOF || !in.valid() {
		problem(w, r, http.StatusUnprocessableEntity,
			"The report needs an attempt id, a queue, a label count, and the steps render and print_request with their times.",
			"label_failure_invalid")
		return
	}
	s.record(r.Context(), &Attempt{ID: in.Attempt, Source: SourceWeb, Queue: in.Queue, Labels: in.Labels,
		Steps: in.Steps}, in.Error, true)
	w.WriteHeader(http.StatusNoContent)
}

func (in failureReport) valid() bool {
	if !attemptID.MatchString(in.Attempt) || !ValidQueue(in.Queue) || in.Labels < 1 || in.Labels > maxLabels ||
		len(in.Steps) < 1 || len(in.Steps) > 2 {
		return false
	}
	for i, st := range in.Steps {
		if st.Step != []string{StepRender, StepRequest}[i] || st.MS < 0 || st.MS > maxStepMS {
			return false
		}
	}
	return true
}
