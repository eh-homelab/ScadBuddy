package tagreads

import (
	"encoding/json"
	"net/http"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/unknowntrays"
)

// row is a spool for the pure rank tests: the material "PLA", unplaced.
func row(id string, number int, rgba string) unknowntrays.SpoolRow {
	m := "PLA"
	return unknowntrays.SpoolRow{ID: id, Number: number, MaterialID: &m, Material: m, RGBA: &rgba}
}

var plaKeys = map[string]map[string]bool{"PLA": {"PLA": true}}

func order(c []candidate) []string {
	out := []string{}
	for _, x := range c {
		out = append(out, x.SpoolID)
	}
	return out
}

func TestTheTrayUUIDRanksFirstAboveACloserColour(t *testing.T) {
	f := tagFacts{tray: tray, material: "PLA", colour: ptr("#B8ACD680")}
	spools := []unknowntrays.SpoolRow{row("b", 1, "#B8ACD6FF"), row("a", 2, "#0000FFFF")}
	got := rankFor(f, spools, plaKeys, signals{seen: map[string]bool{"a": true}})
	if !slices.Equal(order(got), []string{"a", "b"}) {
		t.Fatalf("got %v", order(got))
	}
	if !slices.Equal(got[0].Reasons, []string{reasonTraySeen, reasonNoTag, reasonUnplaced, reasonSameMaterial}) {
		t.Errorf("a's reasons %v", got[0].Reasons)
	}
	if !slices.Equal(got[1].Reasons, []string{reasonSameColour, reasonNoTag, reasonUnplaced, reasonSameMaterial, reasonColourClose}) {
		t.Errorf("b's reasons %v", got[1].Reasons)
	}
}

func TestAnUntaggedSpoolRanksAboveATaggedOne(t *testing.T) {
	f := tagFacts{material: "PLA", colour: ptr("#B8ACD680")}
	spools := []unknowntrays.SpoolRow{row("tagged", 1, "#B8ACD0FF"), row("free", 2, "#0000FFFF")}
	got := rankFor(f, spools, plaKeys, signals{tagged: map[string]bool{"tagged": true}})
	if !slices.Equal(order(got), []string{"free", "tagged"}) {
		t.Fatalf("got %v", order(got))
	}
}

func TestTheSubtypeAndTheWeightRankOnlyForTheTagsMaterial(t *testing.T) {
	sub := "translucent"
	f := tagFacts{material: "PLA", colour: ptr("#B8ACD680"), subtypeID: &sub, weightG: ptr(1000)}
	plain := row("plain", 1, "#B8ACD0FF")
	weighed := row("weighed", 2, "#0000FFFF")
	weighed.LabelWeightG = ptr(1000)
	subtyped := row("subtyped", 3, "#0000FFFF")
	subtyped.SubtypeID = &sub
	other := row("other", 4, "#0000FFFF")
	petg := "PETG"
	other.MaterialID, other.Material, other.SubtypeID, other.LabelWeightG = &petg, petg, &sub, ptr(1000)
	got := rankFor(f, []unknowntrays.SpoolRow{plain, weighed, subtyped, other}, plaKeys, signals{})
	if !slices.Equal(order(got), []string{"subtyped", "weighed", "plain", "other"}) {
		t.Fatalf("got %v", order(got))
	}
	if !slices.Contains(got[0].Reasons, reasonSameSubtype) || !slices.Contains(got[1].Reasons, reasonSameWeight) ||
		slices.Contains(got[3].Reasons, reasonSameSubtype) || slices.Contains(got[3].Reasons, reasonSameWeight) {
		t.Errorf("reasons %v", got)
	}
}

