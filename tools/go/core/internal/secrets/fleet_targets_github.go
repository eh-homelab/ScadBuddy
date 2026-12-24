package secrets

// The in-cluster worker's routes for the github_secret targets (#8011; spec
// 2026-11-26-fleet-session-registry-and-rotator-design §6.9). The worker
//
//  1. claims the targets it works on, so two replicas never write one secret at once;
//  2. asks for a credential when a target wants one: the one answer here with a secret;
//  3. writes it to GitHub, and records the write with the updated_at GitHub then gives;
//  4. reports the updated_at it reads later, by which core finds that someone else wrote it.
//
// Between 2 and 3 the credential is the target's pending one. A worker that stops there leaves
// the target wanting "unfinished-set", so the next one writes it again, and core never takes that
// first write for someone else's.

import (
	"fmt"
	"net/http"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// targetClaim is how long a worker's claim lasts after its last call on the target.
const targetClaim = "5 minutes"

// workerID names one worker process: a random id it makes at start.
var workerID = regexp.MustCompile(`^[A-Za-z0-9_-]{16,64}$`)

// TargetWorkerRoutes are the in-cluster worker's routes, under
// /api/v1/internal/crud/fleet-rotator. main mounts them for the service credential only, never for
// a fleet access token, and each refuses a credential that names a machine (403 not-in-cluster).
func TargetWorkerRoutes(pool *pgxpool.Pool, keys *seal.Keys) []crud.Route {
	s := &Store{Pool: pool, Keys: keys}
	routes := []crud.Route{
		{Method: "POST", Path: "/targets/claims", Handle: s.claimTargets, MaxBody: rotatorBodyMax},
		{Method: "POST", Path: "/targets/{id}/credential", Handle: s.revealForTarget, MaxBody: rotatorBodyMax},
		{Method: "PUT", Path: "/targets/{id}/credential", Handle: s.recordSet, MaxBody: rotatorBodyMax},
		{Method: "POST", Path: "/targets/{id}/observed", Handle: s.observeTarget, MaxBody: rotatorBodyMax},
		{Method: "POST", Path: "/targets/{id}/failed", Handle: s.failTarget, MaxBody: rotatorBodyMax},
		{Method: "POST", Path: "/targets/{id}/runs", Handle: s.limitedRun, MaxBody: rotatorBodyMax},
		{Method: "PUT", Path: "/targets/{id}/runs", Handle: s.ranAgain, MaxBody: rotatorBodyMax},
		{Method: "POST", Path: "/targets/{id}/reruns", Handle: s.rerunRuns, MaxBody: rotatorBodyMax},
	}
	for i := range routes {
		handle := routes[i].Handle
		routes[i].Handle = func(r *http.Request, p crud.Params) (any, error) {
			if !inCluster(r) {
				return nil, httpx.WithReason(http.StatusForbidden,
					"these routes are the in-cluster worker's: a machine's credential may not call them", "not-in-cluster")
			}
			return handle(r, p)
		}
	}
	return routes
}

// claimTargets claims every enabled target that no other worker holds, and answers the ones the
// worker then holds.
func (s *Store) claimTargets(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "worker")
	if err != nil {
		return nil, err
	}
	worker := b.Match("worker", 16, 64, workerID)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	if _, err := s.Pool.Exec(ctx, `UPDATE fleet_rotation_targets SET claimed_by = $1,
		claimed_until = now() + interval '`+targetClaim+`'
		WHERE enabled AND (claimed_by IS NULL OR claimed_by = $1 OR claimed_until <= now())`, worker); err != nil {
		return nil, err
	}
	found, err := githubTargets(ctx, s.Pool, "WHERE t.enabled AND t.claimed_by = $1 AND t.claimed_until > now()", worker)
	if err != nil {
		return nil, err
	}
	return targetList(found), nil
}

// heldTarget locks a target that worker's claim holds, and moves the claim's end on. Else 409
// not-claimed.
func heldTarget(r *http.Request, tx pgx.Tx, id, worker string) (*target, error) {
	ctx := r.Context()
	t, err := lockTarget(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	tag, err := tx.Exec(ctx, `UPDATE fleet_rotation_targets SET claimed_until = now() + interval '`+targetClaim+`'
		WHERE id = $1 AND claimed_by = $2 AND claimed_until > now()`, id, worker)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, httpx.WithReason(http.StatusConflict,
			"that worker does not hold the target's claim: claim it again", "not-claimed")
	}
	return t, nil
}

