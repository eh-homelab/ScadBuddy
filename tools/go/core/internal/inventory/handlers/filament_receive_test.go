package handlers

import (
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

func TestAUnitsCostPerKgRoundsHalfToEven(t *testing.T) {
	for _, c := range []struct {
		minor, currency string
		grams           int64
		want            string
	}{
		// 21.4001 over 2 kg is 10.70005, a tie at the fifth place.
		{"2140.01", "USD", 2000, "10.7000"},
		{"2140.03", "USD", 2000, "10.7002"},
		{"1999", "USD", 1000, "19.9900"},
		{"2000", "JPY", 1000, "2000.0000"},
	} {
		got := UnitCostPerKg(wire.Unit{CostMinor: c.minor}, c.currency, c.grams)
		if got == nil || string(*got) != c.want {
			t.Errorf("UnitCostPerKg(%s %s, %d g) = %v, want %s", c.minor, c.currency, c.grams, got, c.want)
		}
	}
	if got := UnitCostPerKg(wire.Unit{CostMinor: "100", CostUnknown: true}, "USD", 1000); got != nil {
		t.Errorf("unknown cost = %s", *got)
	}
}
