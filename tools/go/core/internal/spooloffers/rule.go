// Package spooloffers is the event rule of the spool swap (#11554, design
// docs/superpowers/specs/2026-12-24-event-matching-design.md) and its routes.
//
// A spool comes out of an AMS slot, and within minutes another goes from its dry box into the
// AMS, or a slot shows a spool that ScadBuddy doesn't know. The rule offers the first spool for
// the box that emptied, or as that unknown spool. Nothing is moved or linked: a person takes an
// offer in the dry box window or the unknown spool window, whose own writes do the rest.
package spooloffers

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/eventrules"
)

const (
	// RuleName is the rule's name.
	RuleName = "spool_swap"
	// Source is the needs_you.changed source of the offers' list (core/events.py NeedsYouSource).
	Source = "spool_offers"
	// Window is how far apart the two moves can be. In production's ledger the gaps between an
	// unload and the load that follows it were 0 s to 79 s (read 2026-12-24).
	Window = 10 * time.Minute
	// Keep is how long an offer waits. A spool was put in the box that its successor left
	// twelve hours after it came out (S-57, 2026-12-21).
	Keep = 7 * 24 * time.Hour

	// KindBox offers the spool for a dry box, KindSlot as the unknown spool of a slot.
	KindBox  = "box"
	KindSlot = "slot"
)

// Rule is the spool swap.
func Rule() eventrules.Rule {
	return eventrules.Rule{
		Name: RuleName, Window: Window, Keep: Keep, Source: Source,
		Wants: []eventrules.Want{
			// moved, archived and restored end an offer or bring it back; the rest make one.
			{Kind: "spool.changed", Field: "event_kind", Values: []string{"unloaded", "loaded", "moved", "archived", "restored"},
				Take: []string{"event_id", "event_kind"}},
			{Kind: "needs_you.changed", Field: "source", Values: []string{"unknown_trays"}},
		},
		Match: match,
		Holds: holds,
	}
}

// match reads the ledger rows the events name, and the unknown trays, and pairs them.
func match(ctx context.Context, tx pgx.Tx, events []eventrules.Event) ([]eventrules.Match, error) {
	ids := []string{}
	for _, e := range events {
		if id := e.Text("event_id"); id != "" {
			ids = append(ids, id)
		}
	}
	outs, err := readOuts(ctx, tx, ids)
	if err != nil || len(outs) == 0 {
		return nil, err
	}
	boxes, err := readEmptied(ctx, tx, ids)
	if err != nil {
		return nil, err
	}
	slots, err := readAppeared(ctx, tx)
	if err != nil {
		return nil, err
	}
	found := []eventrules.Match{}
	for _, p := range pairs(outs, boxes, slots, Window) {
		found = append(found, eventrules.Match{Kind: p.kind(), Subject: p.Out.EventID, Key: p.key(), Data: p, At: p.at()})
	}
	return found, nil
}

func readOuts(ctx context.Context, tx pgx.Tx, ids []string) ([]Out, error) {
	res, err := tx.Query(ctx, `SELECT id::text, spool_id::text, at, printer_id::text, ams_id, tray_id
		FROM filament_spool_events
		WHERE id = ANY($1::uuid[]) AND kind = 'unloaded'
		  AND printer_id IS NOT NULL AND ams_id IS NOT NULL AND tray_id IS NOT NULL
		ORDER BY at, seq`, ids)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(res, func(r pgx.CollectableRow) (o Out, err error) {
		err = r.Scan(&o.EventID, &o.SpoolID, &o.At, &o.PrinterID, &o.AmsID, &o.TrayID)
		o.At = o.At.UTC()
		return o, err
	})
}

// liveBox is a live dry box, as the place l joined to its kind k: filament/dry_box.py BOX.
const liveBox = `k.dry_storage AND l.capacity = 1 AND l.archived_at IS NULL AND l.printer_id IS NULL`

