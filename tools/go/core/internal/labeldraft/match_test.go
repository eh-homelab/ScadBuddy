package labeldraft

import "testing"

var materials = []Name{
	{ID: "pla", Name: "PLA", Key: "PLA"},
	{ID: "plaplus", Name: "PLA+", Key: "PLAPLUS"},
	{ID: "petg", Name: "PETG", Key: "PETG"},
	{ID: "petgcf", Name: "PETG-CF", Key: "PETGCF"},
	{ID: "abs", Name: "ABS", Key: "ABS"},
	{ID: "asa", Name: "ASA", Key: "ASA"},
	{ID: "tpu", Name: "TPU", Key: "TPU"},
	{ID: "tpu", Name: "TPU", Key: "TPU95A"}, // an alias
}

var brands = []Name{
	{ID: "bambu", Name: "Bambu Lab", Key: "BAMBULAB"},
	{ID: "poly", Name: "Polymaker", Key: "POLYMAKER"},
	{ID: "esun", Name: "eSUN", Key: "ESUN"},
}

func TestKeyIsTheCatalogsKey(t *testing.T) {
	for in, want := range map[string]string{
		"PLA+": "PLAPLUS", "Dual-Color": "DUALCOLOR", " pla basic ": "PLABASIC", "Bambu Lab": "BAMBULAB", "Café": "CAFÉ",
	} {
		if got := Key(in); got != want {
			t.Errorf("Key(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestAMaterialMatchesByKeyAliasOrAWordOfTheText(t *testing.T) {
	for _, tc := range []struct {
		text, id string
		exact    bool
		rest     string
	}{
		{"pla", "pla", true, ""},
		{"PLA+", "plaplus", true, ""},
		{"pla plus", "plaplus", true, ""},
		{"TPU 95A", "tpu", true, ""},
		{"Silk PLA", "pla", false, "Silk"},
		{"Bambu Lab PLA Basic", "pla", false, "Bambu Lab Basic"},
		{"PETG", "petg", true, ""},
		{"PETG CF", "petgcf", true, ""},
	} {
		m := match(tc.text, materials, false)
		if m == nil || m.ID == nil || *m.ID != tc.id || m.Exact != tc.exact || m.rest != tc.rest {
			t.Errorf("%q: %+v", tc.text, m)
		}
	}
}

func TestAShortOrDifferentMaterialIsNoMatch(t *testing.T) {
	for _, text := range []string{"PET", "Nylon", "PC"} {
		if m := match(text, materials, false); m == nil || m.ID != nil {
			t.Errorf("%q matched: %+v", text, m)
		}
	}
	// ABS and ASA differ by two of three letters: neither is the other.
	if m := match("ABS", materials, false); m.ID == nil || *m.ID != "abs" {
		t.Errorf("ABS: %+v", m)
	}
	if m := match("", materials, false); m != nil {
		t.Errorf("an empty text matches nothing: %+v", m)
	}
}

func TestABrandMatchesWithATypoOrItsFirstWord(t *testing.T) {
	for text, id := range map[string]string{"Bambu Lab": "bambu", "Bambulab": "bambu", "Bambu": "bambu", "Polymakr": "poly", "ESUN": "esun"} {
		m := match(text, brands, true)
		if m == nil || m.ID == nil || *m.ID != id {
			t.Errorf("%q: %+v", text, m)
		}
	}
	m := match("Overture", brands, true)
	if m.ID != nil {
		t.Errorf("an unknown brand matched: %+v", m)
	}
}

func TestAMatchListsTheOtherChoices(t *testing.T) {
	m := match("PETG-C", materials, false)
	if m.ID == nil || *m.ID != "petgcf" || len(m.Others) == 0 || m.Others[0].ID != "petg" {
		t.Fatalf("%+v", m)
	}
	if len(m.Others) > othersMax {
		t.Fatalf("at most %d others: %+v", othersMax, m.Others)
	}
}

func TestDistanceIsLevenshtein(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want int
	}{{"", "", 0}, {"ABC", "", 3}, {"KITTEN", "SITTING", 3}, {"PLA", "PLA", 0}, {"ÉA", "EA", 1}} {
		if got := distance([]rune(tc.a), []rune(tc.b)); got != tc.want {
			t.Errorf("distance(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}
