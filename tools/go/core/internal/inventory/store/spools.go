package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/money"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The spool writes an invoice confirm makes (#9006 K3, plan Task 7; R-K3-3): a new spool
// for each unit filament.receive makes, and an adopted spool's cost and line. They port
// filament/spools.py create_on and update_on, and the branches of filament/ledger.py
// record that a `created` and an `edited` event reach. Not ported: ledger.py _check_empty's
// shopping list add (R-K3-7: the spool auto-add stays Python until K4), which a `created`
// event never reaches (its grams_before is null) and an `edited` event reaches only when
// the edit moves a spool's grams from above 0 to 0.

// spoolRefused is a spool write a confirm cannot make: invoices.py raises an
// InvoiceLineError for it, a 409 that the confirm names the line in.
func spoolRefused(format string, args ...any) error {
	return &Refused{Status: 409, Code: "spool_refused", Detail: fmt.Sprintf(format, args...)}
}

// SpoolTypeOf is the spool type of a filament item, and its label grams: 409
// spool_refused when the item has no spool type.
func (Stock) SpoolTypeOf(ctx context.Context, tx pgx.Tx, itemID string) (string, int64, error) {
	var typeID string
	var label int64
	err := tx.QueryRow(ctx, `SELECT id::text, label_weight_g FROM filament_spool_types WHERE item_id = $1::uuid`, itemID).
		Scan(&typeID, &label)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", 0, spoolRefused("the item %s has no spool type", itemID)
	}
	return typeID, label, err
}

// author is provenance.py current_by: an agent's or a flow's call adds data.author, the
// keys of its Actor that are set (run_id as flow_run). Go's Actor has no tool.
func author(by Actor) map[string]any {
	var a struct {
		Kind      string  `json:"kind"`
		Principal *string `json:"principal"`
		Session   *string `json:"session"`
		RunID     *string `json:"run_id"`
	}
	if json.Unmarshal(by, &a) != nil || a.Kind == "" || a.Kind == "browser" {
		return nil
	}
	out := map[string]any{}
	for key, v := range map[string]*string{"principal": a.Principal, "session": a.Session, "flow_run": a.RunID} {
		if v != nil {
			out[key] = *v
		}
	}
	return out
}

// checkSpoolTemps is spools.py _check: the spool's effective temperatures (its own, else
// its type's, else its subtype's, else its material's, types.py effective) have no minimum
// above its maximum.
func checkSpoolTemps(ctx context.Context, tx pgx.Tx, spoolID string) error {
	var nMin, nMax, bMin, bMax *int64
	err := tx.QueryRow(ctx, `SELECT coalesce(s.nozzle_temp_min, t.nozzle_temp_min, sub.nozzle_temp_min, mat.nozzle_temp_min),
		coalesce(s.nozzle_temp_max, t.nozzle_temp_max, sub.nozzle_temp_max, mat.nozzle_temp_max),
		coalesce(s.bed_temp_min, t.bed_temp_min, sub.bed_temp_min, mat.bed_temp_min),
		coalesce(s.bed_temp_max, t.bed_temp_max, sub.bed_temp_max, mat.bed_temp_max)
		FROM filament_spools s LEFT JOIN filament_spool_types t ON t.id = s.type_id
		LEFT JOIN filament_subtypes sub ON sub.id = coalesce(s.subtype_id, t.subtype_id)
		LEFT JOIN filament_materials mat ON mat.id = coalesce(s.material_id, t.material_id)
		WHERE s.id = $1::uuid`, spoolID).Scan(&nMin, &nMax, &bMin, &bMax)
	if err != nil {
		return err
	}
	if err := checkTemps(nMin, nMax, bMin, bMax); err != nil {
		return spoolRefused("%s", err.(*Refused).Detail)
	}
	return nil
}

