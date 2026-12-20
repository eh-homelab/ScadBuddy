package store

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// Offers (#9006 K3, plan Task 3; inventory/offers.py OfferStore): one item of any kind at one
// supplier, under the supplier's SKU and pack. A SKU is unique per supplier and item among
// the unarchived, in any case (supplier_offers_sku), so one SKU may cover several items, a
// bundle (D13). Only the Bambuddy sync tells a filament offer apart (D16).

const (
	skuMax     = 100
	packUOMMax = 100
	offerNote  = 4000
	offerURL   = 2000
)

func offerNotFound(id string) error {
	return &Refused{Status: 404, Code: "offer_not_found", Detail: fmt.Sprintf("no offer '%s'", id)}
}

func offerExists(sku string) error {
	return &Refused{Status: 409, Code: "offer_exists",
		Detail: "the item already has an unarchived offer with that SKU at the supplier: " + sku}
}

const offerColumns = `o.id::text, o.supplier_id::text, s.name, o.item_id::text, i.name, t.id::text, o.sku, o.url,
    o.pack_size::text, o.pack_uom, o.note, o.archived_at, o.created_at, o.updated_at`

const offerFrom = ` FROM supplier_offers o
JOIN suppliers s ON s.id = o.supplier_id
JOIN items i ON i.id = o.item_id
LEFT JOIN filament_spool_types t ON t.item_id = o.item_id`

const offerOrder = ` ORDER BY upper(o.sku), lower(i.name), o.id`

// scanOffer reads offerColumns, then extra.
func scanOffer(row pgx.Row, extra ...any) (wire.Offer, error) {
	var o wire.Offer
	var pack string
	dest := append([]any{&o.ID, &o.SupplierID, &o.SupplierName, &o.ItemID, &o.ItemName, &o.TypeID, &o.SKU, &o.URL,
		&pack, &o.PackUOM, &o.Note, &o.ArchivedAt, &o.CreatedAt, &o.UpdatedAt}, extra...)
	if err := row.Scan(dest...); err != nil {
		return o, err
	}
	o.PackSize = text(numeric(pack))
	return o, nil
}

// withLatest sets each offer's latest price point: the one costing.NewestPrices chooses,
// read whole.
func withLatest(ctx context.Context, q Querier, offers []wire.Offer) error {
	if len(offers) == 0 {
		return nil
	}
	ids := make([]string, len(offers))
	for i, o := range offers {
		ids[i] = o.ID
	}
	newest, err := costing.NewestPrices(ctx, q, ids)
	if err != nil {
		return err
	}
	chosen := []string{}
	for _, p := range newest {
		if p != nil {
			chosen = append(chosen, p.ID)
		}
	}
	if len(chosen) == 0 {
		return nil
	}
	points, err := collect(ctx, q, scanPricePoint, `SELECT `+priceColumns+priceFrom+` WHERE pp.id = ANY($1::uuid[])`, chosen)
	if err != nil {
		return err
	}
	by := map[string]*wire.PricePoint{}
	for i := range points {
		by[points[i].OfferID] = &points[i]
	}
	for i := range offers {
		offers[i].LatestPrice = by[offers[i].ID]
	}
	return nil
}

func readOffers(ctx context.Context, q Querier, where string, args ...any) ([]wire.Offer, error) {
	offers, err := collect(ctx, q, func(row pgx.Row) (wire.Offer, error) { return scanOffer(row) },
		`SELECT `+offerColumns+offerFrom+` WHERE `+where+offerOrder, args...)
	if err != nil {
		return nil, err
	}
	return offers, withLatest(ctx, q, offers)
}

// OfferGet is the offer, archived or not: offer_not_found.
func OfferGet(ctx context.Context, q Querier, id string) (wire.Offer, error) {
	if !uuidText.MatchString(id) {
		return wire.Offer{}, offerNotFound(id)
	}
	offers, err := readOffers(ctx, q, `o.id = $1::uuid`, id)
	if err != nil {
		return wire.Offer{}, err
	}
	if len(offers) == 0 {
		return wire.Offer{}, offerNotFound(id)
	}
	return offers[0], nil
}

