package scan

import (
	"net/http"
	"regexp"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/labeldraft"
)

// labelCodesMax is the most code texts a label draft takes.
const labelCodesMax = maxCodes

// escapedMax is the most bytes JSON can write one character in: a character outside the
// Basic Multilingual Plane as two \uXXXX escapes. The route counts a text's length in
// characters, so a text it takes can be escapedMax times its length on the wire.
const escapedMax = 12

// labelBodyMax bounds a label draft's body from the longest body the route takes: up to
// labelCodesMax codes of maxText characters, each with its quotes and comma; the label's
// texts and the key; and room for the names, the numbers and white space. Each character
// is counted at escapedMax bytes, so a body whose codes pass the validator gets its 422,
// never a 413.
const labelBodyMax = labelCodesMax*(maxText*escapedMax+3) + (4*128+32+128)*escapedMax + 16<<10

// keyPattern is a scan_image blob's key.
var keyPattern = regexp.MustCompile(`^` + Kind + `-[0-9a-f]{64}$`)

// LabelDraft is a label draft's answer: labeldraft.Answer, and the scan its photo was
// recorded as (nil with no photo), with the reason it gave no codes.
type LabelDraft struct {
	labeldraft.Answer
	ScanID     *string `json:"scan_id"`
	ImageError *string `json:"image_error"`
}

// labelDraft is POST /api/v1/scan/label-drafts (#8069): {label, codes?, key?}. label is what
// the spool's label says, as the assistant read it; codes are code texts read elsewhere; key
// is a scan_image blob of the label's photo, decoded and recorded as a scan (source file) as
// POST /api/v1/scan/codes does. A draft of the same photo by the same caller within
// reuseWindow answers that scan again (Input.Reuse), so a retry records no second scan. It
// answers a spool draft for the person to confirm and writes no spool.
func (s *Scans) labelDraft(r *http.Request) (any, error) {
	body, err := crud.ReadBody(r, "label", "codes", "key")
	if err != nil {
		return nil, err
	}
	var label labeldraft.Label
	if l := body.Object("label", "brand", "material", "variant", "colour_name", "rgba", "weight_g", "diameter_mm",
		"nozzle_temp_min", "nozzle_temp_max", "bed_temp_min", "bed_temp_max", "drying_temp_c", "drying_hours"); l != nil {
		label = labeldraft.Label{
			Brand: l.OptText("brand", 1, 128, nil), Material: l.OptText("material", 1, 128, nil),
			Variant: l.OptText("variant", 1, 128, nil), ColourName: l.OptText("colour_name", 1, 128, nil),
			Rgba:    l.OptText("rgba", 1, 32, nil),
			WeightG: l.OptFloat("weight_g", 0, 100_000), DiameterMM: l.OptFloat("diameter_mm", 0, 100),
			NozzleTempMin: l.OptFloat("nozzle_temp_min", 0, 1000), NozzleTempMax: l.OptFloat("nozzle_temp_max", 0, 1000),
			BedTempMin: l.OptFloat("bed_temp_min", 0, 1000), BedTempMax: l.OptFloat("bed_temp_max", 0, 1000),
			DryingTempC: l.OptFloat("drying_temp_c", 0, 1000), DryingHours: l.OptFloat("drying_hours", 0, 1000),
		}
		l.Done()
	}
	texts := body.TextItems("codes", body.List("codes", true, labelCodesMax), 1, maxText)
	key := body.OptText("key", 1, 128, keyPattern)
	if err := body.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var found []labeldraft.Code
	answer := LabelDraft{}
	if key != nil {
		sc, err := s.Decode(ctx, *key, Input{Source: "file", Actor: actorOf(ctx), Reuse: true})
		if err != nil {
			return nil, err
		}
		answer.ScanID, answer.ImageError = &sc.ID, sc.Error
		for _, c := range sc.Codes {
			format := c.Format
			found = append(found, labeldraft.Code{Format: &format, Text: c.Text, Resolved: c.Resolved})
		}
	}
	for _, text := range texts {
		resolved, err := Resolve(ctx, s.Pool, text)
		if err != nil {
			return nil, err
		}
		found = append(found, labeldraft.Code{Text: text, Resolved: resolved})
	}
	reads := labeldraft.Classify(found)
	label = labeldraft.Merge(label, reads)
	catalog, err := labeldraft.Load(ctx, s.Pool, label)
	if err != nil {
		return nil, err
	}
	answer.Answer = labeldraft.Build(catalog, label, reads)
	return answer, nil
}
