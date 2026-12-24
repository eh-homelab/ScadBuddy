package secrets

// The fleet's logins (#7984; spec 2026-11-26-fleet-session-registry-and-rotator-design §6.2):
// caller fleet-rotator's lease, event and rotation routes, and a person's route that adds a
// fleet login. A lease reveals a claude_login's secret to the machine that holds it, and a
// shared use (a lease is optional: owner, 2026-11-28) to each machine that uses it; that answer
// is the only one of these routes that carries a secret. The agent's routes never see a fleet
// row (agentsOwn), and these routes see nothing but fleet rows.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// FleetLoginsArea names the lease, event and rotation routes and the person route.
const FleetLoginsArea = "fleet-logins"

const (
	rotatorBodyMax = 64 << 10
	// rotationSessionsMax is the most sessions one rotation's check names.
	rotationSessionsMax = 500
)

var (
	// plainText is a text with no control character (C0, DEL or C1).
	plainText = regexp.MustCompile(`^[^\x00-\x1f\x7f\x{80}-\x{9f}]+$`)
	// absolutePath is an absolute path with no control character.
	absolutePath = regexp.MustCompile(`^/[^\x00-\x1f\x7f\x{80}-\x{9f}]*$`)
	// sha256Hex is a SHA-256 in lower-case hex: what a caller sends of a refresh token, never
	// the token.
	sha256Hex = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// fleetLogin is a row the rotator may lease: a claude_login the fleet uses.
const fleetLogin = "kind = 'claude_login' AND scope IN ('fleet', 'both')"

// sameOrg is a login (alias s) of the account and organization of the row (alias c): a usage
// limit is the subscription's, and each organization of an account has its own (a Team seat and
// a personal Max plan of one person). Logins that name no organization are one group.
const sameOrg = `s.kind = 'claude_login' AND s.account_uuid = c.account_uuid
	AND s.organization_uuid IS NOT DISTINCT FROM c.organization_uuid`

// accountCooling is a cooldown of any login of the row's account and organization (alias c): a
// usage limit is theirs, so every login of them waits (#7995 §6.1).
const accountCooling = `EXISTS (SELECT 1 FROM ai_credentials s WHERE ` + sameOrg + `
	AND s.status = 'cooling_down' AND s.cooldown_until > now())`

// sameLogin tells whether a login of account acct and organization org may go into a row of
// account rowAcct and organization rowOrg: a login's identity is its account and its
// organization, never its email. Accounts and organizations compare without case. A login that
// names no organization never goes into a row that names one (fail closed). A row that names no
// organization (one added before logins named it) takes a login of its account, and the
// write-back records the login's organization on it.
func sameLogin(rowAcct, rowOrg, acct, org *string) bool {
	if rowAcct == nil || acct == nil || !strings.EqualFold(*rowAcct, *acct) {
		return false
	}
	return rowOrg == nil || (org != nil && strings.EqualFold(*rowOrg, *org))
}

// RotatorRoutes are caller fleet-rotator's lease, event and rotation routes, under
// /api/v1/internal/crud/fleet-rotator. main mounts them for the service credential and for a
// fleet access token (crud.Router.AddForToken). Each names the caller's machine, which the
// caller's token or proof must own (fleet.OwnMachine).
func RotatorRoutes(pool *pgxpool.Pool, keys *seal.Keys) []crud.Route {
	s := &Store{Pool: pool, Keys: keys}
	return []crud.Route{
		{Method: "POST", Path: "/leases", Handle: s.lease, MaxBody: rotatorBodyMax},
		{Method: "PUT", Path: "/leases/{credential}", Handle: s.writeBack, MaxBody: rotatorBodyMax},
		{Method: "DELETE", Path: "/leases/{credential}", Handle: s.release},
		{Method: "POST", Path: "/leases/{credential}/renew", Handle: s.renew, MaxBody: rotatorBodyMax},
		{Method: "POST", Path: "/events", Handle: s.fleetEvent, MaxBody: rotatorBodyMax},
		{Method: "POST", Path: "/rotations", Handle: s.createRotation, MaxBody: rotatorBodyMax, Status: 201},
		{Method: "PUT", Path: "/rotations/{id}", Handle: s.putRotation, MaxBody: rotatorBodyMax},
		{Method: "POST", Path: "/machines/{machine_id}/logins", Handle: s.capture, MaxBody: rotatorBodyMax},
		{Method: "POST", Path: "/machines/{machine_id}/login-choice", Handle: s.choiceRan, MaxBody: rotatorBodyMax},
	}
}

// mineOnly is a fleet login (alias c) that no machine but the one the SQL parameter param names
// is bound to (#9063): a login fleetd captured is bound to its machine (fleet_login_machines),
// and a login a person adds is bound to none, so every machine may use it.
func mineOnly(param string) string {
	return `NOT EXISTS (SELECT 1 FROM fleet_login_machines b WHERE b.credential_id = c.id AND b.machine_id <> ` +
		param + `)`
}

// oneOf is a login (alias c) of the text array in the SQL parameter param, or any login when that is
// null: the logins a person locked the machine to (#11548).
func oneOf(param string) string {
	return `(` + param + `::text[] IS NULL OR c.id = ANY(` + param + `::text[]))`
}

// refuseBound is 403 machine-bound when the login id is bound to a machine other than machine:
// only its own machine leases, shares, writes back, renews, releases or records an event on it.
func refuseBound(ctx context.Context, tx pgx.Tx, id, machine string) error {
	var bound bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_login_machines
		WHERE credential_id = $1 AND machine_id <> $2)`, id, machine).Scan(&bound); err != nil {
		return err
	}
	if bound {
		return httpx.WithReason(http.StatusForbidden,
			"that login is bound to another machine: only that machine uses it", "machine-bound")
	}
	return nil
}

// FleetLoginRoutes is the person's route that adds a fleet login: POST /api/v1/fleet/logins.
func FleetLoginRoutes(pool *pgxpool.Pool, keys *seal.Keys) []auth.Public {
	s := &Store{Pool: pool, Keys: keys}
	return []auth.Public{{
		Pattern: "POST /api/v1/fleet/logins",
		Route:   auth.Route{Class: "person", Template: "/api/v1/fleet/logins", PersonAlso: true},
		Handler: crud.Serve(s.addFleetLogin, rotatorBodyMax),
	}}
}

// fleetAudit writes one ai_audit row of kind credential for the request's machine credential.
func fleetAudit(ctx context.Context, tx pgx.Tx, r *http.Request, action, outcome, detail string) error {
	kind, id, label := fleet.Principal(r)
	if runes := []rune(detail); len(runes) > detailMax {
		detail = string(runes[:detailMax])
	}
	_, err := tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
		principal_label, outcome, detail, started_at, finished_at)
		VALUES ('credential', $1, 'http', $2, $3, $4, $5, $6, now(), now())`,
		action, kind, id, label, outcome, detail)
	return err
}

// short is a machine id's first 12 characters, enough to name it in an audit row.
func short(machine string) string { return machine[:12] }

func readMachine(b *crud.Body) string { return b.Match("machine_id", 64, 64, fleet.MachinePattern) }

// leased is an exclusive lease's answer: the row, the lease's epoch and the claudeAiOauth login.
type leased struct {
	Credential stored          `json:"credential"`
	LeaseEpoch int64           `json:"lease_epoch"`
	Login      json.RawMessage `json:"login"`
}

// sharedUse is a shared use's answer: the row, its epoch (the one events are keyed by) and the
// row's current claudeAiOauth login. It has no lease epoch: a shared use is no lease.
type sharedUse struct {
	Credential stored          `json:"credential"`
	Epoch      int             `json:"epoch"`
	Login      json.RawMessage `json:"login"`
}

// leaseTTL is how long a lease lasts unless its machine renews it or writes the login back
// (each moves the end to now + leaseTTL). The spec gives no length (§6.6); fleetd writes back
// after every refresh and renews more often than this, so only an abandoned lease ends.
const leaseTTL = "24 hours"

// leaseFree is a row no machine holds now: never leased, released, or its lease ended.
const leaseFree = "(leased_to IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= now())"

// useLive is a shared use (alias u) that has not ended: its machine sent a registry PUT
// (fleet_machines.last_seen; fleetd sends one every 5 minutes) or made a call on the use in the
// last 15 minutes.
const useLive = `GREATEST(u.last_seen, (SELECT m.last_seen FROM fleet_machines m WHERE m.id = u.machine_id))
	> now() - interval '15 minutes'`

// usedNow is a live shared use of the row (alias c) by any machine.
const usedNow = `EXISTS (SELECT 1 FROM fleet_login_uses u WHERE u.credential_id = c.id AND ` + useLive + `)`

// recoversAt is when the row (alias c) and its account's logins of its organization are no
// longer cooling down, or NULL.
const recoversAt = `GREATEST(
	CASE WHEN c.status = 'cooling_down' AND c.cooldown_until > now() THEN c.cooldown_until END,
	(SELECT max(s.cooldown_until) FROM ai_credentials s WHERE ` + sameOrg + `
	 AND s.status = 'cooling_down' AND s.cooldown_until > now()))`

// opens is a fleet login (alias c) that is not disabled and is sealed under the current KEK ($1; $2 is
// seal.V1), at its usage limit or not: what a person may choose for a machine (#11623).
const opens = fleetLogin + ` AND status <> 'disabled' AND kek_id = $1 AND get_byte(secret_sealed, 0) <> $2`

// usable is a fleet login (alias c) core may pick for a machine now: it opens, and neither it nor a
// login of its account and organization is cooling down.
const usable = opens + ` AND NOT (status = 'cooling_down' AND cooldown_until > now())
	AND NOT ` + accountCooling

