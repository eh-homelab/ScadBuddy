package store

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/assistantcost"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/money"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// An invoice line's links and their consumer rows (#9006 K3, plan Task 11; spec §6.7).
// A line links to any entities. Only a confirmed expense line's links write consumer rows
// (ruling 3): a printer, or a unit that is a printer, gets a printer_maintenance_events row
// (the line's description as its task, the link's share as its consumables), so the
// machine-rate actuals count it; an order or an order item gets an order_cost_entries row,
// kind material, source invoice_line:<line id>. Any other entity gets none. Each link names
// the row it wrote, and every change deletes those rows and writes them again in the same
// transaction, so a reversal is exact. A closed order's entry is replaced too, and an
// order_events row records the change.

const (
	linksMax = 100
	// taskMax is printer_maintenance_events.task's most characters.
	taskMax = 100
	// closedOrder is the order status whose cost entries an order already reported.
	closedOrder = "closed"
	// replacedEvent is the order_events kind of a closed order's changed cost entry.
	replacedEvent = "cost_entry.replaced"
)

func lineSource(lineID string) string { return "invoice_line:" + lineID }

func lineNotFound(id string) error {
	return &Refused{Status: 404, Code: "invoice_line_not_found", Detail: fmt.Sprintf("no invoice line %s", id)}
}

// lineHead is a line's kind and its invoice's status and currency, FOR NO KEY UPDATE of the line: it
// serialises two link writes on one line but not a purchase record, whose foreign key to the line
// takes FOR KEY SHARE (orders/lifecycle.py set_purchase).
type lineHead struct {
	kind, status, currency string
}

func lockLine(ctx context.Context, tx pgx.Tx, lineID string) (lineHead, error) {
	var h lineHead
	if !uuidText.MatchString(lineID) {
		return h, lineNotFound(lineID)
	}
	err := tx.QueryRow(ctx, `SELECT l.kind, i.status, i.currency FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
		WHERE l.id = $1::uuid FOR NO KEY UPDATE OF l`, lineID).Scan(&h.kind, &h.status, &h.currency)
	if errors.Is(err, pgx.ErrNoRows) {
		return h, lineNotFound(lineID)
	}
	return h, err
}

