package labeldraft

import (
	"encoding/json"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/codes"
)

func ptr[T any](v T) *T { return &v }

var catalog = Catalog{
	Materials: materials,
	Brands:    brands,
	Subtypes: []Name{
		{ID: "basic", Name: "Basic", Key: "BASIC", Scope: "pla"},
		{ID: "matte", Name: "Matte", Key: "MATTE", Scope: nilScope},
		{ID: "hf", Name: "HF", Key: "HF", Scope: "petg"},
	},
	Types: []Type{
		{ID: "t-jade", Code: "10100", ColourName: "Jade White", Rgba: "#FFFFFFFF", MaterialID: "pla",
			BrandID: ptr("bambu"), SubtypeID: ptr("basic"), LabelWeightG: 1000, DiameterMM: 1.75,
			NozzleTempMin: ptr(190), NozzleTempMax: ptr(230)},
		{ID: "t-jade-small", Code: "10101", ColourName: "Jade White", Rgba: "#FFFFFFFF", MaterialID: "pla",
			BrandID: ptr("bambu"), SubtypeID: ptr("basic"), LabelWeightG: 250, DiameterMM: 1.75},
		{ID: "t-green", Code: "10501", ColourName: "Bambu Green", Rgba: "#00AE42FF", MaterialID: "pla",
			BrandID: ptr("bambu"), SubtypeID: ptr("basic"), LabelWeightG: 1000, DiameterMM: 1.75},
	},
	Colours: []Colour{{ID: "c-jade", Name: "Jade White", Rgba: "#FFFFFFFF"}, {ID: "c-black", Name: "Black", Rgba: "#000000FF"}},
}

func TestADraftNamesTheTypeAndOnlyWhatDiffers(t *testing.T) {
	a := Build(catalog, Label{Brand: ptr("Bambu Lab"), Material: ptr("PLA Basic"), ColourName: ptr("jade white"),
		WeightG: ptr(1000.0), DiameterMM: ptr(1.75), NozzleTempMin: ptr(190.0), NozzleTempMax: ptr(240.0)}, nil)
	if a.Draft == nil || a.Draft.TypeID == nil || *a.Draft.TypeID != "t-jade" {
		t.Fatalf("the 1 kg type: %+v", a.Matches.Type)
	}
	got, _ := json.Marshal(a.Draft)
	if string(got) != `{"type_id":"t-jade","nozzle_temp_max":240}` {
		t.Fatalf("only the values that differ from the type's: %s", got)
	}
	if a.Matches.Subtype == nil || *a.Matches.Subtype.ID != "basic" || a.Matches.Colour == nil || *a.Matches.Colour.ID != "c-jade" {
		t.Fatalf("%+v", a.Matches)
	}
}

func TestADraftFindsTheTypeByItsColourAndWeight(t *testing.T) {
	a := Build(catalog, Label{Brand: ptr("Bambu"), Material: ptr("PLA"), Variant: ptr("Basic"), Rgba: ptr("#00ae43"), WeightG: ptr(1000.0)}, nil)
	if a.Draft == nil || a.Draft.TypeID == nil || *a.Draft.TypeID != "t-green" || *a.Draft.Rgba != "#00AE43FF" {
		t.Fatalf("a colour within the close distance: %+v %+v", a.Draft, a.Matches.Type)
	}
	small := Build(catalog, Label{Material: ptr("PLA"), ColourName: ptr("Jade White"), WeightG: ptr(250.0)}, nil)
	if small.Draft == nil || *small.Draft.TypeID != "t-jade-small" {
		t.Fatalf("the label's weight picks the 250 g type: %+v", small.Draft)
	}
}

