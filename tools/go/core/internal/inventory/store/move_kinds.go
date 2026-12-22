package store

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The kinds of stock move and the unit statuses are rows (#7925, migration
// 20261221T1825Z_stock_move_kinds.sql). A system kind is one the code writes; any other is
// recorded by RecordLotMove, RecordUnitMove or RecordInMove.

// MoveKindsMigration is the API's migration that makes the kinds rows and adds a move's
// details and replaces columns.
const MoveKindsMigration = "20261221T1825Z_stock_move_kinds"

const moveKindColumns = `id, label, effect, tracking, kind_ids, fields, unit_status, builtin, system, archived_at,
	created_at, updated_at`

var (
	slugText    = regexp.MustCompile(`^[a-z][a-z0-9_]{0,39}$`)
	trackings   = []string{"lot", "unit"}
	kindIDsMax  = 50
	stayInStock = []string{"in_stock", "in_service"}
)

func moveKindNotFound(id string) error {
	return &Refused{Status: 404, Code: "move_kind_not_found", Detail: "no move kind: " + id}
}

func moveKindRefused(code, detail string) error {
	return &Refused{Status: 409, Code: code, Detail: detail}
}

func scanMoveKind(row pgx.Row) (wire.MoveKind, error) {
	var k wire.MoveKind
	err := row.Scan(&k.ID, &k.Label, &k.Effect, &k.Tracking, &k.KindIDs, &k.Fields, &k.UnitStatus, &k.Builtin,
		&k.System, &k.ArchivedAt, &k.CreatedAt, &k.UpdatedAt)
	return k, err
}

func scanUnitStatus(row pgx.Row) (wire.UnitStatusKind, error) {
	var s wire.UnitStatusKind
	err := row.Scan(&s.ID, &s.Label, &s.Builtin)
	return s, err
}

// MoveKinds is GET /inventory/move-kinds: every kind (the archived ones with archived) in
// id order, and every unit status.
func MoveKinds(ctx context.Context, q Querier, archived bool) (wire.MoveKindList, error) {
	kinds, err := collect(ctx, q, scanMoveKind, `SELECT `+moveKindColumns+` FROM stock_move_kinds
		WHERE $1 OR archived_at IS NULL ORDER BY id`, archived)
	if err != nil {
		return wire.MoveKindList{}, err
	}
	statuses, err := collect(ctx, q, scanUnitStatus, `SELECT id, label, builtin FROM stock_unit_statuses ORDER BY id`)
	return wire.MoveKindList{Kinds: kinds, Statuses: statuses}, err
}

// ReadMoveKind is one kind, or move_kind_not_found.
func ReadMoveKind(ctx context.Context, q Querier, id string) (wire.MoveKind, error) {
	k, err := scanMoveKind(q.QueryRow(ctx, `SELECT `+moveKindColumns+` FROM stock_move_kinds WHERE id = $1`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.MoveKind{}, moveKindNotFound(id)
	}
	return k, err
}

// lockedMoveKind is the kind FOR UPDATE, or move_kind_not_found.
func lockedMoveKind(ctx context.Context, tx pgx.Tx, id string) (wire.MoveKind, error) {
	k, err := scanMoveKind(tx.QueryRow(ctx, `SELECT `+moveKindColumns+` FROM stock_move_kinds WHERE id = $1 FOR UPDATE`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.MoveKind{}, moveKindNotFound(id)
	}
	return k, err
}

func checkLabel(label string) error {
	if strings.TrimSpace(label) == "" {
		return badInput("a label is not blank")
	}
	return checkText("label", label, 100)
}

func checkTracking(tracking []string) error {
	if len(tracking) == 0 || len(tracking) > len(trackings) {
		return badInput("tracking is lot, unit or both")
	}
	seen := map[string]bool{}
	for _, t := range tracking {
		if !slices.Contains(trackings, t) || seen[t] {
			return badInput("tracking is lot, unit or both, each once, not %q", t)
		}
		seen[t] = true
	}
	return nil
}

// checkKindIDs refuses a list past kindIDsMax, a repeat, or an item kind that does not
// exist (404 kind_not_found).
func checkKindIDs(ctx context.Context, tx pgx.Tx, ids []string) error {
	if ids == nil {
		return nil
	}
	if len(ids) == 0 || len(ids) > kindIDsMax {
		return badInput("kind_ids names 1 to %d item kinds, or is null for every kind", kindIDsMax)
	}
	for i, id := range ids {
		if slices.Contains(ids[:i], id) {
			return badInput("kind_ids names each kind once: %s", id)
		}
		var found bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM item_kinds WHERE id = $1)`, id).Scan(&found); err != nil {
			return err
		}
		if !found {
			return notFound(id)
		}
	}
	return nil
}

// unitStatus makes sure the status id exists, made with label (else fallback) when it does
// not, and refuses a status a unit keeps in stock with. A label given for a status that
// exists renames it; a builtin status keeps its label (bad_input).
func unitStatus(ctx context.Context, tx pgx.Tx, id string, label *string, fallback string) error {
	if !slugText.MatchString(id) {
		return badInput("a unit status is a slug, ^[a-z][a-z0-9_]{0,39}$, not %q", id)
	}
	if slices.Contains(stayInStock, id) {
		return badInput("a unit that leaves stock cannot take the status %s", id)
	}
	if label == nil {
		_, err := tx.Exec(ctx, `INSERT INTO stock_unit_statuses (id, label) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
			id, fallback)
		return err
	}
	if err := checkLabel(*label); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `INSERT INTO stock_unit_statuses (id, label) VALUES ($1, $2)
		ON CONFLICT (id) DO UPDATE SET label = EXCLUDED.label WHERE NOT stock_unit_statuses.builtin`, id, *label)
	if err != nil {
		return err
	}
	if tag.RowsAffected() > 0 {
		return nil
	}
	// A built-in status: its own label sent again changes nothing.
	var stored string
	if err := tx.QueryRow(ctx, `SELECT label FROM stock_unit_statuses WHERE id = $1`, id).Scan(&stored); err != nil {
		return err
	}
	if stored == *label {
		return nil
	}
	return badInput("the unit status %s is built in; its label is not changed", id)
}

