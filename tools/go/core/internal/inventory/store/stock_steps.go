package store

import (
	"context"
	"encoding/json"
	"errors"
	"math/big"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/handlers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// -- the steps (handlers.Stock) --------------------------------------------------------

// Stock is the stock store the K1 default handlers write through (handlers.Stock). The
// base flow has locked the item (Lock) before any of its calls.
type Stock struct{}

var _ handlers.Stock = Stock{}

func checkReceiveLot(in wire.ReceiveLot) error {
	if in.UnitCostMinor != nil && in.TotalCostMinor != nil {
		return badInput("give unit_cost_minor or total_cost_minor, not both")
	}
	if in.Currency != nil && !currencyText.MatchString(*in.Currency) {
		return badInput("a currency is three capital letters: %q", *in.Currency)
	}
	if err := checkUUID("location_id", in.LocationID); err != nil {
		return err
	}
	if err := receivedNotFuture(in.ReceivedAt); err != nil {
		return err
	}
	return checkText("note", in.Note, 4000)
}

// ReceivedAhead is how far past now a received_at may be: a date-only received_at (an
// invoice line's day) is midnight UTC, which east of UTC is up to a day ahead of now.
const ReceivedAhead = 24 * time.Hour

// receivedNotFuture refuses a received_at more than ReceivedAhead after now, bad_input:
// the stock's later moves, booked at now, would sort before its receive move (#10948).
func receivedNotFuture(at *time.Time) error {
	if at != nil && at.After(time.Now().Add(ReceivedAhead)) {
		return badInput("received_at is in the future: %s", at.UTC().Format(time.RFC3339))
	}
	return nil
}

// ReceiveLot is phase 2 receive_in: a new lot (origin manual) and its receive move. A cost
// in a currency other than the shop's opens it at 0 with its cost unknown, cost_currency
// set and the cost given kept as foreign_unit_cost_minor (R-7067-11, D11, R-P2-11); a
// receive with no cost opens at 0 with its cost unknown too. A lot received on an invoice
// line (in.Line) has origin invoice_line and the line's id.
func (Stock) ReceiveLot(ctx context.Context, tx pgx.Tx, item wire.Item, in wire.ReceiveLot, shop string, by json.RawMessage) (wire.Lot, error) {
	// With no shop currency every named currency would count as foreign and the cost
	// would be stored as unknown: the caller's fault, so a failure, not a refusal.
	if shop == "" {
		return wire.Lot{}, errors.New("store: a receive needs the shop's currency")
	}
	if err := checkReceiveLot(in); err != nil {
		return wire.Lot{}, err
	}
	qty, err := decimal(in.Qty)
	if err != nil {
		return wire.Lot{}, err
	}
	if err := positive(item.UOM, qty); err != nil {
		return wire.Lot{}, err
	}
	currency := shop
	if in.Currency != nil {
		currency = *in.Currency
	}
	var given *big.Rat
	switch {
	case in.UnitCostMinor != nil:
		if given, err = cost(*in.UnitCostMinor); err != nil {
			return wire.Lot{}, err
		}
	case in.TotalCostMinor != nil:
		total, err := cost(*in.TotalCostMinor)
		if err != nil {
			return wire.Lot{}, err
		}
		given = six(new(big.Rat).Quo(total, qty))
	}
	unitCost, unknown := new(big.Rat), true
	var costCurrency, foreign *string
	switch {
	case currency != shop:
		costCurrency = &currency
		if given != nil {
			foreign = ptrTo(arg(given))
		}
	case given != nil:
		unitCost, unknown = given, false
	}
	// Every lot insert takes the item's open lock first, so no lot appears under a caller
	// that holds LockItems (R-P2-32).
	if err := openLock(ctx, tx, item.ID); err != nil {
		return wire.Lot{}, err
	}
	origin, line := "manual", (*string)(nil)
	if in.Line != nil {
		origin, line = "invoice_line", &in.Line.LineID
	}
	var id string
	var at time.Time
	err = tx.QueryRow(ctx, `INSERT INTO stock_lots (item_id, location_id, received_qty, on_hand, unit_cost_minor,
		cost_unknown, cost_currency, foreign_unit_cost_minor, origin, invoice_line_id, note, received_at, created_by)
		VALUES ($1::uuid, $2::uuid, $3::numeric, 0, $4::numeric, $5, $6, $7::numeric, $11, $12::uuid, $8,
		coalesce($9::timestamptz, clock_timestamp()), $10::jsonb) RETURNING id::text, received_at`,
		item.ID, in.LocationID, arg(qty), arg(unitCost), unknown, costCurrency, foreign, in.Note, in.ReceivedAt,
		string(by), origin, line).Scan(&id, &at)
	if isCode(err, "23503") {
		return wire.Lot{}, locationNotFound(deref(in.LocationID))
	}
	if err != nil {
		return wire.Lot{}, err
	}
	if _, err := (move{Item: item.ID, Lot: &id, Kind: "receive", Qty: qty, Cost: unitCost, Unknown: unknown,
		Reason: in.Note, By: by, At: &at}).write(ctx, tx); err != nil {
		return wire.Lot{}, err
	}
	l, _, err := Lot(ctx, tx, id)
	return l, err
}

func ptrTo(s string) *string { return &s }

func checkReceiveUnits(in wire.ReceiveUnits) error {
	if in.Count < 1 || in.Count > 100 {
		return badInput("count is 1 to 100, not %d", in.Count)
	}
	if in.Serials != nil && len(in.Serials) != in.Count {
		return badInput("serials has one entry per unit")
	}
	for _, s := range in.Serials {
		if err := checkText("a serial", s, 200); err != nil {
			return err
		}
	}
	if err := checkUUID("location_id", in.LocationID); err != nil {
		return err
	}
	if err := receivedNotFuture(in.ReceivedAt); err != nil {
		return err
	}
	return checkText("name", in.Name, 200)
}

// ReceiveUnits is phase 2 receive_units: count units in_stock, each with a receive move.
// With no cost_minor their cost is unknown. A blank serial is stored as null. Units received
// on an invoice line (in.Line) have origin invoice_line and the line's id.
func (Stock) ReceiveUnits(ctx context.Context, tx pgx.Tx, item wire.Item, in wire.ReceiveUnits, by json.RawMessage) ([]wire.Unit, error) {
	if err := checkReceiveUnits(in); err != nil {
		return nil, err
	}
	unitCost, unknown := new(big.Rat), true
	if in.CostMinor != nil {
		c, err := cost(*in.CostMinor)
		if err != nil {
			return nil, err
		}
		unitCost, unknown = c, false
	}
	serials := in.Serials
	if len(serials) == 0 {
		serials = make([]string, in.Count)
	}
	origin, line := "manual", (*string)(nil)
	if in.Line != nil {
		origin, line = "invoice_line", &in.Line.LineID
	}
	made := []string{}
	for _, raw := range serials {
		var serial *string
		if s := strings.TrimSpace(raw); s != "" {
			serial = &s
		}
		var id string
		var at time.Time
		err := tx.QueryRow(ctx, `INSERT INTO stock_units (item_id, serial, name, location_id, cost_minor, cost_unknown,
			origin, invoice_line_id, created_by, received_at) VALUES ($1::uuid, $2, $3, $4::uuid, $5::numeric, $6, $7, $8::uuid,
			$9::jsonb, coalesce($10::timestamptz, clock_timestamp())) RETURNING id::text, received_at`,
			item.ID, serial, in.Name, in.LocationID, arg(unitCost), unknown, origin, line, string(by), in.ReceivedAt).Scan(&id, &at)
		switch {
		case isCode(err, "23505"):
			return nil, serialExists(deref(serial))
		case isCode(err, "23503"):
			return nil, locationNotFound(deref(in.LocationID))
		case err != nil:
			return nil, err
		}
		if _, err := (move{Item: item.ID, Unit: &id, Kind: "receive", Qty: big.NewRat(1, 1), Cost: unitCost,
			Unknown: unknown, By: by, At: &at}).write(ctx, tx); err != nil {
			return nil, err
		}
		made = append(made, id)
	}
	return collect(ctx, tx, scanUnit, `SELECT `+unitColumns+` FROM stock_units WHERE id = ANY($1::uuid[])
		ORDER BY received_at, id`, made)
}

func checkReceiveTerm(in wire.ReceiveTerm, months int) error {
	if in.StartsAt.IsZero() {
		return badInput("a term needs starts_at")
	}
	if months < 1 {
		return badInput("term_months is at least 1, not %d", months)
	}
	if len(in.Covers) > 100 {
		return badInput("a term covers at most 100 things")
	}
	if err := checkUUID("invoice_line_id", in.InvoiceLineID); err != nil {
		return err
	}
	return checkText("name", in.Name, 200)
}

// ReceiveTerm is receive.service_term's write (design §4.6): one unit in_stock with
// starts_at and ends_at (months later, by the calendar), and its receive move. With no
// cost_minor its cost is unknown. A term bought on an invoice line has origin
// invoice_line.
func (Stock) ReceiveTerm(ctx context.Context, tx pgx.Tx, item wire.Item, in wire.ReceiveTerm, months int, by json.RawMessage) (wire.Unit, error) {
	if err := checkReceiveTerm(in, months); err != nil {
		return wire.Unit{}, err
	}
	unitCost, unknown := new(big.Rat), true
	if in.CostMinor != nil {
		c, err := cost(*in.CostMinor)
		if err != nil {
			return wire.Unit{}, err
		}
		unitCost, unknown = c, false
	}
	origin := "manual"
	if in.InvoiceLineID != nil {
		origin = "invoice_line"
	}
	starts := in.StartsAt.UTC()
	var id string
	var at time.Time
	err := tx.QueryRow(ctx, `INSERT INTO stock_units (item_id, name, cost_minor, cost_unknown, origin, invoice_line_id,
		starts_at, ends_at, created_by) VALUES ($1::uuid, $2, $3::numeric, $4, $5, $6::uuid, $7, $8, $9::jsonb)
		RETURNING id::text, received_at`,
		item.ID, in.Name, arg(unitCost), unknown, origin, in.InvoiceLineID, starts, starts.AddDate(0, months, 0),
		string(by)).Scan(&id, &at)
	if isCode(err, "23503") {
		return wire.Unit{}, badInput("no invoice line: %s", deref(in.InvoiceLineID))
	}
	if err != nil {
		return wire.Unit{}, err
	}
	if _, err := (move{Item: item.ID, Unit: &id, Kind: "receive", Qty: big.NewRat(1, 1), Cost: unitCost,
		Unknown: unknown, By: by, At: &at}).write(ctx, tx); err != nil {
		return wire.Unit{}, err
	}
	u, _, err := Unit(ctx, tx, id)
	return u, err
}

func checkUse(in wire.UseInput) error {
	if err := checkUUID("lot_id", in.LotID); err != nil {
		return err
	}
	if in.Entity != nil && utf8.RuneCountInString(*in.Entity) > 200 {
		return badInput("an entity is at most 200 characters")
	}
	for field, v := range map[string]*string{"order_id": in.OrderID, "order_item_id": in.OrderItemID} {
		if v != nil {
			if err := checkText(field, *v, 200); err != nil {
				return err
			}
		}
	}
	return checkText("reason", in.Reason, 4000)
}

// Take is phase 2 use and take: qty out of the item's lots, the named lot first, then FIFO;
// what no lot holds goes on the newest lot at its cost with needs_review, and an item with
// no lot opens a zero-cost adjustment lot of unknown cost (spec §6.6). One move per lot, at
// the lot's cost now (cost.lot_fifo's snapshot), on the entity in.Entity names.
func (Stock) Take(ctx context.Context, tx pgx.Tx, item wire.Item, in wire.UseInput, by json.RawMessage) ([]wire.Move, error) {
	if err := checkUse(in); err != nil {
		return nil, err
	}
	qty, err := decimal(in.Qty)
	if err != nil {
		return nil, err
	}
	if err := positive(item.UOM, qty); err != nil {
		return nil, err
	}
	entityID, err := entity(ctx, tx, in.Entity)
	if err != nil {
		return nil, err
	}
	lots, err := lockLots(ctx, tx, item.ID)
	if err != nil {
		return nil, err
	}
	named := deref(in.LotID)
	// Before a lot is opened, so a caller that goes on in its transaction keeps none.
	if named != "" && !slices.ContainsFunc(lots, func(l lotRow) bool { return strings.EqualFold(l.ID, named) }) {
		return nil, lotNotFound(named)
	}
	if len(lots) == 0 {
		if lots, err = openLots(ctx, tx, item.ID, by); err != nil {
			return nil, err
		}
	}
	plan, err := fifo(lots, qty, named)
	if err != nil {
		return nil, err
	}
	out := []wire.Move{}
	for _, p := range plan {
		m, err := (move{Item: item.ID, Lot: &p.lot.ID, Kind: "use", Qty: new(big.Rat).Neg(p.qty), Cost: p.lot.Cost,
			Unknown: p.lot.Unknown, Review: p.short, Reason: in.Reason, OrderID: in.OrderID,
			OrderItemID: in.OrderItemID, EntityID: entityID, By: by}).write(ctx, tx)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, nil
}

// counted is a count's on_hand and note as models.py CountInput and AdjustInput take them:
// 0 or more, whole for an each item, and a note that is not blank (stripped).
func counted(uom string, onHand wire.Decimal, note string) (*big.Rat, string, error) {
	note = strings.TrimSpace(note)
	if note == "" {
		return nil, "", badInput("a count needs a note")
	}
	if err := checkText("note", note, 4000); err != nil {
		return nil, "", err
	}
	qty, err := decimal(onHand)
	if err != nil {
		return nil, "", err
	}
	if qty.Sign() < 0 {
		return nil, "", badQuantity(string(onHand))
	}
	return qty, note, whole(uom, qty)
}

// CountItem is phase 2 count_item: a count of the whole item, as adjust moves, one per lot
// it changes, in FIFO order. No lot keeps an offsetting negative balance (R-P2-15): each
// negative lot is brought to 0, then a lower count takes the difference FIFO from the lots
// with stock, and a higher one adds it to the newest lot at its cost (a new adjustment lot
// of unknown cost when there is none).
func (Stock) CountItem(ctx context.Context, tx pgx.Tx, item wire.Item, in wire.CountInput, by json.RawMessage) ([]wire.Move, error) {
	onHand, note, err := counted(item.UOM, in.OnHand, in.Note)
	if err != nil {
		return nil, err
	}
	// The lock order of LockItems: the open lock, then the lots (R-P2-32).
	if err := openLock(ctx, tx, item.ID); err != nil {
		return nil, err
	}
	lots, err := lockLots(ctx, tx, item.ID)
	if err != nil {
		return nil, err
	}
	change := map[string]*big.Rat{}
	stocked := new(big.Rat)
	for _, l := range lots {
		if l.OnHand.Sign() < 0 {
			change[l.ID] = new(big.Rat).Neg(l.OnHand)
		} else {
			stocked.Add(stocked, l.OnHand)
		}
	}
	add := func(id string, by *big.Rat) {
		if change[id] == nil {
			change[id] = new(big.Rat)
		}
		change[id].Add(change[id], by)
	}
	delta := new(big.Rat).Sub(onHand, stocked)
	switch delta.Sign() {
	case -1:
		plan, err := fifo(lots, new(big.Rat).Neg(delta), "")
		if err != nil {
			return nil, err
		}
		for _, p := range plan {
			add(p.lot.ID, new(big.Rat).Neg(p.qty))
		}
	case 1:
		if len(lots) == 0 {
			if lots, err = openLots(ctx, tx, item.ID, by); err != nil {
				return nil, err
			}
		}
		add(lots[len(lots)-1].ID, delta)
	}
	out := []wire.Move{}
	for _, l := range lots {
		c := change[l.ID]
		if c == nil || c.Sign() == 0 {
			continue
		}
		m, err := (move{Item: item.ID, Lot: &l.ID, Kind: "adjust", Qty: c, Cost: l.Cost, Unknown: l.Unknown,
			Reason: note, By: by}).write(ctx, tx)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, nil
}

// AdjustLot is phase 2 adjust_lot: a count of one lot, one adjust move of the difference at
// the lot's cost, none when the count matches.
func (Stock) AdjustLot(ctx context.Context, tx pgx.Tx, item wire.Item, lotID string, in wire.AdjustInput, by json.RawMessage) ([]wire.Move, error) {
	l, err := lockedLot(ctx, tx, lotID)
	if err != nil {
		return nil, err
	}
	onHand, note, err := counted(item.UOM, in.OnHand, in.Note)
	if err != nil {
		return nil, err
	}
	delta := new(big.Rat).Sub(onHand, l.OnHand)
	if delta.Sign() == 0 {
		return []wire.Move{}, nil
	}
	m, err := (move{Item: l.ItemID, Lot: &l.ID, Kind: "adjust", Qty: delta, Cost: l.Cost, Unknown: l.Unknown,
		Reason: note, By: by}).write(ctx, tx)
	if err != nil {
		return nil, err
	}
	return []wire.Move{m}, nil
}

// PlaceLot is phase 2 update_lot's location_id: the lot's place (nil clears it), no move.
func (Stock) PlaceLot(ctx context.Context, tx pgx.Tx, lotID string, location *string) error {
	if err := checkUUID("location_id", location); err != nil {
		return err
	}
	if _, err := lockedLot(ctx, tx, lotID); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `UPDATE stock_lots SET location_id = $1::uuid WHERE id = $2::uuid`, location, lotID)
	if isCode(err, "23503") {
		return locationNotFound(deref(location))
	}
	return err
}

// PlaceUnit is phase 2 update_unit's location_id: the unit's place (nil clears it), no
// move.
func (Stock) PlaceUnit(ctx context.Context, tx pgx.Tx, unitID string, location *string) error {
	if err := checkUUID("location_id", location); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `UPDATE stock_units SET location_id = $1::uuid WHERE id = $2::uuid`, location, unitID)
	if isCode(err, "23503") {
		return locationNotFound(deref(location))
	}
	if err == nil && tag.RowsAffected() == 0 {
		return unitNotFound(unitID)
	}
	return err
}

// SetUnitStatus is phase 2 set_unit_status: a new status. Leaving in_stock writes a move of
// -1 (in_service a use, sold a sell, retired a retire, scrapped a scrap), coming back to it
// a return of +1, at the unit's cost; a change between two statuses out of stock moves no
// stock. Only the move keeps an entity and a note, so a change that writes no move (between
// two statuses out of stock, or to the same status) refuses them, 422 bad_input (#7465).
// Sets in_service_at on first service and retired_at on retire or scrap.
// unit_installed for a unit fitted in another (#7278), and not_saleable for a sale of a unit
// whose item (or, unset, its kind) is not for sale (#8222).
func (Stock) SetUnitStatus(ctx context.Context, tx pgx.Tx, unitID string, in wire.UnitStatusInput, by json.RawMessage) (wire.Unit, error) {
	if !slices.Contains(unitStatuses, in.Status) {
		return wire.Unit{}, badInput("a status is one of %s, not %q", strings.Join(unitStatuses, ", "), in.Status)
	}
	if in.Entity != nil && utf8.RuneCountInString(*in.Entity) > 200 {
		return wire.Unit{}, badInput("an entity is at most 200 characters")
	}
	if err := checkText("note", in.Note, 4000); err != nil {
		return wire.Unit{}, err
	}
	var itemID, status, costText string
	var installed *string
	var unknown bool
	err := tx.QueryRow(ctx, `SELECT item_id::text, status, installed_in_unit_id::text, cost_minor::text, cost_unknown
		FROM stock_units WHERE id = $1::uuid FOR UPDATE`, unitID).Scan(&itemID, &status, &installed, &costText, &unknown)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.Unit{}, unitNotFound(unitID)
	}
	if err != nil {
		return wire.Unit{}, err
	}
	if installed != nil {
		return wire.Unit{}, unitInstalled(unitID)
	}
	if in.Status == "sold" && status != "sold" {
		var saleable bool
		if err := tx.QueryRow(ctx, `SELECT coalesce(i.saleable, k.saleable) FROM items i
			JOIN item_kinds k ON k.id = i.kind_id WHERE i.id = $1::uuid`, itemID).Scan(&saleable); err != nil {
			return wire.Unit{}, err
		}
		if !saleable {
			return wire.Unit{}, notSaleable(itemID)
		}
	}
	wasIn, nowIn := status == "in_stock", in.Status == "in_stock"
	if wasIn == nowIn && (in.Entity != nil || in.Note != "") {
		return wire.Unit{}, badInput("a change from %s to %s writes no move, so it keeps no entity or note", status, in.Status)
	}
	if in.Status != status {
		if wasIn != nowIn {
			entityID, err := entity(ctx, tx, in.Entity)
			if err != nil {
				return wire.Unit{}, err
			}
			kind, qty := leaves[in.Status], big.NewRat(-1, 1)
			if nowIn {
				kind, qty = "return", big.NewRat(1, 1)
			}
			if _, err := (move{Item: itemID, Unit: &unitID, Kind: kind, Qty: qty, Cost: numeric(costText),
				Unknown: unknown, EntityID: entityID, Reason: in.Note, By: by}).write(ctx, tx); err != nil {
				return wire.Unit{}, err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE stock_units SET status = $1,
			in_service_at = CASE WHEN $1 = 'in_service' THEN coalesce(in_service_at, now()) ELSE in_service_at END,
			retired_at = CASE WHEN $1 IN ('retired', 'scrapped') THEN now()
				WHEN $1 IN ('in_stock', 'in_service') THEN NULL ELSE retired_at END
			WHERE id = $2::uuid`, in.Status, unitID); err != nil {
			return wire.Unit{}, err
		}
	}
	u, _, err := Unit(ctx, tx, unitID)
	return u, err
}

func itemUOM(ctx context.Context, q pgx.Tx, itemID string) (string, error) {
	var uom string
	err := q.QueryRow(ctx, `SELECT k.uom FROM items i JOIN item_kinds k ON k.id = i.kind_id WHERE i.id = $1::uuid`,
		itemID).Scan(&uom)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", itemNotFound(itemID)
	}
	return uom, err
}

// EstimateLots is phase 2 estimate_unit_cost: what a take of qty would charge per unit now
// for the part of it of known cost (the known lots' amounts over qty), and whether any of
// it is of unknown cost (R-P2-29). It reads only. An item with no lot is (0, true), as a
// take would open a zero-cost lot of unknown cost. bad_quantity where a take would refuse
// it (R-P2-16).
func (Stock) EstimateLots(ctx context.Context, q pgx.Tx, itemID string, qty *big.Rat) (*big.Rat, bool, error) {
	uom, err := itemUOM(ctx, q, itemID)
	if err != nil {
		return nil, false, err
	}
	if err := positive(uom, qty); err != nil {
		return nil, false, err
	}
	lots, err := collect(ctx, q, scanLotRow, `SELECT `+lotCalc+` FROM stock_lots WHERE item_id = $1::uuid
		ORDER BY received_at, id`, itemID)
	if err != nil {
		return nil, false, err
	}
	if len(lots) == 0 {
		return new(big.Rat), true, nil
	}
	plan, err := fifo(lots, qty, "")
	if err != nil {
		return nil, false, err
	}
	total, unknown := new(big.Rat), false
	for _, p := range plan {
		amt, err := amount(p.qty, p.lot.Cost)
		if err != nil {
			return nil, false, err
		}
		if p.lot.Unknown {
			unknown = true
		} else {
			total.Add(total, amt)
		}
	}
	return six(total.Quo(total, qty)), unknown, nil
}

// EstimateUnits is cost.unit's estimate: the qty oldest units in stock, each at its own
// cost (the snapshot its moves take). A unit of unknown cost, or fewer units than qty,
// makes it unknown, as a take of a lot item past its stock would.
func (Stock) EstimateUnits(ctx context.Context, q pgx.Tx, itemID string, qty *big.Rat) (*big.Rat, bool, error) {
	if _, err := itemUOM(ctx, q, itemID); err != nil {
		return nil, false, err
	}
	if err := positive("each", qty); err != nil {
		return nil, false, err
	}
	rows, err := q.Query(ctx, `SELECT cost_minor::text, cost_unknown FROM stock_units WHERE item_id = $1::uuid
		AND status = 'in_stock' ORDER BY received_at, id LIMIT $2`, itemID, qty.Num().Int64())
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	total, unknown, n := new(big.Rat), false, 0
	for rows.Next() {
		var c string
		var u bool
		if err := rows.Scan(&c, &u); err != nil {
			return nil, false, err
		}
		n++
		if u {
			unknown = true
		} else {
			total.Add(total, numeric(c))
		}
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	if big.NewRat(int64(n), 1).Cmp(qty) < 0 {
		unknown = true
	}
	return six(total.Quo(total, qty)), unknown, nil
}
