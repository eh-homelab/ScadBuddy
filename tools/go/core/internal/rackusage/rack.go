package rackusage

import (
	"bytes"
	"encoding/json"
	"math"
	"sort"
	"strconv"
	"strings"
)

const (
	// firstRackID and lastRackID bound the ids of a hotend on the rack: an id whose second hex
	// digit is 1 (0x10 to 0x1F), as Bambu Studio's DevNozzleSystemParser::ParseV2_0 marks one
	// "on rack" (src/slic3r/GUI/DeviceCore/DevNozzleSystem.cpp at v02.09.02.62, linked at Rack). Id 0x10 is
	// position 1. printers/status.py RACK_FIRST_ID is the same first id.
	firstRackID = 0x10
	lastRackID  = 0x1F
	// rackSide is the id of the carriage hotend the rack swaps onto: physical extruder 0,
	// bambuddy/extruders.py RACK_SIDE. The report omits that hotend's rack id while it is
	// mounted.
	rackSide = 0
)

// Hotend is one rack hotend of a report, at its position, as printers/status.py
// _scan_nozzles reads a device.nozzle.info entry.
type Hotend struct {
	Position       int
	Serial         string
	NozzleDiameter string
	NozzleType     string
	Wear           *int
	FilamentID     string
	FilamentColour string
}

// HighFlow is NozzleInfo.high_flow: the code's second letter is H (HH01, not HS01).
func (h Hotend) HighFlow() bool { return len(h.NozzleType) > 1 && h.NozzleType[1] == 'H' }

type entry struct {
	id     int
	addrID *int
	hotend Hotend
}

// Rack is the hotends at each rack position of a report's device.nozzle block, by position.
// A block with no rack id lists none, as _scan_nozzles. The rack's size is what the report
// lists, never a fixed count:
//
//   - A hotend with an addr_id is at position addr_id + 1: Bambu Studio's
//     DevNozzle::GetNozzlePosId gives it the rack id addr_id + 0x10. The H3C reports one on
//     every entry, its carriage hotend's too (prod's stored report, read with psql on
//     2026-12-13: ids 16 to 24 less 19, and id 0 with addr_id 3).
//   - Else a rack id 0x10 + n is position n + 1.
//   - The carriage hotend (id 0) with no addr_id is at the position of src_id when the
//     report lists no hotend there: DevNozzleSystemParser::ParseV2_0 reads src_id as the
//     last swap's source, and prod's two stored H2C-shaped reports (read the same day)
//     omit 16 and 17 with src_id 16 and 17. Else, as Bambuddy's _rack_by_position (and
//     rack/rank.py rack_positions), it fills the one position missing below the highest one
//     listed, when exactly one is; two gaps are ambiguous and leave it out.
//
// Bambu Studio: https://github.com/bambulab/BambuStudio/blob/v02.09.02.62/src/slic3r/GUI/DeviceCore/DevNozzleSystem.cpp
// Bambuddy v1.4.0: https://github.com/maziggy/bambuddy/blob/a3b38bce639bc0033e1ba58c105809531428d97c/backend/app/services/bambu_mqtt.py#L852
func Rack(nozzle []byte) []Hotend {
	nozzle = bytes.TrimSpace(nozzle)
	if len(nozzle) == 0 || nozzle[0] != '{' {
		return nil
	}
	var block map[string]json.RawMessage
	if decode(nozzle, &block) != nil {
		return nil
	}
	var info []json.RawMessage
	if decode(block["info"], &info) != nil {
		return nil
	}
	entries := []entry{}
	onRack := false
	for _, raw := range info {
		e, ok := readEntry(raw)
		if !ok {
			continue
		}
		onRack = onRack || e.id >= firstRackID
		entries = append(entries, e)
	}
	if !onRack {
		return nil
	}
	found := map[int]Hotend{}
	place := func(position int, h Hotend) {
		if _, taken := found[position]; !taken && position >= 1 {
			h.Position = position
			found[position] = h
		}
	}
	var carriage *entry
	for i, e := range entries {
		switch {
		case e.id >= firstRackID && e.id <= lastRackID && e.addrID != nil:
			place(*e.addrID+1, e.hotend)
		case e.id >= firstRackID && e.id <= lastRackID:
			place(e.id-firstRackID+1, e.hotend)
		case e.id == rackSide && carriage == nil:
			carriage = &entries[i]
		}
	}
	if carriage != nil {
		if position, ok := carriagePosition(carriage, block, found); ok {
			place(position, carriage.hotend)
		}
	}
	positions := make([]int, 0, len(found))
	for position := range found {
		positions = append(positions, position)
	}
	sort.Ints(positions)
	out := make([]Hotend, 0, len(positions))
	for _, position := range positions {
		out = append(out, found[position])
	}
	return out
}

