package wire

import "time"

// The purchasing models of K3 (#9006, plan Task 3): suppliers, their offers and the offers'
// price points, for every item. Each answer holds the fields of the pydantic models it
// replaces, so a forwarder can pass it through or project it: filament/purchasing_models.py
// Supplier, SupplierStats, PricePoint, TypePricePoint and PriceSheetRow, and
// inventory/models.py Offer and OfferPricePoint. A filament offer is
// purchasing_models.py SupplierProduct with product_url = url and newest_price =
// latest_price. Prices are per pack, in major units of their currency, as plain decimal
// strings.

// Supplier is purchasing_models.py Supplier. ProductCount counts the supplier's unarchived
// offers of every item.
type Supplier struct {
	ID             string     `json:"id"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
	Name           string     `json:"name"`
	Website        *string    `json:"website"`
	CustomerNumber *string    `json:"customer_number"`
	Note           *string    `json:"note"`
	ArchivedAt     *time.Time `json:"archived_at"`
	ProductCount   int        `json:"product_count"`
}

// SupplierInput is purchasing_models.py SupplierCreate.
type SupplierInput struct {
	Name           string  `json:"name"`
	Website        *string `json:"website,omitempty"`
	CustomerNumber *string `json:"customer_number,omitempty"`
	Note           *string `json:"note,omitempty"`
}

// SupplierPatch is purchasing_models.py SupplierPatch: an absent field keeps its value, a
// null clears website, customer_number or note, and name or archived null is refused.
// Archived true archives the supplier and frees its name; false restores it.
type SupplierPatch struct {
	Name           Opt[string] `json:"name,omitzero"`
	Website        Opt[string] `json:"website,omitzero"`
	CustomerNumber Opt[string] `json:"customer_number,omitzero"`
	Note           Opt[string] `json:"note,omitzero"`
	Archived       Opt[bool]   `json:"archived,omitzero"`
}

// SupplierLink is the Bambuddy pull's supplier (filament/suppliers.py link_bb_on): its
// Bambuddy id, its name and the other fields a new supplier takes.
type SupplierLink struct {
	BbID   int64  `json:"bb_id"`
	Name   string `json:"name"`
	Values struct {
		Website        *string `json:"website"`
		CustomerNumber *string `json:"customer_number"`
		Note           *string `json:"note"`
	} `json:"values"`
}

// SupplierLinked is how the pull found the supplier: found (linked already), linked (by
// its name, now) or made.
type SupplierLinked struct {
	SupplierID string `json:"supplier_id"`
	How        string `json:"how"`
}

// KindReceived is what a supplier's confirmed invoices received of one kind: the units, or
// the lots' received quantity.
type KindReceived struct {
	KindID string `json:"kind_id"`
	Qty    string `json:"qty"`
}

// SupplierStats is purchasing_models.py SupplierStats, plus Received per kind. The grams
// are the filament spools': SpoolCount every spool the invoices made, RemainingG the grams
// left of the unarchived ones, ConsumedG the grams their plates used.
type SupplierStats struct {
	SupplierID   string         `json:"supplier_id"`
	SupplierName string         `json:"supplier_name"`
	SpoolCount   int            `json:"spool_count"`
	RemainingG   float64        `json:"remaining_g"`
	ConsumedG    float64        `json:"consumed_g"`
	Spend        string         `json:"spend"`
	Archived     bool           `json:"archived"`
	Received     []KindReceived `json:"received"`
}

// PricePoint is a price of one pack: inventory/models.py OfferPricePoint, plus what
// purchasing_models.py PricePoint adds (its invoice, its price per kg). PricePerUnit is the
// price of one pack_uom (price / pack_size); PricePerKg is set for a filament offer only
// (price / pack_size / the type's label kilograms). Both have four places at most, and each
// Rounded flag says that its quotient had more places, or repeats (#9800).
type PricePoint struct {
	ID                  string    `json:"id"`
	OfferID             string    `json:"offer_id"`
	Price               string    `json:"price"`
	Currency            string    `json:"currency"`
	OnDate              string    `json:"on_date"`
	Source              string    `json:"source"`
	InvoiceLineID       *string   `json:"invoice_line_id"`
	InvoiceID           *string   `json:"invoice_id"`
	CreatedAt           time.Time `json:"created_at"`
	PricePerUnit        string    `json:"price_per_unit"`
	PricePerKg          *string   `json:"price_per_kg"`
	PricePerUnitRounded bool      `json:"price_per_unit_rounded"`
	PricePerKgRounded   bool      `json:"price_per_kg_rounded"`
}

// ItemPricePoint is a price point of one of an item's offers, with its supplier and SKU:
// purchasing_models.py TypePricePoint, with product_archived = offer_archived.
type ItemPricePoint struct {
	PricePoint
	SupplierID       string `json:"supplier_id"`
	SupplierName     string `json:"supplier_name"`
	SKU              string `json:"sku"`
	SupplierArchived bool   `json:"supplier_archived"`
	OfferArchived    bool   `json:"offer_archived"`
}

// PriceInput is inventory/models.py PriceInput: a manual pack price. With no currency, the
// shop's; with no on_date (YYYY-MM-DD), today in UTC.
type PriceInput struct {
	Price    Decimal `json:"price"`
	Currency *string `json:"currency,omitempty"`
	OnDate   *string `json:"on_date,omitempty"`
}

// Offer is inventory/models.py Offer: one item at one supplier. TypeID is the spool type
// of a filament item (filament_spool_types.item_id), else null. LatestPrice is the newest
// price point by date, then by when it was written.
type Offer struct {
	ID           string      `json:"id"`
	SupplierID   string      `json:"supplier_id"`
	SupplierName string      `json:"supplier_name"`
	ItemID       string      `json:"item_id"`
	ItemName     string      `json:"item_name"`
	TypeID       *string     `json:"type_id"`
	SKU          string      `json:"sku"`
	URL          *string     `json:"url"`
	PackSize     string      `json:"pack_size"`
	PackUOM      string      `json:"pack_uom"`
	Note         *string     `json:"note"`
	ArchivedAt   *time.Time  `json:"archived_at"`
	CreatedAt    time.Time   `json:"created_at"`
	UpdatedAt    time.Time   `json:"updated_at"`
	LatestPrice  *PricePoint `json:"latest_price"`
}

// OfferInput is inventory/models.py OfferInput. A blank url is stored as null.
type OfferInput struct {
	SupplierID string   `json:"supplier_id"`
	ItemID     string   `json:"item_id"`
	SKU        string   `json:"sku"`
	URL        *string  `json:"url,omitempty"`
	PackSize   *Decimal `json:"pack_size,omitempty"`
	PackUOM    *string  `json:"pack_uom,omitempty"`
	Note       *string  `json:"note,omitempty"`
}

// OfferPatch is inventory/models.py OfferPatch plus Archived, which
// api/filament_purchasing.py patch_product sends: an absent field keeps its value; url or
// note null or blank clears it; another null keeps the value. Archived true archives the
// offer and false restores it, in the same write as the fields (R-K3-16).
type OfferPatch struct {
	SKU      *string     `json:"sku,omitempty"`
	URL      Opt[string] `json:"url,omitzero"`
	PackSize *Decimal    `json:"pack_size,omitempty"`
	PackUOM  *string     `json:"pack_uom,omitempty"`
	Note     Opt[string] `json:"note,omitzero"`
	Archived *bool       `json:"archived,omitempty"`
}

// PriceSheetRow is one unarchived offer of a supplier with its newest and previous price
// points: purchasing_models.py PriceSheetRow, with product = offer. TypeCode is the spool
// type's code of a filament offer, else null; TypeLabel is the type's colour name (else
// its code), or the item's name. ChangePct is the change from previous to newest, in
// percent to one place: of the price per kg for a filament offer, else of the price per
// unit. It is null without two points or with a previous price of 0.
type PriceSheetRow struct {
	Offer     Offer       `json:"offer"`
	ItemName  string      `json:"item_name"`
	TypeCode  *string     `json:"type_code"`
	TypeLabel string      `json:"type_label"`
	Newest    *PricePoint `json:"newest"`
	Previous  *PricePoint `json:"previous"`
	ChangePct *string     `json:"change_pct"`
}
