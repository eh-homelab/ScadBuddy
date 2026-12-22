package wire

import (
	"encoding/json"
	"time"
)

// Lots, units and moves: models.py Lot, Move and the stock inputs, field for field. Decimals
// are plain strings ("10", "-5", "333.333333").

// Lot is models.py Lot.
type Lot struct {
	ID                   string          `json:"id"`
	ItemID               string          `json:"item_id"`
	LocationID           *string         `json:"location_id"`
	ReceivedQty          string          `json:"received_qty"`
	OnHand               string          `json:"on_hand"`
	UnitCostMinor        string          `json:"unit_cost_minor"`
	CostUnknown          bool            `json:"cost_unknown"`
	CostCurrency         *string         `json:"cost_currency"`
	ForeignUnitCostMinor *string         `json:"foreign_unit_cost_minor"`
	Origin               string          `json:"origin"`
	InvoiceLineID        *string         `json:"invoice_line_id"`
	ProductionRunID      *string         `json:"production_run_id"`
	Note                 string          `json:"note"`
	ReceivedAt           time.Time       `json:"received_at"`
	CreatedBy            json.RawMessage `json:"created_by"`
	// SourceLotID is the lot a break_down lot came from (#9288), and SourceInvoiceLineID
	// that lot's invoice line, where it was bought.
	SourceLotID         *string `json:"source_lot_id"`
	SourceInvoiceLineID *string `json:"source_invoice_line_id"`
}

// Move is models.py Move.
type Move struct {
	ID              string          `json:"id"`
	At              time.Time       `json:"at"`
	ItemID          string          `json:"item_id"`
	LotID           *string         `json:"lot_id"`
	UnitID          *string         `json:"unit_id"`
	Kind            string          `json:"kind"`
	Qty             string          `json:"qty"`
	UnitCostMinor   string          `json:"unit_cost_minor"`
	AmountMinor     string          `json:"amount_minor"`
	CostUnknown     bool            `json:"cost_unknown"`
	NeedsReview     bool            `json:"needs_review"`
	ReversesMoveID  *string         `json:"reverses_move_id"`
	Reason          string          `json:"reason"`
	OrderID         *string         `json:"order_id"`
	OrderItemID     *string         `json:"order_item_id"`
	ProductionRunID *string         `json:"production_run_id"`
	PrintRunID      *string         `json:"print_run_id"`
	EntityID        *string         `json:"entity_id"`
	Actor           json.RawMessage `json:"actor"`
	// Details are the move's values of its kind's fields, and ReplacesLotID or
	// ReplacesUnitID the stock an in move replaces (#7925).
	Details        json.RawMessage `json:"details"`
	ReplacesLotID  *string         `json:"replaces_lot_id"`
	ReplacesUnitID *string         `json:"replaces_unit_id"`
}

// MoveKind is models.py MoveKind: a kind of stock move, configured at runtime (#7925). A
// system kind is one the code writes; any other is recorded through the move routes.
type MoveKind struct {
	ID         string          `json:"id"`
	Label      string          `json:"label"`
	Effect     *string         `json:"effect"`
	Tracking   []string        `json:"tracking"`
	KindIDs    []string        `json:"kind_ids"`
	Fields     json.RawMessage `json:"fields"`
	UnitStatus *string         `json:"unit_status"`
	Builtin    bool            `json:"builtin"`
	System     bool            `json:"system"`
	ArchivedAt *time.Time      `json:"archived_at"`
	CreatedAt  time.Time       `json:"created_at"`
	UpdatedAt  time.Time       `json:"updated_at"`
}

// UnitStatusKind is models.py UnitStatusKind: a status a unit can take.
type UnitStatusKind struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Builtin bool   `json:"builtin"`
}

// MoveKindList is models.py MoveKindList: the move kinds and the unit statuses.
type MoveKindList struct {
	Kinds    []MoveKind       `json:"kinds"`
	Statuses []UnitStatusKind `json:"statuses"`
}

// MoveKindInput is models.py MoveKindInput. UnitStatus names the status an out move gives a
// unit; a status that does not exist yet is made, labelled UnitStatusLabel (the kind's
// label when absent).
type MoveKindInput struct {
	ID              string          `json:"id"`
	Label           string          `json:"label"`
	Effect          string          `json:"effect"`
	Tracking        []string        `json:"tracking,omitempty"`
	KindIDs         []string        `json:"kind_ids,omitempty"`
	Fields          json.RawMessage `json:"fields,omitempty"`
	UnitStatus      *string         `json:"unit_status,omitempty"`
	UnitStatusLabel *string         `json:"unit_status_label,omitempty"`
}

// MoveKindPatch is models.py MoveKindPatch: an absent field keeps its value; kind_ids null
// makes the kind apply to every item kind; unit_status null drops the kind's unit status,
// which an out kind that tracks units refuses (bad_input). UnitStatusLabel needs
// UnitStatus, and renames that status when it exists and is not builtin.
type MoveKindPatch struct {
	Label           *string         `json:"label,omitempty"`
	Tracking        []string        `json:"tracking,omitempty"`
	KindIDs         Opt[[]string]   `json:"kind_ids,omitzero"`
	Fields          json.RawMessage `json:"fields,omitempty"`
	UnitStatus      Opt[string]     `json:"unit_status,omitzero"`
	UnitStatusLabel *string         `json:"unit_status_label,omitempty"`
}

