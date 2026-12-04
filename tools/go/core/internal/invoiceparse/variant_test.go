package invoiceparse

import "testing"

func TestVariantID(t *testing.T) {
	cases := []struct {
		sku, variant string
		refill, ok   bool
	}{
		{"A06-R0-1.75-1000-SPL", "A06-R0", false, true},
		{"A00-W1-1.75-1000-SPLFREE", "A00-W1", true, true},
		{"G03-G01-1.75-1000-SPL", "G03-G01", false, true},
		{"FAT003", "", false, false},
		{"", "", false, false},
		{"a06-r0", "", false, false},
	}
	for _, c := range cases {
		variant, refill, ok := VariantID(c.sku)
		if variant != c.variant || refill != c.refill || ok != c.ok {
			t.Errorf("VariantID(%q) = %q, %v, %v; want %q, %v, %v",
				c.sku, variant, refill, ok, c.variant, c.refill, c.ok)
		}
	}
}