// readEmptied reads the moves out of a dry box whose spool was loaded among the same events,
// at the move's time or later: the first such load. The person can take the spool out of the
// box's record before the AMS sees it, so the move and the load can be two events apart.
func readEmptied(ctx context.Context, tx pgx.Tx, ids []string) ([]Emptied, error) {
	res, err := tx.Query(ctx, `SELECT m.id::text, l.id::text, m.spool_id::text, i.at, i.printer_id::text, i.ams_id, i.tray_id
		FROM filament_spool_events m
		JOIN filament_locations l ON l.id::text = m.data->>'from'
		JOIN filament_location_kinds k ON k.id = l.kind_id
		CROSS JOIN LATERAL (
			SELECT e.at, e.printer_id, e.ams_id, e.tray_id FROM filament_spool_events e
			WHERE e.id = ANY($1::uuid[]) AND e.spool_id = m.spool_id AND e.kind = 'loaded' AND e.at >= m.at
			  AND e.printer_id IS NOT NULL AND e.ams_id IS NOT NULL AND e.tray_id IS NOT NULL
			ORDER BY e.at, e.seq LIMIT 1) i
		WHERE m.id = ANY($1::uuid[]) AND m.kind = 'moved' AND `+liveBox+`
		ORDER BY m.at, m.seq`, ids)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(res, func(r pgx.CollectableRow) (b Emptied, err error) {
		err = r.Scan(&b.EventID, &b.BoxID, &b.SpoolID, &b.At, &b.PrinterID, &b.AmsID, &b.TrayID)
		b.At = b.At.UTC()
		return b, err
	})
}

// readAppeared reads the slots that show a spool with no tag.
func readAppeared(ctx context.Context, tx pgx.Tx) ([]Appeared, error) {
	res, err := tx.Query(ctx, `SELECT id::text, first_seen_at FROM filament_unknown_trays
		WHERE tag_uid IS NULL AND tray_uuid IS NULL ORDER BY first_seen_at, id`)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(res, func(r pgx.CollectableRow) (a Appeared, err error) {
		err = r.Scan(&a.TrayID, &a.First)
		a.First = a.First.UTC()
		return a, err
	})
}

// saved is an offer with its pair.
type saved struct {
	eventrules.Offer
	pair Pair
}

func readSaved(offers []eventrules.Offer) ([]saved, error) {
	out := make([]saved, 0, len(offers))
	for _, o := range offers {
		s := saved{Offer: o}
		if err := json.Unmarshal(o.Data, &s.pair); err != nil {
			return nil, fmt.Errorf("spooloffers: the offer %s: %w", o.ID, err)
		}
		if s.pair.Emptied == nil && s.pair.Appeared == nil {
			return nil, fmt.Errorf("spooloffers: the offer %s names no place", o.ID)
		}
		out = append(out, s)
	}
	return out, nil
}

