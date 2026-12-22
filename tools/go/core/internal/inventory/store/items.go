package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/handlers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/model"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// Items (design §4.2; phase 2 inventory/items.py): the catalog entry of a thing, of one
// kind. A save resolves the item's steps over its kind's (Resolve: the class must be
// complete); its attributes are its entity properties (item:<id>). A create or save writes
// its property patch and is refused when the item is not complete after it (R-K1-33); the
// other writes (an archive, a restore, a stock step) are not checked, and a read marks
// what an item lacks.

// editable is phase 2's _EDITABLE: the fields an import owns until a person changes them.
var editable = []string{"name", "manufacturer", "compatible_with", "low_stock", "life_hours", "life_months", "saleable", "note"}

var uuidText = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// Items is the item store.
type Items struct {
	Cat Catalog
}

// ItemFilter is phase 2's list filters. Kind takes its descendants too unless Descendants
// is false; Q matches the name, the manufacturer or a property value, in any case; Low only
// items at or below their low_stock; Compatible those related to the model kind of that
// code (by its name or the §8 id rule); Archived the archived ones too; HasOffer, when set,
// those with (true) or without (false) an unarchived offer; CostUnknown, when set, those
// whose stock has (true) or has not (false) an unknown cost. After, an item's id, starts the
// list after that item (#10911); an id no item has is 409 cursor_stale. Limit is 1 to 5000;
// 0 is 1000.
type ItemFilter struct {
	Kind        string
	Descendants *bool
	Q           string
	Low         bool
	Archived    bool
	Compatible  string
	HasOffer    *bool
	CostUnknown *bool
	After       string
	Limit       int
}

func cursorStale(id string) error {
	return &Refused{Status: 409, Code: "cursor_stale", Detail: "no item to list after: " + id}
}

func itemNotFound(id string) error {
	return &Refused{Status: 404, Code: "item_not_found", Detail: fmt.Sprintf("no item: %s", id)}
}

func itemExists(name string) error {
	return &Refused{Status: 409, Code: "item_exists",
		Detail: "an unarchived item of the kind has that name in any case, or that import ref: " + name}
}

// itemsBase is phase 2's _ITEMS: every item with its kind's figures, its stock and its
// unarchived offers' count (R-P2-37). A lot counts at its on_hand, its value and unknown
// cost only while it holds stock; a unit counts while in_stock.
const itemsBase = `
SELECT i.id, i.number, i.kind_id, k.tracking, k.uom, i.name, i.manufacturer, i.low_stock, i.saleable,
    coalesce(i.saleable, k.saleable) AS effective_saleable, i.source, i.source_ref,
    i.edited_fields, i.note, i.archived_at, i.steps, i.shopping_auto_add,
    CASE k.tracking WHEN 'lot' THEN l.on_hand WHEN 'unit' THEN u.on_hand ELSE 0 END AS on_hand,
    CASE k.tracking WHEN 'lot' THEN l.value WHEN 'unit' THEN u.value ELSE 0 END AS stock_value_minor,
    CASE k.tracking WHEN 'lot' THEN l.unknown WHEN 'unit' THEN u.unknown ELSE false END AS cost_unknown,
    o.offer_count
FROM items i
JOIN item_kinds k ON k.id = i.kind_id
CROSS JOIN LATERAL (
    SELECT coalesce(sum(on_hand), 0) AS on_hand,
        coalesce(sum(on_hand * unit_cost_minor) FILTER (WHERE on_hand > 0), 0) AS value,
        coalesce(bool_or(cost_unknown) FILTER (WHERE on_hand > 0), false) AS unknown
    FROM stock_lots WHERE item_id = i.id
) l
CROSS JOIN LATERAL (
    SELECT count(*) AS on_hand, coalesce(sum(cost_minor), 0) AS value,
        coalesce(bool_or(cost_unknown), false) AS unknown
    FROM stock_units WHERE item_id = i.id AND status = 'in_stock'
) u
CROSS JOIN LATERAL (
    SELECT count(*) AS offer_count FROM supplier_offers
    WHERE item_id = i.id AND archived_at IS NULL
) o`

