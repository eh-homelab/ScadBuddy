package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/money"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/invoiceparse"
)

// Invoice lines (#9006 K3, plan Task 5): the one line model of every kind (ruling 6). A
// line names an item, or proposes one that only a confirm makes (ruling 9). Quantity
// counts the packs billed, pack_size is the offer's (else 1), and received_units is what
// came, null for as billed (ruling 4). No rule here is for one item kind only: a filament
// line differs only by its item. A personal line (#9290) is a private purchase on the
// receipt: it names no item, adopts nothing, owes nothing and takes no shipping.

const (
	lineDescriptionMax = 500
	lineQuantityMax    = 1000
	adoptMax           = 1000
	lineColourMax      = 128
	// filamentSpecial is the special type whose items take their filament form, a spool
	// type, as a proposed item's fields (the kind's own form, as its requires_properties).
	filamentSpecial = "filament_spool"
)

// personalKind is the line kind of a private purchase (#9290): it counts in the invoice's
// total and is out of spend, the metrics and the spread of shipping.
const personalKind = "personal"

var lineKinds = []string{"stock", "expense", "asset", personalKind}

func badProposed(format string, args ...any) error {
	return &Refused{Status: 422, Code: "bad_proposed_item", Detail: fmt.Sprintf(format, args...)}
}

// lineRow is a checked line, ready to insert.
type lineRow struct {
	description          string
	sku, colour          *string
	quantity             int
	price, subtotal, tax *big.Rat
	kind                 string
	itemID, offerID      *string
	pack                 *big.Rat
	received             *big.Rat
	owed                 *big.Rat // nil for none
	proposed             []byte
	adopt                []string
	receivedAt           *string
}

// checkLines checks each line as purchasing_models.py InvoiceLineIn does, and each item and
// offer it names against the invoice's supplier.
func checkLines(ctx context.Context, tx pgx.Tx, supplierID string, in []wire.InvoiceLineInput) ([]lineRow, error) {
	out := make([]lineRow, 0, len(in))
	for i, l := range in {
		row, err := checkLine(ctx, tx, supplierID, l)
		if err != nil {
			var refused *Refused
			if errors.As(err, &refused) {
				refused.Detail = fmt.Sprintf("line %d: %s", i+1, refused.Detail)
			}
			return nil, err
		}
		out = append(out, row)
	}
	return out, nil
}

