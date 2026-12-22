package wire

import (
	"encoding/json"
	"time"
)

// The invoice models of K3 (#9006, plan Task 5): an invoice and its lines, in the one line
// model of every kind (ruling 6). Each answer holds the fields of purchasing_models.py
// Invoice and InvoiceDetail, so a forwarder can pass it through. A line holds the generic
// fields of the K3 migration; the filament fields of purchasing_models.py InvoiceLine
// (type_id, supplier_product_id, proposed_type, update_spool_ids, spool_ids) are the
// forwarder's projections. Invoice money is in major units of the invoice's currency, as
// the numeric(12,4) columns write it ("46.8000"); quantities are plain decimals.

// FileRef is purchasing_models.py FileRef: the invoice's file.
type FileRef struct {
	Name      string `json:"name"`
	MediaType string `json:"media_type"`
	Size      int64  `json:"size"`
}

// Invoice is purchasing_models.py Invoice. Difference is the total less the lines' totals
// and shipping; Reconciles says it is within the confirm's tolerance. SpoolCount counts
// the spools whose invoice line is one of the invoice's, archived ones too.
type Invoice struct {
	ID            string     `json:"id"`
	CreatedAt     time.Time  `json:"created_at"`
	UpdatedAt     time.Time  `json:"updated_at"`
	SupplierID    string     `json:"supplier_id"`
	Number        *string    `json:"number"`
	InvoiceDate   string     `json:"invoice_date"`
	Currency      string     `json:"currency"`
	Subtotal      string     `json:"subtotal"`
	Shipping      string     `json:"shipping"`
	Tax           string     `json:"tax"`
	Total         string     `json:"total"`
	Status        string     `json:"status"`
	ImportRunID   *string    `json:"import_run_id"`
	ConfirmedAt   *time.Time `json:"confirmed_at"`
	Note          *string    `json:"note"`
	MinorExponent int        `json:"minor_exponent"`
	Difference    string     `json:"difference"`
	Reconciles    bool       `json:"reconciles"`
	LineCount     int        `json:"line_count"`
	SpoolCount    int        `json:"spool_count"`
	File          *FileRef   `json:"file"`
}

// InvoiceDetail is purchasing_models.py InvoiceDetail: the invoice and its lines by
// position.
type InvoiceDetail struct {
	Invoice
	Lines []InvoiceLine `json:"lines"`
}

// InvoiceConfirm is purchasing_models.py InvoiceConfirm, the confirm's body: the values a
// person gives for each line that costs 0 (#9301).
type InvoiceConfirm struct {
	ZeroCost []ZeroCostValue `json:"zero_cost"`
}

// ZeroCostValue is purchasing_models.py ZeroCostValue: for the $0 line at Position, what
// one pack of its offer is worth, in minor units of the invoice's currency (the line's price
// point), and, for a line of a spool type, the type's cost per kg.
type ZeroCostValue struct {
	Position        int      `json:"position"`
	OfferValueMinor int64    `json:"offer_value_minor"`
	TypeCostPerKg   *Decimal `json:"type_cost_per_kg"`
}

// InvoiceConfirmed is the confirm's answer: the invoice, and the ids of the spool types
// that its lines' proposed items made (the API starts their profile fetches). The ids are
// empty when the invoice was confirmed before.
type InvoiceConfirmed struct {
	InvoiceDetail
	NewTypeIDs []string `json:"new_type_ids"`
}

// Made is a lot or a unit with the line's invoice_line_id: Kind "lot" or "unit", and for a
// unit with a spool (filament_spools.unit_id) the spool's id.
type Made struct {
	Kind    string  `json:"kind"`
	ID      string  `json:"id"`
	SpoolID *string `json:"spool_id"`
}

// LineLink is a row of invoice_line_links: the entity the line is linked to (Entity is its
// kind:ref), its share of the line's cost, and the consumer row it wrote.
type LineLink struct {
	ID                 string    `json:"id"`
	EntityID           string    `json:"entity_id"`
	Entity             string    `json:"entity"`
	Share              *string   `json:"share"`
	MaintenanceEventID *string   `json:"maintenance_event_id"`
	CostEntryID        *string   `json:"cost_entry_id"`
	CreatedAt          time.Time `json:"created_at"`
}