// SetLineLinks is LineLinkSet: the line's links are these, in order, for a draft or a
// confirmed line of any kind; a personal line takes none (line_personal). The old links' consumer rows go first, then the old links;
// the new links are written, and for a confirmed expense line their consumer rows
// (writeNew). invoice_line_not_found, bad_input (a share on some links only, an
// entity named twice, a share that is not above 0), the entity reference codes, and
// link_consumer_twice, link_currency and link_order_not_submitted of an expense line.
func SetLineLinks(ctx context.Context, tx pgx.Tx, lineID string, in []wire.LineLinkInput, by Actor) (wire.LineLinkList, error) {
	h, err := lockLine(ctx, tx, lineID)
	if err != nil {
		return wire.LineLinkList{}, err
	}
	if h.kind == personalKind && len(in) > 0 {
		return wire.LineLinkList{}, &Refused{Status: 409, Code: "line_personal",
			Detail: "a personal line takes no links: make it a business expense first"}
	}
	if len(in) > linksMax {
		return wire.LineLinkList{}, badInput("a line has at most %d links", linksMax)
	}
	shared := 0
	shares := make([]*string, len(in))
	entities := make([]string, len(in))
	seen := map[string]bool{}
	for i, l := range in {
		if l.Share != nil {
			shared++
			r, err := decimal(*l.Share)
			if err != nil || r.Sign() <= 0 || r.Cmp(six(r)) != 0 {
				return wire.LineLinkList{}, badInput("a share is above 0 with at most six places: %s", *l.Share)
			}
			s := arg(r)
			shares[i] = &s
		}
		ref := l.Entity
		id, err := entity(ctx, tx, &ref)
		if err != nil {
			return wire.LineLinkList{}, err
		}
		if seen[*id] {
			return wire.LineLinkList{}, badInput("the line links to %s twice", l.Entity)
		}
		seen[*id] = true
		entities[i] = *id
	}
	if shared != 0 && shared != len(in) {
		return wire.LineLinkList{}, badInput("give every link a share, or none for equal shares")
	}
	if err := lockOrders(ctx, tx, lineID, entities); err != nil {
		return wire.LineLinkList{}, err
	}
	before, err := dropConsumers(ctx, tx, lineID)
	if err != nil {
		return wire.LineLinkList{}, err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM invoice_line_links WHERE line_id = $1::uuid`, lineID); err != nil {
		return wire.LineLinkList{}, err
	}
	for i, e := range entities {
		if _, err := tx.Exec(ctx, `INSERT INTO invoice_line_links (line_id, entity_id, share, created_by)
			VALUES ($1::uuid, $2::uuid, $3::numeric, $4::jsonb)`, lineID, e, shares[i], string(by)); err != nil {
			return wire.LineLinkList{}, rangeErr(err)
		}
	}
	if h.kind == "expense" && h.status != "confirmed" {
		// A draft's links are checked now; a confirmed line's are checked by writeNew below.
		if _, err := consumerTargets(ctx, tx, lineID, h.currency); err != nil {
			return wire.LineLinkList{}, err
		}
	}
	after := map[string]orderEntry{}
	if h.kind == "expense" && h.status == "confirmed" {
		if after, err = writeNew(ctx, tx, lineID, by); err != nil {
			return wire.LineLinkList{}, err
		}
	}
	if err := settleOrders(ctx, tx, lineID, before, after, by); err != nil {
		return wire.LineLinkList{}, err
	}
	links, err := linksOf(ctx, tx, lineID)
	return wire.LineLinkList{Links: links}, err
}

// WriteConsumers writes the consumer rows of an expense line's links again (ruling 3): the
// rows its links wrote before are deleted, then a maintenance event or an order cost entry
// is written per link that reaches a printer or an order. The confirm calls it for each
// expense line, and the amend for an expense line whose allocation changed. A line of
// another kind writes none.
func WriteConsumers(ctx context.Context, tx pgx.Tx, line wire.InvoiceLine, by Actor) error {
	if err := lockOrders(ctx, tx, line.ID, nil); err != nil {
		return err
	}
	before, err := dropConsumers(ctx, tx, line.ID)
	if err != nil {
		return err
	}
	after := map[string]orderEntry{}
	if line.Kind == "expense" {
		if after, err = writeNew(ctx, tx, line.ID, by); err != nil {
			return err
		}
	}
	return settleOrders(ctx, tx, line.ID, before, after, by)
}

// lockOrders locks, in id order, each order the line touches: the orders of the cost entries
// its links wrote, and the orders its links, and the entities it is about to link, reach. It
// runs before any of the line's consumer rows change. Python's order writes
// (orders/lifecycle.py record_purchase and _line_entry) lock the order before they read or
// write its cost entries and purchase sources, so both sides take orders first, and a
// purchase recorded at the same time waits for this write instead of naming an entry it
// deletes.
func lockOrders(ctx context.Context, tx pgx.Tx, lineID string, entities []string) error {
	_, err := tx.Exec(ctx, `WITH linked AS (
			SELECT entity_id AS id FROM invoice_line_links WHERE line_id = $1::uuid
			UNION SELECT unnest($2::uuid[])
		)
		SELECT 1 FROM orders WHERE id IN (
			SELECT c.order_id FROM invoice_line_links k JOIN order_cost_entries c ON c.id = k.cost_entry_id
				WHERE k.line_id = $1::uuid
			UNION SELECT e.ref FROM entities e JOIN linked l ON l.id = e.id WHERE e.kind = 'order'
			UNION SELECT i.order_id FROM entities e JOIN linked l ON l.id = e.id
				JOIN order_items i ON i.id = e.ref WHERE e.kind = 'order_item'
		) ORDER BY id FOR UPDATE`, lineID, entities)
	return err
}

// orderEntry is the cost entry a line wrote on one order.
type orderEntry struct {
	id, item string
	minor    int64
}

// dropConsumers deletes the consumer rows the line's links wrote, and answers the cost
// entries it deleted, by order.
func dropConsumers(ctx context.Context, tx pgx.Tx, lineID string) (map[string]orderEntry, error) {
	if _, err := tx.Exec(ctx, `DELETE FROM printer_maintenance_events WHERE id IN (SELECT maintenance_event_id
		FROM invoice_line_links WHERE line_id = $1::uuid AND maintenance_event_id IS NOT NULL)`, lineID); err != nil {
		return nil, err
	}
	rows, err := collect(ctx, tx, func(r pgx.Row) (struct {
		order string
		e     orderEntry
	}, error) {
		var out struct {
			order string
			e     orderEntry
		}
		var item *string
		err := r.Scan(&out.order, &out.e.id, &item, &out.e.minor)
		out.e.item = deref(item)
		return out, err
	}, `DELETE FROM order_cost_entries WHERE id IN (SELECT cost_entry_id FROM invoice_line_links
		WHERE line_id = $1::uuid AND cost_entry_id IS NOT NULL) RETURNING order_id, id, order_item_id, amount_minor`, lineID)
	if err != nil {
		return nil, err
	}
	out := map[string]orderEntry{}
	for _, r := range rows {
		out[r.order] = r.e
	}
	return out, nil
}

// target is what one link's consumer row is on: a printer, or an order (and an item).
type target struct {
	link, printer, order, item string
}

// consumerTargets is each link's consumer target, in the links' order, with no target for
// an entity that has no consumer. Two links that reach one printer or one order are 422
// link_consumer_twice; an order in another currency than the invoice is 409 link_currency,
// and a storefront cart not yet submitted is 409 link_order_not_submitted (Python's
// orders/lifecycle.py check_submitted).
func consumerTargets(ctx context.Context, tx pgx.Tx, lineID, currency string) ([]target, error) {
	type link struct{ id, kind, ref string }
	links, err := collect(ctx, tx, func(r pgx.Row) (link, error) {
		var l link
		return l, r.Scan(&l.id, &l.kind, &l.ref)
	}, `SELECT k.id::text, e.kind, e.ref FROM invoice_line_links k JOIN entities e ON e.id = k.entity_id
		WHERE k.line_id = $1::uuid ORDER BY k.created_at, k.id`, lineID)
	if err != nil {
		return nil, err
	}
	out := make([]target, len(links))
	reached := map[string]bool{}
	for i, l := range links {
		t := target{link: l.id}
		switch l.kind {
		case "printer":
			// A deleted printer is no target: the link keeps its entity, not the row.
			if err := tx.QueryRow(ctx, `SELECT id::text FROM printers WHERE id = $1::uuid`, l.ref).
				Scan(&t.printer); err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return nil, err
			}
		case "unit":
			var printer *string
			if err := tx.QueryRow(ctx, `SELECT printer_id::text FROM stock_units WHERE id = $1::uuid`, l.ref).
				Scan(&printer); err != nil && !errors.Is(err, pgx.ErrNoRows) {
				return nil, err
			}
			t.printer = deref(printer)
		case "order":
			t.order = l.ref
		case "order_item":
			t.item = l.ref
			if err := tx.QueryRow(ctx, `SELECT order_id FROM order_items WHERE id = $1`, l.ref).Scan(&t.order); err != nil &&
				!errors.Is(err, pgx.ErrNoRows) {
				return nil, err
			}
		}
		key := ""
		switch {
		case t.printer != "":
			key = "printer:" + t.printer
		case t.order != "":
			var orderCurrency string
			var cart bool
			err := tx.QueryRow(ctx, `SELECT currency, source = 'storefront' AND submitted_at IS NULL FROM orders WHERE id = $1`,
				t.order).Scan(&orderCurrency, &cart)
			if errors.Is(err, pgx.ErrNoRows) {
				// A deleted order is no target, as a deleted unit or order item is.
				t.order, t.item = "", ""
				break
			}
			if err != nil {
				return nil, err
			}
			if cart {
				return nil, &Refused{Status: 409, Code: "link_order_not_submitted",
					Detail: fmt.Sprintf("order %s is a storefront cart, not yet submitted: its costs cannot take the line's cost", t.order)}
			}
			key = "order:" + t.order
			if orderCurrency != currency {
				return nil, &Refused{Status: 409, Code: "link_currency",
					Detail: fmt.Sprintf("order %s is in %s and the invoice in %s: its cost entry cannot take the line's cost",
						t.order, orderCurrency, currency)}
			}
		}
		if key != "" && reached[key] {
			return nil, &Refused{Status: 422, Code: "link_consumer_twice",
				Detail: fmt.Sprintf("two links of the line reach %s: link it once", key)}
		}
		reached[key] = true
		out[i] = t
	}
	return out, nil
}

// writeNew writes the consumer row of each of the line's links that reaches a printer or
// an order, its share of the line's allocated cost (money.Spread over the shares, equal
// when none is given), and answers the cost entries it wrote, by order.
func writeNew(ctx context.Context, tx pgx.Tx, lineID string, by Actor) (map[string]orderEntry, error) {
	var description, allocated, currency, performed string
	if err := tx.QueryRow(ctx, `SELECT l.description, l.allocated_cost::text, i.currency,
		coalesce(l.received_at, i.invoice_date)::text FROM invoice_lines l JOIN invoices i ON i.id = l.invoice_id
		WHERE l.id = $1::uuid`, lineID).Scan(&description, &allocated, &currency, &performed); err != nil {
		return nil, err
	}
	targets, err := consumerTargets(ctx, tx, lineID, currency)
	if err != nil {
		return nil, err
	}
	out := map[string]orderEntry{}
	if len(targets) == 0 {
		return out, nil
	}
	weights, err := collect(ctx, tx, func(r pgx.Row) (*big.Rat, error) {
		var s *string
		if err := r.Scan(&s); err != nil || s == nil {
			return new(big.Rat), err
		}
		return numeric(*s), nil
	}, `SELECT share::text FROM invoice_line_links WHERE line_id = $1::uuid ORDER BY created_at, id`, lineID)
	if err != nil {
		return nil, err
	}
	amounts, err := money.Spread(numeric(allocated), weights)
	if err != nil {
		return nil, moneyRefusal(err)
	}
	task := strings.TrimSpace(description)
	if utf8.RuneCountInString(task) > taskMax {
		task = string([]rune(task)[:taskMax])
	}
	scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(assistantcost.MinorExponent(currency))), nil)
	for i, t := range targets {
		switch {
		case t.printer != "":
			if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('scadbuddy:machine-rate-events:' || $1, 0))`,
				t.printer); err != nil {
				return nil, err
			}
			var event string
			if err := tx.QueryRow(ctx, `INSERT INTO printer_maintenance_events (id, printer, task, performed_at, consumables,
				origin, source, created_by) VALUES (gen_random_uuid(), $1::uuid, $2, $3::date::timestamptz, $4::numeric,
				'scadbuddy', $5, $6) RETURNING id::text`, t.printer, task, performed,
				money.String(amounts[i]), lineSource(lineID), wire.ActorText(by)).Scan(&event); err != nil {
				return nil, rangeErr(err)
			}
			if _, err := tx.Exec(ctx, `UPDATE invoice_line_links SET maintenance_event_id = $2::uuid WHERE id = $1::uuid`,
				t.link, event); err != nil {
				return nil, err
			}
		case t.order != "":
			minor := new(big.Rat).Mul(amounts[i], new(big.Rat).SetInt(scale))
			whole, _ := new(big.Rat).SetString(minor.FloatString(0))
			if whole.Sign() <= 0 {
				continue
			}
			e := orderEntry{item: t.item, minor: whole.Num().Int64()}
			var item *string
			if t.item != "" {
				item = &t.item
			}
			if err := tx.QueryRow(ctx, `INSERT INTO order_cost_entries (order_id, order_item_id, kind, amount_minor, note,
				source, created_by) VALUES ($1, $2, 'material', $3, $4, $5, $6::jsonb) RETURNING id`,
				t.order, item, e.minor, description, lineSource(lineID), string(by)).Scan(&e.id); err != nil {
				return nil, rangeErr(err)
			}
			if _, err := tx.Exec(ctx, `UPDATE invoice_line_links SET cost_entry_id = $2 WHERE id = $1::uuid`,
				t.link, e.id); err != nil {
				return nil, err
			}
			out[t.order] = e
		}
	}
	return out, nil
}