// CreateSpool is spools.py create_on for a unit filament.receive made: a spool of typeID
// with the unit, its invoice line, and costPerKg, then its `created` event, which books
// gramsLeft (source person) when it is given, with ref's kind, id and actor. The spool is
// inserted with its unit, so the K3 spool trigger makes no second one. The event is booked
// at the unit's received_at, so a back-dated receive starts the spool's history on that day.
func (Stock) CreateSpool(ctx context.Context, tx pgx.Tx, unit wire.Unit, typeID string, gramsLeft, costPerKg *wire.Decimal,
	ref wire.SpoolRef, by Actor) (string, error) {
	var cost *string
	if costPerKg != nil {
		s := string(*costPerKg)
		cost = &s
	}
	var spoolID string
	err := tx.QueryRow(ctx, `INSERT INTO filament_spools (type_id, cost_per_kg, weight_locked, invoice_line_id, unit_id)
		VALUES ($1::uuid, $2::numeric, false, $3::uuid, $4::uuid) RETURNING id::text`,
		typeID, cost, unit.InvoiceLineID, unit.ID).Scan(&spoolID)
	switch {
	case isCode(err, "22003"), isCode(err, "23514"):
		return "", spoolRefused("its spools cannot be written (%v)", err)
	case err != nil:
		return "", err
	}
	if err := checkSpoolTemps(ctx, tx, spoolID); err != nil {
		return "", err
	}
	ev := spoolEvent{kind: "created", ref: ref, data: map[string]any{}, at: &unit.ReceivedAt}
	if gramsLeft != nil {
		g, err := decimal(*gramsLeft)
		if err != nil {
			return "", err
		}
		f, _ := g.Float64()
		ev.source, ev.absolute = ptrTo("person"), &f
	}
	if err := record(ctx, tx, spoolID, ev, by); err != nil {
		return "", err
	}
	return spoolID, nil
}

// AdoptSpool is invoices.py _claimed's checks and spools.py update_on for a spool an
// invoice line adopts: the spool takes the line's typeID (unless it is archived, #6707),
// costPerKg and the line, and one `edited` event holds each change as [before, after],
// with ref's kind and id. Its actor is ref's, or for a spool that had its own cost, which
// the line replaces at the person's word (#6700, R-6700-2), the person's (by). A spool's
// first type drops its migrated presets (presets.py drop_migrated) in the same event. A
// spool that does not exist, has an invoice line or has another type is refused.
func (Stock) AdoptSpool(ctx context.Context, tx pgx.Tx, spoolID, lineID, typeID string, costPerKg wire.Decimal,
	ref wire.SpoolRef, by Actor) error {
	var curType, curMaterial, curCost, curLine *string
	var archived bool
	err := tx.QueryRow(ctx, `SELECT type_id::text, material_id::text, cost_per_kg::text, invoice_line_id::text,
		archived_at IS NOT NULL FROM filament_spools WHERE id = $1::uuid FOR UPDATE`, spoolID).
		Scan(&curType, &curMaterial, &curCost, &curLine, &archived)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return spoolRefused("spool %s does not exist", spoolID)
	case err != nil:
		return err
	case curLine != nil:
		return spoolRefused("spool %s already belongs to an invoice line", spoolID)
	case curType != nil && *curType != typeID:
		return spoolRefused("spool %s has another spool type", spoolID)
	}
	cost, err := decimal(costPerKg)
	if err != nil {
		return err
	}
	after := money.String(cost)
	changes := map[string]any{}
	newType := curType
	if !archived && (curType == nil || *curType != typeID) {
		changes["type_id"] = []any{curType, typeID}
		newType = &typeID
	}
	if curCost == nil || numeric(*curCost).Cmp(cost) != 0 {
		changes["cost_per_kg"] = []any{curCost, after}
	}
	changes["invoice_line_id"] = []any{nil, lineID}
	if newType == nil && curMaterial == nil {
		return spoolRefused("a spool needs a type or a material")
	}
	if _, err := tx.Exec(ctx, `UPDATE filament_spools SET type_id = $2::uuid, cost_per_kg = $3::numeric,
		invoice_line_id = $4::uuid, updated_at = now() WHERE id = $1::uuid`, spoolID, newType, after, lineID); err != nil {
		if isCode(err, "22003") || isCode(err, "23514") {
			return spoolRefused("its spools cannot be written (%v)", err)
		}
		return err
	}
	if err := checkSpoolTemps(ctx, tx, spoolID); err != nil {
		return err
	}
	if curType == nil && newType != nil {
		dropped, err := dropMigrated(ctx, tx, spoolID)
		if err != nil {
			return err
		}
		if dropped != nil {
			changes["presets"] = dropped
		}
	}
	if curCost != nil {
		ref.Actor = wire.ActorText(by)
	}
	return record(ctx, tx, spoolID, spoolEvent{kind: "edited", ref: ref, data: map[string]any{"changes": changes}}, by)
}

