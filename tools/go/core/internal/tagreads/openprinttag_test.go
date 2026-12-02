package tagreads

import (
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/openprinttag"
)

// optPayload is the OpenPrintTag record's payload of the specification's vector 01 (#8067):
// a Prusament "PLA Prusa Galaxy Black", 1012 g net, with an empty aux section.
func optPayload(t *testing.T) []byte {
	t.Helper()
	image, err := os.ReadFile(filepath.Join("..", "openprinttag", "testdata", "encode_decode_01_data.bin"))
	if err != nil {
		t.Fatal(err)
	}
	payload, _, err := openprinttag.Payload(image)
	if err != nil {
		t.Fatal(err)
	}
	return payload
}

// optUID is vector 01's UID E0040108662F6FBC as Android's Tag.getId() gives it.
const optUID = "bc:6f:2f:66:08:01:04:e0"

func optRecords(payload []byte) []any {
	return []any{
		map[string]any{"record_type": "url", "data_hex": hex.EncodeToString([]byte("https://3dtag.org/s/334c54f088"))},
		map[string]any{"record_type": "mime", "media_type": openprinttag.MediaType, "data_hex": hex.EncodeToString(payload)},
	}
}

func fieldsOf(t *testing.T, body map[string]any) map[string]json.RawMessage {
	t.Helper()
	raw, _ := json.Marshal(body)
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		t.Fatal(err)
	}
	return fields
}

func TestAnNDEFReadsOpenPrintTagRecordIsFoundAndDecoded(t *testing.T) {
	read := openPrintTagOf(fieldsOf(t, map[string]any{"uid": optUID, "records": optRecords(optPayload(t))}))
	if read == nil || read.tag == nil {
		t.Fatalf("read = %+v", read)
	}
	if read.tag.Text("material_name") != "PLA Prusa Galaxy Black" {
		t.Errorf("main = %v", read.tag.Main)
	}
	// The UID is 8 bytes, so the instance UUID derives (01_info.yaml's bf63e92d…).
	if read.tag.UUIDs["instance_uuid"] != "bf63e92d-9ca5-53d7-9fab-ffdd0240c585" {
		t.Errorf("uuids = %v", read.tag.UUIDs)
	}
}

func TestAReadWithNoOpenPrintTagRecordHasNone(t *testing.T) {
	records := []any{map[string]any{"record_type": "mime", "media_type": "application/json", "data_hex": "7b7d"}}
	if read := openPrintTagOf(fieldsOf(t, map[string]any{"uid": optUID, "records": records})); read != nil {
		t.Errorf("read = %+v", read)
	}
}

func TestAnOpenPrintTagRecordThatDoesNotDecodeKeepsItsBytes(t *testing.T) {
	records := []any{map[string]any{"record_type": "mime", "media_type": "Application/Vnd.OpenPrintTag", "data_hex": "ff00"}}
	read := openPrintTagOf(fieldsOf(t, map[string]any{"uid": optUID, "records": records}))
	if read == nil || read.tag != nil || hex.EncodeToString(read.payload) != "ff00" {
		t.Errorf("read = %+v", read)
	}
}

func TestAnOpenPrintTagsFactsAreItsMaterialAndColour(t *testing.T) {
	read := openPrintTagOf(fieldsOf(t, map[string]any{"uid": optUID, "records": optRecords(optPayload(t))}))
	material, colour := optFacts(read.tag)
	if material != "PLA" || colour == nil || *colour != "#3D3E3DFF" {
		t.Errorf("%q %v", material, colour)
	}
}

func optBody(t *testing.T) map[string]any {
	return map[string]any{"uid": optUID, "tag_type": nil, "records": optRecords(optPayload(t))}
}

func TestAnOpenPrintTagReadIsDecodedAndItsPayloadStored(t *testing.T) {
	h := newHarness(t)
	tag := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', 'BC6F2F66080104E0') RETURNING id::text")
	h.py.answer = `{"tag":{"id":"` + tag.(string) + `"},"spool":{"id":"s"},"decoded":null,"draft":null,"next":"open_spool"}`
	status, answer := h.post(optBody(t))
	if status != http.StatusOK {
		t.Fatalf("%d %v", status, answer)
	}
	opt, _ := answer["openprinttag"].(map[string]any)
	main, _ := opt["main"].(map[string]any)
	if opt["format"] != "openprinttag" || main["brand_name"] != "Prusament" || answer["dump_key"] == nil {
		t.Fatalf("answer = %v", answer)
	}
	// Python gets the read as it is: its records, with the OpenPrintTag record among them.
	if records, _ := h.py.bodies[0]["records"].([]any); len(records) != 2 {
		t.Errorf("python got %v", h.py.bodies[0])
	}
	got := h.one(`SELECT (dump_key = $2) || ' ' || (decoded->>'format') || ' ' || (decoded->'main'->>'material_name')
 FROM filament_tag_reads WHERE tag_id = $1::uuid`, tag, answer["dump_key"])
	if got != "true openprinttag PLA Prusa Galaxy Black" {
		t.Errorf("row = %v", got)
	}
	if held := h.one("SELECT count(*) FROM blob_refs WHERE key = $1", answer["dump_key"]); held != int64(1) {
		t.Errorf("holds = %v", held)
	}
	var dump struct {
		Format     string `json:"format"`
		UID        string `json:"uid"`
		PayloadHex string `json:"payload_hex"`
	}
	for _, body := range h.s3.objects {
		_ = json.Unmarshal(body, &dump)
	}
	if dump.Format != "scadbuddy.openprinttag.v1" || dump.UID != "BC6F2F66080104E0" || dump.PayloadHex != hex.EncodeToString(optPayload(t)) {
		t.Errorf("dump = %+v", dump)
	}
}

func TestAnOpenPrintTagLookupStoresNothing(t *testing.T) {
	h := newHarness(t)
	tag := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', 'BC6F2F66080104E0') RETURNING id::text")
	h.py.answer = `{"tag":{"id":"` + tag.(string) + `"},"spool":null,"decoded":null,"draft":null,"next":"bind_or_create"}`
	body := optBody(t)
	body["tap"] = false
	status, answer := h.post(body)
	if status != http.StatusOK || answer["openprinttag"] == nil || answer["dump_key"] != nil {
		t.Fatalf("%d %v", status, answer)
	}
	if n := len(h.s3.objects); n != 0 {
		t.Errorf("objects = %d", n)
	}
}

func TestAnOpenPrintTagDraftComesFromTheCatalog(t *testing.T) {
	h := newHarness(t)
	h.exec(`INSERT INTO filament_materials (name) SELECT 'PLA'
 WHERE NOT EXISTS (SELECT 1 FROM filament_material_names WHERE key = 'PLA')`)
	tag := h.one("INSERT INTO filament_tags (kind, tag_uid) VALUES ('other', 'BC6F2F66080104E0') RETURNING id::text")
	h.py.answer = `{"tag":{"id":"` + tag.(string) + `"},"spool":null,"decoded":null,"draft":null,"next":"bind_or_create"}`
	status, answer := h.post(optBody(t))
	if status != http.StatusOK {
		t.Fatalf("%d %v", status, answer)
	}
	d, _ := answer["draft"].(map[string]any)
	if d == nil || d["material_id"] == nil || d["rgba"] != "#3D3E3DFF" || d["label_weight_g"] != float64(1000) ||
		d["diameter_mm"] != 1.75 || d["nozzle_temp_min"] != float64(205) || d["nozzle_temp_max"] != float64(225) {
		t.Errorf("draft = %v", d)
	}
	if answer["candidates"] == nil {
		t.Errorf("candidates = %v", answer["candidates"])
	}
}
