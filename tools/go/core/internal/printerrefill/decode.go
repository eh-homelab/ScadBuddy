package printerrefill

import (
	"encoding/json"
	"math/big"
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// The rules here are Bambu Studio's, read at master commit
// 9d78c04efd9d0bb9354c1b7ee547a291c5d9f50e (src = https://github.com/bambulab/BambuStudio/blob/9d78c04efd9d0bb9354c1b7ee547a291c5d9f50e/src):
//   - src/slic3r/GUI/DeviceManager.cpp: fun2 bit 25 picks RefillInfo over FilaBackup and bit
//     26 allows editing (SetVersion, SetSupportManualEdit); cfg bit 18 is auto-refill on
//     (SetAutoRefillEnabled); a print's own filam_bak is the main extruder's.
//   - src/slic3r/GUI/DeviceCore/DevExtruderSystem.cpp ExtderSystemParser::ParseV2_0: each
//     device.extruder.info entry's id and filam_bak.
//   - src/slic3r/GUI/DeviceCore/DevFilaAutoRefillMgr.cpp: sGetRefillIndexMap,
//     ResolveAutoRefillGroups, GetGroupsByFilaBackup and ParseRefillInfo.
//   - src/slic3r/GUI/DeviceCore/DevFilaSystem.cpp DevFilaSystemParser::ParseAmsInfo: a unit's
//     type is bits 0-3 of its hex info, AMS when it has none.

// Format names the report's kind of refill groups.
const (
	FormatFilaBackup = "fila_backup"
	FormatRefillInfo = "refill_info"
)

// The AMS types (DevDefs.h DevAmsType) that number their slots apart in sGetRefillIndexMap.
const (
	amsTypeAMS          = 1
	amsTypeN3S          = 4 // AMS HT
	amsTypeAMSLiteMixed = 5 // DevFilaSystem.h IsAmsLiteMixed
	amsTypeZMultiA      = 6 // AMS-3H
	amsTypeZMultiB      = 7 // AMS-3P
)

// Decoded is what one stored report says of its refill groups.
type Decoded struct {
	Format   string
	Enabled  *bool
	Editable bool
	// Supported is whether the printer has auto-refill (Supported).
	Supported bool
	Groups    []Group
}

// Group is one refill group: slots holding the same filament, which the printer feeds from
// in turn when one runs out.
type Group struct {
	// Extruder is the extruder whose filam_bak lists the group (fila_backup only: RefillInfo
	// names no extruder, since ParseRefillInfo never sets the tag's extruder_id).
	Extruder *int `json:"extruder"`
	// Tag is the group's id in RefillInfo.
	Tag *string `json:"tag"`
	// FilamentID is RefillInfo's chain_fila, or, for fila_backup, the first listed slot's
	// tray_info_idx, as GetGroupsByFilaBackup takes it.
	FilamentID *string  `json:"filament_id"`
	Colours    []string `json:"colours"`
	// ColourType is gradient, multi or single (DevDefs.h DevFilaColorType).
	ColourType *string `json:"colour_type"`
	Nozzle     *Nozzle `json:"nozzle"`
	// Slots are in the order the printer uses them for RefillInfo, and in slot index order
	// for fila_backup.
	Slots []Slot `json:"slots"`
}

// Nozzle is the nozzle a RefillInfo group is for.
type Nozzle struct {
	// Diameter is in mm: the report's dia over 100.
	Diameter *float64 `json:"diameter"`
	// Flow is the report's vol (parse_refill_nozzle_flow_type): standard, high_flow,
	// tpu_high_flow, tpu_2_85 or e3d_high_flow.
	Flow *string `json:"flow"`
}

// Slot is one slot of a group, with what the report says its tray holds.
type Slot struct {
	AmsID  int `json:"ams_id"`
	SlotID int `json:"slot_id"`
	// Created is auto or manual for a RefillInfo slot that says (its ext), else nil.
	Created     *string `json:"created"`
	Material    *string `json:"material"`
	Colour      *string `json:"colour"`
	TrayInfoIdx *string `json:"tray_info_idx"`
}

type slotKey struct{ ams, slot int }

type tray struct {
	material, colour, trayInfoIdx *string
	colours                       []string
	colourType                    *string
}

// Decode reads a stored report's refill groups. A report that is not a JSON object decodes
// as one with no keys.
func Decode(raw []byte) Decoded {
	report := object(raw)
	fun2, hasFun2 := text(report["fun2"])
	out := Decoded{Format: FormatFilaBackup, Groups: []Group{}}
	if hasFun2 && FlagBit(fun2, 25) {
		out.Format = FormatRefillInfo
	}
	out.Editable = out.Format == FormatRefillInfo && hasFun2 && FlagBit(fun2, 26)
	if cfg, ok := text(report["cfg"]); ok {
		if on, ok := cfgBit(cfg, 18); ok {
			out.Enabled = &on
		}
	}
	out.Supported = Supported(report)
	units, trays := amsUnits(report)
	if out.Format == FormatRefillInfo {
		out.Groups = refillInfoGroups(report["RefillInfo"], trays)
		return out
	}
	index := RefillIndexMap(units)
	for _, ext := range extruders(report) {
		for _, mask := range ext.backups {
			out.Groups = append(out.Groups, filaBackupGroup(ext.id, mask, index, trays))
		}
	}
	return out
}

// Supported is whether the report says the printer has auto-refill. Studio reads
// is_support_filament_backup from the print object's support_filament_backup
// (DeviceManager.cpp MachineObject::parse_json), which it fills from the printer's profile
// (resources/printers/<model>.json "print") as well as the report. Core holds no copy of the
// profiles, so a report without that key counts as supporting auto-refill when it carries refill
// data: device.extruder.info entries with a filam_bak, a filam_bak of its own, or RefillInfo.
func Supported(report map[string]json.RawMessage) bool {
	var flag *bool
	if json.Unmarshal(report["support_filament_backup"], &flag) == nil && flag != nil {
		return *flag
	}
	if _, ok := report["filam_bak"]; ok {
		return true
	}
	if _, ok := report["RefillInfo"]; ok {
		return true
	}
	var info []json.RawMessage
	_ = json.Unmarshal(object(object(report["device"])["extruder"])["info"], &info)
	for _, item := range info {
		if _, ok := object(item)["filam_bak"]; ok {
			return true
		}
	}
	return false
}

// Unit is one AMS unit of the report: its id, its type and the slots it lists.
type Unit struct {
	ID    int
	Type  int
	Slots []int
}

// RefillIndexMap is sGetRefillIndexMap over the report's AMS units: each slot's index, the
// bit of a filam_bak mask that names it. An AMS HT is ams_id - 128 + 16 whatever its slot;
// a mixed AMS lite 24 + slot; an AMS-3H or AMS-3P 28 + slot; any other unit ams_id*4 + slot.
// Studio's later ZMULTI_B branch (37 + slot) is never reached, since the one before takes
// ZMULTI_B, so it is not here. The units are walked as Studio's std::map walks them, by
// their ids as text, and a later slot that takes an index already taken replaces it. The
// virtual trays' indexes are their ids, 254 and up, which no mask reaches, so they are left out.
func RefillIndexMap(units []Unit) map[int]slotKey {
	byText := slices.Clone(units)
	slices.SortFunc(byText, func(a, b Unit) int { return strings.Compare(strconv.Itoa(a.ID), strconv.Itoa(b.ID)) })
	index := map[int]slotKey{}
	for _, u := range byText {
		slots := slices.Clone(u.Slots)
		slices.SortFunc(slots, func(a, b int) int { return strings.Compare(strconv.Itoa(a), strconv.Itoa(b)) })
		for _, s := range slots {
			var at int
			switch u.Type {
			case amsTypeN3S:
				at = u.ID - 128 + 16
			case amsTypeAMSLiteMixed:
				at = 24 + s
			case amsTypeZMultiA, amsTypeZMultiB:
				at = 28 + s
			default:
				at = u.ID*4 + s
			}
			index[at] = slotKey{u.ID, s}
		}
	}
	return index
}

// MaskSlots is ResolveAutoRefillGroups for one mask: the slots whose index, 0 to 31, has its
// bit set, in index order.
func MaskSlots(mask uint32, index map[int]slotKey) []slotKey {
	out := []slotKey{}
	for at := 0; at < 32; at++ {
		if mask&(1<<at) == 0 {
			continue
		}
		if key, ok := index[at]; ok {
			out = append(out, key)
		}
	}
	return out
}

func filaBackupGroup(extruder int, mask uint32, index map[int]slotKey, trays map[slotKey]tray) Group {
	g := Group{Extruder: &extruder, Colours: []string{}, Slots: []Slot{}}
	for _, key := range MaskSlots(mask, index) {
		g.Slots = append(g.Slots, slotOf(key, nil, trays))
	}
	// GetGroupsByFilaBackup: the group's filament is that of the first slot whose tray the
	// report lists.
	for _, key := range MaskSlots(mask, index) {
		if t, ok := trays[key]; ok {
			g.FilamentID, g.Colours, g.ColourType = t.trayInfoIdx, t.colours, t.colourType
			break
		}
	}
	return g
}

func slotOf(key slotKey, created *string, trays map[slotKey]tray) Slot {
	s := Slot{AmsID: key.ams, SlotID: key.slot, Created: created}
	if t, ok := trays[key]; ok {
		s.Material, s.Colour, s.TrayInfoIdx = t.material, t.colour, t.trayInfoIdx
	}
	return s
}

var flows = map[string]string{"S": "standard", "H": "high_flow", "U": "tpu_high_flow", "T": "tpu_2_85", "E": "e3d_high_flow"}

var colourTypes = map[int64]string{0: "gradient", 1: "multi", 2: "single"}

// refillInfoGroups is ParseRefillInfo: RefillInfo that is not an array has no groups, and
// an entry that is not an object is skipped. A spool's pos is (ams_id << 8) | slot_id.
func refillInfoGroups(raw json.RawMessage, trays map[slotKey]tray) []Group {
	out := []Group{}
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil {
		return out
	}
	for _, item := range items {
		entry, ok := objectOK(item)
		if !ok {
			continue
		}
		g := Group{Colours: []string{}, Slots: []Slot{}}
		if s, ok := text(entry["chain_fila"]); ok {
			g.FilamentID = &s
		}
		if s, ok := text(entry["tag"]); ok {
			g.Tag = &s
		}
		if colour, ok := objectOK(entry["color"]); ok {
			var cols []json.RawMessage
			if json.Unmarshal(colour["col"], &cols) == nil {
				for _, c := range cols {
					if s, ok := text(c); ok {
						if hex := hexColour(s); hex != nil {
							g.Colours = append(g.Colours, *hex)
						}
					}
				}
			}
			if n, ok := integer(colour["ctype"]); ok {
				if name, ok := colourTypes[n]; ok {
					g.ColourType = &name
				}
			}
		}
		if nozzle, ok := objectOK(entry["nozzle"]); ok {
			n := Nozzle{}
			if dia, ok := number(nozzle["dia"]); ok {
				mm := dia / 100
				n.Diameter = &mm
			}
			if vol, ok := text(nozzle["vol"]); ok {
				if flow, ok := flows[vol]; ok {
					n.Flow = &flow
				}
			}
			g.Nozzle = &n
		}
		var spools []json.RawMessage
		if json.Unmarshal(entry["spool"], &spools) == nil {
			for _, spool := range spools {
				fields, ok := objectOK(spool)
				if !ok {
					continue
				}
				pos, ok := number(fields["pos"])
				if !ok || pos < 0 {
					continue
				}
				p := uint32(pos)
				var created *string
				if ext, ok := integer(fields["ext"]); ok {
					switch ext {
					case 0:
						created = ptr("auto")
					case 1:
						created = ptr("manual")
					}
				}
				g.Slots = append(g.Slots, slotOf(slotKey{int(p >> 8 & 0xff), int(p & 0xff)}, created, trays))
			}
		}
		out = append(out, g)
	}
	return out
}

type extruder struct {
	id      int
	backups []uint32
}

// extruders are device.extruder.info's entries with their filam_bak, else, for a printer
// whose report has no such list, the print's own filam_bak as the main extruder's (id 0).
func extruders(report map[string]json.RawMessage) []extruder {
	device := object(report["device"])
	var info []json.RawMessage
	if json.Unmarshal(object(device["extruder"])["info"], &info) == nil && info != nil {
		out := []extruder{}
		for _, item := range info {
			fields, ok := objectOK(item)
			if !ok {
				continue
			}
			id, ok := integer(fields["id"])
			if !ok {
				continue
			}
			out = append(out, extruder{id: int(id), backups: masks(fields["filam_bak"])})
		}
		return out
	}
	if backups := masks(report["filam_bak"]); len(backups) > 0 {
		return []extruder{{id: 0, backups: backups}}
	}
	return nil
}

// masks are a filam_bak's ints, each as the 32-bit mask ResolveAutoRefillGroups takes.
func masks(raw json.RawMessage) []uint32 {
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil {
		return nil
	}
	out := []uint32{}
	for _, item := range items {
		if n, ok := integer(item); ok {
			out = append(out, uint32(n))
		}
	}
	return out
}

// amsUnits are the report's ams.ams units, and the trays they and the virtual trays
// (vir_slot, or vt_tray on older firmware) list, by unit and slot.
func amsUnits(report map[string]json.RawMessage) ([]Unit, map[slotKey]tray) {
	trays := map[slotKey]tray{}
	units := []Unit{}
	var list []json.RawMessage
	_ = json.Unmarshal(object(report["ams"])["ams"], &list)
	for _, item := range list {
		fields, ok := objectOK(item)
		if !ok {
			continue
		}
		id, ok := integer(fields["id"])
		if !ok {
			continue
		}
		u := Unit{ID: int(id), Type: amsTypeAMS}
		if info, ok := text(fields["info"]); ok {
			if n, err := strconv.ParseUint(strings.TrimSpace(info), 16, 64); err == nil {
				u.Type = int(n & 0xf)
			}
		}
		var slots []json.RawMessage
		_ = json.Unmarshal(fields["tray"], &slots)
		for _, s := range slots {
			t, slot, ok := trayOf(s)
			if !ok {
				continue
			}
			u.Slots = append(u.Slots, slot)
			trays[slotKey{u.ID, slot}] = t
		}
		units = append(units, u)
	}
	for _, name := range []string{"vir_slot", "vt_tray"} {
		var virtual []json.RawMessage
		if json.Unmarshal(report[name], &virtual) != nil {
			// Older firmware's vt_tray is one object.
			virtual = []json.RawMessage{report[name]}
		}
		for _, v := range virtual {
			t, id, ok := trayOf(v)
			if !ok {
				continue
			}
			if _, seen := trays[slotKey{id, 0}]; !seen {
				trays[slotKey{id, 0}] = t
			}
		}
	}
	return units, trays
}

func trayOf(raw json.RawMessage) (tray, int, bool) {
	fields, ok := objectOK(raw)
	if !ok {
		return tray{}, 0, false
	}
	id, ok := integer(fields["id"])
	if !ok {
		return tray{}, 0, false
	}
	t := tray{colours: []string{}}
	if s, ok := text(fields["tray_type"]); ok && s != "" {
		t.material = &s
	}
	if s, ok := text(fields["tray_info_idx"]); ok && s != "" {
		t.trayInfoIdx = &s
	}
	if s, ok := text(fields["tray_color"]); ok {
		t.colour = hexColour(s)
	}
	var cols []json.RawMessage
	if json.Unmarshal(fields["cols"], &cols) == nil {
		for _, c := range cols {
			if s, ok := text(c); ok {
				if hex := hexColour(s); hex != nil {
					t.colours = append(t.colours, *hex)
				}
			}
		}
	}
	// GetGroupsByFilaBackup takes the tray's colour when it lists no cols.
	if len(t.colours) == 0 && t.colour != nil {
		t.colours = []string{*t.colour}
	}
	if n, ok := integer(fields["ctype"]); ok {
		if name, ok := colourTypes[n]; ok {
			t.colourType = &name
		}
	}
	return t, int(id), true
}

// FlagBit is DevUtil::get_flag_bits_no_border(text, bit): the bit of a hex string of any
// length, counted from its last digit, after spaces, a 0x and any other character that is
// not a hex digit are dropped. False for no digits or a bit past them.
func FlagBit(text string, bit int) bool {
	text = strings.TrimSpace(text)
	if len(text) >= 2 && text[0] == '0' && (text[1] == 'x' || text[1] == 'X') {
		text = text[2:]
	}
	hex := strings.Map(func(r rune) rune {
		if strings.ContainsRune("0123456789abcdefABCDEF", r) {
			return r
		}
		return -1
	}, text)
	n, ok := new(big.Int).SetString(hex, 16)
	if !ok || bit < 0 {
		return false
	}
	return n.Bit(bit) == 1
}

// cfgBit is DevUtil::get_flag_bits(cfg, bit, 1), whose std::stoull takes at most 64 bits.
// Not ok for a cfg that is not such a number, where Studio would log and read 0.
func cfgBit(cfg string, bit int) (bool, bool) {
	text := strings.TrimSpace(cfg)
	if len(text) >= 2 && text[0] == '0' && (text[1] == 'x' || text[1] == 'X') {
		text = text[2:]
	}
	n, err := strconv.ParseUint(text, 16, 64)
	if err != nil {
		return false, false
	}
	return n>>bit&1 == 1, true
}

var hexPattern = regexp.MustCompile(`^[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$`)

// hexColour is a report colour (RRGGBBAA) as #RRGGBB, nil for a zero alpha (an empty tray's
// 00000000) and for what is not a colour, as rackusage's rackColour reads the rack's.
func hexColour(raw string) *string {
	text := strings.TrimLeft(strings.TrimSpace(raw), "#")
	if !hexPattern.MatchString(text) || (len(text) == 8 && strings.EqualFold(text[6:], "00")) {
		return nil
	}
	colour := "#" + strings.ToUpper(text[:6])
	return &colour
}

func object(raw json.RawMessage) map[string]json.RawMessage {
	fields, _ := objectOK(raw)
	return fields
}

func objectOK(raw json.RawMessage) (map[string]json.RawMessage, bool) {
	var fields map[string]json.RawMessage
	if len(raw) == 0 || json.Unmarshal(raw, &fields) != nil || fields == nil {
		return map[string]json.RawMessage{}, false
	}
	return fields, true
}

func text(raw json.RawMessage) (string, bool) {
	var s string
	if len(raw) == 0 || json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

func number(raw json.RawMessage) (float64, bool) {
	var n float64
	if len(raw) == 0 || json.Unmarshal(raw, &n) != nil {
		return 0, false
	}
	return n, true
}

// integer is a JSON integer, or a string of one (the report sends ids both ways).
func integer(raw json.RawMessage) (int64, bool) {
	var n json.Number
	if len(raw) == 0 || json.Unmarshal(raw, &n) != nil {
		return 0, false
	}
	v, err := n.Int64()
	return v, err == nil
}

func ptr[T any](v T) *T { return &v }
