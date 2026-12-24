package spooloffers

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/eventrules"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

var ctx = context.Background()

const printerID = "5d0c8f1e-0000-4000-8000-0000000071aa"

// shop is a test database with one printer, AMS-C, that books what capture.py books.
type shop struct {
	t      *testing.T
	pool   *pgxpool.Pool
	offers *eventrules.Offers
	// now is when the next report comes.
	now time.Time
}

func newShop(t *testing.T) *shop {
	t.Helper()
	pool := testdb.New(t)
	offers, err := eventrules.NewOffers(pool, nil, Rule())
	if err != nil {
		t.Fatal(err)
	}
	s := &shop{t: t, pool: pool, offers: offers, now: time.Now().UTC().Add(-time.Hour).Truncate(time.Microsecond)}
	s.exec(`INSERT INTO printers (id, serial, name, model) VALUES ($1, 'SN1', '3DP', 'H2C')`, printerID)
	for tray := range 4 {
		s.exec(`INSERT INTO filament_locations (name, kind_id, printer_id, ams_id, tray_id)
			VALUES ($1, (SELECT id FROM filament_location_kinds WHERE name = 'AMS'), $2, 2, $3)`,
			fmt.Sprintf("3DP AMS-C slot %d", tray+1), printerID, tray)
	}
	return s
}

func (s *shop) exec(sql string, args ...any) {
	s.t.Helper()
	if _, err := s.pool.Exec(ctx, sql, args...); err != nil {
		s.t.Fatal(err)
	}
}

func (s *shop) text(sql string, args ...any) string {
	s.t.Helper()
	var out string
	if err := s.pool.QueryRow(ctx, sql, args...).Scan(&out); err != nil {
		s.t.Fatal(err)
	}
	return out
}

func (s *shop) after(d time.Duration) { s.now = s.now.Add(d) }

func (s *shop) spool() string {
	s.t.Helper()
	return s.text(`INSERT INTO filament_spools (material_id, rgba, label_weight_g, grams_left)
		VALUES ((SELECT id FROM filament_materials WHERE name = 'PLA'), '#FF0000FF', 1000, 500) RETURNING id::text`)
}

func (s *shop) box(name string) string {
	s.t.Helper()
	return s.text(`INSERT INTO filament_locations (name, kind_id, capacity)
		VALUES ($1, (SELECT id FROM filament_location_kinds WHERE name = 'Dry box'), 1) RETURNING id::text`, name)
}

func (s *shop) shelf() string {
	s.t.Helper()
	return s.text(`INSERT INTO filament_locations (name, kind_id)
		VALUES ('Shelf 1', (SELECT id FROM filament_location_kinds WHERE name = 'Shelf')) RETURNING id::text`)
}

func (s *shop) slot(tray int) string {
	s.t.Helper()
	return s.text(`SELECT id::text FROM filament_locations WHERE printer_id = $1 AND tray_id = $2`, printerID, tray)
}

// move books a move at now, as LocationStore.move_on does; place "" is no place.
func (s *shop) move(spool, place string) {
	s.t.Helper()
	var to *string
	if place != "" {
		to = &place
	}
	s.exec(`WITH was AS (SELECT location_id FROM filament_spools WHERE id = $1),
		moved AS (UPDATE filament_spools SET location_id = $2::uuid WHERE id = $1)
		INSERT INTO filament_spool_events (spool_id, at, kind, source, data)
		SELECT $1, $3, 'moved', 'person', jsonb_build_object('from', location_id, 'to', $2::text) FROM was`, spool, to, s.now)
}

func (s *shop) event(spool, kind string, tray int) {
	s.t.Helper()
	s.exec(`INSERT INTO filament_spool_events (spool_id, at, kind, printer_id, ams_id, tray_id)
		VALUES ($1, $2, $3, $4, 2, $5)`, spool, s.now, kind, printerID, tray)
}

func (s *shop) load(spool string, tray int) {
	s.t.Helper()
	s.event(spool, "loaded", tray)
	s.move(spool, s.slot(tray))
}

// unload takes the spool out of tray; back is the place capture puts it back in, "" for none.
func (s *shop) unload(spool string, tray int, back string) {
	s.t.Helper()
	s.event(spool, "unloaded", tray)
	s.move(spool, back)
}

func (s *shop) unknown(tray int) string {
	s.t.Helper()
	return s.text(`INSERT INTO filament_unknown_trays (printer_id, ams_id, tray_id, material, first_seen_at, seen_at)
		VALUES ($1, 2, $2, 'PLA', $3, $3) RETURNING id::text`, printerID, tray, s.now)
}

// keep reads the log as the subscriber does and keeps every event in the fake workflow.
type keep struct{ held []eventrules.Event }

func (k *keep) Signal(_ context.Context, _ eventrules.Rule, events []eventrules.Event) error {
	k.held = append(k.held, events...)
	return nil
}

