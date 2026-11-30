package activities

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The invoice writes of K3 (#9006, plan Task 5): drafts and their lines, for lines of every
// kind. The confirm is plan Task 8.

// InvoiceCreate is POST /filament/invoices: 201 InvoiceDetail, or 200 and the invoice that
// already has the body's import_run_id.
func (a *Activities) InvoiceCreate(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.InvoiceCreate", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var body wire.InvoiceInput
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		status, d, err := store.CreateInvoice(ctx, tx, body)
		return answer(status, d, err)
	})
}

// InvoiceUpdate is PATCH /filament/invoices/{invoice_id}: InvoiceDetail. A confirmed invoice
// takes a note only.
func (a *Activities) InvoiceUpdate(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.InvoiceUpdate", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var patch wire.InvoicePatch
		if err := decode(in.Body, &patch); err != nil {
			return 0, nil, err
		}
		d, err := store.UpdateInvoice(ctx, tx, in.Params["invoice_id"], patch)
		return answer(http.StatusOK, d, err)
	})
}

// InvoiceLinesReplace is PUT /filament/invoices/{invoice_id}/lines (body {lines}), a draft
// only: InvoiceDetail.
func (a *Activities) InvoiceLinesReplace(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.InvoiceLinesReplace", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var body wire.InvoiceLines
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		d, err := store.ReplaceLines(ctx, tx, in.Params["invoice_id"], body.Lines)
		return answer(http.StatusOK, d, err)
	})
}

// InvoiceDelete is DELETE /filament/invoices/{invoice_id}, a draft only: 200 with the
// draft as it was (the public route answers 204).
func (a *Activities) InvoiceDelete(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.InvoiceDelete", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		d, err := store.DeleteInvoice(ctx, tx, in.Params["invoice_id"])
		return answer(http.StatusOK, d, err)
	})
}

// InvoiceSetFile records the blob the API stored as the invoice's file (body
// wire.InvoiceFile; R-K3-9): FileRef.
func (a *Activities) InvoiceSetFile(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.InvoiceSetFile", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var body wire.InvoiceFile
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		f, err := store.SetInvoiceFile(ctx, tx, in.Params["invoice_id"], body)
		return answer(http.StatusOK, f, err)
	})
}