// InvoiceLine is one line of the one line model. Quantity counts the packs billed;
// BilledUnits is quantity × pack_size; ReceivedUnits is what came, null for as billed.
// OwedUnits is what is billed, not yet received and still coming (a back-order, #8778
// Ruling D7), "0" for none. FreeUnits is what came above the billed units, ShortUnits the
// billed units less what came and what is owed, else "0". UnitCost is allocated_cost over
// the units received and owed, at four places (ruling 4: the price paid is spread over
// everything received or still coming).
type InvoiceLine struct {
	ID            string        `json:"id"`
	CreatedAt     time.Time     `json:"created_at"`
	UpdatedAt     time.Time     `json:"updated_at"`
	InvoiceID     string        `json:"invoice_id"`
	Position      int           `json:"position"`
	Description   string        `json:"description"`
	SKU           *string       `json:"sku"`
	VariantID     *string       `json:"variant_id"` // invoiceparse.VariantID of the SKU: a Bambu Lab filament's variant
	Quantity      int           `json:"quantity"`
	UnitPrice     string        `json:"unit_price"`
	LineSubtotal  string        `json:"line_subtotal"`
	LineTax       string        `json:"line_tax"`
	LineTotal     string        `json:"line_total"`
	AllocatedCost string        `json:"allocated_cost"`
	TaxBasis      string        `json:"tax_basis"`
	ColourCode    *string       `json:"colour_code"`
	Kind          string        `json:"kind"`
	ItemID        *string       `json:"item_id"`
	OfferID       *string       `json:"offer_id"`
	PackSize      string        `json:"pack_size"`
	ReceivedUnits *string       `json:"received_units"`
	OwedUnits     string        `json:"owed_units"`
	ProposedItem  *ProposedItem `json:"proposed_item"`
	AdoptIDs      []string      `json:"adopt_ids"` // lot, unit or spool ids, as InvoiceLineInput's
	ReceivedAt    *string       `json:"received_at"`
	BilledUnits   string        `json:"billed_units"`
	FreeUnits     string        `json:"free_units"`
	ShortUnits    string        `json:"short_units"`
	UnitCost      *string       `json:"unit_cost"`
	Made          []Made        `json:"made"`
	Links         []LineLink    `json:"links"`
}

// ProposedOffer is the offer a confirm makes for a proposed item at the invoice's
// supplier: OfferInput without the supplier and the item, which the confirm knows.
type ProposedOffer struct {
	SKU      string   `json:"sku"`
	URL      *string  `json:"url,omitempty"`
	PackSize *Decimal `json:"pack_size,omitempty"`
	PackUOM  *string  `json:"pack_uom,omitempty"`
	Note     *string  `json:"note,omitempty"`
}

// ProposedItem is an item a line proposes, made only at confirm (ruling 9). KindID is its
// kind, written "kind" as the K3 migration wrote the filament ones. An item of a kind whose
// special type is filament_spool takes SpoolType (the filament form,
// purchasing_models.py SpoolTypeCreate, which names the item); any other takes Name.
type ProposedItem struct {
	KindID       string          `json:"kind"`
	Name         *string         `json:"name,omitempty"`
	Manufacturer *string         `json:"manufacturer,omitempty"`
	Properties   map[string]any  `json:"properties,omitempty"`
	SpoolType    json.RawMessage `json:"spool_type,omitempty"`
	Offer        *ProposedOffer  `json:"offer,omitempty"`
}

// InvoiceLineInput is a line as a person or the import sends it. Kind is stock (the
// default), expense, asset or personal (#9290: a private purchase, which names no item,
// adopts and owes nothing). A line names an item or proposes one, not both. PackSize is
// the offer's when absent, else 1; an offer with no item names the line's item. Each
// AdoptIDs entry names a lot, a unit or a spool (an Adoptable's lot_id, unit_id or
// spool_id) that no invoice line has: the stock the line takes instead of receiving new
// stock. OwedUnits are units billed and still coming (null or "0" for none): with them,
// ReceivedUnits is given, received plus owed is at most the billed units, and ReceivedUnits
// may be 0.
type InvoiceLineInput struct {
	Description   string        `json:"description"`
	SKU           *string       `json:"sku"`
	Quantity      int           `json:"quantity"`
	UnitPrice     Decimal       `json:"unit_price"`
	LineSubtotal  *Decimal      `json:"line_subtotal"`
	LineTax       *Decimal      `json:"line_tax"`
	ColourCode    *string       `json:"colour_code"`
	Kind          *string       `json:"kind"`
	ItemID        *string       `json:"item_id"`
	OfferID       *string       `json:"offer_id"`
	PackSize      *Decimal      `json:"pack_size"`
	ReceivedUnits *Decimal      `json:"received_units"`
	OwedUnits     *Decimal      `json:"owed_units"`
	ProposedItem  *ProposedItem `json:"proposed_item"`
	AdoptIDs      []string      `json:"adopt_ids"`
	ReceivedAt    *string       `json:"received_at"`
}

