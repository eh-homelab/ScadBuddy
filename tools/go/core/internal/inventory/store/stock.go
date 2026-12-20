package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/handlers"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/model"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/problem"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// Lots, units and moves (phase 2 inventory/stock.py, ported statement for statement with
// its locks, R-K1-1; spec §6.4 and §6.6):
//
//   - A lot item's stock is in lots, each with its own cost (D2). A take uses FIFO by
//     (received_at, id) unless the caller names a lot, one move per lot. Stock may go
//     negative: what no lot holds goes on the newest lot at its cost, flagged needs_review;
//     an item with no lot opens a zero-cost adjustment lot with its cost unknown.
//   - A move's cost is a snapshot (D14): a later lot cost change moves no past move, except
//     through Recost. GiveBack returns each use at the use's own cost, to the same lot.
//   - A unit item's stock is its units in_stock; a status change across that line writes
//     one move of the unit.
//   - Every write keeps stock_lots.on_hand equal to the sum of the lot's moves, and every
//     amount_minor is round(qty * unit_cost_minor, 6) (the stock_moves_amount CHECK).
//
// Locks: the item FOR SHARE (Lock, the base flow's first read), then the rows being changed
// FOR UPDATE. A take locks all of the item's lots in FIFO order, so takes, give-backs and
// counts of one item run one after another. A caller that takes or gives back several
// items in one transaction locks them first with LockItems (in item id order: each item,
// the lock that adds a lot, then its lots), so two such callers cannot deadlock (R-P2-28).
// Every lot insert and every count takes that same open lock before the lots, so no lot
// appears under a caller that holds LockItems (R-P2-32).
//
// Every call here runs in a transaction of store.Tx or store.Write, which takes the event
// log's lock and sets the actor before any row lock.

// recostKinds are the kinds of move a re-cost re-snapshots (phase 2 _RECOST_KINDS).
var recostKinds = []string{"use", "return", "adjust"}

// leaves is a unit's move when it leaves in_stock for the status (phase 2 _LEAVES).
var leaves = map[string]string{"in_service": "use", "sold": "sell", "retired": "retire", "scrapped": "scrap"}

// unitStatuses are the statuses a status change takes (models.py UnitStatus). ended is a
// service term's, which retire.term_end will set (K5).
var unitStatuses = []string{"in_stock", "in_service", "retired", "scrapped", "sold"}

// Target is what a step acts on: an item, or a lot or a unit of one.
type Target struct {
	Item, Lot, Unit string
}

// Subject is what the base flow resolves a step with: the item (the fields its read gives:
// id, kind, kind path, uom, steps, class, special type), its kind chain, and the unit's
// steps when the target is a unit.
type Subject struct {
	Item  wire.Item
	Chain model.Chain
	Unit  model.Steps
}

func lotNotFound(id string) error {
	return &Refused{Status: 404, Code: "lot_not_found", Detail: "no lot: " + id}
}

func unitNotFound(id string) error {
	return &Refused{Status: 404, Code: "unit_not_found", Detail: "no unit: " + id}
}

func printerNotFound(id string) error {
	return &Refused{Status: 404, Code: "printer_not_found", Detail: "no printer: " + id}
}

func locationNotFound(id string) error {
	return &Refused{Status: 404, Code: "location_not_found", Detail: "no location: " + id}
}

func lotEmpty(id string) error {
	return &Refused{Status: 409, Code: "lot_empty", Detail: "the named lot has no stock on hand: " + id}
}

func serialExists(serial string) error {
	return &Refused{Status: 409, Code: "serial_exists", Detail: "another unit of the item has that serial: " + serial}
}

func unitInstalled(id string) error {
	return &Refused{Status: 409, Code: "unit_installed", Detail: "the unit is fitted in another unit: " + id}
}

// notSaleable refuses a sale of a unit whose item, or its kind, is not for sale (#8222).
func notSaleable(itemID string) error {
	return &Refused{Status: 409, Code: "not_saleable", Detail: "the item is not for sale: " + itemID}
}

func wrongCounting(id string) error { return problem.WrongCounting(id) }

// badInput is an input the public model refuses (a pydantic validation error in Python).
func badInput(format string, args ...any) error {
	return &Refused{Status: 422, Code: "bad_input", Detail: fmt.Sprintf(format, args...)}
}

// ClassRefusal is a class that does not resolve, as a refusal: class_changed, class_open or
// class_invalid.
func ClassRefusal(err error) error { return classRefusal(err) }

// StepsRefusal is 422 steps_invalid for the problems that refuse a save or a call
// (handlers.Blocking), or nil.
func StepsRefusal(problems []handlers.Problem) error { return stepsRefusal(problems) }

func isCode(err error, code string) bool {
	var pg *pgconn.PgError
	return errors.As(err, &pg) && pg.Code == code
}