// Review of #8649: an untagged spool of another material never ranks above a tagged spool of
// the tag's own; with no spool of the tag's material, no_tag counts for every spool.
func TestNoTagCountsForTheTagsMaterialFirst(t *testing.T) {
	f := tagFacts{material: "PLA", colour: ptr("#B8ACD680")}
	petg := row("petg", 1, "#B8ACD6FF")
	m := "PETG"
	petg.MaterialID, petg.Material = &m, m
	got := rankFor(f, []unknowntrays.SpoolRow{petg, row("pla", 2, "#0000FFFF")}, plaKeys, signals{tagged: map[string]bool{"pla": true}})
	if !slices.Equal(order(got), []string{"pla", "petg"}) {
		t.Fatalf("got %v", order(got))
	}
	if !slices.Contains(got[1].Reasons, reasonNoTag) || slices.Contains(got[0].Reasons, reasonNoTag) {
		t.Errorf("reasons %v", got)
	}
	tagged := row("tagged", 1, "#B8ACD6FF")
	tagged.MaterialID, tagged.Material = &m, m
	free := row("free", 2, "#0000FFFF")
	free.MaterialID, free.Material = &m, m
	got = rankFor(f, []unknowntrays.SpoolRow{tagged, free}, plaKeys, signals{tagged: map[string]bool{"tagged": true}})
	if !slices.Equal(order(got), []string{"free", "tagged"}) {
		t.Fatalf("with no PLA spool: got %v", order(got))
	}
	// Review of #8656: an archived PLA spool is no spool of the tag's material, so no_tag
	// still counts for every spool.
	gone := row("gone", 3, "#B8ACD6FF")
	gone.Archived = true
	got = rankFor(f, []unknowntrays.SpoolRow{tagged, free, gone}, plaKeys, signals{tagged: map[string]bool{"tagged": true}})
	if !slices.Equal(order(got), []string{"free", "tagged"}) {
		t.Fatalf("with only an archived PLA spool: got %v", order(got))
	}
}

// Review of #8649: each draft field the rank uses is read on its own, so a weight of 1000.0
// from Python keeps the subtype, and a field of another shape is none.
func TestDraftFactsReadsEachFieldOnItsOwn(t *testing.T) {
	for raw, want := range map[string]struct {
		sub    string
		weight int
	}{
		`{"subtype_id": "s1", "label_weight_g": 1000.0}`: {"s1", 1000},
		`{"subtype_id": "s1", "label_weight_g": "1000"}`: {"s1", 0},
		`{"subtype_id": 7, "label_weight_g": 250}`:       {"", 250},
		`{"label_weight_g": 1000.5}`:                     {"", 0},
		`{"label_weight_g": -1}`:                         {"", 0},
		`[1, 2]`:                                         {"", 0},
		`null`:                                           {"", 0},
	} {
		sub, weight := draftFacts(t.Context(), json.RawMessage(raw))
		gotSub, gotWeight := "", 0
		if sub != nil {
			gotSub = *sub
		}
		if weight != nil {
			gotWeight = *weight
		}
		if gotSub != want.sub || gotWeight != want.weight {
			t.Errorf("%s: %q %d, want %q %d", raw, gotSub, gotWeight, want.sub, want.weight)
		}
	}
}

// Review of #8665: a logged value is cut on a whole rune, so the line stays valid UTF-8.
func TestALoggedValueIsCutOnAWholeRune(t *testing.T) {
	short := `"ok"`
	if got := logValue([]byte(short)); got != short {
		t.Errorf("a short value: %q", got)
	}
	// 63 ASCII bytes, then "é" (2 bytes) across byte 64.
	long := strings.Repeat("a", 63) + "é" + "tail"
	got := logValue([]byte(long))
	if got != strings.Repeat("a", 63) || !utf8.ValidString(got) {
		t.Errorf("cut %q (%d bytes)", got, len(got))
	}
	if got := logValue([]byte(strings.Repeat("b", 100))); len(got) != logValueMax {
		t.Errorf("an ASCII value keeps %d bytes", len(got))
	}
	// Review of #8689: 62 ASCII bytes, then a 4-byte rune across byte 64, so the cut steps
	// back more than once.
	emoji := strings.Repeat("c", 62) + "\U0001F9F5" + "tail"
	if got := logValue([]byte(emoji)); got != strings.Repeat("c", 62) || !utf8.ValidString(got) {
		t.Errorf("cut %q (%d bytes)", got, len(got))
	}
}

func TestArchivedSpoolsAreNoCandidates(t *testing.T) {
	gone := row("gone", 1, "#B8ACD6FF")
	gone.Archived = true
	got := rankFor(tagFacts{material: "PLA"}, []unknowntrays.SpoolRow{gone, row("kept", 2, "#000000FF")},
		plaKeys, signals{seen: map[string]bool{"gone": true}, last: "gone"})
	if !slices.Equal(order(got), []string{"kept"}) {
		t.Fatalf("got %v", order(got))
	}
}

