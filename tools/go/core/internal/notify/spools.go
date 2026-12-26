package notify

import (
	"context"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/spooloffers"
)

// spoolSettle is how long an unknown spool and a dry box's question are held back. In that time
// the AMS reads a tag, the next spool of a swap goes in and makes an offer of the question, or
// the person at the printer answers.
const spoolSettle = time.Minute

// waitingSpools is #11632: the spools that wait for a person since newerThan, each under the id
// "Needs you" gives it (frontend lib/needsYou.ts needsYouItems).
//
//   - A loaded tray that no spool is linked to (#7143), and a spool out of its tray whose home
//     dry box waits for the next one (#7167; backend filament/spools.py _AWAITING_HOME), each
//     once spoolSettle has passed.
//   - A spool offered for the dry box that emptied (#11554), at once, with the label of the
//     button that accepts it. An offered spool's own dry box question is not listed.
//     An offer for an unknown tray counts too: spooloffers lists it while that tray is unknown.
func (s *Store) waitingSpools(ctx context.Context, newerThan time.Time) ([]waitingRequest, error) {
	out := []waitingRequest{}
	offered := []string{}
	if s.Offers != nil {
		listing, err := spooloffers.List(ctx, s.Pool, s.Offers)
		if err != nil {
			return nil, err
		}
		for _, o := range listing.Offers {
			offered = append(offered, o.Spool.ID)
			if o.Box != nil && o.CameOut.After(newerThan) {
				out = append(out, waitingRequest{ID: "spool-offer:" + o.ID, Reason: "spool_offer", Since: crud.Time(o.CameOut),
					OfferID: o.ID, AcceptLabel: "Put " + o.Spool.Code + " in " + o.Box.Name})
			}
		}
	}
	for _, q := range []struct {
		prefix, reason, sql string
		args                []any
	}{
		{"unknown_spool:", "unknown_spool", `SELECT id::text, first_seen_at FROM filament_unknown_trays
			WHERE first_seen_at > $1 AND first_seen_at <= now() - $2::interval
			ORDER BY first_seen_at DESC, id DESC LIMIT $3`, nil},
		{"home-return:", "home_return", `SELECT s.id::text, s.home_asked_at FROM filament_spools s
			WHERE s.home_asked_at > $1 AND s.home_asked_at <= now() - $2::interval
			AND s.archived_at IS NULL AND s.location_id IS NULL AND NOT (s.id = ANY($4::uuid[]))
			AND EXISTS (SELECT 1 FROM filament_locations l JOIN filament_location_kinds k ON k.id = l.kind_id
				WHERE l.id = s.home_location_id AND ` + spooloffers.LiveBox + `)
			ORDER BY s.home_asked_at DESC, s.id DESC LIMIT $3`, []any{offered}},
	} {
		rows, err := s.Pool.Query(ctx, q.sql, append([]any{newerThan, spoolSettle, grantRequestsMax}, q.args...)...)
		if err != nil {
			return nil, err
		}
		if err := collect(rows, func(id string, at time.Time) {
			out = append(out, waitingRequest{ID: q.prefix + id, Reason: q.reason, Since: crud.Time(at)})
		}); err != nil {
			return nil, err
		}
	}
	return out, nil
}
