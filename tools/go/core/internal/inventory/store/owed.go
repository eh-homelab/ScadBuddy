package store

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// Owed units (#8778 Ruling D7, design §4.3 C): a line's back-order. The line's unit cost
// is its allocated cost over what it received and what it owes (unitCostOf), so the units
// that came do not carry the owed units' cost. ReceiveOwed receives owed units later at
// that cost.

// OwedMigration is the API's migration that adds invoice_lines.owed_units. Until the API
// has applied it, core reads every line's owed units as 0 (lineSelect) and refuses a line
// that owes units (owedReady).
const OwedMigration = "20261205T0118Z_invoice_lines_owed_units"

// owedReady is nil once the API's ledger lists OwedMigration, else 503
// owed_units_unavailable.
func owedReady(ctx context.Context, q Querier) error {
	var applied bool
	if err := q.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM scadbuddy_migrations WHERE id = $1)`, OwedMigration).
		Scan(&applied); err != nil {
		return err
	}
	if !applied {
		return &Refused{Status: 503, Code: "owed_units_unavailable",
			Detail: "owed units wait for the API's database migration"}
	}
	return nil
}

func owedLineNotFound(id string) error {
	return &Refused{Status: 404, Code: "invoice_line_not_found", Detail: fmt.Sprintf("the invoice has no line %s", id)}
}

// ReceiveOwed is POST /inventory/invoices/{invoice_id}/lines/{line_id}/receive-owed: in.Units
// of the line's owed units came. In order: the body's checks (bad_input); the invoice FOR
// UPDATE (invoice_not_found, invoice_not_confirmed); the line FOR UPDATE
// (invoice_line_not_found); more_than_owed (with owed_units); the confirm's refusals for
// the supplier, the currency and the item (itemReceivable); then, as the confirm's line,
// the adopted rows locked, then adopted and the rest received (Confirmer.stock) at the
// line's unit cost, on in.ReceivedAt, else today (UTC); then
// the line owes in.Units less and has received in.Units more, and its adopt_ids name the
// adopted rows too. It answers the line, whose made holds only what this receive made or
// adopted. The caller's savepoint (Write) rolls back a refusal, and its key makes a repeat
// answer the first.
func (c Confirmer) ReceiveOwed(ctx context.Context, tx pgx.Tx, invoiceID, lineID, shop string, in wire.ReceiveOwedIn, by Actor) (wire.InvoiceLine, error) {
	if !uuidText.MatchString(invoiceID) {
		return wire.InvoiceLine{}, invoiceNotFound(invoiceID)
	}
	if !uuidText.MatchString(lineID) {
		return wire.InvoiceLine{}, owedLineNotFound(lineID)
	}
	units, err := decimal(in.Units)
	if err != nil || units.Sign() <= 0 || units.Cmp(six(units)) != 0 {
		return wire.InvoiceLine{}, badInput("units is above 0 with at most six places: %s", in.Units)
	}
	if in.ReceivedAt != nil {
		if err := receivedDateOf(*in.ReceivedAt); err != nil {
			return wire.InvoiceLine{}, err
		}
	}
	adopt, err := adoptIDsOf(in.AdoptIDs)
	if err != nil {
		return wire.InvoiceLine{}, err
	}
	var h confirmHead
	err = tx.QueryRow(ctx, `SELECT id::text, supplier_id::text, status, currency, invoice_date::text, shipping::text,
		total::text FROM invoices WHERE id = $1::uuid FOR UPDATE`, invoiceID).
		Scan(&h.id, &h.supplierID, &h.status, &h.currency, &h.date, &h.shipping, &h.total)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.InvoiceLine{}, invoiceNotFound(invoiceID)
	}
	if err != nil {
		return wire.InvoiceLine{}, err
	}
	if h.status != "confirmed" {
		return wire.InvoiceLine{}, &Refused{Status: 409, Code: "invoice_not_confirmed",
			Detail: "owed units are received on a confirmed invoice: a draft's line says what came"}
	}
	found, err := collect(ctx, tx, scanLine, lineSelect+` WHERE id = $1::uuid AND invoice_id = $2::uuid FOR UPDATE`,
		lineID, invoiceID)
	if err != nil {
		return wire.InvoiceLine{}, err
	}
	if len(found) == 0 {
		return wire.InvoiceLine{}, owedLineNotFound(lineID)
	}
	l := found[0]
	if _, _, owed := lineUnits(l); units.Cmp(owed) > 0 {
		return wire.InvoiceLine{}, &Refused{Status: 409, Code: "more_than_owed",
			Detail: fmt.Sprintf("line %d owes %s units, fewer than %s", l.Position, l.OwedUnits, text(units)),
			Fields: map[string]any{"owed_units": l.OwedUnits}}
	}
	if err := c.receivable(ctx, tx, h, shop); err != nil {
		return wire.InvoiceLine{}, err
	}
	if l.ItemID == nil {
		return wire.InvoiceLine{}, lineRefused(l.Position, "it names no item")
	}
	if err := itemReceivable(ctx, tx, l.Position, *l.ItemID); err != nil {
		return wire.InvoiceLine{}, err
	}
	before, err := madeIDs(ctx, tx, lineID)
	if err != nil {
		return wire.InvoiceLine{}, err
	}
	unitCost := unitCostOf(l, h.currency)
	if in.ReceivedAt == nil {
		// A term the receive makes starts on the day it came (Confirmer.receive).
		h.date = time.Now().UTC().Format(time.DateOnly)
	}
	part := l
	part.AdoptIDs, part.ReceivedAt = adopt, in.ReceivedAt
	run := &confirmRun{head: h, shop: shop, by: by, made: map[string]string{}, newTypes: []string{}}
	if err := lockAdopted(ctx, tx, []wire.InvoiceLine{part}); err != nil {
		return wire.InvoiceLine{}, err
	}
	if err := c.stock(ctx, tx, run, part, *l.ItemID, units, unitCost); err != nil {
		return wire.InvoiceLine{}, atLine(l.Position, err)
	}
	if _, err := tx.Exec(ctx, `UPDATE invoice_lines SET owed_units = owed_units - $2::numeric,
		received_units = coalesce(received_units, quantity * pack_size) + $2::numeric,
		adopt_ids = adopt_ids || $3::uuid[], updated_at = now() WHERE id = $1::uuid`,
		lineID, arg(units), adopt); err != nil {
		return wire.InvoiceLine{}, lineRangeErr(err, lineID)
	}
	lines, err := collect(ctx, tx, scanLine, lineSelect+` WHERE id = $1::uuid`, lineID)
	if err != nil {
		return wire.InvoiceLine{}, err
	}
	if err := withMadeAndLinks(ctx, tx, lines); err != nil {
		return wire.InvoiceLine{}, err
	}
	out := lines[0]
	out.Made = slices.DeleteFunc(out.Made, func(m wire.Made) bool { return before[m.ID] })
	return out, nil
}

// adoptIDsOf is a body's adopt_ids in lower case: bad_input for more than adoptMax or an
// entry that is not a UUID.
func adoptIDsOf(ids []string) ([]string, error) {
	if len(ids) > adoptMax {
		return nil, badInput("adopt_ids names at most %d rows", adoptMax)
	}
	adopt := make([]string, 0, len(ids))
	for _, id := range ids {
		if !uuidText.MatchString(id) {
			return nil, badInput("an adopt_ids entry is not a UUID: %q", id)
		}
		adopt = append(adopt, strings.ToLower(id))
	}
	return adopt, nil
}

// madeIDs is the ids of what the line made or adopted so far (its lots and units).
func madeIDs(ctx context.Context, tx pgx.Tx, lineID string) (map[string]bool, error) {
	rows, err := tx.Query(ctx, `SELECT id::text FROM stock_lots WHERE invoice_line_id = $1::uuid
		UNION ALL SELECT id::text FROM stock_units WHERE invoice_line_id = $1::uuid`, lineID)
	if err != nil {
		return nil, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, err
	}
	out := map[string]bool{}
	for _, id := range ids {
		out[id] = true
	}
	return out, nil
}
