// Package openprinttag decodes an OpenPrintTag filament tag (#8067): an ISO 15693 (NFC-V) tag
// whose NDEF record of type application/vnd.openprinttag holds three CBOR sections (meta, main
// and aux), after the specification at
// https://github.com/OpenPrintTag/openprinttag-specification/tree/979482192cd38f98066d4e64377c224d47810b14
// (published at https://specs.openprinttag.org). It also plans the one write ScadBuddy makes:
// the aux section's consumed_weight (update.go).
//
// It is pure: no I/O and no SQL. A tag is untrusted, so every section, string and count is
// bounded, and a value of the wrong type or past its bound is left out and named in
// InvalidFields, never cut.
package openprinttag

import (
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// DecoderVersion changes whenever Decode's output changes for the same input, so a stored
// read can be decoded again by a later version.
const DecoderVersion = 1

// Format is Tag.Format: a scan history row's decoded JSON names its format by it.
const Format = "openprinttag"

// Tag is a decoded tag. Main and Aux hold each known field by its specification name: an int
// field as int64, a number as float64, a string, a UUID or a timestamp (RFC 3339, UTC) as a
// string, a colour as "#RRGGBBAA", a CIELAB colour as three float64, an enum array as []int64.
// An enum is its number under "<name>_id" and, when the table names it, its name under
// "<name>".
type Tag struct {
	Format         string         `json:"format"`
	DecoderVersion int            `json:"decoder_version"`
	Regions        Regions        `json:"regions"`
	Main           map[string]any `json:"main"`
	// Aux is nil when the tag has no aux region, or when its aux section does not decode
	// (AuxCorrupt): anyone may write the aux region (nfc_technical_details.md §4.1).
	Aux        map[string]any `json:"aux"`
	AuxCorrupt bool           `json:"aux_corrupt,omitempty"`
	// UUIDs are the brand, material, package and instance UUIDs, from the tag or derived
	// (nfc_data_format.md §3.2); one that neither gives is absent.
	UUIDs map[string]string `json:"uuids,omitempty"`
	// UnknownKeys are the integer keys of each section that the tables do not name.
	UnknownKeys map[string][]uint64 `json:"unknown_keys,omitempty"`
	// InvalidFields are the known fields left out, as "<section>.<name>".
	InvalidFields []string `json:"invalid_fields,omitempty"`
}

// Decode decodes data, a whole tag image (a capability container, its TLVs and the NDEF
// message) or the OpenPrintTag record's payload alone. uid is the tag's UID as Android's
// Tag.getId() gives it (nil for none), for the derived instance_uuid.
func Decode(data []byte, uid []byte) (Tag, error) {
	payload := data
	if isImage(data) {
		var err error
		if payload, _, err = Payload(data); err != nil {
			return Tag{}, err
		}
	}
	if len(payload) == 0 {
		return Tag{}, errors.New("the payload is empty")
	}
	regions, _, metaUnknown, err := regionsOf(payload)
	if err != nil {
		return Tag{}, err
	}
	tag := Tag{Format: Format, DecoderVersion: DecoderVersion, Regions: regions, UnknownKeys: map[string][]uint64{}}
	var count int
	mainItem, _, err := read(payload[regions.Main.Offset:regions.Main.Offset+regions.Main.Size], 0, &count)
	if err != nil || mainItem.kind != kindMap {
		return Tag{}, errors.New("the main section is no CBOR map")
	}
	var invalid []string
	var mainUnknown []uint64
	tag.Main, mainUnknown, invalid = decodeMap(mainItem, mainFields, "main")
	tag.InvalidFields = append(tag.InvalidFields, invalid...)
	var auxUnknown []uint64
	if a := regions.Aux; a != nil {
		count = 0
		auxItem, _, err := read(payload[a.Offset:a.Offset+a.Size], 0, &count)
		if err != nil || auxItem.kind != kindMap {
			tag.AuxCorrupt = true
		} else {
			tag.Aux, auxUnknown, invalid = decodeMap(auxItem, auxFields, "aux")
			tag.InvalidFields = append(tag.InvalidFields, invalid...)
		}
	}
	for name, keys := range map[string][]uint64{"meta": metaUnknown, "main": mainUnknown, "aux": auxUnknown} {
		if len(keys) > 0 {
			tag.UnknownKeys[name] = keys
		}
	}
	tag.UUIDs = uuids(tag.Main, uid)
	return tag, nil
}

// ConsumedWeight is the aux section's consumed_weight in grams, nil when the tag has none.
func (t Tag) ConsumedWeight() *float64 { return t.number(t.Aux, "consumed_weight") }

// NettoFullWeight is the instance's net weight in grams: actual_netto_full_weight, else
// nominal_netto_full_weight (main_fields.yaml: "If not present, nominal_netto_full_weight SHALL
// be used as a fallback").
func (t Tag) NettoFullWeight() *float64 {
	if v := t.number(t.Main, "actual_netto_full_weight"); v != nil {
		return v
	}
	return t.number(t.Main, "nominal_netto_full_weight")
}

// Text is a main string field, "" for none.
func (t Tag) Text(name string) string {
	s, _ := t.Main[name].(string)
	return s
}

// Int is a main int field, nil for none.
func (t Tag) Int(name string) *int64 {
	if v, ok := t.Main[name].(int64); ok {
		return &v
	}
	return nil
}

// Number is a main number field, nil for none.
func (t Tag) Number(name string) *float64 { return t.number(t.Main, name) }

func (t Tag) number(section map[string]any, name string) *float64 {
	switch v := section[name].(type) {
	case float64:
		return &v
	case int64:
		f := float64(v)
		return &f
	}
	return nil
}

// decodeMap decodes a section's map by its table: the known fields, the unknown integer keys
// in order, and the known fields left out. A repeated key keeps its first value.
func decodeMap(m item, table map[uint64]field, section string) (map[string]any, []uint64, []string) {
	out := map[string]any{}
	var unknown []uint64
	var invalid []string
	seen := map[uint64]bool{}
	for _, p := range m.pairs {
		if p.key.kind != kindUint {
			continue
		}
		k := p.key.u
		if seen[k] {
			continue
		}
		seen[k] = true
		f, ok := table[k]
		if !ok {
			unknown = append(unknown, k)
			continue
		}
		if !decodeField(out, f, p.value) {
			invalid = append(invalid, section+"."+f.name)
		}
	}
	slices.Sort(invalid)
	return out, unknown, invalid
}

// decodeField puts f's value v in out, and answers false when v does not fit f.
func decodeField(out map[string]any, f field, v item) bool {
	switch f.typ {
	case typeInt, typeTimestamp:
		n, ok := v.integer()
		if !ok {
			return false
		}
		if f.typ == typeInt {
			out[f.name] = n
			return true
		}
		out[f.name] = time.Unix(n, 0).UTC().Format(time.RFC3339)
	case typeNumber:
		n, ok := v.number()
		if !ok || (f.high > 0 && (n < f.low || n > f.high)) {
			return false
		}
		out[f.name] = n
	case typeString:
		if v.kind != kindText || len(v.b) > f.max || !utf8.Valid(v.b) {
			return false
		}
		out[f.name] = string(v.b)
	case typeUUID:
		if v.kind != kindBytes || len(v.b) != 16 {
			return false
		}
		out[f.name] = uuidString(v.b)
	case typeEnum:
		n, ok := v.integer()
		if !ok || n < 0 || n > 65535 {
			return false
		}
		out[f.name+"_id"] = n
		if name, known := f.enum[n]; known {
			out[f.name] = name
		}
	case typeEnumArray:
		if v.kind != kindArray || len(v.items) > f.max {
			return false
		}
		values := []int64{}
		for _, it := range v.items {
			n, ok := it.integer()
			if !ok || n < 0 || n > 65535 {
				return false
			}
			values = append(values, n)
		}
		out[f.name] = values
	case typeRGBA:
		if v.kind != kindBytes || len(v.b) < 3 || len(v.b) > 4 {
			return false
		}
		rgba := append(append([]byte{}, v.b...), 0xFF)[:4]
		out[f.name] = "#" + strings.ToUpper(hex.EncodeToString(rgba))
	case typeLab:
		if v.kind != kindArray || len(v.items) != 3 {
			return false
		}
		lab := make([]float64, 3)
		for i, it := range v.items {
			n, ok := it.number()
			if !ok {
				return false
			}
			lab[i] = n
		}
		out[f.name] = lab
	}
	return true
}

// The UUIDv5 namespaces of nfc_data_format.md §3.2.1.
var (
	brandNS    = mustUUID("5269dfb7-1559-440a-85be-aba5f3eff2d2")
	materialNS = mustUUID("616fc86d-7d99-4953-96c7-46d2836b9be9")
	packageNS  = mustUUID("6f7d485e-db8d-4979-904e-a231cd6602b2")
	instanceNS = mustUUID("31062f81-b5bd-4f86-a5f8-46367e841508")
)

// uuids are the tag's UUIDs: each field the tag holds, else the one derived from its fields
// (nfc_data_format.md §3.2.0.1).
func uuids(main map[string]any, uid []byte) map[string]string {
	out := map[string]string{}
	explicit := func(name string) bool {
		if s, ok := main[name].(string); ok {
			out[name] = s
			return true
		}
		return false
	}
	if !explicit("brand_uuid") {
		if name, ok := main["brand_name"].(string); ok {
			out["brand_uuid"] = uuidString(uuid5(brandNS, []byte(name)))
		}
	}
	brand, hasBrand := out["brand_uuid"]
	brandBytes := func() []byte { b, _ := hex.DecodeString(strings.ReplaceAll(brand, "-", "")); return b }
	if !explicit("material_uuid") && hasBrand {
		if name, ok := main["material_name"].(string); ok {
			out["material_uuid"] = uuidString(uuid5(materialNS, append(brandBytes(), name...)))
		}
	}
	if !explicit("package_uuid") && hasBrand {
		if gtin, ok := main["gtin"].(int64); ok {
			out["package_uuid"] = uuidString(uuid5(packageNS, append(brandBytes(), strconv.FormatInt(gtin, 10)...)))
		}
	}
	if !explicit("instance_uuid") && len(uid) == 8 {
		// The derivation takes the NFC-V UID with 0xE0 first; Android's Tag.getId() gives it
		// last (the order an ISO 15693 frame sends).
		id := append([]byte{}, uid...)
		if id[7] == 0xE0 {
			slices.Reverse(id)
		}
		out["instance_uuid"] = uuidString(uuid5(instanceNS, id))
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// uuid5 is RFC 4122 §4.3's name-based UUID with SHA-1.
func uuid5(ns []byte, name []byte) []byte {
	h := sha1.New()
	h.Write(ns)
	h.Write(name)
	sum := h.Sum(nil)[:16]
	sum[6] = sum[6]&0x0F | 0x50
	sum[8] = sum[8]&0x3F | 0x80
	return sum
}

func uuidString(b []byte) string {
	h := hex.EncodeToString(b)
	return fmt.Sprintf("%s-%s-%s-%s-%s", h[0:8], h[8:12], h[12:16], h[16:20], h[20:32])
}

func mustUUID(s string) []byte {
	b, err := hex.DecodeString(strings.ReplaceAll(s, "-", ""))
	if err != nil || len(b) != 16 {
		panic("bad namespace " + s)
	}
	return b
}
