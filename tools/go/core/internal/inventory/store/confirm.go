package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/handlers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/money"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The confirm (#9006 K3, plan Task 8): one transaction that turns a draft into stock,
// offers and price points, for lines of every kind. It ports filament/invoices.py confirm:
// its refusals, the sorted lock of the rows the lines adopt, and a confirmed invoice that
// answers itself with no writes. A line differs by its kind (stock, asset, expense or
// personal) and by its item's receive step, never by the item's kind (design §2).

// Receiver is the base flow's receive step (flow.Flow.Receive), which the confirm runs on
// each stock or asset line's item. The store does not import the flow, which imports it.
type Receiver func(ctx context.Context, tx pgx.Tx, itemID string, in handlers.ReceiveIn) (handlers.ReceiveOut, error)

// Confirmer is the confirm over the items store (a proposed item's create) and the base
// flow's receive step.
type Confirmer struct {
	Items   *Items
	Receive Receiver
}

// lineRefused is a line that cannot be confirmed: 409 invoice_line_refused, with the
// line's position.
func lineRefused(position int, format string, args ...any) error {
	return &Refused{Status: 409, Code: "invoice_line_refused",
		Detail: fmt.Sprintf("line %d: %s", position, fmt.Sprintf(format, args...)), Fields: map[string]any{"position": position}}
}

// itemReceivable locks the line's item FOR SHARE and refuses the line when the item is
// gone or archived. The confirm and a receive of owed units (ReceiveOwed) take it.
func itemReceivable(ctx context.Context, tx pgx.Tx, position int, itemID string) error {
	var archived bool
	err := tx.QueryRow(ctx, `SELECT archived_at IS NOT NULL FROM items WHERE id = $1::uuid FOR SHARE`, itemID).Scan(&archived)
	if errors.Is(err, pgx.ErrNoRows) {
		return lineRefused(position, "its item no longer exists")
	}
	if err != nil {
		return err
	}
	if archived {
		return lineRefused(position, "its item is archived: restore it or choose another")
	}
	return nil
}

// linePrice is the line's price for one pack of its offer: its total over the billed
// units, times the offer's pack. A price that cannot be worked out refuses the line.
func linePrice(l wire.InvoiceLine, billed, offerPack *big.Rat) (string, error) {
	price, err := money.PricePerPack(numeric(l.LineTotal), billed, offerPack)
	if err != nil {
		return "", lineRefused(l.Position, "its price point cannot be worked out (%v)", err)
	}
	return money.String(price), nil
}

// atLine gives a refusal from one of the line's steps the line's position; it keeps the
// refusal's code and status. A refusal that names the line (lineRefused) and any other error
// are returned as they are.
func atLine(position int, err error) error {
	var r *Refused
	if !errors.As(err, &r) {
		return err
	}
	if _, named := r.Fields["position"]; named {
		return err
	}
	out := *r
	out.Detail = fmt.Sprintf("line %d: %s", position, r.Detail)
	out.Fields = map[string]any{"position": position}
	for k, v := range r.Fields {
		out.Fields[k] = v
	}
	return &out
}

// confirmHead is the invoice's header, FOR UPDATE.
type confirmHead struct {
	id, supplierID, status, currency, date string
	shipping, total                        string
}

// confirmRun is what one confirm made so far: a proposed item's key gives the item that an
// earlier line made, so two lines that propose one item share it.
type confirmRun struct {
	head     confirmHead
	shop     string
	by       Actor
	made     map[string]string
	newTypes []string
	// zero is each $0 line's values, by position (zeroCostValues).
	zero map[int]wire.ZeroCostValue
}