// holders is how many config dirs hold the row (alias c) now: its lease and its live uses.
const holders = `((CASE WHEN ` + leaseFree + ` THEN 0 ELSE 1 END) +
	(SELECT count(*) FROM fleet_login_uses u WHERE u.credential_id = c.id AND ` + useLive + `))`

// leaseLockClass is the first key of the advisory lock a lease takes on its (machine, dir); the
// two-key form keeps it apart from the one-key locks, such as the migrations'.
const leaseLockClass int32 = 7984

// holding is what a config dir holds: an exclusive lease (epoch set) or a shared use (nil).
type holding struct {
	id    string
	epoch *int64
	at    time.Time
}

// names is whether h is the holding a rotation's replacing names: a lease at its epoch, or a
// shared use when replacing gives no epoch.
func (h holding) names(id string, epoch *int64) bool {
	if h.id != id || (h.epoch == nil) != (epoch == nil) {
		return false
	}
	return h.epoch == nil || *h.epoch == *epoch
}

// lease answers what a machine's config dir uses, and reveals its login (owner, 2026-11-28:
// "login is shared across machines. we try to lease, but we fall back to a working one. a lease
// should be optional"). A config dir holds one thing: asked again, the route answers it, with
// the row's current login (another machine may have refreshed a shared login since). A rotation
// names what it replaces (`replacing`: a lease at its epoch, or a shared use with no epoch; else
// 409 lease-stale); while that is still held the dir may hold a second, its successor, and asked
// again the route answers that one. Otherwise, by priority among the usable fleet logins (not
// disabled, not cooling down, no login of its account cooling down, sealed under the current
// KEK): a free one (held by no machine, an ended lease is free, and in no live shared use) is
// leased to the dir; else the dir shares the one fewest other dirs hold, with no lease (mode
// shared, a fleet_login_uses row). With none it answers recovers_at, the soonest one is usable
// again, or null when none recovers on its own. With holds_sha256 (an adoption: the dir already
// holds a login, and this is the SHA-256 of its refresh token), see adopt: it never reveals.
//
// A held row that is disabled or cooling down is answered withheld (#8751): withheld true, no
// login, and its recovers_at. A withheld answer takes nothing new: it names a holding the dir
// already had, or, for an adoption, the one it took (the dir uses that login already). With
// holding_only the route answers only what the dir holds and takes nothing new: a dir that
// holds nothing is 409 holds-nothing.
//
// With chosen the dir takes that login and no other (pickChosen): it must be the one a person chose
// for the machine and that waits for its fleetd (#11537), else 409 not-chosen. A machine a person
// locked (#11538) takes no other login: a rotation, and a dir that holds nothing, are answered
// locked true with none, and the recovers_at of the login the rotation would replace. One locked to
// a set of logins (#11548) takes one of the set, and is answered locked true when none of them is
// usable. An adoption, a read of what the dir holds, and a chosen login pass the lock.
func (s *Store) lease(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "machine_id", "config_dir", "replacing", "holds_sha256", "holding_only", "chosen")
	if err != nil {
		return nil, err
	}
	machine := readMachine(b)
	dir := b.Match("config_dir", 1, 4096, absolutePath)
	var replacing *holding
	if n := b.Object("replacing", "credential_id", "lease_epoch"); n != nil {
		replacing = &holding{id: n.Text("credential_id", 1, credentialIDMax), epoch: n.OptInt("lease_epoch", 0)}
		n.Done()
	}
	holds := b.OptText("holds_sha256", 64, 64, sha256Hex)
	if holds != nil && replacing != nil {
		b.Fail([]string{"holds_sha256"}, "an adoption (holds_sha256) replaces nothing")
	}
	holdingOnly := b.Bool("holding_only", false)
	if holdingOnly && (holds != nil || replacing != nil) {
		b.Fail([]string{"holding_only"}, "holding_only takes nothing: it adopts or replaces nothing")
	}
	chosen := b.OptText("chosen", 1, credentialIDMax, nil)
	if chosen != nil && (holds != nil || holdingOnly || (replacing != nil && replacing.id == *chosen)) {
		b.Fail([]string{"chosen"}, "chosen takes a login that the dir does not hold: it adopts or reads none, and does not replace itself")
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx, kek := r.Context(), s.Keys.Current
	out := struct {
		Mode       *string    `json:"mode"`
		Lease      *leased    `json:"lease"`
		Shared     *sharedUse `json:"shared"`
		RecoversAt *string    `json:"recovers_at"`
		Withheld   bool       `json:"withheld"`
		Locked     bool       `json:"locked"`
	}{}
	var sealErr error
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := fleet.OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		// One answer for a (machine, dir) at a time: the live reads below lock only what exists
		// and the free pick skips locked rows, so two at once would each take a login.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1, hashtext($2 || $3))`,
			leaseLockClass, machine, dir); err != nil {
			return err
		}
		locked, only, choice, err := personsSay(ctx, tx, machine)
		if err != nil {
			return err
		}
		if chosen != nil && (choice == nil || *choice != *chosen) {
			return httpx.WithReason(http.StatusConflict,
				"no person chose that login for the machine, or its fleetd has moved it there already", "not-chosen")
		}
		held, err := holdings(ctx, tx, machine, dir)
		if err != nil {
			return err
		}
		others, skip := held, []string{}
		if replacing != nil {
			others, skip = nil, []string{replacing.id}
			found := false
			for _, h := range held {
				if h.names(replacing.id, replacing.epoch) {
					found = true
				} else {
					others = append(others, h)
				}
			}
			if !found {
				return leaseStale()
			}
		}
		if holds != nil {
			mode, got, err := adopt(ctx, tx, r, kek, machine, dir, *holds, held)
			if err != nil {
				return err
			}
			now, err := first(ctx, tx, &got.ID)
			if err != nil {
				return err
			}
			unusable, at, err := withheld(ctx, tx, got.ID)
			if err != nil {
				return err
			}
			if unusable {
				out.Withheld, out.RecoversAt = true, iso(at)
			}
			out.Mode = &mode
			if mode == "lease" {
				out.Lease = &leased{Credential: now.stored(), LeaseEpoch: now.LeaseEpoch}
			} else {
				out.Shared = &sharedUse{Credential: now.stored(), Epoch: now.Epoch}
			}
			return nil
		}
		if locked && len(only) == 0 && chosen == nil && !holdingOnly && (replacing != nil || len(held) == 0) {
			out.Locked = true
			// A successor that core gave the dir before the lock, in an answer that never arrived:
			// fleetd rotates only once it released what it no longer uses, so no one has this one.
			for _, h := range others {
				if err := releaseUnheard(ctx, tx, r, machine, dir, h); err != nil {
					return err
				}
			}
			if replacing != nil {
				_, at, err := withheld(ctx, tx, replacing.id)
				if err != nil {
					return err
				}
				out.RecoversAt = iso(at)
			}
			return nil
		}
		if locked && len(only) > 0 && replacing != nil {
			// A successor from outside the set, given before the lock in an answer that never
			// arrived: release it, so the rotation takes one of the set.
			var inSet []holding
			for _, h := range others {
				if slices.Contains(only, h.id) {
					inSet = append(inSet, h)
				} else if err := releaseUnheard(ctx, tx, r, machine, dir, h); err != nil {
					return err
				}
			}
			others = inSet
		}
		var (
			got   *row
			isNew bool
			mode  = "lease"
		)
		if len(others) > 0 {
			// The dir's lease or use (or a rotation's successor) is held: answer it, reveal no other.
			h := others[len(others)-1]
			if got, err = sealedRow(ctx, tx, h.id); err != nil {
				return err
			}
			if h.epoch == nil {
				mode = "shared"
			}
			// A held row that is disabled or cooling down is answered with no login, since the
			// pick reveals no such row: an adoption may have taken it while it cooled (#8611).
			unusable, at, err := withheld(ctx, tx, got.ID)
			if err != nil {
				return err
			}
			if unusable {
				now, err := first(ctx, tx, &got.ID)
				if err != nil {
					return err
				}
				out.Mode, out.RecoversAt, out.Withheld = &mode, iso(at), true
				if mode == "lease" {
					out.Lease = &leased{Credential: now.stored(), LeaseEpoch: now.LeaseEpoch}
				} else {
					out.Shared = &sharedUse{Credential: now.stored(), Epoch: now.Epoch}
				}
				return nil
			}
		} else if holdingOnly {
			return httpx.WithReason(http.StatusConflict,
				"the config dir holds no lease or shared use, and holding_only takes none", "holds-nothing")
		} else if chosen != nil {
			if got, mode, err = pickChosen(ctx, tx, r, kek, *chosen, machine); err != nil {
				return err
			}
			isNew = true
		} else {
			if got, err = pick(ctx, tx, `SELECT `+columns+`, secret_sealed, dek_sealed FROM ai_credentials c
				WHERE `+usable+` AND `+leaseFree+` AND NOT `+usedNow+` AND c.id <> ALL($3::text[])
				AND `+mineOnly("$4")+` AND `+oneOf("$5")+`
				ORDER BY priority LIMIT 1 FOR UPDATE SKIP LOCKED`, kek.ID, seal.V1, skip, machine, only); err != nil {
				return err
			}
			if got == nil {
				// No login is free: share a working one. One no machine leases comes first, since a
				// shared use writes back only to a row with no live lease (leased-elsewhere); then
				// by priority, then the one fewest other dirs hold. FOR SHARE waits for a lease
				// being taken of it now, and keeps a free pick from leasing it.
				mode = "shared"
				if got, err = pick(ctx, tx, `SELECT `+columns+`, secret_sealed, dek_sealed FROM ai_credentials c
					WHERE `+usable+` AND c.id <> ALL($3::text[]) AND `+mineOnly("$4")+` AND `+oneOf("$5")+`
					ORDER BY (CASE WHEN `+leaseFree+` THEN 0 ELSE 1 END), priority, `+holders+`, id
					LIMIT 1 FOR SHARE`, kek.ID, seal.V1, skip, machine, only); err != nil {
					return err
				}
			}
			if got == nil {
				var at *time.Time
				if err := tx.QueryRow(ctx, `SELECT min(`+recoversAt+`)
					FROM ai_credentials c WHERE `+fleetLogin+` AND status <> 'disabled'
					AND kek_id = $1 AND get_byte(secret_sealed, 0) <> $2 AND `+mineOnly("$3")+` AND `+oneOf("$4"),
					kek.ID, seal.V1, machine, only).Scan(&at); err != nil {
					return err
				}
				out.RecoversAt, out.Locked = iso(at), locked
				return fleetAudit(ctx, tx, r, "fleet.lease", "refused",
					"no usable Claude login for machine "+short(machine))
			}
			isNew = true
		}
		reveal := "fleet.reveal"
		if mode == "shared" {
			reveal = "fleet.reveal-shared"
		}
		o, err := open(kek, got)
		if err != nil {
			sealErr = err
			return fleetAudit(ctx, tx, r, reveal, "error", got.label()+" did not open")
		}
		if isNew && mode == "lease" {
			if _, err := tx.Exec(ctx, `UPDATE ai_credentials SET leased_to = $2, leased_at = now(),
				lease_dir = $3, lease_expires_at = now() + interval '`+leaseTTL+`',
				lease_epoch = lease_epoch + 1 WHERE id = $1`, got.ID, machine, dir); err != nil {
				return err
			}
		}
		if mode == "shared" {
			// A new use, or the dir's use asked again: either way it is seen now.
			if _, err := tx.Exec(ctx, `INSERT INTO fleet_login_uses (machine_id, config_dir, credential_id)
				VALUES ($1, $2, $3) ON CONFLICT (machine_id, config_dir, credential_id)
				DO UPDATE SET last_seen = now()`, machine, dir, got.ID); err != nil {
				return err
			}
		}
		now, err := first(ctx, tx, &got.ID)
		if err != nil {
			return err
		}
		out.Mode = &mode
		if mode == "lease" {
			out.Lease = &leased{Credential: now.stored(), LeaseEpoch: now.LeaseEpoch, Login: json.RawMessage(o.Secret)}
		} else {
			out.Shared = &sharedUse{Credential: now.stored(), Epoch: now.Epoch, Login: json.RawMessage(o.Secret)}
		}
		if isNew {
			detail := fmt.Sprintf("%s leased to machine %s (lease %d)", got.label(), short(machine), now.LeaseEpoch)
			if mode == "shared" {
				detail = fmt.Sprintf("%s shared with machine %s: no login was free to lease", got.label(), short(machine))
			}
			if chosen != nil {
				detail = fmt.Sprintf("%s to machine %s (%s): a person chose it", got.label(), short(machine), mode)
			}
			if err := fleetAudit(ctx, tx, r, "fleet.lease", "ok", detail); err != nil {
				return err
			}
		}
		return fleetAudit(ctx, tx, r, reveal, "ok", got.label()+" to machine "+short(machine))
	})
	if err != nil {
		return nil, err
	}
	if sealErr != nil {
		return nil, httpx.WithReason(http.StatusConflict, sealErr.Error(), credentialSealed)
	}
	return out, nil
}

