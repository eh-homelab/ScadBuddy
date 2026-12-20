package store

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

// -- entities --------------------------------------------------------------------------

// entityKind is entities/registry.py EntityKind: the owner's table of an entity kind, and
// whether its id is a uuid. stockColumn is the stock_units column that names an owner of
// the kind (a printer's units), which Repoint moves too.
type entityKind struct {
	table       string
	uuid        bool
	stockColumn string
}

// entityKinds is entities/registry.py KINDS.
var entityKinds = map[string]entityKind{
	"order": {table: "orders"}, "order_item": {table: "order_items"},
	"order_item_fulfilment": {table: "order_item_fulfilments"}, "order_item_revision": {table: "order_item_revisions"},
	"spool": {table: "filament_spools", uuid: true}, "spool_type": {table: "filament_spool_types", uuid: true},
	"supplier": {table: "suppliers", uuid: true}, "invoice": {table: "invoices", uuid: true},
	"invoice_line": {table: "invoice_lines", uuid: true}, "location": {table: "filament_locations", uuid: true},
	"printer":  {table: "printers", uuid: true, stockColumn: "printer_id"},
	"customer": {table: "customers"}, "item": {table: "items", uuid: true},
	"lot": {table: "stock_lots", uuid: true}, "unit": {table: "stock_units", uuid: true},
	"material": {table: "filament_materials", uuid: true}, "subtype": {table: "filament_subtypes", uuid: true},
	"brand": {table: "filament_brands", uuid: true}, "category": {table: "filament_categories", uuid: true},
	"effect": {table: "filament_effects", uuid: true}, "insert_material": {table: "filament_insert_materials", uuid: true},
	"insert_type": {table: "filament_insert_types", uuid: true}, "colour": {table: "filament_colours", uuid: true},
	"location_kind": {table: "filament_location_kinds", uuid: true}, "item_kind": {table: "item_kinds"},
	"print_recording": {table: "print_recordings", uuid: true}, "task": {table: "tasks"},
}

// IsEntityKind says whether kind is an entity kind of entities/registry.py KINDS.
func IsEntityKind(kind string) bool {
	_, ok := entityKinds[kind]
	return ok
}

// EntityKindNames is every entity kind, sorted. backend/tests/fixtures/entity-history-vectors.json
// holds it to entities/registry.py KINDS (internal/entityhistory).
func EntityKindNames() []string {
	names := make([]string, 0, len(entityKinds))
	for name := range entityKinds {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}

// ParseEntityRef is entities/problems.py parsed: the kind and ref of text, `kind:ref`, or
// false for text with a NUL or of another shape (bad_entity_ref).
func ParseEntityRef(text string) (kind, ref string, ok bool) {
	found := entityRefText.FindStringSubmatch(text)
	if strings.ContainsRune(text, 0) || found == nil {
		return "", "", false
	}
	return found[1], found[2], true
}

// entityRefProblem is entities/problems.py PROBLEMS: an entity reference's codes keep the
// entities' type (inventory/problems.py refused).
const entityRefProblem = "https://scadbuddy.dev/problems/entities/"

var entityRefText = regexp.MustCompile(`(?s)^([a-z_]{1,40}):(.+)$`)

// BadEntityRefDetail is entities/problems.py bad_entity_ref's detail.
const BadEntityRefDetail = "an entity is named `kind:ref`, such as `spool:<id>` or `print_archive:<archive id>`"

var canonicalUUID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

func entityRefused(status int, code, detail string) error {
	return &Refused{Status: status, Code: code, Detail: detail, Type: entityRefProblem + code}
}

// entity is phase 2 StockStore._entity: the registry row of kind:ref, made on first use.
// bad_entity_ref (a NUL too), unknown_entity_kind or entity_not_found.
func entity(ctx context.Context, tx pgx.Tx, ref *string) (*string, error) {
	if ref == nil {
		return nil, nil
	}
	kind, owner, ok := ParseEntityRef(*ref)
	if !ok {
		return nil, entityRefused(422, "bad_entity_ref", BadEntityRefDetail)
	}
	k, ok := entityKinds[kind]
	if !ok {
		return nil, entityRefused(422, "unknown_entity_kind", fmt.Sprintf("no entity kind %q", kind))
	}
	exists := !k.uuid || canonicalUUID.MatchString(owner)
	if exists {
		err := tx.QueryRow(ctx, `SELECT 1 FROM `+k.table+` WHERE id = $1`, owner).Scan(new(int))
		if errors.Is(err, pgx.ErrNoRows) {
			exists = false
		} else if err != nil {
			return nil, err
		}
	}
	if !exists {
		return nil, entityRefused(404, "entity_not_found", fmt.Sprintf("no %s %q", kind, owner))
	}
	id, err := EnsureEntity(ctx, tx, kind, owner)
	return &id, err
}