func checkLine(ctx context.Context, tx pgx.Tx, supplierID string, l wire.InvoiceLineInput) (lineRow, error) {
	var r lineRow
	var err error
	if r.description, err = stripped("description", l.Description, lineDescriptionMax); err != nil {
		return r, err
	}
	if r.sku, err = sku("sku", l.SKU); err != nil {
		return r, err
	}
	if err := checkText("colour_code", deref(l.ColourCode), lineColourMax); err != nil {
		return r, err
	}
	r.colour = l.ColourCode
	if l.Quantity <= 0 || l.Quantity > lineQuantityMax {
		return r, badInput("quantity is 1 to %d packs", lineQuantityMax)
	}
	r.quantity = l.Quantity
	if r.price, err = moneyOf("unit_price", l.UnitPrice); err != nil {
		return r, err
	}
	if l.LineSubtotal != nil {
		if r.subtotal, err = moneyOf("line_subtotal", *l.LineSubtotal); err != nil {
			return r, err
		}
	} else {
		r.subtotal = money.Quantize(new(big.Rat).Mul(big.NewRat(int64(l.Quantity), 1), r.price))
	}
	if r.subtotal.Cmp(moneyLimit) >= 0 {
		return r, badInput("the line total is out of range (at most 99999999.9999)")
	}
	if l.LineTax != nil {
		if r.tax, err = moneyOf("line_tax", *l.LineTax); err != nil {
			return r, err
		}
	}
	r.kind = "stock"
	if l.Kind != nil {
		if !slices.Contains(lineKinds, *l.Kind) {
			return r, badInput("kind is stock, expense, asset or personal: %q", *l.Kind)
		}
		r.kind = *l.Kind
	}
	if l.ReceivedAt != nil {
		if err := receivedDateOf(*l.ReceivedAt); err != nil {
			return r, err
		}
		r.receivedAt = l.ReceivedAt
	}
	if err := checkUUID("item_id", l.ItemID); err != nil {
		return r, err
	}
	if err := checkUUID("offer_id", l.OfferID); err != nil {
		return r, err
	}
	r.itemID = l.ItemID
	if l.OfferID != nil {
		var offerSupplier, offerItem, pack string
		err := tx.QueryRow(ctx, `SELECT supplier_id::text, item_id::text, pack_size::text FROM supplier_offers WHERE id = $1::uuid`,
			*l.OfferID).Scan(&offerSupplier, &offerItem, &pack)
		if errors.Is(err, pgx.ErrNoRows) {
			return r, badRef("no such offer: %s", *l.OfferID)
		}
		if err != nil {
			return r, err
		}
		if offerSupplier != supplierID {
			return r, badRef("the offer is another supplier's: %s", *l.OfferID)
		}
		if r.itemID != nil && *r.itemID != offerItem {
			return r, badRef("the offer is of another item: %s", *l.OfferID)
		}
		r.offerID, r.itemID, r.pack = l.OfferID, &offerItem, numeric(pack)
	} else if r.itemID != nil {
		if err := itemThere(ctx, tx, *r.itemID); err != nil {
			return r, badRef("no such item: %s", *r.itemID)
		}
	}
	if r.kind == personalKind && (l.ItemID != nil || l.OfferID != nil || l.ProposedItem != nil) {
		return r, badInput("a personal line names no item, offer or proposed item")
	}
	if l.ProposedItem != nil {
		if r.itemID != nil {
			return r, badInput("a line names an item or proposes one, not both")
		}
		if r.proposed, err = checkProposed(ctx, tx, *l.ProposedItem); err != nil {
			return r, err
		}
	}
	if l.PackSize != nil {
		pack, err := packSize(*l.PackSize)
		if err != nil {
			return r, err
		}
		r.pack = numeric(pack)
	}
	if r.pack == nil {
		r.pack = big.NewRat(1, 1)
	}
	if err := checkReceived(&r, l); err != nil {
		return r, err
	}
	// A line adopts at most what it received (ruling 4), as the CHECK invoice_lines_adopt_ids.
	received := new(big.Rat).Mul(big.NewRat(int64(r.quantity), 1), r.pack)
	if r.received != nil {
		received = r.received
	}
	if len(l.AdoptIDs) > adoptMax || big.NewRat(int64(len(l.AdoptIDs)), 1).Cmp(received) > 0 {
		return r, badInput("adopt_ids names more stock than the line receives (or more than %d)", adoptMax)
	}
	if r.kind == personalKind && len(l.AdoptIDs) > 0 {
		return r, badInput("a personal line adopts no stock")
	}
	r.adopt = []string{}
	for _, id := range l.AdoptIDs {
		if !uuidText.MatchString(id) {
			return r, badInput("an adopt_ids entry is not a UUID: %q", id)
		}
		r.adopt = append(r.adopt, strings.ToLower(id))
	}
	if err := checkAdopt(ctx, tx, r.adopt); err != nil {
		return r, err
	}
	return r, nil
}

// checkReceived checks the line's received_units and owed_units (#8778 Ruling D7) into r,
// whose quantity, pack and kind are set: each is 0 or more with at most six places;
// received_units is 0 only when owed_units is above 0; a line that owes units is no expense
// or personal line, gives its received_units, and receives and owes at most its billed units.
func checkReceived(r *lineRow, l wire.InvoiceLineInput) error {
	if l.OwedUnits != nil {
		owed, err := decimal(*l.OwedUnits)
		if err != nil || owed.Sign() < 0 || owed.Cmp(six(owed)) != 0 {
			return badInput("owed_units is 0 or more with at most six places: %s", *l.OwedUnits)
		}
		if owed.Sign() > 0 {
			r.owed = owed
		}
	}
	if l.ReceivedUnits != nil {
		received, err := decimal(*l.ReceivedUnits)
		if err != nil || received.Sign() < 0 || received.Cmp(six(received)) != 0 {
			return badInput("received_units is 0 or more with at most six places: %s", *l.ReceivedUnits)
		}
		if received.Sign() == 0 && r.owed == nil {
			return badInput("received_units is 0 only when owed_units is above 0")
		}
		r.received = received
	}
	if r.owed == nil {
		return nil
	}
	switch r.kind {
	case "expense":
		return badInput("an expense line owes no units")
	case personalKind:
		return badInput("a personal line owes no units")
	}
	if r.received == nil {
		return badInput("a line with owed_units gives its received_units")
	}
	billed := new(big.Rat).Mul(big.NewRat(int64(r.quantity), 1), r.pack)
	if new(big.Rat).Add(r.received, r.owed).Cmp(billed) > 0 {
		return badInput("received_units and owed_units together are at most the billed units, %s", text(billed))
	}
	return nil
}