// releaseUnheard ends the lease or shared use h that machine's dir has and never heard of.
func releaseUnheard(ctx context.Context, tx pgx.Tx, r *http.Request, machine, dir string, h holding) error {
	var err error
	if h.epoch == nil {
		_, err = tx.Exec(ctx, `DELETE FROM fleet_login_uses WHERE machine_id = $1 AND config_dir = $2 AND credential_id = $3`,
			machine, dir, h.id)
	} else {
		_, err = tx.Exec(ctx, `UPDATE ai_credentials SET leased_to = NULL, leased_at = NULL,
			lease_dir = NULL, lease_expires_at = NULL, lease_epoch = lease_epoch + 1 WHERE id = $1`, h.id)
	}
	if err != nil {
		return err
	}
	now, err := first(ctx, tx, &h.id)
	if err != nil {
		return err
	}
	return fleetAudit(ctx, tx, r, "fleet.release", "ok", fmt.Sprintf(
		"%s: machine %s was locked before it heard of this login", now.label(), short(machine)))
}

// withheld is whether the row is answered with no login (disabled, cooling down, or a login of its
// account cooling down), and its recovers_at (nil when disabled or none).
func withheld(ctx context.Context, tx pgx.Tx, id string) (bool, *time.Time, error) {
	var (
		unusable bool
		at       *time.Time
	)
	err := tx.QueryRow(ctx, `SELECT NOT (status <> 'disabled'
			AND NOT (status = 'cooling_down' AND cooldown_until > now()) AND NOT `+accountCooling+`),
			CASE WHEN status <> 'disabled' THEN `+recoversAt+` END
		FROM ai_credentials c WHERE id = $1`, id).Scan(&unusable, &at)
	return unusable, at, err
}

// holdings are what a machine's config dir holds now, oldest first: its live leases and its live
// shared uses. The dir's ended uses are deleted on the way (the caller holds the dir's lock).
func holdings(ctx context.Context, tx pgx.Tx, machine, dir string) ([]holding, error) {
	leases, err := tx.Query(ctx, `SELECT id, lease_epoch, leased_at FROM ai_credentials
		WHERE `+fleetLogin+` AND leased_to = $1 AND lease_dir = $2 AND lease_expires_at > now()
		ORDER BY leased_at, id FOR UPDATE`, machine, dir)
	if err != nil {
		return nil, err
	}
	held, err := pgx.CollectRows(leases, func(row pgx.CollectableRow) (holding, error) {
		var (
			h     holding
			epoch int64
		)
		err := row.Scan(&h.id, &epoch, &h.at)
		h.epoch = &epoch
		return h, err
	})
	if err != nil {
		return nil, err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM fleet_login_uses u WHERE u.machine_id = $1 AND u.config_dir = $2
		AND NOT (`+useLive+`)`, machine, dir); err != nil {
		return nil, err
	}
	uses, err := tx.Query(ctx, `SELECT u.credential_id, u.since FROM fleet_login_uses u
		JOIN ai_credentials c ON c.id = u.credential_id AND c.kind = 'claude_login' AND c.scope IN ('fleet', 'both')
		WHERE u.machine_id = $1 AND u.config_dir = $2 ORDER BY u.since, u.credential_id`, machine, dir)
	if err != nil {
		return nil, err
	}
	shared, err := pgx.CollectRows(uses, func(row pgx.CollectableRow) (holding, error) {
		var h holding
		return h, row.Scan(&h.id, &h.at)
	})
	if err != nil {
		return nil, err
	}
	held = append(held, shared...)
	sort.SliceStable(held, func(i, j int) bool { return held[i].at.Before(held[j].at) })
	return held, nil
}

// adopt takes a fleet login for a dir that already holds one (owner's security rule, 2026-11-28:
// an adoption never reveals). holds is the SHA-256 of the refresh token the dir holds. Core opens
// each fleet login that is not disabled and takes the one whose stored refresh token has that
// hash: a lease when it is free, else a shared use. No match is 409 not-held. A dir that already
// holds a lease or use is answered that one. The caller answers no login.
func adopt(ctx context.Context, tx pgx.Tx, r *http.Request, kek *seal.KEK, machine, dir, holds string,
	held []holding) (string, *row, error) {
	if len(held) > 0 {
		h := held[len(held)-1]
		got, err := lockedLogin(ctx, tx, h.id)
		if h.epoch == nil {
			return "shared", got, err
		}
		return "lease", got, err
	}
	found, err := tx.Query(ctx, `SELECT `+columns+`, secret_sealed, dek_sealed FROM ai_credentials c
		WHERE `+fleetLogin+` AND status <> 'disabled' AND kek_id = $1 AND get_byte(secret_sealed, 0) <> $2
		AND `+mineOnly("$3")+`
		ORDER BY priority, id`, kek.ID, seal.V1, machine)
	if err != nil {
		return "", nil, err
	}
	rows, err := pgx.CollectRows(found, pgx.RowToStructByPos[row])
	if err != nil {
		return "", nil, err
	}
	var match *row
	for i := range rows {
		if o, err := open(kek, &rows[i]); err == nil && refreshSHA(o.Secret) == holds {
			match = &rows[i]
			break
		}
	}
	if match == nil {
		return "", nil, httpx.WithReason(http.StatusConflict,
			"no fleet login in the pool holds that refresh token: the dir's login is not the pool's", "not-held")
	}
	// Lock the row first, then read whether it is free in a second statement. Under READ
	// COMMITTED a FOR UPDATE that waited on a shared pick's FOR SHARE keeps its old snapshot in
	// its select list, so it would miss the use that pick just committed.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM ai_credentials WHERE id = $1 FOR UPDATE`, match.ID); err != nil {
		return "", nil, err
	}
	var free bool
	if err := tx.QueryRow(ctx, `SELECT `+leaseFree+` AND NOT `+usedNow+` FROM ai_credentials c
		WHERE c.id = $1`, match.ID).Scan(&free); err != nil {
		return "", nil, err
	}
	mode := "shared"
	if free {
		mode = "lease"
		if _, err := tx.Exec(ctx, `UPDATE ai_credentials SET leased_to = $2, leased_at = now(),
			lease_dir = $3, lease_expires_at = now() + interval '`+leaseTTL+`',
			lease_epoch = lease_epoch + 1 WHERE id = $1`, match.ID, machine, dir); err != nil {
			return "", nil, err
		}
	} else if _, err := tx.Exec(ctx, `INSERT INTO fleet_login_uses (machine_id, config_dir, credential_id)
		VALUES ($1, $2, $3) ON CONFLICT (machine_id, config_dir, credential_id) DO UPDATE SET last_seen = now()`,
		machine, dir, match.ID); err != nil {
		return "", nil, err
	}
	what := "a shared use"
	if free {
		what = "a lease"
	}
	return mode, match, fleetAudit(ctx, tx, r, "fleet.adopt", "ok",
		fmt.Sprintf("%s adopted by machine %s as %s, with no reveal", match.label(), short(machine), what))
}

