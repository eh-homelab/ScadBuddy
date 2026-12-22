package printerrefill

import (
	"encoding/json"
	"reflect"
	"testing"
)

// The values below were measured on prod on 2026-12-22 with read-only SQL on
// printer_reports.report: the H2C 3DP-31B-598 and the H3C 3DP-32X-898.

func TestFlagBitReadsHexOfAnyLengthFromTheRight(t *testing.T) {
	cases := []struct {
		text string
		bit  int
		want bool
	}{
		{"10002013FF", 25, false}, // the H2C's fun2: FilaBackup
		{"10002013FF", 26, false},
		{"18F833B7F", 25, true}, // the H3C's fun2: RefillInfo, editable
		{"18F833B7F", 26, true},
		{"18F833B7F", 24, true},
		{"18F833B7F", 28, false},
		{"18F833B7F", 31, true},
		{"0x2000000", 25, true},
		{" 2-000-000 ", 25, true}, // what is not a hex digit is dropped
		{"FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF", 100, true},
		{"1", 25, false}, // past the digits
		{"", 0, false},
		{"zz", 0, false},
	}
	for _, c := range cases {
		if got := FlagBit(c.text, c.bit); got != c.want {
			t.Errorf("FlagBit(%q, %d) = %v", c.text, c.bit, got)
		}
	}
}

func TestCfgBit18IsAutoRefill(t *testing.T) {
	for _, cfg := range []string{"D0181FDA99", "7C0306FDA19"} { // the H2C's and the H3C's
		if on, ok := cfgBit(cfg, 18); !ok || !on {
			t.Errorf("%s: %v %v", cfg, on, ok)
		}
	}
	if on, ok := cfgBit("D0181BDA99", 18); !ok || on {
		t.Errorf("bit 18 clear: %v %v", on, ok)
	}
	if _, ok := cfgBit("not hex", 18); ok {
		t.Error("a cfg that is not hex reads")
	}
}

func TestRefillIndexMapFollowsStudio(t *testing.T) {
	index := RefillIndexMap([]Unit{
		{ID: 0, Type: 3, Slots: []int{0, 1, 2, 3}}, // AMS 2 Pro: ams_id*4 + slot
		{ID: 3, Type: 1, Slots: []int{0, 1}},       // AMS
		{ID: 128, Type: 4, Slots: []int{0}},        // AMS HT: ams_id - 128 + 16
		{ID: 129, Type: 4, Slots: []int{0}},        //
		{ID: 1, Type: 5, Slots: []int{2}},          // mixed AMS lite: 24 + slot
		{ID: 32, Type: 6, Slots: []int{0, 3, 8}},   // AMS-3H: 28 + slot
		{ID: 2, Type: 2, Slots: []int{1}},          // AMS lite, not mixed: ams_id*4 + slot
	})
	want := map[int]slotKey{
		0: {0, 0}, 1: {0, 1}, 2: {0, 2}, 3: {0, 3},
		12: {3, 0}, 13: {3, 1},
		16: {128, 0}, 17: {129, 0},
		26: {1, 2},
		28: {32, 0}, 31: {32, 3}, 36: {32, 8},
		9: {2, 1},
	}
	if !reflect.DeepEqual(index, want) {
		t.Errorf("%v", index)
	}
	// AMS-3P takes 28 + slot too: Studio's 37 + slot branch is never reached.
	if got := RefillIndexMap([]Unit{{ID: 33, Type: 7, Slots: []int{1}}}); !reflect.DeepEqual(got, map[int]slotKey{29: {33, 1}}) {
		t.Errorf("AMS-3P: %v", got)
	}
}

func TestTheH2CsMaskIsAMS3Slots0And1(t *testing.T) {
	index := RefillIndexMap([]Unit{{ID: 0, Type: 3, Slots: []int{0, 1, 2, 3}}, {ID: 3, Type: 3, Slots: []int{0, 1, 2, 3}}})
	if got := MaskSlots(12288, index); !reflect.DeepEqual(got, []slotKey{{3, 0}, {3, 1}}) {
		t.Errorf("%v", got)
	}
	// A bit no reported slot has names nothing.
	if got := MaskSlots(1<<20, index); len(got) != 0 {
		t.Errorf("%v", got)
	}
}

// h2c is the H2C's report as measured, cut to what the decode reads.
const h2c = `{
	"fun2": "10002013FF", "cfg": "D0181FDA99",
	"device": {"extruder": {"info": [
		{"id": 0, "filam_bak": [12288], "info": 1545},
		{"id": 1, "filam_bak": [12288], "info": 1048}
	]}},
	"ams": {"ams": [
		{"id": "0", "info": "11002E03", "tray": [{"id": "0", "tray_type": "PLA", "tray_color": "27272CFF", "tray_info_idx": "GFA00"}]},
		{"id": "3", "info": "11002E03", "tray": [
			{"id": "0", "tray_type": "PLA", "tray_color": "000080FF", "tray_info_idx": "P56e25b4", "cols": ["000080FF"], "ctype": 2},
			{"id": "1", "tray_type": "PLA", "tray_color": "000080FF", "tray_info_idx": "P56e25b4", "cols": ["000080FF"], "ctype": 2},
			{"id": "2", "tray_type": "", "tray_color": "00000000", "tray_info_idx": ""}
		]},
		{"id": "128", "info": "11002E04", "tray": [{"id": "0", "tray_type": "PETG", "tray_color": "A7AEB2FF", "tray_info_idx": "OFYPdQJh"}]}
	]},
	"vir_slot": [{"id": "254", "tray_type": "", "tray_color": "00000000"}]
}`