// Confirm is invoices.py confirm for an invoice of any lines. In order: the header, FOR
// UPDATE (a confirmed invoice answers itself, made false, with no writes); the refusals
// invoice_no_lines, invoice_supplier_archived, invoice_currency and invoice_not_reconciled
// (with difference); the $0 lines' values (zeroCostValues); one sorted lock of every
// adopted spool, unit and lot; then each line by position (Confirmer.line); then the
// invoice's status. A refusal of a line names its position, and the caller's savepoint
// (Write) rolls back everything before it.
func (c Confirmer) Confirm(ctx context.Context, tx pgx.Tx, invoiceID, shop string, zero []wire.ZeroCostValue, by Actor) (wire.InvoiceConfirmed, bool, error) {
	var h confirmHead
	if !uuidText.MatchString(invoiceID) {
		return wire.InvoiceConfirmed{}, false, invoiceNotFound(invoiceID)
	}
	err := tx.QueryRow(ctx, `SELECT id::text, supplier_id::text, status, currency, invoice_date::text, shipping::text,
		total::text FROM invoices WHERE id = $1::uuid FOR UPDATE`, invoiceID).
		Scan(&h.id, &h.supplierID, &h.status, &h.currency, &h.date, &h.shipping, &h.total)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.InvoiceConfirmed{}, false, invoiceNotFound(invoiceID)
	}
	if err != nil {
		return wire.InvoiceConfirmed{}, false, err
	}
	if h.status == "confirmed" {
		d, err := InvoiceGet(ctx, tx, invoiceID)
		return wire.InvoiceConfirmed{InvoiceDetail: d, NewTypeIDs: []string{}}, false, err
	}
	lines, err := collect(ctx, tx, scanLine, lineSelect+` WHERE invoice_id = $1::uuid ORDER BY position`, invoiceID)
	if err != nil {
		return wire.InvoiceConfirmed{}, false, err
	}
	if len(lines) == 0 {
		return wire.InvoiceConfirmed{}, false, &Refused{Status: 409, Code: "invoice_no_lines",
			Detail: "an invoice with no lines cannot be confirmed"}
	}
	var archived bool
	if err := tx.QueryRow(ctx, `SELECT archived_at IS NOT NULL FROM suppliers WHERE id = $1::uuid FOR SHARE`, h.supplierID).
		Scan(&archived); err != nil {
		return wire.InvoiceConfirmed{}, false, err
	}
	if archived {
		return wire.InvoiceConfirmed{}, false, &Refused{Status: 409, Code: "invoice_supplier_archived",
			Detail: "the supplier is archived: restore it or move the invoice to another"}
	}
	if h.currency != shop {
		return wire.InvoiceConfirmed{}, false, &Refused{Status: 409, Code: "invoice_currency",
			Detail: fmt.Sprintf("the invoice is in %s but the shop's currency is %s: change the shop's currency or retype the invoice",
				h.currency, shop),
			Fields: map[string]any{"currency": h.currency, "shop": shop}}
	}
	totals := make([]*big.Rat, len(lines))
	for i, l := range lines {
		totals[i] = numeric(l.LineTotal)
	}
	if diff := money.Difference(numeric(h.total), totals, numeric(h.shipping)); abs(diff).Cmp(money.Tolerance) > 0 {
		return wire.InvoiceConfirmed{}, false, &Refused{Status: 409, Code: "invoice_not_reconciled",
			Detail: fmt.Sprintf("the total is %s away from the lines plus shipping; confirm needs it within %s",
				money.String(diff), money.String(money.Tolerance)),
			Fields: map[string]any{"difference": money.String(diff)}}
	}
	values, err := zeroCostValues(ctx, tx, lines, zero)
	if err != nil {
		return wire.InvoiceConfirmed{}, false, err
	}
	if err := lockAdopted(ctx, tx, lines); err != nil {
		return wire.InvoiceConfirmed{}, false, err
	}
	run := &confirmRun{head: h, shop: shop, by: by, made: map[string]string{}, newTypes: []string{}, zero: values}
	for _, l := range lines {
		if err := c.line(ctx, tx, run, l); err != nil {
			return wire.InvoiceConfirmed{}, false, atLine(l.Position, err)
		}
	}
	if _, err := tx.Exec(ctx, `UPDATE invoices SET status = 'confirmed', confirmed_at = now(), updated_at = now()
		WHERE id = $1::uuid`, invoiceID); err != nil {
		return wire.InvoiceConfirmed{}, false, err
	}
	d, err := InvoiceGet(ctx, tx, invoiceID)
	return wire.InvoiceConfirmed{InvoiceDetail: d, NewTypeIDs: run.newTypes}, true, err
}

// lockAdopted locks every spool, unit and lot that a line adopts, and each adopted
// spool's unit, in one statement, each table by id, so two confirms that adopt the same
// rows in another order cannot deadlock.
func lockAdopted(ctx context.Context, tx pgx.Tx, lines []wire.InvoiceLine) error {
	var ids []string
	for _, l := range lines {
		ids = append(ids, l.AdoptIDs...)
	}
	if len(ids) == 0 {
		return nil
	}
	slices.Sort(ids)
	ids = slices.Compact(ids)
	var n int
	return tx.QueryRow(ctx, `WITH s AS (SELECT id FROM filament_spools WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE),
		u AS (SELECT id FROM stock_units WHERE id = ANY($1::uuid[])
			OR id IN (SELECT unit_id FROM filament_spools WHERE id = ANY($1::uuid[])) ORDER BY id FOR UPDATE),
		l AS (SELECT id FROM stock_lots WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE)
		SELECT (SELECT count(*) FROM s) + (SELECT count(*) FROM u) + (SELECT count(*) FROM l)`, ids).Scan(&n)
}