// revealForTarget picks the credential a target is to be set to, and answers its secret: the
// pending one when it is still usable, else the one it holds (a set-again), else the first usable
// one by priority. A target that wants nothing is 409 not-wanted: core decides when a target
// moves, never the worker. With none usable it answers no credential and recovers_at, and the
// target keeps what it holds.
func (s *Store) revealForTarget(r *http.Request, p crud.Params) (any, error) {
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
	ctx, kek := r.Context(), s.Keys.Current
	out := struct {
		Credential *credentialName `json:"credential"`
		Epoch      *int            `json:"epoch"`
		Reason     *string         `json:"reason"`
		Secret     *string         `json:"secret"`
		RecoversAt *string         `json:"recovers_at"`
	}{}
	var sealErr error
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		t, err := heldTarget(r, tx, id, worker)
		if err != nil {
			return err
		}
		if t.GitHub.Wants == nil {
			return httpx.WithReason(http.StatusConflict,
				"the target is off, stopped, or holds a usable credential: it wants none", "not-wanted")
		}
		got, err := pick(ctx, tx, `SELECT `+columns+`, secret_sealed, dek_sealed FROM ai_credentials c
			WHERE `+usableToken+` ORDER BY
				(c.id = (SELECT pending_credential_id FROM fleet_rotation_targets WHERE id = $4)) DESC NULLS LAST,
				(c.id = $5) DESC NULLS LAST, priority LIMIT 1 FOR SHARE`,
			kek.ID, seal.V1, t.GitHub.CredentialKind, id, t.CredentialID)
		if err != nil {
			return err
		}
		if got == nil {
			var at *time.Time
			if err := tx.QueryRow(ctx, `SELECT min(c.cooldown_until) FROM ai_credentials c
				WHERE c.kind = $3 AND c.scope IN ('fleet', 'both') AND c.status = 'cooling_down'
				AND c.cooldown_until > now() AND c.kek_id = $1 AND get_byte(c.secret_sealed, 0) <> $2`,
				kek.ID, seal.V1, t.GitHub.CredentialKind).Scan(&at); err != nil {
				return err
			}
			out.RecoversAt = iso(at)
			return workerAudit(ctx, tx, fleet.RotatorCaller, "fleet.target-reveal", "refused",
				"no usable credential for "+t.GitHub.String())
		}
		o, err := open(kek, got)
		if err != nil {
			sealErr = err
			return workerAudit(ctx, tx, fleet.RotatorCaller, "fleet.target-reveal", "error", got.label()+" did not open")
		}
		// An unfinished set keeps its first reason, which the rotation records.
		reason := t.GitHub.Wants
		if err := tx.QueryRow(ctx, `UPDATE fleet_rotation_targets SET pending_credential_id = $2, pending_epoch = $3,
			pending_reason = COALESCE(pending_reason, $4), updated_at = now() WHERE id = $1 RETURNING pending_reason`,
			id, got.ID, got.Epoch, *reason).Scan(&reason); err != nil {
			return err
		}
		out.Credential = &credentialName{ID: got.ID, Name: got.Name, Kind: got.Kind, Last4: got.Last4}
		out.Epoch, out.Reason, out.Secret = &got.Epoch, reason, &o.Secret
		return workerAudit(ctx, tx, fleet.RotatorCaller, "fleet.target-reveal", "ok",
			fmt.Sprintf("%s for %s (%s)", got.label(), t.GitHub, *reason))
	})
	if err != nil {
		return nil, err
	}
	if sealErr != nil {
		return nil, httpx.WithReason(http.StatusConflict, sealErr.Error(), credentialSealed)
	}
	return out, nil
}

