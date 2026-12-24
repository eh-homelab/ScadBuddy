package ghrotate

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	"github.com/eh-homelab/ScadBuddy/tools/go/claudecreds"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/ghsecrets"
	"github.com/eh-homelab/ScadBuddy/tools/go/fleet/sbfleet"
)

const (
	// lookBack is how old an attempt may be that is looked at. Core re-runs none older (runWindow).
	lookBack = 24 * time.Hour
	// defaultCooldown is how long a limit lasts whose text names no reset. A run costs minutes, so
	// it is longer than a session's.
	defaultCooldown = time.Hour
	// cooldownMax is the longest usage window, a week. Core refuses a reset further on.
	cooldownMax = 7 * 24 * time.Hour
)

// limitLine is a job's error that ends with Claude Code's usage limit text, such as "code review
// did not complete: You've hit your 5-hour limit · resets 8:20pm (UTC)": the text alone or after a
// colon, on a line of its own, with nothing after its reset. An error that quotes it is none.
var limitLine = regexp.MustCompile(`(?im)(?:^|: )(you['’]ve hit your (?:[a-z0-9-]+ ){0,3}limit(?: *[·•∙|-] *resets [^\n]{1,60}\))?)[.]?$`)

// workflow is one workflow of one target.
type workflow struct{ target, owner, repo, file string }

// failedRuns is a workflow's last list of failed runs, and the attempts of it that are done with.
type failedRuns struct {
	etag string
	runs []ghsecrets.Run
	done map[attempt]bool
}

type attempt struct {
	run    int64
	number int
}

func (w *Worker) countRun(ctx context.Context, event string) {
	w.runs.Add(ctx, 1, metric.WithAttributes(attribute.String("event", event)))
}

// limits looks for runs of the target's workflows that failed on a usage limit, and tells core. It
// answers the target as core then sees it. What GitHub refuses here is logged and tried again at
// the next step: the secret can be set without it.
func (w *Worker) limits(ctx context.Context, t sbfleet.Target) sbfleet.Target {
	if t.CredentialID == nil {
		return t // never set: no run read a credential of the pool
	}
	for _, r := range t.GitHub.Workflows {
		if ctx.Err() != nil {
			return t
		}
		key := workflow{t.ID, t.GitHub.Owner, r.Repo, r.File}
		f := w.workflows[key]
		if f == nil {
			f = &failedRuns{done: map[attempt]bool{}}
			w.workflows[key] = f
		}
		runs, etag, err := w.github.FailedRuns(ctx, key.owner, key.repo, key.file, f.etag)
		switch {
		case errors.Is(err, ghsecrets.ErrNotModified):
		case err != nil:
			w.log.WarnContext(ctx, "github runs: GitHub gave no list", "target", t.ID, "repo", key.repo,
				"workflow", key.file, "err", err.Error())
			continue
		default:
			done := map[attempt]bool{}
			for _, run := range runs {
				if a := (attempt{run.ID, run.Attempt}); f.done[a] {
					done[a] = true
				}
			}
			f.etag, f.runs, f.done = etag, runs, done
		}
		for _, run := range f.runs {
			a := attempt{run.ID, run.Attempt}
			// A fork's code can report any error it likes, and GitHub gives it no secret.
			if f.done[a] || !run.Own() || w.now().Sub(run.StartedAt) > lookBack {
				continue
			}
			next, _, ok := w.limit(ctx, t, run)
			if ok {
				f.done[a] = true
				t = next
			}
		}
	}
	return t
}

// limit reads whether the run's attempt failed on a usage limit, and if so tells core, which cools
// the credential it read. ok is false when that has to be tried again.
func (w *Worker) limit(ctx context.Context, t sbfleet.Target, run ghsecrets.Run) (out sbfleet.Target, limited, ok bool) {
	failures, err := w.github.Failures(ctx, run)
	if err != nil {
		w.log.WarnContext(ctx, "github runs: GitHub gave no errors of a run", "target", t.ID, "repo", run.Repo,
			"run", run.ID, "attempt", run.Attempt, "err", err.Error())
		return t, false, false
	}
	started, reset, found := usageLimit(failures)
	if !found {
		return t, false, true
	}
	out, err = w.core.Limited(ctx, t.ID, attemptOf(run), started, reset)
	if errors.Is(err, sbfleet.ErrNotTheRotators) {
		return t, false, true
	}
	if err != nil {
		w.refused(ctx, t, err)
		return t, true, false
	}
	w.countRun(ctx, "limited")
	w.log.WarnContext(ctx, "github runs: a run failed on a usage limit", "target", t.ID, "repo", run.Repo,
		"run", run.ID, "attempt", run.Attempt, "resets", reset)
	return out, true, true
}