// itemColumns are an item as the wire reads it: decimals as plain text (trim_scale, as
// Python's format(value.normalize(), "f")), life_hours and life_months from the item's own
// steps.life (R-K1-6), and low (never for a kind that is not counted).
const itemColumns = `s.id::text, s.number, s.kind_id, s.tracking, s.uom, s.name, s.manufacturer,
    trim_scale(s.low_stock)::text, s.saleable, s.effective_saleable, s.source, s.source_ref,
    s.edited_fields, s.note, s.archived_at, s.steps, trim_scale(s.on_hand)::text,
    trim_scale(s.stock_value_minor)::text, s.cost_unknown, s.offer_count,
    CASE WHEN jsonb_typeof(s.steps #> '{life,params,hours}') = 'number'
        THEN trim_scale((s.steps #>> '{life,params,hours}')::numeric)::text END,
    CASE WHEN jsonb_typeof(s.steps #> '{life,params,months}') = 'number'
        THEN (s.steps #>> '{life,params,months}')::numeric::bigint END,
    s.shopping_auto_add, ` + lowSQL

// lowSQL is phase 2's _LOW: low_stock > 0 and on_hand <= low_stock, for a counted kind.
const lowSQL = `(s.tracking IN ('lot', 'unit') AND s.low_stock > 0 AND s.on_hand <= s.low_stock)`

func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// List is items by name, up to f.Limit, and how many items the filters select, After aside.
// The total and the page agree only when q is a transaction at REPEATABLE READ or above.
func (s *Items) List(ctx context.Context, q Querier, f ItemFilter) ([]wire.Item, int, error) {
	if f.Limit == 0 {
		f.Limit = 1000
	}
	if f.Limit < 1 || f.Limit > 5000 {
		return nil, 0, &Refused{Status: 422, Code: "bad_limit", Detail: fmt.Sprintf("a limit is 1 to 5000, not %d", f.Limit)}
	}
	var where []string
	var args []any
	arg := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	if !f.Archived {
		where = append(where, "s.archived_at IS NULL")
	}
	if f.Kind != "" {
		if f.Descendants == nil || *f.Descendants {
			where = append(where, "s.kind_id IN (WITH RECURSIVE down (id, depth) AS ("+
				" SELECT id, 0 FROM item_kinds WHERE id = "+arg(f.Kind)+" UNION ALL"+
				" SELECT k.id, down.depth + 1 FROM item_kinds k"+
				" JOIN down ON k.parent_id = down.id WHERE down.depth < 100) SELECT id FROM down)")
		} else {
			where = append(where, "s.kind_id = "+arg(f.Kind))
		}
	}
	if f.Q != "" {
		like := arg("%" + escapeLike(f.Q) + "%")
		where = append(where, "(s.name ILIKE "+like+" OR s.manufacturer ILIKE "+like+" OR EXISTS (SELECT 1"+
			" FROM entity_properties p JOIN entities e ON e.id = p.entity_id"+
			" WHERE e.kind = 'item' AND e.ref = s.id::text AND CASE jsonb_typeof(p.value)"+
			" WHEN 'array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements_text(p.value) v"+
			" WHERE v ILIKE "+like+") ELSE p.value #>> '{}' ILIKE "+like+" END))")
	}
	if f.Low {
		where = append(where, lowSQL)
	}
	if f.Compatible != "" {
		code := arg(f.Compatible)
		where = append(where, "EXISTS (SELECT 1 FROM relations r"+
			" JOIN entities fe ON fe.id = r.from_entity AND fe.kind = 'item' AND fe.ref = s.id::text"+
			" JOIN entities te ON te.id = r.to_entity AND te.kind = 'item_kind'"+
			" JOIN item_kinds mk ON mk.id = te.ref"+
			" WHERE r.type_id = 'compatible_with' AND r.ended_at IS NULL"+
			" AND mk.parent_id = 'printer' AND lower(mk.name) = lower(btrim("+code+")))")
	}
	if f.HasOffer != nil {
		where = append(where, "(s.offer_count > 0) = "+arg(*f.HasOffer))
	}
	if f.CostUnknown != nil {
		where = append(where, "s.cost_unknown = "+arg(*f.CostUnknown))
	}
	clause := ""
	if len(where) > 0 {
		clause = " WHERE " + strings.Join(where, " AND ")
	}
	var total int
	if err := q.QueryRow(ctx, "SELECT count(*) FROM ("+itemsBase+") s"+clause, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	if f.After != "" {
		if !uuidText.MatchString(f.After) {
			return nil, 0, cursorStale(f.After)
		}
		var name string
		if err := q.QueryRow(ctx, "SELECT lower(name) FROM items WHERE id = $1::uuid", f.After).Scan(&name); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, 0, cursorStale(f.After)
			}
			return nil, 0, err
		}
		keyset := "(lower(s.name), s.id) > (" + arg(name) + ", " + arg(f.After) + "::uuid)"
		if clause == "" {
			clause = " WHERE " + keyset
		} else {
			clause += " AND " + keyset
		}
	}
	items, err := s.read(ctx, q, clause+" ORDER BY lower(s.name), s.id LIMIT "+arg(f.Limit), args...)
	return items, total, err
}