// reasonOf is a problem's reason, for an audit row.
func reasonOf(err error) string {
	var p *httpx.Problem
	if errors.As(err, &p) {
		for _, f := range p.Extensions {
			if f.Key == "reason" {
				if s, ok := f.Value.(string); ok {
					return s
				}
			}
		}
	}
	return "refused"
}

// refreshSHA is the SHA-256, in hex, of a claudeAiOauth login's refresh token, or "".
func refreshSHA(secret string) string {
	var o struct {
		RefreshToken string `json:"refreshToken"`
	}
	if json.Unmarshal([]byte(secret), &o) != nil || o.RefreshToken == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(o.RefreshToken))
	return hex.EncodeToString(sum[:])
}

// pick is the one row sql finds, or nil.
func pick(ctx context.Context, tx pgx.Tx, sql string, args ...any) (*row, error) {
	found, err := tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	rows, err := pgx.CollectRows(found, pgx.RowToStructByPos[row])
	if err != nil || len(rows) == 0 {
		return nil, err
	}
	return &rows[0], nil
}

// sealedRow is a fleet login with its sealed bytes, locked by the caller's lease query.
func sealedRow(ctx context.Context, tx pgx.Tx, id string) (*row, error) {
	found, err := tx.Query(ctx, `SELECT `+columns+`, secret_sealed, dek_sealed FROM ai_credentials
		WHERE id = $1 AND `+fleetLogin, id)
	if err != nil {
		return nil, err
	}
	rows, err := pgx.CollectRows(found, pgx.RowToStructByPos[row])
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, unknownLogin()
	}
	return &rows[0], nil
}

func leaseStale() error {
	return httpx.WithReason(http.StatusConflict,
		"the machine does not hold that lease at that lease_epoch: lease again", "lease-stale")
}

func unknownLogin() error {
	return httpx.WithReason(http.StatusNotFound, "no fleet Claude login has that id", "unknown-credential")
}

// held locks a fleet login's row and answers it when machine holds a lease of it at epoch that
// has not ended; otherwise lease-stale.
func held(ctx context.Context, tx pgx.Tx, id, machine string, epoch int64) (*row, error) {
	found, err := tx.Query(ctx, `SELECT `+columns+`, NULL::bytea, NULL::bytea FROM ai_credentials
		WHERE id = $1 AND `+fleetLogin+` FOR UPDATE`, id)
	if err != nil {
		return nil, err
	}
	rows, err := pgx.CollectRows(found, pgx.RowToStructByPos[row])
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, unknownLogin()
	}
	if rows[0].LeasedTo == nil || *rows[0].LeasedTo != machine || rows[0].LeaseEpoch != epoch {
		return nil, leaseStale()
	}
	// A lease that ended stays ended: renewing it could give its dir a second live lease.
	var live bool
	if err := tx.QueryRow(ctx, `SELECT COALESCE(lease_expires_at > now(), false) FROM ai_credentials
		WHERE id = $1`, id).Scan(&live); err != nil {
		return nil, err
	}
	if !live {
		return nil, leaseStale()
	}
	return &rows[0], nil
}

func credentialParam(p crud.Params) (string, error) { return p.Text("credential", 1, credentialIDMax) }

// writeBack seals the machine's current login over the row (the refresh token changes on each
// refresh). With lease_epoch, the machine holds the row's lease at that epoch (else 409
// lease-stale), and the login must be of the row's account (409 another-account); the lease's end
// moves on. With config_dir instead, the dir has a live shared use of the row (else 409
// lease-stale), and sharedWriteBack's rules hold. A lease's write-back must be later too while
// another dir shares the row (laterLogin), so no machine writes an older login over one another
// machine refreshed. The row's health and epoch stay: it is the same login, refreshed.
func (s *Store) writeBack(r *http.Request, p crud.Params) (any, error) {
	id, err := credentialParam(p)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "machine_id", "lease_epoch", "config_dir", "previous_sha256", "login")
	if err != nil {
		return nil, err
	}
	machine := readMachine(b)
	epoch := b.OptInt("lease_epoch", 0)
	dir := b.OptText("config_dir", 1, 4096, absolutePath)
	previous := b.OptText("previous_sha256", 64, 64, sha256Hex)
	if (epoch == nil) == (dir == nil) {
		b.Fail([]string{"lease_epoch"}, "give lease_epoch (a lease) or config_dir (a shared use), and not both")
	}
	if dir != nil && previous == nil {
		b.Fail([]string{"previous_sha256"}, "a shared use's write-back names the SHA-256 of the refresh token it replaced")
	}
	raw := b.RawObject("login")
	if err := b.Err(); err != nil {
		return nil, err
	}
	secret := pyStrip(string(raw))
	acct, tail, err := loginAccount(secret)
	if err != nil {
		return nil, err
	}
	ctx := r.Context()
	var (
		out     *row
		refusal error
	)
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := fleet.OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		if err := refuseBound(ctx, tx, id, machine); err != nil {
			return err
		}
		var current *row
		if epoch != nil {
			if current, err = held(ctx, tx, id, machine, *epoch); err != nil {
				return err
			}
		} else if current, err = using(ctx, tx, id, machine, *dir); err != nil {
			return err
		}
		// The row's account is a person's to set (the add): a write-back never sets or changes
		// it. A row with one takes only a login of the same account and organization (sameLogin);
		// a row with none keeps none, and its other account fields stay as they are.
		matched := current.AccountUUID != nil
		// A shared use's account check is sharedWriteBack's, so its refusal is audited too.
		if epoch != nil && matched && !sameLogin(current.AccountUUID, current.OrganizationUUID,
			acct.AccountUUID, acct.OrganizationUUID) {
			return httpx.WithReason(http.StatusConflict,
				"that login is not of the row's account and organization: add it as a login of its own",
				"another-account")
		}
		if epoch == nil {
			// Every shared write-back is audited, a refusal too: the refusal is answered after the
			// audit row commits.
			if refusal = s.sharedWriteBack(ctx, tx, current, secret, acct, *previous); refusal != nil {
				return fleetAudit(ctx, tx, r, "fleet.write_back", "refused", fmt.Sprintf(
					"%s: a shared write-back by machine %s refused (%s)", current.label(), short(machine), reasonOf(refusal)))
			}
		} else {
			var shared bool
			if err := tx.QueryRow(ctx, `SELECT `+usedNow+` FROM ai_credentials c WHERE c.id = $1`,
				id).Scan(&shared); err != nil {
				return err
			}
			if shared {
				// Another dir shares the row: the lessee may not write an older login over it.
				was, err := s.storedLogin(ctx, tx, id)
				if err != nil {
					return err
				}
				if current.AccountUUID == nil && was.account != nil &&
					!sameLogin(was.account, was.org, acct.AccountUUID, acct.OrganizationUUID) {
					return httpx.WithReason(http.StatusConflict,
						"that login is not of the stored login's account and organization", "another-account")
				}
				if err := laterLogin(secret, was); err != nil {
					return err
				}
			}
		}
		// A shared use's write-back moves no lease's end: the lease, if any, is another dir's.
		extend := "lease_expires_at"
		if epoch != nil {
			extend = "now() + interval '" + leaseTTL + "'"
		}
		envelope := seal.SealSecret(s.Keys.Current, secret, credentialAAD(id, claudeLogin, nil))
		if _, err := tx.Exec(ctx, `UPDATE ai_credentials SET secret_sealed = $2, dek_sealed = $3, kek_id = $4,
			last4 = $5,
			organization_uuid = CASE WHEN $9 THEN COALESCE($6, organization_uuid) ELSE organization_uuid END,
			subscription_type = CASE WHEN $9 THEN COALESCE($7, subscription_type) ELSE subscription_type END,
			rate_limit_tier = CASE WHEN $9 THEN COALESCE($8, rate_limit_tier) ELSE rate_limit_tier END,
			lease_expires_at = `+extend+`, updated_at = now() WHERE id = $1`,
			id, envelope.SecretSealed, envelope.DEKSealed, envelope.KEKID, tail,
			acct.OrganizationUUID, acct.SubscriptionType, acct.RateLimitTier, matched); err != nil {
			return err
		}
		if out, err = first(ctx, tx, &id); err != nil {
			return err
		}
		detail := fmt.Sprintf("%s written back by machine %s (shared use)", out.label(), short(machine))
		if epoch != nil {
			detail = fmt.Sprintf("%s written back by machine %s (lease %d)", out.label(), short(machine), *epoch)
		}
		return fleetAudit(ctx, tx, r, "fleet.write_back", "ok", detail)
	})
	if err != nil {
		return nil, err
	}
	if refusal != nil {
		return nil, refusal
	}
	return one(out), nil
}