// noUnitStatus is the refusal of a unit status on a kind that tracks no units.
const noUnitStatus = "a kind that tracks no units gives no unit status"

// checkUnitStatus refuses an out kind that tracks units with no unit status, and a unit
// status on a kind that tracks no units or is an in kind.
func checkUnitStatus(effect string, tracking []string, status *string) error {
	if status != nil && !slices.Contains(tracking, "unit") {
		return badInput(noUnitStatus)
	}
	if effect == "out" && slices.Contains(tracking, "unit") && status == nil {
		return badInput("an out kind that tracks units names the unit_status a unit takes")
	}
	if effect == "in" && status != nil {
		return badInput("an in kind gives no unit status: its units are in stock")
	}
	return nil
}

// noJSON is whether a JSON value was left out or sent as null: either keeps the default.
func noJSON(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null"))
}

// CreateMoveKind is POST /inventory/move-kinds: a kind people record. Refusals: bad_input,
// bad_property_schema (fields), kind_not_found (kind_ids), move_kind_exists.
func CreateMoveKind(ctx context.Context, tx pgx.Tx, in wire.MoveKindInput) (wire.MoveKind, error) {
	if in.UnitStatusLabel != nil && in.UnitStatus == nil {
		return wire.MoveKind{}, badInput("unit_status_label labels the unit_status the kind names; name it too")
	}
	if !slugText.MatchString(in.ID) {
		return wire.MoveKind{}, badInput("a move kind's id is a slug, ^[a-z][a-z0-9_]{0,39}$, not %q", in.ID)
	}
	if err := checkLabel(in.Label); err != nil {
		return wire.MoveKind{}, err
	}
	if in.Effect != "in" && in.Effect != "out" {
		return wire.MoveKind{}, badInput("effect is in or out, not %q", in.Effect)
	}
	tracking := in.Tracking
	if tracking == nil {
		tracking = slices.Clone(trackings)
	}
	if err := checkTracking(tracking); err != nil {
		return wire.MoveKind{}, err
	}
	if err := checkUnitStatus(in.Effect, tracking, in.UnitStatus); err != nil {
		return wire.MoveKind{}, err
	}
	fields := in.Fields
	if noJSON(fields) {
		fields = json.RawMessage(`{"type": "object"}`)
	}
	if err := checkSchema(fields, nil); err != nil {
		return wire.MoveKind{}, err
	}
	if err := checkKindIDs(ctx, tx, in.KindIDs); err != nil {
		return wire.MoveKind{}, err
	}
	if in.UnitStatus != nil {
		if err := unitStatus(ctx, tx, *in.UnitStatus, in.UnitStatusLabel, in.Label); err != nil {
			return wire.MoveKind{}, err
		}
	}
	k, err := scanMoveKind(tx.QueryRow(ctx, `INSERT INTO stock_move_kinds (id, label, effect, tracking, kind_ids, fields,
		unit_status) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) ON CONFLICT (id) DO NOTHING RETURNING `+moveKindColumns,
		in.ID, in.Label, in.Effect, tracking, in.KindIDs, string(fields), in.UnitStatus))
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.MoveKind{}, moveKindRefused("move_kind_exists", "a move kind has that id: "+in.ID)
	}
	return k, err
}

