package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

const noSuchID = "00000000-0000-0000-0000-000000000001"

func newSupplier(t *testing.T, pool *pgxpool.Pool, name string) string {
	t.Helper()
	return must(inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.Supplier, error) {
		return CreateSupplier(ctx, tx, wire.SupplierInput{Name: name})
	})).ID
}

func newOffer(t *testing.T, pool *pgxpool.Pool, supplier, item, sku string) string {
	t.Helper()
	var id string
	if err := pool.QueryRow(context.Background(), `INSERT INTO supplier_offers (supplier_id, item_id, sku, pack_size)
		VALUES ($1, $2, $3, 10) RETURNING id::text`, supplier, item, sku).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func newDraft(t *testing.T, pool *pgxpool.Pool, supplier string, lines ...wire.InvoiceLineInput) wire.InvoiceDetail {
	t.Helper()
	return must(inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.InvoiceDetail, error) {
		_, d, err := CreateInvoice(ctx, tx, wire.InvoiceInput{SupplierID: supplier, InvoiceDate: "2026-11-01", Currency: "USD",
			Subtotal: "5", Total: "5", Lines: lines})
		return d, err
	}))
}

func replaceLines(t *testing.T, pool *pgxpool.Pool, invoice string, lines ...wire.InvoiceLineInput) (wire.InvoiceDetail, error) {
	t.Helper()
	return inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.InvoiceDetail, error) {
		return ReplaceLines(ctx, tx, invoice, lines)
	})
}