// sharedWriteBack is nil when a shared use may write secret over the row current (owner's
// security rules, 2026-11-28). The row has no live lease (409 leased-elsewhere: the lessee's
// write-backs keep it). previous, the SHA-256 of the refresh token the caller replaced, is the
// stored login's (409 older-login: the caller fetches the stored one): the caller held the
// stored login. Both logins name one account and organization (sameLogin; 422 account-changed,
// also when either names no account).
// The new expiresAt is later than the stored one (409 older-login) and at most 24 hours on (422
// expires-too-late).
func (s *Store) sharedWriteBack(ctx context.Context, tx pgx.Tx, current *row, secret string, acct account,
	previous string) error {
	var leasedElsewhere bool
	if err := tx.QueryRow(ctx, `SELECT NOT `+leaseFree+` FROM ai_credentials WHERE id = $1`,
		current.ID).Scan(&leasedElsewhere); err != nil {
		return err
	}
	if leasedElsewhere {
		return httpx.WithReason(http.StatusConflict,
			"a machine holds a live lease of that login: only its write-backs are taken", "leased-elsewhere")
	}
	was, err := s.storedLogin(ctx, tx, current.ID)
	if err != nil {
		return err
	}
	if previous != was.refresh {
		return httpx.WithReason(http.StatusConflict,
			"the stored login is not the one this login replaced: fetch it with POST /leases", "older-login")
	}
	stored, org := current.AccountUUID, current.OrganizationUUID
	if stored == nil {
		stored, org = was.account, was.org
	}
	if !sameLogin(stored, org, acct.AccountUUID, acct.OrganizationUUID) {
		return httpx.WithReason(http.StatusUnprocessableEntity,
			"the stored login and that login must name one account and organization", "account-changed")
	}
	return laterLogin(secret, was)
}

// laterLogin is nil when secret ends later than the stored login (409 older-login otherwise)
// and at most 24 hours from now (422 expires-too-late otherwise): an OAuth access token lasts
// hours, so a later end is no real one.
func laterLogin(secret string, was *storedOAuth) error {
	var now oauthLogin
	if err := json.Unmarshal([]byte(secret), &now); err != nil {
		return refused(http.StatusBadRequest, loginNeeds)
	}
	if now.ExpiresAt <= was.expiresAt {
		return httpx.WithReason(http.StatusConflict,
			"the stored login is as new or newer (its expiresAt is not earlier): fetch it with POST /leases",
			"older-login")
	}
	if now.ExpiresAt > float64(time.Now().Add(24*time.Hour).UnixMilli()) {
		return httpx.WithReason(http.StatusUnprocessableEntity,
			"that login's expiresAt is more than 24 hours on", "expires-too-late")
	}
	return nil
}

// using locks a fleet login's row and answers it when the machine's config dir has a live shared
// use of it, which it marks seen; otherwise lease-stale.
func using(ctx context.Context, tx pgx.Tx, id, machine, dir string) (*row, error) {
	current, err := lockedLogin(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	tag, err := tx.Exec(ctx, `UPDATE fleet_login_uses u SET last_seen = now() WHERE u.machine_id = $1
		AND u.config_dir = $2 AND u.credential_id = $3 AND `+useLive, machine, dir, id)
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, httpx.WithReason(http.StatusConflict,
			"the machine's config dir does not use that login: lease again", "lease-stale")
	}
	return current, nil
}

// lockedLogin locks a fleet login's row and answers it, without its sealed bytes.
func lockedLogin(ctx context.Context, tx pgx.Tx, id string) (*row, error) {
	found, err := tx.Query(ctx, `SELECT `+columns+`, NULL::bytea, NULL::bytea FROM ai_credentials
		WHERE id = $1 AND `+fleetLogin+` FOR UPDATE`, id)
	if err != nil {
		return nil, err
	}
	rows, err := pgx.CollectRows(found, pgx.RowToStructByPos[row])
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, unknownLogin()
	}
	return &rows[0], nil
}

// oauthLogin is what newer reads of a claudeAiOauth login: its end, its account and its
// organization.
type oauthLogin struct {
	ExpiresAt        float64 `json:"expiresAt"`
	AccountUUID      *string `json:"accountUuid"`
	OrganizationUUID *string `json:"organizationUuid"`
}

// storedOAuth is the row's stored login, opened: its end, its account and organization, and its
// refresh token's SHA-256.
type storedOAuth struct {
	expiresAt float64
	account   *string
	org       *string
	refresh   string
}

// storedLogin opens the row's stored login. It fails closed: a login that does not open or does
// not read is 409 credential-sealed, never a pass.
func (s *Store) storedLogin(ctx context.Context, tx pgx.Tx, id string) (*storedOAuth, error) {
	got, err := sealedRow(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	o, err := open(s.Keys.Current, got)
	if err != nil {
		return nil, httpx.WithReason(http.StatusConflict, "the stored login does not open: "+err.Error(), credentialSealed)
	}
	var was oauthLogin
	if json.Unmarshal([]byte(o.Secret), &was) != nil || was.ExpiresAt <= 0 || refreshSHA(o.Secret) == "" {
		return nil, httpx.WithReason(http.StatusConflict, "the stored login does not read", credentialSealed)
	}
	account, org := got.AccountUUID, got.OrganizationUUID
	if account == nil {
		account, org = was.AccountUUID, was.OrganizationUUID
	}
	return &storedOAuth{expiresAt: was.ExpiresAt, account: account, org: org, refresh: refreshSHA(o.Secret)}, nil
}

// renew moves the end of the machine's lease at lease_epoch to now + leaseTTL. It reveals
// nothing and writes no audit row.
func (s *Store) renew(r *http.Request, p crud.Params) (any, error) {
	id, err := credentialParam(p)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "machine_id", "lease_epoch")
	if err != nil {
		return nil, err
	}
	machine := readMachine(b)
	epoch := b.Int("lease_epoch", 0)
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out *row
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := fleet.OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		if err := refuseBound(ctx, tx, id, machine); err != nil {
			return err
		}
		if _, err := held(ctx, tx, id, machine, epoch); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE ai_credentials SET lease_expires_at = now() + interval '`+leaseTTL+`'
			WHERE id = $1`, id); err != nil {
			return err
		}
		out, err = first(ctx, tx, &id)
		return err
	})
	if err != nil {
		return nil, err
	}
	return one(out), nil
}

// release ends the machine's lease of the row at lease_epoch; the next lease bumps it again.
func (s *Store) release(r *http.Request, p crud.Params) (any, error) {
	id, err := credentialParam(p)
	if err != nil {
		return nil, err
	}
	machine := r.URL.Query().Get("machine_id")
	if !fleet.MachinePattern.MatchString(machine) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "machine_id"},
			Msg: "String should match pattern '" + fleet.MachinePattern.String() + "'"})
	}
	epoch, given, err := crud.QueryInt(r, "lease_epoch", 0, 1<<62)
	if err != nil {
		return nil, err
	}
	dir, hasDir := r.URL.Query()["config_dir"]
	if given == hasDir {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "lease_epoch"},
			Msg: "give lease_epoch (a lease) or config_dir (a shared use), and not both"})
	}
	if hasDir && (len(dir) != 1 || len(dir[0]) > 4096 || !absolutePath.MatchString(dir[0])) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "config_dir"},
			Msg: "String should match pattern '" + absolutePath.String() + "'"})
	}
	ctx := r.Context()
	var out *row
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := fleet.OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		if err := refuseBound(ctx, tx, id, machine); err != nil {
			return err
		}
		if hasDir {
			// A shared use ends; the row and any lease of it stay as they are.
			if _, err := lockedLogin(ctx, tx, id); err != nil {
				return err
			}
			tag, err := tx.Exec(ctx, `DELETE FROM fleet_login_uses WHERE machine_id = $1 AND config_dir = $2
				AND credential_id = $3`, machine, dir[0], id)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return httpx.WithReason(http.StatusConflict,
					"the machine's config dir does not use that login", "lease-stale")
			}
			if out, err = first(ctx, tx, &id); err != nil {
				return err
			}
			return fleetAudit(ctx, tx, r, "fleet.release", "ok",
				fmt.Sprintf("%s: shared use ended by machine %s", out.label(), short(machine)))
		}
		if _, err := held(ctx, tx, id, machine, epoch); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE ai_credentials SET leased_to = NULL, leased_at = NULL,
			lease_dir = NULL, lease_expires_at = NULL, lease_epoch = lease_epoch + 1 WHERE id = $1`, id); err != nil {
			return err
		}
		if out, err = first(ctx, tx, &id); err != nil {
			return err
		}
		return fleetAudit(ctx, tx, r, "fleet.release", "ok",
			fmt.Sprintf("%s released by machine %s (lease %d)", out.label(), short(machine), epoch))
	})
	if err != nil {
		return nil, err
	}
	return one(out), nil
}

// cooldownMax is the furthest a rate limit's until may be: Claude's usage windows are five hours
// and a week (tools/go/claudecreds Event.LimitType, quotaLimits.rateLimitType; spec §6.4), so a
// reset past 7 days on is no real one.
const cooldownMax = 7 * 24 * time.Hour

// fleetKinds are a transcript event's kinds (tools/go/claudecreds Kind, and recovery), and the
// agent's health write each one is.
var fleetKinds = map[string]string{
	"rate_limit": "cooling_down", "permanent": "disabled", "transient": "transient", "recovery": "used",
}

