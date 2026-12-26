package store

import (
	"context"
	"errors"
	"math/big"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// The rules of owed units that need no database (#8778 Ruling D7): the activities' tests
// (owed_test.go there) run the same through the writes.

func TestCheckReceivedTakesZeroOnlyWithOwedUnits(t *testing.T) {
	cases := []struct {
		name           string
		kind           string
		quantity       int
		received, owed *wire.Decimal
		ok             bool
	}{
		{"received 0, owed 0", "stock", 3, dec("0"), dec("0"), false},
		{"received 0, no owed", "stock", 3, dec("0"), nil, false},
		{"received 0, owed 3", "stock", 3, dec("0"), dec("3"), true},
		{"received 1, owed 2", "stock", 3, dec("1"), dec("2"), true},
		{"received 2, owed 2 of 3", "stock", 3, dec("2"), dec("2"), false},
		{"owed with received as billed", "stock", 3, nil, dec("1"), false},
		{"owed on an expense line", "expense", 3, dec("1"), dec("1"), false},
		{"free units owe nothing", "stock", 3, dec("4"), nil, true},
		{"owed below 0", "stock", 3, dec("1"), dec("-1"), false},
		{"owed past six places", "stock", 3, dec("1"), dec("0.0000001"), false},
	}
	for _, tc := range cases {
		r := lineRow{kind: tc.kind, quantity: tc.quantity, pack: big.NewRat(1, 1)}
		err := checkReceived(&r, wire.InvoiceLineInput{ReceivedUnits: tc.received, OwedUnits: tc.owed})
		var refused *Refused
		switch {
		case tc.ok && err != nil:
			t.Errorf("%s: %v", tc.name, err)
		case !tc.ok && (!errors.As(err, &refused) || refused.Status != 422 || refused.Code != "bad_input"):
			t.Errorf("%s: %v; want 422 bad_input", tc.name, err)
		}
	}
}

func TestALineThatOwesNoUnitsNamesItsKind(t *testing.T) {
	for kind, want := range map[string]string{"expense": "an expense line owes no units", personalKind: "a personal line owes no units"} {
		r := lineRow{kind: kind, quantity: 3, pack: big.NewRat(1, 1)}
		err := checkReceived(&r, wire.InvoiceLineInput{ReceivedUnits: dec("1"), OwedUnits: dec("1")})
		if got := refusal(t, err, 422, "bad_input"); got.Detail != want {
			t.Errorf("%s: %q, want %q", kind, got.Detail, want)
		}
	}
}

func TestShortUnitsIsBilledLessReceivedAndOwedUnits(t *testing.T) {
	for _, tc := range []struct{ billed, received, owed, free, short string }{
		{"5", "2", "1", "0", "2"},
		{"3", "1", "2", "0", "0"},
		{"3", "2", "0", "0", "1"},
		{"3", "4", "0", "1", "0"},
	} {
		free, short := freeAndShort(numeric(tc.billed), numeric(tc.received), numeric(tc.owed))
		if free != tc.free || short != tc.short {
			t.Errorf("billed %s, received %s, owed %s: free %s, short %s; want %s, %s",
				tc.billed, tc.received, tc.owed, free, short, tc.free, tc.short)
		}
	}
}

// The unit cost spreads the allocated cost over received plus owed: 30.00 over 1 + 2 is
// 1000 minor units, and a line that owes nothing keeps K3 ruling 4.
func TestTheUnitCostCountsTheOwedUnits(t *testing.T) {
	received := "1"
	owed := wire.InvoiceLine{Quantity: 3, PackSize: "1", ReceivedUnits: &received, OwedUnits: "2", AllocatedCost: "30.0000"}
	if got := unitCostOf(owed, "USD"); got.Cmp(big.NewRat(1000, 1)) != 0 {
		t.Errorf("owed: %s", got.FloatString(6))
	}
	two := "2"
	short := wire.InvoiceLine{Quantity: 3, PackSize: "1", ReceivedUnits: &two, OwedUnits: "0", AllocatedCost: "30.0000"}
	if got := unitCostOf(short, "USD"); got.Cmp(big.NewRat(1500, 1)) != 0 {
		t.Errorf("short: %s", got.FloatString(6))
	}
}

// A receive of owed units refuses a line whose item is gone or archived as the confirm does
// (itemReceivable, review M6): 409 invoice_line_refused with the line's position, not a 500.
// A line's item_id has a foreign key, so the missing item here is an id no item has.
func TestAGoneOrArchivedItemRefusesTheLine(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	archived := stockItem(t, pool, "Bolt")
	if _, err := pool.Exec(ctx, `UPDATE items SET archived_at = now() WHERE id = $1::uuid`, archived.ID); err != nil {
		t.Fatal(err)
	}
	for _, itemID := range []string{"00000000-0000-4000-8000-000000000000", archived.ID} {
		tx, err := pool.Begin(ctx)
		if err != nil {
			t.Fatal(err)
		}
		err = itemReceivable(ctx, tx, 2, itemID)
		_ = tx.Rollback(ctx)
		var r *Refused
		if !errors.As(err, &r) || r.Status != 409 || r.Code != "invoice_line_refused" || r.Fields["position"] != 2 {
			t.Fatalf("item %s: %v", itemID, err)
		}
	}
}
