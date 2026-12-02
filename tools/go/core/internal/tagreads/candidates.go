package tagreads

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bambutag"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/unknowntrays"
)

// closeColour is bambuddy/trays.py CLOSE_COLOUR: the CIEDE2000 distance up to which a
// spool's colour is close to a tray's (here, the tag's).
const closeColour = 20.0

// The reasons a candidate can carry, strongest first, in the order the rank compares them.
const (
	// reasonLastBound: the spool of the tag's own latest ended binding (#8472).
	reasonLastBound = "last_bound"
	// reasonTraySeen: a tag with this tray UUID was bound to the spool before, or a
	// printer's latest report shows this tray UUID in the AMS tray the spool is placed in.
	reasonTraySeen = "tray_uuid_seen"
	// reasonSameCode: the spool's type has a slicer preset for the tag's Bambu code, and the
	// spool has the tag's colour.
	reasonSameCode = "same_code"
	// reasonSameColour: the spool is of the tag's material and has the tag's colour.
	reasonSameColour = "same_colour"
	// reasonNoTag: no tag is bound to the spool.
	reasonNoTag = "no_tag"
	// reasonSameSubtype: the spool is of the tag's material and subtype.
	reasonSameSubtype = "same_subtype"
	// reasonSameWeight: the spool is of the tag's material and has the tag's label weight.
	reasonSameWeight = "same_weight"
	// reasonUnplaced: the spool is in no place.
	reasonUnplaced = "unplaced"
	// reasonSameMaterial: the spool is of the tag's material.
	reasonSameMaterial = "same_material"
	// reasonColourClose: the spool's colour is within closeColour of the tag's.
	reasonColourClose = "colour_close"
)

// candidate is a spool the tag may belong to, in the answer's candidates (#8633).
type candidate struct {
	unknowntrays.Candidate
	// Reasons are the signals the spool matched, strongest first.
	Reasons []string `json:"reasons"`
	// UnboundAt is when the tag's binding to the spool ended, set with the last_bound reason.
	UnboundAt *time.Time `json:"unbound_at"`
	// InTray is the AMS tray the spool's place is, null for any other place or none.
	InTray *trayHold `json:"in_tray"`
}

// trayHold is the AMS tray that holds a candidate.
type trayHold struct {
	PrinterID   string `json:"printer_id"`
	PrinterName string `json:"printer_name"`
	// Slot is unknowntrays.TrayLabel of the tray.
	Slot string `json:"slot"`
}

// signals are what the database tells the rank of each spool, by spool id.
type signals struct {
	// tagged holds the spools with a bound tag, seen those that traySeen found, coded those
	// whose type has a slicer preset for the tag's Bambu code.
	tagged, seen, coded map[string]bool
	// last is the spool of the tag's latest ended binding, "" for none.
	last string
}

// tagFacts are what a read tells the rank.
type tagFacts struct {
	// tagID is the tag the read names; tray its tray UUID, cleaned, or "".
	tagID, tray string
	// code is the tag's Bambu code ("GFA17"), "" for none.
	code string
	// material is the tag's filament type as written ("PLA"), colour its "#RRGGBBAA".
	material string
	colour   *string
	// subtypeID is the draft's subtype, weightG the tag's label weight; nil for none.
	subtypeID *string
	weightG   *int
}

// factsOf is what tag and its draft's subtype and label weight (draftFacts) tell the rank.
func factsOf(tagID string, tag bambutag.Tag, subtypeID *string, weightG *int) tagFacts {
	f := tagFacts{tagID: tagID, colour: tag.Color}
	if tag.TrayUID != nil {
		f.tray = cleanTray(*tag.TrayUID)
	}
	if tag.FilamentType != nil {
		f.material = *tag.FilamentType
	}
	if tag.MaterialID != nil {
		f.code = strings.TrimSpace(*tag.MaterialID)
	}
	f.subtypeID, f.weightG = subtypeID, weightG
	if f.weightG == nil && tag.SpoolWeightG != nil && *tag.SpoolWeightG > 0 {
		f.weightG = ptr(int(*tag.SpoolWeightG))
	}
	return f
}