// candidatesOfAnswer is the answer's candidates by spool id, in order, and each one's reasons.
func candidatesOfAnswer(t *testing.T, answer map[string]any) ([]string, map[string][]string) {
	t.Helper()
	list, ok := answer["candidates"].([]any)
	if !ok {
		t.Fatalf("no candidates in %v", answer)
	}
	ids := []string{}
	reasons := map[string][]string{}
	for _, c := range list {
		m := c.(map[string]any)
		id := m["spool_id"].(string)
		ids = append(ids, id)
		for _, r := range m["reasons"].([]any) {
			reasons[id] = append(reasons[id], r.(string))
		}
	}
	return ids, reasons
}

// The fixture spool of #8161: its tag was bound to spool A once, and the binding ended. A
// read of either side ranks A first, above B of a closer colour, and above an untagged C; a
// tagged D ranks below C; an archived E that held the tag last is no candidate, and so no
// spool is last_bound.
func TestAnUnboundReadRanksTheSpoolsItMayBe(t *testing.T) {
	h := newHarness(t)
	h.exec(`INSERT INTO filament_materials (name) SELECT 'PLA'
 WHERE NOT EXISTS (SELECT 1 FROM filament_material_names WHERE key = 'PLA')`)
	pla := h.one("SELECT material_id::text FROM filament_material_names WHERE key = 'PLA'")
	spool := func(rgba string) string {
		return h.one("INSERT INTO filament_spools (material_id, rgba) VALUES ($1::uuid, $2) RETURNING id::text", pla, rgba).(string)
	}
	// B and D are close to the tag's #B8ACD680, not the same colour.
	a, b, c, d, e := spool("#0000FFFF"), spool("#B8ACD0FF"), spool("#00FF00FF"), spool("#B8ACD0FF"), spool("#B8ACD6FF")
	tag := h.one("INSERT INTO filament_tags (kind, tag_uid, tray_uuid) VALUES ('bambu_mifare', $1, $2) RETURNING id::text",
		uidA+"00000100", tray)
	h.exec("INSERT INTO filament_tag_bindings (tag_id, spool_id, unbound_at) VALUES ($1::uuid, $2::uuid, now())", tag, a)
	h.exec("INSERT INTO filament_tag_bindings (tag_id, spool_id, unbound_at) VALUES ($1::uuid, $2::uuid, now())", tag, e)
	h.exec("UPDATE filament_spools SET archived_at = now() WHERE id = $1::uuid", e)
	// B and D hold tags of their own, so both rank below the untagged C, though their colour
	// is closer.
	for i, s := range []string{b, d} {
		other := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', $1) RETURNING id::text", []string{"AA000001", "AA000002"}[i])
		h.exec("INSERT INTO filament_tag_bindings (tag_id, spool_id) VALUES ($1::uuid, $2::uuid)", other, s)
	}
	for _, read := range []map[string]any{mifareRead(uidA, block0A+" "+shared), mifareRead(uidB, block0B+" "+shared)} {
		status, answer := h.post(read)
		if status != http.StatusOK {
			t.Fatalf("%d %v", status, answer)
		}
		ids, reasons := candidatesOfAnswer(t, answer)
		if !slices.Equal(ids, []string{a, c, b, d}) {
			t.Errorf("candidates %v, want A %s, C %s, B %s, D %s", ids, a, c, b, d)
		}
		if !slices.Contains(reasons[a], reasonTraySeen) || !slices.Contains(reasons[c], reasonNoTag) ||
			slices.Contains(reasons[b], reasonNoTag) || !slices.Contains(reasons[b], reasonColourClose) ||
			slices.Contains(reasons[a], reasonLastBound) {
			t.Errorf("reasons %v", reasons)
		}
	}
}

// candidateOf is the answer's candidate for spool id, as JSON.
func candidateOf(t *testing.T, answer map[string]any, id string) map[string]any {
	t.Helper()
	for _, c := range answer["candidates"].([]any) {
		if m := c.(map[string]any); m["spool_id"] == id {
			return m
		}
	}
	t.Fatalf("no candidate %s in %v", id, answer["candidates"])
	return nil
}

