package rackusage

import (
	"os"
	"slices"
	"testing"
)

func fixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

// serials are the hotends' serials in position order, and their positions.
func serials(rack []Hotend) ([]string, []int) {
	var names []string
	var positions []int
	for _, h := range rack {
		names = append(names, h.Serial)
		positions = append(positions, h.Position)
	}
	return names, positions
}

// The H2C (prod's stored report of 2026-12-13, serials replaced): rack ids 16 to 21 less
// 17, which is on the carriage (id 0, src_id 17). The left extruder's hotend (id 1) is
// not on the rack.
func TestTheH2CsRackIsItsSixPositions(t *testing.T) {
	rack := Rack(fixture(t, "h2c-nozzle.json"))
	names, positions := serials(rack)
	if !slices.Equal(positions, []int{1, 2, 3, 4, 5, 6}) ||
		!slices.Equal(names, []string{"H2C-SN-16", "H2C-SN-17", "H2C-SN-18", "H2C-SN-19", "H2C-SN-20", "H2C-SN-21"}) {
		t.Fatalf("positions %v, serials %v", positions, names)
	}
	h := rack[0]
	if h.NozzleDiameter != "0.4" || h.NozzleType != "HH01" || !h.HighFlow() || h.Wear == nil || *h.Wear != 128 ||
		h.FilamentID != "P56e25b4" || h.FilamentColour != "000080FF" {
		t.Errorf("position 1: %+v", h)
	}
}

// The H3C (prod's stored report of 2026-12-13, serials replaced) has nine: ids 16 to 24,
// each with addr_id 0 to 8, and its carriage hotend (id 0) at addr_id 3, position 4. A
// rack of six positions would drop 7 to 9.
func TestTheH3CsRackIsItsNinePositions(t *testing.T) {
	rack := Rack(fixture(t, "h3c-nozzle.json"))
	names, positions := serials(rack)
	if !slices.Equal(positions, []int{1, 2, 3, 4, 5, 6, 7, 8, 9}) {
		t.Fatalf("positions %v", positions)
	}
	for i, name := range names {
		if want := "H3C-SN-" + string(rune('1'+i)); name != want {
			t.Errorf("position %d: %s, want %s", i+1, name, want)
		}
	}
	if h := rack[7]; h.NozzleType != "HT01" || h.HighFlow() || h.FilamentID != "" || h.FilamentColour != "00000000" {
		t.Errorf("position 8: %+v", h)
	}
	if h := rack[0]; h.HighFlow() || h.Wear == nil || *h.Wear != 0 {
		t.Errorf("position 1: %+v", h)
	}
}

// With no addr_id and no src_id, the carriage hotend fills the one position missing below
// the highest one listed, as rack/rank.py rack_positions; with two missing it is left out.
func TestTheCarriageFillsTheOneGap(t *testing.T) {
	one := []byte(`{"info": [{"id": 16, "sn": "a"}, {"id": 18, "sn": "c"}, {"id": 0, "sn": "b"}]}`)
	if names, positions := serials(Rack(one)); !slices.Equal(names, []string{"a", "b", "c"}) ||
		!slices.Equal(positions, []int{1, 2, 3}) {
		t.Errorf("one gap: %v %v", names, positions)
	}
	two := []byte(`{"info": [{"id": 16, "sn": "a"}, {"id": 19, "sn": "d"}, {"id": 0, "sn": "b"}]}`)
	if names, _ := serials(Rack(two)); !slices.Equal(names, []string{"a", "d"}) {
		t.Errorf("two gaps: %v", names)
	}
	// src_id names it when the gap is the last position.
	last := []byte(`{"src_id": 18, "info": [{"id": 16, "sn": "a"}, {"id": 17, "sn": "b"}, {"id": 0, "sn": "c"}]}`)
	if names, positions := serials(Rack(last)); !slices.Equal(names, []string{"a", "b", "c"}) ||
		!slices.Equal(positions, []int{1, 2, 3}) {
		t.Errorf("src_id: %v %v", names, positions)
	}
}

// A printer with no rack id lists none, as printers/status.py _scan_nozzles; so does a
// report with no nozzle block or a block that is not an object.
func TestNoRackListsNone(t *testing.T) {
	for _, block := range []string{
		``, `null`, `[]`, `"x"`, `{}`, `{"info": "x"}`,
		`{"info": [{"id": 0, "sn": "a"}, {"id": 1, "sn": "b"}]}`,
	} {
		if rack := Rack([]byte(block)); len(rack) != 0 {
			t.Errorf("%s: %+v", block, rack)
		}
	}
}

// Each field reads as status.py reads it: N/A and null serials are empty, a numeric id
// in a string counts, a non-string fila_id is empty, and an entry with no id is skipped.
func TestAnEntryReadsAsPythonReadsIt(t *testing.T) {
	rack := Rack([]byte(`{"info": [
		{"id": "16", "sn": " N/A ", "diameter": 0.6, "type": "HS01", "wear": "12", "fila_id": 7, "color_m": "#ff0000"},
		{"id": 17, "sn": null, "diameter": "0.4", "wear": 9.9},
		{"sn": "no-id"},
		"not an entry"
	]}`))
	if len(rack) != 2 {
		t.Fatalf("%+v", rack)
	}
	if h := rack[0]; h.Serial != "" || h.NozzleDiameter != "0.6" || *h.Wear != 12 || h.FilamentID != "" || h.FilamentColour != "#ff0000" {
		t.Errorf("first: %+v", h)
	}
	if h := rack[1]; h.Serial != "" || h.NozzleDiameter != "0.4" || *h.Wear != 9 || h.NozzleType != "" {
		t.Errorf("second: %+v", h)
	}
}

// A number reads as Python's str of what json.loads gives: an int is its digits, a float
// its shortest repr with a ".0" when integral, and an exponent from 1e16 up and below 1e-4.
// Each want is python3's output for the same JSON text.
func TestANumberReadsAsPythonsStr(t *testing.T) {
	for raw, want := range map[string]string{
		`0.40`:                 "0.4",
		`0.6`:                  "0.6",
		`1.0`:                  "1.0",
		`1`:                    "1",
		`1e2`:                  "100.0",
		`123456789.0`:          "123456789.0",
		`1e15`:                 "1000000000000000.0",
		`9999999999999998.0`:   "9999999999999998.0",
		`1E16`:                 "1e+16",
		`1e100`:                "1e+100",
		`0.0001`:               "0.0001",
		`0.000123`:             "0.000123",
		`0.00001`:              "1e-05",
		`1.5e-5`:               "1.5e-05",
		`2.5e-7`:               "2.5e-07",
		`12345678901234567890`: "12345678901234567890",
		`1e400`:                "inf",
		`-1e400`:               "-inf",
		`0`:                    "",
		`0.0`:                  "",
		`-0.0`:                 "",
	} {
		if got := pyStr([]byte(raw)); got != want {
			t.Errorf("%s: %q, want %q", raw, got, want)
		}
	}
}

func TestARackColourIsRRGGBB(t *testing.T) {
	for raw, want := range map[string]string{"C12E1FFF": "#C12E1F", "#ff0000": "#FF0000", " 1a1a1aff ": "#1A1A1A"} {
		if got := rackColour(raw); got == nil || *got != want {
			t.Errorf("%q: %v, want %s", raw, got, want)
		}
	}
	for _, raw := range []string{"00000000", "FFFFFF00", "", "red", "-12345"} {
		if got := rackColour(raw); got != nil {
			t.Errorf("%q: %s, want none", raw, *got)
		}
	}
}