// adoptRowsSQL is each id of $1 that names a lot, a unit or a spool, with that row's
// invoice line.
const adoptRowsSQL = `SELECT id::text, invoice_line_id::text FROM stock_lots WHERE id = ANY($1::uuid[])
    UNION ALL SELECT id::text, invoice_line_id::text FROM stock_units WHERE id = ANY($1::uuid[])
    UNION ALL SELECT id::text, invoice_line_id::text FROM filament_spools WHERE id = ANY($1::uuid[])`

// checkAdopt checks that each adopted id names a lot, a unit or a spool, and that no
// invoice line has it: bad_invoice_ref otherwise.
func checkAdopt(ctx context.Context, tx pgx.Tx, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	type row struct{ id, line *string }
	rows, err := collect(ctx, tx, func(r pgx.Row) (row, error) {
		var out row
		err := r.Scan(&out.id, &out.line)
		return out, err
	}, adoptRowsSQL, ids)
	if err != nil {
		return err
	}
	lines := map[string]*string{}
	for _, r := range rows {
		lines[*r.id] = r.line
	}
	for _, id := range ids {
		line, ok := lines[id]
		if !ok {
			return badRef("adopt_ids names no lot, unit or spool: %s", id)
		}
		if line != nil {
			return badRef("adopt_ids names stock that an invoice line has: %s", id)
		}
	}
	return nil
}

