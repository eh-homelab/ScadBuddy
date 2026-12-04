package invoiceparse

import "regexp"

// filamentSKURe is a Bambu Lab filament SKU: variant, diameter, grams, and SPL (on a
// spool) or SPLFREE (a refill).
var filamentSKURe = regexp.MustCompile(`^([A-Z][0-9]{2}-[A-Z0-9]{2,3})-([0-9]\.[0-9]{2})-([0-9]+)-(SPL|SPLFREE)$`)

// VariantID is the variant of a Bambu Lab filament SKU ("A06-R0" in
// "A06-R0-1.75-1000-SPL") and whether the SKU is a refill. ok is false for any other SKU.
func VariantID(sku string) (variant string, refill bool, ok bool) {
	m := filamentSKURe.FindStringSubmatch(sku)
	if m == nil {
		return "", false, false
	}
	return m[1], m[4] == "SPLFREE", true
}
