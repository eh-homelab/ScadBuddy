package filamentpresets

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

// #10158: the detail's used_by_choices and used_by_quotes count the rows Python's
// preset_writes.py used_by_on lists, case by case from
// backend/tests/fixtures/preset-use-vectors.json, which used_by_on writes
// (tests/filament/test_preset_use_vectors.py).

func strs(t *testing.T, v any) []string {
	t.Helper()
	out := []string{}
	for _, s := range v.([]any) {
		out = append(out, s.(string))
	}
	return out
}

func TestDoneStatusesMatchPython(t *testing.T) {
	all := fixture(t, "preset-use-vectors.json")
	if got := strs(t, member(all, "item_done")); !slices.Equal(got, itemDone) {
		t.Errorf("Python's ITEM_DONE %v, Go's %v", got, itemDone)
	}
	if got := strs(t, member(all, "order_done")); !slices.Equal(got, orderDone) {
		t.Errorf("Python's ORDER_DONE %v, Go's %v", got, orderDone)
	}
}

func TestUsesMatchPython(t *testing.T) {
	e := newEnv(t)
	for i, c := range casesOf(t, fixture(t, "preset-use-vectors.json"), "cases") {
		name := member(c, "name").(string)
		id := e.preset("manual", fmt.Sprintf("Use %d", i), fmt.Sprintf(`{"name":"Use %d"}`, i))
		named := func(v any) *string {
			if v == nil {
				return nil
			}
			s := strings.ReplaceAll(jsonv.Dumps(v), `"$ref"`, fmt.Sprintf(`"sb-%d"`, id))
			return &s
		}
		for _, choice := range member(c, "choices").([]any) {
			e.exec(`INSERT INTO model_print_choices (model_id, choices) VALUES ($1, $2::jsonb)`,
				field(choice, "subject"), named(field(choice, "choices")))
		}
		for _, order := range member(c, "orders").([]any) {
			customer := e.text(`INSERT INTO customers (display_name) VALUES ('C') RETURNING id::text`)
			orderID := e.text(`INSERT INTO orders (number, customer_id, currency, created_by, status)
				VALUES ('O-' || gen_random_uuid(), $1::uuid, 'USD', '{}', $2) RETURNING id::text`,
				customer, field(order, "status"))
			for position, item := range field(order, "items").([]any) {
				itemID := e.text(`INSERT INTO order_items (order_id, position, quantity, title, kind, status)
					VALUES ($1, $2, 1, 'T', 'custom', $3) RETURNING id::text`,
					orderID, position, field(item, "status"))
				for _, quote := range field(item, "quotes").([]any) {
					choices := named(field(quote, "choices"))
					source := "slice"
					if choices == nil {
						source = "manual"
					}
					e.exec(`INSERT INTO order_item_quotes (order_item_id, source, unit_cost_minor,
						unit_price_minor, quantity, total_minor, created_by, accepted, choices)
						VALUES ($1, $2, 1, 1, 1, 1, '{}', $3, $4::jsonb)`,
						itemID, source, field(quote, "accepted"), choices)
				}
			}
		}
		_, _, detail := e.get(fmt.Sprintf("%s/%d", listPath, id))
		for _, key := range []string{"used_by_choices", "used_by_quotes"} {
			if got, want := number(detail, key), number(c, key); got != want {
				t.Errorf("%s: %s %s, Python counts %s", name, key, got, want)
			}
		}
	}
}
