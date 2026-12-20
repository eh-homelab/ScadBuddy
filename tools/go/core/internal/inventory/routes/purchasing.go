package routes

import (
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The purchasing reads of K3 (#9006, plan Task 3): suppliers, their offers, price points
// and price sheets, for items of every kind. A list takes archived=true for the archived
// rows too. Each read runs in a read-only transaction of its own.

func purchasingRoutes(r *reads) []crud.Route {
	return []crud.Route{
		{Method: "GET", Path: "/suppliers", Handle: wrap(r.supplierList)},
		{Method: "GET", Path: "/suppliers/stats", Handle: wrap(r.supplierStats)},
		{Method: "GET", Path: "/suppliers/{supplier_id}", Handle: wrap(r.supplier)},
		{Method: "GET", Path: "/suppliers/{supplier_id}/offers", Handle: wrap(r.supplierOffers)},
		{Method: "GET", Path: "/suppliers/{supplier_id}/price-sheet", Handle: wrap(r.priceSheet)},
		{Method: "GET", Path: "/items/{item_id}/offers", Handle: wrap(r.itemOffers)},
		{Method: "GET", Path: "/items/{item_id}/prices", Handle: wrap(r.itemPrices)},
		{Method: "GET", Path: "/offers/{offer_id}", Handle: wrap(r.offer)},
		{Method: "GET", Path: "/offers/{offer_id}/prices", Handle: wrap(r.offerPrices)},
	}
}

type (
	supplierList struct {
		Suppliers []wire.Supplier `json:"suppliers"`
	}
	statsList struct {
		Stats []wire.SupplierStats `json:"stats"`
	}
	offerList struct {
		Offers []wire.Offer `json:"offers"`
		Total  int          `json:"total"`
	}
	priceList struct {
		Prices []wire.PricePoint `json:"prices"`
	}
	itemPriceList struct {
		Prices []wire.ItemPricePoint `json:"prices"`
	}
	priceSheet struct {
		Rows []wire.PriceSheetRow `json:"rows"`
	}
)

// within runs fn in a read-only transaction at REPEATABLE READ, so a page and its total
// read one snapshot (#11035, #11041).
func (s *reads) within(r *http.Request, fn func(pgx.Tx) error) error {
	return pgx.BeginTxFunc(r.Context(), s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly, IsoLevel: pgx.RepeatableRead}, fn)
}

func (s *reads) supplierList(r *http.Request, _ crud.Params) (any, error) {
	archived, err := crud.QueryBool(r, "archived")
	if err != nil {
		return nil, err
	}
	out, err := store.Suppliers(r.Context(), s.pool, archived)
	return supplierList{out}, err
}

func (s *reads) supplierStats(r *http.Request, _ crud.Params) (any, error) {
	out, err := store.SupplierStats(r.Context(), s.pool)
	if out == nil {
		out = []wire.SupplierStats{}
	}
	return statsList{out}, err
}

func (s *reads) supplier(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "supplier_id")
	if err != nil {
		return nil, err
	}
	return store.SupplierGet(r.Context(), s.pool, id)
}

func (s *reads) supplierOffers(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "supplier_id")
	if err != nil {
		return nil, err
	}
	archived, err := crud.QueryBool(r, "archived")
	if err != nil {
		return nil, err
	}
	page, err := queryPage(r)
	if err != nil {
		return nil, err
	}
	var out []wire.Offer
	var total int
	err = s.within(r, func(tx pgx.Tx) error {
		out, total, err = store.SupplierOffers(r.Context(), tx, id, archived, page)
		return err
	})
	return offerList{out, total}, err
}

func (s *reads) priceSheet(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "supplier_id")
	if err != nil {
		return nil, err
	}
	var out []wire.PriceSheetRow
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.PriceSheet(r.Context(), tx, id)
		return err
	})
	return priceSheet{out}, err
}

func (s *reads) itemOffers(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "item_id")
	if err != nil {
		return nil, err
	}
	archived, err := crud.QueryBool(r, "archived")
	if err != nil {
		return nil, err
	}
	page, err := queryPage(r)
	if err != nil {
		return nil, err
	}
	var out []wire.Offer
	var total int
	err = s.within(r, func(tx pgx.Tx) error {
		out, total, err = store.ItemOffers(r.Context(), tx, id, archived, page)
		return err
	})
	return offerList{out, total}, err
}

func (s *reads) itemPrices(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "item_id")
	if err != nil {
		return nil, err
	}
	var out []wire.ItemPricePoint
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.ItemPrices(r.Context(), tx, id)
		return err
	})
	return itemPriceList{out}, err
}

func (s *reads) offer(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "offer_id")
	if err != nil {
		return nil, err
	}
	var out wire.Offer
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.OfferGet(r.Context(), tx, id)
		return err
	})
	return out, err
}

func (s *reads) offerPrices(r *http.Request, p crud.Params) (any, error) {
	id, err := pathUUID(p, "offer_id")
	if err != nil {
		return nil, err
	}
	var out []wire.PricePoint
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.OfferPrices(r.Context(), tx, id)
		return err
	})
	return priceList{out}, err
}