// holds gives the offers that still stand, one for each spool, box and slot (choose).
//
// The spool still waits when it is in stock with grams left, no person put it anywhere and no
// slot took it since it came out, and it is in no slot and no dry storage. A box is still
// offered when it is a live, empty dry box and the spool that left it is still in a slot: once
// that one is out, the question which spool goes into the box is asked for it. A slot is still
// offered while it shows the same unknown spool, and only for a spool with no Bambu tag, which
// the AMS would have read.
func holds(ctx context.Context, tx pgx.Tx, offers []eventrules.Offer) ([]eventrules.Offer, error) {
	all, err := readSaved(offers)
	if err != nil {
		return nil, err
	}
	var outs, boxes, trays, left []string
	for _, s := range all {
		outs = append(outs, s.pair.Out.EventID)
		if s.pair.Emptied != nil {
			boxes, left = append(boxes, s.pair.Emptied.BoxID), append(left, s.pair.Emptied.SpoolID)
		} else {
			trays = append(trays, s.pair.Appeared.TrayID)
		}
	}
	waiting, err := readWaiting(ctx, tx, outs)
	if err != nil {
		return nil, err
	}
	empty, err := set(ctx, tx, `SELECT l.id::text FROM filament_locations l JOIN filament_location_kinds k ON k.id = l.kind_id
		WHERE l.id = ANY($1::uuid[]) AND `+liveBox+`
		  AND NOT EXISTS (SELECT 1 FROM filament_spools s WHERE s.location_id = l.id AND s.archived_at IS NULL)`, boxes)
	if err != nil {
		return nil, err
	}
	loaded, err := set(ctx, tx, `SELECT s.id::text FROM filament_spools s JOIN filament_locations l ON l.id = s.location_id
		WHERE s.id = ANY($1::uuid[]) AND s.archived_at IS NULL AND l.printer_id IS NOT NULL`, left)
	if err != nil {
		return nil, err
	}
	unknown, err := set(ctx, tx, `SELECT id::text FROM filament_unknown_trays
		WHERE id = ANY($1::uuid[]) AND tag_uid IS NULL AND tray_uuid IS NULL`, trays)
	if err != nil {
		return nil, err
	}
	standing := []saved{}
	for _, s := range all {
		tagged, waits := waiting[s.pair.Out.EventID]
		switch {
		case !waits:
		case s.pair.Appeared != nil && (tagged || !unknown[s.pair.Appeared.TrayID]):
		case s.pair.Emptied != nil && (!empty[s.pair.Emptied.BoxID] || !loaded[s.pair.Emptied.SpoolID]):
		default:
			standing = append(standing, s)
		}
	}
	out := []eventrules.Offer{}
	for _, s := range choose(standing, func(s saved) Pair { return s.pair }) {
		out = append(out, s.Offer)
	}
	return out, nil
}

// readWaiting gives the unloads whose spool still waits, and whether that spool has a Bambu tag.
// A move to no place after the unload leaves it waiting: that is how a move into a place is
// undone.
func readWaiting(ctx context.Context, tx pgx.Tx, unloads []string) (map[string]bool, error) {
	res, err := tx.Query(ctx, `SELECT o.id::text, EXISTS (SELECT 1 FROM filament_tag_bindings b JOIN filament_tags t ON t.id = b.tag_id
			WHERE b.spool_id = s.id AND b.unbound_at IS NULL AND t.kind = 'bambu_mifare')
		FROM filament_spool_events o
		JOIN filament_spools s ON s.id = o.spool_id
		LEFT JOIN filament_locations l ON l.id = s.location_id
		LEFT JOIN filament_location_kinds k ON k.id = l.kind_id
		LEFT JOIN LATERAL (SELECT e.at, e.data->>'to' AS place FROM filament_spool_events e
			WHERE e.spool_id = s.id AND e.kind = 'moved' ORDER BY e.at DESC, e.seq DESC LIMIT 1) m ON true
		WHERE o.id = ANY($1::uuid[]) AND s.archived_at IS NULL
		  AND (s.grams_left IS NULL OR s.grams_left > 0)
		  AND l.printer_id IS NULL AND k.dry_storage IS NOT TRUE
		  AND NOT EXISTS (SELECT 1 FROM filament_spool_events e
			WHERE e.spool_id = s.id AND e.kind IN ('loaded', 'unloaded') AND (e.at, e.seq) > (o.at, o.seq))
		  AND (m.at IS NULL OR m.at <= o.at OR m.place IS NULL)`, unloads)
	if err != nil {
		return nil, err
	}
	defer res.Close()
	out := map[string]bool{}
	for res.Next() {
		var id string
		var tagged bool
		if err := res.Scan(&id, &tagged); err != nil {
			return nil, err
		}
		out[id] = tagged
	}
	return out, res.Err()
}

func set(ctx context.Context, tx pgx.Tx, sql string, ids []string) (map[string]bool, error) {
	out := map[string]bool{}
	if len(ids) == 0 {
		return out, nil
	}
	res, err := tx.Query(ctx, sql, ids)
	if err != nil {
		return nil, err
	}
	found, err := pgx.CollectRows(res, pgx.RowTo[string])
	for _, id := range found {
		out[id] = true
	}
	return out, err
}
