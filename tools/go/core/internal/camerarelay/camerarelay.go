// Package camerarelay is the camera relay's lease (#8717): which relay pod pulls the
// printers' cameras. Area relay-lease, caller camera-relay, one route:
//
//	POST /api/v1/internal/crud/camera-relay/lease {holder, address, action}
//
// action "acquire" takes the one row of camera_relay_leases when it is free, expired or
// already the holder's, for LeaseSeconds from the database's clock, and so also renews it;
// "release" deletes it when the holder holds it. Either answers {held, holder, address,
// expires_at, expires_in}: whether the holder holds the lease now, and the row as it stands
// after the call (nulls for none). expires_in is the seconds the lease has left by the
// database's clock at the call's transaction, which starts after the relay sent the call, so
// the relay can count its lead from its send (backend/scadbuddy/camera/relay.py Leadership).
// One statement takes the lease, so two relays that ask at once cannot both get it, as the
// recorders' lease (backend/scadbuddy/camera/store.py _lease).
//
// An acquire writes only when it must, since each write is a commit and prod's commits take
// seconds (#9087, #10482). One that finds another holder's live lease answers from a read: an
// INSERT ... ON CONFLICT whose WHERE is false still locks the row, and so costs a commit. The
// holder's own acquire answers held from a read too while its lease has RenewBelow or more
// left at the address it sends, and renews it otherwise.
//
// The leader is the only relay that reads access codes and opens a session to a printer;
// the others read the leader's streams from address (its pod IP) on 8554
// (backend/scadbuddy/camera/relay.py). Python has no handler for this route.
package camerarelay

import (
	"context"
	"errors"
	"net/http"
	"net/netip"
	"regexp"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// Caller is the relay's CRUD caller.
	Caller = "camera-relay"
	// Area is the lease's area.
	Area = "relay-lease"
	// LeaseSeconds is how long a lease holds without a new acquire. A leader asks every
	// relay.py LEASE_TICK and stops pulling LEAD_MARGIN before the end that its last held
	// answer gives, so it keeps pulling through an API that answers nothing for most of a
	// lease (#10482). While this route answers nothing at all, it pulls for relay.py
	// OUTAGE_GRACE more, as no other relay can take the lease without it (#10877). A leader
	// that dies keeps the lease this long.
	LeaseSeconds = 60
	// RenewBelow is the lease left under which the holder's acquire writes a full lease again.
	// Above it, the holder's acquire is a read: one commit every LeaseSeconds - RenewBelow
	// seconds, not one per LEASE_TICK.
	RenewBelow = 45
	bodyMax    = 4 << 10
)

// holderPattern is a pod's name (a DNS-1123 subdomain, at most 128 characters here).
var holderPattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$`)

// Areas are this package's areas and their routes.
func Areas(pool *pgxpool.Pool, _ *seal.Keys) map[string][]crud.Route {
	l := &Lease{Pool: pool}
	return map[string][]crud.Route{Area: l.Routes()}
}

// Lease is the area's route.
type Lease struct{ Pool *pgxpool.Pool }

// Routes is the lease route.
func (l *Lease) Routes() []crud.Route {
	return []crud.Route{{Method: "POST", Path: "/lease", Handle: l.lease, MaxBody: bodyMax}}
}

// Answer is the lease as it stands after a call.
type Answer struct {
	Held      bool       `json:"held"`
	Holder    *string    `json:"holder"`
	Address   *string    `json:"address"`
	ExpiresAt *wire.Time `json:"expires_at"`
	ExpiresIn *float64   `json:"expires_in"`
}

// read sets the answer's row from current; no row leaves the nulls.
func (a *Answer) read(ctx context.Context, tx pgx.Tx) error {
	var at wire.Time
	var who, where string
	var left float64
	err := tx.QueryRow(ctx, current).Scan(&who, &where, &at, &left)
	if errors.Is(err, pgx.ErrNoRows) {
		*a = Answer{Held: a.Held}
		return nil
	}
	if err != nil {
		return err
	}
	a.Holder, a.Address, a.ExpiresAt, a.ExpiresIn = &who, &where, &at, &left
	return nil
}

// current is the lease's row, with the seconds it has left by the database's clock.
const current = `SELECT holder, host(address), expires_at,
	greatest(extract(epoch FROM expires_at - now()), 0)::float8 FROM camera_relay_leases`

const take = `INSERT INTO camera_relay_leases AS l (holder, address, expires_at)
	VALUES ($1, $2::inet, now() + make_interval(secs => $3))
	ON CONFLICT (one) DO UPDATE SET holder = EXCLUDED.holder, address = EXCLUDED.address,
		expires_at = EXCLUDED.expires_at
	WHERE l.holder = EXCLUDED.holder OR l.expires_at <= now()
	RETURNING holder`

func (l *Lease) lease(r *http.Request, _ crud.Params) (any, error) {
	body, err := crud.ReadBody(r, "holder", "address", "action")
	if err != nil {
		return nil, err
	}
	holder := body.Match("holder", 1, 128, holderPattern)
	address := body.Text("address", 2, 45)
	action := body.Choice("action", "acquire", "release")
	if err := body.Err(); err != nil {
		return nil, err
	}
	ip, err := netip.ParseAddr(address)
	if err != nil || ip.Zone() != "" || ip.IsUnspecified() || ip.IsMulticast() {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"body", "address"}, Msg: "Input is not an IP address"})
	}
	ctx := r.Context()
	var answer Answer
	err = pgx.BeginFunc(ctx, l.Pool, func(tx pgx.Tx) error {
		if action == "release" {
			if _, err := tx.Exec(ctx, `DELETE FROM camera_relay_leases WHERE holder = $1`, holder); err != nil {
				return err
			}
			return answer.read(ctx, tx)
		}
		if err := answer.read(ctx, tx); err != nil {
			return err
		}
		live := answer.Holder != nil && *answer.ExpiresIn > 0
		switch {
		case live && *answer.Holder != holder:
			return nil
		case live && *answer.Address == ip.String() && *answer.ExpiresIn >= RenewBelow:
			answer.Held = true
			return nil
		}
		var won string
		err := tx.QueryRow(ctx, take, holder, ip.String(), LeaseSeconds).Scan(&won)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		answer.Held = err == nil
		return answer.read(ctx, tx)
	})
	if err != nil {
		return nil, err
	}
	return answer, nil
}
