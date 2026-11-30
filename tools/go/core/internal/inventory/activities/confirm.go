package activities

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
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

// InvoiceAmend is POST /inventory/invoices/{invoice_id}/amend (#9006, plan Task 10; body
// wire.InvoiceAmend): wire.InvoiceAmended. Its answer, which the operation's record keeps,
// holds every line's allocation before and after.
func (a *Activities) InvoiceAmend(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.InvoiceAmend", in, func(tx pgx.Tx, by store.Actor) (int, any, error) {
		var body wire.InvoiceAmend
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		shop, err := store.ShopCurrency(ctx, tx, a.Shop)
		if err != nil {
			return 0, nil, err
		}
		c := store.Confirmer{Items: a.Items, Receive: a.Flow.Receive}
		d, err := c.Amend(ctx, tx, in.Params["invoice_id"], shop, in.Key, body, by)
		return answer(http.StatusOK, d, err)
	})
}