// LineKindIn is the body of InvoiceLineKind (#9290, #9291): the confirmed line's new kind.
// personal and expense take nothing else. stock and asset name the ItemID the line
// receives, and may name AdoptIDs (lots, units or spools that no invoice line has, as
// ReceiveOwedIn's) and ReceivedAt (the day it came, today when absent).
type LineKindIn struct {
	Kind       string   `json:"kind"`
	ItemID     *string  `json:"item_id"`
	AdoptIDs   []string `json:"adopt_ids"`
	ReceivedAt *string  `json:"received_at"`
}

// ReceiveOwedIn is the body of InvoiceReceiveOwed (#8778 Ruling D7): Units of the line's
// owed units came (above 0, at most what it owes). Each AdoptIDs entry names a lot, a unit
// or a spool that no invoice line has, which takes the line's unit cost instead of new
// stock, as a confirm's adopt does. ReceivedAt is the day they came, today (UTC) when absent.
type ReceiveOwedIn struct {
	Units      Decimal  `json:"units"`
	AdoptIDs   []string `json:"adopt_ids"`
	ReceivedAt *string  `json:"received_at"`
}

// InvoiceInput is purchasing_models.py InvoiceCreate.
type InvoiceInput struct {
	SupplierID  string             `json:"supplier_id"`
	Number      *string            `json:"number"`
	InvoiceDate string             `json:"invoice_date"`
	Currency    string             `json:"currency"`
	Subtotal    Decimal            `json:"subtotal"`
	Shipping    *Decimal           `json:"shipping"`
	Tax         *Decimal           `json:"tax"`
	Total       Decimal            `json:"total"`
	Note        *string            `json:"note"`
	ImportRunID *string            `json:"import_run_id"`
	Lines       []InvoiceLineInput `json:"lines"`
}

// InvoicePatch is purchasing_models.py InvoicePatch: an absent field keeps its value. A
// null clears number, note or import_run_id; any other null is refused. IfImportRunID is
// not a column: the write applies only while the invoice's import_run_id is that value
// (null for none).
type InvoicePatch struct {
	SupplierID    Opt[string]  `json:"supplier_id,omitzero"`
	Number        Opt[string]  `json:"number,omitzero"`
	InvoiceDate   Opt[string]  `json:"invoice_date,omitzero"`
	Currency      Opt[string]  `json:"currency,omitzero"`
	Subtotal      Opt[Decimal] `json:"subtotal,omitzero"`
	Shipping      Opt[Decimal] `json:"shipping,omitzero"`
	Tax           Opt[Decimal] `json:"tax,omitzero"`
	Total         Opt[Decimal] `json:"total,omitzero"`
	Note          Opt[string]  `json:"note,omitzero"`
	ImportRunID   Opt[string]  `json:"import_run_id,omitzero"`
	IfImportRunID Opt[string]  `json:"if_import_run_id,omitzero"`
}

// InvoiceLines is the body of InvoiceLinesReplace: every line of the draft, in order.
type InvoiceLines struct {
	Lines []InvoiceLineInput `json:"lines"`
}

// InvoiceFile is the body of InvoiceSetFile: the blob key the API stored the file under
// (R-K3-9: the upload stays in Python), and its pointer.
type InvoiceFile struct {
	Key       string `json:"key"`
	Name      string `json:"name"`
	MediaType string `json:"media_type"`
	Size      int64  `json:"size"`
}

// ItemMatch is an item a line could be: By says how it matched (sku, mpn, name or
// colour). OfferID is the invoice's supplier's offer of it, when it has one.
type ItemMatch struct {
	ItemID  string  `json:"item_id"`
	OfferID *string `json:"offer_id"`
	By      string  `json:"by"`
}

// Adoptable is a lot, a unit or a spool a line could take instead of receiving new stock.
// A lot or a unit is of the line's item or of a matched item, with no invoice line. A spool
// is what the matcher of the item's special type finds (store adoptMatchers): for a
// filament item, every spool of the same effective material and colour, archived ones,
// untyped ones and ones of other types too. ItemID is null for a spool with no type, and
// UnitID for a spool with no unit. SpoolID is the unit's spool. Costed says its cost is
// known: a spool's own cost_per_kg or its invoice line, a lot's or a unit's cost. Archived
// says it is no longer in stock. InvoiceLineID is the line a spool was costed by; the
// confirm refuses such a spool.
type Adoptable struct {
	UnitID        *string `json:"unit_id"`
	LotID         *string `json:"lot_id"`
	ItemID        *string `json:"item_id"`
	SpoolID       *string `json:"spool_id"`
	Costed        bool    `json:"costed"`
	Archived      bool    `json:"archived"`
	InvoiceLineID *string `json:"invoice_line_id"`
}