// settleOrders finishes a change of the line's cost entries on each order it touched: the
// order's updated_at and an order.changed event (as Python's cost.added tells the order), the purchase sources that name the line (their cost_entry_id is the
// line's entry on that order, or none), and on a closed order an order_events row with the
// entry before and after.
func settleOrders(ctx context.Context, tx pgx.Tx, lineID string, before, after map[string]orderEntry, by Actor) error {
	orders := map[string]bool{}
	for o := range before {
		orders[o] = true
	}
	for o := range after {
		orders[o] = true
	}
	for o := range orders {
		b, hadBefore := before[o]
		a, hasAfter := after[o]
		var entry *string
		if hasAfter {
			entry = &a.id
		}
		if _, err := tx.Exec(ctx, `UPDATE order_item_sources SET cost_entry_id = $3, updated_at = now()
			WHERE order_id = $1 AND invoice_line_id = $2::uuid AND purpose = 'purchase' AND status = 'recorded'`,
			o, lineID, entry); err != nil {
			return err
		}
		var status string
		var cart bool
		if err := tx.QueryRow(ctx, `UPDATE orders SET updated_at = now() WHERE id = $1
			RETURNING status, source = 'storefront' AND submitted_at IS NULL`, o).Scan(&status, &cart); err != nil {
			return err
		}
		if _, err := bus.PublishIn(ctx, tx, "order.changed",
			httpx.Field{Key: "order_id", Value: o}, httpx.Field{Key: "status", Value: status},
			httpx.Field{Key: "cart", Value: cart}, httpx.Field{Key: "deleted", Value: false}); err != nil {
			return err
		}
		if status != closedOrder || hadBefore && hasAfter && b.minor == a.minor && b.item == a.item {
			continue
		}
		detail := map[string]any{"source": lineSource(lineID), "line_id": lineID,
			"before_minor": nil, "before_entry_id": nil, "before_item_id": nil,
			"after_minor": nil, "entry_id": nil, "order_item_id": nil}
		if hadBefore {
			detail["before_minor"], detail["before_entry_id"] = b.minor, b.id
			if b.item != "" {
				detail["before_item_id"] = b.item
			}
		}
		if hasAfter {
			detail["after_minor"], detail["entry_id"] = a.minor, a.id
			if a.item != "" {
				detail["order_item_id"] = a.item
			}
		}
		if _, err := tx.Exec(ctx, `INSERT INTO order_events (order_id, by, kind, detail) VALUES ($1, $2::jsonb, $3, $4)`,
			o, string(by), replacedEvent, detail); err != nil {
			return err
		}
	}
	return nil
}

