package labeldraft

import (
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
)

func TestACodeIsClassifiedByItsText(t *testing.T) {
	spool := &codes.Resolved{Kind: "spool", ID: "s1"}
	reads := Classify([]Code{
		{Text: "scadbuddy:spool:x", Resolved: spool},
		{Text: `{"protocol":"openspool","type":"PLA","color_hex":"FFAABB","brand":"Generic","min_temp":"220","max_temp":240}`},
		{Text: "HTTPS://example.com/spool?id=1"},
		{Text: "{not json"},
		{Text: "6975337031240"},
	})
	kinds := []string{KindScadBuddy, KindJSON, KindURL, KindText, KindText}
	for i, want := range kinds {
		if reads[i].Kind != want {
			t.Errorf("%d: kind %q, want %q", i, reads[i].Kind, want)
		}
	}
	f := reads[1].Fields
	if f == nil || *f.Material != "PLA" || *f.Brand != "Generic" || *f.Rgba != "FFAABB" ||
		*f.NozzleTempMin != 220 || *f.NozzleTempMax != 240 || f.ColourName != nil {
		t.Fatalf("OpenSpool's fields: %+v", f)
	}
	if reads[2].Text != "HTTPS://example.com/spool?id=1" {
		t.Fatalf("a URL is kept as it is: %q", reads[2].Text)
	}
}

func TestAColourKeyIsAHexOrAName(t *testing.T) {
	named := fieldsOf(map[string]any{"Color": "Jade White", "Weight": "1000", "diameter": 1.75})
	if named.ColourName == nil || *named.ColourName != "Jade White" || named.Rgba != nil || *named.WeightG != 1000 || *named.DiameterMM != 1.75 {
		t.Fatalf("%+v", named)
	}
	hex := fieldsOf(map[string]any{"color": "#00AE42", "weight": "1kg"})
	if hex.Rgba == nil || *hex.Rgba != "#00AE42" || hex.ColourName != nil || hex.WeightG != nil {
		t.Fatalf("%+v", hex)
	}
}

func TestACodesFieldsWinOverTheText(t *testing.T) {
	pla, petg, red := "PLA", "PETG", "Red"
	label := Label{Material: &petg, ColourName: &red}
	merged := Merge(label, Classify([]Code{
		{Text: `{"type":"PLA"}`},
		{Text: `{"type":"ABS","color_name":"Blue"}`},
	}))
	if *merged.Material != pla {
		t.Fatalf("the first code wins: %v", *merged.Material)
	}
	if *merged.ColourName != "Blue" {
		t.Fatalf("a field only the second code gives is used: %v", *merged.ColourName)
	}
	if *label.Material != petg {
		t.Fatal("the label given is not changed")
	}
}