// A line that would book money or stock wrongly is refused with its position and its reason,
// and the draft keeps the lines it had.
func TestALineIsRefusedByItsPosition(t *testing.T) {
	pool, items := testdb.New(t), itemStore()
	shop, other := newSupplier(t, pool, "Shop"), newSupplier(t, pool, "Other")
	bolt := must(createItem(t, pool, items, wire.ItemInput{KindID: "hardware", Name: "Bolt"}))
	nut := must(createItem(t, pool, items, wire.ItemInput{KindID: "hardware", Name: "Nut"}))
	offer, theirs := newOffer(t, pool, shop, bolt.ID, "B-3"), newOffer(t, pool, other, bolt.ID, "B-3")
	good := wire.InvoiceLineInput{Description: "Bolts", Quantity: 1, UnitPrice: "5"}
	draft := newDraft(t, pool, shop, good)

	for _, c := range []struct {
		name, code, detail string
		set                func(l *wire.InvoiceLineInput)
	}{
		{"no description", "bad_input", "description is not blank", func(l *wire.InvoiceLineInput) { l.Description = " \t" }},
		{"no pack", "bad_input", "quantity is 1 to 1000", func(l *wire.InvoiceLineInput) { l.Quantity = 0 }},
		{"packs below zero", "bad_input", "quantity is 1 to 1000", func(l *wire.InvoiceLineInput) { l.Quantity = -1 }},
		{"too many packs", "bad_input", "quantity is 1 to 1000", func(l *wire.InvoiceLineInput) { l.Quantity = 1001 }},
		{"a price below zero", "bad_input", "unit_price is an amount", func(l *wire.InvoiceLineInput) { l.UnitPrice = "-1" }},
		{"a price of five places", "bad_input", "unit_price is an amount", func(l *wire.InvoiceLineInput) { l.UnitPrice = "0.00001" }},
		{"a price that is no number", "bad_input", "unit_price is an amount", func(l *wire.InvoiceLineInput) { l.UnitPrice = "Infinity" }},
		{"prices that add up past the column", "bad_input", "line total is out of range", func(l *wire.InvoiceLineInput) { l.Quantity, l.UnitPrice = 1000, "99999999" }},
		{"a tax below zero", "bad_input", "line_tax is an amount", func(l *wire.InvoiceLineInput) { l.LineTax = dec("-0.01") }},
		{"an unknown kind", "bad_input", "kind is stock", func(l *wire.InvoiceLineInput) { l.Kind = ptr("gift") }},
		{"a day that is none", "bad_input", "received_at is a date", func(l *wire.InvoiceLineInput) { l.ReceivedAt = ptr("2026-02-30") }},
		{"an item id that is none", "bad_input", "item_id", func(l *wire.InvoiceLineInput) { l.ItemID = ptr("bolt") }},
		{"no such item", "bad_invoice_ref", "no such item", func(l *wire.InvoiceLineInput) { l.ItemID = ptr(noSuchID) }},
		{"no such offer", "bad_invoice_ref", "no such offer", func(l *wire.InvoiceLineInput) { l.OfferID = ptr(noSuchID) }},
		{"another supplier's offer", "bad_invoice_ref", "another supplier's", func(l *wire.InvoiceLineInput) { l.OfferID = &theirs }},
		{"another item's offer", "bad_invoice_ref", "of another item", func(l *wire.InvoiceLineInput) { l.OfferID, l.ItemID = &offer, &nut.ID }},
		{"a personal line of an item", "bad_input", "a personal line names no item", func(l *wire.InvoiceLineInput) { l.Kind, l.ItemID = ptr("personal"), &bolt.ID }},
		{"a pack of nothing", "bad_input", "pack_size is above 0", func(l *wire.InvoiceLineInput) { l.PackSize = dec("0") }},
		{"received below zero", "bad_input", "received_units is 0 or more", func(l *wire.InvoiceLineInput) { l.ReceivedUnits = dec("-1") }},
		{"received of seven places", "bad_input", "received_units is 0 or more", func(l *wire.InvoiceLineInput) { l.ReceivedUnits = dec("0.0000001") }},
		{"nothing received and nothing owed", "bad_input", "only when owed_units", func(l *wire.InvoiceLineInput) { l.ReceivedUnits = dec("0") }},
		{"owed below zero", "bad_input", "owed_units is 0 or more", func(l *wire.InvoiceLineInput) { l.OwedUnits = dec("-1") }},
		{"owed with no received", "bad_input", "gives its received_units", func(l *wire.InvoiceLineInput) { l.OwedUnits = dec("1") }},
		{"more received and owed than billed", "bad_input", "at most the billed units, 2", func(l *wire.InvoiceLineInput) {
			l.Quantity, l.ReceivedUnits, l.OwedUnits = 2, dec("1.5"), dec("0.500001")
		}},
		{"an expense that owes", "bad_input", "expense line owes no units", func(l *wire.InvoiceLineInput) {
			l.Kind, l.ReceivedUnits, l.OwedUnits = ptr("expense"), dec("0"), dec("1")
		}},
		{"more stock than it receives", "bad_input", "more stock than the line receives", func(l *wire.InvoiceLineInput) { l.AdoptIDs = []string{noSuchID, bolt.ID} }},
		{"stock that is no id", "bad_input", "is not a UUID", func(l *wire.InvoiceLineInput) { l.AdoptIDs = []string{"lot"} }},
		{"stock that does not exist", "bad_invoice_ref", "names no lot, unit or spool", func(l *wire.InvoiceLineInput) { l.AdoptIDs = []string{noSuchID} }},
		{"a personal line that takes stock", "bad_input", "adopts no stock", func(l *wire.InvoiceLineInput) { l.Kind, l.AdoptIDs = ptr("personal"), []string{noSuchID} }},
		{"an item and a proposed one", "bad_input", "not both", func(l *wire.InvoiceLineInput) {
			l.ItemID, l.ProposedItem = &bolt.ID, &wire.ProposedItem{KindID: "hardware", Name: ptr("Bolt")}
		}},
	} {
		bad := good
		c.set(&bad)
		_, err := replaceLines(t, pool, draft.ID, good, bad)
		var r *Refused
		if !errors.As(err, &r) || r.Status != 422 || r.Code != c.code || !strings.HasPrefix(r.Detail, "line 2: ") ||
			!strings.Contains(r.Detail, c.detail) {
			t.Errorf("%s: %v, want 422 %s for line 2 with %q", c.name, err, c.code, c.detail)
		}
	}
	d := must(inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.InvoiceDetail, error) { return InvoiceGet(ctx, tx, draft.ID) }))
	if len(d.Lines) != 1 || d.Lines[0].ID != draft.Lines[0].ID {
		t.Errorf("the draft's lines are %+v, want the one it had", d.Lines)
	}

	// The same offer on a line of its own item gives the line its item and its pack.
	fine := good
	fine.OfferID = &offer
	d = must(replaceLines(t, pool, draft.ID, fine))
	if l := d.Lines[0]; deref(l.ItemID) != bolt.ID || l.PackSize != "10" {
		t.Errorf("a line of the offer has item %v and pack %s", l.ItemID, l.PackSize)
	}
}

