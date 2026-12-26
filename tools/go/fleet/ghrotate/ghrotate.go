// Package ghrotate is the fleet's GitHub secret worker (#8194; spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.9). It keeps each GitHub Actions secret
// that a person made a rotation target set to a usable Claude credential of the pool.
//
// Core decides what a target needs and which credential it gets. This package carries the value
// to GitHub, tells core what it wrote, and reads each secret's updated_at so that core finds a
// write by someone else. It also finds the runs of the target's workflows that failed on a usage
// limit, and re-runs them once the secret holds a usable credential (runs.go, #8013). It takes no
// request: nothing outside the process can ask it for a value. It never logs a value, and holds one
// only while it writes it.
package ghrotate

import (
	"context"
	"errors"
	"log/slog"
	"maps"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/metric/noop"

	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/ghsecrets"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/sbfleet"
)

const (
	// Every is how often the worker claims its targets. A claim lasts longer (core's
	// targetClaim), so a running worker keeps the ones it holds.
	Every = 2 * time.Minute
	// checkEvery is how often a target that wants nothing has its secret's updated_at read.
	checkEvery = 10 * time.Minute
	// After a failure a target waits retryAfter. With no usable credential it waits until one
	// recovers, within noneMin and noneMax: a person may add one sooner.
	retryAfter = 5 * time.Minute
	noneMin    = time.Minute
	noneMax    = 10 * time.Minute
	// errorMax is the most of an error core keeps.
	errorMax = 500

	scope = "github.com/eh-homelab/ScadBuddy/tools/go/fleet/ghrotate"
)

// Core is the worker's side of core's target routes (sbfleet.Targets).
type Core interface {
	Claim(ctx context.Context) ([]sbfleet.Target, error)
	Credential(ctx context.Context, id string, updatedAt *time.Time) (sbfleet.Revealed, error)
	Record(ctx context.Context, id string, set sbfleet.Revealed, updatedAt time.Time) (sbfleet.Target, error)
	Observed(ctx context.Context, id string, updatedAt *time.Time) (sbfleet.Target, error)
	Failed(ctx context.Context, id, message string, lost bool) (sbfleet.Target, error)
	Limited(ctx context.Context, id string, a sbfleet.Attempt, startedAt, resetAt time.Time) (sbfleet.Target, error)
	Reruns(ctx context.Context, id string) (rerun, check []sbfleet.Attempt, err error)
	RanAgain(ctx context.Context, id string, a sbfleet.Attempt, outcome string) error
}

// GitHub writes a secret and reads its updated_at, and reads and re-runs runs (ghsecrets.Writer).
type GitHub interface {
	Set(ctx context.Context, t ghsecrets.Target, value []byte) error
	UpdatedAt(ctx context.Context, t ghsecrets.Target) (time.Time, error)
	FailedRuns(ctx context.Context, owner, repo, file, etag string) ([]ghsecrets.Run, string, error)
	ReadRun(ctx context.Context, owner, repo string, id int64) (ghsecrets.Run, error)
	Failures(ctx context.Context, r ghsecrets.Run) ([]ghsecrets.Failure, error)
	Rerun(ctx context.Context, r ghsecrets.Run) error
}

// Options are the worker's logger, meter and clock, each with a default.
type Options struct {
	Logger *slog.Logger
	Meter  metric.MeterProvider
	Now    func() time.Time
}

// Worker is the loop. One goroutine runs it.
type Worker struct {
	core   Core
	github GitHub
	log    *slog.Logger
	now    func() time.Time
	sets   metric.Int64Counter
	runs   metric.Int64Counter
	// retry is when a target is looked at again after a failure or with no usable credential, and
	// checks when a target that wants nothing has its secret read again, both by its id.
	retry, checks map[string]time.Time
	// workflows is what each workflow's last list of failed runs held.
	workflows map[workflow]*failedRuns
}

