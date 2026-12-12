package filamentpresets

import (
	"context"

	"github.com/jackc/pgx/v5"
)

// itemDone and orderDone are the order item and order statuses under which no print takes a
// quote's setup again (preset_writes.py ITEM_DONE, ORDER_DONE).
var (
	itemDone  = []string{"fulfilled", "cancelled"}
	orderDone = []string{"closed", "cancelled"}
)

// usesSQL counts, by preset_writes.py used_by_on's rule (#10158), the remembered print
// choices whose process_name is ref $1 (`_choices_on`), and the slice quotes whose recorded
// setup names it as its process_name or as a slot's filament_overrides, of an item and an
// order not done: the item's accepted quote, or any of its quotes while it has accepted none
// (`_quotes_on`). A quote that names it in both fields counts once.
// backend/tests/fixtures/preset-use-vectors.json holds the two to the same cases.
const usesSQL = `
	SELECT
	  (SELECT count(*) FROM model_print_choices
	   WHERE jsonb_typeof(choices) = 'object' AND choices ->> 'process_name' = $1),
	  (SELECT count(*) FROM order_item_quotes q
	   JOIN order_items i ON i.id = q.order_item_id
	   JOIN orders o ON o.id = i.order_id
	   WHERE jsonb_typeof(q.choices) = 'object'
	     AND i.status <> ALL($2::text[]) AND o.status <> ALL($3::text[])
	     AND (q.accepted OR NOT EXISTS (SELECT 1 FROM order_item_quotes a
	                                    WHERE a.order_item_id = q.order_item_id AND a.accepted))
	     AND ((q.choices #>> '{choices,process_name}') = $1
	          OR EXISTS (SELECT 1 FROM jsonb_each(CASE
	                       WHEN jsonb_typeof(q.choices #> '{choices,filament_overrides}') = 'object'
	                       THEN q.choices #> '{choices,filament_overrides}' ELSE '{}'::jsonb END) AS f(slot, value)
	                     WHERE jsonb_typeof(f.value) = 'object' AND f.value ->> 'id' = $1)))`

// readUses is how many remembered print choices and open order quotes name preset id.
func readUses(ctx context.Context, tx pgx.Tx, id int64) (choices, quotes int64, err error) {
	err = tx.QueryRow(ctx, usesSQL, ref(id), itemDone, orderDone).Scan(&choices, &quotes)
	return choices, quotes, err
}
