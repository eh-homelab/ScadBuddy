package fleet

// The login rotator's routes (spec 2026-11-26-fleet-session-registry-and-rotator-design §6.2,
// #7984), under /api/v1/internal/crud/fleet-rotator, for caller fleet-rotator and a person's
// `fleet` access token, as the registry's writes. Each names the caller's machine, which must be
// registered to the caller's token or proof (403 machine-of-another-proof): a caller acts only
// for its own machine, and a revealed login goes only to the machine that leased it. Each lease,
// reveal, write-back, release and rotation writes a fleet_credential_audit row in its
// transaction. No route publishes on the event log, so none takes its lock.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/seal"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/secrets"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/wire"
)

const (
	// loginBodyMax bounds a write-back: a claudeAiOauth object is under 4 KiB.
	loginBodyMax = 64 << 10
	reasonMax    = 2000
)

// credentialPattern is a credential's id as the pool makes one (a UUID) or any id up to 64
// characters with no control character, as the pool's own routes take it.
var credentialPattern = regexp.MustCompile(`^[^\x00-\x1f\x7f]{1,64}$`)

// RotatorRoutes are caller fleet-rotator's lease, event and rotation routes. They open and seal
// logins, so they need the KEK.
func RotatorRoutes(pool *pgxpool.Pool, keys *seal.Keys) []crud.Route {
	l := &leases{pool: pool, store: &secrets.Store{Pool: pool, Keys: keys}}
	created := func(rt crud.Route) crud.Route { rt.Status = http.StatusCreated; return rt }
	return []crud.Route{
		{Method: "POST", Path: "/leases", Handle: l.lease, MaxBody: smallBodyMax},
		{Method: "PUT", Path: "/leases/{credential}", Handle: l.writeBack, MaxBody: loginBodyMax},
		{Method: "DELETE", Path: "/leases/{credential}", Handle: l.release},
		{Method: "POST", Path: "/events", Handle: l.event, MaxBody: registryBodyMax},
		created(crud.Route{Method: "POST", Path: "/rotations", Handle: l.rotate, MaxBody: registryBodyMax}),
		{Method: "PUT", Path: "/rotations/{id}", Handle: l.check, MaxBody: registryBodyMax},
	}
}

type leases struct {
	pool  *pgxpool.Pool
	store *secrets.Store
}

// bind is nil when own owns the registered machine id: its rows are the caller's to act for.
func bind(ctx context.Context, tx pgx.Tx, own owner, id string) error {
	var row owner
	err := tx.QueryRow(ctx, `SELECT proof_name, token_id FROM fleet_machines WHERE id = $1 FOR KEY SHARE`,
		id).Scan(&row.proof, &row.token)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpx.WithReason(http.StatusNotFound, "no fleet machine has that id: register it first", "unknown-machine")
	}
	if err != nil {
		return err
	}
	if !same(row.proof, own.proof) || !same(row.token, own.token) {
		return anotherProof()
	}
	return nil
}

// entry is one audit row. Its detail never holds a secret.
type entry struct {
	action, outcome, detail string
	credential, rotation    *string
	epoch                   *int64
}