// checkProposed checks a proposed item and gives it as it is stored. Its kind must exist
// and not be archived. A kind whose special type is filament_spool takes its spool type
// (code, rgba and label_weight_g; its properties, when it has them, as
// typePropertiesProblem checks them, which CreateSpoolType writes on the type's item) and
// no name; any other kind takes a name, no spool type, and its kinds' required property
// keys. The full spool type is checked when the confirm makes it.
func checkProposed(ctx context.Context, tx pgx.Tx, p wire.ProposedItem) ([]byte, error) {
	if p.KindID == "" {
		return nil, badProposed("a proposed item names its kind")
	}
	set, err := loadKinds(ctx, tx)
	if err != nil {
		return nil, err
	}
	kind, ok := set[p.KindID]
	if !ok || kind.ArchivedAt != nil {
		return nil, badProposed("no live item kind %q", p.KindID)
	}
	if string(p.SpoolType) == "null" {
		p.SpoolType = nil
	}
	if set.special(p.KindID) == filamentSpecial {
		if p.SpoolType == nil || p.Name != nil {
			return nil, badProposed("an item of kind %q is proposed by its spool_type, which names it", p.KindID)
		}
		var st map[string]any
		if json.Unmarshal(p.SpoolType, &st) != nil || st == nil {
			return nil, badProposed("spool_type is an object")
		}
		code, _ := st["code"].(string)
		rgba, _ := st["rgba"].(string)
		weight, _ := st["label_weight_g"].(float64)
		if strings.TrimSpace(code) == "" || rgba == "" || weight <= 0 {
			return nil, badProposed("spool_type needs code, rgba and label_weight_g")
		}
		if st["properties"] != nil {
			var raw struct {
				Properties json.RawMessage `json:"properties"`
			}
			if err := json.Unmarshal(p.SpoolType, &raw); err != nil {
				return nil, err
			}
			if problem := typePropertiesProblem(raw.Properties); problem != "" {
				return nil, badProposed("%s", problem)
			}
		}
	} else {
		if p.SpoolType != nil {
			return nil, badProposed("only a filament item takes a spool_type")
		}
		if p.Name == nil || strings.TrimSpace(*p.Name) == "" {
			return nil, badProposed("an item of kind %q needs its name", p.KindID)
		}
		name := strings.TrimSpace(*p.Name)
		p.Name = &name
		if err := checkItemTexts(p.Name, p.Manufacturer, nil, nil, nil); err != nil {
			return nil, badProposed("%s", err.(*Refused).Detail)
		}
		_, required := mergedSchema(set.chain(p.KindID))
		var missing []string
		for _, key := range required {
			if v, ok := p.Properties[key]; (!ok || v == nil) && !slices.Contains(missing, key) {
				missing = append(missing, key)
			}
		}
		if len(missing) > 0 {
			return nil, badProposed("an item of kind %q needs %s", p.KindID, strings.Join(missing, ", "))
		}
	}
	if len(p.Properties) > maxKeys {
		return nil, badProposed("properties has at most %d keys", maxKeys)
	}
	if o := p.Offer; o != nil {
		var err error
		if o.SKU, err = stripped("sku", o.SKU, skuMax); err != nil {
			return nil, badProposed("the offer's %s", err.(*Refused).Detail)
		}
		if o.URL, err = offerURLOf(o.URL); err != nil {
			return nil, badProposed("the offer's %s", err.(*Refused).Detail)
		}
		if o.PackSize != nil {
			if _, err := packSize(*o.PackSize); err != nil {
				return nil, badProposed("the offer's pack_size is above 0 with at most six places")
			}
		}
		if o.PackUOM != nil {
			if _, err := stripped("pack_uom", *o.PackUOM, packUOMMax); err != nil {
				return nil, badProposed("the offer's %s", err.(*Refused).Detail)
			}
		}
		if err := checkText("note", deref(o.Note), offerNote); err != nil {
			return nil, badProposed("the offer's %s", err.(*Refused).Detail)
		}
	}
	return json.Marshal(p)
}

// writeLines is invoices.py _replace: the draft's lines are these, by position from 1,
// then recompute. The tax and basis are placeholders until recompute settles them: a given
// tax is marked line so the recompute keeps it.
func writeLines(ctx context.Context, tx pgx.Tx, invoiceID string, lines []lineRow) error {
	if _, err := tx.Exec(ctx, `DELETE FROM invoice_lines WHERE invoice_id = $1::uuid`, invoiceID); err != nil {
		return err
	}
	if _, err := insertLines(ctx, tx, invoiceID, 1, lines); err != nil {
		return err
	}
	return recompute(ctx, tx, invoiceID)
}

// insertLines inserts the lines at positions from first on, with placeholder money that a
// recompute (or the amend's spread) settles, and gives their ids in order. Only a line that
// owes units names owed_units, so a core that starts before the API's OwedMigration writes
// every other line, and refuses one that owes (owedReady).
func insertLines(ctx context.Context, tx pgx.Tx, invoiceID string, first int, lines []lineRow) ([]string, error) {
	for _, l := range lines {
		if l.owed != nil {
			if err := owedReady(ctx, tx); err != nil {
				return nil, err
			}
			break
		}
	}
	ids := make([]string, 0, len(lines))
	for i, l := range lines {
		tax, basis := new(big.Rat), "none"
		if l.tax != nil {
			tax, basis = l.tax, "line"
		}
		var received *string
		if l.received != nil {
			s := arg(l.received)
			received = &s
		}
		var proposed any
		if l.proposed != nil {
			proposed = string(l.proposed)
		}
		args := []any{invoiceID, first + i, l.description, l.sku, l.quantity, money4(l.price), money4(l.subtotal), money4(tax), basis,
			l.colour, l.kind, l.itemID, l.offerID, arg(l.pack), received, proposed, l.adopt, l.receivedAt}
		owedColumn, owedValue := "", ""
		if l.owed != nil {
			owedColumn, owedValue = ", owed_units", ", $19::numeric"
			args = append(args, arg(l.owed))
		}
		var id string
		if err := tx.QueryRow(ctx, `INSERT INTO invoice_lines (invoice_id, position, description, sku, quantity, unit_price,
			line_subtotal, line_tax, line_total, allocated_cost, tax_basis, colour_code, kind, item_id, offer_id, pack_size,
			received_units, proposed_item, adopt_ids, received_at`+owedColumn+`)
			VALUES ($1::uuid, $2, $3, $4, $5, $6::numeric, $7::numeric, $8::numeric, 0, 0, $9, $10, $11, $12::uuid, $13::uuid,
			$14::numeric, $15::numeric, $16::jsonb, $17::uuid[], $18::date`+owedValue+`) RETURNING id::text`,
			args...).Scan(&id); err != nil {
			return nil, rangeErr(err)
		}
		ids = append(ids, id)
	}
	return ids, nil
}