// A plain "PLA" label whose colour two subtypes share: the type the draft names is the same
// whatever order the catalog lists the types in, the match is not exact, and the tied type
// is in its others for the person to choose.
func TestTiedTypesAreOthersAndTheMatchIsNotExact(t *testing.T) {
	basic := Type{ID: "t-basic-black", Code: "10101", ColourName: "Black", Rgba: "#000000FF", MaterialID: "pla",
		BrandID: ptr("bambu"), SubtypeID: ptr("basic"), LabelWeightG: 1000, DiameterMM: 1.75}
	matte := Type{ID: "t-matte-black", Code: "11101", ColourName: "Black", Rgba: "#000000FF", MaterialID: "pla",
		BrandID: ptr("bambu"), SubtypeID: ptr("matte"), LabelWeightG: 1000, DiameterMM: 1.75}
	for _, order := range [][]Type{{basic, matte}, {matte, basic}} {
		c := catalog
		c.Types = order
		a := Build(c, Label{Brand: ptr("Bambu Lab"), Material: ptr("PLA"), ColourName: ptr("Black")}, nil)
		m := a.Matches.Type
		if a.Draft == nil || a.Draft.TypeID == nil || *a.Draft.TypeID != "t-basic-black" || m == nil {
			t.Fatalf("the first type by its name: %+v %+v", a.Draft, m)
		}
		if m.Exact || len(m.Others) != 1 || m.Others[0].ID != "t-matte-black" || m.Others[0].Name != "11101 Black" ||
			m.Others[0].Score != m.Score {
			t.Fatalf("the tied type is another choice: %+v", m)
		}
	}

	// The label's weight breaks the tie: the match is exact and has no others.
	c := catalog
	c.Types = []Type{basic, matte, {ID: "t-basic-black-small", Code: "10102", ColourName: "Black", Rgba: "#000000FF",
		MaterialID: "pla", BrandID: ptr("bambu"), SubtypeID: ptr("basic"), LabelWeightG: 250, DiameterMM: 1.75}}
	a := Build(c, Label{Material: ptr("PLA"), Variant: ptr("Basic"), ColourName: ptr("Black"), WeightG: ptr(250.0)}, nil)
	if m := a.Matches.Type; m == nil || *m.ID != "t-basic-black-small" || !m.Exact || len(m.Others) != 0 {
		t.Fatalf("one type is best: %+v", m)
	}
}

// Types whose colours both show the same score tie: the match is not exact, and the other
// type is a choice. A type whose colour shows a lower score does not tie.
func TestTypesWhoseScoresShowTheSameTie(t *testing.T) {
	grey := func(id, sub, rgba string) Type {
		return Type{ID: id, Code: id, ColourName: "Grey", Rgba: rgba, MaterialID: "pla",
			BrandID: ptr("bambu"), SubtypeID: ptr(sub), LabelWeightG: 1000, DiameterMM: 1.75}
	}
	label := Label{Brand: ptr("Bambu Lab"), Material: ptr("PLA"), ColourName: ptr("Grey"), Rgba: ptr("#808080FF")}
	// Distances of about 0.58 and 0.97 from the label: both show 0.99.
	near, nearer := grey("t-basic-grey", "basic", "#818080FF"), grey("t-matte-grey", "matte", "#808180FF")
	for _, order := range [][]Type{{near, nearer}, {nearer, near}} {
		c := catalog
		c.Types = order
		m := Build(c, label, nil).Matches.Type
		if m == nil || *m.ID != "t-basic-grey" || m.Exact || len(m.Others) != 1 || m.Others[0].ID != "t-matte-grey" {
			t.Fatalf("the types tie: %+v", m)
		}
	}
	// A distance of several units shows a lower score: that type is not a choice.
	c := catalog
	c.Types = []Type{grey("t-basic-grey", "basic", "#818080FF"), grey("t-silk-grey", "silk", "#8A8080FF")}
	if m := Build(c, label, nil).Matches.Type; m == nil || *m.ID != "t-basic-grey" || len(m.Others) != 0 {
		t.Fatalf("one type is best: %+v", m)
	}
}

// Colour names whose scores differ below the shown step tie too: the closer name by its raw
// score is not picked alone.
func TestNamesWhoseScoresShowTheSameTie(t *testing.T) {
	const label = "ABCDEFGHIJKLMNOPQRST"
	sub, ins := "ABCDEFGHIJKLMNOPQRSX", "ABCDEFGHIJKLMNOPQRSTU"
	if a, b := similar(Key(label), Key(sub), false), similar(Key(label), Key(ins), false); a == b || round(a) != round(b) {
		t.Fatalf("the names must differ below the shown step: %v %v", a, b)
	}
	typ := func(id, sub, name string) Type {
		return Type{ID: id, Code: id, ColourName: name, Rgba: "#808080FF", MaterialID: "pla",
			BrandID: ptr("bambu"), SubtypeID: ptr(sub), LabelWeightG: 1000, DiameterMM: 1.75}
	}
	matte, basic := typ("t-matte", "matte", ins), typ("t-basic", "basic", sub)
	for _, order := range [][]Type{{matte, basic}, {basic, matte}} {
		c := catalog
		c.Types = order
		m := Build(c, Label{Brand: ptr("Bambu Lab"), Material: ptr("PLA"), ColourName: ptr(label)}, nil).Matches.Type
		if m == nil || *m.ID != "t-basic" || m.Exact || len(m.Others) != 1 || m.Others[0].ID != "t-matte" {
			t.Fatalf("the names tie, and the first type by its name is picked: %+v", m)
		}
	}
}