// New returns the worker. It does nothing until Run.
func New(core Core, github GitHub, o Options) (*Worker, error) {
	w := &Worker{core: core, github: github, log: o.Logger, now: o.Now, retry: map[string]time.Time{}, checks: map[string]time.Time{},
		workflows: map[workflow]*failedRuns{}}
	if w.log == nil {
		w.log = slog.Default()
	}
	if w.now == nil {
		w.now = time.Now
	}
	mp := o.Meter
	if mp == nil {
		mp = noop.NewMeterProvider()
	}
	var err error
	w.sets, err = mp.Meter(scope).Int64Counter("fleet.github.secret.sets",
		metric.WithDescription("The rotator's tries to set a GitHub Actions secret, by outcome: set, none-usable or failed."),
		metric.WithUnit("{try}"))
	if err != nil {
		return nil, err
	}
	w.runs, err = mp.Meter(scope).Int64Counter("fleet.github.runs",
		metric.WithDescription("Workflow runs that failed on a usage limit, by event: limited and rerun, a re-run's outcome, or unsent."),
		metric.WithUnit("{run}"))
	return w, err
}

// Run steps at once and then every Every, until ctx ends.
func (w *Worker) Run(ctx context.Context) {
	tick := time.NewTicker(Every)
	defer tick.Stop()
	for {
		w.Step(ctx)
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// Step claims the targets and looks at each that is due.
func (w *Worker) Step(ctx context.Context) {
	targets, err := w.core.Claim(ctx)
	if err != nil {
		if ctx.Err() == nil {
			w.log.WarnContext(ctx, "github targets: core gave no claim", "err", err.Error())
		}
		return
	}
	// Forget the targets this worker no longer holds.
	held := map[string]bool{}
	for _, t := range targets {
		held[t.ID] = true
	}
	for _, times := range []map[string]time.Time{w.retry, w.checks} {
		maps.DeleteFunc(times, func(id string, _ time.Time) bool { return !held[id] })
	}
	read := map[workflow]bool{}
	for _, t := range targets {
		if ctx.Err() != nil {
			return
		}
		if t.GitHub.BrokenAt != nil || t.GitHub.OverwrittenAt != nil {
			continue
		}
		for _, r := range t.GitHub.Workflows {
			read[workflow{t.ID, t.GitHub.Owner, r.Repo, r.File}] = true
		}
		w.rerun(ctx, w.target(ctx, w.limits(ctx, t)))
	}
	maps.DeleteFunc(w.workflows, func(f workflow, _ *failedRuns) bool { return !read[f] })
}

// secret is t as ghsecrets names it.
func secret(t sbfleet.Target) ghsecrets.Target {
	out := ghsecrets.Target{Owner: t.GitHub.Owner, Name: t.GitHub.Name, SelectedRepositoryIDs: t.GitHub.SelectedRepositoryIDs}
	if t.GitHub.Repo != nil {
		out.Repo = *t.GitHub.Repo
	}
	if t.GitHub.Visibility != nil {
		out.Visibility = *t.GitHub.Visibility
	}
	return out
}

// target sets the target's secret when it wants a credential, and else checks it. It answers the
// target as core then sees it.
func (w *Worker) target(ctx context.Context, t sbfleet.Target) sbfleet.Target {
	now := w.now()
	if now.Before(w.retry[t.ID]) {
		return t
	}
	if t.GitHub.Wants == nil {
		if t.CredentialID != nil && !now.Before(w.checks[t.ID]) {
			seen, _, ok := w.check(ctx, t)
			if ok {
				w.checks[t.ID] = now.Add(checkEvery)
			}
			return seen
		}
		return t
	}
	// Read the secret just before its write, so that a value someone else set since the last
	// check is not replaced.
	seen, at, ok := w.check(ctx, t)
	if !ok || seen.GitHub.Wants == nil {
		return seen
	}
	return w.set(ctx, seen, at)
}

// check tells core the secret's updated_at, nil when the secret does not exist, and answers it with
// the target as core then sees it.
func (w *Worker) check(ctx context.Context, t sbfleet.Target) (sbfleet.Target, *time.Time, bool) {
	at, err := w.github.UpdatedAt(ctx, secret(t))
	seen := &at
	if errors.Is(err, ghsecrets.ErrNotFound) && !errors.Is(err, ghsecrets.ErrNotInstalled) {
		seen, err = nil, nil
	}
	if err != nil {
		w.failed(ctx, t, "read the secret", err)
		return t, nil, false
	}
	out, ok := w.observed(ctx, t, seen)
	return out, seen, ok
}

// observed tells core the secret's updated_at, seen, and logs when core finds that someone else
// wrote the secret. It answers the target as core then sees it.
func (w *Worker) observed(ctx context.Context, t sbfleet.Target, seen *time.Time) (sbfleet.Target, bool) {
	out, err := w.core.Observed(ctx, t.ID, seen)
	if err != nil {
		w.refused(ctx, t, err)
		return t, false
	}
	if out.GitHub.OverwrittenAt != nil {
		w.log.WarnContext(ctx, "github targets: someone else wrote the secret, so the rotator leaves it alone",
			"target", t.ID, "secret", secret(t).String())
	}
	return out, true
}

// set asks core for the target's credential, writes it to GitHub and records the write. seen is the
// secret's updated_at just before. It answers the target as core then sees it.
func (w *Worker) set(ctx context.Context, t sbfleet.Target, seen *time.Time) sbfleet.Target {
	got, err := w.core.Credential(ctx, t.ID, seen)
	if errors.Is(err, sbfleet.ErrNotWanted) {
		// Core may have found someone else's write as it answered, and the refusal does not say so.
		out, _ := w.observed(ctx, t, seen)
		return out
	}
	if err != nil {
		w.refused(ctx, t, err)
		return t
	}
	if got.Credential == nil {
		wait := noneMax
		if got.RecoversAt != nil {
			wait = min(max(got.RecoversAt.Sub(w.now()), noneMin), noneMax)
		}
		w.retry[t.ID] = w.now().Add(wait)
		w.count(ctx, "none-usable")
		w.log.WarnContext(ctx, "github targets: no usable credential", "target", t.ID, "secret", secret(t).String(),
			"wants", *t.GitHub.Wants, "retry_in", wait)
		return t
	}
	if err := w.github.Set(ctx, secret(t), []byte(got.Secret)); err != nil {
		w.count(ctx, "failed")
		w.failed(ctx, t, "set the secret", err)
		return t
	}
	// GitHub's own time of the write: any other time later on is someone else's write.
	at, err := w.github.UpdatedAt(ctx, secret(t))
	if err != nil {
		w.count(ctx, "failed")
		w.failed(ctx, t, "read the secret after its write", err)
		return t
	}
	out, err := w.core.Record(ctx, t.ID, got, at)
	if err != nil {
		// Core still holds the credential as pending, so the next claim writes it again.
		w.count(ctx, "failed")
		w.refused(ctx, t, err)
		return t
	}
	w.count(ctx, "set")
	w.checks[t.ID] = w.now().Add(checkEvery)
	w.log.InfoContext(ctx, "github targets: secret set", "target", t.ID, "secret", secret(t).String(),
		"credential", got.Credential.ID, "reason", got.Reason)
	return out
}

func (w *Worker) count(ctx context.Context, outcome string) {
	w.sets.Add(ctx, 1, metric.WithAttributes(attribute.String("outcome", outcome)))
}

// refused is a call that core refused or that did not reach it.
func (w *Worker) refused(ctx context.Context, t sbfleet.Target, err error) {
	if errors.Is(err, sbfleet.ErrNotClaimed) || ctx.Err() != nil {
		return // another worker has it now, or this one stops
	}
	w.retry[t.ID] = w.now().Add(retryAfter)
	w.log.WarnContext(ctx, "github targets: core refused", "target", t.ID, "err", err.Error())
}

// failed is a call to GitHub that failed. ghsecrets' errors name the method, the path, the status
// and GitHub's message, never a token or a value.
func (w *Worker) failed(ctx context.Context, t sbfleet.Target, what string, err error) {
	if ctx.Err() != nil {
		return
	}
	w.retry[t.ID] = w.now().Add(retryAfter)
	lost := errors.Is(err, ghsecrets.ErrNotInstalled) || errors.Is(err, ghsecrets.ErrNotFound)
	w.log.WarnContext(ctx, "github targets: GitHub refused", "target", t.ID, "secret", secret(t).String(),
		"what", what, "lost", lost, "err", err.Error())
	if _, err := w.core.Failed(ctx, t.ID, plain(what+": "+err.Error()), lost); err != nil {
		w.refused(ctx, t, err)
	}
}

// plain is s as core takes an error: one line with no control character, at most errorMax
// characters.
func plain(s string) string {
	s = strings.Map(func(r rune) rune {
		if r < 0x20 || r >= 0x7f && r <= 0x9f {
			return ' '
		}
		return r
	}, s)
	if runes := []rune(s); len(runes) > errorMax {
		s = string(runes[:errorMax])
	}
	return s
}
