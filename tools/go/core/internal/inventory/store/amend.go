package store

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"slices"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/assistantcost"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/handlers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/money"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The amend of a confirmed invoice (#9006 K3, plan Task 10; spec §6.7 "Amending a confirmed
// invoice"): a person adds the lines a confirm left out and re-enters the header to the
// full receipt. The confirmed lines keep their allocated cost, so their stock keeps its
// cost; only the tax and shipping that no line holds yet are spread, over the new lines.
// With respread every line is re-allocated, and each lot, unit and spool whose cost
// changes takes the new cost and is listed for "Re-cost past uses" (Recost).

// amendRefKind is the ref kind of the ledger event an amend books on a spool whose cost
// it changes; the ref id is the amend's key, so each amend books its own event.
const amendRefKind = "invoice_amend"

// Amend amends the confirmed invoice invoiceID in the caller's transaction. key is the
// amend's idempotency key. In order: the header FOR UPDATE (invoice_not_found,
// invoice_not_confirmed), the body's checks, the new header, the new lines after the
// others (each received on the invoice's date unless it gives its own received_at); then
// the money: without respread the new lines take the tax and shipping that no confirmed
// line holds (TaxPerLine, Allocate; invoice_personal_shipping, spreadNew), with respread
// every line is recomputed (recompute). Then the reconcile (invoice_not_reconciled, with difference), the values of
// the $0 lines it adds, or changes and that have an offer (zeroCostValues, as the
// confirm's), the new lines'
// confirm (Confirmer.line), and with respread each changed line's stock re-costed
// (recostLine) and its consumer rows written again (WriteConsumers). A refusal rolls back
// everything (the caller's savepoint, Write).
func (c Confirmer) Amend(ctx context.Context, tx pgx.Tx, invoiceID, shop, key string, body wire.InvoiceAmend, by Actor) (wire.InvoiceAmended, error) {
	var h confirmHead
	if !uuidText.MatchString(invoiceID) {
		return wire.InvoiceAmended{}, invoiceNotFound(invoiceID)
	}
	err := tx.QueryRow(ctx, `SELECT id::text, supplier_id::text, status, currency, invoice_date::text, shipping::text,
		total::text FROM invoices WHERE id = $1::uuid FOR UPDATE`, invoiceID).
		Scan(&h.id, &h.supplierID, &h.status, &h.currency, &h.date, &h.shipping, &h.total)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.InvoiceAmended{}, invoiceNotFound(invoiceID)
	}
	if err != nil {
		return wire.InvoiceAmended{}, err
	}
	if h.status != "confirmed" {
		return wire.InvoiceAmended{}, &Refused{Status: 409, Code: "invoice_not_confirmed",
			Detail: "only a confirmed invoice is amended: edit a draft's header and lines, then confirm it"}
	}
	subtotal, err := moneyOf("subtotal", body.Subtotal)
	if err != nil {
		return wire.InvoiceAmended{}, err
	}
	tax, err := moneyOf("tax", body.Tax)
	if err != nil {
		return wire.InvoiceAmended{}, err
	}
	shipping, err := moneyOf("shipping", body.Shipping)
	if err != nil {
		return wire.InvoiceAmended{}, err
	}
	total := new(big.Rat).Add(subtotal, tax)
	total.Add(total, shipping)
	if body.Total != nil {
		if total, err = moneyOf("total", *body.Total); err != nil {
			return wire.InvoiceAmended{}, err
		}
	}
	rows, err := checkLines(ctx, tx, h.supplierID, body.Lines)
	if err != nil {
		return wire.InvoiceAmended{}, err
	}
	// A new line came with the receipt: it is received on the invoice's date unless it gives
	// its own (#9277).
	for i := range rows {
		if rows[i].receivedAt == nil {
			rows[i].receivedAt = &h.date
		}
	}
	if len(rows) > 0 {
		if err := c.receivable(ctx, tx, h, shop); err != nil {
			return wire.InvoiceAmended{}, err
		}
	}
	old, err := collect(ctx, tx, scanLine, lineSelect+` WHERE invoice_id = $1::uuid ORDER BY position`, invoiceID)
	if err != nil {
		return wire.InvoiceAmended{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE invoices SET subtotal = $2::numeric, tax = $3::numeric, shipping = $4::numeric,
		total = $5::numeric, updated_at = now() WHERE id = $1::uuid`,
		invoiceID, money4(subtotal), money4(tax), money4(shipping), money4(total)); err != nil {
		return wire.InvoiceAmended{}, rangeErr(err)
	}
	first := 1
	if len(old) > 0 {
		first = old[len(old)-1].Position + 1
	}
	newIDs, err := insertLines(ctx, tx, invoiceID, first, rows)
	if err != nil {
		return wire.InvoiceAmended{}, err
	}
	if body.Respread {
		err = recompute(ctx, tx, invoiceID)
	} else {
		err = spreadNew(ctx, tx, old, newIDs, rows, tax, shipping)
	}
	if err != nil {
		return wire.InvoiceAmended{}, err
	}
	lines, err := collect(ctx, tx, scanLine, lineSelect+` WHERE invoice_id = $1::uuid ORDER BY position`, invoiceID)
	if err != nil {
		return wire.InvoiceAmended{}, err
	}
	if err := reconciles(total, shipping, lines); err != nil {
		return wire.InvoiceAmended{}, err
	}
	h.shipping, h.total = money4(shipping), money4(total)
	was := map[string]wire.InvoiceLine{}
	for _, l := range old {
		was[l.ID] = l
	}
	// touched is each line the amend adds, and each line with an offer whose line total it
	// changes: recostLine writes a price point, and so uses a $0 line's values, only for
	// such a line (#9435).
	var added, touched []wire.InvoiceLine
	for _, l := range lines {
		before, ok := was[l.ID]
		if !ok {
			added = append(added, l)
		}
		if !ok || (before.LineTotal != l.LineTotal && l.OfferID != nil) {
			touched = append(touched, l)
		}
	}
	values, err := zeroCostValues(ctx, tx, touched, body.ZeroCost)
	if err != nil {
		return wire.InvoiceAmended{}, err
	}
	if err := lockAdopted(ctx, tx, added); err != nil {
		return wire.InvoiceAmended{}, err
	}
	run := &confirmRun{head: h, shop: shop, by: by, made: map[string]string{}, newTypes: []string{}, zero: values}
	for _, l := range added {
		if err := c.line(ctx, tx, run, l); err != nil {
			return wire.InvoiceAmended{}, atLine(l.Position, err)
		}
	}
	out := wire.InvoiceAmended{NewTypeIDs: run.newTypes, Changed: []wire.CostChange{}, Allocations: []wire.Allocation{}}
	for _, l := range lines {
		a := wire.Allocation{LineID: l.ID, Position: l.Position, New: l.AllocatedCost}
		before, ok := was[l.ID]
		if ok {
			a.Old = &before.AllocatedCost
		}
		out.Allocations = append(out.Allocations, a)
		if !ok || numeric(before.AllocatedCost).Cmp(numeric(l.AllocatedCost)) == 0 && before.LineTotal == l.LineTotal {
			continue
		}
		changed, err := recostLine(ctx, tx, run, key, before, l)
		if err != nil {
			return wire.InvoiceAmended{}, atLine(l.Position, err)
		}
		out.Changed = append(out.Changed, changed...)
		if l.Kind == "expense" {
			if err := WriteConsumers(ctx, tx, l, by); err != nil {
				return wire.InvoiceAmended{}, atLine(l.Position, err)
			}
		}
	}
	out.InvoiceDetail, err = InvoiceGet(ctx, tx, invoiceID)
	return out, err
}

// receivable is the confirm's refusals for the supplier and the currency, which an amend
// that adds lines meets too.
func (Confirmer) receivable(ctx context.Context, tx pgx.Tx, h confirmHead, shop string) error {
	var archived bool
	if err := tx.QueryRow(ctx, `SELECT archived_at IS NOT NULL FROM suppliers WHERE id = $1::uuid FOR SHARE`, h.supplierID).
		Scan(&archived); err != nil {
		return err
	}
	if archived {
		return &Refused{Status: 409, Code: "invoice_supplier_archived",
			Detail: "the supplier is archived: restore it or move the invoice to another"}
	}
	if h.currency != shop {
		return &Refused{Status: 409, Code: "invoice_currency",
			Detail: fmt.Sprintf("the invoice is in %s but the shop's currency is %s: change the shop's currency or retype the invoice",
				h.currency, shop),
			Fields: map[string]any{"currency": h.currency, "shop": shop}}
	}
	return nil
}

// spreadNew is the amend without respread: the new lines take the header tax that the
// confirmed lines' taxes do not hold (spread by subtotal, unless every new line gives its
// own) and the header shipping that the confirmed lines' allocations do not hold (spread
// by line total over the new lines that are not personal, allocate). The confirmed lines
// do not change. When that shipping is more than 0, every new line is personal and a
// confirmed line is not, no line can take it: a personal line takes no shipping while the
// invoice has a business line (409 invoice_personal_shipping; a respread puts it on the
// business lines).
func spreadNew(ctx context.Context, tx pgx.Tx, old []wire.InvoiceLine, ids []string, rows []lineRow, tax, shipping *big.Rat) error {
	if len(rows) == 0 {
		return nil
	}
	taxLeft, shipLeft := new(big.Rat).Set(tax), new(big.Rat).Set(shipping)
	for _, l := range old {
		taxLeft.Sub(taxLeft, numeric(l.LineTax))
		shipLeft.Sub(shipLeft, new(big.Rat).Sub(numeric(l.AllocatedCost), numeric(l.LineTotal)))
	}
	if taxLeft.Sign() < 0 {
		taxLeft = new(big.Rat)
	}
	if shipLeft.Sign() < 0 {
		shipLeft = new(big.Rat)
	}
	subtotals, given := make([]*big.Rat, len(rows)), make([]*big.Rat, len(rows))
	for i, r := range rows {
		subtotals[i], given[i] = r.subtotal, r.tax
	}
	taxes, basis, err := money.TaxPerLine(subtotals, given, taxLeft)
	if err != nil {
		return moneyRefusal(err)
	}
	totals, personal := make([]*big.Rat, len(rows)), make([]bool, len(rows))
	allPersonal := true
	for i, r := range rows {
		totals[i] = new(big.Rat).Add(subtotals[i], taxes[i])
		personal[i] = r.kind == personalKind
		allPersonal = allPersonal && personal[i]
	}
	if allPersonal && shipLeft.Sign() > 0 && slices.ContainsFunc(old, func(l wire.InvoiceLine) bool { return l.Kind != personalKind }) {
		return &Refused{Status: 409, Code: "invoice_personal_shipping",
			Detail: fmt.Sprintf("%s of shipping goes on no line: every new line is personal, and a personal line takes no shipping "+
				"while the invoice has a business line; add a business line, or amend with respread", money.String(shipLeft)),
			Fields: map[string]any{"shipping": money.String(shipLeft)}}
	}
	costs, err := allocate(totals, personal, shipLeft)
	if err != nil {
		return moneyRefusal(err)
	}
	for i, id := range ids {
		if _, err := tx.Exec(ctx, `UPDATE invoice_lines SET line_tax = $1::numeric, line_total = $2::numeric,
			allocated_cost = $3::numeric, tax_basis = $4, updated_at = now() WHERE id = $5::uuid`,
			money.String(taxes[i]), money.String(totals[i]), money.String(costs[i]), basis, id); err != nil {
			return lineRangeErr(err, id)
		}
	}
	return nil
}

// reconciles is the amend's reconcile: the total is within the tolerance of the lines'
// totals plus shipping (as the confirm's), and of the lines' allocated costs, so no tax
// or shipping is left that no line holds. invoice_not_reconciled with the difference.
func reconciles(total, shipping *big.Rat, lines []wire.InvoiceLine) error {
	totals, allocated := make([]*big.Rat, len(lines)), new(big.Rat)
	for i, l := range lines {
		totals[i] = numeric(l.LineTotal)
		allocated.Add(allocated, numeric(l.AllocatedCost))
	}
	diff := money.Difference(total, totals, shipping)
	if abs(diff).Cmp(money.Tolerance) <= 0 {
		diff = money.Quantize(new(big.Rat).Sub(total, allocated))
	}
	if abs(diff).Cmp(money.Tolerance) > 0 {
		return &Refused{Status: 409, Code: "invoice_not_reconciled",
			Detail: fmt.Sprintf("the total is %s away from the lines plus shipping; an amend needs it within %s",
				money.String(diff), money.String(money.Tolerance)),
			Fields: map[string]any{"difference": money.String(diff)}}
	}
	return nil
}

// unitCostOf is a line's unit cost in minor units: its allocated cost over what it received
// and what it owes (ruling 4, #8778 Ruling D7), at six places. The confirm, the amend's
// re-cost and a receive of owed units each take it.
func unitCostOf(l wire.InvoiceLine, currency string) *big.Rat {
	_, received, owed := lineUnits(l)
	scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(assistantcost.MinorExponent(currency))), nil)
	return six(new(big.Rat).Quo(new(big.Rat).Mul(numeric(l.AllocatedCost), new(big.Rat).SetInt(scale)),
		new(big.Rat).Add(received, owed)))
}

// linesCost reports whether a spool's stored cost per kg is the one a unit cost of
// unitMinor gives over label grams: was (half to even, handlers.UnitCostPerKg), or the same
// exact value rounded half up (`money.Quantize`), which an earlier rounding stored.
// Either is the line's cost, not a person's own.
func linesCost(stored string, was wire.Decimal, unitMinor *big.Rat, currency string, label int64) bool {
	if numeric(stored).Cmp(numeric(string(was))) == 0 {
		return true
	}
	scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(assistantcost.MinorExponent(currency))), nil)
	grams := new(big.Rat).Mul(new(big.Rat).SetInt(scale), big.NewRat(label, 1))
	exact := new(big.Rat).Quo(new(big.Rat).Mul(unitMinor, big.NewRat(1000, 1)), grams)
	return numeric(stored).Cmp(money.Quantize(exact)) == 0
}

// recostLine gives what a re-spread line received or adopted its new unit cost: each lot
// (SetLotCost) and unit whose cost differs, and each spool whose cost per kg is still the
// one the old unit cost gave (a person's own cost per kg stays theirs, R-K3-4), with an
// `edited` event that names the amend. The line's price point takes its new line total, or
// for a $0 line the offer value the person gave (zeroPrice). It answers every row it
// changed.
func recostLine(ctx context.Context, tx pgx.Tx, run *confirmRun, key string, before, after wire.InvoiceLine) ([]wire.CostChange, error) {
	h, by := run.head, run.by
	oldCost, newCost := unitCostOf(before, h.currency), unitCostOf(after, h.currency)
	out := []wire.CostChange{}
	type costRow struct{ kind, id, cost string }
	rows, err := collect(ctx, tx, func(r pgx.Row) (costRow, error) {
		var c costRow
		return c, r.Scan(&c.kind, &c.id, &c.cost)
	}, `SELECT 'lot', id::text, unit_cost_minor::text FROM stock_lots WHERE invoice_line_id = $1::uuid
		UNION ALL SELECT 'unit', id::text, cost_minor::text FROM stock_units WHERE invoice_line_id = $1::uuid
		ORDER BY 1, 2`, after.ID)
	if err != nil {
		return nil, err
	}
	for _, r := range rows {
		if numeric(r.cost).Cmp(newCost) == 0 {
			continue
		}
		if r.kind == "lot" {
			if _, err := SetLotCost(ctx, tx, r.id, wire.Decimal(arg(newCost))); err != nil {
				return nil, err
			}
		} else if _, err := tx.Exec(ctx, `UPDATE stock_units SET cost_minor = $2::numeric, cost_unknown = false
			WHERE id = $1::uuid`, r.id, arg(newCost)); err != nil {
			return nil, err
		}
		out = append(out, wire.CostChange{Kind: r.kind, ID: r.id, LineID: after.ID, OldUnitCost: text(numeric(r.cost)),
			NewUnitCost: text(newCost)})
	}
	type spoolRow struct {
		id    string
		cost  *string
		label *int64
	}
	spools, err := collect(ctx, tx, func(r pgx.Row) (spoolRow, error) {
		var s spoolRow
		return s, r.Scan(&s.id, &s.cost, &s.label)
	}, `SELECT s.id::text, s.cost_per_kg::text, coalesce(nullif(s.label_weight_g, 0), t.label_weight_g)
		FROM filament_spools s LEFT JOIN filament_spool_types t ON t.id = s.type_id
		WHERE s.invoice_line_id = $1::uuid ORDER BY s.number`, after.ID)
	if err != nil {
		return nil, err
	}
	for _, s := range spools {
		if s.label == nil || s.cost == nil {
			continue
		}
		was := handlers.UnitCostPerKg(wire.Unit{CostMinor: arg(oldCost)}, h.currency, *s.label)
		now := handlers.UnitCostPerKg(wire.Unit{CostMinor: arg(newCost)}, h.currency, *s.label)
		if was == nil || now == nil || !linesCost(*s.cost, *was, oldCost, h.currency, *s.label) || *was == *now {
			continue
		}
		if _, err := tx.Exec(ctx, `UPDATE filament_spools SET cost_per_kg = $2::numeric, updated_at = now() WHERE id = $1::uuid`,
			s.id, string(*now)); err != nil {
			return nil, err
		}
		ref := wire.SpoolRef{Kind: amendRefKind, ID: key, Actor: "invoice:" + h.id}
		if err := record(ctx, tx, s.id, spoolEvent{kind: "edited", ref: ref,
			data: map[string]any{"changes": map[string]any{"cost_per_kg": []any{money.String(numeric(*s.cost)), string(*now)}}}},
			by); err != nil {
			return nil, err
		}
		out = append(out, wire.CostChange{Kind: "spool", ID: s.id, LineID: after.ID, OldUnitCost: money.String(numeric(*s.cost)),
			NewUnitCost: string(*now)})
	}
	if before.LineTotal != after.LineTotal && after.OfferID != nil {
		var pack string
		if err := tx.QueryRow(ctx, `SELECT pack_size::text FROM supplier_offers WHERE id = $1::uuid`, *after.OfferID).
			Scan(&pack); err != nil {
			return nil, err
		}
		billed := new(big.Rat).Mul(big.NewRat(int64(after.Quantity), 1), numeric(after.PackSize))
		per, err := money.PricePerPack(numeric(after.LineTotal), billed, numeric(pack))
		if err != nil {
			return nil, moneyRefusal(err)
		}
		price := money.String(per)
		if v, ok := run.zero[after.Position]; ok && after.ItemID != nil {
			if price, err = zeroPrice(ctx, tx, by, h.currency, *after.ItemID, v); err != nil {
				return nil, err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE offer_price_points SET price = $2::numeric WHERE invoice_line_id = $1::uuid`,
			after.ID, price); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// InvoicesReview is the back-fill's review query (spec §6.7): the confirmed invoices whose
// header subtotal or tax is off the sum of their lines by more than the reconcile
// tolerance, or whose note starts "Not filament:" (the interim rule of #7648), newest
// first.
func InvoicesReview(ctx context.Context, q Querier) ([]wire.Invoice, error) {
	return collect(ctx, q, scanInvoice, invoiceSelect+`
		WHERE i.status = 'confirmed' AND (i.note LIKE 'Not filament:%'
			OR abs(i.subtotal - coalesce((SELECT sum(l.line_subtotal) FROM invoice_lines l WHERE l.invoice_id = i.id), 0))
				> $1::numeric
			OR abs(i.tax - coalesce((SELECT sum(l.line_tax) FROM invoice_lines l WHERE l.invoice_id = i.id), 0)) > $1::numeric)
		ORDER BY i.invoice_date DESC, i.created_at DESC, i.id`, money.String(money.Tolerance))
}