// offerPage is one page of the offers where selects, by SKU, and how many it selects,
// page.After aside. where takes one argument, $1.
func offerPage(ctx context.Context, q Querier, where, arg string, page Page) ([]wire.Offer, int, error) {
	args := []any{arg}
	var total int
	if err := q.QueryRow(ctx, `SELECT count(*)`+offerFrom+` WHERE `+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	if page.After != "" {
		if err := afterThere(ctx, q, "supplier_offers", "offer", page.After); err != nil {
			return nil, 0, err
		}
		// offerOrder: upper(o.sku), lower(i.name), o.id, all ascending.
		args = append(args, page.After)
		where += ` AND (upper(o.sku), lower(i.name), o.id) > (SELECT upper(ao.sku), lower(ai.name), ao.id
			FROM supplier_offers ao JOIN items ai ON ai.id = ao.item_id WHERE ao.id = $2::uuid)`
	}
	limit, args := page.limited(args)
	offers, err := collect(ctx, q, func(row pgx.Row) (wire.Offer, error) { return scanOffer(row) },
		`SELECT `+offerColumns+offerFrom+` WHERE `+where+offerOrder+limit, args...)
	if err != nil {
		return nil, 0, err
	}
	return offers, total, withLatest(ctx, q, offers)
}

// SupplierOffers is the supplier's offers by SKU, the archived ones only when archived, one
// page of them and their count: supplier_not_found (an archived supplier is listed).
func SupplierOffers(ctx context.Context, q Querier, supplierID string, archived bool, page Page) ([]wire.Offer, int, error) {
	if _, err := SupplierGet(ctx, q, supplierID); err != nil {
		return nil, 0, err
	}
	return offerPage(ctx, q, `o.supplier_id = $1::uuid`+live(archived), supplierID, page)
}

// ItemOffers is the item's offers by SKU, the archived ones only when archived, one page of
// them and their count: item_not_found.
func ItemOffers(ctx context.Context, q Querier, itemID string, archived bool, page Page) ([]wire.Offer, int, error) {
	if err := itemThere(ctx, q, itemID); err != nil {
		return nil, 0, err
	}
	return offerPage(ctx, q, `o.item_id = $1::uuid`+live(archived), itemID, page)
}

func live(archived bool) string {
	if archived {
		return ""
	}
	return ` AND o.archived_at IS NULL`
}

// itemThere is item_not_found when no item, archived or not, has the id.
func itemThere(ctx context.Context, q Querier, itemID string) error {
	if !uuidText.MatchString(itemID) {
		return itemNotFound(itemID)
	}
	var one int
	err := q.QueryRow(ctx, `SELECT 1 FROM items WHERE id = $1::uuid`, itemID).Scan(&one)
	if errors.Is(err, pgx.ErrNoRows) {
		return itemNotFound(itemID)
	}
	return err
}

// lockSupplier holds the supplier until commit, so it cannot be archived meanwhile:
// supplier_not_found, or supplier_archived.
func lockSupplier(ctx context.Context, tx pgx.Tx, id string) error {
	var archived *string
	err := tx.QueryRow(ctx, `SELECT archived_at::text FROM suppliers WHERE id = $1::uuid FOR SHARE`, id).Scan(&archived)
	if errors.Is(err, pgx.ErrNoRows) {
		return supplierNotFound(id)
	}
	if err != nil {
		return err
	}
	if archived != nil {
		return supplierArchived(id)
	}
	return nil
}

// lockOfferItem holds the item until commit, so it cannot be archived meanwhile:
// item_not_found for an unknown or archived one.
func lockOfferItem(ctx context.Context, tx pgx.Tx, id string) error {
	var archived *string
	err := tx.QueryRow(ctx, `SELECT archived_at::text FROM items WHERE id = $1::uuid FOR SHARE`, id).Scan(&archived)
	if errors.Is(err, pgx.ErrNoRows) || err == nil && archived != nil {
		return itemNotFound(id)
	}
	return err
}

// stripped is a text that is not blank, stripped, of at most most characters.
func stripped(field, s string, most int) (string, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return "", badInput("%s is not blank", field)
	}
	return s, checkText(field, s, most)
}