func TestADraftWithNoTypeCarriesTheLabel(t *testing.T) {
	a := Build(catalog, Label{Brand: ptr("Polymaker"), Material: ptr("PETG"), Variant: ptr("Glow"), ColourName: ptr("Black"),
		WeightG: ptr(1000.4), DiameterMM: ptr(2.85), NozzleTempMin: ptr(260.0), NozzleTempMax: ptr(230.0),
		BedTempMin: ptr(70.0), BedTempMax: ptr(80.0), DryingTempC: ptr(65.0), DryingHours: ptr(8.0)}, nil)
	got, _ := json.Marshal(a.Draft)
	want := `{"material_id":"petg","brand_id":"poly","colour_name":"Black","rgba":"#000000FF","diameter_mm":2.85,` +
		`"bed_temp_min":70,"bed_temp_max":80,"drying_temp_c":65,"drying_hours":8,"label_weight_g":1000}`
	if string(got) != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
	if len(a.Unmatched) != 1 || a.Unmatched[0] != "variant" {
		t.Fatalf("the variant matched no subtype of PETG: %v", a.Unmatched)
	}
}

func TestNoMaterialIsNoDraft(t *testing.T) {
	a := Build(catalog, Label{Brand: ptr("Overture"), Material: ptr("Nylon")}, nil)
	if a.Draft != nil {
		t.Fatalf("%+v", a.Draft)
	}
	if len(a.Unmatched) != 2 || a.Unmatched[0] != "material" || a.Unmatched[1] != "brand" {
		t.Fatalf("%v", a.Unmatched)
	}
	if a.Codes == nil || a.Unmatched == nil {
		t.Fatal("lists are empty, never null")
	}
}

func TestACodeNamesASpoolOrAType(t *testing.T) {
	reads := Classify([]Code{
		{Text: "S-12", Resolved: &codes.Resolved{Kind: "spool", ID: "s12"}},
		{Text: "T-3", Resolved: &codes.Resolved{Kind: "spool_type", ID: "t-green"}},
	})
	a := Build(catalog, Label{}, reads)
	if a.Existing == nil || a.Existing.ID != "s12" {
		t.Fatalf("the spool a label names: %+v", a.Existing)
	}
	if a.Draft == nil || *a.Draft.TypeID != "t-green" || !a.Matches.Type.Exact {
		t.Fatalf("the type a code names: %+v", a.Draft)
	}
}

func TestAValueOutOfRangeIsLeftOut(t *testing.T) {
	a := Build(catalog, Label{Material: ptr("ABS"), Rgba: ptr("red"), WeightG: ptr(0.2), DiameterMM: ptr(0.001),
		NozzleTempMin: ptr(0.0), DryingHours: ptr(1000.0)}, nil)
	got, _ := json.Marshal(a.Draft)
	if string(got) != `{"material_id":"abs"}` {
		t.Fatalf("%s", got)
	}
}

func TestRgbaOfTakesEachHexForm(t *testing.T) {
	for in, want := range map[string]string{"#00ae42": "#00AE42FF", "00AE4280": "#00AE4280", "0x00AE42": "#00AE42FF"} {
		if got := rgbaOf(in); got == nil || *got != want {
			t.Errorf("rgbaOf(%q) = %v, want %s", in, got, want)
		}
	}
	for _, in := range []string{"red", "#00AE4", "#00AE42F"} {
		if got := rgbaOf(in); got != nil {
			t.Errorf("rgbaOf(%q) = %s", in, *got)
		}
	}
}
