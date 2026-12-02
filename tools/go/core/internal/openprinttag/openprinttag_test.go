package openprinttag

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

// The vectors are the specification's tests/encode_decode at commit 9794821
// (https://github.com/OpenPrintTag/openprinttag-specification/tree/979482192cd38f98066d4e64377c224d47810b14/tests/encode_decode):
// each 0N_data.bin is a whole tag image, and 0N_info.yaml there holds the fields it decodes to.
func vector(t *testing.T, n string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "encode_decode_"+n+"_data.bin"))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// uid01 is 01_input.yaml's tag_uid E0040108662F6FBC, in Android's Tag.getId() order.
var uid01 = []byte{0xBC, 0x6F, 0x2F, 0x66, 0x08, 0x01, 0x04, 0xE0}

func asJSON(t *testing.T, v any) map[string]any {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestVector01DecodesToItsInfoFields(t *testing.T) {
	tag, err := Decode(vector(t, "01"), uid01)
	if err != nil {
		t.Fatal(err)
	}
	got := asJSON(t, tag)
	if got["format"] != "openprinttag" || got["decoder_version"] != float64(DecoderVersion) {
		t.Errorf("format %v version %v", got["format"], got["decoder_version"])
	}
	main := got["main"].(map[string]any)
	want := map[string]any{
		"gtin":                       float64(8594173675001),
		"brand_specific_instance_id": "334c54f088",
		"material_class":             "FFF",
		"material_class_id":          float64(0),
		"material_type":              "PLA",
		"material_type_id":           float64(0),
		"material_name":              "PLA Prusa Galaxy Black",
		"brand_name":                 "Prusament",
		"manufactured_date":          "2025-09-24T10:28:39Z",
		"nominal_netto_full_weight":  float64(1000),
		"actual_netto_full_weight":   float64(1012),
		"empty_container_weight":     float64(280),
		"primary_color":              "#3D3E3DFF",
		"tags":                       []any{float64(23)},
		"min_print_temperature":      float64(205),
		"max_print_temperature":      float64(225),
		"preheat_temperature":        float64(170),
		"min_bed_temperature":        float64(40),
		"max_bed_temperature":        float64(60),
		"min_chamber_temperature":    float64(18),
		"max_chamber_temperature":    float64(40),
		"chamber_temperature":        float64(20),
		"container_width":            float64(64),
		"container_outer_diameter":   float64(200),
		"container_inner_diameter":   float64(100),
		"container_hole_diameter":    float64(52),
		"certifications":             []any{float64(0), float64(1)},
		"primary_color_ral":          "270 30 20",
	}
	for k, v := range want {
		if b1, b2 := mustJSON(main[k]), mustJSON(v); b1 != b2 {
			t.Errorf("main.%s = %s, want %s", k, b1, b2)
		}
	}
	if d := main["density"].(float64); d < 1.239 || d > 1.241 { // a half float: 1.240234375
		t.Errorf("density = %v", d)
	}
	lab := main["primary_color_lab"].([]any)
	if len(lab) != 3 || lab[0] != float64(50) {
		t.Errorf("lab = %v", lab)
	}
	regions := got["regions"].(map[string]any)
	if mustJSON(regions) != `{"aux":{"offset":210,"size":35},"main":{"offset":4,"size":206},"meta":{"offset":0,"size":4}}` {
		t.Errorf("regions = %s", mustJSON(regions))
	}
	if aux := got["aux"].(map[string]any); len(aux) != 0 {
		t.Errorf("aux = %v", aux)
	}
	uuids := got["uuids"].(map[string]any)
	for k, v := range map[string]string{
		"brand_uuid":    "ae5ff34e-298e-50c9-8f77-92a97fb30b09",
		"material_uuid": "1aaca54a-431f-5601-adf5-85dd018f487f",
		"package_uuid":  "6e0aece2-1daf-5f2a-ba20-697968ec7d14",
		"instance_uuid": "bf63e92d-9ca5-53d7-9fab-ffdd0240c585",
	} {
		if uuids[k] != v {
			t.Errorf("%s = %v, want %s", k, uuids[k], v)
		}
	}
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

func TestVector03HasItsAuxFieldsAndNoBrandUUIDs(t *testing.T) {
	tag, err := Decode(vector(t, "03"), nil)
	if err != nil {
		t.Fatal(err)
	}
	got := asJSON(t, tag)
	aux := got["aux"].(map[string]any)
	if aux["consumed_weight"] != float64(444) || aux["workgroup"] != "myhome" {
		t.Errorf("aux = %v", aux)
	}
	if c := tag.ConsumedWeight(); c == nil || *c != 444 {
		t.Errorf("ConsumedWeight = %v", c)
	}
	uuids, _ := got["uuids"].(map[string]any)
	if len(uuids) != 0 {
		t.Errorf("uuids = %v (no brand_name and no UID: none derive)", uuids)
	}
}

func TestAThreeByteColourIsOpaque(t *testing.T) {
	tag, err := Decode(vector(t, "02"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if c := tag.Main["primary_color"]; c != "#24292AFF" {
		t.Errorf("primary_color = %v", c)
	}
	if tag.Main["material_type"] != "PETG" {
		t.Errorf("material_type = %v", tag.Main["material_type"])
	}
}

// payloadOf is a payload: a meta map naming the aux region, the main section, and the aux
// section in a region of auxSize bytes.
func payloadOf(main, aux []byte, auxSize int) []byte {
	p := append([]byte{0xA1, 0x02, 0x18, byte(4 + len(main))}, main...)
	region := make([]byte, auxSize)
	copy(region, aux)
	return append(p, region...)
}

func TestAPayloadAloneDecodes(t *testing.T) {
	// main {8: 0, 10: "PLA X"}, aux {0: 12}
	main := []byte{0xA2, 0x08, 0x00, 0x0A, 0x65, 'P', 'L', 'A', ' ', 'X'}
	tag, err := Decode(payloadOf(main, []byte{0xA1, 0x00, 0x0C}, 16), nil)
	if err != nil {
		t.Fatal(err)
	}
	if tag.Main["material_name"] != "PLA X" || tag.Aux["consumed_weight"] != float64(12) {
		t.Errorf("main %v aux %v", tag.Main, tag.Aux)
	}
}

func TestUnknownKeysAreListedAndSkipped(t *testing.T) {
	// main {8: 0, 63: [1, 2], 10: "A"}: key 63 is past every known key.
	main := []byte{0xA3, 0x08, 0x00, 0x18, 0x3F, 0x82, 0x01, 0x02, 0x0A, 0x61, 'A'}
	tag, err := Decode(payloadOf(main, []byte{0xA1, 0x19, 0xFF, 0x78, 0x01}, 16), nil)
	if err != nil {
		t.Fatal(err)
	}
	if tag.Main["material_name"] != "A" {
		t.Errorf("main = %v", tag.Main)
	}
	if mustJSON(tag.UnknownKeys) != `{"aux":[65400],"main":[63]}` {
		t.Errorf("unknown = %s", mustJSON(tag.UnknownKeys))
	}
}

func TestAStringPastItsBoundIsInvalidNotCut(t *testing.T) {
	// material_abbreviation (key 52) holds at most 7 bytes; this one has 8.
	main := []byte{0xA2, 0x08, 0x00, 0x18, 0x34, 0x68, 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'}
	tag, err := Decode(payloadOf(main, nil, 16), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := tag.Main["material_abbreviation"]; ok {
		t.Errorf("main = %v", tag.Main)
	}
	if mustJSON(tag.InvalidFields) != `["main.material_abbreviation"]` {
		t.Errorf("invalid = %v", tag.InvalidFields)
	}
}

func TestAWrongTypeIsInvalid(t *testing.T) {
	// material_name (key 10) as a number.
	main := []byte{0xA2, 0x08, 0x00, 0x0A, 0x05}
	tag, err := Decode(payloadOf(main, nil, 16), nil)
	if err != nil {
		t.Fatal(err)
	}
	if mustJSON(tag.InvalidFields) != `["main.material_name"]` {
		t.Errorf("invalid = %v", tag.InvalidFields)
	}
}

func TestADiameterOutOfItsRangeIsInvalid(t *testing.T) {
	// filament_diameter (key 30) 0 mm, below its 0.1 minimum.
	main := []byte{0xA2, 0x08, 0x00, 0x18, 0x1E, 0x00}
	tag, err := Decode(payloadOf(main, nil, 16), nil)
	if err != nil {
		t.Fatal(err)
	}
	if mustJSON(tag.InvalidFields) != `["main.filament_diameter"]` {
		t.Errorf("invalid = %v", tag.InvalidFields)
	}
}

func TestABrokenAuxIsMarkedNotFatal(t *testing.T) {
	main := []byte{0xA1, 0x08, 0x00}
	tag, err := Decode(payloadOf(main, []byte{0xFF, 0xFF}, 16), nil)
	if err != nil {
		t.Fatal(err)
	}
	if !tag.AuxCorrupt || tag.Aux != nil {
		t.Errorf("corrupt %v aux %v", tag.AuxCorrupt, tag.Aux)
	}
}

func TestBrokenDataIsRefused(t *testing.T) {
	for name, data := range map[string][]byte{
		"empty":              {},
		"meta not a map":     {0x01, 0x02},
		"main cut short":     {0xA0, 0xA1, 0x08},
		"region past end":    {0xA1, 0x00, 0x18, 0x40, 0xA0},
		"too deep":           append([]byte{0xA1, 0x08}, bytes.Repeat([]byte{0x81}, 40)...),
		"no record in image": {0xE1, 0x40, 0x02, 0x01, 0xFE, 0, 0, 0},
	} {
		if _, err := Decode(data, nil); err == nil {
			t.Errorf("%s: decoded", name)
		}
	}
}

func TestAChunkedRecordIsRefused(t *testing.T) {
	image := vector(t, "01")
	// The OpenPrintTag record's header is at byte 0x23 (0x52: ME, SR, TNF 2); set CF.
	if image[0x23] != 0x52 {
		t.Fatalf("header = %#x", image[0x23])
	}
	image[0x23] |= 0x20
	if _, err := Decode(image, nil); !errors.Is(err, ErrChunked) {
		t.Errorf("err = %v", err)
	}
}

func TestPayloadOfAnImageIsTheRecordsPayload(t *testing.T) {
	image := vector(t, "01")
	payload, offset, err := Payload(image)
	if err != nil {
		t.Fatal(err)
	}
	// 01_info.yaml: the meta region's absolute offset is 66, and the payload 245 bytes long.
	if offset != 66 || len(payload) != 245 {
		t.Errorf("offset %d len %d", offset, len(payload))
	}
	if hex.EncodeToString(payload[:4]) != "a10218d2" {
		t.Errorf("meta = %x", payload[:4])
	}
}

func TestHalfAndSingleFloatsDecode(t *testing.T) {
	for in, want := range map[string]float64{
		"f93cf6":             1.2402343750, // half 1.24
		"fa4134cccd":         11.3,
		"f97e00":             -1, // NaN: refused as no number
		"fb3ff8000000000000": 1.5,
	} {
		b, _ := hex.DecodeString(in)
		it, _, err := read(b, 0, new(int))
		if err != nil {
			t.Fatalf("%s: %v", in, err)
		}
		f, ok := it.number()
		if want == -1 {
			if ok {
				t.Errorf("%s: NaN taken as %v", in, f)
			}
			continue
		}
		if !ok || f-want > 1e-5 || want-f > 1e-5 {
			t.Errorf("%s = %v, want %v", in, f, want)
		}
	}
}

// A tag is untrusted: no cut or changed image panics the decoder or the planner.
func TestNoBrokenImagePanics(t *testing.T) {
	for _, n := range []string{"01", "03"} {
		image := vector(t, n)
		for cut := range len(image) {
			_, _ = Decode(image[:cut], nil)
		}
		for i := range image {
			for _, v := range []byte{0x00, 0xFF, 0x1B, 0x9F, 0xBF, 0x5B} {
				changed := append([]byte{}, image...)
				changed[i] = v
				_, _ = Decode(changed, nil)
				_, _ = SetConsumed(changed, 4, 1)
			}
		}
	}
}
