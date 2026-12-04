package tagreads

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// #7905: the tag an AMS slot reports, recorded as a read.

const (
	slotTray = "D3B5D4BCA6044374A9B52E9C2DC9AC6A"
	slotUID  = "DC999BE3"
)

// slotPrinter makes a printer and, unless report is "", its printer_reports row seen now; it
// answers the printer's id.
func (h *harness) slotPrinter(report string) string {
	h.t.Helper()
	return h.slotPrinterSeen(report, "0")
}

// slotPrinterSeen is slotPrinter with the report seen age ago (a Postgres interval).
func (h *harness) slotPrinterSeen(report, age string) string {
	h.t.Helper()
	printer := h.one("INSERT INTO printers (id, serial, name, model) VALUES (gen_random_uuid(), 'SN1', 'H2C', 'H2C') RETURNING id::text").(string)
	if report != "" {
		h.exec(`INSERT INTO printer_reports (printer_id, report, seen_at) VALUES ($1::uuid, $2::jsonb, now() - $3::interval)`,
			printer, report, age)
	}
	return printer
}

// slotReport is a report whose unit "0" holds tray in tray "2", after units and trays of other
// shapes that the route skips.
func slotReport(tray map[string]any) string {
	tray["id"] = "2"
	raw, _ := json.Marshal(map[string]any{"ams": map[string]any{"ams": []any{
		7, map[string]any{"id": "x", "tray": []any{tray}}, map[string]any{"id": "0", "tray": "none"},
		map[string]any{"id": "0", "tray": []any{1, map[string]any{"id": "1"}, tray}},
	}}})
	return string(raw)
}

func slotTrayOf(uuid, uid string) map[string]any {
	return map[string]any{"tray_uuid": uuid, "tag_uid": uid, "tray_type": "PLA", "tray_sub_brands": "PLA Basic",
		"tray_color": "FFFFFFFF", "remain": 80, "tray_weight": 1000}
}

func TestASlotsReportedTagIsRecordedAsAnAMSRead(t *testing.T) {
	h := newHarness(t)
	printer := h.slotPrinter(slotReport(slotTrayOf(slotTray, slotUID)))
	tag := h.one("INSERT INTO filament_tags (kind, tray_uuid) VALUES ('other', $1) RETURNING id::text", slotTray)
	status, got := h.postAt(SlotPath, map[string]any{"printer_id": printer, "ams_id": 0, "tray_id": 2})
	if status != http.StatusCreated {
		t.Fatalf("%d %v", status, got)
	}
	if got["source"] != "ams" || got["tag_id"] != tag || got["printer_id"] != printer || got["ams_id"] != 0.0 ||
		got["tray_id"] != 2.0 || got["tray_uuid"] != slotTray || got["uid"] != slotUID+mifareSuffix ||
		got["dump_key"] != nil || got["tag_kind"] != "other" {
		t.Errorf("read %v", got)
	}
	decoded, ok := got["decoded"].(map[string]any)
	if !ok || decoded["format"] != "ams_report" || decoded["decoder_version"] != 1.0 || decoded["bambu"] != true ||
		decoded["tray_sub_brands"] != "PLA Basic" || decoded["tray_type"] != "PLA" || decoded["remain"] != 80.0 ||
		decoded["tray_uuid"] != slotTray || decoded["tag_uid"] != slotUID {
		t.Errorf("decoded %v", got["decoded"])
	}
	if at, _ := decoded["reported_at"].(string); at == "" {
		t.Errorf("reported_at %v", decoded["reported_at"])
	}
	// A value of the wrong JSON type is left out: the report's tray_weight is a number.
	if _, ok := decoded["tray_weight"]; ok {
		t.Errorf("tray_weight %v", decoded["tray_weight"])
	}
	// The one-read answer: a Bambu read, so its records are null.
	if got["bambu"] != true || got["records"] != nil {
		t.Errorf("bambu %v records %v", got["bambu"], got["records"])
	}
	if n := h.one("SELECT count(*) FROM filament_tag_reads WHERE source = 'ams'"); n != int64(1) {
		t.Errorf("%v ams reads", n)
	}
}