// Get is the item, or item_not_found.
func (s *Items) Get(ctx context.Context, q Querier, id string) (wire.Item, error) {
	if !uuidText.MatchString(id) {
		return wire.Item{}, itemNotFound(id)
	}
	out, err := s.read(ctx, q, " WHERE s.id = $1::uuid", id)
	if err != nil {
		return wire.Item{}, err
	}
	if len(out) == 0 {
		return wire.Item{}, itemNotFound(id)
	}
	return out[0], nil
}

func (s *Items) read(ctx context.Context, q Querier, clause string, args ...any) ([]wire.Item, error) {
	set, err := loadKinds(ctx, q)
	if err != nil {
		return nil, err
	}
	rows, err := q.Query(ctx, "SELECT "+itemColumns+" FROM ("+itemsBase+") s"+clause, args...)
	if err != nil {
		return nil, err
	}
	out := []wire.Item{}
	for rows.Next() {
		var it wire.Item
		var steps []byte
		if err := rows.Scan(&it.ID, &it.Number, &it.KindID, &it.Tracking, &it.UOM, &it.Name, &it.Manufacturer, &it.LowStock,
			&it.Saleable, &it.EffectiveSaleable, &it.Source, &it.SourceRef, &it.EditedFields, &it.Note,
			&it.ArchivedAt, &steps, &it.OnHand, &it.StockValueMinor, &it.CostUnknown, &it.OfferCount,
			&it.LifeHours, &it.LifeMonths, &it.ShoppingAutoAdd, &it.Low); err != nil {
			rows.Close()
			return nil, err
		}
		if err := json.Unmarshal(steps, &it.Steps); err != nil {
			rows.Close()
			return nil, err
		}
		it.Code = fmt.Sprintf("I-%d", it.Number)
		out = append(out, it)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	ids := make([]string, len(out))
	for i, it := range out {
		ids[i] = it.ID
	}
	compatible, err := compatibleWith(ctx, q, ids)
	if err != nil {
		return nil, err
	}
	values, err := propertyValues(ctx, q, ids)
	if err != nil {
		return nil, err
	}
	checks := map[string]kindCheck{}
	for i := range out {
		s.derive(&out[i], set, compatible[out[i].ID], values[out[i].ID], checks)
	}
	return out, nil
}

// kindCheck is what completeness checks an item of one kind against: the kind's merged
// subschemas, decoded once, and its required keys (itemSchema). Every item of the kind in a
// read shares the subs maps and the required slice, so fits and completenessOf only read them;
// an edit or append in place would change the other items' answers.
type kindCheck struct {
	subs     map[string]map[string]any
	required []string
}

// derive fills what an item reads but does not store: its kind path, class, special type,
// incomplete steps (R-K1-8), compatible_with (R-K1-11), and its missing and invalid
// properties (completeness over its stored values; both empty for an archived item,
// R-K1-33). checks holds each kind's kindCheck, made once per read.
func (s *Items) derive(it *wire.Item, set kindSet, compatible []string, values map[string]any, checks map[string]kindCheck) {
	chain := set.chain(it.KindID)
	it.KindPath = set.path(it.KindID)
	if it.Steps == nil {
		it.Steps = model.Steps{}
	}
	if it.EditedFields == nil {
		it.EditedFields = []string{}
	}
	it.CompatibleWith = compatible
	if it.CompatibleWith == nil {
		it.CompatibleWith = []string{}
	}
	it.IncompleteSteps = []string{}
	cls, special, err := chain.Class()
	if err == nil {
		it.Class = wire.Class{Nature: opt(cls.Nature), Role: opt(cls.Role), Counting: opt(cls.Counting), Billing: opt(cls.Billing)}
		it.SpecialType = opt(special)
	}
	if _, problems, err := s.Cat.Resolve(chain, it.Steps, nil); err == nil {
		it.IncompleteSteps = incomplete(problems)
	}
	it.MissingProperties, it.InvalidProperties = []string{}, []string{}
	if it.ArchivedAt != nil {
		return
	}
	c, ok := checks[it.KindID]
	if !ok {
		props, required := itemSchema(s.Cat, chain)
		c = kindCheck{subs: subschemas(props), required: required}
		checks[it.KindID] = c
	}
	missing, invalid := completenessOf(c.subs, c.required, values)
	it.MissingProperties = missing
	for _, v := range invalid {
		it.InvalidProperties = append(it.InvalidProperties, v.Key)
	}
}

// Schema is the merged schema of the item's kind; the empty object schema for an id that
// names no item (phase 2 item_schema).
func (s *Items) Schema(ctx context.Context, q Querier, itemID string) (json.RawMessage, error) {
	empty := json.RawMessage(`{"type":"object","properties":{}}`)
	if !uuidText.MatchString(itemID) {
		return empty, nil
	}
	var kind string
	err := q.QueryRow(ctx, `SELECT kind_id FROM items WHERE id = $1::uuid`, itemID).Scan(&kind)
	if errors.Is(err, pgx.ErrNoRows) {
		return empty, nil
	}
	if err != nil {
		return nil, err
	}
	set, err := loadKinds(ctx, q)
	if err != nil {
		return nil, err
	}
	return schemaJSON(mergedSchema(set.chain(kind)))
}

// resolve is an item save's resolution (Resolve: the class must be complete, C3), refused
// as class_open, class_changed or class_invalid, or as steps_invalid.
func (s *Items) resolve(chain model.Chain, steps model.Steps) (handlers.Resolution, error) {
	res, problems, err := s.Cat.Resolve(chain, steps, nil)
	if err != nil {
		return res, classRefusal(err)
	}
	return res, stepsRefusal(problems)
}

// withLife is a phase 2 life_hours (key hours) or life_months (key months) in the item's
// own steps.life (R-K1-6, as §8 item_life): the parameter of the life handler the item
// resolves to when it is handler; else handler with the value (and source own_run_hours
// for hours). A nil value removes the parameter.
func (s *Items) withLife(chain model.Chain, steps model.Steps, handler, key string, value any) model.Steps {
	out := model.Steps{}
	for k, v := range steps {
		out[k] = v
	}
	conf := out["life"]
	params := map[string]any{}
	for k, v := range conf.Params {
		params[k] = v
	}
	if value == nil {
		delete(params, key)
	} else if res, _, err := s.Cat.Resolve(chain, steps, nil); err == nil && res.Steps["life"].Handler == handler {
		params[key] = value
	} else {
		conf.Handler = handler
		params = map[string]any{key: value}
		if key == "hours" {
			params["source"] = "own_run_hours"
		}
	}
	conf.Params = params
	if len(params) == 0 {
		conf.Params = nil
	}
	if conf.Handler == "" && conf.Params == nil {
		delete(out, "life")
	} else {
		out["life"] = conf
	}
	return out
}

func lifeHours(d *wire.Decimal) any {
	if d == nil {
		return nil
	}
	f, _ := strconv.ParseFloat(string(*d), 64)
	return f
}

func lifeMonths(n *int64) any {
	if n == nil {
		return nil
	}
	return *n
}

// The bounds of models.py ItemInput and InventoryItemPatch: an input past one is 422
// bad_input, as pydantic refuses it before the start.
const (
	itemNameMax     = 200
	manufacturerMax = 200
	itemNoteMax     = 4000
	sourceMax       = 100
	sourceRefMax    = 200
	modelCodeMax    = 100
	compatibleMax   = 100
	lifeMonthsMax   = 1200
)

// checkItemTexts checks the fields an item's input and patch share; a nil one is absent.
func checkItemTexts(name, manufacturer, note *string, compatible *[]string, lifeMonths *int64) error {
	if name != nil && *name == "" {
		return badInput("name is at least 1 character")
	}
	errs := []error{checkText("name", deref(name), itemNameMax), checkText("manufacturer", deref(manufacturer), manufacturerMax),
		checkText("note", deref(note), itemNoteMax)}
	if compatible != nil {
		if len(*compatible) > compatibleMax {
			return badInput("compatible_with has at most %d codes", compatibleMax)
		}
		for _, code := range *compatible {
			if code == "" {
				return badInput("a compatible_with code is at least 1 character")
			}
			errs = append(errs, checkText("a compatible_with code", code, modelCodeMax))
		}
	}
	if lifeMonths != nil && (*lifeMonths <= 0 || *lifeMonths > lifeMonthsMax) {
		return badInput("life_months is 1 to %d", lifeMonthsMax)
	}
	return firstErr(errs...)
}

func firstErr(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

// Create makes an item: kind_not_found, kind_archived, class_open, steps_invalid,
// item_exists, bad_property_value or
// missing_required_properties (R-K1-33). A blank source_ref is stored as null. Each
// compatible_with code becomes a relation to its model kind. It publishes one
// handler_config.changed per step it resolves, and the property triggers one
// entity_property.changed per key it sets.
func (s *Items) Create(ctx context.Context, tx pgx.Tx, in wire.ItemInput, by Actor) (wire.Item, error) {
	// No source is manual, as models.py ItemInput's default; an empty one is refused, as
	// its min_length is (#8256), and a null one, as its type is not Optional (#8493).
	source := "manual"
	if in.Source.Set {
		switch {
		case in.Source.Value == nil:
			return wire.Item{}, badInput("source is a text, not null")
		case *in.Source.Value == "":
			return wire.Item{}, badInput("source is at least 1 character")
		}
		source = *in.Source.Value
	}
	if err := checkItemTexts(&in.Name, &in.Manufacturer, &in.Note, &in.CompatibleWith, in.LifeMonths); err != nil {
		return wire.Item{}, err
	}
	if err := firstErr(checkText("source", source, sourceMax), checkText("source_ref", deref(in.SourceRef), sourceRefMax)); err != nil {
		return wire.Item{}, err
	}
	var archived *time.Time
	err := tx.QueryRow(ctx, `SELECT archived_at FROM item_kinds WHERE id = $1 FOR SHARE`, in.KindID).Scan(&archived)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.Item{}, notFound(in.KindID)
	}
	if err != nil {
		return wire.Item{}, err
	}
	if archived != nil {
		return wire.Item{}, kindArchived(in.KindID)
	}
	set, err := loadKinds(ctx, tx)
	if err != nil {
		return wire.Item{}, err
	}
	chain := set.chain(in.KindID)
	steps := in.Steps
	if in.LifeHours != nil {
		steps = s.withLife(chain, steps, "life.hours", "hours", lifeHours(in.LifeHours))
	}
	if in.LifeMonths != nil {
		steps = s.withLife(chain, steps, "life.months", "months", lifeMonths(in.LifeMonths))
	}
	res, err := s.resolve(chain, steps)
	if err != nil {
		return wire.Item{}, err
	}
	stepsText, err := stepsJSON(steps)
	if err != nil {
		return wire.Item{}, err
	}
	low := "0"
	if in.LowStock != nil {
		low = string(*in.LowStock)
	}
	var ref *string
	if in.SourceRef != nil && strings.TrimSpace(*in.SourceRef) != "" {
		ref = in.SourceRef
	}
	var id string
	err = tx.QueryRow(ctx, `INSERT INTO items (kind_id, name, manufacturer, low_stock, saleable, source,
		source_ref, note, steps, shopping_auto_add) VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, $8, $9, $10) RETURNING id::text`,
		in.KindID, in.Name, in.Manufacturer, low, in.Saleable, source, ref, in.Note, stepsText, in.ShoppingAutoAdd).Scan(&id)
	if isUnique(err) {
		return wire.Item{}, itemExists(in.Name)
	}
	if err != nil {
		return wire.Item{}, err
	}
	if err := setCompatible(ctx, tx, s.Cat, id, in.CompatibleWith, by); err != nil {
		return wire.Item{}, err
	}
	if err := publishConfig(ctx, tx, "item:"+id, nil, res.Steps, by); err != nil {
		return wire.Item{}, err
	}
	if err := s.properties(ctx, tx, set, chain, id, in.Properties, by); err != nil {
		return wire.Item{}, err
	}
	return s.Get(ctx, tx, id)
}

// properties writes the patch on the item id (ApplyProperties, against the chain's merged
// schema) and then checks the item (checkItem): bad_property_value, then
// missing_required_properties.
func (s *Items) properties(ctx context.Context, tx pgx.Tx, set kindSet, chain model.Chain, id string, patch wire.PropertyPatch, by Actor) error {
	props, _ := mergedSchema(chain)
	if err := ApplyProperties(ctx, tx, id, props, patch, by); err != nil {
		return err
	}
	return checkItem(ctx, tx, s.Cat, set, id)
}

// Update changes the fields the patch names: item_not_found, item_exists, class_open,
// steps_invalid, bad_property_value, missing_required_properties. On an imported item
// (source not manual) each editable field whose value changes joins edited_fields, which a
// later import skips. A steps change publishes one handler_config.changed per step whose
// resolved handler or parameters changed. A patch that sends no field writes nothing and
// is not checked; every other patch is checked, even one that changes no value, as
// checks_save looks at the fields sent (R-K1-33).
func (s *Items) Update(ctx context.Context, tx pgx.Tx, id string, p wire.InventoryItemPatch, by Actor) (wire.Item, error) {
	if !uuidText.MatchString(id) {
		return wire.Item{}, itemNotFound(id)
	}
	var compatible []string
	if p.CompatibleWith != nil {
		compatible = *p.CompatibleWith
	}
	if err := checkItemTexts(p.Name, p.Manufacturer, p.Note, &compatible, p.LifeMonths.Value); err != nil {
		return wire.Item{}, err
	}
	var lock string
	err := tx.QueryRow(ctx, `SELECT id::text FROM items WHERE id = $1::uuid FOR UPDATE`, id).Scan(&lock)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.Item{}, itemNotFound(id)
	}
	if err != nil {
		return wire.Item{}, err
	}
	cur, err := s.Get(ctx, tx, id)
	if err != nil {
		return wire.Item{}, err
	}
	if sendsNothing(p) {
		return cur, nil
	}
	// The low_stock auto-add's toggle (plan Task 12) is no import-owned field: it never
	// joins edited_fields.
	if p.ShoppingAutoAdd != nil && *p.ShoppingAutoAdd != cur.ShoppingAutoAdd {
		if _, err := tx.Exec(ctx, `UPDATE items SET shopping_auto_add = $2, updated_at = now() WHERE id = $1::uuid`,
			id, *p.ShoppingAutoAdd); err != nil {
			return wire.Item{}, err
		}
	}
	norm := func(d wire.Decimal) (string, error) {
		var out string
		err := tx.QueryRow(ctx, `SELECT trim_scale($1::numeric)::text`, string(d)).Scan(&out)
		return out, err
	}
	next := cur
	changed := map[string]bool{}
	if p.Name != nil {
		next.Name, changed["name"] = *p.Name, *p.Name != cur.Name
	}
	if p.Manufacturer != nil {
		next.Manufacturer, changed["manufacturer"] = *p.Manufacturer, *p.Manufacturer != cur.Manufacturer
	}
	if p.CompatibleWith != nil {
		next.CompatibleWith, changed["compatible_with"] = *p.CompatibleWith, !slices.Equal(*p.CompatibleWith, cur.CompatibleWith)
	}
	if p.LowStock != nil {
		if next.LowStock, err = norm(*p.LowStock); err != nil {
			return wire.Item{}, err
		}
		changed["low_stock"] = next.LowStock != cur.LowStock
	}
	if p.Saleable.Set {
		next.Saleable = p.Saleable.Value
		changed["saleable"] = (cur.Saleable == nil) != (next.Saleable == nil) || cur.Saleable != nil && *cur.Saleable != *next.Saleable
	}
	if p.Note != nil {
		next.Note, changed["note"] = *p.Note, *p.Note != cur.Note
	}
	set, err := loadKinds(ctx, tx)
	if err != nil {
		return wire.Item{}, err
	}
	chain := set.chain(cur.KindID)
	steps := cur.Steps
	if p.Steps != nil {
		steps = *p.Steps
	}
	if p.LifeHours.Set {
		var v *string
		if p.LifeHours.Value != nil {
			n, err := norm(*p.LifeHours.Value)
			if err != nil {
				return wire.Item{}, err
			}
			v = &n
		}
		changed["life_hours"] = deref(v) != deref(cur.LifeHours) || (v == nil) != (cur.LifeHours == nil)
		steps = s.withLife(chain, steps, "life.hours", "hours", lifeHours(p.LifeHours.Value))
	}
	if p.LifeMonths.Set {
		v, c := p.LifeMonths.Value, cur.LifeMonths
		changed["life_months"] = (v == nil) != (c == nil) || v != nil && *v != *c
		steps = s.withLife(chain, steps, "life.months", "months", lifeMonths(v))
	}
	before, err := stepsJSON(cur.Steps)
	if err != nil {
		return wire.Item{}, err
	}
	after, err := stepsJSON(steps)
	if err != nil {
		return wire.Item{}, err
	}
	stepsChanged := string(before) != string(after)
	var edits []string
	for _, f := range editable {
		if changed[f] {
			edits = append(edits, f)
		}
	}
	if len(edits) == 0 && !stepsChanged {
		if err := s.properties(ctx, tx, set, chain, id, p.Properties, by); err != nil {
			return wire.Item{}, err
		}
		return s.Get(ctx, tx, id)
	}
	var res, old handlers.Resolution
	if stepsChanged {
		old, _, _ = s.Cat.Resolve(chain, cur.Steps, nil)
		if res, err = s.resolve(chain, steps); err != nil {
			return wire.Item{}, err
		}
	}
	edited := cur.EditedFields
	if cur.Source != "manual" {
		for _, f := range edits {
			if !slices.Contains(edited, f) {
				edited = append(edited, f)
			}
		}
	}
	_, err = tx.Exec(ctx, `UPDATE items SET name = $2, manufacturer = $3, low_stock = $4::numeric, saleable = $5,
		note = $6, steps = $7, edited_fields = $8, updated_at = now() WHERE id = $1::uuid`,
		id, next.Name, next.Manufacturer, next.LowStock, next.Saleable, next.Note, after, edited)
	if isUnique(err) {
		return wire.Item{}, itemExists(next.Name)
	}
	if err != nil {
		return wire.Item{}, err
	}
	if changed["compatible_with"] {
		if err := setCompatible(ctx, tx, s.Cat, id, next.CompatibleWith, by); err != nil {
			return wire.Item{}, err
		}
	}
	if stepsChanged {
		if err := publishConfig(ctx, tx, "item:"+id, old.Steps, res.Steps, by); err != nil {
			return wire.Item{}, err
		}
	}
	if err := s.properties(ctx, tx, set, chain, id, p.Properties, by); err != nil {
		return wire.Item{}, err
	}
	return s.Get(ctx, tx, id)
}

