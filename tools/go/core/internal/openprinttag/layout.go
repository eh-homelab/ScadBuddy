package openprinttag

import (
	"encoding/binary"
	"errors"
	"slices"
)

// MediaType is the NDEF record type of an OpenPrintTag payload (nfc_data_format.md §2).
const MediaType = "application/vnd.openprinttag"

// sectionMax is the largest section, and so the largest region this package reads
// (nfc_data_format.md §3.1: "All data sections SHALL be at most 512 bytes long").
const sectionMax = 512

var (
	// ErrNoRecord is a tag image with no OpenPrintTag NDEF record.
	ErrNoRecord = errors.New("the tag holds no OpenPrintTag record")
	// ErrChunked is an OpenPrintTag record split into chunks, which the specification forbids.
	ErrChunked = errors.New("the OpenPrintTag record is chunked")
	errImage   = errors.New("the tag image's capability container or TLVs do not parse")
)

// isImage says whether data starts with an NFC Forum Type 5 capability container (magic E1 or
// E2) rather than a payload, whose meta section starts with a CBOR map head (A0 to BF).
func isImage(data []byte) bool { return len(data) > 0 && (data[0] == 0xE1 || data[0] == 0xE2) }

// Payload finds the OpenPrintTag record in a whole tag image: a capability container, then
// TLVs, the NDEF message in the NDEF TLV (type 03). It answers the record's payload and the
// payload's offset in the image.
func Payload(image []byte) ([]byte, int, error) {
	if !isImage(image) || len(image) < 4 {
		return nil, 0, errImage
	}
	at := 4
	if image[2] == 0 {
		// The 8-byte capability container: the data area's size is in bytes 6 and 7.
		at = 8
	}
	for at < len(image) {
		t := image[at]
		if t == 0x00 {
			// The NULL TLV has no length.
			at++
			continue
		}
		if t == 0xFE || at+1 >= len(image) {
			break
		}
		length, n := int(image[at+1]), 2
		if length == 0xFF {
			if at+3 >= len(image) {
				break
			}
			length, n = int(binary.BigEndian.Uint16(image[at+2:])), 4
		}
		start := at + n
		if start+length > len(image) {
			return nil, 0, errImage
		}
		if t == 0x03 {
			payload, offset, err := record(image[start : start+length])
			if err != nil {
				return nil, 0, err
			}
			return payload, start + offset, nil
		}
		at = start + length
	}
	return nil, 0, ErrNoRecord
}

// record finds the OpenPrintTag record in an NDEF message and answers its payload and the
// payload's offset in the message (NFC Forum NDEF: a header byte with MB, ME, CF, SR, IL and
// TNF, the type length, a 1- or 4-byte payload length, an optional id length).
func record(message []byte) ([]byte, int, error) {
	at := 0
	for at < len(message) {
		h := message[at]
		tnf, chunked, short, hasID, last := h&0x07, h&0x20 != 0, h&0x10 != 0, h&0x08 != 0, h&0x40 != 0
		at++
		if at >= len(message) {
			break
		}
		typeLen := int(message[at])
		at++
		var payloadLen int
		if short {
			if at >= len(message) {
				break
			}
			payloadLen = int(message[at])
			at++
		} else {
			if at+4 > len(message) {
				break
			}
			v := binary.BigEndian.Uint32(message[at:])
			if v > uint32(len(message)) {
				break
			}
			payloadLen = int(v)
			at += 4
		}
		idLen := 0
		if hasID {
			if at >= len(message) {
				break
			}
			idLen = int(message[at])
			at++
		}
		if at+typeLen+idLen+payloadLen > len(message) {
			break
		}
		typ := message[at : at+typeLen]
		start := at + typeLen + idLen
		// TNF 2 is a media type (RFC 2046).
		if tnf == 2 && string(typ) == MediaType {
			if chunked {
				return nil, 0, ErrChunked
			}
			return message[start : start+payloadLen], start, nil
		}
		at = start + payloadLen
		if last {
			break
		}
	}
	return nil, 0, ErrNoRecord
}

// Region is where a section's region lies in the payload.
type Region struct {
	Offset int `json:"offset"`
	Size   int `json:"size"`
}

// Regions are the payload's regions; Aux is nil when the tag has none.
type Regions struct {
	Meta Region  `json:"meta"`
	Main Region  `json:"main"`
	Aux  *Region `json:"aux,omitempty"`
}

// regionsOf reads the meta section at the start of payload and answers the regions it names
// (nfc_data_format.md §4; the reference reader is utils/record.py `_setup_regions`).
func regionsOf(payload []byte) (Regions, map[string]any, []uint64, error) {
	var count int
	meta, metaSize, err := read(payload, 0, &count)
	if err != nil || meta.kind != kindMap {
		return Regions{}, nil, nil, errors.New("the meta section is no CBOR map")
	}
	fields, unknown, _ := decodeMap(meta, metaFields, "meta")
	offset := func(name string) (int, bool, error) {
		v, ok := fields[name]
		if !ok {
			return 0, false, nil
		}
		n, isInt := v.(int64)
		if !isInt || n < 0 || n > int64(len(payload)) {
			return 0, false, errors.New("the meta section's " + name + " is out of the payload")
		}
		return int(n), true, nil
	}
	mainOffset, has, err := offset("main_region_offset")
	if err != nil {
		return Regions{}, nil, nil, err
	}
	if !has {
		mainOffset = metaSize
	}
	mainSize, hasMainSize, err := offset("main_region_size")
	if err != nil {
		return Regions{}, nil, nil, err
	}
	auxOffset, hasAux, err := offset("aux_region_offset")
	if err != nil {
		return Regions{}, nil, nil, err
	}
	auxSize, hasAuxSize, err := offset("aux_region_size")
	if err != nil {
		return Regions{}, nil, nil, err
	}
	if hasAuxSize && !hasAux {
		return Regions{}, nil, nil, errors.New("the meta section has aux_region_size without aux_region_offset")
	}
	stops := []int{mainOffset, len(payload)}
	if hasAux {
		stops = append(stops, auxOffset)
	}
	slices.Sort(stops)
	// A region with no size spans to the next region or the payload's end.
	span := func(offset int) int {
		for _, s := range stops {
			if s > offset {
				return s - offset
			}
		}
		return 0
	}
	if !hasMainSize {
		mainSize = span(mainOffset)
	}
	out := Regions{Meta: Region{0, metaSize}, Main: Region{mainOffset, mainSize}}
	if hasAux {
		if !hasAuxSize {
			auxSize = span(auxOffset)
		}
		out.Aux = &Region{auxOffset, auxSize}
	}
	for _, r := range []*Region{&out.Main, out.Aux} {
		if r != nil && (r.Size <= 0 || r.Offset+r.Size > len(payload) || r.Size > sectionMax) {
			return Regions{}, nil, nil, errors.New("a region lies outside the payload or passes 512 bytes")
		}
	}
	return out, fields, unknown, nil
}