// line confirms one line. A personal line makes nothing: no item, offer, price point,
// stock or consumer row. Any other line: its item (made from its proposed item,
// Confirmer.item), its offer (lineOffer), then by kind: a stock or asset line's stock
// (Confirmer.stock); an expense line's consumer rows (WriteConsumers). Then the line's
// price point (Confirmer.pricePoint), and its item and offer.
func (c Confirmer) line(ctx context.Context, tx pgx.Tx, run *confirmRun, l wire.InvoiceLine) error {
	if l.Kind == personalKind {
		return nil
	}
	if l.Kind == "expense" && len(l.AdoptIDs) > 0 {
		return lineRefused(l.Position, "an expense line adopts no stock")
	}
	itemID, err := c.item(ctx, tx, run, l)
	if err != nil {
		return err
	}
	if itemID == "" {
		if l.Kind != "expense" {
			return lineRefused(l.Position, "it names no item and proposes none")
		}
		return WriteConsumers(ctx, tx, l, run.by)
	}
	if err := itemReceivable(ctx, tx, l.Position, itemID); err != nil {
		return err
	}
	offerID, offerPack, err := lineOffer(ctx, tx, run.head.supplierID, l, itemID)
	if err != nil {
		return err
	}
	// Ruling 4 and #8778 Ruling D7: the price paid, spread over everything received or owed;
	// only what was received is received now.
	billed, received, _ := lineUnits(l)
	unitCost := unitCostOf(l, run.head.currency)
	if l.Kind == "expense" {
		if err := WriteConsumers(ctx, tx, l, run.by); err != nil {
			return err
		}
	} else if err := c.stock(ctx, tx, run, l, itemID, received, unitCost); err != nil {
		return err
	}
	if err := c.pricePoint(ctx, tx, run, l, itemID, offerID, billed, offerPack); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `UPDATE invoice_lines SET item_id = $2::uuid, offer_id = $3::uuid, updated_at = now()
		WHERE id = $1::uuid`, l.ID, itemID, offerID)
	return err
}

// stock is a stock or an asset line's stock: its adopted rows (adopt), then the rest of
// the received units through the item's receive step (receive), at unitCost. The confirm,
// a receive of owed units and a confirmed expense line made stock (SetLineKind) take it.
func (c Confirmer) stock(ctx context.Context, tx pgx.Tx, run *confirmRun, l wire.InvoiceLine, itemID string, received, unitCost *big.Rat) error {
	adopted, err := c.adopt(ctx, tx, run, l, itemID, received, unitCost)
	if err != nil {
		return err
	}
	return c.receive(ctx, tx, run, l, itemID, new(big.Rat).Sub(received, adopted), unitCost)
}

