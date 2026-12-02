package routes

import (
	"fmt"
	"net/http"
	"regexp"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	corewire "github.com/eh-homelab/ScadBuddy/tools/go/core/internal/wire"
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
		{Method: "GET", Path: "/newest-prices", Handle: wrap(r.newestPrices)},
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
	newestPriceList struct {
		Prices []costing.ItemPrice `json:"prices"`
	}
)

// within runs fn in a read-only transaction.
func (s *reads) within(r *http.Request, fn func(pgx.Tx) error) error {
	return pgx.BeginTxFunc(r.Context(), s.pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, fn)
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
	var out []wire.Offer
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.SupplierOffers(r.Context(), tx, id, archived)
		return err
	})
	return offerList{out}, err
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
	var out []wire.Offer
	err = s.within(r, func(tx pgx.Tx) error {
		out, err = store.ItemOffers(r.Context(), tx, id, archived)
		return err
	})
	return offerList{out}, err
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

// NewestPricesMax bounds the item ids of one newestPrices read.
const NewestPricesMax = 200

var currencyCode = regexp.MustCompile(`^[A-Z]{3}$`)

// newestPrices is GET /newest-prices?item_id=&currency=: costing.NewestItemPrices. item_id
// is a repeated query parameter of 0 to NewestPricesMax UUIDs (none: every item); currency,
// when sent, is three capital letters.
func (s *reads) newestPrices(r *http.Request, _ crud.Params) (any, error) {
	q := r.URL.Query()
	values := q["item_id"]
	if len(values) > NewestPricesMax {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "item_id"},
			Msg: fmt.Sprintf("List should have at most %d items after validation, not %d", NewestPricesMax, len(values))})
	}
	ids := make([]string, 0, len(values))
	for i, v := range values {
		id, ok := corewire.PyUUID(v)
		if !ok {
			return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "item_id", strconv.Itoa(i)},
				Msg: "Input should be a valid UUID, invalid character: expected an optional prefix of `urn:uuid:` followed by [0-9a-fA-F-]"})
		}
		ids = append(ids, id)
	}
	currency := q.Get("currency")
	if currency != "" && !currencyCode.MatchString(currency) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "currency"}, Msg: "String should match pattern '^[A-Z]{3}$'"})
	}
	var out []costing.ItemPrice
	err := s.within(r, func(tx pgx.Tx) error {
		var err error
		out, err = costing.NewestItemPrices(r.Context(), tx, ids, currency)
		return err
	})
	return newestPriceList{out}, err
}
