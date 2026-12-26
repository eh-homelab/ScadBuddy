package notify

import (
	"testing"
	"time"
)

const (
	tray    = "5d0c8f1e-0000-4000-8000-0000000071aa"
	dry     = "5d0c8f1e-0000-4000-8000-0000000000b1"
	slot    = "5d0c8f1e-0000-4000-8000-0000000000b2"
	outRed  = "5d0c8f1e-0000-4000-8000-0000000000a1"
	inGreen = "5d0c8f1e-0000-4000-8000-0000000000a2"
	offerID = "5d0c8f1e-0000-4000-8000-0000000000c1"
	// unknownID is the unknown tray of slotOffer.
	unknownID = "5d0c8f1e-0000-4000-8000-0000000000d4"
)

// swap is a red spool that came out of an AMS slot, asked which spool goes into its home box,
// as the green one went into that slot from the box, all `ago` before now.
func swap(a *api, ago string) {
	a.sql(`INSERT INTO printers (id, serial, name, model) VALUES ($1, 'SN1', '3DP', 'H2C')`, tray)
	a.sql(`INSERT INTO filament_locations (id, name, kind_id, capacity, printer_id, ams_id, tray_id) VALUES
		($1, 'Dry box 9', (SELECT id FROM filament_location_kinds WHERE name = 'Dry box'), 1, NULL, NULL, NULL),
		($2, 'Slot', (SELECT id FROM filament_location_kinds WHERE name = 'AMS'), NULL, $3, 2, 1)`, dry, slot, tray)
	a.sql(`INSERT INTO filament_spools (id, number, material_id, rgba, label_weight_g, location_id, home_location_id, home_asked_at)
		OVERRIDING SYSTEM VALUE
		SELECT v.id::uuid, v.number, m.id, '#FF0000FF', 1000, v.place::uuid, $1::uuid, v.asked FROM filament_materials m,
		(VALUES ($2, 88, NULL, now() - $5::interval), ($3, 37, $4, NULL)) v (id, number, place, asked)
		WHERE m.name = 'PLA'`, dry, outRed, inGreen, slot, ago)
}

// offers is the offer the event rule makes of the swap (internal/spooloffers Pair).
func offers(a *api, ago string) {
	a.sql(`INSERT INTO filament_spool_events (id, spool_id, at, kind, printer_id, ams_id, tray_id, data) VALUES
		('5d0c8f1e-0000-4000-8000-0000000000e1', $1, now() - $3::interval, 'unloaded', $2, 2, 1, '{}')`, outRed, tray, ago)
	a.sql(`INSERT INTO event_offers (id, rule, kind, subject, key, at, data)
		SELECT $1, 'spool_swap', 'box', 's', 'k', e.at, jsonb_build_object(
			'out', jsonb_build_object('EventID', e.id, 'SpoolID', $2::text, 'At', e.at, 'PrinterID', $3::text, 'AmsID', 2, 'TrayID', 1),
			'emptied', jsonb_build_object('EventID', e.id, 'BoxID', $4::text, 'SpoolID', $5::text, 'At', e.at,
				'PrinterID', $3::text, 'AmsID', 2, 'TrayID', 1))
		FROM filament_spool_events e WHERE e.kind = 'unloaded'`, offerID, outRed, tray, dry, inGreen)
}

// slotOffer is the offer of the spool that came out for an unknown spool in another slot
// (internal/spooloffers Pair), which that slot shows since `shown` before now.
func slotOffer(a *api, ago, shown string) {
	a.sql(`INSERT INTO filament_unknown_trays (id, printer_id, ams_id, tray_id, material, first_seen_at, seen_at)
		VALUES ($1, $2, 0, 3, 'PLA', now() - $3::interval, now())`, unknownID, tray, shown)
	a.sql(`INSERT INTO filament_spool_events (id, spool_id, at, kind, printer_id, ams_id, tray_id, data) VALUES
		('5d0c8f1e-0000-4000-8000-0000000000e2', $1, now() - $3::interval, 'unloaded', $2, 2, 1, '{}')`, outRed, tray, ago)
	a.sql(`INSERT INTO event_offers (id, rule, kind, subject, key, at, data)
		SELECT $1, 'spool_swap', 'slot', 's', 'k', u.first_seen_at, jsonb_build_object(
			'out', jsonb_build_object('EventID', e.id, 'SpoolID', $2::text, 'At', e.at, 'PrinterID', $3::text, 'AmsID', 2, 'TrayID', 1),
			'appeared', jsonb_build_object('TrayID', u.id, 'First', u.first_seen_at))
		FROM filament_spool_events e, filament_unknown_trays u WHERE e.kind = 'unloaded' AND u.id = $4`, offerID, outRed, tray, unknownID)
}