// Ruling T2-1: an old report is recorded, with the time the printer reported it.
func TestAnOldReportIsRecordedWithItsOwnTime(t *testing.T) {
	h := newHarness(t)
	printer := h.slotPrinterSeen(slotReport(slotTrayOf(slotTray, slotUID)), "2 days")
	h.exec("INSERT INTO filament_tags (kind, tray_uuid) VALUES ('other', $1)", slotTray)
	seen := h.one("SELECT seen_at FROM printer_reports WHERE printer_id = $1::uuid", printer).(time.Time)
	status, got := h.postAt(SlotPath, map[string]any{"printer_id": printer, "ams_id": 0, "tray_id": 2})
	if status != http.StatusCreated {
		t.Fatalf("%d %v", status, got)
	}
	decoded, _ := got["decoded"].(map[string]any)
	text, _ := decoded["reported_at"].(string)
	at, err := time.Parse(time.RFC3339Nano, text)
	if err != nil || !at.Equal(seen) || time.Since(at) < 47*time.Hour {
		t.Errorf("reported_at %q (%v), want the report's seen_at %v", text, err, seen)
	}
}

func TestASlotReadFindsTheTagByUIDWhenNoTrayUUIDMatches(t *testing.T) {
	for name, c := range map[string]struct {
		tray  string
		bambu bool
	}{
		"another tray UUID": {"0123456789ABCDEF0123456789ABCDEF", true},
		"a zero tray UUID":  {"00000000000000000000000000000000", false},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t)
			printer := h.slotPrinter(slotReport(slotTrayOf(c.tray, slotUID)))
			tag := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', $1) RETURNING id::text", slotUID+mifareSuffix)
			status, got := h.postAt(SlotPath, map[string]any{"printer_id": printer, "ams_id": 0, "tray_id": 2})
			if status != http.StatusCreated || got["tag_id"] != tag || got["bambu"] != c.bambu {
				t.Fatalf("%d %v", status, got)
			}
			decoded, _ := got["decoded"].(map[string]any)
			if decoded["bambu"] != c.bambu {
				t.Errorf("decoded %v", got["decoded"])
			}
		})
	}
}

func TestASlotReadChangesNoTag(t *testing.T) {
	h := newHarness(t)
	printer := h.slotPrinter(slotReport(slotTrayOf(slotTray, slotUID)))
	tag := h.one(`INSERT INTO filament_tags (kind, tray_uuid, last_seen_at) VALUES ('other', $1, now() - interval '1 day')
 RETURNING id::text`, slotTray)
	row := func() any {
		return h.one("SELECT to_jsonb(t)::text FROM filament_tags t WHERE id = $1::uuid", tag)
	}
	before := row()
	uids := h.one("SELECT count(*) FROM filament_tag_uids")
	if status, got := h.postAt(SlotPath, map[string]any{"printer_id": printer, "ams_id": 0, "tray_id": 2}); status != http.StatusCreated {
		t.Fatalf("%d %v", status, got)
	}
	if after := row(); after != before {
		t.Errorf("the tag changed: %v, then %v", before, after)
	}
	if n := h.one("SELECT count(*) FROM filament_tag_uids"); n != uids {
		t.Errorf("%v UIDs, then %v", uids, n)
	}
	if n := h.one("SELECT count(*) FROM filament_tags"); n != int64(1) {
		t.Errorf("%v tags", n)
	}
	if n := h.one("SELECT count(*) FROM blob_refs WHERE holder_kind = $1", holderKind); n != int64(0) {
		t.Errorf("%v holds", n)
	}
}

func TestALongReportStringIsCut(t *testing.T) {
	h := newHarness(t)
	tray := slotTrayOf(slotTray, slotUID)
	tray["tray_sub_brands"] = strings.Repeat("é", 200)
	printer := h.slotPrinter(slotReport(tray))
	h.exec("INSERT INTO filament_tags (kind, tray_uuid) VALUES ('other', $1)", slotTray)
	status, got := h.postAt(SlotPath, map[string]any{"printer_id": printer, "ams_id": 0, "tray_id": 2})
	if status != http.StatusCreated {
		t.Fatalf("%d %v", status, got)
	}
	decoded, _ := got["decoded"].(map[string]any)
	sub, _ := decoded["tray_sub_brands"].(string)
	if utf8.RuneCountInString(sub) != slotTextMax || sub != strings.Repeat("é", slotTextMax) {
		t.Errorf("tray_sub_brands has %d runes: %q", utf8.RuneCountInString(sub), sub)
	}
}