// linksOf is the line's links, in order.
func linksOf(ctx context.Context, q Querier, lineID string) ([]wire.LineLink, error) {
	return collect(ctx, q, func(r pgx.Row) (wire.LineLink, error) {
		var k wire.LineLink
		return k, r.Scan(&k.ID, &k.EntityID, &k.Entity, &k.Share, &k.MaintenanceEventID, &k.CostEntryID, &k.CreatedAt)
	}, `SELECT k.id::text, k.entity_id::text, e.kind || ':' || e.ref, trim_scale(k.share)::text,
		k.maintenance_event_id::text, k.cost_entry_id, k.created_at
		FROM invoice_line_links k JOIN entities e ON e.id = k.entity_id
		WHERE k.line_id = $1::uuid ORDER BY k.created_at, k.id`, lineID)
}

// LineLinks is GET /invoice-lines/{id}/links: invoice_line_not_found.
func LineLinks(ctx context.Context, q Querier, lineID string) (wire.LineLinkList, error) {
	if !uuidText.MatchString(lineID) {
		return wire.LineLinkList{}, lineNotFound(lineID)
	}
	if err := q.QueryRow(ctx, `SELECT 1 FROM invoice_lines WHERE id = $1::uuid`, lineID).Scan(new(int)); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return wire.LineLinkList{}, lineNotFound(lineID)
		}
		return wire.LineLinkList{}, err
	}
	links, err := linksOf(ctx, q, lineID)
	return wire.LineLinkList{Links: links}, err
}