// look runs the subscriber over the whole log and has the rule look at what it wants.
func (s *shop) look() eventrules.MatchResult {
	s.t.Helper()
	s.exec(`UPDATE event_subscribers SET seq = 0 WHERE name = $1`, eventrules.Subscriber)
	k := &keep{}
	if _, err := eventrules.Apply(ctx, s.pool, k, []eventrules.Rule{Rule()}, eventrules.Options{Batch: 10000}); err != nil {
		s.t.Fatal(err)
	}
	got, err := s.offers.Look(ctx, RuleName, k.held)
	if err != nil {
		s.t.Fatal(err)
	}
	return got
}

func (s *shop) list() []Offer {
	s.t.Helper()
	got, err := List(ctx, s.pool, s.offers)
	if err != nil {
		s.t.Fatal(err)
	}
	return got.Offers
}

// want checks that the list holds one offer, of spool for the box or the tray place.
func (s *shop) want(kind, spool, place string) Offer {
	s.t.Helper()
	got := s.list()
	if len(got) != 1 {
		s.t.Fatalf("%d offers: %+v", len(got), got)
	}
	o := got[0]
	where := ""
	if o.Box != nil {
		where = o.Box.ID
	} else if o.Tray != nil {
		where = o.Tray.ID
	}
	if o.Kind != kind || o.Spool.ID != spool || where != place {
		s.t.Fatalf("%s of %s for %s, want %s of %s for %s", o.Kind, o.Spool.ID, where, kind, spool, place)
	}
	return o
}

func (s *shop) none(when string) {
	s.t.Helper()
	if got := s.list(); len(got) != 0 {
		s.t.Fatalf("%s: %+v", when, got)
	}
}

// swap is the owner's case: red in a slot, green out of its box into the same slot.
func (s *shop) swap() (red, green, box string) {
	s.t.Helper()
	red, green, box = s.spool(), s.spool(), s.box("Dry box 9")
	s.move(green, box)
	s.load(red, 1)
	s.after(20 * time.Minute)
	s.unload(red, 1, "")
	s.load(green, 1)
	return red, green, box
}

func TestTheSpoolThatCameOutIsOfferedForTheBoxThatEmptied(t *testing.T) {
	s := newShop(t)
	red, green, box := s.swap()
	if got := s.look(); got.New != 1 || got.Shown != 1 || !got.Changed {
		t.Fatalf("%+v", got)
	}
	o := s.want(KindBox, red, box)
	number := func(id string) string { return s.text(`SELECT 'S-' || number FROM filament_spools WHERE id = $1`, id) }
	if o.Spool.Code != number(red) || o.Box.LeftBy != (Spool{ID: green, Code: number(green)}) || o.Box.Name != "Dry box 9" ||
		o.Box.Code != s.text(`SELECT 'L-' || number FROM filament_locations WHERE id = $1`, box) ||
		o.CameFrom != (Slot{Printer: "3DP", Slot: "AMS-C slot 2"}) || !o.CameOut.Equal(s.now) {
		t.Errorf("%+v %+v", o, o.Box)
	}
}

func TestTheOfferWaitsForHoursAndGoesWhenItIsTaken(t *testing.T) {
	s := newShop(t)
	red, _, box := s.swap()
	s.look()
	// The window is long over; a later look holds only later events.
	s.after(30 * time.Minute)
	s.want(KindBox, red, box)
	s.move(red, box)
	s.none("red is in the box")
	if got := s.look(); got != (eventrules.MatchResult{Changed: true}) {
		t.Errorf("%+v", got)
	}
}

func TestAnUndoneMoveBringsTheOfferBack(t *testing.T) {
	s := newShop(t)
	red, _, box := s.swap()
	s.look()
	s.after(time.Minute)
	s.move(red, box)
	s.none("red is in the box")
	s.after(time.Minute)
	s.move(red, "")
	s.want(KindBox, red, box)
}

func TestTheOfferGoesWhenTheSpoolOrTheBoxIsElsewhere(t *testing.T) {
	for name, act := range map[string]func(s *shop, red, green, box string){
		"red is on a shelf":      func(s *shop, red, _, _ string) { s.move(red, s.shelf()) },
		"red is in a slot again": func(s *shop, red, _, _ string) { s.load(red, 3) },
		"red is archived": func(s *shop, red, _, _ string) {
			s.exec(`UPDATE filament_spools SET archived_at = now() WHERE id = $1`, red)
		},
		"red is empty": func(s *shop, red, _, _ string) {
			s.exec(`UPDATE filament_spools SET grams_left = 0 WHERE id = $1`, red)
		},
		"another spool is in the box": func(s *shop, _, _, box string) { s.move(s.spool(), box) },
		"the box is archived": func(s *shop, _, _, box string) {
			s.exec(`UPDATE filament_locations SET archived_at = now() WHERE id = $1`, box)
		},
		"the box is no dry box": func(s *shop, _, _, box string) {
			s.exec(`UPDATE filament_locations SET capacity = 4 WHERE id = $1`, box)
		},
		"green is out of its slot too": func(s *shop, _, green, _ string) { s.unload(green, 1, "") },
	} {
		t.Run(name, func(t *testing.T) {
			s := newShop(t)
			red, green, box := s.swap()
			s.look()
			s.want(KindBox, red, box)
			s.after(time.Hour)
			act(s, red, green, box)
			s.none(name)
		})
	}
}

