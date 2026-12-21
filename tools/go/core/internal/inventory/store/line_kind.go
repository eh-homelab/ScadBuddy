package store

import (
	"context"
	"errors"
	"fmt"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// A confirmed line's kind (#9290): a person marks an expense line personal, a private
// purchase on a business receipt, or a personal line a business expense again. Only these
// two kinds change places: a stock or an asset line made stock. The line keeps its amounts,
// its item and its offer, so no other line and no stock changes; the metrics and the
// supplier stats read the kind (PurchasingMetrics, SupplierStats).

// SetLineKind is POST /inventory/invoices/{invoice_id}/lines/{line_id}/kind. In order: the
// kind (bad_input unless personal or expense); the invoice FOR UPDATE (invoice_not_found,
// invoice_not_confirmed: a draft's lines take any kind through their own edit); the line FOR
// UPDATE (invoice_line_not_found); line_made_stock for a stock or an asset line; line_linked
// for a line with links, which a personal line cannot keep. A line of that kind already
// answers the invoice with no write. It answers the invoice.
func SetLineKind(ctx context.Context, tx pgx.Tx, invoiceID, lineID string, in wire.LineKindIn) (wire.InvoiceDetail, error) {
	if in.Kind != personalKind && in.Kind != "expense" {
		return wire.InvoiceDetail{}, badInput("kind is personal or expense: %q", in.Kind)
	}
	if !uuidText.MatchString(invoiceID) {
		return wire.InvoiceDetail{}, invoiceNotFound(invoiceID)
	}
	var status string
	err := tx.QueryRow(ctx, `SELECT status FROM invoices WHERE id = $1::uuid FOR UPDATE`, invoiceID).Scan(&status)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.InvoiceDetail{}, invoiceNotFound(invoiceID)
	}
	if err != nil {
		return wire.InvoiceDetail{}, err
	}
	if status != "confirmed" {
		return wire.InvoiceDetail{}, &Refused{Status: 409, Code: "invoice_not_confirmed",
			Detail: "only a confirmed invoice's line is marked here: set a draft's line kind in its lines"}
	}
	if !uuidText.MatchString(lineID) {
		return wire.InvoiceDetail{}, owedLineNotFound(lineID)
	}
	var kind string
	var links int
	err = tx.QueryRow(ctx, `SELECT kind, (SELECT count(*) FROM invoice_line_links k WHERE k.line_id = l.id)::int
		FROM invoice_lines l WHERE l.id = $1::uuid AND l.invoice_id = $2::uuid FOR UPDATE OF l`, lineID, invoiceID).
		Scan(&kind, &links)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.InvoiceDetail{}, owedLineNotFound(lineID)
	}
	if err != nil {
		return wire.InvoiceDetail{}, err
	}
	if kind != in.Kind {
		if kind != personalKind && kind != "expense" {
			return wire.InvoiceDetail{}, &Refused{Status: 409, Code: "line_made_stock",
				Detail: fmt.Sprintf("a %s line made stock: only an expense line is marked personal", kind),
				Fields: map[string]any{"kind": kind}}
		}
		if links > 0 {
			return wire.InvoiceDetail{}, &Refused{Status: 409, Code: "line_linked",
				Detail: "the line has links: remove them first, since a personal line takes none",
				Fields: map[string]any{"links": links}}
		}
		if _, err := tx.Exec(ctx, `UPDATE invoice_lines SET kind = $2, updated_at = now() WHERE id = $1::uuid`,
			lineID, in.Kind); err != nil {
			return wire.InvoiceDetail{}, err
		}
	}
	return InvoiceGet(ctx, tx, invoiceID)
}
