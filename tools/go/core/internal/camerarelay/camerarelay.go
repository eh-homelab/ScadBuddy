// Package camerarelay is the camera relay's lease (#8717): which relay pod pulls the
// printers' cameras. Area relay-lease, caller camera-relay, one route:
//
//	POST /api/v1/internal/crud/camera-relay/lease {holder, address, action}
//
// action "acquire" takes the one row of camera_relay_leases when it is free, expired or
// already the holder's, for LeaseSeconds from the database's clock, and so also renews it;
// "release" deletes it when the holder holds it. Either answers {held, holder, address,
// expires_at}: whether the holder holds the lease now, and the row as it stands after the
// call (nulls for none). One statement takes the lease, so two relays that ask at once
// cannot both get it, as the recorders' lease (backend/scadbuddy/camera/store.py _lease).
// An acquire that finds another holder's live lease answers from a read and writes nothing
// (#9087): an INSERT ... ON CONFLICT whose WHERE is false still locks the row, and so
// costs a commit on every standby's call.
//
// The leader is the only relay that reads access codes and opens a session to a printer;
// the others read the leader's streams from address (its pod IP) on 8554
// (backend/scadbuddy/camera/relay.py). Python has no handler for this route.
package camerarelay

import (
	"errors"
	"net/http"
	"net/netip"
	"regexp"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/seal"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/wire"
)

const (
	// Caller is the relay's CRUD caller.
	Caller = "camera-relay"
	// Area is the lease's area.
	Area = "relay-lease"
	// LeaseSeconds is how long a lease holds without a new acquire. The relay renews it every
	// relay.py LEASE_TICK and stops pulling LEAD_FOR after its last answered call was sent.
	LeaseSeconds = 20
	bodyMax      = 4 << 10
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
}

// othersLive is whether another holder's lease has not expired: such an acquire cannot win.
const othersLive = `SELECT holder <> $1 AND expires_at > now() FROM camera_relay_leases`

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
		} else {
			var others bool
			err := tx.QueryRow(ctx, othersLive, holder).Scan(&others)
			if err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
			if !others {
				var won string
				err := tx.QueryRow(ctx, take, holder, ip.String(), LeaseSeconds).Scan(&won)
				if err != nil && !errors.Is(err, pgx.ErrNoRows) {
					return err
				}
				answer.Held = err == nil
			}
		}
		var at wire.Time
		var who, where string
		err := tx.QueryRow(ctx, `SELECT holder, host(address), expires_at FROM camera_relay_leases`).
			Scan(&who, &where, &at)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		answer.Holder, answer.Address, answer.ExpiresAt = &who, &where, &at
		return nil
	})
	if err != nil {
		return nil, err
	}
	return answer, nil
}