func waitingIDs(a *api) []string {
	a.t.Helper()
	out := []string{}
	for _, r := range a.ok("GET", "/push/waiting", nil)["requests"].([]any) {
		out = append(out, r.(map[string]any)["id"].(string))
	}
	return out
}

func TestASpoolOfferWaitsAtOnceInPlaceOfItsDryBoxQuestion(t *testing.T) {
	a := held(t)
	swap(a, "2 minutes")
	expect(t, waitingIDs(a), []string{"home-return:" + outRed})
	offers(a, "2 minutes")
	got := a.ok("GET", "/push/waiting", nil)["requests"].([]any)
	if len(got) != 1 {
		t.Fatal(got)
	}
	row := got[0].(map[string]any)
	since, _ := row["since"].(string)
	if at, err := time.Parse(time.RFC3339Nano, since); err != nil || time.Since(at) > 3*time.Minute {
		t.Fatal(since, err)
	}
	delete(row, "since")
	expect(t, row, map[string]any{"id": "spool-offer:" + offerID, "reason": "spool_offer", "offer_id": offerID,
		"accept_label": "Put S-88 in Dry box 9"})
	// The spool went into the box: nothing waits.
	a.sql(`UPDATE filament_spools SET location_id = $1, home_asked_at = NULL WHERE id = $2`, dry, outRed)
	expect(t, waitingIDs(a), []string{})
}

// needsYouItems (frontend lib/needsYou.ts) shows a slot's offer on its unknown tray in place of
// the spool's dry box question. The offer ends with that tray (spooloffers holds), so the
// question waits again once the tray is answered or shows a tag. A tray that shows a tag and
// still has its row waits itself, as in "Needs you": no spool is linked to it.
func TestASlotOfferTakesTheDryBoxQuestionOnlyWhileItsTrayIsUnknown(t *testing.T) {
	for name, c := range map[string]struct {
		end  string
		want []string
	}{
		"the tray is answered": {`DELETE FROM filament_unknown_trays WHERE id = $1`, []string{"home-return:" + outRed}},
		"the tray shows a tag": {`UPDATE filament_unknown_trays SET tag_uid = 'A1B2C3D4E5F60708' WHERE id = $1`,
			[]string{"unknown_spool:" + unknownID, "home-return:" + outRed}},
	} {
		t.Run(name, func(t *testing.T) {
			a := held(t)
			swap(a, "5 minutes")
			slotOffer(a, "5 minutes", "2 minutes")
			expect(t, waitingIDs(a), []string{"unknown_spool:" + unknownID})
			a.sql(c.end, unknownID)
			expect(t, waitingIDs(a), c.want)
		})
	}
}

// "Needs you" shows a tray that has not settled in place of the question, so the question is not
// listed in that time. The tray is, once it settled.
func TestASlotOfferOfATrayThatHasNotSettledListsNothing(t *testing.T) {
	a := held(t)
	swap(a, "5 minutes")
	slotOffer(a, "5 minutes", "5 seconds")
	expect(t, waitingIDs(a), []string{})
	a.sql(`UPDATE filament_unknown_trays SET first_seen_at = now() - interval '2 minutes' WHERE id = $1`, unknownID)
	expect(t, waitingIDs(a), []string{"unknown_spool:" + unknownID})
}

func TestAnUnknownSpoolAndADryBoxWaitOnceTheySettled(t *testing.T) {
	a := held(t)
	swap(a, "10 seconds")
	unknown := func(id string, slot int, ago string) {
		a.sql(`INSERT INTO filament_unknown_trays (id, printer_id, ams_id, tray_id, material, first_seen_at, seen_at)
			VALUES ($1, $2, 0, $3, 'PLA', now() - $4::interval, now())`, id, tray, slot, ago)
	}
	unknown("5d0c8f1e-0000-4000-8000-0000000000d1", 0, "5 seconds")
	unknown("5d0c8f1e-0000-4000-8000-0000000000d2", 1, "2 minutes")
	unknown("5d0c8f1e-0000-4000-8000-0000000000d3", 2, "25 hours")
	expect(t, waitingIDs(a), []string{"unknown_spool:5d0c8f1e-0000-4000-8000-0000000000d2"})
	a.sql(`UPDATE filament_spools SET home_asked_at = now() - interval '2 minutes' WHERE id = $1`, outRed)
	expect(t, waitingIDs(a), []string{"unknown_spool:5d0c8f1e-0000-4000-8000-0000000000d2", "home-return:" + outRed})
	// A home that is no live dry box asks nothing.
	a.sql(`UPDATE filament_locations SET archived_at = now() WHERE id = $1`, dry)
	expect(t, waitingIDs(a), []string{"unknown_spool:5d0c8f1e-0000-4000-8000-0000000000d2"})
}
