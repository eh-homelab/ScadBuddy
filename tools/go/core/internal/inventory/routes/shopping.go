package routes

import (
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The shopping list and purchasing metrics reads of K3 (#9006, plan Tasks 12 and 13). Each
// read runs in a read-only transaction of its own.

func shoppingRoutes(r *reads) []crud.Route {
	return []crud.Route{
		{Method: "GET", Path: "/shopping-list", Handle: wrap(r.shoppingList)},
		{Method: "GET", Path: "/metrics/purchasing", Handle: wrap(r.purchasingMetrics)},
		{Method: "GET", Path: "/cost-per-unit", Handle: wrap(costPerUnit)},
	}
}

func (s *reads) shoppingList(r *http.Request, _ crud.Params) (any, error) {
	status := r.URL.Query().Get("status")
	if status != "" && status != "pending" && status != "purchased" {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "status"}, Msg: "Input should be 'pending' or 'purchased'"})
	}
	var out wire.ShoppingList
	err := s.within(r, func(tx pgx.Tx) error {
		var err error
		out.Items, err = store.ShoppingList(r.Context(), tx, status)
		return err
	})
	return out, err
}

// purchasingMetrics is GET /metrics/purchasing?since=&until= (both dates, both required, since
// not after until): store.PurchasingMetrics.
func (s *reads) purchasingMetrics(r *http.Request, _ crud.Params) (any, error) {
	q := r.URL.Query()
	var issues []httpx.Issue
	day := map[string]time.Time{}
	for _, name := range []string{"since", "until"} {
		d, err := time.Parse(time.DateOnly, q.Get(name))
		if err != nil {
			issues = append(issues, httpx.Issue{Loc: []string{"query", name}, Msg: "Input should be a date, YYYY-MM-DD"})
		}
		day[name] = d
	}
	if len(issues) > 0 {
		return nil, httpx.Invalid(issues...)
	}
	if day["since"].After(day["until"]) {
		return nil, httpx.Invalid(httpx.Issue{Loc: []string{"query", "since"}, Msg: "since must not be after until"})
	}
	var out wire.PurchasingMetrics
	err := s.within(r, func(tx pgx.Tx) error {
		var err error
		out, err = store.PurchasingMetrics(r.Context(), tx, q.Get("since"), q.Get("until"))
		return err
	})
	return out, err
}

// costPerUnit is GET /cost-per-unit?price=&tax=&shipping=&quantity=&pack_size=&uom=&currency=:
// store.CostPerUnit. It reads no table; the caller sends the shop's currency.
func costPerUnit(r *http.Request, _ crud.Params) (any, error) {
	q := r.URL.Query()
	return store.CostPerUnit(store.CostQuery{Price: q.Get("price"), Tax: q.Get("tax"), Shipping: q.Get("shipping"),
		Quantity: q.Get("quantity"), PackSize: q.Get("pack_size"), UOM: q.Get("uom"), Currency: q.Get("currency")})
}
