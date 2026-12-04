package invoiceproposal

import (
	"encoding/json"
	"regexp"
	"strings"
	"unicode"

	"golang.org/x/text/unicode/norm"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/invoiceparse"
)

// brandName is the brand of every type a Bambu Lab invoice proposes.
const brandName = "Bambu Lab"

// colourCodeKey is the item property that holds a Bambu colour code: the candidates match a
// line's colour_code against it (internal/inventory/store/candidates.go).
const colourCodeKey = "colour_code"

// spoolTypeBody is the body that store.CreateSpoolType takes (models.py SpoolTypeCreate),
// with bambu_fila_id, which the presets step reads after the confirm.
type spoolTypeBody struct {
	Code         string            `json:"code"`
	BrandName    string            `json:"brand_name"`
	MaterialName string            `json:"material_name,omitempty"`
	SubtypeName  string            `json:"subtype_name,omitempty"`
	ColourName   string            `json:"colour_name"`
	RGBA         string            `json:"rgba"`
	ExtraColours []string          `json:"extra_colours,omitempty"`
	DiameterMM   json.Number       `json:"diameter_mm,omitempty"`
	LabelWeightG json.Number       `json:"label_weight_g,omitempty"`
	Properties   map[string]string `json:"properties"`
	BambuFilaID  string            `json:"bambu_fila_id,omitempty"`
}

var nonAlnum = regexp.MustCompile(`[^A-Z0-9]+`)

// typeCode is BAMBU-LAB- and the words, upper case, "+" as "-PLUS", each other run of
// characters that are not letters or digits one "-": BAMBU-LAB-PLA-SILK-PLUS-CANDY-RED. A
// letter's accents are dropped first, so "Grün" is GRUN.
func typeCode(words ...string) string {
	s := strings.ToUpper(accentsDropped(strings.Join(words, " ")))
	s = strings.ReplaceAll(s, "+", "-PLUS ")
	return "BAMBU-LAB-" + strings.Trim(nonAlnum.ReplaceAllString(s, "-"), "-")
}

// accentsDropped is s decomposed (NFD) with its non-spacing marks left out: "ü" is "u". A
// letter with no decomposition ("Ø", "ß") stays as it is.
func accentsDropped(s string) string {
	var b strings.Builder
	for _, r := range norm.NFD.String(s) {
		if !unicode.Is(unicode.Mn, r) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// productWords is the product name of a line's description: the text before its first
// " / " (invoiceparse writes the product name, then " / " and the variant text).
func productWords(description string) string {
	product, _, _ := strings.Cut(description, " / ")
	return strings.TrimSpace(product)
}

// materialAndSubtype splits a label such as "PLA Silk" into its first word, the material,
// and the rest, the subtype. "Basic" is no subtype.
func materialAndSubtype(label string) (material, subtype string) {
	material, subtype, _ = strings.Cut(strings.TrimSpace(label), " ")
	subtype = strings.TrimSpace(subtype)
	if strings.EqualFold(subtype, "Basic") {
		subtype = ""
	}
	return material, subtype
}

// skuSize is the diameter and the grams of a Bambu Lab filament SKU: the two fields after
// its variant ("1.75" and "1000" in "A06-R0-1.75-1000-SPL").
func skuSize(sku string) (diameter, grams json.Number, ok bool) {
	variant, _, isFilament := invoiceparse.VariantID(sku)
	if !isFilament {
		return "", "", false
	}
	fields := strings.Split(strings.TrimPrefix(sku, variant+"-"), "-")
	if len(fields) < 2 {
		return "", "", false
	}
	return json.Number(fields[0]), json.Number(fields[1]), true
}

// spoolTypeFor is the spool type that a filament line of colour c proposes: the body
// store.CreateSpoolType takes, with bambu_fila_id when c came from the colour table. The
// material and subtype are c's fila_type's; a colour given in the proposal's body has no
// fila_type, so they are the description's product words, split the same way.
func spoolTypeFor(line invoiceparse.Line, c Colour) json.RawMessage {
	product := productWords(line.Description)
	label := product
	if c.FilaType != nil && strings.TrimSpace(*c.FilaType) != "" {
		label = *c.FilaType
	}
	material, subtype := materialAndSubtype(label)
	body := spoolTypeBody{
		Code:         typeCode(product, c.Name),
		BrandName:    brandName,
		MaterialName: material,
		SubtypeName:  subtype,
		ColourName:   c.Name,
		Properties:   map[string]string{colourCodeKey: deref(line.ColourCode)},
	}
	if len(c.RGBA) > 0 {
		body.RGBA = c.RGBA[0]
	}
	if len(c.RGBA) > 1 {
		body.ExtraColours = c.RGBA[1:]
	}
	if diameter, grams, ok := skuSize(line.SKU); ok {
		body.DiameterMM, body.LabelWeightG = diameter, grams
	}
	if c.FilaID != nil {
		body.BambuFilaID = *c.FilaID
	}
	raw, err := json.Marshal(body)
	if err != nil {
		// Every field is a string, a list of strings or a number read from a SKU's digits.
		panic(err)
	}
	return raw
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
