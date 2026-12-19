package costing

import (
	"context"
	"errors"
	"math/big"
	"strings"
	"testing"
)

// offer makes a supplier's offer of a new item with the pack size given; with a label
// weight it is a filament item with a spool type of that weight.
func (f *fixture) offer(pack string, labelG int) string {
	f.t.Helper()
	ctx := context.Background()
	var item string
	if err := f.pool.QueryRow(ctx, `INSERT INTO items (kind_id, name) VALUES ('filament', 'I ' || gen_random_uuid())
		RETURNING id::text`).Scan(&item); err != nil {
		f.t.Fatal(err)
	}
	if labelG > 0 {
		if _, err := f.pool.Exec(ctx, `WITH m AS (INSERT INTO filament_materials (name) VALUES ('PLA ' || gen_random_uuid()) RETURNING id)
			INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name, item_id)
			SELECT 'T' || gen_random_uuid(), id, '#FF0000FF', $2, 'Red', $1::uuid FROM m`, item, labelG); err != nil {
			f.t.Fatal(err)
		}
	}
	var id string
	if err := f.pool.QueryRow(ctx, `WITH s AS (INSERT INTO suppliers (name) VALUES ('S ' || gen_random_uuid()) RETURNING id)
		INSERT INTO supplier_offers (supplier_id, item_id, sku, pack_size) SELECT id, $1::uuid, 'SKU', $2::numeric FROM s
		RETURNING id::text`, item, pack).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

// point adds a manual price point and gives its id; at is its created_at.
func (f *fixture) point(offer, price, currency, on, at string) string {
	f.t.Helper()
	var id string
	if err := f.pool.QueryRow(context.Background(), `INSERT INTO offer_price_points (offer_id, price, currency, on_date, source, created_at)
		VALUES ($1::uuid, $2::numeric, $3, $4::date, 'manual', $5::timestamptz) RETURNING id::text`,
		offer, price, currency, on, at).Scan(&id); err != nil {
		f.t.Fatal(err)
	}
	return id
}

func (f *fixture) newest(ids ...string) []*PricePoint {
	f.t.Helper()
	got, err := NewestPrices(context.Background(), f.pool, ids)
	if err != nil {
		f.t.Fatal(err)
	}
	if len(got) != len(ids) {
		f.t.Fatalf("answers = %d, want %d", len(got), len(ids))
	}
	return got
}

func TestTheNewestPointIsTheNewestByDate(t *testing.T) {
	f := newFixture(t)
	o := f.offer("1", 1000)
	f.point(o, "30", "USD", "2026-11-01", "2026-11-05T00:00:00Z")
	want := f.point(o, "20", "USD", "2026-11-02", "2026-11-01T00:00:00Z")
	if p := f.newest(o)[0]; p == nil || p.ID != want || p.Price != "20.0000" || p.OnDate != "2026-11-02" ||
		p.Source != "manual" || p.OfferID != o {
		t.Fatalf("%+v", p)
	}
}

func TestAPointOfTheSameDateIsChosenByWhenItWasWrittenThenByID(t *testing.T) {
	f := newFixture(t)
	o := f.offer("1", 1000)
	f.point(o, "30", "USD", "2026-11-02", "2026-11-01T00:00:00Z")
	later := f.point(o, "20", "USD", "2026-11-02", "2026-11-03T00:00:00Z")
	if p := f.newest(o)[0]; p == nil || p.ID != later {
		t.Fatalf("by created_at: %+v", p)
	}
	twin := f.point(o, "25", "USD", "2026-11-02", "2026-11-03T00:00:00Z")
	high := later
	if twin > later {
		high = twin
	}
	if p := f.newest(o)[0]; p == nil || p.ID != high {
		t.Fatalf("by id descending: %+v, want %s", p, high)
	}
}

func TestNoPointAndNoOfferAreNil(t *testing.T) {
	f := newFixture(t)
	bare := f.offer("1", 1000)
	priced := f.offer("1", 1000)
	f.point(priced, "20", "USD", "2026-11-02", "2026-11-02T00:00:00Z")
	got := f.newest(bare, priced, "6f1d1c0e-5b7a-4a52-9c1e-0d3c7a9b2e11")
	if got[0] != nil || got[1] == nil || got[1].OfferID != priced || got[2] != nil {
		t.Fatalf("%+v", got)
	}
}

func TestABadOfferIDFailsBeforeAnyRead(t *testing.T) {
	_, err := NewestPrices(context.Background(), noReads{t}, []string{"nope"})
	if !errors.Is(err, ErrBadOfferID) {
		t.Fatalf("err = %v", err)
	}
}

func TestAnOfferIDIsReadAsPydanticReadsAUUID(t *testing.T) {
	f := newFixture(t)
	o := f.offer("1", 1000)
	f.point(o, "20", "USD", "2026-11-02", "2026-11-02T00:00:00Z")
	if p := f.newest(strings.ToUpper(strings.ReplaceAll(o, "-", "")))[0]; p == nil || p.OfferID != o {
		t.Fatalf("%+v", p)
	}
}

func TestAPointInAnotherCurrencyIsStillNewestAndSaysItsCurrency(t *testing.T) {
	f := newFixture(t)
	o := f.offer("1", 1000)
	f.point(o, "20", "USD", "2026-11-01", "2026-11-01T00:00:00Z")
	f.point(o, "18", "EUR", "2026-11-02", "2026-11-02T00:00:00Z")
	if p := f.newest(o)[0]; p == nil || p.Currency != "EUR" || p.Price != "18.0000" {
		t.Fatalf("%+v", p)
	}
}

func TestAPointIsPricedPerUnitAndPerKgHalfToEven(t *testing.T) {
	f := newFixture(t)
	o := f.offer("2", 1000)
	f.point(o, "21.4001", "USD", "2026-11-02", "2026-11-02T00:00:00Z")
	p := f.newest(o)[0]
	if p == nil || p.PricePerUnit != "10.7000" || p.PricePerKg == nil || *p.PricePerKg != "10.7000" {
		t.Fatalf("%+v", p)
	}
}

func TestAnItemWithNoSpoolTypeHasNoPricePerKg(t *testing.T) {
	f := newFixture(t)
	o := f.offer("100", 0)
	f.point(o, "5", "USD", "2026-11-02", "2026-11-02T00:00:00Z")
	if p := f.newest(o)[0]; p == nil || p.PricePerUnit != "0.0500" || p.PricePerKg != nil {
		t.Fatalf("%+v", p)
	}
}

func TestNoOffersReadNothing(t *testing.T) {
	got, err := NewestPrices(context.Background(), noReads{t}, nil)
	if err != nil || len(got) != 0 {
		t.Fatalf("%v %v", got, err)
	}
}

func rat(s string) *big.Rat {
	r, _ := new(big.Rat).SetString(s)
	return r
}

func TestPerUnitAndPerKgRoundOnceHalfToEven(t *testing.T) {
	for _, c := range []struct{ price, pack, unit string }{
		{"21.4001", "2", "10.7000"},
		{"21.4003", "2", "10.7002"},
		{"1", "3", "0.3333"},
		{"2", "3", "0.6667"},
	} {
		if got := PerUnit(rat(c.price), rat(c.pack)); got != c.unit {
			t.Errorf("PerUnit(%s, %s) = %s, want %s", c.price, c.pack, got, c.unit)
		}
	}
	// 21.4001 per 2 packs of 1000 g is 10.70005 per kg, a tie at the 5th place.
	if got := PerKg(rat("21.4001"), rat("2"), 1000); got != "10.7000" {
		t.Errorf("PerKg = %s", got)
	}
	if got := PerKg(rat("0.75"), rat("1"), 750); got != "1.0000" {
		t.Errorf("PerKg = %s", got)
	}
	if got := PerKg(rat("19.99"), rat("1"), 1000); got != "19.9900" {
		t.Errorf("PerKg = %s", got)
	}
}

func TestTheOrdersAreEachOthersReverse(t *testing.T) {
	if NewestFirst != "pp.on_date DESC, pp.created_at DESC, pp.id DESC" || OldestFirst != "pp.on_date, pp.created_at, pp.id" {
		t.Fatalf("%q %q", NewestFirst, OldestFirst)
	}
}

func TestRound4KeepsTheSign(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"-0.00005", "0.0000"},
		{"-0.00015", "-0.0002"},
		{"-1.23455", "-1.2346"},
		{"-1.23445", "-1.2344"},
		{"-2", "-2.0000"},
		{"1.23455", "1.2346"},
	} {
		if got := Round4(rat(c.in)); got != c.want {
			t.Errorf("Round4(%s) = %s, want %s", c.in, got, c.want)
		}
	}
}

func TestPerUnitRoundedTellsAQuotientThatDropsDigits(t *testing.T) {
	rat := func(s string) *big.Rat { r, _ := new(big.Rat).SetString(s); return r }
	cases := []struct {
		price, pack string
		labelG      int64
		unit, kg    bool
	}{
		{"10", "4", 1000, false, false}, // 2.5 and 2.5
		{"10", "3", 1000, true, true},   // 3.333… repeats
		{"1", "32", 1000, true, true},   // 0.03125 has five places
		{"25", "1", 750, false, true},   // 25 a spool, 33.333… a kg
	}
	for _, c := range cases {
		if got := PerUnitRounded(rat(c.price), rat(c.pack)); got != c.unit {
			t.Errorf("PerUnitRounded(%s, %s) = %v, want %v", c.price, c.pack, got, c.unit)
		}
		if got := PerKgRounded(rat(c.price), rat(c.pack), c.labelG); got != c.kg {
			t.Errorf("PerKgRounded(%s, %s, %d) = %v, want %v", c.price, c.pack, c.labelG, got, c.kg)
		}
	}
}
