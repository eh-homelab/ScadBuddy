package store

import (
	"reflect"
	"testing"
)

// lineRowOf is a pgx.Row of lineSelect's columns: each value goes into its destination by
// position, and the others keep their zero value.
type lineRowOf map[int]any

func (r lineRowOf) Scan(dest ...any) error {
	for i, d := range dest {
		if v, ok := r[i]; ok {
			reflect.ValueOf(d).Elem().Set(reflect.ValueOf(v))
		}
	}
	return nil
}

// TestAnInvoiceLineReadCarriesItsVariantID: a line read answers the variant of a Bambu Lab
// filament SKU (#8774, #8778), and null for any other SKU or none.
func TestAnInvoiceLineReadCarriesItsVariantID(t *testing.T) {
	sku := func(s string) *string { return &s }
	for _, c := range []struct {
		sku  *string
		want *string
	}{
		{sku("A06-R0-1.75-1000-SPL"), sku("A06-R0")},
		{sku("A00-W1-1.75-1000-SPLFREE"), sku("A00-W1")},
		{sku("FAT003"), nil},
		{nil, nil},
	} {
		// 6 is sku, 7 quantity, 12 allocated_cost, 18 pack_size and 20 owed_units in lineSelect.
		l, err := scanLine(lineRowOf{6: c.sku, 7: 1, 12: "0.0000", 18: "1", 20: "0"})
		if err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(l.VariantID, c.want) {
			t.Errorf("sku %v: variant_id = %v, want %v", deref(c.sku), deref(l.VariantID), deref(c.want))
		}
	}
}
