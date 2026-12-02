package tagreads

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"math"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/openprinttag"
)

// An OpenPrintTag tag (#8067) is an NDEF tag: its read comes through the NDEF path, with an
// application/vnd.openprinttag record among its records. Python finds or makes the tag by its
// UID, as for any NDEF tag; core decodes the record (internal/openprinttag), stores its payload
// as the read's tag_dump blob, and adds `openprinttag` to Python's answer.

const (
	// optPayloadMax bounds a record's payload this route decodes. The specification bounds each
	// section to 512 bytes, so three sections and their padding fit.
	optPayloadMax = 4096
	// optDumpFormat names an OpenPrintTag dump's shape.
	optDumpFormat = "scadbuddy.openprinttag.v1"
)

// optRead is an NDEF read's OpenPrintTag record: its payload, and the payload decoded (nil
// when it does not decode; its bytes are kept for a later decoder).
type optRead struct {
	payload []byte
	tag     *openprinttag.Tag
}

// optDump is an OpenPrintTag read's tag_dump blob: the UID and the record's payload.
type optDump struct {
	Format     string  `json:"format"`
	UID        string  `json:"uid"`
	TagType    *string `json:"tag_type"`
	PayloadHex string  `json:"payload_hex"`
}

// openPrintTagOf is the read's first OpenPrintTag record, nil for none.
func openPrintTagOf(fields map[string]json.RawMessage) *optRead {
	var records []struct {
		MediaType *string `json:"media_type"`
		DataHex   string  `json:"data_hex"`
	}
	if json.Unmarshal(fields["records"], &records) != nil {
		return nil
	}
	for _, r := range records {
		if r.MediaType == nil || !strings.EqualFold(strings.TrimSpace(*r.MediaType), openprinttag.MediaType) {
			continue
		}
		payload, err := hex.DecodeString(r.DataHex)
		if err != nil || len(payload) == 0 || len(payload) > optPayloadMax {
			return nil
		}
		out := &optRead{payload: payload}
		if tag, err := openprinttag.Decode(payload, uidBytes(fields)); err == nil {
			out.tag = &tag
		}
		return out
	}
	return nil
}

// uidBytes is the body's UID as bytes, nil when it is not hex.
func uidBytes(fields map[string]json.RawMessage) []byte {
	var uid *string
	if json.Unmarshal(fields["uid"], &uid) != nil || uid == nil {
		return nil
	}
	b, err := hex.DecodeString(hexDigits(*uid))
	if err != nil {
		return nil
	}
	return b
}

// storeOpt stores the read's payload as a tag_dump blob and answers its content key.
func (s *Reads) storeOpt(ctx context.Context, opt *optRead, uid string, tagType *string) (string, error) {
	body, _ := httpx.Marshal(optDump{Format: optDumpFormat, UID: uid, TagType: tagType, PayloadHex: hex.EncodeToString(opt.payload)})
	put, err := s.Blobs.Put(ctx, dumpKind, mediaType, body)
	if err != nil {
		return "", err
	}
	return put.Key, nil
}

// optFacts are what an OpenPrintTag tag tells the candidates' rank: its material type and its
// primary colour.
func optFacts(tag *openprinttag.Tag) (material string, colour *string) {
	if tag == nil {
		return "", nil
	}
	if c := tag.Text("primary_color"); c != "" {
		colour = &c
	}
	return tag.Text("material_type"), colour
}

// defaultDiameter is main_fields.yaml filament_diameter's "If not present, 1.75 mm is assumed".
const defaultDiameter = 1.75

// optDraftOf is a spool as an OpenPrintTag tag describes it, in SpoolCreate's shape: the
// material by material_type, the brand by brand_name, both found in the catalog by key; nil
// when no material is found.
func optDraftOf(ctx context.Context, pool *pgxpool.Pool, tag *openprinttag.Tag) (*draft, error) {
	name, _ := optFacts(tag)
	if name == "" {
		return nil, nil
	}
	material, err := find(ctx, pool, `SELECT material_id::text FROM filament_material_names WHERE key = `+keySQL, name)
	if err != nil || material == nil {
		return nil, err
	}
	d := &draft{MaterialID: *material}
	if b := tag.Text("brand_name"); b != "" {
		if d.BrandID, err = find(ctx, pool, `SELECT brand_id::text FROM filament_brand_names WHERE key = `+keySQL, b); err != nil {
			return nil, err
		}
	}
	_, d.Rgba = optFacts(tag)
	mm := defaultDiameter
	if v := tag.Number("filament_diameter"); v != nil {
		mm = *v
	}
	d.DiameterMM = diameter(&mm)
	lo, hi := optTemp(tag.Int("min_print_temperature")), optTemp(tag.Int("max_print_temperature"))
	if lo != nil && hi != nil && *lo > *hi {
		lo, hi = nil, nil
	}
	d.NozzleTempMin, d.NozzleTempMax = lo, hi
	d.DryingTempC = optTemp(tag.Int("drying_temperature"))
	if v := tag.Int("drying_time"); v != nil && *v > 0 && *v < 1000*60 {
		d.DryingHours = ptr(max(1, int(math.Round(float64(*v)/60))))
	}
	if v := tag.Number("nominal_netto_full_weight"); v != nil && *v >= 1 && *v < math.MaxInt32 {
		d.LabelWeightG = ptr(int(math.Round(*v)))
	}
	return d, nil
}

// optTemp is a temperature SpoolCreate takes (0 to 1000 °C); a blank 0 is none.
func optTemp(v *int64) *int {
	if v == nil || *v <= 0 || *v > 1000 {
		return nil
	}
	return ptr(int(*v))
}