func attemptOf(r ghsecrets.Run) sbfleet.Attempt {
	return sbfleet.Attempt{Repo: r.Repo, RunID: r.ID, Number: r.Attempt}
}

// usageLimit finds a usage limit in the errors of a run's failed jobs: when the job that met it
// started, and when the limit ends.
func usageLimit(failures []ghsecrets.Failure) (started, reset time.Time, found bool) {
	for _, f := range failures {
		m := limitLine.FindStringSubmatch(strings.TrimSpace(f.Message))
		if m == nil {
			continue
		}
		at, ok := claudecreds.ResetFromText(m[1], f.Ended)
		if !ok {
			at = f.Ended.Add(defaultCooldown)
		}
		if last := f.Ended.Add(cooldownMax); at.After(last) {
			at = last
		}
		if !found || at.After(reset) {
			started, reset, found = f.Started, at, true
		}
	}
	return started, reset, found
}

// rerun re-runs the runs core lets go, now that the target's secret holds a usable credential, and
// tells core what each earlier re-run came to.
func (w *Worker) rerun(ctx context.Context, t sbfleet.Target) {
	if t.CredentialID == nil || len(t.GitHub.Workflows) == 0 || t.GitHub.OverwrittenAt != nil || ctx.Err() != nil {
		return
	}
	again, check, err := w.core.Reruns(ctx, t.ID)
	if err != nil {
		w.refused(ctx, t, err)
		return
	}
	for _, a := range again {
		w.rerunOne(ctx, t, a)
	}
	for _, a := range check {
		w.checkOne(ctx, t, a)
	}
}

// rerunOne re-runs an attempt's failed jobs, unless it was re-run already: by someone else, or by an
// earlier try whose answer was lost.
func (w *Worker) rerunOne(ctx context.Context, t sbfleet.Target, a sbfleet.Attempt) {
	run, err := w.github.ReadRun(ctx, t.GitHub.Owner, a.Repo, a.RunID)
	if err == nil && run.Attempt != a.Number {
		w.ranAgain(ctx, t, a, "superseded")
		return
	}
	if err == nil {
		err = w.github.Rerun(ctx, run)
	}
	if err != nil {
		w.log.WarnContext(ctx, "github runs: GitHub did not re-run a run", "target", t.ID, "repo", a.Repo,
			"run", a.RunID, "attempt", a.Number, "err", err.Error())
		outcome := "unsent" // core lets it go again
		if ghsecrets.Final(err) || errors.Is(err, ghsecrets.ErrNotFound) {
			outcome = "refused"
		}
		w.ranAgain(ctx, t, a, outcome)
		return
	}
	w.countRun(ctx, "rerun")
}

// checkOne tells core how the re-run of an attempt ended, once it has.
func (w *Worker) checkOne(ctx context.Context, t sbfleet.Target, a sbfleet.Attempt) {
	run, err := w.github.ReadRun(ctx, t.GitHub.Owner, a.Repo, a.RunID)
	if err != nil {
		w.log.WarnContext(ctx, "github runs: GitHub gave no re-run", "target", t.ID, "repo", a.Repo,
			"run", a.RunID, "err", err.Error())
		return
	}
	switch {
	case run.Attempt == a.Number || run.Status != "completed":
		return // it has not started or not ended yet
	case run.Conclusion == "success":
		w.ranAgain(ctx, t, a, "passed")
		return
	}
	// A new limit is an attempt of its own to core, which cools that credential too.
	_, limited, ok := w.limit(ctx, t, run)
	switch {
	case !ok:
	case limited:
		w.ranAgain(ctx, t, a, "limited")
	default:
		w.ranAgain(ctx, t, a, "failed")
	}
}

func (w *Worker) ranAgain(ctx context.Context, t sbfleet.Target, a sbfleet.Attempt, outcome string) {
	if err := w.core.RanAgain(ctx, t.ID, a, outcome); err != nil {
		w.refused(ctx, t, err)
		return
	}
	w.countRun(ctx, outcome)
	w.log.InfoContext(ctx, "github runs: a re-run ended", "target", t.ID, "repo", a.Repo, "run", a.RunID,
		"attempt", a.Number, "outcome", outcome)
}
