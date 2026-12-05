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

func TestIsVariant(t *testing.T) {
	for s, want := range map[string]bool{
		"A00-N0": true, "G03-G01": true, "A00-B01": true,
		"": false, "A00": false, "a00-n0": false, "A00-N0-1.75-1000-SPL": false, "A00-CMYK": false, " A00-N0": false,
	} {
		if got := IsVariant(s); got != want {
			t.Errorf("IsVariant(%q) = %v, want %v", s, got, want)
		}
	}
}
