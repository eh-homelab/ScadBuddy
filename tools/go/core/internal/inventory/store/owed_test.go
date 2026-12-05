package store

import (
	"errors"
	"math/big"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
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
