package store

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// An offer's pack size turns packs into units, so it prices and counts every line that names the
// offer; its link opens from the shopping list. A bad one is refused on a create and an update
// alike, and a refused update keeps the offer, the fields beside the bad one too.
func TestAnOfferThatWouldPriceOrLinkWronglyIsRefused(t *testing.T) {
	pool, items := testdb.New(t), itemStore()
	shop := newSupplier(t, pool, "Shop")
	bolt := must(createItem(t, pool, items, wire.ItemInput{KindID: "hardware", Name: "Bolt"}))
	update := func(id, patch string) (wire.Offer, error) {
		t.Helper()
		var p wire.OfferPatch
		if err := json.Unmarshal([]byte(patch), &p); err != nil {
			t.Fatal(err)
		}
		return inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.Offer, error) { return UpdateOffer(ctx, tx, id, p) })
	}
	create := func(body string) (wire.Offer, error) {
		t.Helper()
		in := wire.OfferInput{SupplierID: shop, ItemID: bolt.ID, SKU: "B-3"}
		if err := json.Unmarshal([]byte(body), &in); err != nil {
			t.Fatal(err)
		}
		return inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.Offer, error) { return CreateOffer(ctx, tx, in) })
	}
	bad := map[string]string{
		"a pack of none":       `"pack_size": "0"`,
		"a pack below zero":    `"pack_size": "-10"`,
		"a pack of 7 places":   `"pack_size": "0.0000001"`,
		"a blank pack unit":    `"pack_uom": "  "`,
		"a script for a link":  `"url": "javascript://shop.example/%0aalert(1)"`,
		"a link with no host":  `"url": "https:///bolts"`,
		"a file for a link":    `"url": "file:///etc/passwd"`,
		"a note past its size": `"note": "` + strings.Repeat("n", offerNote+1) + `"`,
	}
	for name, field := range bad {
		if _, err := create("{" + field + "}"); err == nil {
			t.Errorf("%s was created", name)
		} else {
			refusal(t, err, 422, "bad_input")
		}
	}
	made := must(create(`{"pack_size": "10", "pack_uom": "bag", "url": "https://shop.example/b3"}`))
	for name, field := range bad {
		if _, err := update(made.ID, `{"sku": "CHANGED", `+field+`}`); err == nil {
			t.Errorf("%s was taken", name)
		} else {
			refusal(t, err, 422, "bad_input")
		}
	}
	kept := must(inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.Offer, error) { return OfferGet(ctx, tx, made.ID) }))
	if kept.SKU != "B-3" || kept.PackSize != "10" || kept.PackUOM != "bag" || deref(kept.URL) != "https://shop.example/b3" {
		t.Fatalf("a refused update changed the offer: %+v", kept)
	}
	changed := must(update(made.ID, `{"pack_size": "2.5", "pack_uom": " box "}`))
	if changed.PackSize != "2.5" || changed.PackUOM != "box" || changed.SKU != "B-3" {
		t.Fatalf("%+v", changed)
	}
}