// recompute is invoices.py _recompute: the tax, line total and allocated cost of every
// line, from the header and the lines' subtotals. A personal line keeps the tax it is
// charged (its own, or its share of the receipt's by subtotal) and takes no shipping
// (allocate). mixed_line_tax, invoice_math, or
// invoice_out_of_range when a total passes the money columns, invoice_line_over_adopted
// for a line that adopts more stock rows than it received.
func recompute(ctx context.Context, tx pgx.Tx, invoiceID string) error {
	var shipping, tax string
	if err := tx.QueryRow(ctx, `SELECT shipping::text, tax::text FROM invoices WHERE id = $1::uuid`, invoiceID).
		Scan(&shipping, &tax); err != nil {
		return err
	}
	type row struct {
		id              string
		subtotal, given *big.Rat
		personal        bool
	}
	rows, err := collect(ctx, tx, func(r pgx.Row) (row, error) {
		var out row
		var subtotal, lineTax, basis, kind string
		if err := r.Scan(&out.id, &subtotal, &lineTax, &basis, &kind); err != nil {
			return out, err
		}
		out.personal = kind == personalKind
		out.subtotal = numeric(subtotal)
		if basis == "line" {
			out.given = numeric(lineTax)
		}
		return out, nil
	}, `SELECT id::text, line_subtotal::text, line_tax::text, tax_basis, kind FROM invoice_lines WHERE invoice_id = $1::uuid
		ORDER BY position`, invoiceID)
	if err != nil || len(rows) == 0 {
		return err
	}
	subtotals, given := make([]*big.Rat, len(rows)), make([]*big.Rat, len(rows))
	for i, r := range rows {
		subtotals[i], given[i] = r.subtotal, r.given
	}
	taxes, basis, err := money.TaxPerLine(subtotals, given, numeric(tax))
	if err != nil {
		return moneyRefusal(err)
	}
	totals, personal := make([]*big.Rat, len(rows)), make([]bool, len(rows))
	for i, r := range rows {
		totals[i] = new(big.Rat).Add(subtotals[i], taxes[i])
		personal[i] = r.personal
	}
	costs, err := allocate(totals, personal, numeric(shipping))
	if err != nil {
		return moneyRefusal(err)
	}
	for i, r := range rows {
		if _, err := tx.Exec(ctx, `UPDATE invoice_lines SET line_tax = $1::numeric, line_total = $2::numeric,
			allocated_cost = $3::numeric, tax_basis = $4, updated_at = now() WHERE id = $5::uuid`,
			money.String(taxes[i]), money.String(totals[i]), money.String(costs[i]), basis, r.id); err != nil {
			return lineRangeErr(err, r.id)
		}
	}
	return nil
}

// allocate is money.Allocate over the lines that are not personal: a personal line takes
// no shipping, so its allocated cost is its line total. When every line is personal they
// share the shipping, so the allocated costs still add up to the lines plus shipping.
func allocate(totals []*big.Rat, personal []bool, shipping *big.Rat) ([]*big.Rat, error) {
	var business []int
	for i := range totals {
		if !personal[i] {
			business = append(business, i)
		}
	}
	if len(business) == 0 {
		return money.Allocate(totals, shipping)
	}
	shared := make([]*big.Rat, len(business))
	for k, i := range business {
		shared[k] = totals[i]
	}
	costs, err := money.Allocate(shared, shipping)
	if err != nil {
		return nil, err
	}
	out := make([]*big.Rat, len(totals))
	for i, t := range totals {
		out[i] = money.Quantize(t)
	}
	for k, i := range business {
		out[i] = costs[k]
	}
	return out, nil
}

