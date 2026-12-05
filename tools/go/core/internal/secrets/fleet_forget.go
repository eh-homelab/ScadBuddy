package secrets

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// ForgetMachineRoutes is the person's route that forgets a fleet machine (#8450):
// DELETE /api/v1/fleet/machines/{machine_id}.
func ForgetMachineRoutes(pool *pgxpool.Pool) []auth.Public {
	const path = "/api/v1/fleet/machines/{machine_id}"
	return []auth.Public{{
		Pattern: "DELETE " + path,
		Route:   auth.Route{Class: "person", Area: auth.AreaFleet, Template: path},
		Handler: crud.Serve(func(r *http.Request) (any, error) { return forgetMachine(r, pool) }, 0),
	}}
}

// forgetMachine deletes a fleet machine's row, so that fleetd registers it again with a new
// token. It checks the class "person" itself, in every SCADBUDDY_AUTH_MODE (a person signed in
// themselves, a caller the setting auth.PersonAlsoSetting names, or an anonymous caller while
// auth.AllowAnonymousSetting names auth.AreaFleet: auth.PersonCaller). The
// person whose token registered the machine may; every person may while the setting
// fleet.ForgetAnySetting is on (a proof's machine, or one whose token row is gone, has no
// person, so only the setting lets anyone forget it).
//
// The row's sessions, files' index, credential events, rotations and shared uses go with it
// (ON DELETE CASCADE); a lease it holds is released here, as a release does. A login captured
// on the machine is deleted with its fleet_login_machines row, so no machine that registers
// that id again uses it; that machine captures its own login anew.
// It answers 204 and audits fleet.forget-machine.
func forgetMachine(r *http.Request, pool *pgxpool.Pool) (any, error) {
	c := auth.PersonCaller(r.Context(), auth.AreaFleet)
	if reason := auth.WouldRefuse("person", c, r.Header.Get(auth.RequestHeader) == "1", true, r.Method,
		auth.PersonAlsoOf(r.Context())); reason != "" {
		_, bearer := r.Header["Authorization"]
		return nil, auth.Refusal("person", reason, bearer)
	}
	machine := r.PathValue("machine_id")
	unknown := httpx.WithReason(http.StatusNotFound, "no fleet machine has that id", "unknown-machine")
	if !fleet.MachinePattern.MatchString(machine) {
		return nil, unknown
	}
	ctx := r.Context()
	err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
		var (
			hostname string
			mine     bool
		)
		err := tx.QueryRow(ctx, `SELECT m.hostname, EXISTS (SELECT 1 FROM personal_access_tokens k
				WHERE k.id = m.token_id AND k.principal = $2)
			FROM fleet_machines m WHERE m.id = $1 FOR UPDATE`, machine, c.Principal).Scan(&hostname, &mine)
		if errors.Is(err, pgx.ErrNoRows) {
			return unknown
		}
		if err != nil {
			return err
		}
		if !mine {
			anyone, err := fleet.SettingOn(ctx, tx, fleet.ForgetAnySetting)
			if err != nil {
				return err
			}
			if !anyone {
				return httpx.WithReason(http.StatusForbidden,
					"your token did not register that machine: only its person forgets it, unless the setting "+
						fleet.ForgetAnySetting+" is on", "forget-not-allowed")
			}
		}
		// The machine row is locked first, then the credentials, as the rotator's routes do.
		if err := lock(ctx, tx); err != nil {
			return err
		}
		released, err := tx.Exec(ctx, `UPDATE ai_credentials SET leased_to = NULL, leased_at = NULL,
			lease_dir = NULL, lease_expires_at = NULL, lease_epoch = lease_epoch + 1 WHERE leased_to = $1`, machine)
		if err != nil {
			return err
		}
		deleted, err := tx.Exec(ctx, `DELETE FROM ai_credentials WHERE `+fleetLogin+`
			AND id IN (SELECT credential_id FROM fleet_login_machines WHERE machine_id = $1)`, machine)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM fleet_login_machines WHERE machine_id = $1`, machine); err != nil {
			return err
		}
		if deleted.RowsAffected() > 0 {
			if err := renumber(ctx, tx); err != nil {
				return err
			}
			if err := evict(ctx, tx); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM fleet_machines WHERE id = $1`, machine); err != nil {
			return err
		}
		return forgetAudit(ctx, tx, c, fmt.Sprintf("machine %s (%s) forgotten: %d lease(s) released, "+
			"%d bound login(s) deleted", short(machine), hostname, released.RowsAffected(), deleted.RowsAffected()))
	})
	if err != nil {
		return nil, err
	}
	return &crud.Reply{Status: http.StatusNoContent}, nil
}

func forgetAudit(ctx context.Context, tx pgx.Tx, c auth.Caller, detail string) error {
	if runes := []rune(detail); len(runes) > detailMax {
		detail = string(runes[:detailMax])
	}
	_, err := tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
		principal_label, outcome, detail, started_at, finished_at)
		VALUES ('credential', 'fleet.forget-machine', 'http', 'person', $1, $2, 'ok', $3, now(), now())`,
		c.Principal, auth.PersonLabel(c), detail)
	return err
}