func TestTheH2CDecodesAsFilaBackup(t *testing.T) {
	got := Decode([]byte(h2c))
	if got.Format != FormatFilaBackup || got.Editable || got.Enabled == nil || !*got.Enabled {
		t.Fatalf("%+v", got)
	}
	if len(got.Groups) != 2 {
		t.Fatalf("groups: %+v", got.Groups)
	}
	for n, g := range got.Groups {
		if *g.Extruder != n || g.Tag != nil || g.Nozzle != nil || *g.FilamentID != "P56e25b4" ||
			!reflect.DeepEqual(g.Colours, []string{"#000080"}) || *g.ColourType != "single" {
			t.Errorf("group %d: %+v", n, g)
		}
		want := []Slot{
			{AmsID: 3, SlotID: 0, Material: ptr("PLA"), Colour: ptr("#000080"), TrayInfoIdx: ptr("P56e25b4")},
			{AmsID: 3, SlotID: 1, Material: ptr("PLA"), Colour: ptr("#000080"), TrayInfoIdx: ptr("P56e25b4")},
		}
		if !reflect.DeepEqual(g.Slots, want) {
			t.Errorf("group %d's slots: %s", n, mustJSON(g.Slots))
		}
	}
}

func TestTheH3CDecodesAsAnEmptyRefillInfo(t *testing.T) {
	got := Decode([]byte(`{"fun2": "18F833B7F", "cfg": "7C0306FDA19", "RefillInfo": [],
		"device": {"extruder": {"info": [{"id": 0, "info": 1}]}},
		"ams": {"ams": [{"id": "32", "info": "240002006", "tray": [{"id": "0"}, {"id": "1"}]}]}}`))
	if got.Format != FormatRefillInfo || !got.Editable || !*got.Enabled || got.Groups == nil || len(got.Groups) != 0 {
		t.Errorf("%+v", got)
	}
}

func TestARefillInfoGroupIsReadAsStudioParsesIt(t *testing.T) {
	got := Decode([]byte(`{"fun2": "2000000", "RefillInfo": [
		{"tag": "g1", "chain_fila": "GFA00", "color": {"col": ["FF0000FF", "bad", 7], "ctype": 1},
		 "nozzle": {"dia": 40, "vol": "H"},
		 "spool": [{"pos": 8193, "ext": 1}, {"pos": 1, "ext": 0}, {"pos": 2}, {"ext": 0}, "x"]},
		"not an object",
		{"tag": "g2", "color": {"ctype": 9}, "nozzle": {"vol": "Q"}}
	], "ams": {"ams": [{"id": 0, "tray": [{"id": 1, "tray_type": "PLA", "tray_color": "112233FF", "tray_info_idx": "GFA00"}]}]}}`))
	if got.Format != FormatRefillInfo || got.Editable || got.Enabled != nil {
		t.Fatalf("%+v", got)
	}
	if len(got.Groups) != 2 {
		t.Fatalf("%s", mustJSON(got.Groups))
	}
	g := got.Groups[0]
	if *g.Tag != "g1" || *g.FilamentID != "GFA00" || !reflect.DeepEqual(g.Colours, []string{"#FF0000"}) ||
		*g.ColourType != "multi" || *g.Nozzle.Diameter != 0.4 || *g.Nozzle.Flow != "high_flow" || g.Extruder != nil {
		t.Errorf("g1: %s", mustJSON(g))
	}
	// 8193 = (32 << 8) | 1; the order is the order of use.
	want := []Slot{
		{AmsID: 32, SlotID: 1, Created: ptr("manual")},
		{AmsID: 0, SlotID: 1, Created: ptr("auto"), Material: ptr("PLA"), Colour: ptr("#112233"), TrayInfoIdx: ptr("GFA00")},
		{AmsID: 0, SlotID: 2},
	}
	if !reflect.DeepEqual(g.Slots, want) {
		t.Errorf("g1's slots: %s", mustJSON(g.Slots))
	}
	g2 := got.Groups[1]
	if *g2.Tag != "g2" || g2.ColourType != nil || g2.Nozzle == nil || g2.Nozzle.Flow != nil || g2.Nozzle.Diameter != nil || len(g2.Slots) != 0 {
		t.Errorf("g2: %s", mustJSON(g2))
	}
}

