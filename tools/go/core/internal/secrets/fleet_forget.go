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
		Route:   auth.Route{Class: "person", Template: path},
		Handler: crud.Serve(func(r *http.Request) (any, error) { return forgetMachine(r, pool) }, 0),
	}}
}

// forgetMachine deletes a fleet machine's row, so that fleetd registers it again with a new
// token. Only a person signed in themselves may call it, in every SCADBUDDY_AUTH_MODE. The
// person whose token registered the machine may; every person may while the setting
// fleet.ForgetAnySetting is on (a proof's machine, or one whose token row is gone, has no
// person, so only the setting lets anyone forget it).
//
// The row's sessions, files' index, credential events, rotations and shared uses go with it
// (ON DELETE CASCADE); a lease it holds is released here, as a release does. A login captured
// on the machine stays bound to its id (fleet_login_machines has no foreign key) and is
// disabled, so no machine that registers that id again uses it until a person enables it.
// It answers 204 and audits fleet.forget-machine.
func forgetMachine(r *http.Request, pool *pgxpool.Pool) (any, error) {
	c := auth.CallerOf(r.Context())
	if reason := auth.WouldRefuse("person", c, r.Header.Get(auth.RequestHeader) == "1", true, r.Method); reason != "" {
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
		disabled, err := tx.Exec(ctx, `UPDATE ai_credentials SET status = 'disabled', cooldown_until = NULL,
			updated_at = now() WHERE `+fleetLogin+` AND status <> 'disabled'
			AND id IN (SELECT credential_id FROM fleet_login_machines WHERE machine_id = $1)`, machine)
		if err != nil {
			return err
		}
		if disabled.RowsAffected() > 0 {
			if err := evict(ctx, tx); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `DELETE FROM fleet_machines WHERE id = $1`, machine); err != nil {
			return err
		}
		return forgetAudit(ctx, tx, c.Principal, fmt.Sprintf("machine %s (%s) forgotten: %d lease(s) released, "+
			"%d bound login(s) disabled", short(machine), hostname, released.RowsAffected(), disabled.RowsAffected()))
	})
	if err != nil {
		return nil, err
	}
	return &crud.Reply{Status: http.StatusNoContent}, nil
}

func forgetAudit(ctx context.Context, tx pgx.Tx, principal, detail string) error {
	if runes := []rune(detail); len(runes) > detailMax {
		detail = string(runes[:detailMax])
	}
	_, err := tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
		principal_label, outcome, detail, started_at, finished_at)
		VALUES ('credential', 'fleet.forget-machine', 'http', 'person', $1, $1, 'ok', $2, now(), now())`,
		principal, detail)
	return err
}