// offerURLOf is inventory/models.py _checked_url: blank is null; else stripped, an http or
// https URL with a host, of at most 2000 characters.
func offerURLOf(s *string) (*string, error) {
	if s == nil || strings.TrimSpace(*s) == "" {
		return nil, nil
	}
	v := strings.TrimSpace(*s)
	u, err := url.Parse(v)
	if err != nil || utf8.RuneCountInString(v) > offerURL || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" ||
		strings.ContainsRune(v, 0) {
		return nil, badInput("a purchase link is an http or https URL with a host, up to %d", offerURL)
	}
	return &v, nil
}

// packSize is a pack size: above 0, at most six places.
func packSize(d wire.Decimal) (string, error) {
	r, err := decimal(d)
	if err != nil {
		return "", err
	}
	if r.Sign() <= 0 || r.Cmp(six(r)) != 0 {
		return "", badInput("pack_size is above 0 with at most six places: %s", d)
	}
	return arg(r), nil
}

// CreateOffer makes an offer: bad_input, supplier_not_found, supplier_archived,
// item_not_found (an unknown or archived item), offer_exists.
func CreateOffer(ctx context.Context, tx pgx.Tx, in wire.OfferInput) (wire.Offer, error) {
	if !uuidText.MatchString(in.SupplierID) || !uuidText.MatchString(in.ItemID) {
		return wire.Offer{}, badInput("supplier_id and item_id are UUIDs")
	}
	sku, err := stripped("sku", in.SKU, skuMax)
	if err != nil {
		return wire.Offer{}, err
	}
	link, err := offerURLOf(in.URL)
	if err != nil {
		return wire.Offer{}, err
	}
	pack := "1"
	if in.PackSize != nil {
		if pack, err = packSize(*in.PackSize); err != nil {
			return wire.Offer{}, err
		}
	}
	uom := "each"
	if in.PackUOM != nil {
		if uom, err = stripped("pack_uom", *in.PackUOM, packUOMMax); err != nil {
			return wire.Offer{}, err
		}
	}
	if err := checkText("note", deref(in.Note), offerNote); err != nil {
		return wire.Offer{}, err
	}
	if err := lockSupplier(ctx, tx, in.SupplierID); err != nil {
		return wire.Offer{}, err
	}
	if err := lockOfferItem(ctx, tx, in.ItemID); err != nil {
		return wire.Offer{}, err
	}
	var id string
	err = tx.QueryRow(ctx, `INSERT INTO supplier_offers (supplier_id, item_id, sku, url, pack_size, pack_uom, note)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5::numeric, $6, $7) RETURNING id::text`,
		in.SupplierID, in.ItemID, sku, link, pack, uom, in.Note).Scan(&id)
	if isUnique(err) {
		return wire.Offer{}, offerExists(sku)
	}
	if err != nil {
		return wire.Offer{}, err
	}
	return OfferGet(ctx, tx, id)
}

// lockOffer holds the offer FOR UPDATE: offer_not_found.
func lockOffer(ctx context.Context, tx pgx.Tx, id string) (supplierID, itemID string, err error) {
	if !uuidText.MatchString(id) {
		return "", "", offerNotFound(id)
	}
	err = tx.QueryRow(ctx, `SELECT supplier_id::text, item_id::text FROM supplier_offers WHERE id = $1::uuid FOR UPDATE`, id).
		Scan(&supplierID, &itemID)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", offerNotFound(id)
	}
	return supplierID, itemID, err
}

