package store

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// A confirmed line's kind (#9290, #9291). A person marks an expense line personal, a
// private purchase on a business receipt, or a personal line a business expense again: the
// line keeps its amounts, its item and its offer, so no other line and no stock changes;
// the metrics and the supplier stats read the kind (PurchasingMetrics, SupplierStats). A
// person also makes an expense line stock or asset (a warranty, a part), naming its item:
// the line then receives or adopts its stock as the confirm's line would (Confirmer.stock),
// at its own allocated cost, so the cost sits once, in stock, and leaves expense spend. No
// other line's allocation changes. A stock or an asset line never changes kind.

// SetLineKind is POST /inventory/invoices/{invoice_id}/lines/{line_id}/kind. In order: the
// body (bad_input: the kind, and an item, adopt_ids and received_at only for stock or
// asset); the invoice FOR UPDATE (invoice_not_found, invoice_not_confirmed: a draft's lines
// take any kind through their own edit); the line FOR UPDATE (invoice_line_not_found); then
// by the new kind. personal or expense: line_made_stock for a stock or an asset line, and
// line_linked for a line with links, which a personal line cannot keep; a line of that kind
// already answers the invoice with no write. stock or asset (makeStock): line_not_expense
// for any line but an expense one, line_linked for a line with links. It answers the
// invoice.
func (c Confirmer) SetLineKind(ctx context.Context, tx pgx.Tx, invoiceID, lineID, shop string, in wire.LineKindIn, by Actor) (wire.InvoiceDetail, error) {
	toStock := in.Kind == "stock" || in.Kind == "asset"
	if !toStock && in.Kind != personalKind && in.Kind != "expense" {
		return wire.InvoiceDetail{}, badInput("kind is personal, expense, stock or asset: %q", in.Kind)
	}
	var adopt []string
	if toStock {
		if in.ItemID == nil || !uuidText.MatchString(*in.ItemID) {
			return wire.InvoiceDetail{}, badInput("a %s line names its item_id, a UUID", in.Kind)
		}
		var err error
		if adopt, err = adoptIDsOf(in.AdoptIDs); err != nil {
			return wire.InvoiceDetail{}, err
		}
		if in.ReceivedAt != nil {
			if err := receivedDateOf(*in.ReceivedAt); err != nil {
				return wire.InvoiceDetail{}, err
			}
		}
	} else if in.ItemID != nil || len(in.AdoptIDs) > 0 || in.ReceivedAt != nil {
		return wire.InvoiceDetail{}, badInput("only a stock or an asset line takes item_id, adopt_ids or received_at")
	}
	if !uuidText.MatchString(invoiceID) {
		return wire.InvoiceDetail{}, invoiceNotFound(invoiceID)
	}
	var h confirmHead
	err := tx.QueryRow(ctx, `SELECT id::text, supplier_id::text, status, currency, invoice_date::text, shipping::text,
		total::text FROM invoices WHERE id = $1::uuid FOR UPDATE`, invoiceID).
		Scan(&h.id, &h.supplierID, &h.status, &h.currency, &h.date, &h.shipping, &h.total)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.InvoiceDetail{}, invoiceNotFound(invoiceID)
	}
	if err != nil {
		return wire.InvoiceDetail{}, err
	}
	if h.status != "confirmed" {
		return wire.InvoiceDetail{}, &Refused{Status: 409, Code: "invoice_not_confirmed",
			Detail: "only a confirmed invoice's line changes kind here: set a draft's line kind in its lines"}
	}
	if !uuidText.MatchString(lineID) {
		return wire.InvoiceDetail{}, owedLineNotFound(lineID)
	}
	found, err := collect(ctx, tx, scanLine, lineSelect+` WHERE id = $1::uuid AND invoice_id = $2::uuid FOR UPDATE`,
		lineID, invoiceID)
	if err != nil {
		return wire.InvoiceDetail{}, err
	}
	if len(found) == 0 {
		return wire.InvoiceDetail{}, owedLineNotFound(lineID)
	}
	l := found[0]
	var links int
	if err := tx.QueryRow(ctx, `SELECT count(*)::int FROM invoice_line_links WHERE line_id = $1::uuid`, lineID).
		Scan(&links); err != nil {
		return wire.InvoiceDetail{}, err
	}
	linked := &Refused{Status: 409, Code: "line_linked",
		Detail: fmt.Sprintf("the line has links: remove them first, since a %s line takes none", in.Kind),
		Fields: map[string]any{"links": links}}
	if toStock {
		if l.Kind != "expense" {
			return wire.InvoiceDetail{}, &Refused{Status: 409, Code: "line_not_expense",
				Detail: fmt.Sprintf("a %s line: only an expense line is made stock or asset", l.Kind),
				Fields: map[string]any{"kind": l.Kind}}
		}
		if links > 0 {
			return wire.InvoiceDetail{}, linked
		}
		if err := c.makeStock(ctx, tx, h, shop, l, in, adopt, by); err != nil {
			return wire.InvoiceDetail{}, err
		}
		return InvoiceGet(ctx, tx, invoiceID)
	}
	if l.Kind != in.Kind {
		if l.Kind != personalKind && l.Kind != "expense" {
			return wire.InvoiceDetail{}, &Refused{Status: 409, Code: "line_made_stock",
				Detail: fmt.Sprintf("a %s line made stock: only an expense line is marked personal", l.Kind),
				Fields: map[string]any{"kind": l.Kind}}
		}
		if links > 0 {
			return wire.InvoiceDetail{}, linked
		}
		if _, err := tx.Exec(ctx, `UPDATE invoice_lines SET kind = $2, updated_at = now() WHERE id = $1::uuid`,
			lineID, in.Kind); err != nil {
			return wire.InvoiceDetail{}, err
		}
	}
	return InvoiceGet(ctx, tx, invoiceID)
}

