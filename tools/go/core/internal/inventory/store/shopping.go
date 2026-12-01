package store

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The shopping list for every item (#9006, plan Task 12; design §6.5; ported from
// filament/shopping.py ShoppingStore): rows of shopping_items. A row keeps its text when
// its item is renamed or archived. Each write sets updated_at; no trigger keeps it.
//
// The item low_stock auto-add (ShoppingAutoAdd) runs in the transaction of a use, retire
// or count. A spool's "ran out" add stays Python's until K4 (filament/shopping.py
// add_for_empty_on, R-K3-7); both skip an item that has a pending row.

const (
	shoppingTextMax = 128
	shoppingNoteMax = 2000
	shoppingQtyMax  = 1000
	// shoppingLock is the auto-add's lock of one item. Python's filament/shopping.py
	// add_for_empty_on takes the same key (_ITEM_LOCK) for a spool type's item, so the two
	// keys must stay equal: while they are, a Go move and an emptied spool add one pending
	// row of the item between them. TestShoppingLockIsPythonsItemLock checks that they are
	// equal.
	shoppingLock = "scadbuddy:inventory:shopping_auto:"
)

func shoppingNotFound(id string) error {
	return &Refused{Status: 404, Code: "shopping_item_not_found", Detail: fmt.Sprintf("no shopping list item %s", id)}
}

func badShoppingRef(detail string) error {
	return &Refused{Status: 422, Code: "bad_shopping_ref", Detail: detail}
}

const shoppingColumns = `s.id::text, s.created_at, s.updated_at, s.item_id::text, i.name, i.kind_id, t.id::text,
    s.offer_id::text, s.material, s.subtype, s.brand, s.colour_name, s.quantity_packs, s.note, s.status,
    s.purchased_at, s.empty_spool_id::text`

const shoppingFrom = ` FROM shopping_items s
LEFT JOIN items i ON i.id = s.item_id
LEFT JOIN filament_spool_types t ON t.item_id = s.item_id`

func scanShopping(row pgx.Row) (wire.ShoppingItem, error) {
	var r wire.ShoppingItem
	err := row.Scan(&r.ID, &r.CreatedAt, &r.UpdatedAt, &r.ItemID, &r.ItemName, &r.KindID, &r.TypeID, &r.OfferID,
		&r.Text, &r.Subtype, &r.Brand, &r.ColourName, &r.QuantityPacks, &r.Note, &r.Status, &r.PurchasedAt, &r.EmptySpoolID)
	return r, err
}

func shoppingRow(ctx context.Context, q Querier, id string) (wire.ShoppingItem, error) {
	r, err := scanShopping(q.QueryRow(ctx, `SELECT `+shoppingColumns+shoppingFrom+` WHERE s.id = $1::uuid`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return r, shoppingNotFound(id)
	}
	return r, err
}

// ShoppingList is the list, pending rows first, then the newest; only one status when
// status is not "".
func ShoppingList(ctx context.Context, q Querier, status string) ([]wire.ShoppingItem, error) {
	where, args := "", []any{}
	if status != "" {
		where, args = ` WHERE s.status = $1`, []any{status}
	}
	out, err := collect(ctx, q, scanShopping, `SELECT `+shoppingColumns+shoppingFrom+where+
		` ORDER BY (s.status = 'pending') DESC, s.created_at DESC, s.id`, args...)
	if out == nil {
		out = []wire.ShoppingItem{}
	}
	return out, err
}

// shoppingWords are a row's text and the words that go with it.
type shoppingWords struct {
	text                       string
	subtype, brand, colourName *string
}

// itemWords are the words an item gives a row: a filament item's material, subtype,
// brand and colour from its spool type; another item's name, and its manufacturer as the
// brand. An archived item gives its words too.
func itemWords(ctx context.Context, q Querier, itemID string) (shoppingWords, error) {
	var w shoppingWords
	var name, manufacturer string
	var material *string
	err := q.QueryRow(ctx, `SELECT i.name, i.manufacturer, mat.name, sub.name, b.name, t.colour_name
		FROM items i
		LEFT JOIN filament_spool_types t ON t.item_id = i.id
		LEFT JOIN filament_materials mat ON mat.id = t.material_id
		LEFT JOIN filament_subtypes sub ON sub.id = t.subtype_id
		LEFT JOIN filament_brands b ON b.id = t.brand_id
		WHERE i.id = $1::uuid`, itemID).Scan(&name, &manufacturer, &material, &w.subtype, &w.brand, &w.colourName)
	if errors.Is(err, pgx.ErrNoRows) {
		return w, badShoppingRef(fmt.Sprintf("no item %s", itemID))
	}
	if err != nil {
		return w, err
	}
	if material != nil {
		w.text = *material
		return w, nil
	}
	w.text = name
	if manufacturer != "" {
		w.brand = &manufacturer
	}
	return w, nil
}

func blankNil(s *string) *string {
	if s == nil || strings.TrimSpace(*s) == "" {
		return nil
	}
	v := strings.TrimSpace(*s)
	return &v
}

func checkShoppingTexts(in wire.ShoppingInput) error {
	for _, f := range []struct {
		name string
		v    *string
	}{{"text", in.Text}, {"subtype", in.Subtype}, {"brand", in.Brand}, {"colour_name", in.ColourName}} {
		if err := checkText(f.name, deref(f.v), shoppingTextMax); err != nil {
			return err
		}
	}
	return checkText("note", deref(in.Note), shoppingNoteMax)
}

func checkPacks(n int) error {
	if n < 1 || n > shoppingQtyMax {
		return badInput("quantity_packs is 1 to %d, not %d", shoppingQtyMax, n)
	}
	return nil
}

// offerItem is the item of the offer, archived or not: bad_shopping_ref when there is none.
func offerItem(ctx context.Context, q Querier, offerID string) (string, error) {
	if !uuidText.MatchString(offerID) {
		return "", badShoppingRef(fmt.Sprintf("no offer %s", offerID))
	}
	var item string
	err := q.QueryRow(ctx, `SELECT item_id::text FROM supplier_offers WHERE id = $1::uuid`, offerID).Scan(&item)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", badShoppingRef(fmt.Sprintf("no offer %s", offerID))
	}
	return item, err
}

// AddShopping is ShoppingAdd: a row of an item, an offer or text. An item's words fill
// what the body leaves out; an offer names its item, and an item and an offer of another
// item is bad_shopping_ref, as an item or an offer that does not exist is. With
// spoolTypesOnly, an item with no spool type is bad_shopping_ref too: the
// /filament/shopping-list projection would not show its row.
func AddShopping(ctx context.Context, tx pgx.Tx, in wire.ShoppingInput, spoolTypesOnly bool) (wire.ShoppingItem, error) {
	if err := checkShoppingTexts(in); err != nil {
		return wire.ShoppingItem{}, err
	}
	packs := 1
	if in.QuantityPacks != nil {
		packs = *in.QuantityPacks
	}
	if err := checkPacks(packs); err != nil {
		return wire.ShoppingItem{}, err
	}
	if err := firstErr(checkUUID("item_id", in.ItemID)); err != nil {
		return wire.ShoppingItem{}, badShoppingRef(fmt.Sprintf("no item %s", deref(in.ItemID)))
	}
	itemID := in.ItemID
	if in.OfferID != nil {
		of, err := offerItem(ctx, tx, *in.OfferID)
		if err != nil {
			return wire.ShoppingItem{}, err
		}
		if itemID != nil && *itemID != of {
			return wire.ShoppingItem{}, badShoppingRef("the offer is not of the item")
		}
		itemID = &of
	}
	w := shoppingWords{subtype: blankNil(in.Subtype), brand: blankNil(in.Brand), colourName: blankNil(in.ColourName)}
	if t := blankNil(in.Text); t != nil {
		w.text = *t
	}
	if itemID != nil {
		from, err := itemWords(ctx, tx, *itemID)
		if err != nil {
			return wire.ShoppingItem{}, err
		}
		if spoolTypesOnly {
			var typed bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM filament_spool_types WHERE item_id = $1::uuid)`,
				*itemID).Scan(&typed); err != nil {
				return wire.ShoppingItem{}, err
			}
			if !typed {
				return wire.ShoppingItem{}, badShoppingRef(fmt.Sprintf("no spool type %s", *itemID))
			}
		}
		if w.text == "" {
			w.text = from.text
		}
		w.subtype, w.brand, w.colourName = firstOf(w.subtype, from.subtype), firstOf(w.brand, from.brand), firstOf(w.colourName, from.colourName)
	}
	if w.text == "" {
		return wire.ShoppingItem{}, badInput("a row names an item, an offer or a text")
	}
	return insertShopping(ctx, tx, itemID, in.OfferID, w, packs, blankNil(in.Note))
}

func firstOf(a, b *string) *string {
	if a != nil {
		return a
	}
	return b
}

func insertShopping(ctx context.Context, tx pgx.Tx, itemID, offerID *string, w shoppingWords, packs int, note *string) (wire.ShoppingItem, error) {
	var id string
	if err := tx.QueryRow(ctx, `INSERT INTO shopping_items (item_id, offer_id, material, subtype, brand, colour_name,
		quantity_packs, note) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7, $8) RETURNING id::text`,
		itemID, offerID, w.text, w.subtype, w.brand, w.colourName, packs, note).Scan(&id); err != nil {
		return wire.ShoppingItem{}, err
	}
	return shoppingRow(ctx, tx, id)
}

// spoolTypesWhere keeps a shopping_items row s that the /filament/shopping-list projection
// shows (purchasing_projection.py is_filament_row): free text, or an item with a spool type.
const spoolTypesWhere = ` AND (s.item_id IS NULL OR s.item_id IN (SELECT item_id FROM filament_spool_types))`

// UpdateShopping is ShoppingUpdate: only the fields the patch sends change.
// shopping_item_not_found, also for a row that spoolTypesOnly leaves out (spoolTypesWhere);
// an offer of another item than the row's is bad_shopping_ref.
func UpdateShopping(ctx context.Context, tx pgx.Tx, id string, p wire.ShoppingPatch, spoolTypesOnly bool) (wire.ShoppingItem, error) {
	if !uuidText.MatchString(id) {
		return wire.ShoppingItem{}, shoppingNotFound(id)
	}
	where := ""
	if spoolTypesOnly {
		where = spoolTypesWhere
	}
	var itemID *string
	err := tx.QueryRow(ctx, `SELECT s.item_id::text FROM shopping_items s WHERE s.id = $1::uuid`+where+` FOR UPDATE`, id).Scan(&itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return wire.ShoppingItem{}, shoppingNotFound(id)
	}
	if err != nil {
		return wire.ShoppingItem{}, err
	}
	sets := []string{"updated_at = now()"}
	args := []any{id}
	set := func(sql string, v any) {
		args = append(args, v)
		sets = append(sets, fmt.Sprintf(sql, len(args)))
	}
	if p.QuantityPacks.Set {
		if p.QuantityPacks.Value == nil {
			return wire.ShoppingItem{}, badInput("quantity_packs is a number, not null")
		}
		if err := checkPacks(*p.QuantityPacks.Value); err != nil {
			return wire.ShoppingItem{}, err
		}
		set("quantity_packs = $%d", *p.QuantityPacks.Value)
	}
	if p.Note.Set {
		if err := checkText("note", deref(p.Note.Value), shoppingNoteMax); err != nil {
			return wire.ShoppingItem{}, err
		}
		set("note = $%d", blankNil(p.Note.Value))
	}
	if p.Status.Set {
		switch deref(p.Status.Value) {
		case "purchased":
			sets = append(sets, "status = 'purchased'", "purchased_at = coalesce(purchased_at, now())")
		case "pending":
			sets = append(sets, "status = 'pending'", "purchased_at = NULL")
		default:
			return wire.ShoppingItem{}, badInput("status is pending or purchased")
		}
	}
	if p.OfferID.Set {
		if p.OfferID.Value != nil {
			of, err := offerItem(ctx, tx, *p.OfferID.Value)
			if err != nil {
				return wire.ShoppingItem{}, err
			}
			if itemID == nil || *itemID != of {
				return wire.ShoppingItem{}, badShoppingRef("the offer is not of the row's item")
			}
		}
		set("offer_id = $%d::uuid", p.OfferID.Value)
	}
	if _, err := tx.Exec(ctx, `UPDATE shopping_items SET `+strings.Join(sets, ", ")+` WHERE id = $1::uuid`, args...); err != nil {
		return wire.ShoppingItem{}, err
	}
	return shoppingRow(ctx, tx, id)
}

// RemoveShopping is ShoppingRemove: the row as it was, or shopping_item_not_found, also for
// a row that spoolTypesOnly leaves out (spoolTypesWhere).
func RemoveShopping(ctx context.Context, tx pgx.Tx, id string, spoolTypesOnly bool) (wire.ShoppingItem, error) {
	if !uuidText.MatchString(id) {
		return wire.ShoppingItem{}, shoppingNotFound(id)
	}
	where := ""
	if spoolTypesOnly {
		where = spoolTypesWhere
	}
	r, err := scanShopping(tx.QueryRow(ctx, `SELECT `+shoppingColumns+shoppingFrom+` WHERE s.id = $1::uuid`+where+` FOR UPDATE OF s`, id))
	if errors.Is(err, pgx.ErrNoRows) {
		return r, shoppingNotFound(id)
	}
	if err != nil {
		return r, err
	}
	_, err = tx.Exec(ctx, `DELETE FROM shopping_items WHERE id = $1::uuid`, id)
	return r, err
}

// ClearShopping is ShoppingClear: every row, or the purchased ones only. With a kind, only
// the free text rows and the rows of an item of that kind or a kind under it. With
// spoolTypesOnly, only the free text rows and the rows of an item with a spool type: the rows
// the /filament/shopping-list projection shows (purchasing_projection.py is_filament_row).
func ClearShopping(ctx context.Context, tx pgx.Tx, purchasedOnly bool, kind string, spoolTypesOnly bool) (wire.ShoppingCleared, error) {
	where, args := []string{"true"}, []any{}
	if purchasedOnly {
		where = append(where, `status = 'purchased'`)
	}
	if kind != "" {
		args = append(args, kind)
		where = append(where, `(item_id IS NULL OR item_id IN (SELECT i.id FROM items i WHERE i.kind_id IN (
			WITH RECURSIVE down (id, depth) AS (SELECT id, 0 FROM item_kinds WHERE id = $1
			UNION ALL SELECT k.id, down.depth + 1 FROM item_kinds k JOIN down ON k.parent_id = down.id WHERE down.depth < 100)
			SELECT id FROM down)))`)
	}
	if spoolTypesOnly {
		where = append(where, `(item_id IS NULL OR item_id IN (SELECT item_id FROM filament_spool_types))`)
	}
	tag, err := tx.Exec(ctx, `DELETE FROM shopping_items WHERE `+strings.Join(where, " AND "), args...)
	return wire.ShoppingCleared{Removed: int(tag.RowsAffected())}, err
}

// ShoppingAutoAdd adds one pending row for the item when its shopping_auto_add is on, it
// is not archived, its kind counts stock (lots or units), its low_stock is above 0 and its
// on hand is at or under it, unless a pending row of the item is there. It runs in the
// transaction of the move that changed the stock, under a transaction lock of the item, so
// two moves add one row. It orders nothing.
func ShoppingAutoAdd(ctx context.Context, tx pgx.Tx, itemID string) error {
	var onHand, low, uom string
	var due bool
	err := tx.QueryRow(ctx, `SELECT trim_scale(s.on_hand)::text, trim_scale(s.low_stock)::text, s.uom, `+lowSQL+`
		FROM (`+itemsBase+`) s WHERE s.id = $1::uuid AND s.archived_at IS NULL AND s.shopping_auto_add`, itemID).Scan(&onHand, &low, &uom, &due)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && !due {
		return nil
	}
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, shoppingLock+itemID); err != nil {
		return err
	}
	var pending bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM shopping_items WHERE item_id = $1::uuid AND status = 'pending')`,
		itemID).Scan(&pending); err != nil || pending {
		return err
	}
	w, err := itemWords(ctx, tx, itemID)
	if err != nil {
		return err
	}
	note := fmt.Sprintf("Low stock: %s %s left, at or under %s.", onHand, uom, low)
	_, err = insertShopping(ctx, tx, &itemID, nil, w, 1, &note)
	return err
}
