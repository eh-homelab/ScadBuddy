package invoiceparse

import "regexp"

// variantPattern is a Bambu Lab filament variant: material part, a dash, colour part.
const variantPattern = `[A-Z][0-9]{2}-[A-Z0-9]{2,3}`

// filamentSKURe is a Bambu Lab filament SKU: variant, diameter, grams, and SPL (on a
// spool) or SPLFREE (a refill).
var filamentSKURe = regexp.MustCompile(`^(` + variantPattern + `)-([0-9]\.[0-9]{2})-([0-9]+)-(SPL|SPLFREE)$`)

// variantRe is filamentSKURe's first group, whole.
var variantRe = regexp.MustCompile(`^` + variantPattern + `$`)

// VariantID is the variant of a Bambu Lab filament SKU ("A06-R0" in
// "A06-R0-1.75-1000-SPL") and whether the SKU is a refill. ok is false for any other SKU.
func VariantID(sku string) (variant string, refill bool, ok bool) {
	m := filamentSKURe.FindStringSubmatch(sku)
	if m == nil {
		return "", false, false
	}
	return m[1], m[4] == "SPLFREE", true
}

// IsVariant says whether s is a whole variant in the shape VariantID answers (filamentSKURe's
// first group): a Bambu tag's variant id that a SKU can name.
func IsVariant(s string) bool { return variantRe.MatchString(s) }