// fleetEvent records a credential event a machine read in a transcript, once per entry uuid,
// with the agent's health-write rules (recordIn: keyed by the row's epoch, a later cooldown
// wins). The row must be a fleet login the machine leases (a lease that has not ended) or uses
// (a live shared use). A rate limit cools every other login of the row's account and
// organization too (sameOrg), by the same later-wins rule: from a shared use too, since a usage
// limit is theirs. A shared
// use's permanent failure disables the row only from the stored login (else 409 stale-copy).
// A machine may lease a row in one config dir and share it in another (#8611), so the body
// names its config_dir: that dir's lease takes the lease rules, its live use the shared rules,
// and neither is 409 not-leased. Without config_dir (an older fleetd) a machine with any live
// use of the row takes the shared rules, even if it also leases it: that fails closed.
func (s *Store) fleetEvent(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "machine_id", "entry_uuid", "session_id", "credential_id", "epoch",
		"kind", "reason", "until", "reset_source", "holds_sha256", "config_dir")
	if err != nil {
		return nil, err
	}
	machine := readMachine(b)
	dir := b.OptText("config_dir", 1, 4096, absolutePath)
	entry := b.UUID("entry_uuid")
	session := b.OptUUID("session_id")
	id := b.Text("credential_id", 1, credentialIDMax)
	epoch := b.IntRange("epoch", 0, 1<<31-1)
	kind := b.Choice("kind", "rate_limit", "permanent", "transient", "recovery")
	reason := b.OptText("reason", 1, 2000, nil)
	until := b.OptTime("until")
	source := b.OptChoice("reset_source", "epoch", "text", "default")
	holdsSHA := b.OptText("holds_sha256", 64, 64, sha256Hex)
	if err := b.Err(); err != nil {
		return nil, err
	}
	switch {
	case kind == "rate_limit" && until == nil:
		return nil, httpx.WithReason(422, "a rate_limit event needs until", credentialRefused)
	case kind == "rate_limit" && (until.Before(time.Now()) || until.After(time.Now().Add(cooldownMax))):
		// The cooldown cools every login of the account and organization, so a caller may not push
		// it far out.
		return nil, httpx.WithReason(422, "a rate_limit event's until is from now to 7 days on", credentialRefused)
	case (kind == "permanent" || kind == "transient") && reason == nil:
		return nil, httpx.WithReason(422, fmt.Sprintf("a %s event needs a reason", kind), credentialRefused)
	case kind == "rate_limit" && reason == nil:
		limited := "rate limited"
		reason = &limited
	}
	type transition struct {
		Before    string `json:"before"`
		After     string `json:"after"`
		Recovered bool   `json:"recovered"`
	}
	out := struct {
		Duplicate  bool        `json:"duplicate"`
		Transition *transition `json:"transition"`
		Cooled     []string    `json:"cooled"`
	}{Cooled: []string{}}
	ctx := r.Context()
	staleCopy := false
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := fleet.OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		if err := refuseBound(ctx, tx, id, machine); err != nil {
			return err
		}
		if kind == "rate_limit" {
			// The cooling below writes every login of the row's account and organization: lock them
			// all in id order first, so two machines' rate limits on two of them never deadlock.
			if _, err := tx.Exec(ctx, `SELECT 1 FROM ai_credentials s, ai_credentials c
				WHERE c.id = $1 AND `+sameOrg+` ORDER BY s.id FOR UPDATE OF s`, id); err != nil {
				return err
			}
		}
		var (
			leases, uses bool
			rowEpoch     int64
			account      *string
		)
		// With config_dir ($3) only that dir's lease or use counts; without it, the machine's.
		err := tx.QueryRow(ctx, `SELECT COALESCE(lease_expires_at > now() AND leased_to = $2
				AND ($3::text IS NULL OR lease_dir = $3), false),
			EXISTS (SELECT 1 FROM fleet_login_uses u WHERE u.credential_id = c.id AND u.machine_id = $2
				AND ($3::text IS NULL OR u.config_dir = $3) AND `+useLive+`), epoch, account_uuid
			FROM ai_credentials c WHERE id = $1 AND `+fleetLogin+` FOR UPDATE`, id, machine, dir).Scan(
			&leases, &uses, &rowEpoch, &account)
		if errors.Is(err, pgx.ErrNoRows) {
			return unknownLogin()
		}
		if err != nil {
			return err
		}
		if !leases && !uses {
			return httpx.WithReason(http.StatusConflict,
				"the machine neither leases nor uses that login, so it records no event on it", "not-leased")
		}
		if _, err := tx.Exec(ctx, `UPDATE fleet_login_uses SET last_seen = now() WHERE credential_id = $1
			AND machine_id = $2 AND ($3::text IS NULL OR config_dir = $3)`, id, machine, dir); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `INSERT INTO fleet_credential_events (entry_uuid, machine_id, session_id,
			credential_id, kind, reset_at, reset_source, reason) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
			ON CONFLICT (entry_uuid) DO NOTHING`, entry, machine, session, id, kind, until, source, reason)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			out.Duplicate = true
			return nil
		}
		if kind == "permanent" && uses {
			// A shared use's permanent failure disables the row only from the stored login: the
			// row's current epoch, and holds_sha256 the stored refresh token's SHA-256. A stale
			// copy (another dir refreshed the login since) is recorded, and disables nothing. A
			// use wins over the same machine's lease when no config_dir names the dir (#8611).
			fresh := epoch == rowEpoch && holdsSHA != nil
			if fresh {
				was, err := s.storedLogin(ctx, tx, id)
				if err != nil {
					return err
				}
				fresh = *holdsSHA == was.refresh
			}
			if !fresh {
				staleCopy = true
				return nil
			}
		}
		found, err := recordIn(ctx, tx, id, epoch, fleetKinds[kind], reason, until, nil, false)
		if err != nil || found == nil {
			return err
		}
		out.Transition = &transition{found.Before, found.After, found.Raw == "cooling_down" && found.After == "active"}
		if kind != "rate_limit" || account == nil {
			return nil
		}
		cooled, err := tx.Query(ctx, `UPDATE ai_credentials c SET
				status = CASE WHEN c.status = 'disabled' THEN 'disabled' ELSE 'cooling_down' END,
				cooldown_until = CASE WHEN c.status = 'disabled' THEN NULL ELSE GREATEST($3::timestamptz,
					CASE WHEN c.status = 'cooling_down' AND c.cooldown_until > now() THEN c.cooldown_until END) END,
				last_error = $4, last_error_at = now()
			FROM ai_credentials s WHERE s.id = $1 AND c.kind = 'claude_login' AND c.account_uuid = $2
				AND c.organization_uuid IS NOT DISTINCT FROM s.organization_uuid AND c.id <> $1
			RETURNING c.id`, id, *account, until, reason)
		if err != nil {
			return err
		}
		out.Cooled, err = pgx.CollectRows(cooled, pgx.RowTo[string])
		if out.Cooled == nil {
			out.Cooled = []string{}
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	if staleCopy {
		return nil, httpx.WithReason(http.StatusConflict,
			"recorded; a shared use's copy that is not the stored login disables nothing", "stale-copy")
	}
	return out, nil
}

// rotation is a fleet_rotations row.
type rotation struct {
	ID               string          `json:"id"`
	MachineID        string          `json:"machine_id"`
	ConfigDir        *string         `json:"config_dir"`
	FromCredentialID *string         `json:"from_credential_id"`
	ToCredentialID   *string         `json:"to_credential_id"`
	Reason           string          `json:"reason"`
	RotatedAt        wire.Time       `json:"rotated_at"`
	Sessions         json.RawMessage `json:"sessions"`
	VerifiedAt       *crud.Time      `json:"verified_at"`
	CreatedAt        wire.Time       `json:"created_at"`
	UpdatedAt        wire.Time       `json:"updated_at"`
}

const rotationColumns = `id::text, machine_id, config_dir, from_credential_id, to_credential_id, reason,
	rotated_at, sessions, verified_at, created_at, updated_at`

func scanRotation(row pgx.Row) (rotation, error) {
	var (
		o        rotation
		verified *time.Time
		sessions []byte
	)
	err := row.Scan(&o.ID, &o.MachineID, &o.ConfigDir, &o.FromCredentialID, &o.ToCredentialID, &o.Reason,
		&o.RotatedAt, &sessions, &verified, &o.CreatedAt, &o.UpdatedAt)
	o.Sessions, o.VerifiedAt = sessions, crud.TimeOf(verified)
	return o, err
}

// rotatedAtSkew is how far past core's clock a rotation's rotated_at may be: a machine's clock
// may run a little ahead, but a later time would stretch the continue's hour (continue.go).
const rotatedAtSkew = 5 * time.Minute

// createRotation records a rotation of one of the machine's config dirs: from one login to
// another, why, and when. A rotated_at more than rotatedAtSkew after now is 422
// rotated-at-in-future.
func (s *Store) createRotation(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "machine_id", "config_dir", "from_credential_id", "to_credential_id",
		"reason", "rotated_at")
	if err != nil {
		return nil, err
	}
	machine := readMachine(b)
	configDir := b.OptText("config_dir", 1, 4096, absolutePath)
	from := b.OptText("from_credential_id", 1, credentialIDMax, nil)
	to := b.OptText("to_credential_id", 1, credentialIDMax, nil)
	reason := b.Match("reason", 1, 200, plainText)
	at := b.OptTime("rotated_at")
	if err := b.Err(); err != nil {
		return nil, err
	}
	if at != nil && at.After(time.Now().Add(rotatedAtSkew)) {
		return nil, httpx.WithReason(http.StatusUnprocessableEntity,
			"rotated_at is in the future: send the time the rotation happened", "rotated-at-in-future")
	}
	ctx := r.Context()
	var out rotation
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := fleet.OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		var err error
		out, err = scanRotation(tx.QueryRow(ctx, `INSERT INTO fleet_rotations (id, machine_id, config_dir,
			from_credential_id, to_credential_id, reason, rotated_at)
			VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, now())) RETURNING `+rotationColumns,
			newUUID(), machine, configDir, from, to, reason, at))
		if err != nil {
			return err
		}
		return fleetAudit(ctx, tx, r, "fleet.rotation", "ok", fmt.Sprintf("rotation %s on machine %s: %s to %s (%s)",
			out.ID, short(machine), orNone(from), orNone(to), reason))
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// utc is t as a rotation's other times are written (wire.Time): RFC 3339 in UTC.
func utc(t *time.Time) *string {
	if t == nil {
		return nil
	}
	s := t.UTC().Format(time.RFC3339Nano)
	return &s
}