func audit(ctx context.Context, tx pgx.Tx, own owner, machine string, e entry) error {
	if runes := []rune(e.detail); len(runes) > reasonMax {
		e.detail = string(runes[:reasonMax])
	}
	_, err := tx.Exec(ctx, `INSERT INTO fleet_credential_audit (machine_id, token_id, proof_name, action,
			credential_id, rotation_id, lease_epoch, outcome, detail)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
		machine, own.token, own.proof, e.action, e.credential, e.rotation, e.epoch, e.outcome, e.detail)
	return err
}

// leaseAnswer is a lease's answer. Login is the claudeAiOauth object, only in this answer to
// the leasing machine; RecoversAt is set when no login is usable.
type leaseAnswer struct {
	Credential *secrets.Login  `json:"credential"`
	Login      json.RawMessage `json:"login"`
	RecoversAt *crud.Time      `json:"recovers_at"`
}

// lease leases the best usable fleet login to the caller's machine and reveals it, or answers
// when one recovers.
func (l *leases) lease(r *http.Request, _ crud.Params) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "machine_id")
	if err != nil {
		return nil, err
	}
	machine := b.Match("machine_id", 64, 64, machinePattern)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	out := leaseAnswer{}
	var sealErr error
	err = pgx.BeginFunc(ctx, l.pool, func(tx pgx.Tx) error {
		if err := bind(ctx, tx, own, machine); err != nil {
			return err
		}
		got, err := l.store.LeaseLogin(ctx, tx, machine)
		if err != nil {
			return err
		}
		switch {
		case got.Sealed != nil:
			sealErr = got.Sealed
			return audit(ctx, tx, own, machine, entry{action: "reveal", outcome: "error",
				credential: &got.Took.ID, detail: "the login did not open; no lease was taken"})
		case got.Lease == nil:
			out.RecoversAt = crud.TimeOf(got.RecoversAt)
			detail := "no fleet login is usable"
			if got.RecoversAt != nil {
				detail += "; one recovers at " + got.RecoversAt.UTC().Format(time.RFC3339)
			}
			return audit(ctx, tx, own, machine, entry{action: "lease", outcome: "refused", detail: detail})
		}
		c := got.Lease.Login
		detail := fmt.Sprintf("leased at epoch %d", c.LeaseEpoch)
		if got.Previous != nil && *got.Previous != machine {
			detail += " from machine " + *got.Previous + ", not seen for " + secrets.LeaseLive
		}
		if err := audit(ctx, tx, own, machine, entry{action: "lease", outcome: "ok", credential: &c.ID,
			epoch: &c.LeaseEpoch, detail: detail}); err != nil {
			return err
		}
		if err := audit(ctx, tx, own, machine, entry{action: "reveal", outcome: "ok", credential: &c.ID,
			epoch: &c.LeaseEpoch, detail: "revealed to the leasing machine"}); err != nil {
			return err
		}
		out.Credential, out.Login = &c, got.Lease.Secret
		return nil
	})
	if err != nil {
		return nil, err
	}
	if sealErr != nil {
		return nil, httpx.WithReason(http.StatusConflict, sealErr.Error(), "credential-sealed")
	}
	return out, nil
}

// writeBack seals the machine's refreshed login over the row it leased, at its lease epoch.
func (l *leases) writeBack(r *http.Request, p crud.Params) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	id, err := p.Match("credential", credentialPattern)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "machine_id", "lease_epoch", "login")
	if err != nil {
		return nil, err
	}
	machine := b.Match("machine_id", 64, 64, machinePattern)
	epoch := b.Int("lease_epoch", 0)
	login := b.RawObject("login")
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out *secrets.Login
	var refusal error
	err = pgx.BeginFunc(ctx, l.pool, func(tx pgx.Tx) error {
		if err := bind(ctx, tx, own, machine); err != nil {
			return err
		}
		written, err := l.store.WriteBack(ctx, tx, id, machine, epoch, string(login))
		var problem *httpx.Problem
		if errors.As(err, &problem) {
			// A refused write-back is recorded: a stale holder is worth seeing.
			refusal = err
			return audit(ctx, tx, own, machine, entry{action: "write_back", outcome: "refused",
				credential: &id, epoch: &epoch, detail: problem.Detail})
		}
		if err != nil {
			return err
		}
		out = written
		return audit(ctx, tx, own, machine, entry{action: "write_back", outcome: "ok", credential: &id,
			epoch: &epoch, detail: "the refreshed login was sealed over the row"})
	})
	if err != nil {
		return nil, err
	}
	if refusal != nil {
		return nil, refusal
	}
	return map[string]any{"credential": out}, nil
}

// release ends the machine's lease on a login: ?machine_id=, and ?lease_epoch= to end only that
// lease. It is idempotent: a lease the machine does not hold answers released false.
func (l *leases) release(r *http.Request, p crud.Params) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	id, err := p.Match("credential", credentialPattern)
	if err != nil {
		return nil, err
	}
	machine, err := crud.QueryMatch(r, "machine_id", machinePattern)
	if err != nil {
		return nil, err
	}
	var epoch *int64
	if v, given, err := crud.QueryInt(r, "lease_epoch", 0, 1<<62); err != nil {
		return nil, err
	} else if given {
		epoch = &v
	}
	ctx := r.Context()
	var out *secrets.Login
	err = pgx.BeginFunc(ctx, l.pool, func(tx pgx.Tx) error {
		if err := bind(ctx, tx, own, machine); err != nil {
			return err
		}
		if out, err = secrets.Release(ctx, tx, id, machine, epoch); err != nil || out == nil {
			return err
		}
		return audit(ctx, tx, own, machine, entry{action: "release", outcome: "ok", credential: &id,
			epoch: &out.LeaseEpoch, detail: "released"})
	})
	if err != nil {
		return nil, err
	}
	return map[string]any{"released": out != nil, "credential": out}, nil
}

// eventAnswer is a report's answer: whether its entry was reported before, and each row's
// health change (none for a duplicate).
type eventAnswer struct {
	Duplicate     bool             `json:"duplicate"`
	CooldownUntil *crud.Time       `json:"cooldown_until"`
	Credentials   []secrets.Change `json:"credentials"`
}

// event records what a session's transcript said of the login the machine holds (§6.4), once
// per transcript entry, with the agent's health-write rules.
func (l *leases) event(r *http.Request, _ crud.Params) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "machine_id", "credential_id", "entry_uuid", "session_id", "transcript_path",
		"kind", "category", "reason", "resets_at", "reset_source", "occurred_at")
	if err != nil {
		return nil, err
	}
	machine := b.Match("machine_id", 64, 64, machinePattern)
	credential := b.Match("credential_id", 1, 64, credentialPattern)
	entryUUID := b.UUID("entry_uuid")
	session := b.UUID("session_id")
	transcript := b.OptText("transcript_path", 1, pathMax, absolutePattern)
	kind := b.Choice("kind", secrets.EventRateLimit, secrets.EventPermanent, secrets.EventTransient,
		secrets.EventRecovered)
	category := b.OptText("category", 1, 100, plainPattern)
	reason := b.OptText("reason", 1, reasonMax, nil)
	resets := b.Datetime("resets_at", true)
	source := b.OptChoice("reset_source", "epoch", "text", "default")
	occurred := b.Datetime("occurred_at", true)
	if kind == secrets.EventRateLimit {
		switch {
		case source == nil:
			b.Fail([]string{"reset_source"}, "a rate_limit names where its reset came from")
		case *source == "default" && resets != nil:
			b.Fail([]string{"resets_at"}, "a default reset has no time")
		case *source != "default" && resets == nil:
			b.Fail([]string{"resets_at"}, "an epoch or text reset needs resets_at")
		}
	} else if source != nil || resets != nil {
		b.Fail([]string{"reset_source"}, "only a rate_limit has a reset")
	}
	if kind != secrets.EventRecovered && reason == nil {
		b.Fail([]string{"reason"}, "a "+kind+" event needs a reason")
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	text := ""
	if reason != nil {
		text = *reason
	}
	ctx := r.Context()
	out := eventAnswer{Credentials: []secrets.Change{}}
	err = pgx.BeginFunc(ctx, l.pool, func(tx pgx.Tx) error {
		if err := bind(ctx, tx, own, machine); err != nil {
			return err
		}
		held, err := secrets.HeldBy(ctx, tx, credential, machine)
		if err != nil {
			return err
		}
		if held == nil {
			return secrets.NotLeased()
		}
		tag, err := tx.Exec(ctx, `INSERT INTO fleet_credential_events (entry_uuid, machine_id, credential_id,
				session_id, transcript_path, kind, category, reason, resets_at, reset_source, occurred_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, $10, $11::timestamptz)
			ON CONFLICT (entry_uuid) DO NOTHING`,
			entryUUID, machine, credential, session, transcript, kind, category, text, resets, source, occurred)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			out.Duplicate = true
			return nil
		}
		changes, until, err := secrets.LoginEvent(ctx, tx, credential, kind, text, resets)
		if err != nil {
			return err
		}
		out.Credentials, out.CooldownUntil = changes, crud.TimeOf(until)
		if until != nil {
			_, err = tx.Exec(ctx, `UPDATE fleet_credential_events SET cooldown_until = $2 WHERE entry_uuid = $1`,
				entryUUID, until)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// The results of a rotation's check (§6.7).
var checkResults = []string{"pending", "passed", "failed", "no-answer", "unreachable"}

type rotation struct {
	ID               string          `json:"id"`
	MachineID        string          `json:"machine_id"`
	ConfigDir        string          `json:"config_dir"`
	FromCredentialID *string         `json:"from_credential_id"`
	ToCredentialID   string          `json:"to_credential_id"`
	Reason           string          `json:"reason"`
	RotatedAt        wire.Time       `json:"rotated_at"`
	Sessions         json.RawMessage `json:"sessions"`
	VerifiedAt       *wire.Time      `json:"verified_at"`
	CreatedAt        wire.Time       `json:"created_at"`
	UpdatedAt        wire.Time       `json:"updated_at"`
}

const rotationColumns = `id::text, machine_id, config_dir, from_credential_id, to_credential_id, reason,
	rotated_at, sessions, verified_at, created_at, updated_at`

func (o *rotation) targets() []any {
	return []any{&o.ID, &o.MachineID, &o.ConfigDir, &o.FromCredentialID, &o.ToCredentialID, &o.Reason,
		&o.RotatedAt, &o.Sessions, &o.VerifiedAt, &o.CreatedAt, &o.UpdatedAt}
}

// rotate records a rotation of a config dir's login (§6.6 step 7): to the login the machine
// holds now.
func (l *leases) rotate(r *http.Request, _ crud.Params) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "machine_id", "config_dir", "from_credential_id", "to_credential_id",
		"reason", "rotated_at")
	if err != nil {
		return nil, err
	}
	machine := b.Match("machine_id", 64, 64, machinePattern)
	configDir := b.Match("config_dir", 1, pathMax, absolutePattern)
	from := b.OptText("from_credential_id", 1, 64, credentialPattern)
	to := b.Match("to_credential_id", 1, 64, credentialPattern)
	reason := b.Match("reason", 1, reasonMax, plainPattern)
	rotatedAt := b.Datetime("rotated_at", true)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out rotation
	err = pgx.BeginFunc(ctx, l.pool, func(tx pgx.Tx) error {
		if err := bind(ctx, tx, own, machine); err != nil {
			return err
		}
		held, err := secrets.HeldBy(ctx, tx, to, machine)
		if err != nil {
			return err
		}
		if held == nil {
			return secrets.NotLeased()
		}
		if err := tx.QueryRow(ctx, `INSERT INTO fleet_rotations (machine_id, config_dir, from_credential_id,
				to_credential_id, reason, rotated_at)
			VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, now()))
			RETURNING `+rotationColumns, machine, configDir, from, to, reason, rotatedAt).Scan(out.targets()...); err != nil {
			return err
		}
		detail := "rotated " + configDir + " to " + to
		if from != nil {
			detail += " from " + *from
		}
		return audit(ctx, tx, own, machine, entry{action: "rotation", outcome: "ok", credential: &to,
			rotation: &out.ID, epoch: &held.LeaseEpoch, detail: detail})
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// check writes a rotation's check (§6.7): each told session's result, the whole list. The
// rotation is verified, at the first write where a session passed.
func (l *leases) check(r *http.Request, p crud.Params) (any, error) {
	own, err := ownerOf(r)
	if err != nil {
		return nil, err
	}
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "sessions")
	if err != nil {
		return nil, err
	}
	type result struct {
		SessionID string  `json:"session_id"`
		Result    string  `json:"result"`
		Detail    *string `json:"detail"`
	}
	results := []result{}
	passed := false
	for _, n := range b.Objects("sessions", false, 500, "session_id", "result", "detail") {
		one := result{SessionID: n.UUID("session_id"), Result: n.Choice("result", checkResults...),
			Detail: n.OptText("detail", 1, reasonMax, nil)}
		n.Done()
		passed = passed || one.Result == "passed"
		results = append(results, one)
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	sessions, err := json.Marshal(results)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out rotation
	err = pgx.BeginFunc(ctx, l.pool, func(tx pgx.Tx) error {
		var machine string
		err := tx.QueryRow(ctx, `SELECT machine_id FROM fleet_rotations WHERE id = $1 FOR UPDATE`, id).Scan(&machine)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusNotFound, "no rotation has that id", "unknown-rotation")
		}
		if err != nil {
			return err
		}
		if err := bind(ctx, tx, own, machine); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `UPDATE fleet_rotations SET sessions = $2::jsonb,
				verified_at = CASE WHEN verified_at IS NULL AND $3 THEN now() ELSE verified_at END,
				updated_at = now()
			WHERE id = $1 RETURNING `+rotationColumns, id, string(sessions), passed).Scan(out.targets()...); err != nil {
			return err
		}
		return audit(ctx, tx, own, machine, entry{action: "rotation_check", outcome: "ok",
			credential: &out.ToCredentialID, rotation: &out.ID,
			detail: fmt.Sprintf("%d session(s), verified %t", len(results), out.VerifiedAt != nil)})
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