// moneyRefusal is a money error as its 422.
func moneyRefusal(err error) error {
	if errors.Is(err, money.ErrMixedLineTax) {
		return &Refused{Status: 422, Code: "mixed_line_tax",
			Detail: "every line gives a line_tax, or none does and the invoice's tax is spread"}
	}
	if errors.Is(err, money.ErrInvoiceMath) {
		return &Refused{Status: 422, Code: "invoice_math", Detail: err.Error()}
	}
	return err
}

// -- reads -------------------------------------------------------------------------------

// lineSelect reads owed_units through to_jsonb, so a core that starts before the API's
// OwedMigration (no owed_units column) reads 0.
const lineSelect = `SELECT id::text, created_at, updated_at, invoice_id::text, position, description, sku, quantity,
    unit_price::text, line_subtotal::text, line_tax::text, line_total::text, allocated_cost::text, tax_basis,
    colour_code, kind, item_id::text, offer_id::text, pack_size::text, received_units::text,
    coalesce((to_jsonb(invoice_lines) ->> 'owed_units')::numeric, 0)::text, proposed_item,
    adopt_ids::text[], received_at::text
FROM invoice_lines`

func scanLine(row pgx.Row) (wire.InvoiceLine, error) {
	var l wire.InvoiceLine
	var pack, owed string
	var proposed []byte
	err := row.Scan(&l.ID, &l.CreatedAt, &l.UpdatedAt, &l.InvoiceID, &l.Position, &l.Description, &l.SKU, &l.Quantity,
		&l.UnitPrice, &l.LineSubtotal, &l.LineTax, &l.LineTotal, &l.AllocatedCost, &l.TaxBasis, &l.ColourCode, &l.Kind,
		&l.ItemID, &l.OfferID, &pack, &l.ReceivedUnits, &owed, &proposed, &l.AdoptIDs, &l.ReceivedAt)
	if err != nil {
		return l, err
	}
	if l.SKU != nil {
		if variant, _, ok := invoiceparse.VariantID(*l.SKU); ok {
			l.VariantID = &variant
		}
	}
	if proposed != nil {
		l.ProposedItem = &wire.ProposedItem{}
		if err := json.Unmarshal(proposed, l.ProposedItem); err != nil {
			return l, err
		}
	}
	if l.AdoptIDs == nil {
		l.AdoptIDs = []string{}
	}
	l.PackSize = text(numeric(pack))
	l.OwedUnits = text(numeric(owed))
	billed, received, owedR := lineUnits(l)
	if l.ReceivedUnits != nil {
		s := text(received)
		l.ReceivedUnits = &s
	}
	l.BilledUnits = text(billed)
	l.FreeUnits, l.ShortUnits = freeAndShort(billed, received, owedR)
	cost := money.String(new(big.Rat).Quo(numeric(l.AllocatedCost), new(big.Rat).Add(received, owedR)))
	l.UnitCost = &cost
	l.Made, l.Links = []wire.Made{}, []wire.LineLink{}
	return l, nil
}

// lineUnits is a read line's billed units (quantity × pack_size), what it received
// (received_units, else the billed units) and what it owes.
func lineUnits(l wire.InvoiceLine) (billed, received, owed *big.Rat) {
	billed = new(big.Rat).Mul(big.NewRat(int64(l.Quantity), 1), numeric(l.PackSize))
	received = billed
	if l.ReceivedUnits != nil {
		received = numeric(*l.ReceivedUnits)
	}
	owed = new(big.Rat)
	if l.OwedUnits != "" {
		owed = numeric(l.OwedUnits)
	}
	return billed, received, owed
}