// A proposed item is checked when the line is written, so a person mends it while the invoice
// is open, not at the confirm.
func TestAProposedItemIsRefusedWhenItIsWritten(t *testing.T) {
	pool := testdb.New(t)
	must(createKind(t, pool, kindStore(), wire.KindInput{ID: "bearing", Name: "Bearing", Tracking: ptr("lot"),
		AttributeSchema: json.RawMessage(`{"type": "object", "properties": {"mpn": {"type": "string"}, "bore": {"type": "number"}},
			"required": ["mpn", "bore"]}`)}))
	draft := newDraft(t, pool, newSupplier(t, pool, "Shop"))
	propose := func(p wire.ProposedItem) (wire.InvoiceDetail, error) {
		return replaceLines(t, pool, draft.ID, wire.InvoiceLineInput{Description: "x", Quantity: 1, UnitPrice: "5", ProposedItem: &p})
	}
	many := map[string]any{}
	for i := range maxKeys + 1 {
		many[fmt.Sprintf("k%d", i)] = "v"
	}
	spool := func(body string) wire.ProposedItem {
		return wire.ProposedItem{KindID: "filament", SpoolType: json.RawMessage(body)}
	}
	bolt := func(set func(*wire.ProposedItem)) wire.ProposedItem {
		p := wire.ProposedItem{KindID: "hardware", Name: ptr("Bolt")}
		set(&p)
		return p
	}
	offer := func(o wire.ProposedOffer) wire.ProposedItem {
		return bolt(func(p *wire.ProposedItem) { p.Offer = &o })
	}
	for _, c := range []struct {
		name, detail string
		item         wire.ProposedItem
	}{
		{"a null spool type", "proposed by its spool_type", spool(`null`)},
		{"a spool type that is a list", "spool_type is an object", spool(`[1]`)},
		{"a spool type with no code", "needs code, rgba and label_weight_g", spool(`{"code": " ", "rgba": "#FFFFFF", "label_weight_g": 1000}`)},
		{"a spool type with no weight", "needs code, rgba and label_weight_g", spool(`{"code": "A", "rgba": "#FFFFFF", "label_weight_g": 0}`)},
		{"a name past its length", "name", bolt(func(p *wire.ProposedItem) { p.Name = ptr(strings.Repeat("x", 5000)) })},
		{"a kind's required values left out", `an item of kind "bearing" needs mpn, bore`, wire.ProposedItem{KindID: "bearing", Name: ptr("608")}},
		{"a required value that is null", `an item of kind "bearing" needs bore`,
			wire.ProposedItem{KindID: "bearing", Name: ptr("608"), Properties: map[string]any{"mpn": "608ZZ", "bore": nil}}},
		{"too many properties", "at most 200 keys", bolt(func(p *wire.ProposedItem) { p.Properties = many })},
		{"an offer with no SKU", "the offer's sku is not blank", offer(wire.ProposedOffer{SKU: " "})},
		{"an offer with a script link", "the offer's a purchase link is an http", offer(wire.ProposedOffer{SKU: "B", URL: ptr("javascript://shop.example/%0Aalert(1)")})},
		{"an offer with a pack below zero", "the offer's pack_size is above 0", offer(wire.ProposedOffer{SKU: "B", PackSize: dec("-1")})},
		{"an offer with a blank unit", "the offer's pack_uom is not blank", offer(wire.ProposedOffer{SKU: "B", PackUOM: ptr("")})},
		{"an offer with too long a note", "the offer's note is at most", offer(wire.ProposedOffer{SKU: "B", Note: ptr(strings.Repeat("n", offerNote+1))})},
	} {
		_, err := propose(c.item)
		var r *Refused
		if !errors.As(err, &r) || r.Status != 422 || r.Code != "bad_proposed_item" || !strings.Contains(r.Detail, c.detail) {
			t.Errorf("%s: %v, want 422 bad_proposed_item with %q", c.name, err, c.detail)
		}
	}
	// With its kind's required values it is kept, its texts stripped and a blank link dropped.
	d := must(propose(wire.ProposedItem{KindID: "bearing", Name: ptr(" 608 "), Properties: map[string]any{"mpn": "608ZZ", "bore": 8},
		Offer: &wire.ProposedOffer{SKU: " B-608 ", URL: ptr(" "), PackSize: dec("10")}}))
	got, _ := json.Marshal(d.Lines[0].ProposedItem)
	if want := `{"kind":"bearing","name":"608","properties":{"bore":8,"mpn":"608ZZ"},"offer":{"sku":"B-608","pack_size":"10"}}`; string(got) != want {
		t.Errorf("the line keeps %s, want %s", got, want)
	}
}