// LineInvoice is GET /invoice-lines/{id}/invoice: the invoice that holds the line, with its
// lines, so a page that knows only a line id reads one invoice. invoice_line_not_found.
func LineInvoice(ctx context.Context, q Querier, lineID string) (wire.InvoiceDetail, error) {
	if !uuidText.MatchString(lineID) {
		return wire.InvoiceDetail{}, lineNotFound(lineID)
	}
	var invoiceID string
	if err := q.QueryRow(ctx, `SELECT invoice_id::text FROM invoice_lines WHERE id = $1::uuid`, lineID).Scan(&invoiceID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return wire.InvoiceDetail{}, lineNotFound(lineID)
		}
		return wire.InvoiceDetail{}, err
	}
	return InvoiceGet(ctx, q, invoiceID)
}

// LineInvoices is GET /invoice-lines/invoices: each line's invoice, with its lines, in the
// order of lineIDs, or a null invoice for a line that no invoice holds. It reads the
// invoices of all the lines together, and each invoice's lines together, not one invoice
// at a time. lineIDs are lower-case hyphenated UUIDs.
func LineInvoices(ctx context.Context, q Querier, lineIDs []string) (wire.LineInvoices, error) {
	type held struct{ line, invoice string }
	found, err := collect(ctx, q, func(r pgx.Row) (held, error) {
		var h held
		return h, r.Scan(&h.line, &h.invoice)
	}, `SELECT id::text, invoice_id::text FROM invoice_lines WHERE id = ANY($1::uuid[])`, lineIDs)
	if err != nil {
		return wire.LineInvoices{}, err
	}
	invoiceOf := make(map[string]string, len(found))
	invoiceIDs := []string{}
	seen := make(map[string]bool, len(found))
	for _, h := range found {
		if !seen[h.invoice] {
			seen[h.invoice] = true
			invoiceIDs = append(invoiceIDs, h.invoice)
		}
		invoiceOf[h.line] = h.invoice
	}
	invoices := map[string]*wire.InvoiceDetail{}
	if len(invoiceIDs) > 0 {
		heads, err := collect(ctx, q, scanInvoice, invoiceSelect+` WHERE i.id = ANY($1::uuid[])`, invoiceIDs)
		if err != nil {
			return wire.LineInvoices{}, err
		}
		lines, err := invoicesLines(ctx, q, invoiceIDs)
		if err != nil {
			return wire.LineInvoices{}, err
		}
		for _, head := range heads {
			invoices[head.ID] = &wire.InvoiceDetail{Invoice: head, Lines: []wire.InvoiceLine{}}
		}
		for _, line := range lines {
			if invoice := invoices[line.InvoiceID]; invoice != nil {
				invoice.Lines = append(invoice.Lines, line)
			}
		}
	}
	out := wire.LineInvoices{Lines: make([]wire.LineInvoice, 0, len(lineIDs))}
	for _, line := range lineIDs {
		// An invoice gone between the reads holds the line no more: its answer is null.
		out.Lines = append(out.Lines, wire.LineInvoice{LineID: line, Invoice: invoices[invoiceOf[line]]})
	}
	return out, nil
}