func TestASpoolThatCaptureSentBackToItsShelfIsOffered(t *testing.T) {
	s := newShop(t)
	red, green, box, shelf := s.spool(), s.spool(), s.box("Dry box 9"), s.shelf()
	s.move(green, box)
	s.load(red, 1)
	s.after(20 * time.Minute)
	s.unload(red, 1, shelf)
	s.load(green, 1)
	s.look()
	s.want(KindBox, red, box)
}

func TestTheUnknownSpoolThatAppearsIsOfferedAsTheOneThatCameOut(t *testing.T) {
	s := newShop(t)
	red, _, box := s.swap()
	s.look()
	s.want(KindBox, red, box)
	s.after(40 * time.Second)
	tray := s.unknown(3)
	s.look()
	o := s.want(KindSlot, red, tray)
	if o.Tray.Slot != (Slot{Printer: "3DP", Slot: "AMS-C slot 4"}) || o.Box != nil {
		t.Errorf("%+v", o)
	}
	// A no to the slot leaves the box; a no to that leaves nothing.
	for _, next := range []string{KindBox, ""} {
		if found, err := s.offers.Dismiss(ctx, RuleName, s.list()[0].ID, "local"); err != nil || !found {
			t.Fatal(found, err)
		}
		if next == "" {
			s.none("both dismissed")
		} else {
			s.want(next, red, box)
		}
	}
}

func TestATaggedSpoolIsNoUnknownSpool(t *testing.T) {
	s := newShop(t)
	red, _, box := s.swap()
	s.exec(`WITH t AS (INSERT INTO filament_tags (kind, tray_uuid) VALUES ('bambu_mifare', 'A1B2C3D4E5F60718293A4B5C6D7E8F90') RETURNING id)
		INSERT INTO filament_tag_bindings (tag_id, spool_id) SELECT id, $1 FROM t`, red)
	s.after(40 * time.Second)
	s.unknown(3)
	s.look()
	s.want(KindBox, red, box)
}

func TestAnUnknownTrayThatIsAnsweredTakesItsOfferAway(t *testing.T) {
	s := newShop(t)
	red := s.spool()
	s.load(red, 1)
	s.after(20 * time.Minute)
	s.unload(red, 1, "")
	s.after(time.Minute)
	tray := s.unknown(3)
	s.look()
	s.want(KindSlot, red, tray)
	s.exec(`DELETE FROM filament_unknown_trays WHERE id = $1`, tray)
	s.none("the slot is empty")
}

func TestABoxThatWasEmptiedByHandFirstIsOffered(t *testing.T) {
	// The person scans green out of its box, and the AMS sees it two minutes later.
	s := newShop(t)
	red, green, box := s.spool(), s.spool(), s.box("Dry box 9")
	s.move(green, box)
	s.load(red, 1)
	s.after(20 * time.Minute)
	s.move(green, "")
	s.after(2 * time.Minute)
	s.unload(red, 1, "")
	s.load(green, 1)
	s.look()
	s.want(KindBox, red, box)
}

func TestABoxLeftForAShelfIsNotOffered(t *testing.T) {
	s := newShop(t)
	red, green, box := s.spool(), s.spool(), s.box("Dry box 9")
	s.move(green, box)
	s.load(red, 1)
	s.after(20 * time.Minute)
	s.unload(red, 1, "")
	s.move(green, s.shelf())
	if got := s.look(); got != (eventrules.MatchResult{}) {
		t.Errorf("%+v", got)
	}
}

func TestTheRuleTakesIdsOnly(t *testing.T) {
	s := newShop(t)
	s.swap()
	s.unknown(3)
	s.exec(`UPDATE event_subscribers SET seq = 0 WHERE name = $1`, eventrules.Subscriber)
	k := &keep{}
	if _, err := eventrules.Apply(ctx, s.pool, k, []eventrules.Rule{Rule()}, eventrules.Options{}); err != nil {
		t.Fatal(err)
	}
	kinds := map[string]int{}
	for _, e := range k.held {
		kinds[e.Kind]++
		for name := range e.Fields {
			if name != "event_id" && name != "event_kind" {
				raw, _ := json.Marshal(e)
				t.Errorf("%s", raw)
			}
		}
	}
	if kinds["spool.changed"] == 0 || kinds["needs_you.changed"] == 0 || len(kinds) != 2 {
		t.Errorf("%v", kinds)
	}
}