// draftFacts is the subtype and the label weight of an answer's draft, each read on its own,
// so a field of another shape (Python's draft, say a weight of 1000.0) loses only itself. A
// field that does not decode is logged at debug level and is none.
func draftFacts(ctx context.Context, raw json.RawMessage) (subtypeID *string, weightG *int) {
	if isNull(raw) {
		return nil, nil
	}
	// unused logs a value the rank does not use, always with the same two attributes: the
	// value as it came (logValue) and the decode error, nil when it decoded.
	unused := func(msg string, v json.RawMessage, err error) {
		slog.DebugContext(ctx, msg, "value", logValue(v), "error", err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		unused("a tag read's draft is no object; the rank uses none of it", raw, err)
		return nil, nil
	}
	if v := fields["subtype_id"]; !isNull(v) {
		if err := json.Unmarshal(v, &subtypeID); err != nil {
			unused("a tag read's draft subtype_id does not decode; the rank uses none", v, err)
			subtypeID = nil
		}
	}
	if v := fields["label_weight_g"]; !isNull(v) {
		var w float64
		if err := json.Unmarshal(v, &w); err != nil || w <= 0 || w > math.MaxInt32 || w != math.Trunc(w) {
			unused("a tag read's draft label_weight_g is no whole number of grams; the rank uses none", v, err)
		} else {
			weightG = ptr(int(w))
		}
	}
	return subtypeID, weightG
}

// decodedFacts is the material and the colour of an NDEF read's decoded records (Python's
// DecodedSpool: OpenSpool or OpenTag3D), each read on its own as draftFacts reads a draft.
func decodedFacts(ctx context.Context, raw json.RawMessage) (material string, colour *string) {
	if isNull(raw) {
		return "", nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		slog.DebugContext(ctx, "a tag read's decoded records are no object; the rank uses none of them",
			"value", logValue(raw), "error", err)
		return "", nil
	}
	if v := fields["material"]; !isNull(v) {
		if err := json.Unmarshal(v, &material); err != nil {
			slog.DebugContext(ctx, "a tag read's decoded material is no text; the rank uses none", "value", logValue(v), "error", err)
			material = ""
		}
	}
	if v := fields["rgba"]; !isNull(v) {
		if err := json.Unmarshal(v, &colour); err != nil {
			slog.DebugContext(ctx, "a tag read's decoded rgba is no text; the rank uses none", "value", logValue(v), "error", err)
			colour = nil
		}
	}
	return material, colour
}

// logValueMax bounds the bytes of a value a debug line carries.
const logValueMax = 64

// logValue is v for a log line: at most logValueMax bytes, cut back to the start of a rune, so
// a multi-byte character is never cut in half.
func logValue(v []byte) string {
	if len(v) <= logValueMax {
		return string(v)
	}
	cut := logValueMax
	for cut > 0 && !utf8.RuneStart(v[cut]) {
		cut--
	}
	return string(v[:cut])
}

// candidatesOf ranks the unarchived spools for an unbound tag, at most
// unknowntrays.CandidateLimit, in one read-only snapshot.
func candidatesOf(ctx context.Context, pool *pgxpool.Pool, f tagFacts) ([]candidate, error) {
	tx, err := pool.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	spools, err := unknowntrays.ReadSpools(ctx, tx)
	if err != nil {
		return nil, err
	}
	out := []candidate{}
	if len(spools) == 0 {
		return out, nil
	}
	keys, err := unknowntrays.ReadKeys(ctx, tx)
	if err != nil {
		return nil, err
	}
	var sig signals
	if sig.tagged, err = idSet(ctx, tx, `SELECT spool_id::text FROM filament_tag_bindings WHERE unbound_at IS NULL`); err != nil {
		return nil, err
	}
	if sig.seen, err = traySeen(ctx, tx, f); err != nil {
		return nil, err
	}
	sig.coded = map[string]bool{}
	if f.code != "" {
		// The type's presets name the Bambu code as a tray's tray_info_idx does
		// (filament/types.py SpoolTypeStore.match_tray).
		if sig.coded, err = idSet(ctx, tx, `
			SELECT DISTINCT s.id::text
			FROM filament_spools s
			JOIN filament_spool_type_presets p ON p.type_id = s.type_id
			WHERE s.archived_at IS NULL AND p.slicer_filament = $1`, f.code); err != nil {
			return nil, err
		}
	}
	var unboundAt time.Time
	err = tx.QueryRow(ctx, `
		SELECT spool_id::text, unbound_at FROM filament_tag_bindings
		WHERE tag_id::text = $1 AND unbound_at IS NOT NULL
		ORDER BY unbound_at DESC, bound_at DESC LIMIT 1`, f.tagID).Scan(&sig.last, &unboundAt)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}
	out = rankFor(f, spools, keys, sig)
	held, err := traysHolding(ctx, tx, out)
	if err != nil {
		return nil, err
	}
	for i := range out {
		if out[i].SpoolID == sig.last {
			at := unboundAt.UTC()
			out[i].UnboundAt = &at
		}
		out[i].InTray = held[out[i].SpoolID]
	}
	return out, nil
}