// MoveOut is models.py MoveOut: an out move of a configured kind on a lot (Qty, all of
// the lot when absent) or a unit (no Qty).
type MoveOut struct {
	Kind    string          `json:"kind"`
	Qty     *Decimal        `json:"qty,omitempty"`
	At      *time.Time      `json:"at,omitempty"`
	Note    string          `json:"note,omitempty"`
	Details json.RawMessage `json:"details,omitempty"`
}

// MoveIn is models.py MoveIn: an in move of a configured kind on an item, which makes a
// new lot (Qty) or new units (Count, or one per ReplacesUnitIDs). Replaced stock gives its
// cost; else UnitCostMinor, or unknown.
type MoveIn struct {
	Kind            string          `json:"kind"`
	Qty             *Decimal        `json:"qty,omitempty"`
	Count           *int            `json:"count,omitempty"`
	UnitCostMinor   *Decimal        `json:"unit_cost_minor,omitempty"`
	LocationID      *string         `json:"location_id,omitempty"`
	At              *time.Time      `json:"at,omitempty"`
	Note            string          `json:"note,omitempty"`
	Details         json.RawMessage `json:"details,omitempty"`
	ReplacesLotID   *string         `json:"replaces_lot_id,omitempty"`
	ReplacesUnitIDs []string        `json:"replaces_unit_ids,omitempty"`
}

// MoveInResult is models.py MoveInResult: the lot or the units an in move made, and its
// moves.
type MoveInResult struct {
	Lot   *Lot   `json:"lot"`
	Units []Unit `json:"units"`
	Moves []Move `json:"moves"`
}

// MoveOutResult is models.py MoveOutResult: the lot or the unit after an out move, and the
// move.
type MoveOutResult struct {
	Lot  *Lot  `json:"lot"`
	Unit *Unit `json:"unit"`
	Move Move  `json:"move"`
}

// ReceiveLot is models.py ReceiveLot: the cost is unit_cost_minor or total_cost_minor (for
// the whole quantity), in currency (the shop's when absent).
type ReceiveLot struct {
	Qty            Decimal    `json:"qty"`
	UnitCostMinor  *Decimal   `json:"unit_cost_minor,omitempty"`
	TotalCostMinor *Decimal   `json:"total_cost_minor,omitempty"`
	Currency       *string    `json:"currency,omitempty"`
	LocationID     *string    `json:"location_id,omitempty"`
	Note           string     `json:"note,omitempty"`
	ReceivedAt     *time.Time `json:"received_at,omitempty"`
	// Line is the invoice line the lot is received on (origin invoice_line). Only Go sets
	// it (an invoice confirm): no body decodes it.
	Line *LineRef `json:"-"`
}

// ReceiveUnits is models.py ReceiveUnits.
type ReceiveUnits struct {
	Count      int      `json:"count"`
	CostMinor  *Decimal `json:"cost_minor,omitempty"`
	Serials    []string `json:"serials,omitempty"`
	LocationID *string  `json:"location_id,omitempty"`
	Name       string   `json:"name,omitempty"`
	// ReceivedAt is when the units came (an invoice confirm sets the invoice line's); nil
	// is the receive's own time.
	ReceivedAt *time.Time `json:"received_at,omitempty"`
	// Line is the invoice line the units are received on (origin invoice_line). Only Go
	// sets it (an invoice confirm): no body decodes it.
	Line *LineRef `json:"-"`
}

// LineRef is an invoice line and its invoice.
type LineRef struct {
	InvoiceID string
	LineID    string
}

// SpoolRef is what a spool's ledger event names (filament_spool_events): the ref_kind and
// ref_id of the write that booked it (both empty for none), and the actor text.
type SpoolRef struct {
	Kind  string
	ID    string
	Actor string
}

// ActorText is api/filament.py actor for an Actor object: the text a ledger event names
// the actor by, its principal, else "anonymous".
func ActorText(by json.RawMessage) string {
	var a struct {
		Principal *string `json:"principal"`
	}
	if json.Unmarshal(by, &a) == nil && a.Principal != nil && *a.Principal != "" {
		return *a.Principal
	}
	return "anonymous"
}

// ReceiveTerm is models.py TermInput: one instance of a term service (a warranty, a
// plan) that starts at starts_at, at cost_minor in the shop currency (unknown when
// absent). Covers names what it covers, each `kind:ref` (`unit:<id>`, `item:<id>`).
// InvoiceLineID is the invoice line that bought it; only a confirm sets it.
type ReceiveTerm struct {
	StartsAt      time.Time `json:"starts_at"`
	CostMinor     *Decimal  `json:"cost_minor,omitempty"`
	Covers        []string  `json:"covers,omitempty"`
	Name          string    `json:"name,omitempty"`
	InvoiceLineID *string   `json:"invoice_line_id,omitempty"`
}