// UpdateMoveKind is PATCH /inventory/move-kinds/{id}: what the patch names changes; a
// kind's effect never does. A system kind is 409 move_kind_system.
func UpdateMoveKind(ctx context.Context, tx pgx.Tx, id string, patch wire.MoveKindPatch) (wire.MoveKind, error) {
	k, err := lockedMoveKind(ctx, tx, id)
	if err != nil {
		return wire.MoveKind{}, err
	}
	if k.System {
		return wire.MoveKind{}, moveKindRefused("move_kind_system", "the code writes this kind of move; it is not edited: "+id)
	}
	if patch.Label != nil {
		if err := checkLabel(*patch.Label); err != nil {
			return wire.MoveKind{}, err
		}
		k.Label = *patch.Label
	}
	if patch.Tracking != nil {
		if err := checkTracking(patch.Tracking); err != nil {
			return wire.MoveKind{}, err
		}
		k.Tracking = patch.Tracking
	}
	if patch.KindIDs.Set {
		var ids []string
		if patch.KindIDs.Value != nil {
			ids = *patch.KindIDs.Value
		}
		if err := checkKindIDs(ctx, tx, ids); err != nil {
			return wire.MoveKind{}, err
		}
		k.KindIDs = ids
	}
	if !noJSON(patch.Fields) {
		if err := checkSchema(patch.Fields, nil); err != nil {
			return wire.MoveKind{}, err
		}
		k.Fields = patch.Fields
	}
	if patch.UnitStatusLabel != nil && patch.UnitStatus.Value == nil {
		return wire.MoveKind{}, badInput("unit_status_label labels the unit_status the patch names; name it too")
	}
	if patch.UnitStatus.Value != nil && !slices.Contains(k.Tracking, "unit") {
		return wire.MoveKind{}, badInput(noUnitStatus)
	}
	if patch.UnitStatus.Set {
		k.UnitStatus = patch.UnitStatus.Value
	}
	// A kind whose tracking no longer names units keeps no unit status.
	if !slices.Contains(k.Tracking, "unit") {
		k.UnitStatus = nil
	}
	effect := deref(k.Effect)
	if err := checkUnitStatus(effect, k.Tracking, k.UnitStatus); err != nil {
		return wire.MoveKind{}, err
	}
	if k.UnitStatus != nil && patch.UnitStatus.Value != nil {
		if err := unitStatus(ctx, tx, *k.UnitStatus, patch.UnitStatusLabel, k.Label); err != nil {
			return wire.MoveKind{}, err
		}
	}
	return scanMoveKind(tx.QueryRow(ctx, `UPDATE stock_move_kinds SET label = $2, tracking = $3, kind_ids = $4,
		fields = $5::jsonb, unit_status = $6, updated_at = clock_timestamp() WHERE id = $1 RETURNING `+moveKindColumns,
		id, k.Label, k.Tracking, k.KindIDs, string(k.Fields), k.UnitStatus))
}

// ArchiveMoveKind is POST /inventory/move-kinds/{id}/archive (archive) or /restore: an
// archived kind keeps its moves and takes no new one. A system kind is 409
// move_kind_system. An archive of an archived kind, or a restore of a live one, changes
// nothing.
func ArchiveMoveKind(ctx context.Context, tx pgx.Tx, id string, archive bool) (wire.MoveKind, error) {
	k, err := lockedMoveKind(ctx, tx, id)
	if err != nil {
		return wire.MoveKind{}, err
	}
	if k.System {
		return wire.MoveKind{}, moveKindRefused("move_kind_system", "the code writes this kind of move; it is not archived: "+id)
	}
	if (k.ArchivedAt != nil) == archive {
		return k, nil
	}
	return scanMoveKind(tx.QueryRow(ctx, `UPDATE stock_move_kinds SET archived_at = CASE WHEN $2 THEN clock_timestamp() END,
		updated_at = clock_timestamp() WHERE id = $1 RETURNING `+moveKindColumns, id, archive))
}

