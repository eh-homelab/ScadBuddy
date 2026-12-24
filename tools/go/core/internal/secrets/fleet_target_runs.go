package secrets

// The runs of a github_secret target's workflows that failed on a usage limit (#8013; spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.9). The in-cluster worker finds such a
// run at GitHub and says so here. Core cools the credential the run read, for every user of the
// pool, which makes the target want the next one. Once the target holds a usable credential, core
// lets the worker re-run the failed jobs, once for each attempt, and keeps what that came to.

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const (
	// runWindow is how long after its limit a run is still re-run and checked: a day covers a wait
	// for the pool's next 5-hour window, and after it the run is of no use to anyone.
	runWindow = "24 hours"
	// runAttemptsMax is the first attempt of a run that is not re-run, so a run that meets a limit
	// on every credential ends.
	runAttemptsMax = 5
	// rerunsMax is the most runs one call lets the worker re-run.
	rerunsMax = 20
)

// targetRun is an attempt of a run that failed on a usage limit.
type targetRun struct {
	Repo         string     `json:"repo"`
	RunID        int64      `json:"run_id"`
	RunAttempt   int        `json:"run_attempt"`
	CredentialID string     `json:"credential_id"`
	ResetAt      *crud.Time `json:"reset_at"`
	RerunAt      *crud.Time `json:"rerun_at"`
	Outcome      *string    `json:"outcome"`
	OutcomeAt    *crud.Time `json:"outcome_at"`
	CreatedAt    *crud.Time `json:"created_at"`
}

const targetRunColumns = `repo, run_id, run_attempt, credential_id, reset_at, rerun_at, outcome, outcome_at, created_at`

func scanTargetRun(row pgx.CollectableRow) (targetRun, error) {
	var (
		o                            targetRun
		reset, rerun, ended, created *time.Time
	)
	err := row.Scan(&o.Repo, &o.RunID, &o.RunAttempt, &o.CredentialID, &reset, &rerun, &o.Outcome, &ended, &created)
	o.ResetAt, o.RerunAt = crud.TimeOf(reset), crud.TimeOf(rerun)
	o.OutcomeAt, o.CreatedAt = crud.TimeOf(ended), crud.TimeOf(created)
	return o, err
}

// readRun reads the members that name an attempt of a run.
func readRun(b *crud.Body) (repo string, run, attempt int64) {
	return b.Match("repo", 1, 100, githubRepo), b.IntRange("run_id", 1, 1<<53), b.IntRange("run_attempt", 1, 1<<31-1)
}