// UpdateOffer changes the fields the patch names, then archives or restores the offer
// when it names archived, with ArchiveOffer's and RestoreOffer's rules: offer_not_found,
// offer_exists, supplier_archived, item_not_found. A patch that changes nothing writes
// nothing.
func UpdateOffer(ctx context.Context, tx pgx.Tx, id string, p wire.OfferPatch) (wire.Offer, error) {
	sets, args := []string{}, []any{}
	set := func(column string, v any) {
		args = append(args, v)
		sets = append(sets, fmt.Sprintf("%s = $%d", column, len(args)))
	}
	if p.SKU != nil {
		sku, err := stripped("sku", *p.SKU, skuMax)
		if err != nil {
			return wire.Offer{}, err
		}
		set("sku", sku)
	}
	if p.URL.Set {
		link, err := offerURLOf(p.URL.Value)
		if err != nil {
			return wire.Offer{}, err
		}
		set("url", link)
	}
	if p.PackSize != nil {
		pack, err := packSize(*p.PackSize)
		if err != nil {
			return wire.Offer{}, err
		}
		args = append(args, pack)
		sets = append(sets, fmt.Sprintf("pack_size = $%d::numeric", len(args)))
	}
	if p.PackUOM != nil {
		uom, err := stripped("pack_uom", *p.PackUOM, packUOMMax)
		if err != nil {
			return wire.Offer{}, err
		}
		set("pack_uom", uom)
	}
	if p.Note.Set {
		if err := checkText("note", deref(p.Note.Value), offerNote); err != nil {
			return wire.Offer{}, err
		}
		var note *string
		if p.Note.Value != nil && strings.TrimSpace(*p.Note.Value) != "" {
			note = p.Note.Value
		}
		set("note", note)
	}
	supplierID, itemID, err := lockOffer(ctx, tx, id)
	if err != nil {
		return wire.Offer{}, err
	}
	if p.Archived != nil && !*p.Archived {
		if err := lockRestore(ctx, tx, supplierID, itemID); err != nil {
			return wire.Offer{}, err
		}
	}
	if len(sets) > 0 {
		args = append(args, id)
		_, err := tx.Exec(ctx, fmt.Sprintf(`UPDATE supplier_offers SET %s, updated_at = now() WHERE id = $%d::uuid`,
			strings.Join(sets, ", "), len(args)), args...)
		if isUnique(err) {
			return wire.Offer{}, offerExists(deref(p.SKU))
		}
		if err != nil {
			return wire.Offer{}, err
		}
	}
	if p.Archived != nil {
		if err := setArchived(ctx, tx, id, *p.Archived); err != nil {
			return wire.Offer{}, err
		}
	}
	return OfferGet(ctx, tx, id)
}

// ArchiveOffer archives the offer, which frees its SKU; its prices stay: offer_not_found.
func ArchiveOffer(ctx context.Context, tx pgx.Tx, id string) (wire.Offer, error) {
	if _, _, err := lockOffer(ctx, tx, id); err != nil {
		return wire.Offer{}, err
	}
	if err := setArchived(ctx, tx, id, true); err != nil {
		return wire.Offer{}, err
	}
	return OfferGet(ctx, tx, id)
}

// RestoreOffer brings the offer back: offer_not_found, supplier_archived while its
// supplier is archived, item_not_found while its item is, offer_exists when an unarchived
// offer of the item at the supplier took its SKU meanwhile.
func RestoreOffer(ctx context.Context, tx pgx.Tx, id string) (wire.Offer, error) {
	supplierID, itemID, err := lockOffer(ctx, tx, id)
	if err != nil {
		return wire.Offer{}, err
	}
	if err := lockRestore(ctx, tx, supplierID, itemID); err != nil {
		return wire.Offer{}, err
	}
	if err := setArchived(ctx, tx, id, false); err != nil {
		return wire.Offer{}, err
	}
	return OfferGet(ctx, tx, id)
}

// lockRestore holds the supplier and the item a restore needs unarchived:
// supplier_archived, item_not_found.
func lockRestore(ctx context.Context, tx pgx.Tx, supplierID, itemID string) error {
	if err := lockSupplier(ctx, tx, supplierID); err != nil {
		return err
	}
	return lockOfferItem(ctx, tx, itemID)
}

// setArchived archives (which frees the SKU) or restores the locked offer: offer_exists
// when a restore meets an unarchived offer of the item at the supplier with its SKU.
func setArchived(ctx context.Context, tx pgx.Tx, id string, archived bool) error {
	sql := `UPDATE supplier_offers SET archived_at = NULL, updated_at = now() WHERE id = $1::uuid`
	if archived {
		sql = `UPDATE supplier_offers SET archived_at = coalesce(archived_at, now()), updated_at = now() WHERE id = $1::uuid`
	}
	_, err := tx.Exec(ctx, sql, id)
	if isUnique(err) {
		return offerExists(id)
	}
	return err
}