// freeAndShort is a line's free units (received above billed) and short units (billed less
// received and owed), each "0" when not above 0.
func freeAndShort(billed, received, owed *big.Rat) (free, short string) {
	free, short = "0", "0"
	if d := new(big.Rat).Sub(received, billed); d.Sign() > 0 {
		free = text(d)
	}
	if d := new(big.Rat).Sub(billed, new(big.Rat).Add(received, owed)); d.Sign() > 0 {
		short = text(d)
	}
	return free, short
}

// invoiceLines is the invoice's lines by position, each with what it made and its links.
func invoiceLines(ctx context.Context, q Querier, invoiceID string) ([]wire.InvoiceLine, error) {
	return invoicesLines(ctx, q, []string{invoiceID})
}

// invoicesLines is the lines of the invoices, by invoice and then by position, each with
// what it made and its links.
func invoicesLines(ctx context.Context, q Querier, invoiceIDs []string) ([]wire.InvoiceLine, error) {
	lines, err := collect(ctx, q, scanLine, lineSelect+` WHERE invoice_id = ANY($1::uuid[]) ORDER BY invoice_id, position`, invoiceIDs)
	if err != nil {
		return nil, err
	}
	return lines, withMadeAndLinks(ctx, q, lines)
}

// withMadeAndLinks fills each line's made (its lots and units) and links.
func withMadeAndLinks(ctx context.Context, q Querier, lines []wire.InvoiceLine) error {
	if len(lines) == 0 {
		return nil
	}
	ids := make([]string, len(lines))
	by := map[string]*wire.InvoiceLine{}
	for i := range lines {
		ids[i] = lines[i].ID
		by[lines[i].ID] = &lines[i]
	}
	rows, err := q.Query(ctx, `SELECT line, kind, id, spool FROM (
		SELECT l.invoice_line_id::text AS line, 'lot' AS kind, l.id::text AS id, NULL::text AS spool, l.received_at AS at
		FROM stock_lots l WHERE l.invoice_line_id = ANY($1::uuid[])
		UNION ALL
		SELECT u.invoice_line_id::text, 'unit', u.id::text, s.id::text, u.received_at
		FROM stock_units u LEFT JOIN filament_spools s ON s.unit_id = u.id WHERE u.invoice_line_id = ANY($1::uuid[])
	) m ORDER BY at, id`, ids)
	if err != nil {
		return err
	}
	for rows.Next() {
		var line string
		var m wire.Made
		if err := rows.Scan(&line, &m.Kind, &m.ID, &m.SpoolID); err != nil {
			rows.Close()
			return err
		}
		by[line].Made = append(by[line].Made, m)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	rows, err = q.Query(ctx, `SELECT k.line_id::text, k.id::text, k.entity_id::text, e.kind || ':' || e.ref,
		trim_scale(k.share)::text, k.maintenance_event_id::text, k.cost_entry_id, k.created_at
		FROM invoice_line_links k JOIN entities e ON e.id = k.entity_id
		WHERE k.line_id = ANY($1::uuid[]) ORDER BY k.created_at, k.id`, ids)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var line string
		var k wire.LineLink
		if err := rows.Scan(&line, &k.ID, &k.EntityID, &k.Entity, &k.Share, &k.MaintenanceEventID, &k.CostEntryID, &k.CreatedAt); err != nil {
			return err
		}
		by[line].Links = append(by[line].Links, k)
	}
	return rows.Err()
}

// typePropertiesProblem is why a proposed spool type's properties are refused, or "": they
// are an object whose keys and non-null values ApplyProperties takes (a key of
// propertyKey's pattern, a value of one of shapeProblem's shapes). Their fit to the item's
// schema is checked when the confirm writes them.
func typePropertiesProblem(raw json.RawMessage) string {
	v, err := decodeJSON(raw)
	props, isObject := v.(map[string]any)
	if err != nil || !isObject {
		return "spool_type.properties is an object"
	}
	for _, key := range sortedKeys(props) {
		if !propertyKey.MatchString(key) {
			return fmt.Sprintf("spool_type.properties: the key %q is not ^[a-z][a-z0-9_]{0,63}$", key)
		}
		if props[key] == nil {
			continue
		}
		if problem := shapeProblem(props[key]); problem != "" {
			return fmt.Sprintf("spool_type.properties.%s: %s", key, problem)
		}
	}
	return ""
}