// #8472, as measured on prod: the tag was bound to one spool until the phone unbound it. A read
// lists that spool first with when the binding ended, above a spool of the tag's type (its
// preset names the tag's Bambu code GFA17) and colour, above a spool of the tag's material and
// colour, and above an untagged spool. A spool in an AMS tray names the printer and the slot.
func TestTheLastSpoolRanksFirstThenTheTagsTypeAndColour(t *testing.T) {
	h := newHarness(t)
	h.exec(`INSERT INTO filament_materials (name) SELECT 'PLA'
 WHERE NOT EXISTS (SELECT 1 FROM filament_material_names WHERE key = 'PLA')`)
	pla := h.one("SELECT material_id::text FROM filament_material_names WHERE key = 'PLA'")
	kind := h.one(`INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g)
 VALUES ('GFA17', $1::uuid, '#B8ACD680', 1000) RETURNING id::text`, pla)
	h.exec(`INSERT INTO filament_spool_type_presets (type_id, printer_model, nozzle_diameter, slicer_filament)
 VALUES ($1::uuid, 'H2C', '0.4', 'GFA17')`, kind)
	spool := func(rgba string, typed bool) string {
		if typed {
			return h.one("INSERT INTO filament_spools (material_id, rgba, type_id) VALUES ($1::uuid, $2, $3::uuid) RETURNING id::text", pla, rgba, kind).(string)
		}
		return h.one("INSERT INTO filament_spools (material_id, rgba) VALUES ($1::uuid, $2) RETURNING id::text", pla, rgba).(string)
	}
	free, plain, typed, last := spool("#00FF00FF", false), spool("#B8ACD6FF", false), spool("#B8ACD6FF", true), spool("#0000FFFF", false)
	// plain and typed hold tags of their own; free holds none.
	for i, s := range []string{plain, typed} {
		other := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', $1) RETURNING id::text", []string{"AA000001", "AA000002"}[i])
		h.exec("INSERT INTO filament_tag_bindings (tag_id, spool_id) VALUES ($1::uuid, $2::uuid)", other, s)
	}
	tag := h.one("INSERT INTO filament_tags (kind, tag_uid, tray_uuid) VALUES ('bambu_mifare', $1, $2) RETURNING id::text",
		uidA+"00000100", tray)
	h.exec(`INSERT INTO filament_tag_bindings (tag_id, spool_id, bound_at, unbound_at)
 VALUES ($1::uuid, $2::uuid, '2026-11-01T00:00:00Z', '2026-11-28T05:19:42Z')`, tag, last)
	printer := h.one("INSERT INTO printers (id, serial, name, model) VALUES (gen_random_uuid(), 'SN1', 'H2C', 'H2C') RETURNING id::text")
	place := h.one(`INSERT INTO filament_locations (name, kind_id, printer_id, ams_id, tray_id)
 VALUES ('H2C AMS-A slot 2', (SELECT id FROM filament_location_kinds WHERE name = 'AMS'), $1::uuid, 0, 1) RETURNING id::text`, printer)
	h.exec("UPDATE filament_spools SET location_id = $1::uuid WHERE id = $2::uuid", place, typed)

	status, answer := h.post(mifareRead(uidA, block0A+" "+shared))
	if status != http.StatusOK {
		t.Fatalf("%d %v", status, answer)
	}
	ids, reasons := candidatesOfAnswer(t, answer)
	if !slices.Equal(ids[:4], []string{last, typed, plain, free}) {
		t.Fatalf("candidates %v, want last %s, typed %s, plain %s, free %s", ids, last, typed, plain, free)
	}
	if reasons[last][0] != reasonLastBound || !slices.Contains(reasons[typed], reasonSameCode) ||
		!slices.Contains(reasons[plain], reasonSameColour) || slices.Contains(reasons[plain], reasonSameCode) {
		t.Errorf("reasons %v", reasons)
	}
	if got := candidateOf(t, answer, last)["unbound_at"]; got != "2026-11-28T05:19:42Z" {
		t.Errorf("last's unbound_at %v", got)
	}
	if got := candidateOf(t, answer, plain)["unbound_at"]; got != nil {
		t.Errorf("plain's unbound_at %v", got)
	}
	held, ok := candidateOf(t, answer, typed)["in_tray"].(map[string]any)
	if !ok || held["printer_id"] != printer || held["printer_name"] != "H2C" || held["slot"] != unknowntrays.TrayLabel(0, 1) {
		t.Errorf("typed's in_tray %v", candidateOf(t, answer, typed)["in_tray"])
	}
	if got := candidateOf(t, answer, last)["in_tray"]; got != nil {
		t.Errorf("last's in_tray %v", got)
	}
}