// checkText checks a text field as models.py Text does: no NUL, at most max characters.
func checkText(field, s string, max int) error {
	if strings.ContainsRune(s, 0) || utf8.RuneCountInString(s) > max {
		return badInput("%s is at most %d characters with no NUL", field, max)
	}
	return nil
}

func checkUUID(field string, s *string) error {
	if s != nil && !uuidText.MatchString(*s) {
		return badInput("%s is not a UUID: %q", field, *s)
	}
	return nil
}

var currencyText = regexp.MustCompile(`^[A-Z]{3}$`)

// Lock reads what a step resolves with: the target's item, FOR SHARE when lock (so its kind
// cannot change meanwhile), its kind chain, and a unit's steps. item_not_found,
// lot_not_found or unit_not_found; a class that does not resolve.
func Lock(ctx context.Context, q Querier, at Target, lock bool) (Subject, error) {
	itemID := at.Item
	switch {
	case at.Lot != "":
		if !uuidText.MatchString(at.Lot) {
			return Subject{}, lotNotFound(at.Lot)
		}
		err := q.QueryRow(ctx, `SELECT item_id::text FROM stock_lots WHERE id = $1::uuid`, at.Lot).Scan(&itemID)
		if errors.Is(err, pgx.ErrNoRows) {
			return Subject{}, lotNotFound(at.Lot)
		}
		if err != nil {
			return Subject{}, err
		}
	case at.Unit != "":
		if !uuidText.MatchString(at.Unit) {
			return Subject{}, unitNotFound(at.Unit)
		}
		err := q.QueryRow(ctx, `SELECT item_id::text FROM stock_units WHERE id = $1::uuid`, at.Unit).Scan(&itemID)
		if errors.Is(err, pgx.ErrNoRows) {
			return Subject{}, unitNotFound(at.Unit)
		}
		if err != nil {
			return Subject{}, err
		}
	}
	if !uuidText.MatchString(itemID) {
		return Subject{}, itemNotFound(itemID)
	}
	sql := `SELECT i.id::text, i.kind_id, k.uom, i.steps FROM items i JOIN item_kinds k ON k.id = i.kind_id
		WHERE i.id = $1::uuid`
	if lock {
		sql += ` FOR SHARE OF i`
	}
	var sub Subject
	var steps []byte
	err := q.QueryRow(ctx, sql, itemID).Scan(&sub.Item.ID, &sub.Item.KindID, &sub.Item.UOM, &steps)
	if errors.Is(err, pgx.ErrNoRows) {
		return Subject{}, itemNotFound(itemID)
	}
	if err != nil {
		return Subject{}, err
	}
	if err := json.Unmarshal(steps, &sub.Item.Steps); err != nil {
		return Subject{}, err
	}
	if at.Unit != "" {
		var unit []byte
		if err := q.QueryRow(ctx, `SELECT steps FROM stock_units WHERE id = $1::uuid`, at.Unit).Scan(&unit); err != nil {
			return Subject{}, err
		}
		if err := json.Unmarshal(unit, &sub.Unit); err != nil {
			return Subject{}, err
		}
	}
	set, err := loadKinds(ctx, q)
	if err != nil {
		return Subject{}, err
	}
	sub.Chain = set.chain(sub.Item.KindID)
	sub.Item.KindPath = set.path(sub.Item.KindID)
	cls, special, err := sub.Chain.Class()
	if err != nil {
		return Subject{}, classRefusal(err)
	}
	sub.Item.Class = wire.Class{Nature: opt(cls.Nature), Role: opt(cls.Role), Counting: opt(cls.Counting), Billing: opt(cls.Billing)}
	sub.Item.SpecialType = opt(special)
	return sub, nil
}

// lotItem is phase 2 _item(conn, item_id, "lot", lock): the item, refused unless it is
// counted in lots (step_not_applicable for one that is not counted, R-K1-23).
func lotItem(ctx context.Context, tx pgx.Tx, itemID string, lock bool) (wire.Item, error) {
	return countedItem(ctx, tx, itemID, "lot", lock)
}

func countedItem(ctx context.Context, tx pgx.Tx, itemID, counting string, lock bool) (wire.Item, error) {
	sub, err := Lock(ctx, tx, Target{Item: itemID}, lock)
	if err != nil {
		return wire.Item{}, err
	}
	switch got := deref(sub.Item.Class.Counting); {
	case got == "":
		return wire.Item{}, &Refused{Status: 409, Code: "step_not_applicable",
			Detail: "the item's class is not counted: " + sub.Item.ID, Fields: map[string]any{"class": sub.Item.Class}}
	case got != counting:
		return wire.Item{}, wrongCounting(sub.Item.ID)
	}
	return sub.Item, nil
}