// ownPresetsSQL is presets.py own_presets: the spool's own preset rows, by key.
const ownPresetsSQL = `SELECT coalesce(jsonb_agg(jsonb_build_object('spool_id', spool_id::text, 'printer_model', printer_model,
    'nozzle_diameter', nozzle_diameter, 'slicer_filament', slicer_filament, 'slicer_filament_name', slicer_filament_name)
    ORDER BY printer_model, nozzle_diameter), '[]') FROM filament_spool_presets WHERE spool_id = $1::uuid`

// dropMigrated is presets.py drop_migrated: the spool's migrated preset rows deleted, and
// its own rows [before, after]; nil when it had none.
func dropMigrated(ctx context.Context, tx pgx.Tx, spoolID string) (any, error) {
	var before, afterRows json.RawMessage
	if err := tx.QueryRow(ctx, ownPresetsSQL, spoolID).Scan(&before); err != nil {
		return nil, err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM filament_spool_presets WHERE spool_id = $1::uuid AND migrated`, spoolID)
	if err != nil || tag.RowsAffected() == 0 {
		return nil, err
	}
	if err := tx.QueryRow(ctx, ownPresetsSQL, spoolID).Scan(&afterRows); err != nil {
		return nil, err
	}
	return []json.RawMessage{before, afterRows}, nil
}

// spoolEvent is an event record books: its kind, source and reading (absolute, grams
// after), the ref it carries and its data.
type spoolEvent struct {
	kind     string
	source   *string
	absolute *float64
	ref      wire.SpoolRef
	data     map[string]any
	// at is when the event happened; nil is the insert's own time. It never lies in the future.
	at *time.Time
}

func emptyNull(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

// record is ledger.py record for a `created` or an `edited` event: the spool's row locked,
// the event inserted (once per spool, ref and kind: a retry books nothing), then the
// spool's derived columns refreshed (refreshDerived).
func record(ctx context.Context, tx pgx.Tx, spoolID string, ev spoolEvent, by Actor) error {
	if a := author(by); a != nil {
		if _, ok := ev.data["author"]; !ok {
			ev.data["author"] = a
		}
	}
	data, err := json.Marshal(ev.data)
	if err != nil {
		return err
	}
	// Before the insert, whose foreign key would take a KEY SHARE lock that the refresh's
	// FOR UPDATE then has to upgrade: two writers deadlock there.
	if _, err := tx.Exec(ctx, `SELECT 1 FROM filament_spools WHERE id = $1::uuid FOR UPDATE`, spoolID); err != nil {
		return err
	}
	var e ledgerEvent
	err = tx.QueryRow(ctx, `INSERT INTO filament_spool_events (spool_id, at, kind, source, grams_before, grams_after,
		ref_kind, ref_id, actor, data)
		VALUES ($1::uuid, greatest(least(coalesce($9::timestamptz, clock_timestamp()), clock_timestamp()),
			(SELECT max(at) + interval '1 microsecond' FROM filament_spool_events WHERE spool_id = $1::uuid)), $2, $3,
		(SELECT grams_left FROM filament_spools WHERE id = $1::uuid), $4, $5, $6, $7, $8::jsonb)
		ON CONFLICT (spool_id, ref_kind, ref_id, kind) WHERE ref_id IS NOT NULL DO NOTHING
		RETURNING `+eventColumns, spoolID, ev.kind, ev.source, ev.absolute, emptyNull(ev.ref.Kind), emptyNull(ev.ref.ID),
		emptyNull(ev.ref.Actor), string(data), ev.at).Scan(e.fields()...)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	return refreshDerived(ctx, tx, spoolID, e)
}

// -- the grams-left rule (ledger.py) ----------------------------------------------------

const eventColumns = `id::text, seq, at, kind, source, grams_after, delta_g, ref_kind, ref_id, data`

// ledgerEvent is the part of models.py SpoolEvent the grams-left rule reads.
type ledgerEvent struct {
	id                string
	seq               int64
	at                time.Time
	kind              string
	source            *string
	gramsAfter, delta *float64
	refKind, refID    *string
	data              map[string]any
}

func (e *ledgerEvent) fields() []any {
	return []any{&e.id, &e.seq, &e.at, &e.kind, &e.source, &e.gramsAfter, &e.delta, &e.refKind, &e.refID, &e.data}
}

// printRun and bbUsage are purchasing.go's.
const (
	printStarted  = "print_started"
	printEnded    = "print_ended"
	printEstimate = "print_estimate"
	printActual   = "print_actual"
)

var (
	absoluteSources = []string{"scale", "person", "bb", "ams_remain"}
	manualSources   = []string{"scale", "person"}
	deltaSources    = []string{printActual, printEstimate}
	usedKinds       = []string{printStarted, printEnded}
	bbRefs          = []string{"bb_spool", "bb_scale", "bb_dried", bbUsage}
)

func in(list []string, s *string) bool { return s != nil && slices.Contains(list, *s) }

// eventJob is ledger.py job_of (purchasing.go jobOf) of a ledger event.
func eventJob(e ledgerEvent) *string {
	if job, ok := jobOf(plateEvent{refKind: e.refKind, refID: e.refID, data: e.data}); ok {
		return &job
	}
	return nil
}

// reading is ledger.py reading: the grams an absolute reading gives, else nil.
func reading(e ledgerEvent, label *int64) *float64 {
	if !in(absoluteSources, e.source) {
		return nil
	}
	if e.gramsAfter != nil {
		return e.gramsAfter
	}
	if *e.source == "ams_remain" && label != nil {
		if pct, ok := e.data["remain_pct"].(float64); ok {
			v := pct * float64(*label) / 100
			return &v
		}
	}
	return nil
}

// isAnchor is ledger.py is_anchor.
func isAnchor(e ledgerEvent, locked bool, label *int64) bool {
	if reading(e, label) == nil {
		return false
	}
	printing, _ := e.data["printing"].(bool)
	return !(*e.source == "ams_remain" && (locked || printing))
}

// gramsLeft is ledger.py grams_left over basis: the anchor's reading less its deltas,
// never below zero; nil with no anchor.
func gramsLeft(events []ledgerEvent, locked bool, label *int64) *float64 {
	ordered := slices.Clone(events)
	rank := func(e ledgerEvent) int {
		if in(deltaSources, e.source) {
			return 0
		}
		return 1
	}
	slices.SortStableFunc(ordered, func(a, b ledgerEvent) int {
		if c := a.at.Compare(b.at); c != 0 {
			return c
		}
		if c := rank(a) - rank(b); c != 0 {
			return c
		}
		return int(a.seq - b.seq)
	})
	manual := -1
	for i, e := range ordered {
		if in(manualSources, e.source) && reading(e, label) != nil {
			manual = i
		}
	}
	anchor := -1
	for i, e := range ordered {
		if !isAnchor(e, locked, label) || (*e.source == "ams_remain" && i < manual) {
			continue
		}
		anchor = i
	}
	if anchor < 0 {
		return nil
	}
	// Rule 3: pairs, and SB's position of each paired plate (its newest end, else start).
	used := map[string]bool{}
	for _, e := range ordered {
		if e.refKind != nil && *e.refKind == bbUsage && e.kind == printEnded {
			if job := eventJob(e); job != nil {
				used[*job] = true
			}
		}
	}
	paired := map[string]bool{}
	for _, e := range ordered {
		if e.refKind != nil && *e.refKind == printRun && slices.Contains(usedKinds, e.kind) {
			if job := eventJob(e); job != nil && used[*job] {
				paired[*job] = true
			}
		}
	}
	ends, starts := map[string]int{}, map[string]int{}
	for i, e := range ordered {
		job := eventJob(e)
		if e.refKind != nil && *e.refKind == printRun && job != nil && paired[*job] {
			switch e.kind {
			case printEnded:
				ends[*job] = i
			case printStarted:
				starts[*job] = i
			}
		}
	}
	plate := starts
	for k, v := range ends {
		plate[k] = v
	}
	bbAnchor := in(bbRefs, ordered[anchor].refKind)
	type refPair struct{ kind, id string }
	ended := map[refPair]bool{}
	for _, e := range ordered {
		if e.kind == printEnded && e.refID != nil && *e.refID != "" {
			ended[refPair{deref(e.refKind), *e.refID}] = true
		}
	}
	value := *reading(ordered[anchor], label)
	for i, e := range ordered {
		job := eventJob(e)
		at, inPlate := 0, false
		if job != nil {
			at, inPlate = plate[*job]
		}
		if inPlate && e.refKind != nil && *e.refKind == printRun {
			continue
		}
		if inPlate && e.refKind != nil && *e.refKind == bbUsage {
			after := at > anchor
			if bbAnchor {
				after = i > anchor
			}
			if after && e.kind == printEnded && e.delta != nil {
				value += *e.delta
			}
			continue
		}
		if i <= anchor || !in(deltaSources, e.source) || e.delta == nil {
			continue
		}
		if *e.source == printEstimate && e.refID != nil && ended[refPair{deref(e.refKind), *e.refID}] {
			continue
		}
		value += *e.delta
	}
	value = math.Max(value, 0)
	return &value
}

// refreshDerived is ledger.py refresh_derived after the event ev: on top of the history (no
// later event, not a delta or a plate, no data.changes) it books only what ev sets;
// otherwise it walks the whole history.
func refreshDerived(ctx context.Context, tx pgx.Tx, spoolID string, ev ledgerEvent) error {
	var locked bool
	var label *int64
	err := tx.QueryRow(ctx, `SELECT s.weight_locked, coalesce(s.label_weight_g, t.label_weight_g)
		FROM filament_spools s LEFT JOIN filament_spool_types t ON t.id = s.type_id
		WHERE s.id = $1::uuid FOR UPDATE OF s`, spoolID).Scan(&locked, &label)
	if err != nil {
		return err
	}
	changes, _ := ev.data["changes"].(map[string]any)
	if !in(deltaSources, ev.source) && !slices.Contains(usedKinds, ev.kind) && len(changes) == 0 {
		var newest *time.Time
		if err := tx.QueryRow(ctx, `SELECT max(at) FROM filament_spool_events WHERE spool_id = $1::uuid AND id <> $2::uuid`,
			spoolID, ev.id).Scan(&newest); err != nil {
			return err
		}
		if newest == nil || !newest.After(ev.at) {
			return bookOnTop(ctx, tx, spoolID, ev, locked, label)
		}
	}
	events, err := collect(ctx, tx, func(r pgx.Row) (ledgerEvent, error) {
		var e ledgerEvent
		err := r.Scan(e.fields()...)
		return e, err
	}, `SELECT `+eventColumns+` FROM filament_spool_events WHERE spool_id = $1::uuid ORDER BY at, seq`, spoolID)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE filament_spools s SET grams_left = $2,
		last_weighed_g = w.grams_after, last_weighed_at = w.at, last_drift_g = (w.data->>'drift_g')::float8,
		last_dried_at = d.at, last_dried_temp_c = (d.data->>'temp_c')::numeric, last_dried_hours = (d.data->>'hours')::numeric,
		last_used_at = (SELECT at FROM filament_spool_events WHERE spool_id = s.id AND kind IN ('print_started', 'print_ended')
			ORDER BY at DESC, seq DESC LIMIT 1)
		FROM (SELECT 1) one
		LEFT JOIN LATERAL (SELECT grams_after, at, data FROM filament_spool_events WHERE spool_id = $1::uuid
			AND (kind = 'weighed' OR source = 'scale') AND grams_after IS NOT NULL ORDER BY at DESC, seq DESC LIMIT 1) w ON true
		LEFT JOIN LATERAL (SELECT at, data FROM filament_spool_events WHERE spool_id = $1::uuid AND kind = 'dried'
			ORDER BY at DESC, seq DESC LIMIT 1) d ON true
		WHERE s.id = $1::uuid`, spoolID, gramsLeft(events, locked, label))
	return err
}