// An NDEF read that answers bind_or_create gets candidates from Python's decoded material and
// colour; a blank tag lists only the spools it was bound to.
func TestAnNDEFReadListsCandidates(t *testing.T) {
	h := newHarness(t)
	h.exec(`INSERT INTO filament_materials (name) SELECT 'PLA'
 WHERE NOT EXISTS (SELECT 1 FROM filament_material_names WHERE key = 'PLA')`)
	pla := h.one("SELECT material_id::text FROM filament_material_names WHERE key = 'PLA'")
	spool := func(rgba string) string {
		return h.one("INSERT INTO filament_spools (material_id, rgba) VALUES ($1::uuid, $2) RETURNING id::text", pla, rgba).(string)
	}
	far, same, last := spool("#0000FFFF"), spool("#FF8800FF"), spool("#00FF00FF")
	tag := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('ntag_openspool', '53F64B94420001') RETURNING id::text").(string)
	h.exec("INSERT INTO filament_tag_bindings (tag_id, spool_id, unbound_at) VALUES ($1::uuid, $2::uuid, now())", tag, last)
	read := map[string]any{"uid": "53F64B94420001", "tag_type": nil, "records": []any{}}

	h.py.answer = `{"tag":{"id":"` + tag + `"},"spool":null,"decoded":{"format":"openspool","material":"PLA","rgba":"#FF8800FF"},"draft":null,"next":"bind_or_create"}`
	status, answer := h.post(read)
	if status != http.StatusOK {
		t.Fatalf("%d %v", status, answer)
	}
	ids, reasons := candidatesOfAnswer(t, answer)
	if !slices.Equal(ids, []string{last, same, far}) || !slices.Contains(reasons[same], reasonSameColour) {
		t.Errorf("decoded: candidates %v %v, want %s, %s, %s", ids, reasons, last, same, far)
	}

	h.py.answer = `{"tag":{"id":"` + tag + `"},"spool":null,"decoded":null,"draft":null,"next":"bind_or_create"}`
	if status, answer = h.post(read); status != http.StatusOK {
		t.Fatalf("%d %v", status, answer)
	}
	if ids, _ := candidatesOfAnswer(t, answer); !slices.Equal(ids, []string{last}) {
		t.Errorf("blank: candidates %v, want only %s", ids, last)
	}

	// #9504: a tag a spool holds lists no candidates, whatever its next step says.
	h.py.answer = `{"tag":{"id":"` + tag + `"},"spool":{"id":"` + same + `"},"decoded":{"format":"openspool","material":"PLA","rgba":"#FF8800FF"},"draft":null,"next":"bind_or_create"}`
	if status, answer = h.post(read); status != http.StatusOK {
		t.Fatalf("%d %v", status, answer)
	}
	if _, ok := answer["candidates"]; ok {
		t.Errorf("held: candidates %v", answer["candidates"])
	}

	h.py.answer = `{"tag":{"id":"` + tag + `"},"spool":null,"decoded":null,"draft":null,"resolved":{},"next":"open_code"}`
	if status, answer = h.post(read); status != http.StatusOK {
		t.Fatalf("%d %v", status, answer)
	}
	if _, ok := answer["candidates"]; ok {
		t.Errorf("open_code: candidates %v", answer["candidates"])
	}
}

// A tag that gives no material and no colour lists only the spools with a history lead.
func TestATagWithNoMaterialOrColourListsOnlyItsHistory(t *testing.T) {
	spools := []unknowntrays.SpoolRow{row("a", 1, "#B8ACD6FF"), row("seen", 2, "#0000FFFF"), row("last", 3, "#00FF00FF")}
	got := rankFor(tagFacts{colour: ptr("not a colour")}, spools, plaKeys,
		signals{seen: map[string]bool{"seen": true, "last": true}, last: "last"})
	if !slices.Equal(order(got), []string{"last", "seen"}) {
		t.Fatalf("got %v", order(got))
	}
	if !slices.Equal(got[0].Reasons[:2], []string{reasonLastBound, reasonTraySeen}) {
		t.Errorf("last's reasons %v", got[0].Reasons)
	}
	if got := rankFor(tagFacts{}, spools, plaKeys, signals{}); len(got) != 0 {
		t.Errorf("with no history: %v", order(got))
	}
}