// Every field of a proposed spool type is checked before the type is made, so a confirm is
// refused with a reason and leaves no catalog row behind.
func TestASpoolTypeIsRefusedByItsFields(t *testing.T) {
	pool := testdb.New(t)
	createType := func(extra string) (string, error) {
		body := map[string]any{"code": "PLA-X", "material_name": "PLA", "rgba": "#00AE42", "label_weight_g": 1000}
		var over map[string]any
		if err := json.Unmarshal([]byte(extra), &over); err != nil {
			t.Fatalf("%s: %v", extra, err)
		}
		for k, v := range over {
			body[k] = v
		}
		raw, _ := json.Marshal(body)
		return inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (string, error) {
			return Stock{}.CreateSpoolType(ctx, tx, raw, Actor(browser))
		})
	}
	catalog := func() int {
		return count(t, pool, `SELECT (SELECT count(*) FROM filament_brands) + (SELECT count(*) FROM filament_materials)
			+ (SELECT count(*) FROM filament_subtypes) + (SELECT count(*) FROM filament_spool_types) + (SELECT count(*) FROM items)`)
	}
	before := catalog()
	long := func(n int) string { return `"` + strings.Repeat("x", n) + `"` }
	for extra, detail := range map[string]string{
		`{"colour": "red"}`:                      "is not a spool type",
		`{"properties": [1]}`:                    "properties is an object",
		`{"code": " "}`:                          "code is 1 to 128 characters",
		`{"code": ` + long(129) + `}`:            "code is 1 to 128 characters",
		`{"brand_name": ""}`:                     "brand_name is 1 to 128 characters",
		`{"material_id": "` + noSuchID + `"}`:    "give material_id or material_name, not both",
		`{"material_name": null}`:                "give material_id or material_name",
		`{"brand_id": "acme"}`:                   "brand_id is not a UUID",
		`{"brand_id": "` + noSuchID + `"}`:       "names a catalog row that does not exist",
		`{"colour_name": ` + long(129) + `}`:     "colour_name is at most 128",
		`{"note": ` + long(2001) + `}`:           "note is at most 2000",
		`{"rgba": "#00AE4"}`:                     "a colour is RRGGBB",
		`{"extra_colours": ["#FFFFFF", "blue"]}`: "a colour is RRGGBB",
		`{"extra_colours": [` + strings.TrimSuffix(strings.Repeat(`"#FFFFFF",`, 17), ",") + `]}`: "at most 16 colours",
		`{"label_weight_g": 0}`:                            "label_weight_g is a whole number from 1 to 100000",
		`{"label_weight_g": 100001}`:                       "label_weight_g is a whole number from 1 to 100000",
		`{"nozzle_temp_max": 210.5}`:                       "nozzle_temp_max is a whole number",
		`{"low_stock_pct": 101}`:                           "low_stock_pct is a whole number from 0 to 100",
		`{"diameter_mm": 0}`:                               "diameter_mm is out of range",
		`{"diameter_mm": 100}`:                             "diameter_mm is out of range",
		`{"density_g_cm3": -1.24}`:                         "density_g_cm3 is out of range",
		`{"cost_per_kg": 100000000}`:                       "cost_per_kg is out of range",
		`{"nozzle_temp_min": 230, "nozzle_temp_max": 200}`: "nozzle_temp_min is above nozzle_temp_max",
		`{"bed_temp_min": 60, "bed_temp_max": 50, "brand_name": "New", "subtype_name": "Silky"}`: "bed_temp_min is above bed_temp_max",
		`{"brand_name": "--"}`: `the brand name "--" has no letter or digit`,
	} {
		_, err := createType(extra)
		var r *Refused
		if !errors.As(err, &r) || r.Status != 409 || r.Code != "spool_type_refused" || !strings.Contains(r.Detail, detail) {
			t.Errorf("%.80s: %v, want 409 spool_type_refused with %q", extra, err, detail)
		}
	}
	if after := catalog(); after != before {
		t.Errorf("the refusals left %d rows", after-before)
	}

	// The bounds themselves are taken, a colour in any case is stored as #RRGGBBAA, and a name
	// that is no catalog row makes one.
	id := must(createType(`{"brand_name": " Acme ", "subtype_name": "Silk Two", "rgba": "00ae42", "extra_colours": ["ffffff80", "#000000"],
		"label_weight_g": 100000, "low_stock_pct": 100, "cost_per_kg": 0, "drying_hours": 0, "nozzle_temp_min": 200, "nozzle_temp_max": 200}`))
	var got string
	if err := pool.QueryRow(context.Background(), `SELECT concat_ws(' ', b.name, s.name, m.name, sm.name, t.rgba, t.extra_colours,
		t.label_weight_g, t.low_stock_pct, t.cost_per_kg::float8, t.diameter_mm)
		FROM filament_spool_types t JOIN filament_brands b ON b.id = t.brand_id JOIN filament_subtypes s ON s.id = t.subtype_id
		JOIN filament_materials m ON m.id = t.material_id JOIN filament_materials sm ON sm.id = s.material_id
		WHERE t.id = $1::uuid`, id).Scan(&got); err != nil {
		t.Fatal(err)
	}
	if want := "Acme Silk Two PLA PLA #00AE42FF {#FFFFFF80,#000000FF} 100000 100 0 1.75"; got != want {
		t.Errorf("the type is %q, want %q", got, want)
	}
}

