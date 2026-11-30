package wire

import "time"

// The shopping list for every item (#9006, plan Task 12; design §6.5): a row names an item
// (and optionally one of its offers) or free text, a quantity in packs and a status. Text
// is the row's own words, kept when its item is renamed or archived: a filament item's
// material, another item's name, or what a person typed. Subtype, Brand and
// ColourName are the words that go with it (a filament item's from its spool type, another
// item's manufacturer as Brand). ItemName, KindID and TypeID are read from the item on each
// read; TypeID is the item's spool type, set for a filament item only, which the
// /filament/shopping-list projection names type_id.

// ShoppingItem is one row of the list.
type ShoppingItem struct {
	ID            string     `json:"id"`
	CreatedAt     time.Time  `json:"created_at"`
	UpdatedAt     time.Time  `json:"updated_at"`
	ItemID        *string    `json:"item_id"`
	ItemName      *string    `json:"item_name"`
	KindID        *string    `json:"kind_id"`
	TypeID        *string    `json:"type_id"`
	OfferID       *string    `json:"offer_id"`
	Text          string     `json:"text"`
	Subtype       *string    `json:"subtype"`
	Brand         *string    `json:"brand"`
	ColourName    *string    `json:"colour_name"`
	QuantityPacks int        `json:"quantity_packs"`
	Note          *string    `json:"note"`
	Status        string     `json:"status"`
	PurchasedAt   *time.Time `json:"purchased_at"`
	EmptySpoolID  *string    `json:"empty_spool_id"`
}

// ShoppingInput is a row to add: an item, an offer (its item is the row's), or text. Each
// text field the body leaves out is read from the item. QuantityPacks is 1 to 1000; none
// is 1.
type ShoppingInput struct {
	ItemID        *string `json:"item_id,omitempty"`
	OfferID       *string `json:"offer_id,omitempty"`
	Text          *string `json:"text,omitempty"`
	Subtype       *string `json:"subtype,omitempty"`
	Brand         *string `json:"brand,omitempty"`
	ColourName    *string `json:"colour_name,omitempty"`
	QuantityPacks *int    `json:"quantity_packs,omitempty"`
	Note          *string `json:"note,omitempty"`
}

// ShoppingPatch changes only the fields it sends. Status purchased stamps purchased_at
// once; pending clears it. A null note or offer_id clears it; a null quantity_packs or
// status is refused.
type ShoppingPatch struct {
	QuantityPacks Opt[int]    `json:"quantity_packs,omitzero"`
	Note          Opt[string] `json:"note,omitzero"`
	Status        Opt[string] `json:"status,omitzero"`
	OfferID       Opt[string] `json:"offer_id,omitzero"`
}

// ShoppingList is GET /shopping-list: pending rows first, then the newest.
type ShoppingList struct {
	Items []ShoppingItem `json:"items"`
}

// ShoppingCleared is what a clear removed.
type ShoppingCleared struct {
	Removed int `json:"removed"`
}