// bookOnTop is ledger.py _book_on_top: the columns an event on top of the history sets.
func bookOnTop(ctx context.Context, tx pgx.Tx, spoolID string, ev ledgerEvent, locked bool, label *int64) error {
	if v := reading(ev, label); v != nil && isAnchor(ev, locked, label) {
		if _, err := tx.Exec(ctx, `UPDATE filament_spools SET grams_left = $2 WHERE id = $1::uuid`, spoolID, math.Max(*v, 0)); err != nil {
			return err
		}
	}
	if (ev.kind == "weighed" || deref(ev.source) == "scale") && ev.gramsAfter != nil {
		if _, err := tx.Exec(ctx, `UPDATE filament_spools SET last_weighed_g = $2, last_weighed_at = $3,
			last_drift_g = ($4::jsonb->>'drift_g')::float8 WHERE id = $1::uuid`, spoolID, *ev.gramsAfter, ev.at, ev.data); err != nil {
			return err
		}
	}
	if ev.kind == "dried" {
		if _, err := tx.Exec(ctx, `UPDATE filament_spools SET last_dried_at = $2, last_dried_temp_c = ($3::jsonb->>'temp_c')::numeric,
			last_dried_hours = ($3::jsonb->>'hours')::numeric WHERE id = $1::uuid`, spoolID, ev.at, ev.data); err != nil {
			return err
		}
	}
	return nil
}