// ChangeKind moves the item to the kind kindID in place (#9289): its id, number, lots,
// units, moves, offers, invoice links and properties stay. It is refused as
// item_not_found, kind_not_found, kind_archived, item_exists (an unarchived item of the
// new kind has its name), 422 kind_counting_differs (the kinds' tracking or uom differ),
// kind_special_differs (the kinds' special types differ), kind_class_differs (the kinds'
// nature, role or billing differ: the stock handlers are chosen by the class, so a lot,
// unit or move the item has would come under another handler), class_open, steps_invalid, or
// missing_required_properties (the item's properties against the new kind's schema). A move to the kind the item has writes nothing. It publishes one
// handler_config.changed per step whose resolved handler or parameters changed.
func (s *Items) ChangeKind(ctx context.Context, tx pgx.Tx, id, kindID string, by Actor) (wire.Item, error) {
	if !uuidText.MatchString(id) {
		return wire.Item{}, itemNotFound(id)
	}
	var lock string
	err := tx.QueryRow(ctx, `SELECT id::text FROM items WHERE id = $1::uuid FOR UPDATE`, id).Scan(&lock)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.Item{}, itemNotFound(id)
	}
	if err != nil {
		return wire.Item{}, err
	}
	cur, err := s.Get(ctx, tx, id)
	if err != nil {
		return wire.Item{}, err
	}
	if cur.KindID == kindID {
		return cur, nil
	}
	var archived *time.Time
	var tracking, uom string
	err = tx.QueryRow(ctx, `SELECT archived_at, tracking, uom FROM item_kinds WHERE id = $1 FOR SHARE`, kindID).
		Scan(&archived, &tracking, &uom)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.Item{}, notFound(kindID)
	}
	if err != nil {
		return wire.Item{}, err
	}
	if archived != nil {
		return wire.Item{}, kindArchived(kindID)
	}
	if tracking != cur.Tracking || uom != cur.UOM {
		return wire.Item{}, &Refused{Status: 422, Code: "kind_counting_differs",
			Detail: fmt.Sprintf("the item counts by %s in %s; the kind %s counts by %s in %s", cur.Tracking, cur.UOM, kindID, tracking, uom)}
	}
	set, err := loadKinds(ctx, tx)
	if err != nil {
		return wire.Item{}, err
	}
	oldChain, chain := set.chain(cur.KindID), set.chain(kindID)
	oldCls, oldSpecial, _ := oldChain.Class()
	cls, special, _ := chain.Class()
	if oldSpecial != special {
		return wire.Item{}, &Refused{Status: 422, Code: "kind_special_differs",
			Detail: fmt.Sprintf("the item's kind has the special type %q; the kind %s has %q", oldSpecial, kindID, special)}
	}
	// An open class is refused class_open by resolve below, as an item save is (#11265).
	if cls.Complete() && oldCls != cls {
		return wire.Item{}, &Refused{Status: 422, Code: "kind_class_differs",
			Detail: fmt.Sprintf("the item's kind is %s; the kind %s is %s", classText(oldCls), kindID, classText(cls))}
	}
	res, err := s.resolve(chain, cur.Steps)
	if err != nil {
		return wire.Item{}, err
	}
	old, _, _ := s.Cat.Resolve(oldChain, cur.Steps, nil)
	_, err = tx.Exec(ctx, `UPDATE items SET kind_id = $2, updated_at = now() WHERE id = $1::uuid`, id, kindID)
	if isUnique(err) {
		return wire.Item{}, itemExists(cur.Name)
	}
	if err != nil {
		return wire.Item{}, err
	}
	if err := publishConfig(ctx, tx, "item:"+id, old.Steps, res.Steps, by); err != nil {
		return wire.Item{}, err
	}
	if err := checkItem(ctx, tx, s.Cat, set, id); err != nil {
		return wire.Item{}, err
	}
	return s.Get(ctx, tx, id)
}