func TestTheSlotRefusals(t *testing.T) {
	h := newHarness(t)
	reported := h.slotPrinter(slotReport(slotTrayOf(slotTray, slotUID)))
	zeros := h.one("INSERT INTO printers (id, serial, name, model) VALUES (gen_random_uuid(), 'SN2', 'Z', 'H2C') RETURNING id::text").(string)
	h.exec(`INSERT INTO printer_reports (printer_id, report, seen_at) VALUES ($1::uuid, $2::jsonb, now())`, zeros,
		slotReport(slotTrayOf("00000000000000000000000000000000", "0000000000000000")))
	silent := h.one("INSERT INTO printers (id, serial, name, model) VALUES (gen_random_uuid(), 'SN3', 'S', 'H2C') RETURNING id::text").(string)
	noAMS := h.one("INSERT INTO printers (id, serial, name, model) VALUES (gen_random_uuid(), 'SN4', 'N', 'H2C') RETURNING id::text").(string)
	h.exec(`INSERT INTO printer_reports (printer_id, report, seen_at) VALUES ($1::uuid, '{"ams": 5}'::jsonb, now())`, noAMS)
	// No tag holds slotTray or slotUID: the reported printer's slot is a 404 tag_not_found.
	slot := func(printer any, ams, tray any) map[string]any {
		return map[string]any{"printer_id": printer, "ams_id": ams, "tray_id": tray}
	}
	for name, c := range map[string]struct {
		body   any
		status int
		code   string
	}{
		"not an object":         {json.RawMessage(`[1]`), http.StatusUnprocessableEntity, "slot_invalid"},
		"no members":            {map[string]any{}, http.StatusUnprocessableEntity, "slot_invalid"},
		"another member":        {map[string]any{"printer_id": reported, "ams_id": 0, "tray_id": 2, "x": 1}, http.StatusUnprocessableEntity, "slot_invalid"},
		"a printer id of text":  {slot("nope", 0, 2), http.StatusUnprocessableEntity, "slot_invalid"},
		"an ams_id as text":     {slot(reported, "0", 2), http.StatusUnprocessableEntity, "slot_invalid"},
		"a fraction":            {slot(reported, 0.5, 2), http.StatusUnprocessableEntity, "slot_invalid"},
		"a negative tray":       {slot(reported, 0, -1), http.StatusUnprocessableEntity, "slot_invalid"},
		"tray 4":                {slot(reported, 0, 4), http.StatusUnprocessableEntity, "slot_invalid"},
		"the external holder":   {slot(reported, 254, 0), http.StatusUnprocessableEntity, "slot_invalid"},
		"a body over 1 KiB":     {map[string]any{"printer_id": strings.Repeat("a", 2000)}, http.StatusUnprocessableEntity, "slot_invalid"},
		"no report":             {slot(silent, 0, 2), http.StatusConflict, "no_report"},
		"no printer":            {slot("00000000-0000-0000-0000-000000000001", 0, 2), http.StatusConflict, "no_report"},
		"a report with no AMS":  {slot(noAMS, 0, 2), http.StatusNotFound, "slot_not_found"},
		"no such unit":          {slot(reported, 1, 2), http.StatusNotFound, "slot_not_found"},
		"no such tray":          {slot(reported, 0, 3), http.StatusNotFound, "slot_not_found"},
		"a tray of zeros":       {slot(zeros, 0, 2), http.StatusConflict, "no_tag"},
		"keys that name no tag": {slot(reported, 0, 2), http.StatusNotFound, "tag_not_found"},
	} {
		status, got := h.postAt(SlotPath, c.body)
		if status != c.status || got["code"] != c.code {
			t.Errorf("%s: %d %v, want %d %s", name, status, got, c.status, c.code)
		}
		if n := h.one("SELECT count(*) FROM filament_tag_reads"); n != int64(0) {
			t.Fatalf("%s: %v reads", name, n)
		}
	}
}

// #9658: a fold that removes the tag between slot's lookup and its insert fails the insert
// (23503); slot looks again and records the read on the tag that stays.
func TestASlotReadLandsOnTheTagAFoldKeeps(t *testing.T) {
	h := newHarness(t)
	printer := h.slotPrinter(slotReport(slotTrayOf(slotTray, slotUID)))
	// The lookup finds the UID's tag: no tag has the tray UUID yet.
	from := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', $1) RETURNING id::text", slotUID+mifareSuffix).(string)
	var into string
	betweenSlotTagAndInsert = func() {
		if into == "" {
			into = h.one("INSERT INTO filament_tags (kind, tray_uuid) VALUES ('other', $1) RETURNING id::text", slotTray).(string)
			h.foldTags(from, into)
		}
	}
	t.Cleanup(func() { betweenSlotTagAndInsert = nil })
	status, got := h.postAt(SlotPath, map[string]any{"printer_id": printer, "ams_id": 0, "tray_id": 2})
	if status != http.StatusCreated || into == "" || got["tag_id"] != into {
		t.Fatalf("%d %v, want the read on %q", status, got, into)
	}
	if n := h.one("SELECT count(*) FROM filament_tags WHERE id = $1::uuid", from); n != int64(0) {
		t.Errorf("the folded tag is still there: %v", n)
	}
}