// A spool on an external holder is a virtual tray: Studio's ams id 255 (the main extruder's)
// or 254 (the deputy's), slot 0, read from vir_slot, or from older firmware's one vt_tray.
func TestARefillInfoSlotOnAVirtualTrayTakesItsTray(t *testing.T) {
	got := Decode([]byte(`{"fun2": "2000000", "RefillInfo": [
		{"tag": "g1", "spool": [{"pos": 65280, "ext": 0}, {"pos": 65024, "ext": 1}]}
	], "vir_slot": [
		{"id": 255, "tray_type": "PETG", "tray_color": "00FF00FF", "tray_info_idx": "GFG00"},
		{"id": 254, "tray_type": "PLA", "tray_color": "0000FFFF"}
	]}`))
	want := []Slot{
		{AmsID: 255, SlotID: 0, Created: ptr("auto"), Material: ptr("PETG"), Colour: ptr("#00FF00"), TrayInfoIdx: ptr("GFG00")},
		{AmsID: 254, SlotID: 0, Created: ptr("manual"), Material: ptr("PLA"), Colour: ptr("#0000FF")},
	}
	if len(got.Groups) != 1 || !reflect.DeepEqual(got.Groups[0].Slots, want) {
		t.Errorf("vir_slot: %s", mustJSON(got.Groups))
	}
	old := Decode([]byte(`{"fun2": "2000000", "RefillInfo": [{"spool": [{"pos": 65280}]}],
		"vt_tray": {"id": 255, "tray_type": "TPU", "tray_color": "FFFFFFFF"}}`))
	if len(old.Groups) != 1 || !reflect.DeepEqual(old.Groups[0].Slots, []Slot{
		{AmsID: 255, SlotID: 0, Material: ptr("TPU"), Colour: ptr("#FFFFFF")},
	}) {
		t.Errorf("vt_tray: %s", mustJSON(old.Groups))
	}
}

func TestOddReportsDecodeWithNoGroups(t *testing.T) {
	for _, raw := range []string{`null`, `[]`, `"x"`, `{}`, `{"device": 3, "ams": "x", "fun2": 7}`, `{"fun2": "2000000", "RefillInfo": {"tag": "x"}}`} {
		got := Decode([]byte(raw))
		if got.Groups == nil || len(got.Groups) != 0 || got.Enabled != nil {
			t.Errorf("%s: %+v", raw, got)
		}
	}
	// With no fun2 Studio keeps its default, FilaBackup.
	if got := Decode([]byte(`{"RefillInfo": [{"tag": "x"}]}`)); got.Format != FormatFilaBackup || len(got.Groups) != 0 {
		t.Errorf("no fun2: %+v", got)
	}
}

func TestAPrintsOwnFilamBakIsTheMainExtruders(t *testing.T) {
	got := Decode([]byte(`{"filam_bak": [3], "ams": {"ams": [{"id": "0", "tray": [{"id": "0"}, {"id": "1"}, {"id": "2"}]}]}}`))
	if len(got.Groups) != 1 || *got.Groups[0].Extruder != 0 || len(got.Groups[0].Slots) != 2 ||
		got.Groups[0].Slots[1] != (Slot{AmsID: 0, SlotID: 1}) || got.Groups[0].FilamentID != nil {
		t.Errorf("%s", mustJSON(got.Groups))
	}
	// device.extruder.info wins over it.
	got = Decode([]byte(`{"filam_bak": [3], "device": {"extruder": {"info": [{"id": 1, "filam_bak": [1]}]}},
		"ams": {"ams": [{"id": "0", "tray": [{"id": "0"}, {"id": "1"}]}]}}`))
	if len(got.Groups) != 1 || *got.Groups[0].Extruder != 1 || len(got.Groups[0].Slots) != 1 {
		t.Errorf("%s", mustJSON(got.Groups))
	}
}

func TestHexColour(t *testing.T) {
	for raw, want := range map[string]*string{
		"000080FF": ptr("#000080"), "#a7aeb2": ptr("#A7AEB2"), "F5B6CD80": ptr("#F5B6CD"),
		"00000000": nil, "": nil, "xyz": nil,
	} {
		got := hexColour(raw)
		if (got == nil) != (want == nil) || (got != nil && *got != *want) {
			t.Errorf("%q: %v", raw, got)
		}
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// Supported is the report's support_filament_backup when it has one, else whether the report
// carries refill data.
func TestSupportedIsTheFlagElseTheRefillData(t *testing.T) {
	cases := []struct {
		report string
		want   bool
	}{
		{`{"support_filament_backup": false, "filam_bak": [3]}`, false},
		{`{"support_filament_backup": true}`, true},
		{`{"filam_bak": []}`, true},
		{`{"RefillInfo": []}`, true},
		{`{"device": {"extruder": {"info": [{"id": 0}, {"id": 1, "filam_bak": [12288]}]}}}`, true},
		{`{"device": {"extruder": {"info": [{"id": 0}]}}, "cfg": "D0181FDA99"}`, false},
		{`{"support_filament_backup": "yes"}`, false},
		{`[]`, false},
	}
	for _, c := range cases {
		if got := Decode([]byte(c.report)).Supported; got != c.want {
			t.Errorf("%s: %v", c.report, got)
		}
	}
	if !Decode([]byte(h2c)).Supported {
		t.Error("the H2C's report")
	}
}