func orNone(s *string) string {
	if s == nil {
		return "none"
	}
	return *s
}

// putRotation writes a rotation's check: each told session's result, and verified_at (null
// clears it). Only the rotation's machine's owner writes it. A PUT never undoes a told session,
// so continue tells each session once: a stored at is kept when the body sends none, the
// stored result is kept when the body sends pending or unreachable (unreachable says the
// session was never told), and a stored session with an at that the body leaves out is kept.
func (s *Store) putRotation(r *http.Request, p crud.Params) (any, error) {
	id, err := p.UUID("id")
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "sessions", "verified_at")
	if err != nil {
		return nil, err
	}
	type told struct {
		SessionID string  `json:"session_id"`
		Result    string  `json:"result"`
		At        *string `json:"at"`
	}
	sessions := []told{}
	for _, n := range b.Objects("sessions", false, rotationSessionsMax, "session_id", "result", "at") {
		t := told{SessionID: n.UUID("session_id"),
			Result: n.Choice("result", "pending", "passed", "failed", "no-answer", "unreachable"),
			At:     utc(n.OptTime("at"))}
		n.Done()
		sessions = append(sessions, t)
	}
	verified := b.OptTime("verified_at")
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var out rotation
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		var (
			machine string
			raw     []byte
		)
		err := tx.QueryRow(ctx, `SELECT machine_id, sessions FROM fleet_rotations WHERE id = $1 FOR UPDATE`,
			id).Scan(&machine, &raw)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpx.WithReason(http.StatusNotFound, "no rotation has that id", "unknown-rotation")
		}
		if err != nil {
			return err
		}
		if err := fleet.OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		var stored []told
		if len(raw) > 0 {
			if err := json.Unmarshal(raw, &stored); err != nil {
				return err
			}
		}
		named := map[string]bool{}
		for i := range sessions {
			named[sessions[i].SessionID] = true
			for _, was := range stored {
				if was.SessionID != sessions[i].SessionID || was.At == nil {
					continue
				}
				if sessions[i].At == nil {
					sessions[i].At = was.At
				}
				if sessions[i].Result == "pending" || sessions[i].Result == "unreachable" {
					sessions[i].Result = was.Result
				}
			}
		}
		for _, was := range stored {
			if was.At != nil && !named[was.SessionID] {
				sessions = append(sessions, was)
			}
		}
		encoded, err := json.Marshal(sessions)
		if err != nil {
			return err
		}
		out, err = scanRotation(tx.QueryRow(ctx, `UPDATE fleet_rotations SET sessions = $2::jsonb,
			verified_at = $3, updated_at = now() WHERE id = $1 RETURNING `+rotationColumns, id, string(encoded), verified))
		if err != nil {
			return err
		}
		detail := fmt.Sprintf("rotation %s on machine %s: %d session(s) checked", id, short(machine), len(sessions))
		if verified != nil {
			detail += ", verified"
		}
		return fleetAudit(ctx, tx, r, "fleet.rotation_check", "ok", detail)
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// RotationReads is caller fleet's read of the rotations and their checks, under
// /api/v1/internal/crud/fleet (#8693): what the fleet chat server's GET /api/rotations shows.
// It names each credential by id, name, kind and last 4 characters, never a secret.
func RotationReads(pool *pgxpool.Pool) []crud.Route {
	s := &Store{Pool: pool}
	return []crud.Route{{Method: "GET", Path: "/rotations", Handle: s.rotations}}
}

const (
	rotationsPageDefault = 50
	rotationsPageMax     = 200
)

// credentialName is a credential's non-secret columns: what a fleet reader may see.
type credentialName struct {
	ID    string  `json:"id"`
	Name  *string `json:"name"`
	Kind  string  `json:"kind"`
	Last4 string  `json:"last4"`
}

// rotationMachine names a rotation's machine.
type rotationMachine struct {
	ID       string `json:"id"`
	Hostname string `json:"hostname"`
}

// rotationView is a rotation as caller fleet reads it. FromCredential and ToCredential are
// null when the id is null or names a credential that is gone.
type rotationView struct {
	rotation
	Machine        rotationMachine `json:"machine"`
	FromCredential *credentialName `json:"from_credential"`
	ToCredential   *credentialName `json:"to_credential"`
}

// rotations is up to limit rotations, the newest first (rotated_at, then id), after the
// rotation `after` names, and whether more wait; machine_id narrows it to one machine.
func (s *Store) rotations(r *http.Request, _ crud.Params) (any, error) {
	limit, given, err := crud.QueryInt(r, "limit", 1, rotationsPageMax)
	if err != nil {
		return nil, err
	}
	if !given {
		limit = rotationsPageDefault
	}
	after, err := crud.QueryUUID(r, "after", true)
	if err != nil {
		return nil, err
	}
	var machine *string
	if v := r.URL.Query()["machine_id"]; len(v) > 0 {
		m := v[len(v)-1]
		if !fleet.MachinePattern.MatchString(m) {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "machine_id"},
				Msg: fmt.Sprintf("String should match pattern '%s'", fleet.MachinePattern)})
		}
		machine = &m
	}
	ctx := r.Context()
	if after != nil {
		var found bool
		if err := s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM fleet_rotations WHERE id = $1)`, *after).Scan(&found); err != nil {
			return nil, err
		}
		if !found {
			return nil, httpx.WithReason(http.StatusNotFound, "no rotation has that id", "unknown-rotation")
		}
	}
	// ai_credentials is joined by id, and only its non-secret columns are read. Only a fleet
	// row is named: a machine writes the ids, and an agent-only credential's name is not the
	// fleet's to show.
	rows, err := s.Pool.Query(ctx, `SELECT r.id::text, r.machine_id, r.config_dir, r.from_credential_id,
			r.to_credential_id, r.reason, r.rotated_at, r.sessions, r.verified_at, r.created_at, r.updated_at,
			m.hostname, f.id, f.name, f.kind, f.last4, t.id, t.name, t.kind, t.last4
		FROM fleet_rotations r
		JOIN fleet_machines m ON m.id = r.machine_id
		LEFT JOIN ai_credentials f ON f.id = r.from_credential_id AND f.scope IN ('fleet', 'both')
		LEFT JOIN ai_credentials t ON t.id = r.to_credential_id AND t.scope IN ('fleet', 'both')
		WHERE ($1::text IS NULL OR r.machine_id = $1)
			AND ($2::uuid IS NULL OR (r.rotated_at, r.id) <
				(SELECT a.rotated_at, a.id FROM fleet_rotations a WHERE a.id = $2::uuid))
		ORDER BY r.rotated_at DESC, r.id DESC LIMIT $3`, machine, after, limit+1)
	if err != nil {
		return nil, err
	}
	now := time.Now()
	list, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (rotationView, error) {
		var (
			o                  rotationView
			verified           *time.Time
			sessions           []byte
			fID, fKind, fLast4 *string
			tID, tKind, tLast4 *string
			fName, tName       *string
		)
		err := row.Scan(&o.ID, &o.MachineID, &o.ConfigDir, &o.FromCredentialID, &o.ToCredentialID, &o.Reason,
			&o.RotatedAt, &sessions, &verified, &o.CreatedAt, &o.UpdatedAt, &o.Machine.Hostname,
			&fID, &fName, &fKind, &fLast4, &tID, &tName, &tKind, &tLast4)
		o.Sessions, o.VerifiedAt, o.Machine.ID = sessions, crud.TimeOf(verified), o.MachineID
		if err == nil {
			o.Sessions, err = fleet.CloseStale(sessions, time.Time(o.CreatedAt), now)
		}
		o.FromCredential = nameOf(fID, fName, fKind, fLast4)
		o.ToCredential = nameOf(tID, tName, tKind, tLast4)
		return o, err
	})
	if err != nil {
		return nil, err
	}
	more := int64(len(list)) > limit
	if more {
		list = list[:limit]
	}
	if list == nil {
		list = []rotationView{}
	}
	return map[string]any{"rotations": list, "more": more}, nil
}

func nameOf(id, name, kind, last4 *string) *credentialName {
	if id == nil {
		return nil
	}
	c := &credentialName{ID: *id, Name: name}
	if kind != nil {
		c.Kind = *kind
	}
	if last4 != nil {
		c.Last4 = *last4
	}
	return c
}

// addFleetLogin is a person's create of a fleet credential (the issue's agent=False path): a
// claude_login (scope fleet), or another kind whose scope is fleet or both. It checks the class
// "person" itself, in every SCADBUDDY_AUTH_MODE (a person signed in themselves, or a caller the
// setting auth.PersonAlsoSetting names): anyone else is refused here, not only in enforce. It
// answers the stored row, never the secret.
func (s *Store) addFleetLogin(r *http.Request) (any, error) {
	c := auth.CallerOf(r.Context())
	if reason := auth.WouldRefuse("person", c, r.Header.Get(auth.RequestHeader) == "1", true, r.Method,
		auth.PersonAlsoOf(r.Context())); reason != "" {
		_, bearer := r.Header["Authorization"]
		return nil, auth.Refusal("person", reason, bearer)
	}
	f, err := readForm(r, updateFields...)
	if err != nil {
		return nil, err
	}
	u := readUpdate(f)
	if err := f.err(); err != nil {
		return nil, err
	}
	if u.kind != claudeLogin && (u.scope == nil || (*u.scope != "fleet" && *u.scope != "both")) {
		return nil, refused(422, `a fleet login is a claude_login, or another kind whose scope is "fleet" or "both"`)
	}
	if u.secret == nil {
		return nil, refused(400, "secret is required for a new credential")
	}
	ctx := r.Context()
	var out *row
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := lock(ctx, tx); err != nil {
			return err
		}
		var err error
		// agent false: the fleet's own path, which may write a claude_login or a fleet row.
		if out, err = s.insert(ctx, tx, u, false); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO ai_audit (kind, action, surface, principal_kind, principal_id,
			principal_label, outcome, detail, started_at, finished_at)
			VALUES ('credential', 'fleet.add', 'http', 'person', $1, $2, 'ok', $3, now(), now())`,
			c.Principal, auth.PersonLabel(c), out.label()+" added for the fleet")
		return err
	})
	if err != nil {
		return nil, err
	}
	return one(out), nil
}