// A draft's header takes a change and refuses one it cannot hold, and a patch of nothing
// answers the draft as it is.
func TestADraftsHeaderEdit(t *testing.T) {
	pool := testdb.New(t)
	draft := newDraft(t, pool, newSupplier(t, pool, "Shop"), wire.InvoiceLineInput{Description: "x", Quantity: 1, UnitPrice: "5"})
	edit := func(id, body string) (wire.InvoiceDetail, error) {
		var p wire.InvoicePatch
		if err := json.Unmarshal([]byte(body), &p); err != nil {
			t.Fatal(err)
		}
		return inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.InvoiceDetail, error) { return UpdateInvoice(ctx, tx, id, p) })
	}
	for body, detail := range map[string]string{
		`{"supplier_id": "shop"}`:        "supplier_id is not a UUID",
		`{"supplier_id": null}`:          "supplier_id cannot be null",
		`{"total": null}`:                "total cannot be null",
		`{"invoice_date": "2026-13-01"}`: "invoice_date is a date",
		`{"currency": "usd"}`:            "currency is three capital letters",
		`{"tax": "-1"}`:                  "tax is an amount of 0 or more",
		`{"shipping": "1.00001"}`:        "shipping is an amount of 0 or more",
	} {
		_, err := edit(draft.ID, body)
		if r := refusal(t, err, 422, "bad_input"); !strings.Contains(r.Detail, detail) {
			t.Errorf("%s: %q, want %q", body, r.Detail, detail)
		}
	}
	for _, id := range []string{noSuchID, "draft"} {
		_, err := edit(id, `{"note": "x"}`)
		refusal(t, err, 404, "invoice_not_found")
	}
	if same := must(edit(draft.ID, `{}`)); !same.UpdatedAt.Equal(draft.UpdatedAt) || same.InvoiceDate != "2026-11-01" {
		t.Errorf("a patch of nothing gives %+v", same.Invoice)
	}
	if d := must(edit(draft.ID, `{"invoice_date": "2026-10-31", "shipping": "2", "total": "7"}`)); d.InvoiceDate != "2026-10-31" ||
		d.Lines[0].AllocatedCost != "7.0000" || !d.Reconciles {
		t.Errorf("the edited draft is %+v", d)
	}
}