// traysHolding is the AMS tray each candidate's place is, by spool id. A spool in any other
// place, or in none, has no entry.
func traysHolding(ctx context.Context, tx pgx.Tx, found []candidate) (map[string]*trayHold, error) {
	held := map[string]*trayHold{}
	if len(found) == 0 {
		return held, nil
	}
	ids := make([]string, 0, len(found))
	for _, c := range found {
		ids = append(ids, c.SpoolID)
	}
	res, err := tx.Query(ctx, `
		SELECT s.id::text, p.id::text, p.name, l.ams_id, l.tray_id
		FROM filament_spools s
		JOIN filament_locations l ON l.id = s.location_id AND l.archived_at IS NULL
			AND l.ams_id IS NOT NULL AND l.tray_id IS NOT NULL
		JOIN printers p ON p.id = l.printer_id
		WHERE s.id::text = ANY($1)`, ids)
	if err != nil {
		return nil, err
	}
	defer res.Close()
	for res.Next() {
		var id string
		var ams, tray int
		h := &trayHold{}
		if err := res.Scan(&id, &h.PrinterID, &h.PrinterName, &ams, &tray); err != nil {
			return nil, err
		}
		h.Slot = unknowntrays.TrayLabel(ams, tray)
		held[id] = h
	}
	return held, res.Err()
}

// rankFor is unknowntrays.RankBy with the tag's signals as leads, each candidate with its
// reasons. A tag that gives no material and no colour lists only the spools with a history
// lead (last_bound, tray_uuid_seen): nothing else ranks them, as for a tray (#8836).
func rankFor(f tagFacts, spools []unknowntrays.SpoolRow, keys map[string]map[string]bool, sig signals) []candidate {
	tagged, seen := sig.tagged, sig.seen
	ofMaterial := func(s unknowntrays.SpoolRow) bool { return unknowntrays.SameMaterial(f.material, s, keys) }
	// The same colour is a CIEDE2000 distance of 0, the alpha dropped.
	sameColour := func(s unknowntrays.SpoolRow) bool {
		d := unknowntrays.ColourDistance(f.colour, s.RGBA)
		return d != nil && *d == 0
	}
	// The no-tag lead counts only for the tag's material when a spool of it exists, so an
	// untagged spool of another material never ranks above a tagged one of the tag's own.
	anyOfMaterial := false
	for _, s := range spools {
		if !s.Archived && ofMaterial(s) {
			anyOfMaterial = true
			break
		}
	}
	leads := []unknowntrays.Lead{
		func(s unknowntrays.SpoolRow) bool { return sig.last != "" && s.ID == sig.last },
		func(s unknowntrays.SpoolRow) bool { return seen[s.ID] },
		func(s unknowntrays.SpoolRow) bool { return sig.coded[s.ID] && sameColour(s) },
		func(s unknowntrays.SpoolRow) bool { return ofMaterial(s) && sameColour(s) },
		func(s unknowntrays.SpoolRow) bool { return !tagged[s.ID] && (!anyOfMaterial || ofMaterial(s)) },
		func(s unknowntrays.SpoolRow) bool {
			return f.subtypeID != nil && s.SubtypeID != nil && *s.SubtypeID == *f.subtypeID && ofMaterial(s)
		},
		func(s unknowntrays.SpoolRow) bool {
			return f.weightG != nil && s.LabelWeightG != nil && *s.LabelWeightG == *f.weightG && ofMaterial(s)
		},
	}
	names := []string{reasonLastBound, reasonTraySeen, reasonSameCode, reasonSameColour, reasonNoTag, reasonSameSubtype, reasonSameWeight}
	ranked := unknowntrays.RankBy(f.material, f.colour, spools, keys, leads, unknowntrays.CandidateLimit)
	// A colour that does not parse is no colour: ColourDistance is nil for it. The history
	// leads rank first, so the cut to the limit keeps every history spool it can.
	historyOnly := strings.TrimSpace(f.material) == "" && unknowntrays.ColourDistance(f.colour, f.colour) == nil
	out := make([]candidate, 0, len(ranked))
	for _, r := range ranked {
		if historyOnly && !r.Leads[0] && !r.Leads[1] {
			continue
		}
		reasons := []string{}
		for i, won := range r.Leads {
			// no_tag is a fact of the spool: it is a reason even where its lead is not counted.
			if names[i] == reasonNoTag {
				won = !tagged[r.SpoolID]
			}
			if won {
				reasons = append(reasons, names[i])
			}
		}
		if r.Unplaced {
			reasons = append(reasons, reasonUnplaced)
		}
		if r.SameMaterial {
			reasons = append(reasons, reasonSameMaterial)
		}
		if r.ColourDistance != nil && *r.ColourDistance <= closeColour {
			reasons = append(reasons, reasonColourClose)
		}
		out = append(out, candidate{Candidate: r.Candidate, Reasons: reasons})
	}
	return out
}