// CandidateLine is a line not saved yet (an amend's new line), as far as its candidates read
// it: what it says and the item it names or proposes.
type CandidateLine struct {
	Description  string        `json:"description"`
	SKU          *string       `json:"sku"`
	ColourCode   *string       `json:"colour_code"`
	ItemID       *string       `json:"item_id"`
	ProposedItem *ProposedItem `json:"proposed_item"`
}

// CandidateLines is the body of the candidates of lines not saved yet.
type CandidateLines struct {
	Lines []CandidateLine `json:"lines"`
}

// LineCandidates is what one line, by position, could be and could adopt.
type LineCandidates struct {
	Position int         `json:"position"`
	Items    []ItemMatch `json:"items"`
	Adopt    []Adoptable `json:"adopt"`
}

// LineLinkInput is one link of LineLinkSet: the entity, as `kind:ref` (`printer:<id>`,
// `order:<id>`), and its share of the line's cost, a weight. Every link gives a share, or
// none does and the cost is shared equally.
type LineLinkInput struct {
	Entity string   `json:"entity"`
	Share  *Decimal `json:"share"`
}

// LineLinks is the body of LineLinkSet: every link of the line, which replaces its links.
type LineLinks struct {
	Links []LineLinkInput `json:"links"`
}

// LineLinkList is a line's links, as LineLinkSet and GET /invoice-lines/{id}/links answer
// them.
type LineLinkList struct {
	Links []LineLink `json:"links"`
}

// LineInvoice is one line's answer in LineInvoices: the invoice that holds the line, with
// its lines, as GET /invoice-lines/{id}/invoice answers it, or null for a line that no
// invoice holds.
type LineInvoice struct {
	LineID  string         `json:"line_id"`
	Invoice *InvoiceDetail `json:"invoice"`
}

// LineInvoices is GET /invoice-lines/invoices: each line asked for, in the order asked.
type LineInvoices struct {
	Lines []LineInvoice `json:"lines"`
}

// EntityLine is an invoice line an entity is linked to (its "bought on" list): the link,
// the line and its invoice.
type EntityLine struct {
	LinkID        string  `json:"link_id"`
	LineID        string  `json:"line_id"`
	InvoiceID     string  `json:"invoice_id"`
	InvoiceNumber *string `json:"invoice_number"`
	InvoiceDate   string  `json:"invoice_date"`
	InvoiceStatus string  `json:"invoice_status"`
	SupplierID    string  `json:"supplier_id"`
	Currency      string  `json:"currency"`
	Position      int     `json:"position"`
	Description   string  `json:"description"`
	Kind          string  `json:"kind"`
	AllocatedCost string  `json:"allocated_cost"`
	Share         *string `json:"share"`
}

// EntityLines is GET /entities/{ref}/invoice-lines.
type EntityLines struct {
	Lines []EntityLine `json:"lines"`
}

// InvoiceAmend is the body of InvoiceAmend (spec §6.7 "Amending a confirmed invoice"): the
// header's full subtotal, tax and shipping, the total (subtotal + tax + shipping when
// absent), the lines to add, Respread, which re-allocates every line instead of only the
// new ones, and the values of each $0 line it adds or changes (InvoiceConfirm's ZeroCost).
type InvoiceAmend struct {
	Subtotal Decimal            `json:"subtotal"`
	Tax      Decimal            `json:"tax"`
	Shipping Decimal            `json:"shipping"`
	Total    *Decimal           `json:"total"`
	Lines    []InvoiceLineInput `json:"lines"`
	Respread bool               `json:"respread"`
	ZeroCost []ZeroCostValue    `json:"zero_cost"`
}

// CostChange is a lot, a unit or a spool whose cost a re-spread changed, for "Re-cost past
// uses": a lot's or a unit's cost in minor units, a spool's cost per kg.
type CostChange struct {
	Kind        string `json:"kind"`
	ID          string `json:"id"`
	LineID      string `json:"line_id"`
	OldUnitCost string `json:"old_unit_cost"`
	NewUnitCost string `json:"new_unit_cost"`
}

// Allocation is one line's allocated cost before and after an amend; Old is null for a line
// the amend added.
type Allocation struct {
	LineID   string  `json:"line_id"`
	Position int     `json:"position"`
	Old      *string `json:"old"`
	New      string  `json:"new"`
}

// InvoiceAmended is the amend's answer: the invoice, the spool types its new lines made,
// what a re-spread changed (empty without one), and every line's allocation before and
// after, which the operation's record keeps.
type InvoiceAmended struct {
	InvoiceDetail
	NewTypeIDs  []string     `json:"new_type_ids"`
	Changed     []CostChange `json:"changed"`
	Allocations []Allocation `json:"allocations"`
}
