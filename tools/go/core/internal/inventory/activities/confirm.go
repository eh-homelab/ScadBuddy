package activities

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// InvoiceConfirm is POST /filament/invoices/{invoice_id}/confirm (#9006, plan Task 8), with
// no body or wire.InvoiceConfirm (the values of its $0 lines, #9301): wire.InvoiceConfirmed.
// A confirmed invoice answers itself, with no writes and no new_type_ids.
func (a *Activities) InvoiceConfirm(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.InvoiceConfirm", in, func(tx pgx.Tx, by store.Actor) (int, any, error) {
		var body wire.InvoiceConfirm
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		shop, err := store.ShopCurrency(ctx, tx, a.Shop)
		if err != nil {
			return 0, nil, err
		}
		c := store.Confirmer{Items: a.Items, Receive: a.Flow.Receive}
		d, _, err := c.Confirm(ctx, tx, in.Params["invoice_id"], shop, body.ZeroCost, by)
		return answer(http.StatusOK, d, err)
	})
}

// LineLinkSet is PUT /inventory/invoice-lines/{line_id}/links (#9006, plan Task 11; body
// wire.LineLinks): the line's links are these, and a confirmed expense line's consumer rows
// are written again. wire.LineLinkList.
func (a *Activities) LineLinkSet(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.LineLinkSet", in, func(tx pgx.Tx, by store.Actor) (int, any, error) {
		var body wire.LineLinks
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		links, err := store.SetLineLinks(ctx, tx, in.Params["line_id"], body.Links, by)
		return answer(http.StatusOK, links, err)
	})
}

// InvoiceReceiveOwed is POST /inventory/invoices/{invoice_id}/lines/{line_id}/receive-owed
// (#8778 Ruling D7; body wire.ReceiveOwedIn): wire.InvoiceLine, whose made holds what this
// receive made or adopted.
func (a *Activities) InvoiceReceiveOwed(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.InvoiceReceiveOwed", in, func(tx pgx.Tx, by store.Actor) (int, any, error) {
		var body wire.ReceiveOwedIn
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		shop, err := store.ShopCurrency(ctx, tx, a.Shop)
		if err != nil {
			return 0, nil, err
		}
		c := store.Confirmer{Items: a.Items, Receive: a.Flow.Receive}
		l, err := c.ReceiveOwed(ctx, tx, in.Params["invoice_id"], in.Params["line_id"], shop, body, by)
		return answer(http.StatusOK, l, err)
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

// InvoiceLineKind is POST /inventory/invoices/{invoice_id}/lines/{line_id}/kind (#9290,
// #9291; body wire.LineKindIn): a confirmed expense line becomes personal, stock or asset, or
// a personal line an expense again (store.Confirmer.SetLineKind). wire.InvoiceDetail.
func (a *Activities) InvoiceLineKind(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.InvoiceLineKind", in, func(tx pgx.Tx, by store.Actor) (int, any, error) {
		var body wire.LineKindIn
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		shop, err := store.ShopCurrency(ctx, tx, a.Shop)
		if err != nil {
			return 0, nil, err
		}
		c := store.Confirmer{Items: a.Items, Receive: a.Flow.Receive}
		d, err := c.SetLineKind(ctx, tx, in.Params["invoice_id"], in.Params["line_id"], shop, body, by)
		return answer(http.StatusOK, d, err)
	})
}