// traySeen is every unarchived spool seen with the tag's tray UUID: a spool a binding of the
// read's tag, or of any tag with that tray UUID, ever named (a binding that ended stays as
// history, and the Bambuddy pull binds its tags there too), and a spool placed in an AMS tray
// whose printer's latest report shows that tray UUID. The ledger's loaded and ams_reading
// events carry no tray UUID, so they add nothing.
func traySeen(ctx context.Context, tx pgx.Tx, f tagFacts) (map[string]bool, error) {
	seen, err := idSet(ctx, tx, `
		SELECT DISTINCT b.spool_id::text
		FROM filament_tag_bindings b
		JOIN filament_tags t ON t.id = b.tag_id
		JOIN filament_spools s ON s.id = b.spool_id AND s.archived_at IS NULL
		WHERE t.id::text = $1 OR ($2 <> '' AND t.tray_uuid = $2)`, f.tagID, f.tray)
	if err != nil || f.tray == "" {
		return seen, err
	}
	// Each report's ams.ams[].tray[], read with every shape checked, so a report of another
	// shape adds nothing and fails no read.
	inTray, err := idSet(ctx, tx, `
		WITH units AS (
			SELECT r.printer_id, u.value AS unit
			FROM printer_reports r
			CROSS JOIN LATERAL jsonb_array_elements(CASE
				WHEN jsonb_typeof(r.report->'ams') = 'object' AND jsonb_typeof(r.report->'ams'->'ams') = 'array'
				THEN r.report->'ams'->'ams' ELSE '[]'::jsonb END) u
		), trays AS (
			SELECT n.printer_id, n.unit->>'id' AS ams, t.value->>'id' AS tray, t.value->>'tray_uuid' AS uuid
			FROM units n
			CROSS JOIN LATERAL jsonb_array_elements(CASE
				WHEN jsonb_typeof(n.unit) = 'object' AND jsonb_typeof(n.unit->'tray') = 'array'
				THEN n.unit->'tray' ELSE '[]'::jsonb END) t
			WHERE jsonb_typeof(t.value) = 'object'
		)
		SELECT DISTINCT s.id::text
		FROM trays x
		JOIN filament_locations l ON l.printer_id = x.printer_id AND l.archived_at IS NULL
			AND l.ams_id = CASE WHEN x.ams ~ '^[0-9]{1,3}$' THEN x.ams::int END
			AND l.tray_id = CASE WHEN x.tray ~ '^[0-9]{1,2}$' THEN x.tray::int END
		JOIN filament_spools s ON s.location_id = l.id AND s.archived_at IS NULL
		WHERE left(upper(regexp_replace(coalesce(x.uuid, ''), '[^0-9A-Fa-f]', '', 'g')), 32) = $1`, f.tray)
	if err != nil {
		return nil, err
	}
	for id := range inTray {
		seen[id] = true
	}
	return seen, nil
}

// idSet is the ids sql answers, one text column per row.
func idSet(ctx context.Context, tx pgx.Tx, sql string, args ...any) (map[string]bool, error) {
	res, err := tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer res.Close()
	ids := map[string]bool{}
	for res.Next() {
		var id string
		if err := res.Scan(&id); err != nil {
			return nil, err
		}
		ids[id] = true
	}
	return ids, res.Err()
}