// recordable is the kind named, refused unless people may record it on stock that is
// counted in counting, of an item whose kind path is path: move_kind_not_found,
// move_kind_archived, move_kind_system, wrong_effect (an in kind on an out route, or the
// reverse), move_kind_not_applicable (tracking or the item kinds).
func recordable(ctx context.Context, tx pgx.Tx, id, effect, counting string, path []string) (wire.MoveKind, error) {
	if !slugText.MatchString(id) {
		return wire.MoveKind{}, moveKindNotFound(id)
	}
	k, err := scanMoveKind(tx.QueryRow(ctx, `SELECT `+moveKindColumns+` FROM stock_move_kinds WHERE id = $1 FOR SHARE`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.MoveKind{}, moveKindNotFound(id)
	}
	switch {
	case err != nil:
		return wire.MoveKind{}, err
	case k.System:
		return wire.MoveKind{}, moveKindRefused("move_kind_system", "the code writes this kind of move; it is not recorded by hand: "+id)
	case k.ArchivedAt != nil:
		return wire.MoveKind{}, moveKindRefused("move_kind_archived", "the move kind is archived: "+id)
	case deref(k.Effect) != effect:
		return wire.MoveKind{}, moveKindRefused("wrong_effect", "the move kind "+id+" is an "+deref(k.Effect)+
			" move; this route records "+effect+" moves")
	case !slices.Contains(k.Tracking, counting):
		return wire.MoveKind{}, moveKindRefused("move_kind_not_applicable", "the move kind "+id+" is not recorded on stock counted in "+counting+"s")
	case k.KindIDs != nil && !slices.ContainsFunc(path, func(p string) bool { return slices.Contains(k.KindIDs, p) }):
		return wire.MoveKind{}, moveKindRefused("move_kind_not_applicable", "the move kind "+id+" is not recorded on items of this kind")
	}
	return k, nil
}

// moveDetails checks a move's details against its kind's fields: an object of the keys the
// fields define, each value fitting its key (a format uuid key a uuid), the required ones present. Anything else is
// 422 bad_move_details. It answers the details as they are stored.
func moveDetails(k wire.MoveKind, raw json.RawMessage) (json.RawMessage, error) {
	refuse := func(detail string) error {
		return &Refused{Status: 422, Code: "bad_move_details", Detail: detail}
	}
	values := map[string]any{}
	if len(raw) > 0 && string(raw) != "null" {
		v, err := decodeJSON(raw)
		obj, ok := v.(map[string]any)
		if err != nil || !ok {
			return nil, refuse("details is a JSON object")
		}
		values = obj
	}
	schema, err := decodeJSON(k.Fields)
	if err != nil {
		return nil, err
	}
	top, _ := schema.(map[string]any)
	props, _ := top["properties"].(map[string]any)
	subs := map[string]map[string]any{}
	for key, p := range props {
		if sub, ok := p.(map[string]any); ok {
			subs[key] = sub
		}
	}
	for _, key := range sortedKeys(values) {
		if _, known := subs[key]; !known {
			return nil, refuse("the move kind " + k.ID + " has no field " + key)
		}
	}
	var required []string
	if list, ok := top["required"].([]any); ok {
		for _, r := range list {
			if s, ok := r.(string); ok {
				required = append(required, s)
			}
		}
	}
	missing, invalid := completenessOf(subs, required, values)
	if len(missing) > 0 {
		return nil, refuse("the move kind " + k.ID + " needs " + strings.Join(missing, ", "))
	}
	if len(invalid) > 0 {
		return nil, refuse("the field " + invalid[0].Key + " " + invalid[0].Reason)
	}
	// The property checks read format as an annotation; a move's detail checks a uuid.
	for _, key := range sortedKeys(values) {
		if s, ok := values[key].(string); ok && subs[key]["format"] == "uuid" && !uuidText.MatchString(s) {
			return nil, refuse("the field " + key + " is a uuid")
		}
	}
	for key, v := range values {
		if v == nil {
			delete(values, key)
		}
	}
	return json.Marshal(values)
}

// checkMoveAt refuses an at more than ReceivedAhead after now, or before the stock's last
// move (column lot_id or unit_id): the moves would read out of order.
func checkMoveAt(ctx context.Context, tx pgx.Tx, column, id string, at *time.Time) error {
	if at == nil {
		return nil
	}
	if at.After(time.Now().Add(ReceivedAhead)) {
		return badInput("at is in the future: %s", at.UTC().Format(time.RFC3339))
	}
	var last *time.Time
	if err := tx.QueryRow(ctx, `SELECT max(at) FROM stock_moves WHERE `+column+` = $1::uuid`, id).Scan(&last); err != nil {
		return err
	}
	if last != nil && at.Before(*last) {
		return badInput("at is before this stock's last move (%s)", last.UTC().Format(time.RFC3339))
	}
	return nil
}

func checkMoveText(note string) error { return checkText("note", note, 4000) }

// RecordLotMove is POST /inventory/lots/{lot_id}/moves: an out move of a configured kind
// that takes qty of the lot (all it has on hand when absent) at the lot's cost, dated at
// (now when absent). Refusals: lot_not_found, lot_empty, bad_quantity (qty past the lot's
// on hand too), bad_input, bad_move_details, recordable's, and for an item not counted in
// lots wrong_counting or step_not_applicable.
func RecordLotMove(ctx context.Context, tx pgx.Tx, lotID string, in wire.MoveOut, by json.RawMessage) (wire.MoveOutResult, error) {
	if err := checkMoveText(in.Note); err != nil {
		return wire.MoveOutResult{}, err
	}
	l, item, err := lockLot(ctx, tx, lotID)
	if err != nil {
		return wire.MoveOutResult{}, err
	}
	k, err := recordable(ctx, tx, in.Kind, "out", "lot", item.KindPath)
	if err != nil {
		return wire.MoveOutResult{}, err
	}
	details, err := moveDetails(k, in.Details)
	if err != nil {
		return wire.MoveOutResult{}, err
	}
	if l.OnHand.Sign() <= 0 {
		return wire.MoveOutResult{}, lotEmpty(lotID)
	}
	qty := l.OnHand
	if in.Qty != nil {
		if qty, err = decimal(*in.Qty); err != nil {
			return wire.MoveOutResult{}, err
		}
	}
	if err := positive(item.UOM, qty); err != nil {
		return wire.MoveOutResult{}, err
	}
	if qty.Cmp(l.OnHand) > 0 {
		return wire.MoveOutResult{}, badQuantity(text(qty) + " is more than the lot has on hand, " + text(l.OnHand))
	}
	if err := checkMoveAt(ctx, tx, "lot_id", l.ID, in.At); err != nil {
		return wire.MoveOutResult{}, err
	}
	m, err := (move{Item: l.ItemID, Lot: &l.ID, Kind: k.ID, Qty: new(big.Rat).Neg(qty), Cost: l.Cost, Unknown: l.Unknown,
		Reason: in.Note, At: in.At, By: by, Details: details}).write(ctx, tx)
	if err != nil {
		return wire.MoveOutResult{}, err
	}
	after, _, err := Lot(ctx, tx, l.ID)
	return wire.MoveOutResult{Lot: &after, Move: m}, err
}

// RecordUnitMove is POST /inventory/units/{unit_id}/moves: an out move of a configured
// kind that takes the unit (in stock) out of stock, -1 at its cost, and gives it the kind's
// unit status. Refusals: unit_not_found, unit_not_in_stock, unit_installed, bad_input
// (qty given), bad_move_details, recordable's, and for an item not counted in units
// wrong_counting or step_not_applicable.
func RecordUnitMove(ctx context.Context, tx pgx.Tx, unitID string, in wire.MoveOut, by json.RawMessage) (wire.MoveOutResult, error) {
	if in.Qty != nil {
		return wire.MoveOutResult{}, badInput("a unit's move takes no qty: it moves the one unit")
	}
	if err := checkMoveText(in.Note); err != nil {
		return wire.MoveOutResult{}, err
	}
	if err := lockUnit(ctx, tx, unitID); err != nil {
		return wire.MoveOutResult{}, err
	}
	var itemID, status, costText string
	var installed *string
	var unknown bool
	if err := tx.QueryRow(ctx, `SELECT item_id::text, status, installed_in_unit_id::text, cost_minor::text, cost_unknown
		FROM stock_units WHERE id = $1::uuid`, unitID).Scan(&itemID, &status, &installed, &costText, &unknown); err != nil {
		return wire.MoveOutResult{}, err
	}
	sub, err := Lock(ctx, tx, Target{Item: itemID}, false)
	if err != nil {
		return wire.MoveOutResult{}, err
	}
	k, err := recordable(ctx, tx, in.Kind, "out", "unit", sub.Item.KindPath)
	if err != nil {
		return wire.MoveOutResult{}, err
	}
	details, err := moveDetails(k, in.Details)
	if err != nil {
		return wire.MoveOutResult{}, err
	}
	if installed != nil {
		return wire.MoveOutResult{}, unitInstalled(unitID)
	}
	if status != "in_stock" {
		return wire.MoveOutResult{}, &Refused{Status: 409, Code: "unit_not_in_stock",
			Detail: "the unit is " + status + ", not in stock: " + unitID}
	}
	if err := checkMoveAt(ctx, tx, "unit_id", unitID, in.At); err != nil {
		return wire.MoveOutResult{}, err
	}
	ready, err := moveStatusReady(ctx, tx)
	if err != nil {
		return wire.MoveOutResult{}, err
	}
	out := move{Item: itemID, Unit: &unitID, Kind: k.ID, Qty: big.NewRat(-1, 1), Cost: numeric(costText),
		Unknown: unknown, Reason: in.Note, At: in.At, By: by, Details: details}
	if ready {
		out.UnitStatus = k.UnitStatus
	}
	m, err := out.write(ctx, tx)
	if err != nil {
		return wire.MoveOutResult{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE stock_units SET status = $1 WHERE id = $2::uuid`, k.UnitStatus, unitID); err != nil {
		return wire.MoveOutResult{}, err
	}
	u, _, err := Unit(ctx, tx, unitID)
	return wire.MoveOutResult{Unit: &u, Move: m}, err
}

// replacedLot is what an in move takes from the lot it replaces.
type replacedLot struct {
	cost     *big.Rat
	unknown  bool
	currency *string
	foreign  *string
	place    *string
}

// RecordInMove is POST /inventory/items/{item_id}/moves: an in move of a configured kind
// that brings new stock in, dated at (now when absent). An item counted in lots gets a new
// lot of qty (origin move); one counted in units gets count new units (origin move), or one
// per replaced unit. Stock it replaces (replaces_lot_id, replaces_unit_ids: the item's
// own) gives its cost and place, so a like-for-like swap keeps the stock's value; else
// unit_cost_minor, in the shop currency, or a cost unknown. Only stock that left with an out
// move of a configured kind is replaced, and only once: 409 not_replaceable (more of the lot
// than left and is not replaced yet, or a unit whose newest move out is not of a configured
// kind, that is in stock again, or that its status set sold, retired or scrapped since) or already_replaced (a unit replaced since it last left; a
// replace dated before that is bad_input). Other refusals: item_not_found, lot_not_found, unit_not_found, location_not_found,
// bad_quantity, bad_input, bad_move_details and recordable's.
func RecordInMove(ctx context.Context, tx pgx.Tx, itemID string, in wire.MoveIn, by json.RawMessage) (wire.MoveInResult, error) {
	if err := checkMoveText(in.Note); err != nil {
		return wire.MoveInResult{}, err
	}
	if err := checkUUID("location_id", in.LocationID); err != nil {
		return wire.MoveInResult{}, err
	}
	if err := receivedNotFuture(in.At); err != nil {
		return wire.MoveInResult{}, err
	}
	if !uuidText.MatchString(itemID) {
		return wire.MoveInResult{}, itemNotFound(itemID)
	}
	sub, err := Lock(ctx, tx, Target{Item: itemID}, true)
	if err != nil {
		return wire.MoveInResult{}, err
	}
	counting := deref(sub.Item.Class.Counting)
	if counting != "lot" && counting != "unit" {
		return wire.MoveInResult{}, &Refused{Status: 409, Code: "step_not_applicable",
			Detail: "the item is not counted in lots or units: " + sub.Item.ID}
	}
	k, err := recordable(ctx, tx, in.Kind, "in", counting, sub.Item.KindPath)
	if err != nil {
		return wire.MoveInResult{}, err
	}
	details, err := moveDetails(k, in.Details)
	if err != nil {
		return wire.MoveInResult{}, err
	}
	var given *big.Rat
	if in.UnitCostMinor != nil {
		if given, err = cost(*in.UnitCostMinor); err != nil {
			return wire.MoveInResult{}, err
		}
	}
	if counting == "lot" {
		return inLot(ctx, tx, sub.Item, k, in, given, details, by)
	}
	return inUnits(ctx, tx, sub.Item, k, in, given, details, by)
}

// replaceableQty is how much of lot $1 an in move may still replace: what left it with out
// moves of a configured kind, less what in moves replaced. A move that a reversal names
// counts for neither.
const replaceableQty = `SELECT (coalesce(sum(-m.qty) FILTER (WHERE m.lot_id = $1::uuid AND k.effect = 'out'
	AND NOT k.system), 0) - coalesce(sum(m.qty) FILTER (WHERE m.replaces_lot_id = $1::uuid), 0))::text
	FROM stock_moves m JOIN stock_move_kinds k ON k.id = m.kind
	WHERE (m.lot_id = $1::uuid OR m.replaces_lot_id = $1::uuid)
	AND NOT EXISTS (SELECT 1 FROM stock_moves r WHERE r.reverses_move_id = m.id)`

// MoveStatusMigration is the API's migration that adds stock_moves.unit_status, the status a
// unit's out move of a configured kind gave the unit. Until the API has applied it, core writes
// no status on the move (RecordUnitMove) and the replace check reads none (unitReplaceable).
const MoveStatusMigration = "20261222T1123Z_stock_move_unit_status"

// moveStatusReady says whether the API's ledger lists MoveStatusMigration.
func moveStatusReady(ctx context.Context, q Querier) (bool, error) {
	var applied bool
	err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM scadbuddy_migrations WHERE id = $1)`, MoveStatusMigration).
		Scan(&applied)
	return applied, err
}

// unitReplaceable judges unit $1 by its newest move (by at, then id), a reversal and the
// move it names left out: whether that move took the unit out with a configured kind, the
// status the move gave the unit (none for a move made before the move kept it, or before
// MoveStatusMigration: replaceQuery reads NULL then), the status its kind gives now, when it
// was made, whether an in move replaced the unit since, and
// whether the replace's date $2 (now when it has none) is before that move. A status change
// in or out of stock writes a move dated now (SetUnitStatus), so a unit set back in stock, or
// that left again by a system kind, has a newer move than the configured one it first left
// with. A change between two statuses out of stock writes none.
const unitReplaceable = `WITH last AS (
	SELECT m.at, m.qty < 0 AND k.effect = 'out' AND NOT k.system AS configured,
		MOVE_STATUS AS move_status, k.unit_status
	FROM stock_moves m JOIN stock_move_kinds k ON k.id = m.kind
	WHERE m.unit_id = $1::uuid AND m.reverses_move_id IS NULL
	AND NOT EXISTS (SELECT 1 FROM stock_moves r WHERE r.reverses_move_id = m.id)
	ORDER BY m.at DESC, m.id DESC LIMIT 1)
	SELECT coalesce((SELECT configured FROM last), false), (SELECT move_status FROM last), (SELECT unit_status FROM last),
	coalesce((SELECT coalesce($2::timestamptz, clock_timestamp()) < at FROM last), false),
	EXISTS (SELECT 1 FROM stock_moves m, last WHERE m.replaces_unit_id = $1::uuid AND m.at >= last.at
		AND NOT EXISTS (SELECT 1 FROM stock_moves r WHERE r.reverses_move_id = m.id))`

// replaceQuery is unitReplaceable, reading the move's status only once the column exists.
func replaceQuery(ready bool) string {
	if ready {
		return strings.Replace(unitReplaceable, "MOVE_STATUS", "m.unit_status", 1)
	}
	return strings.Replace(unitReplaceable, "MOVE_STATUS", "NULL::text", 1)
}

func inLot(ctx context.Context, tx pgx.Tx, item wire.Item, k wire.MoveKind, in wire.MoveIn, given *big.Rat,
	details json.RawMessage, by json.RawMessage) (wire.MoveInResult, error) {
	if in.Count != nil || in.ReplacesUnitIDs != nil {
		return wire.MoveInResult{}, badInput("an item counted in lots takes qty and replaces_lot_id, not count or replaces_unit_ids")
	}
	if in.Qty == nil {
		return wire.MoveInResult{}, badInput("an in move of a lot item needs qty")
	}
	qty, err := decimal(*in.Qty)
	if err != nil {
		return wire.MoveInResult{}, err
	}
	if err := positive(item.UOM, qty); err != nil {
		return wire.MoveInResult{}, err
	}
	from := replacedLot{cost: new(big.Rat), unknown: true}
	if err := openLock(ctx, tx, item.ID); err != nil {
		return wire.MoveInResult{}, err
	}
	if in.ReplacesLotID != nil {
		id := strings.ToLower(*in.ReplacesLotID)
		if !uuidText.MatchString(id) {
			return wire.MoveInResult{}, lotNotFound(id)
		}
		var owner, costText string
		err := tx.QueryRow(ctx, `SELECT item_id::text, unit_cost_minor::text, cost_unknown, cost_currency,
			foreign_unit_cost_minor::text, location_id::text FROM stock_lots WHERE id = $1::uuid FOR UPDATE`,
			id).Scan(&owner, &costText, &from.unknown, &from.currency, &from.foreign, &from.place)
		if errors.Is(err, pgx.ErrNoRows) {
			return wire.MoveInResult{}, lotNotFound(id)
		}
		if err != nil {
			return wire.MoveInResult{}, err
		}
		if owner != item.ID {
			return wire.MoveInResult{}, badInput("the lot replaced is another item's: %s", id)
		}
		var leftText string
		if err := tx.QueryRow(ctx, replaceableQty, id).Scan(&leftText); err != nil {
			return wire.MoveInResult{}, err
		}
		if left := numeric(leftText); qty.Cmp(left) > 0 {
			return wire.MoveInResult{}, moveKindRefused("not_replaceable", fmt.Sprintf(
				"%s of the lot left with a move of a configured kind and is not replaced yet, less than %s: %s",
				text(left), text(qty), id))
		}
		from.cost = numeric(costText)
		in.ReplacesLotID = &id
	}
	if given != nil {
		from = replacedLot{cost: given, place: from.place}
	}
	place := in.LocationID
	if place == nil {
		place = from.place
	}
	var id string
	var at time.Time
	err = tx.QueryRow(ctx, `INSERT INTO stock_lots (item_id, location_id, received_qty, on_hand, unit_cost_minor,
		cost_unknown, cost_currency, foreign_unit_cost_minor, origin, note, received_at, created_by)
		VALUES ($1::uuid, $2::uuid, $3::numeric, 0, $4::numeric, $5, $6, $7::numeric, 'move', $8,
		coalesce($9::timestamptz, clock_timestamp()), $10::jsonb) RETURNING id::text, received_at`,
		item.ID, place, arg(qty), arg(from.cost), from.unknown, from.currency, from.foreign, in.Note, in.At,
		string(by)).Scan(&id, &at)
	if isCode(err, "23503") {
		return wire.MoveInResult{}, locationNotFound(deref(place))
	}
	if err != nil {
		return wire.MoveInResult{}, err
	}
	m, err := (move{Item: item.ID, Lot: &id, Kind: k.ID, Qty: qty, Cost: from.cost, Unknown: from.unknown,
		Reason: in.Note, At: &at, By: by, Details: details, ReplacesLot: in.ReplacesLotID}).write(ctx, tx)
	if err != nil {
		return wire.MoveInResult{}, err
	}
	l, _, err := Lot(ctx, tx, id)
	return wire.MoveInResult{Lot: &l, Units: []wire.Unit{}, Moves: []wire.Move{m}}, err
}

// replacedUnit is what a new unit takes from the unit it replaces.
type replacedUnit struct {
	id      *string
	name    string
	cost    *big.Rat
	unknown bool
	place   *string
}

func inUnits(ctx context.Context, tx pgx.Tx, item wire.Item, k wire.MoveKind, in wire.MoveIn, given *big.Rat,
	details json.RawMessage, by json.RawMessage) (wire.MoveInResult, error) {
	if in.Qty != nil || in.ReplacesLotID != nil {
		return wire.MoveInResult{}, badInput("an item counted in units takes count or replaces_unit_ids, not qty or replaces_lot_id")
	}
	var news []replacedUnit
	switch {
	case in.ReplacesUnitIDs != nil:
		if in.Count != nil {
			return wire.MoveInResult{}, badInput("count or replaces_unit_ids, not both: a unit comes in for each one replaced")
		}
		if len(in.ReplacesUnitIDs) == 0 || len(in.ReplacesUnitIDs) > 100 {
			return wire.MoveInResult{}, badInput("replaces_unit_ids names 1 to 100 units")
		}
		seen := make([]string, 0, len(in.ReplacesUnitIDs))
		for _, raw := range in.ReplacesUnitIDs {
			id := strings.ToLower(raw)
			if !uuidText.MatchString(id) {
				return wire.MoveInResult{}, unitNotFound(raw)
			}
			if slices.Contains(seen, id) {
				return wire.MoveInResult{}, badInput("replaces_unit_ids names each unit once: %s", id)
			}
			seen = append(seen, id)
		}
		// The units are locked in id order, so two replaces that name them in other orders
		// wait for each other and do not deadlock.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM stock_units WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
			slices.Sorted(slices.Values(seen))); err != nil {
			return wire.MoveInResult{}, err
		}
		ready, err := moveStatusReady(ctx, tx)
		if err != nil {
			return wire.MoveInResult{}, err
		}
		for _, id := range seen {
			r := replacedUnit{id: &id}
			var owner, costText, status string
			err := tx.QueryRow(ctx, `SELECT item_id::text, name, cost_minor::text, cost_unknown, location_id::text, status
				FROM stock_units WHERE id = $1::uuid FOR UPDATE`, id).Scan(&owner, &r.name, &costText, &r.unknown, &r.place,
				&status)
			if errors.Is(err, pgx.ErrNoRows) {
				return wire.MoveInResult{}, unitNotFound(id)
			}
			if err != nil {
				return wire.MoveInResult{}, err
			}
			if owner != item.ID {
				return wire.MoveInResult{}, badInput("the unit replaced is another item's: %s", id)
			}
			var left, early, replaced bool
			var moveGave, kindGives *string
			if err := tx.QueryRow(ctx, replaceQuery(ready), id, in.At).Scan(&left, &moveGave, &kindGives, &early,
				&replaced); err != nil {
				return wire.MoveInResult{}, err
			}
			if slices.Contains(stayInStock, status) {
				return wire.MoveInResult{}, moveKindRefused("not_replaceable", "the unit is in stock again: "+id)
			}
			if !left {
				return wire.MoveInResult{}, moveKindRefused("not_replaceable",
					"the unit's last move out was not of a configured kind: "+id)
			}
			// Set another status after it left, with no move: its newest move is still the
			// configured one, but the unit has gone on. A move that kept no status is judged by
			// its kind's status now: a status that is not built in came from the move, so it
			// passes even when the kind gives another since.
			changed := moveGave != nil && status != *moveGave
			if moveGave == nil {
				changed = slices.Contains(unitStatuses, status) && (kindGives == nil || status != *kindGives)
			}
			if changed {
				return wire.MoveInResult{}, moveKindRefused("not_replaceable",
					fmt.Sprintf("the unit was set %s after it left: %s", status, id))
			}
			if replaced {
				return wire.MoveInResult{}, moveKindRefused("already_replaced", "a move replaced the unit since it left: "+id)
			}
			// Dated before the unit left (a move out may be dated ahead), the replace would not count as
			// made since, and the unit could be replaced again.
			if early {
				return wire.MoveInResult{}, badInput("a replacement is dated before the unit it replaces left: %s", id)
			}
			r.cost = numeric(costText)
			news = append(news, r)
		}
	default:
		count := 1
		if in.Count != nil {
			count = *in.Count
		}
		if count < 1 || count > 100 {
			return wire.MoveInResult{}, badInput("count is 1 to 100, not %d", count)
		}
		for range count {
			news = append(news, replacedUnit{cost: new(big.Rat), unknown: true})
		}
	}
	out := wire.MoveInResult{Units: []wire.Unit{}, Moves: []wire.Move{}}
	for _, r := range news {
		if given != nil {
			r.cost, r.unknown = given, false
		}
		place := in.LocationID
		if place == nil {
			place = r.place
		}
		var id string
		var at time.Time
		err := tx.QueryRow(ctx, `INSERT INTO stock_units (item_id, name, location_id, cost_minor, cost_unknown, origin,
			created_by, received_at) VALUES ($1::uuid, $2, $3::uuid, $4::numeric, $5, 'move', $6::jsonb,
			coalesce($7::timestamptz, clock_timestamp())) RETURNING id::text, received_at`,
			item.ID, r.name, place, arg(r.cost), r.unknown, string(by), in.At).Scan(&id, &at)
		if isCode(err, "23503") {
			return wire.MoveInResult{}, locationNotFound(deref(place))
		}
		if err != nil {
			return wire.MoveInResult{}, err
		}
		m, err := (move{Item: item.ID, Unit: &id, Kind: k.ID, Qty: big.NewRat(1, 1), Cost: r.cost, Unknown: r.unknown,
			Reason: in.Note, At: &at, By: by, Details: details, ReplacesUnit: r.id}).write(ctx, tx)
		if err != nil {
			return wire.MoveInResult{}, err
		}
		out.Moves = append(out.Moves, m)
		u, _, err := Unit(ctx, tx, id)
		if err != nil {
			return wire.MoveInResult{}, err
		}
		out.Units = append(out.Units, u)
	}
	return out, nil
}
