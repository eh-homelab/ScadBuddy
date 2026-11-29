package handlers

import (
	"context"
	"reflect"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// receiveTerm is receive.service_term (design §4.6): one service instance, a unit from
// in.Term.StartsAt to term_months later, and its covers relations to what in.Term.Covers
// names.
type receiveTerm struct{ st Stock }

func (h receiveTerm) Receive(ctx context.Context, tx pgx.Tx, in ReceiveIn) (ReceiveOut, error) {
	if in.Term == nil {
		return ReceiveOut{}, wrongCounting(in.Item)
	}
	unit, err := h.st.ReceiveTerm(ctx, tx, in.Item, *in.Term, months(in.Choice.Params["term_months"]), in.By)
	if err != nil {
		return ReceiveOut{}, err
	}
	if err := h.st.Cover(ctx, tx, unit.ID, in.Term.Covers, in.By); err != nil {
		return ReceiveOut{}, err
	}
	return ReceiveOut{Units: []wire.Unit{unit}}, nil
}

// months is an integer parameter as the resolver checked it (hasType): a JSON number
// decodes as float64. Any other value is 0, which the store refuses.
func months(v any) int {
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return int(rv.Int())
	case reflect.Float32, reflect.Float64:
		return int(rv.Float())
	}
	return 0
}