// makeStock makes a confirmed expense line of no links a stock or an asset line of the
// item in.ItemID, as the confirm's line (Confirmer.line) would have: the confirm's refusals
// for the supplier and the currency (receivable) and the item (itemReceivable); bad_input
// when the line names another item; the line's offer and its price point when the confirm
// made none (an expense line with no item); then the line's kind, item, adopt_ids and
// received_at (in.ReceivedAt, else today, UTC); then its adopted rows locked and its stock
// adopted and received (Confirmer.stock) at its unit cost, on in.ReceivedAt, else today. An
// adopted row made by hand takes the line and its unit cost, as at a confirm.
func (c Confirmer) makeStock(ctx context.Context, tx pgx.Tx, h confirmHead, shop string, l wire.InvoiceLine, in wire.LineKindIn, adopt []string, by Actor) error {
	itemID := strings.ToLower(*in.ItemID)
	if l.ItemID != nil && *l.ItemID != itemID {
		return badInput("line %d names item %s: a stock or an asset line keeps it", l.Position, *l.ItemID)
	}
	if err := c.receivable(ctx, tx, h, shop); err != nil {
		return err
	}
	if err := itemReceivable(ctx, tx, l.Position, itemID); err != nil {
		return err
	}
	run := &confirmRun{head: h, shop: shop, by: by, made: map[string]string{}, newTypes: []string{}}
	var priced bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM offer_price_points WHERE invoice_line_id = $1::uuid)`, l.ID).
		Scan(&priced); err != nil {
		return err
	}
	offerID := l.OfferID
	billed, received, _ := lineUnits(l)
	if !priced {
		id, pack, err := lineOffer(ctx, tx, h.supplierID, l, itemID)
		if err != nil {
			return err
		}
		if err := c.pricePoint(ctx, tx, run, l, itemID, id, billed, pack); err != nil {
			return err
		}
		offerID = &id
	}
	day := time.Now().UTC().Format(time.DateOnly)
	if in.ReceivedAt != nil {
		day = *in.ReceivedAt
	}
	if _, err := tx.Exec(ctx, `UPDATE invoice_lines SET kind = $2, item_id = $3::uuid, offer_id = $4::uuid,
		adopt_ids = $5::uuid[], received_at = $6::date, updated_at = now() WHERE id = $1::uuid`,
		l.ID, in.Kind, itemID, offerID, adopt, day); err != nil {
		return lineRangeErr(err, l.ID)
	}
	if in.ReceivedAt == nil {
		// A term the receive makes starts on the day the line became stock (Confirmer.receive).
		run.head.date = day
	}
	part := l
	part.Kind, part.ItemID, part.AdoptIDs, part.ReceivedAt = in.Kind, &itemID, adopt, in.ReceivedAt
	if err := lockAdopted(ctx, tx, []wire.InvoiceLine{part}); err != nil {
		return err
	}
	return atLine(l.Position, c.stock(ctx, tx, run, part, itemID, received, unitCostOf(l, h.currency)))
}