// limitedRun records that a run of one of the target's workflows failed on a usage limit, once per
// attempt, and cools the credential its job read until reset_at. That is the one the last write
// before started_at set, by GitHub's clock for both, so a run that started before a rotation cools
// the credential it had and not the new one. A job that started before the first set read a value that is not the rotator's:
// 409 not-the-rotators, and nothing is recorded.
func (s *Store) limitedRun(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "worker", "repo", "run_id", "run_attempt", "started_at", "reset_at")
	if err != nil {
		return nil, err
	}
	worker := b.Match("worker", 16, 64, workerID)
	repo, run, attempt := readRun(b)
	started, reset := b.Time("started_at"), b.Time("reset_at")
	if err := b.Err(); err != nil {
		return nil, err
	}
	if reset.After(time.Now().Add(cooldownMax)) {
		return nil, httpx.WithReason(422, "a usage limit's reset_at is at most 7 days on", credentialRefused)
	}
	ctx := r.Context()
	out := struct {
		Target    *target `json:"target"`
		Duplicate bool    `json:"duplicate"`
	}{}
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		t, err := heldTarget(r, tx, id, worker)
		if err != nil {
			return err
		}
		if !t.reads(repo) {
			return httpx.WithReason(422, "none of the target's workflows is in that repository", "unknown-workflow")
		}
		var (
			credential string
			epoch      *int64
		)
		err = tx.QueryRow(ctx, `SELECT to_credential_id, to_epoch FROM fleet_target_rotations
			WHERE target_id = $1 AND COALESCE(secret_updated_at, rotated_at) <= $2
			ORDER BY COALESCE(secret_updated_at, rotated_at) DESC, rotated_at DESC, id DESC LIMIT 1`, id, started).
			Scan(&credential, &epoch)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusConflict,
				"the rotator had not set the secret when that job started", "not-the-rotators")
		}
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO fleet_target_runs (target_id, repo, run_id, run_attempt, credential_id, reset_at)
			VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`, id, strings.ToLower(repo), run, attempt, credential, reset)
		if err != nil {
			return err
		}
		if out.Duplicate = tag.RowsAffected() == 0; !out.Duplicate {
			cooled := "its limit has passed"
			if epoch != nil && reset.After(time.Now()) {
				reason := fmt.Sprintf("usage limit in a run of %s/%s", t.GitHub.Owner, repo)
				found, err := recordIn(ctx, tx, credential, *epoch, "cooling_down", &reason, &reset, nil, false)
				if err != nil {
					return err
				}
				cooled = "that login has another secret by now"
				if found != nil {
					cooled = found.After
				}
			}
			if err := workerAudit(ctx, tx, fleet.RotatorCaller, "fleet.target-limit", "ok", fmt.Sprintf(
				"%s: run %d attempt %d of %s reached the limit of %s (%s)", t.GitHub, run, attempt, repo, credential, cooled)); err != nil {
				return err
			}
		}
		out.Target, err = oneTarget(ctx, tx, id)
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// reads is whether one of the target's workflows is in repo.
func (t *target) reads(repo string) bool {
	for _, w := range t.GitHub.Workflows {
		if strings.EqualFold(w.Repo, repo) {
			return true
		}
	}
	return false
}

// rerunRuns answers the runs the worker may re-run now, and the re-runs whose end it is to look
// at. A run is let go once the target holds a usable credential: another one than the run read, or
// the same after its limit passed. Core marks it re-run before it answers, so no run is re-run
// twice for one limit, whatever becomes of the worker. A worker whose call failed on the way hands
// the run back (ranAgain's "unsent").
func (s *Store) rerunRuns(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "worker")
	if err != nil {
		return nil, err
	}
	worker := b.Match("worker", 16, 64, workerID)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	out := struct {
		Rerun []targetRun `json:"rerun"`
		Check []targetRun `json:"check"`
	}{[]targetRun{}, []targetRun{}}
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		t, err := heldTarget(r, tx, id, worker)
		if err != nil {
			return err
		}
		if out.Check, err = targetRuns(ctx, tx, `SELECT `+targetRunColumns+` FROM fleet_target_runs
			WHERE target_id = $1 AND rerun_at IS NOT NULL AND outcome IS NULL
			AND rerun_at > now() - interval '`+runWindow+`' ORDER BY rerun_at, run_id LIMIT 100`, id); err != nil {
			return err
		}
		if g := t.GitHub; !g.Enabled || g.BrokenAt != nil || g.OverwrittenAt != nil || g.Wants != nil || t.CredentialID == nil {
			return nil
		}
		out.Rerun, err = targetRuns(ctx, tx, `UPDATE fleet_target_runs SET rerun_at = now(), updated_at = now()
			WHERE (target_id, repo, run_id, run_attempt) IN (SELECT target_id, repo, run_id, run_attempt
				FROM fleet_target_runs WHERE target_id = $1 AND rerun_at IS NULL AND run_attempt < $3
				AND (credential_id <> $2 OR reset_at <= now()) AND created_at > now() - interval '`+runWindow+`'
				ORDER BY created_at, run_id LIMIT $4)
			RETURNING `+targetRunColumns, id, *t.CredentialID, runAttemptsMax, rerunsMax)
		if err != nil {
			return err
		}
		for _, run := range out.Rerun {
			if err := workerAudit(ctx, tx, fleet.RotatorCaller, "fleet.target-rerun", "ok", fmt.Sprintf(
				"%s: run %d attempt %d of %s", t.GitHub, run.RunID, run.RunAttempt, run.Repo)); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func targetRuns(ctx context.Context, q querier, sql string, args ...any) ([]targetRun, error) {
	found, err := q.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	runs, err := pgx.CollectRows(found, scanTargetRun)
	if runs == nil {
		runs = []targetRun{}
	}
	return runs, err
}

// ranAgain records what a re-run came to: passed, failed (for another reason than a limit),
// limited (it met one again, which limitedRun recorded as an attempt of its own), superseded
// (it was re-run already) or refused (GitHub did not take the re-run). unsent is no outcome: the
// call failed on the way, such as on a network error, and core lets the attempt go again. An attempt
// that core did not let go, or whose outcome is known, is 409 not-rerun.
func (s *Store) ranAgain(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "worker", "repo", "run_id", "run_attempt", "outcome")
	if err != nil {
		return nil, err
	}
	worker := b.Match("worker", 16, 64, workerID)
	repo, run, attempt := readRun(b)
	outcome := b.Choice("outcome", "passed", "failed", "limited", "superseded", "refused", "unsent")
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out []targetRun
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		t, err := heldTarget(r, tx, id, worker)
		if err != nil {
			return err
		}
		if out, err = targetRuns(ctx, tx, `UPDATE fleet_target_runs SET outcome = NULLIF($5, 'unsent'),
			outcome_at = CASE WHEN $5 <> 'unsent' THEN now() END,
			rerun_at = CASE WHEN $5 <> 'unsent' THEN rerun_at END, updated_at = now()
			WHERE target_id = $1 AND repo = $2 AND run_id = $3 AND run_attempt = $4 AND rerun_at IS NOT NULL
			AND outcome IS NULL RETURNING `+targetRunColumns, id, strings.ToLower(repo), run, attempt, outcome); err != nil {
			return err
		}
		if len(out) == 0 {
			return httpx.WithReason(http.StatusConflict, "that attempt waits for no re-run's outcome", "not-rerun")
		}
		return workerAudit(ctx, tx, fleet.RotatorCaller, "fleet.target-rerun-check", "ok", fmt.Sprintf(
			"%s: the re-run of run %d attempt %d of %s: %s", t.GitHub, run, attempt, repo, outcome))
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"run": out[0]}, nil
}