// recordSet records that the worker wrote the target's pending credential to GitHub, with the
// updated_at GitHub then gave the secret, and the rotation. A credential or an epoch that is not
// the pending one is 409 not-pending. The write is recorded for a target that a person turned off
// meanwhile too: it happened.
func (s *Store) recordSet(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "worker", "credential_id", "epoch", "secret_updated_at")
	if err != nil {
		return nil, err
	}
	worker := b.Match("worker", 16, 64, workerID)
	credential := b.Text("credential_id", 1, credentialIDMax)
	epoch := b.IntRange("epoch", 0, 1<<31-1)
	updated := b.Time("secret_updated_at")
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out *target
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		was, err := heldTarget(r, tx, id, worker)
		if err != nil {
			return err
		}
		var reason string
		found, err := tx.Query(ctx, `UPDATE fleet_rotation_targets n SET credential_id = n.pending_credential_id,
			credential_epoch = n.pending_epoch, set_at = now(), secret_updated_at = $4, pending_credential_id = NULL,
			pending_epoch = NULL, pending_reason = NULL, last_error = NULL, last_error_at = NULL, updated_at = now()
			FROM fleet_rotation_targets o WHERE n.id = $1 AND o.id = n.id AND n.pending_credential_id = $2
			AND n.pending_epoch = $3 RETURNING o.pending_reason`, id, credential, epoch, updated)
		if err != nil {
			return err
		}
		reasons, err := pgx.CollectRows(found, pgx.RowTo[string])
		if err != nil {
			return err
		}
		if len(reasons) == 0 {
			return httpx.WithReason(http.StatusConflict,
				"that credential at that epoch is not the target's pending one", "not-pending")
		}
		reason = reasons[0]
		if _, err := tx.Exec(ctx, `INSERT INTO fleet_target_rotations (id, target_id, from_credential_id,
			to_credential_id, to_epoch, secret_updated_at, reason) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			newUUID(), id, was.CredentialID, credential, epoch, updated, reason); err != nil {
			return err
		}
		if out, err = oneTarget(ctx, tx, id); err != nil {
			return err
		}
		return workerAudit(ctx, tx, fleet.RotatorCaller, "fleet.target-set", "ok",
			fmt.Sprintf("%s: %s to %s (%s)", out.GitHub, orNone(was.CredentialID), credential, reason))
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"target": out}, nil
}

// observeTarget takes the updated_at that GitHub gives the target's secret now, null when the
// secret does not exist. GitHub sends no event for a secret's change, so a time that is not the
// one of the last recorded write says that someone else wrote or deleted it. The target is then
// overwritten: core reveals no credential for it, and so never replaces a person's secret, until a
// person resumes it. A target with an unfinished set, or none yet, has no time to compare.
func (s *Store) observeTarget(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "worker", "secret_updated_at")
	if err != nil {
		return nil, err
	}
	worker := b.Match("worker", 16, 64, workerID)
	updated := b.OptTime("secret_updated_at")
	if !b.Present("secret_updated_at") {
		b.Fail([]string{"secret_updated_at"}, "give the secret's updated_at, or null when it does not exist")
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out *target
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if _, err := heldTarget(r, tx, id, worker); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `UPDATE fleet_rotation_targets SET overwritten_at = now(), updated_at = now()
			WHERE id = $1 AND overwritten_at IS NULL AND pending_credential_id IS NULL
			AND secret_updated_at IS NOT NULL AND secret_updated_at IS DISTINCT FROM $2::timestamptz`, id, updated)
		if err != nil {
			return err
		}
		if out, err = oneTarget(ctx, tx, id); err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return nil
		}
		what := "someone else wrote it at " + orNone(iso(updated))
		if updated == nil {
			what = "it is gone at GitHub"
		}
		return workerAudit(ctx, tx, fleet.RotatorCaller, "fleet.target-overwritten", "ok",
			fmt.Sprintf("%s: %s, so the rotator leaves it alone", out.GitHub, what))
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"target": out}, nil
}

// failTarget records that a call to GitHub for the target failed. With lost, GitHub said that the
// App's installation does not cover it, which breaks it as the webhook's event does.
func (s *Store) failTarget(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "worker", "error", "lost")
	if err != nil {
		return nil, err
	}
	worker := b.Match("worker", 16, 64, workerID)
	message := b.Match("error", 1, 500, plainText)
	lost := b.Bool("lost", false)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out *target
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		was, err := heldTarget(r, tx, id, worker)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet_rotation_targets SET last_error = $2, last_error_at = now(),
			broken_at = CASE WHEN $3 THEN COALESCE(broken_at, now()) ELSE broken_at END,
			broken_reason = CASE WHEN $3 THEN COALESCE(broken_reason, '`+brokenAppLost+`') ELSE broken_reason END,
			updated_at = now() WHERE id = $1`, id, message, lost); err != nil {
			return err
		}
		if out, err = oneTarget(ctx, tx, id); err != nil {
			return err
		}
		if !lost || was.GitHub.BrokenAt != nil {
			return nil
		}
		return workerAudit(ctx, tx, fleet.RotatorCaller, "fleet.target-installation", "ok",
			out.GitHub.String()+": GitHub says that the App's installation does not cover it")
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"target": out}, nil
}
