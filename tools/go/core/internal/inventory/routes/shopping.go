package routes

import (
	"net/http"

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
