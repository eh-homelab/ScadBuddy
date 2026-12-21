package wire

// The purchasing metrics and the cost per unit of K3 (#9006, plan Task 13): models.py
// PurchasingMetrics and CostPerUnit. Money is a decimal string of four places.

// PricePerUnit is a price point's price per unit of the offer's pack_uom, and per kg
// when the item is a filament item (its spool type's label weight). Each Rounded flag says
// that its quotient had more than four places, or repeats (#9800).
type PricePerUnit struct {
	OnDate              string  `json:"on_date"`
	CreatedAt           string  `json:"created_at"`
	PricePerUnit        string  `json:"price_per_unit"`
	PricePerKg          *string `json:"price_per_kg"`
	PricePerUnitRounded bool    `json:"price_per_unit_rounded"`
	PricePerKgRounded   bool    `json:"price_per_kg_rounded"`
}

// PriceSeries is one item's price at one supplier, in one currency and one unit: no series
// mixes currencies or units. TypeID and TypeLabel are a filament item's spool type.
type PriceSeries struct {
	ItemID       string         `json:"item_id"`
	ItemName     string         `json:"item_name"`
	KindID       string         `json:"kind_id"`
	TypeID       *string        `json:"type_id"`
	TypeLabel    *string        `json:"type_label"`
	SupplierID   string         `json:"supplier_id"`
	SupplierName string         `json:"supplier_name"`
	Currency     string         `json:"currency"`
	PackUOM      string         `json:"pack_uom"`
	Points       []PricePerUnit `json:"points"`
}

// SpendRow is the confirmed invoices of one supplier, month and currency, never converted.
// Total leaves out their personal lines' allocated cost.
type SpendRow struct {
	SupplierID   string `json:"supplier_id"`
	SupplierName string `json:"supplier_name"`
	Month        string `json:"month"`
	Currency     string `json:"currency"`
	Total        string `json:"total"`
	Invoices     int    `json:"invoices"`
}

// KindSpendRow is the allocated cost of the confirmed invoices' lines of one supplier,
// month, currency and item kind, personal lines left out. KindID is null for a line that
// names no item.
type KindSpendRow struct {
	SupplierID   string  `json:"supplier_id"`
	SupplierName string  `json:"supplier_name"`
	Month        string  `json:"month"`
	Currency     string  `json:"currency"`
	KindID       *string `json:"kind_id"`
	Total        string  `json:"total"`
	Lines        int     `json:"lines"`
}

type PurchasingMetrics struct {
	Prices      []PriceSeries  `json:"prices"`
	Spend       []SpendRow     `json:"spend"`
	SpendByKind []KindSpendRow `json:"spend_by_kind"`
}

// CostPerUnit is what a price, tax and shipping for quantity packs of pack_size units of uom
// come to per unit. Per is "kg" when uom is "g", else uom. The inputs are echoed.
type CostPerUnit struct {
	Currency     string `json:"currency"`
	Price        string `json:"price"`
	Tax          string `json:"tax"`
	Shipping     string `json:"shipping"`
	Quantity     int    `json:"quantity"`
	PackSize     string `json:"pack_size"`
	UOM          string `json:"uom"`
	Per          string `json:"per"`
	Total        string `json:"total"`
	CostPerUnit  string `json:"cost_per_unit"`
	PricePerUnit string `json:"price_per_unit"`
}