// A machine's token may name any account_uuid, so captures are capped: per machine, and across
// the pool, so captured rows never fill maxCredentials, which every other credential shares. A
// binding whose credential is gone counts for neither.
const (
	CaptureMachineMax = 4
	CapturePoolMax    = 20
)

// captured is a capture's answer: the stored row, never its secret, and what the capture did
// (created, updated, or kept: the stored login is as new or newer).
type captured struct {
	Credential *stored `json:"credential"`
	Outcome    string  `json:"outcome"`
}

// capture stores a config dir's Claude login that is not in the pool, bound to the machine
// (#9063). fleetd sends it when an adoption answers not-held and core's setting
// fleet_capture_logins is on (else 409 capture-off). The caller's token or proof must own the
// machine. Only a claude_login of scope fleet is made, and the login's accountUuid must be
// account_uuid (422 account-mismatch), and its organizationUuid organization_uuid when the body
// gives one (422 account-mismatch too). One row per (machine, account, organization), never per
// email: one account can sign in to more than one organization (a Team seat and a personal Max
// plan), and each is a login of its own. A login that names no organization binds to the
// machine's row of the account that names none, never to one that names one (fail closed). A
// login that names one binds to the machine's row of that organization, else to its row of the
// account that names none (sameLogin): an update records the organization on that row and its
// binding, so the capture makes no second row. A
// later capture of the same login on the machine seals it over the row only when it is newer (laterLogin, the
// shared write-back's rule), and is otherwise answered the stored row (kept); a login that ends
// more than 24 hours on is 422 expires-too-late. A row a person disabled takes no new login (409
// login-disabled), also when it is the row that names no organization and the login names one:
// the capture makes no second row past the disable. A row a person deleted
// binds nothing, and the capture makes a new one, within CaptureMachineMax and CapturePoolMax
// (else 409 capture-cap). It answers the row, never the secret, and
// audits fleet.capture.
func (s *Store) capture(r *http.Request, p crud.Params) (any, error) {
	machine, err := p.Match("machine_id", fleet.MachinePattern)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "config_dir", "login", "name", "email", "account_uuid", "organization_uuid")
	if err != nil {
		return nil, err
	}
	dir := b.Match("config_dir", 1, 4096, absolutePath)
	raw := b.RawObject("login")
	name := b.Text("name", 1, 1024)
	email := b.OptText("email", 0, 1024, nil)
	account := strings.ToLower(b.UUID("account_uuid"))
	given := b.OptUUID("organization_uuid")
	if err := b.Err(); err != nil {
		return nil, err
	}
	secret := pyStrip(string(raw))
	acct, tail, err := loginAccount(secret)
	if err != nil {
		return nil, err
	}
	if acct.AccountUUID == nil || !strings.EqualFold(*acct.AccountUUID, account) {
		return nil, httpx.WithReason(http.StatusUnprocessableEntity,
			"the login's accountUuid is not account_uuid", "account-mismatch")
	}
	// The binding's organization is the login's own, lower case, or none.
	var org *string
	if acct.OrganizationUUID != nil {
		lower := strings.ToLower(*acct.OrganizationUUID)
		org = &lower
	}
	if given != nil && (org == nil || !strings.EqualFold(*given, *org)) {
		return nil, httpx.WithReason(http.StatusUnprocessableEntity,
			"the login's organizationUuid is not organization_uuid", "account-mismatch")
	}
	ctx := r.Context()
	var (
		out     *row
		outcome string
	)
	err = pgx.BeginFunc(ctx, s.Pool, func(tx pgx.Tx) error {
		if err := fleet.OwnMachine(ctx, tx, r, machine); err != nil {
			return err
		}
		on, err := fleet.SettingOn(ctx, tx, fleet.CaptureSetting)
		if err != nil {
			return err
		}
		if !on {
			return httpx.WithReason(http.StatusConflict,
				"capturing logins is off: the setting fleet_capture_logins is not on", "capture-off")
		}
		// The table lock serialises captures (and the cap on rows), so two captures of one
		// login (account and organization) on one machine make one row.
		if err := lock(ctx, tx); err != nil {
			return err
		}
		var (
			id                          string
			present, disabled, bindNone bool
		)
		err = tx.QueryRow(ctx, `SELECT b.credential_id, b.organization_uuid IS NULL, EXISTS (SELECT 1 FROM ai_credentials c
				WHERE c.id = b.credential_id AND `+fleetLogin+`), EXISTS (SELECT 1 FROM ai_credentials c
				WHERE c.id = b.credential_id AND `+fleetLogin+` AND c.status = 'disabled')
			FROM fleet_login_machines b WHERE b.machine_id = $1 AND b.account_uuid = $2
				AND (b.organization_uuid IS NOT DISTINCT FROM $3
					OR ($3::text IS NOT NULL AND b.organization_uuid IS NULL
						AND NOT EXISTS (SELECT 1 FROM ai_credentials c WHERE c.id = b.credential_id
							AND c.organization_uuid IS NOT NULL AND lower(c.organization_uuid) <> $3)))
			ORDER BY b.organization_uuid IS NULL LIMIT 1 FOR UPDATE`,
			machine, account, org).Scan(&id, &bindNone, &present, &disabled)
		found := err == nil
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if found && present && disabled {
			// A person disabled the row: it takes no new secret until a person enables it. The
			// detail names the row that was found, which can be one that names no organization.
			what := "the machine's captured login of that account and organization is disabled"
			if bindNone {
				what = "the machine's captured login of that account is disabled (it names no organization)"
			}
			return httpx.WithReason(http.StatusConflict,
				what+": a person must enable it first, or delete it in Settings so that the next capture makes a new one",
				"login-disabled")
		}
		if found && present {
			was, err := s.storedLogin(ctx, tx, id)
			if err != nil {
				return err
			}
			if err := laterLogin(secret, was); reasonOf(err) == "older-login" {
				outcome = "kept"
			} else if err != nil {
				// Such as 422 expires-too-late: the dir's login is not a real one to keep.
				return err
			} else {
				outcome = "updated"
				envelope := seal.SealSecret(s.Keys.Current, secret, credentialAAD(id, claudeLogin, nil))
				if _, err := tx.Exec(ctx, `UPDATE ai_credentials SET secret_sealed = $2, dek_sealed = $3,
					kek_id = $4, last4 = $5, organization_uuid = COALESCE($6, organization_uuid),
					subscription_type = COALESCE($7, subscription_type),
					rate_limit_tier = COALESCE($8, rate_limit_tier), updated_at = now() WHERE id = $1`,
					id, envelope.SecretSealed, envelope.DEKSealed, envelope.KEKID, tail,
					acct.OrganizationUUID, acct.SubscriptionType, acct.RateLimitTier); err != nil {
					return err
				}
				// A binding with no organization takes the login's organization with it, as
				// the row does. A kept login leaves the binding as it is.
				if org != nil {
					if _, err := tx.Exec(ctx, `UPDATE fleet_login_machines SET organization_uuid = $2
						WHERE credential_id = $1 AND organization_uuid IS NULL`, id, *org); err != nil {
						return err
					}
				}
				if err := evict(ctx, tx); err != nil {
					return err
				}
			}
			if out, err = first(ctx, tx, &id); err != nil {
				return err
			}
		} else {
			var mine, all int
			if err := tx.QueryRow(ctx, `SELECT count(*) FILTER (WHERE b.machine_id = $1), count(*)
				FROM fleet_login_machines b JOIN ai_credentials c ON c.id = b.credential_id`,
				machine).Scan(&mine, &all); err != nil {
				return err
			}
			if mine >= CaptureMachineMax || all >= CapturePoolMax {
				return httpx.WithReason(http.StatusConflict, fmt.Sprintf(
					"at most %d captured logins per machine and %d in the pool; delete one first",
					CaptureMachineMax, CapturePoolMax), "capture-cap")
			}
			if found {
				// Its credential is gone (a person deleted it): the binding goes with it.
				if _, err := tx.Exec(ctx, `DELETE FROM fleet_login_machines WHERE credential_id = $1`, id); err != nil {
					return err
				}
			}
			scope := "fleet"
			u := update{kind: claudeLogin, secret: &secret, name: &name, scope: &scope, email: email}
			if out, err = s.insert(ctx, tx, u, false); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO fleet_login_machines (credential_id, machine_id, account_uuid,
				organization_uuid) VALUES ($1, $2, $3, $4)`, out.ID, machine, account, org); err != nil {
				return err
			}
			outcome = "created"
		}
		return fleetAudit(ctx, tx, r, "fleet.capture", "ok", fmt.Sprintf("%s captured from machine %s's %s (%s)",
			out.label(), short(machine), dir, outcome))
	})
	if err != nil {
		return nil, err
	}
	return captured{Credential: one(out).Credential, Outcome: outcome}, nil
}