// same_code counts only with the tag's colour: a spool of the coded type in another colour
// ranks with the rest.
func TestTheCodeCountsOnlyWithTheColour(t *testing.T) {
	f := tagFacts{material: "PLA", colour: ptr("#B8ACD680"), code: "GFA17"}
	spools := []unknowntrays.SpoolRow{row("other", 1, "#0000FFFF"), row("coded", 2, "#B8ACD6FF")}
	got := rankFor(f, spools, plaKeys, signals{coded: map[string]bool{"other": true, "coded": true}})
	if !slices.Equal(order(got), []string{"coded", "other"}) {
		t.Fatalf("got %v", order(got))
	}
	if !slices.Contains(got[0].Reasons, reasonSameCode) || slices.Contains(got[1].Reasons, reasonSameCode) {
		t.Errorf("reasons %v", got)
	}
}

// A printer's latest report shows the tag's tray UUID in the AMS tray a spool is placed in:
// that spool was seen with it.
func TestASpoolInTheTrayThatReportsTheTrayUUIDWasSeen(t *testing.T) {
	h := newHarness(t)
	h.exec(`INSERT INTO filament_materials (name) SELECT 'PLA'
 WHERE NOT EXISTS (SELECT 1 FROM filament_material_names WHERE key = 'PLA')`)
	pla := h.one("SELECT material_id::text FROM filament_material_names WHERE key = 'PLA'")
	printer := h.one("INSERT INTO printers (id, serial, name, model) VALUES (gen_random_uuid(), 'SN1', 'H2C', 'H2C') RETURNING id::text")
	place := h.one(`INSERT INTO filament_locations (name, kind_id, printer_id, ams_id, tray_id)
 VALUES ('H2C AMS-B slot 3', (SELECT id FROM filament_location_kinds WHERE name = 'AMS'), $1::uuid, 1, 2) RETURNING id::text`, printer)
	near := h.one("INSERT INTO filament_spools (material_id, rgba) VALUES ($1::uuid, '#B8ACD6FF') RETURNING id::text", pla)
	placed := h.one("INSERT INTO filament_spools (material_id, rgba, location_id) VALUES ($1::uuid, '#0000FFFF', $2::uuid) RETURNING id::text", pla, place)
	// Every malformed unit and tray is skipped, not a failed read.
	h.exec(`INSERT INTO printer_reports (printer_id, report, seen_at) VALUES ($1::uuid, $2::jsonb, now())`, printer,
		`{"ams": {"ams": [7, {"id": "x", "tray": [{"id": "0", "tray_uuid": "`+tray+`"}]},
		  {"id": "1", "tray": "none"}, {"id": "1", "tray": [1, {"id": "2", "tray_uuid": "`+tray+`"}]}]}}`)
	status, answer := h.post(mifareRead(uidA, block0A+" "+shared))
	if status != http.StatusOK {
		t.Fatalf("%d %v", status, answer)
	}
	ids, reasons := candidatesOfAnswer(t, answer)
	if len(ids) != 2 || ids[0] != placed || ids[1] != near || !slices.Contains(reasons[placed.(string)], reasonTraySeen) {
		t.Errorf("candidates %v %v, want %v then %v", ids, reasons, placed, near)
	}
}

// A read whose tag a spool holds has no candidates.
func TestABoundReadHasNoCandidates(t *testing.T) {
	h := newHarness(t)
	h.py.answer = `{"tag":{"id":"t"},"spool":{"id":"s"},"decoded":null,"draft":null,"resolved":null,"next":"open_spool"}`
	status, answer := h.post(mifareRead(uidA, block0A+" "+shared))
	if status != http.StatusOK {
		t.Fatalf("%d %v", status, answer)
	}
	if _, ok := answer["candidates"]; ok {
		t.Errorf("candidates %v", answer["candidates"])
	}
}