// UseInput is models.py UseInput, plus the order and order item an order's take names.
type UseInput struct {
	Qty         Decimal `json:"qty"`
	LotID       *string `json:"lot_id,omitempty"`
	Entity      *string `json:"entity,omitempty"`
	Reason      string  `json:"reason,omitempty"`
	OrderID     *string `json:"order_id,omitempty"`
	OrderItemID *string `json:"order_item_id,omitempty"`
}

// BreakDownInput is models.py BreakDownInput: a lot broken down into lots of its contents
// (#9288). Qty is how much of the lot, all it has on hand when absent. Each content's
// CostShare weighs its part of the cost; with none given, each unit of every content
// weighs the same.
type BreakDownInput struct {
	Qty      *Decimal           `json:"qty,omitempty"`
	Contents []BreakDownContent `json:"contents"`
	Note     string             `json:"note,omitempty"`
}

// BreakDownContent is one content of a break down: a lot of qty of the item.
type BreakDownContent struct {
	ItemID    string   `json:"item_id"`
	Qty       Decimal  `json:"qty"`
	CostShare *Decimal `json:"cost_share,omitempty"`
}

// BreakDown is a break down's answer: the source lot, the new lots and every move.
type BreakDown struct {
	Source Lot    `json:"source"`
	Lots   []Lot  `json:"lots"`
	Moves  []Move `json:"moves"`
}

// AdjustInput is models.py AdjustInput: a count of one lot.
type AdjustInput struct {
	OnHand Decimal `json:"on_hand"`
	Note   string  `json:"note"`
}

// CountInput is models.py CountInput: a count of the whole item.
type CountInput struct {
	OnHand Decimal `json:"on_hand"`
	Note   string  `json:"note"`
}

// LotPatch is models.py LotPatch: an absent field keeps its value; location_id null
// clears it.
type LotPatch struct {
	UnitCostMinor *Decimal    `json:"unit_cost_minor,omitempty"`
	LocationID    Opt[string] `json:"location_id,omitzero"`
	Note          *string     `json:"note,omitempty"`
	ReceivedAt    *time.Time  `json:"received_at,omitempty"`
}

// UnitPatch is models.py UnitPatch: serial null or blank clears it, as location_id null
// does.
type UnitPatch struct {
	Name       *string     `json:"name,omitempty"`
	Serial     Opt[string] `json:"serial,omitzero"`
	LocationID Opt[string] `json:"location_id,omitzero"`
	ReceivedAt *time.Time  `json:"received_at,omitempty"`
	PrinterID  Opt[string] `json:"printer_id,omitzero"`
}

// UnitStatusInput is models.py UnitStatusInput.
type UnitStatusInput struct {
	Status string  `json:"status"`
	Entity *string `json:"entity,omitempty"`
	Note   string  `json:"note,omitempty"`
}

// RecostedItem is models.py RecostedItem.
type RecostedItem struct {
	OrderID       *string `json:"order_id"`
	OrderItemID   string  `json:"order_item_id"`
	BeforeMinor   string  `json:"before_minor"`
	AfterMinor    string  `json:"after_minor"`
	BeforeUnknown bool    `json:"before_unknown"`
	AfterUnknown  bool    `json:"after_unknown"`
}

// RecostResult is models.py RecostResult.
type RecostResult struct {
	ItemID               string         `json:"item_id"`
	UnitCostMinor        string         `json:"unit_cost_minor"`
	CostUnknown          bool           `json:"cost_unknown"`
	BeforeUnitCostsMinor []string       `json:"before_unit_costs_minor"`
	Moves                int            `json:"moves"`
	Orders               []RecostedItem `json:"orders"`
}

// PrintRunError is bambuddy/runs.py PrintRunError: the problem an operation failed with,
// its members other than type, status, title and detail in extensions.
type PrintRunError struct {
	Type       string         `json:"type"`
	Status     int            `json:"status"`
	Title      string         `json:"title"`
	Detail     string         `json:"detail"`
	Extensions map[string]any `json:"extensions"`
}

// Operation is operations/store.py Operation: an inventory activity as its record
// (inventory_operations) reads. Result is the activity's answer body once it succeeded and
// while crud_requests keeps it; Error is its problem once it failed.
type Operation struct {
	ID         string          `json:"id"`
	Kind       string          `json:"kind"`
	Subject    string          `json:"subject"`
	Status     string          `json:"status"`
	Result     json.RawMessage `json:"result"`
	Error      *PrintRunError  `json:"error"`
	CreatedAt  time.Time       `json:"created_at"`
	FinishedAt *time.Time      `json:"finished_at"`
}

// Estimate is what a take of a quantity would charge per unit now, in minor units of the
// shop currency, and whether any of it is of unknown cost (phase 2 estimate_unit_cost).
type Estimate struct {
	UnitCostMinor string `json:"unit_cost_minor"`
	CostUnknown   bool   `json:"cost_unknown"`
}
