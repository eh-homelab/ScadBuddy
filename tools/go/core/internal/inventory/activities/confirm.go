package activities

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
)

// InvoiceConfirm is POST /filament/invoices/{invoice_id}/confirm (#9006, plan Task 8), with
// an empty body: wire.InvoiceConfirmed. A confirmed invoice answers itself, with no writes
// and no new_type_ids.
func (a *Activities) InvoiceConfirm(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.InvoiceConfirm", in, func(tx pgx.Tx, by store.Actor) (int, any, error) {
		shop, err := store.ShopCurrency(ctx, tx, a.Shop)
		if err != nil {
			return 0, nil, err
		}
		c := store.Confirmer{Items: a.Items, Receive: a.Flow.Receive}
		d, _, err := c.Confirm(ctx, tx, in.Params["invoice_id"], shop, by)
		return answer(http.StatusOK, d, err)
	})
}