// EntityInvoiceLines is GET /entities/{ref}/invoice-lines: the lines linked to the entity
// kind:ref (the "bought on" read of any entity page), newest invoice first; none for an
// entity no line names. bad_entity_ref for a ref that is not kind:ref.
func EntityInvoiceLines(ctx context.Context, q Querier, ref string) (wire.EntityLines, error) {
	found := entityRefText.FindStringSubmatch(ref)
	if strings.ContainsRune(ref, 0) || found == nil {
		return wire.EntityLines{}, entityRefused(422, "bad_entity_ref",
			"an entity is named `kind:ref`, such as `printer:<id>` or `order:<id>`")
	}
	lines, err := collect(ctx, q, func(r pgx.Row) (wire.EntityLine, error) {
		var l wire.EntityLine
		return l, r.Scan(&l.LinkID, &l.LineID, &l.InvoiceID, &l.InvoiceNumber, &l.InvoiceDate, &l.InvoiceStatus, &l.SupplierID,
			&l.Currency, &l.Position, &l.Description, &l.Kind, &l.AllocatedCost, &l.Share)
	}, `SELECT k.id::text, l.id::text, i.id::text, i.number, i.invoice_date::text, i.status, i.supplier_id::text, i.currency,
		l.position, l.description, l.kind, l.allocated_cost::text, trim_scale(k.share)::text
		FROM entities e JOIN invoice_line_links k ON k.entity_id = e.id JOIN invoice_lines l ON l.id = k.line_id
		JOIN invoices i ON i.id = l.invoice_id WHERE e.kind = $1 AND e.ref = $2
		ORDER BY i.invoice_date DESC, i.created_at DESC, l.position`, found[1], found[2])
	return wire.EntityLines{Lines: lines}, err
}