// pricePoint writes the line's invoice price point on its offer: its price for one pack
// (linePrice). A $0 line's price point is the offer value the person gave, and its type
// takes the cost per kg they gave (zeroPrice); its stock keeps cost 0.
func (c Confirmer) pricePoint(ctx context.Context, tx pgx.Tx, run *confirmRun, l wire.InvoiceLine, itemID, offerID string, billed, offerPack *big.Rat) error {
	price, err := linePrice(l, billed, offerPack)
	if err != nil {
		return err
	}
	if v, ok := run.zero[l.Position]; ok {
		if price, err = zeroPrice(ctx, tx, run.by, run.head.currency, itemID, v); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO offer_price_points (offer_id, price, currency, on_date, source, invoice_line_id)
		VALUES ($1::uuid, $2::numeric, $3, $4::date, 'invoice', $5::uuid)`,
		offerID, price, run.head.currency, run.head.date,
		l.ID); err != nil {
		if isCode(err, "22003") || isCode(err, "23514") {
			return lineRefused(l.Position, "its price point cannot be written (%v)", err)
		}
		return err
	}
	return nil
}

// item is the line's item: the one it names, else the one its proposed item makes (ruling
// 9: only a confirm makes one). A proposed item of a kind whose special type is
// filament_spool is its spool type and the type's item (CreateSpoolType); any other is an
// item of its kind (Items.Create). Two lines that propose one item (the same spool type
// code, or the same kind and name, in any case) share it. "" for a line with neither.
func (c Confirmer) item(ctx context.Context, tx pgx.Tx, run *confirmRun, l wire.InvoiceLine) (string, error) {
	if l.ItemID != nil {
		return *l.ItemID, nil
	}
	p := l.ProposedItem
	if p == nil {
		return "", nil
	}
	set, err := loadKinds(ctx, tx)
	if err != nil {
		return "", err
	}
	if set.special(p.KindID) == filamentSpecial {
		var st struct {
			Code string `json:"code"`
		}
		if err := json.Unmarshal(p.SpoolType, &st); err != nil {
			return "", lineRefused(l.Position, "its proposed spool type is not an object")
		}
		key := "spool_type\x1f" + strings.ToUpper(strings.TrimSpace(st.Code))
		if id, ok := run.made[key]; ok {
			return id, nil
		}
		id, err := Stock{}.CreateSpoolType(ctx, tx, p.SpoolType, run.by)
		if err != nil {
			return "", err
		}
		run.made[key] = id
		run.newTypes = append(run.newTypes, id)
		return id, nil
	}
	key := "item\x1f" + p.KindID + "\x1f" + strings.ToUpper(strings.TrimSpace(deref(p.Name)))
	if id, ok := run.made[key]; ok {
		return id, nil
	}
	props := wire.PropertyPatch{}
	for k, v := range p.Properties {
		raw, err := json.Marshal(v)
		if err != nil {
			return "", err
		}
		props[k] = raw
	}
	it, err := c.Items.Create(ctx, tx, wire.ItemInput{KindID: p.KindID, Name: deref(p.Name), Manufacturer: deref(p.Manufacturer),
		Properties: props}, run.by)
	if err != nil {
		return "", err
	}
	run.made[key] = it.ID
	return it.ID, nil
}

// lineOffer is invoices.py _line_product for an offer: the line's named offer, which must
// be this supplier's, live and of the line's item; else the supplier's live offer of the
// item by upper(SKU), the SKU being the proposed item's offer's, else the line's, else its
// description; else a new offer of that SKU, with the proposed offer's link, pack and note,
// or the line's pack size. It answers the offer and its pack size.
func lineOffer(ctx context.Context, tx pgx.Tx, supplierID string, l wire.InvoiceLine, itemID string) (string, *big.Rat, error) {
	if l.OfferID != nil {
		var supplier, item, pack string
		var archived bool
		err := tx.QueryRow(ctx, `SELECT supplier_id::text, item_id::text, pack_size::text, archived_at IS NOT NULL
			FROM supplier_offers WHERE id = $1::uuid FOR SHARE`, *l.OfferID).Scan(&supplier, &item, &pack, &archived)
		switch {
		case errors.Is(err, pgx.ErrNoRows) || err == nil && (archived || supplier != supplierID):
			return "", nil, lineRefused(l.Position, "its offer is archived or not this supplier's")
		case err != nil:
			return "", nil, err
		case item != itemID:
			return "", nil, lineRefused(l.Position, "its offer is of another item")
		}
		return *l.OfferID, numeric(pack), nil
	}
	var proposed *wire.ProposedOffer
	if l.ProposedItem != nil {
		proposed = l.ProposedItem.Offer
	}
	sku := l.Description
	switch {
	case proposed != nil:
		sku = proposed.SKU
	case l.SKU != nil && *l.SKU != "":
		sku = *l.SKU
	}
	if utf8.RuneCountInString(sku) > skuMax {
		return "", nil, lineRefused(l.Position, "it has no SKU and its description is over %d characters: set a SKU", skuMax)
	}
	find := func() (string, *big.Rat, bool, error) {
		var id, pack string
		err := tx.QueryRow(ctx, `SELECT id::text, pack_size::text FROM supplier_offers WHERE supplier_id = $1::uuid
			AND upper(sku) = upper($2) AND item_id = $3::uuid AND archived_at IS NULL`, supplierID, sku, itemID).Scan(&id, &pack)
		if errors.Is(err, pgx.ErrNoRows) {
			return "", nil, false, nil
		}
		return id, numeric(pack), err == nil, err
	}
	if id, pack, ok, err := find(); ok || err != nil {
		return id, pack, err
	}
	pack, uom := l.PackSize, "each"
	var url, note *string
	if proposed != nil {
		url, note = proposed.URL, proposed.Note
		if proposed.PackSize != nil {
			pack = string(*proposed.PackSize)
		}
		if proposed.PackUOM != nil {
			uom = strings.TrimSpace(*proposed.PackUOM)
		}
	}
	var id string
	err := tx.QueryRow(ctx, `INSERT INTO supplier_offers (supplier_id, item_id, sku, url, pack_size, pack_uom, note)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5::numeric, $6, $7)
		ON CONFLICT (supplier_id, upper(sku), item_id) WHERE archived_at IS NULL DO NOTHING RETURNING id::text`,
		supplierID, itemID, sku, url, pack, uom, note).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		// A confirm of another invoice made the offer first: read its row.
		if id, pack, ok, err := find(); ok || err != nil {
			return id, pack, err
		}
		return "", nil, lineRefused(l.Position, "the offer changed while confirming; try again")
	}
	if err != nil {
		return "", nil, err
	}
	return id, numeric(pack), nil
}

// adopt is invoices.py _claimed and its fill for every kind: each adopted row takes the
// line's unit cost and the line, and is not received again. A spool (or a unit with a
// spool) is adopted by AdoptSpool, at the unit cost over its own label grams, else its
// type's; its unit, the opening unit that a first type gives it included, takes the unit
// cost and the line. A unit or a lot must be of the line's item and on no invoice line. It
// answers how much of the line the rows cover: one for a spool or a unit, the received
// quantity of a lot. The line adopts at most the units it received.
func (c Confirmer) adopt(ctx context.Context, tx pgx.Tx, run *confirmRun, l wire.InvoiceLine, itemID string, received, unitCost *big.Rat) (*big.Rat, error) {
	covered := new(big.Rat)
	if len(l.AdoptIDs) == 0 {
		return covered, nil
	}
	if big.NewRat(int64(len(l.AdoptIDs)), 1).Cmp(received) > 0 {
		return nil, lineRefused(l.Position, "it adopts %d rows but receives %s", len(l.AdoptIDs), text(received))
	}
	seen := map[string]bool{}
	cost := arg(unitCost)
	for _, id := range l.AdoptIDs {
		if seen[id] {
			return nil, lineRefused(l.Position, "it names %s twice", id)
		}
		seen[id] = true
		var kind string
		var item, line, spool *string
		var qty *string
		err := tx.QueryRow(ctx, `SELECT 'spool', NULL::text, invoice_line_id::text, id::text, NULL::text FROM filament_spools
			WHERE id = $1::uuid
			UNION ALL SELECT 'unit', u.item_id::text, u.invoice_line_id::text, s.id::text, NULL FROM stock_units u
			LEFT JOIN filament_spools s ON s.unit_id = u.id WHERE u.id = $1::uuid
			UNION ALL SELECT 'lot', item_id::text, invoice_line_id::text, NULL, received_qty::text FROM stock_lots
			WHERE id = $1::uuid`, id).Scan(&kind, &item, &line, &spool, &qty)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, lineRefused(l.Position, "it adopts %s, which is no lot, unit or spool", id)
		}
		if err != nil {
			return nil, err
		}
		switch {
		case spool != nil:
			if err := c.adoptSpool(ctx, tx, run, l, itemID, *spool, unitCost); err != nil {
				return nil, err
			}
			covered.Add(covered, big.NewRat(1, 1))
		case *item != itemID:
			return nil, lineRefused(l.Position, "it adopts %s, which is stock of another item", id)
		case line != nil:
			return nil, lineRefused(l.Position, "it adopts %s, which an invoice line has", id)
		case kind == "unit":
			if _, err := tx.Exec(ctx, `UPDATE stock_units SET cost_minor = $2::numeric, cost_unknown = false,
				invoice_line_id = $3::uuid WHERE id = $1::uuid`, id, cost, l.ID); err != nil {
				return nil, err
			}
			covered.Add(covered, big.NewRat(1, 1))
		default:
			if _, err := SetLotCost(ctx, tx, id, wire.Decimal(cost)); err != nil {
				return nil, err
			}
			if _, err := tx.Exec(ctx, `UPDATE stock_lots SET invoice_line_id = $2::uuid WHERE id = $1::uuid`, id, l.ID); err != nil {
				return nil, err
			}
			covered.Add(covered, numeric(*qty))
		}
	}
	return covered, nil
}

// adoptSpool adopts one spool for the line (AdoptSpool), then gives its unit the line's
// unit cost and the line. A unit that the spool's first type made (the K3 spool trigger
// gives it the origin opening) has origin invoice_line: the line bought it.
func (c Confirmer) adoptSpool(ctx context.Context, tx pgx.Tx, run *confirmRun, l wire.InvoiceLine, itemID, spoolID string, unitCost *big.Rat) error {
	st := Stock{}
	typeID, label, err := st.SpoolTypeOf(ctx, tx, itemID)
	if err != nil {
		return err
	}
	var before *string
	var own *int64
	if err := tx.QueryRow(ctx, `SELECT unit_id::text, label_weight_g FROM filament_spools WHERE id = $1::uuid`, spoolID).
		Scan(&before, &own); err != nil {
		return err
	}
	if own != nil && *own > 0 {
		label = *own
	}
	perKg := handlers.UnitCostPerKg(wire.Unit{CostMinor: arg(unitCost)}, run.head.currency, label)
	if perKg == nil {
		return lineRefused(l.Position, "spool %s has no label weight to cost it by", spoolID)
	}
	ref := wire.SpoolRef{Kind: "invoice_line", ID: l.ID, Actor: "invoice:" + run.head.id}
	if err := st.AdoptSpool(ctx, tx, spoolID, l.ID, typeID, *perKg, ref, run.by); err != nil {
		return err
	}
	var unit, unitLine *string
	if err := tx.QueryRow(ctx, `SELECT s.unit_id::text, u.invoice_line_id::text FROM filament_spools s
		LEFT JOIN stock_units u ON u.id = s.unit_id WHERE s.id = $1::uuid`, spoolID).Scan(&unit, &unitLine); err != nil {
		return err
	}
	if unit == nil {
		// An archived spool with no type stays untyped (#6707), so it has no unit.
		return nil
	}
	if unitLine != nil && *unitLine != l.ID {
		return spoolRefused("spool %s already belongs to an invoice line", spoolID)
	}
	_, err = tx.Exec(ctx, `UPDATE stock_units SET cost_minor = $2::numeric, cost_unknown = false, invoice_line_id = $3::uuid,
		origin = CASE WHEN $4 THEN 'invoice_line' ELSE origin END WHERE id = $1::uuid`, *unit, arg(unitCost), l.ID, before == nil)
	return err
}

// receive runs the item's receive step for what the line received beyond its adopted
// rows, at the line's unit cost, on the line. The input carries a lot, units and a term,
// and the step's handler takes the one it counts by: receive.lot one lot of the rest;
// receive.units and filament.receive the rest as units (a whole number); and
// receive.service_term one instance from the line's received_at, else the invoice date,
// that covers the line's links. A lot and units are received on the line's received_at, else
// when the receive runs. Nothing is received when the adopted rows cover the line.
func (c Confirmer) receive(ctx context.Context, tx pgx.Tx, run *confirmRun, l wire.InvoiceLine, itemID string, rest, unitCost *big.Rat) error {
	if rest.Sign() <= 0 {
		return nil
	}
	day := run.head.date
	if l.ReceivedAt != nil {
		day = *l.ReceivedAt
	}
	at, err := time.Parse(time.DateOnly, day)
	if err != nil {
		return err
	}
	covers, err := collect(ctx, tx, func(r pgx.Row) (string, error) {
		var ref string
		return ref, r.Scan(&ref)
	}, `SELECT e.kind || ':' || e.ref FROM invoice_line_links k JOIN entities e ON e.id = k.entity_id
		WHERE k.line_id = $1::uuid ORDER BY k.created_at, k.id`, l.ID)
	if err != nil {
		return err
	}
	cost := wire.Decimal(arg(unitCost))
	ref := &wire.LineRef{InvoiceID: run.head.id, LineID: l.ID}
	in := handlers.ReceiveIn{By: run.by, Shop: run.shop,
		Lot:  &wire.ReceiveLot{Qty: wire.Decimal(arg(rest)), UnitCostMinor: &cost, Line: ref},
		Term: &wire.ReceiveTerm{StartsAt: at, CostMinor: &cost, Covers: covers, InvoiceLineID: &l.ID}}
	var received *time.Time
	if l.ReceivedAt != nil {
		received = &at
	}
	in.Lot.ReceivedAt = received
	if rest.IsInt() && rest.Num().IsInt64() {
		in.Units = &wire.ReceiveUnits{Count: int(rest.Num().Int64()), CostMinor: &cost, Line: ref, ReceivedAt: received}
	}
	_, err = c.Receive(ctx, tx, itemID, in)
	return err
}