func carriagePosition(carriage *entry, block map[string]json.RawMessage, found map[int]Hotend) (int, bool) {
	if carriage.addrID != nil {
		return *carriage.addrID + 1, true
	}
	if src, ok := pyInt(block["src_id"]); ok && src >= firstRackID && src <= lastRackID {
		if _, listed := found[src-firstRackID+1]; !listed {
			return src - firstRackID + 1, true
		}
	}
	highest := 0
	for position := range found {
		highest = max(highest, position)
	}
	missing := []int{}
	for position := 1; position < highest; position++ {
		if _, listed := found[position]; !listed {
			missing = append(missing, position)
		}
	}
	if len(missing) == 1 {
		return missing[0], true
	}
	return 0, false
}

func readEntry(raw json.RawMessage) (entry, bool) {
	var fields map[string]json.RawMessage
	if decode(raw, &fields) != nil || fields == nil {
		return entry{}, false
	}
	id, ok := pyInt(fields["id"])
	if !ok {
		return entry{}, false
	}
	e := entry{id: id, hotend: Hotend{
		Serial:         serial(fields["sn"]),
		NozzleDiameter: pyStr(fields["diameter"]),
		NozzleType:     pyStr(fields["type"]),
		FilamentID:     text(fields["fila_id"]),
		FilamentColour: text(fields["color_m"]),
	}}
	if wear, ok := pyInt(fields["wear"]); ok {
		e.hotend.Wear = &wear
	}
	if addr, ok := pyInt(fields["addr_id"]); ok && addr >= 0 {
		e.addrID = &addr
	}
	return e, true
}

func decode(raw json.RawMessage, into any) error {
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	return d.Decode(into)
}

// value is a JSON value as Python's json.loads gives it: a json.Number, a string, a bool,
// nil, or a list or object.
func value(raw json.RawMessage) any {
	var v any
	if len(raw) == 0 || decode(raw, &v) != nil {
		return nil
	}
	return v
}

// pyInt is status.py _int: Python's int() of the value, or not found.
func pyInt(raw json.RawMessage) (int, bool) {
	switch v := value(raw).(type) {
	case json.Number:
		if n, err := strconv.ParseInt(v.String(), 10, 64); err == nil {
			return int(n), true
		}
		f, err := v.Float64()
		if err != nil || math.IsInf(f, 0) || math.IsNaN(f) {
			return 0, false
		}
		return int(math.Trunc(f)), true
	case string:
		n, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
		return int(n), err == nil
	case bool:
		if v {
			return 1, true
		}
		return 0, true
	}
	return 0, false
}

// pyStr is str(value or ""): a falsy value is "", a string is itself, and a number is
// Python's str of what json.loads gives for it (pyNumber).
func pyStr(raw json.RawMessage) string {
	switch v := value(raw).(type) {
	case string:
		return v
	case json.Number:
		return pyNumber(v)
	case bool:
		if v {
			return "True"
		}
	}
	return ""
}

// pyNumber is str(n or "") of the value json.loads gives for a JSON number. A number with
// no fraction or exponent is a Python int: its own digits. Any other is a float: Python's
// repr, the shortest text that reads back as the same float, with ".0" when it is
// integral (0.40 is "0.4", 1.0 is "1.0"), in exponent form when its exponent is below -4
// or 16 and up ("1e-05", "1e+16"), and "inf" past the float range. Zero is falsy, so "".
func pyNumber(n json.Number) string {
	text := n.String()
	f, err := strconv.ParseFloat(text, 64)
	if f == 0 {
		return ""
	}
	if !strings.ContainsAny(text, ".eE") {
		return text
	}
	if math.IsInf(f, 1) {
		return "inf"
	}
	if math.IsInf(f, -1) {
		return "-inf"
	}
	if err != nil {
		return text
	}
	// Go's shortest 'e' form has Python's mantissa and its exponent of at least two digits.
	short := strconv.FormatFloat(f, 'e', -1, 64)
	exp, _ := strconv.Atoi(short[strings.IndexByte(short, 'e')+1:])
	if exp < -4 || exp >= 16 {
		return short
	}
	fixed := strconv.FormatFloat(f, 'f', -1, 64)
	if !strings.Contains(fixed, ".") {
		fixed += ".0"
	}
	return fixed
}

// text is status.py _text: a string, else "".
func text(raw json.RawMessage) string {
	s, _ := value(raw).(string)
	return s
}

// serial is NozzleRackSlot._serial_text: null is "", any other value its text trimmed,
// and the firmware's N/A (an empty mount) is "".
func serial(raw json.RawMessage) string {
	var s string
	switch v := value(raw).(type) {
	case nil:
		return ""
	case string:
		s = v
	case json.Number:
		s = v.String()
	case bool:
		s = map[bool]string{true: "True", false: "False"}[v]
	default:
		return ""
	}
	s = strings.TrimSpace(s)
	if strings.EqualFold(s, "N/A") {
		return ""
	}
	return s
}
