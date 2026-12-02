package scan

import (
	"context"
	"testing"
)

// The label draft route (#8069), on a real database: a label's text and a photo of its QR code.

func (h *harness) exec(sql string, args ...any) {
	h.t.Helper()
	if _, err := h.pool.Exec(context.Background(), sql, args...); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) id(sql string, args ...any) string {
	h.t.Helper()
	var id string
	if err := h.pool.QueryRow(context.Background(), sql, args...).Scan(&id); err != nil {
		h.t.Fatal(err)
	}
	return id
}

func TestALabelDraftMatchesTheCatalogAndReadsTheQRCode(t *testing.T) {
	h := newHarness(t)
	brand := h.id(`INSERT INTO filament_brands (name) VALUES ('Acme Filaments') RETURNING id::text`)
	material := h.id(`SELECT id::text FROM filament_materials WHERE name = 'PLA'`)
	subtype := h.id(`INSERT INTO filament_subtypes (name, material_id) VALUES ('Galaxy', $1) RETURNING id::text`, material)
	typeID := h.id(`INSERT INTO filament_spool_types (code, brand_id, material_id, subtype_id, colour_name, rgba, label_weight_g)
		VALUES ('AC-GAL-1', $1, $2, $3, 'Deep Space', '#101030FF', 1000) RETURNING id::text`, brand, material, subtype)

	// The text as read: a brand with a typo, the material with its variant in it.
	status, out := h.json("POST", "/api/v1/scan/label-drafts", map[string]any{
		"label": map[string]any{"brand": "Acme Filament", "material": "PLA Galaxy", "colour_name": "Deep Space",
			"weight_g": 750, "nozzle_temp_min": 190, "nozzle_temp_max": 230},
	})
	if status != 200 {
		t.Fatalf("draft: %d %v", status, out)
	}
	draft, _ := out["draft"].(map[string]any)
	if draft["type_id"] != typeID || draft["label_weight_g"] != float64(750) || draft["material_id"] != nil {
		t.Fatalf("the draft names the type and keeps the weight that differs: %v", out)
	}
	matches := out["matches"].(map[string]any)
	if b := matches["brand"].(map[string]any); b["id"] != brand || b["exact"] != false {
		t.Fatalf("the brand matched by a fuzzy match: %v", b)
	}
	if s := matches["subtype"].(map[string]any); s["id"] != subtype {
		t.Fatalf("the subtype came from the material's other words: %v", s)
	}
	if out["scan_id"] != nil {
		t.Fatalf("no photo, no scan: %v", out)
	}

	// A photo of the label's QR code: its JSON wins over the text, and the photo is a scan.
	stored := h.upload(encodePNG(t, qr(t, `{"protocol":"openspool","type":"PLA","brand":"Acme Filaments","color_hex":"FF0000","min_temp":"200","max_temp":"220"}`, 300)))
	status, out = h.json("POST", "/api/v1/scan/label-drafts", map[string]any{
		"label": map[string]any{"material": "PETG"},
		"key":   stored["key"],
	})
	if status != 200 {
		t.Fatalf("draft from a photo: %d %v", status, out)
	}
	draft, _ = out["draft"].(map[string]any)
	if draft["material_id"] != material || draft["brand_id"] != brand || draft["rgba"] != "#FF0000FF" ||
		draft["nozzle_temp_min"] != float64(200) || draft["nozzle_temp_max"] != float64(220) {
		t.Fatalf("the QR code's JSON fills the draft: %v", out)
	}
	codes := out["codes"].([]any)
	if len(codes) != 1 || codes[0].(map[string]any)["kind"] != "json" || codes[0].(map[string]any)["format"] != "qr_code" {
		t.Fatalf("the code is read as JSON: %v", codes)
	}
	if _, ok := out["scan_id"].(string); !ok {
		t.Fatalf("the photo is recorded as a scan: %v", out)
	}
	var source string
	if err := h.pool.QueryRow(context.Background(), `SELECT source FROM code_scans WHERE id = $1`, out["scan_id"]).Scan(&source); err != nil || source != "file" {
		t.Fatalf("the scan's source is file: %q %v", source, err)
	}

	// A ScadBuddy spool label names its spool; a URL is kept as it is.
	spoolID, _ := h.spool()
	status, out = h.json("POST", "/api/v1/scan/label-drafts", map[string]any{
		"codes": []string{"scadbuddy:spool:" + spoolID, "https://example.com/p/1"},
	})
	if status != 200 {
		t.Fatalf("draft from codes: %d %v", status, out)
	}
	if e, _ := out["existing"].(map[string]any); e["id"] != spoolID {
		t.Fatalf("the label is a spool's already: %v", out)
	}
	if out["draft"] != nil || out["codes"].([]any)[1].(map[string]any)["kind"] != "url" {
		t.Fatalf("no material, no draft; the URL is a url: %v", out)
	}
}

func TestALabelDraftRefusesABadBody(t *testing.T) {
	h := newHarness(t)
	for _, body := range []map[string]any{
		{"label": map[string]any{"weight_g": -1}},
		{"label": map[string]any{"size": "big"}},
		{"key": "tag_dump-" + "00"},
		{"other": 1},
	} {
		if status, out := h.json("POST", "/api/v1/scan/label-drafts", body); status != 422 {
			t.Fatalf("%v: %d %v", body, status, out)
		}
	}
	if status, out := h.json("POST", "/api/v1/scan/label-drafts", map[string]any{"key": "scan_image-" + string(make64('a'))}); status != 404 {
		t.Fatalf("an unknown photo: %d %v", status, out)
	}
}

func make64(c byte) []byte {
	b := make([]byte, 64)
	for i := range b {
		b[i] = c
	}
	return b
}