// classText names a class's nature, role and billing, the keys a kind change keeps.
func classText(c model.Class) string {
	if !c.Complete() {
		return "an open class"
	}
	if c.Nature == "service" {
		return "a service billed " + c.Billing
	}
	return c.Nature + " " + c.Role
}

// sendsNothing is whether the patch sends no field: every field absent, and no properties.
func sendsNothing(p wire.InventoryItemPatch) bool {
	return p.Name == nil && p.Manufacturer == nil && p.CompatibleWith == nil && p.LowStock == nil &&
		!p.LifeHours.Set && !p.LifeMonths.Set && !p.Saleable.Set && p.Note == nil && p.Steps == nil &&
		p.Properties == nil && p.ShoppingAutoAdd == nil
}

// Archive archives the item.
func (s *Items) Archive(ctx context.Context, tx pgx.Tx, id string) (wire.Item, error) {
	if !uuidText.MatchString(id) {
		return wire.Item{}, itemNotFound(id)
	}
	tag, err := tx.Exec(ctx, `UPDATE items SET archived_at = coalesce(archived_at, now()), updated_at = now()
		WHERE id = $1::uuid`, id)
	if err != nil {
		return wire.Item{}, err
	}
	if tag.RowsAffected() == 0 {
		return wire.Item{}, itemNotFound(id)
	}
	return s.Get(ctx, tx, id)
}

// Restore unarchives the item: kind_archived while its kind is archived; item_exists when
// an unarchived item of its kind took its name meanwhile.
func (s *Items) Restore(ctx context.Context, tx pgx.Tx, id string) (wire.Item, error) {
	if !uuidText.MatchString(id) {
		return wire.Item{}, itemNotFound(id)
	}
	var name, kind string
	err := tx.QueryRow(ctx, `SELECT name, kind_id FROM items WHERE id = $1::uuid FOR UPDATE`, id).Scan(&name, &kind)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.Item{}, itemNotFound(id)
	}
	if err != nil {
		return wire.Item{}, err
	}
	var archived *time.Time
	if err := tx.QueryRow(ctx, `SELECT archived_at FROM item_kinds WHERE id = $1 FOR SHARE`, kind).Scan(&archived); err != nil {
		return wire.Item{}, err
	}
	if archived != nil {
		return wire.Item{}, kindArchived(kind)
	}
	_, err = tx.Exec(ctx, `UPDATE items SET archived_at = NULL, updated_at = now() WHERE id = $1::uuid`, id)
	if isUnique(err) {
		return wire.Item{}, itemExists(name)
	}
	if err != nil {
		return wire.Item{}, err
	}
	return s.Get(ctx, tx, id)
}
