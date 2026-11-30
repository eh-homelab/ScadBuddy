package activities

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The shopping list writes of K3 (#9006, plan Task 12), for rows of every item.

// ShoppingAdd is POST /inventory/shopping-list: 201 ShoppingItem.
func (a *Activities) ShoppingAdd(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.ShoppingAdd", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var body wire.ShoppingInput
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		r, err := store.AddShopping(ctx, tx, body)
		return answer(http.StatusCreated, r, err)
	})
}

// ShoppingUpdate is PATCH /inventory/shopping-list/{shopping_id}: ShoppingItem.
func (a *Activities) ShoppingUpdate(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.ShoppingUpdate", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var patch wire.ShoppingPatch
		if err := decode(in.Body, &patch); err != nil {
			return 0, nil, err
		}
		r, err := store.UpdateShopping(ctx, tx, in.Params["shopping_id"], patch)
		return answer(http.StatusOK, r, err)
	})
}

// ShoppingRemove is DELETE /inventory/shopping-list/{shopping_id}: 200 with the row
// removed (the public route answers 204).
func (a *Activities) ShoppingRemove(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.ShoppingRemove", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		r, err := store.RemoveShopping(ctx, tx, in.Params["shopping_id"])
		return answer(http.StatusOK, r, err)
	})
}

// ShoppingClear is DELETE /inventory/shopping-list (body {purchased_only, kind_id?,
// spool_types_only?}; store.ClearShopping): ShoppingCleared.
func (a *Activities) ShoppingClear(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.ShoppingClear", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var body struct {
			PurchasedOnly  bool   `json:"purchased_only"`
			KindID         string `json:"kind_id"`
			SpoolTypesOnly bool   `json:"spool_types_only"`
		}
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		r, err := store.ClearShopping(ctx, tx, body.PurchasedOnly, body.KindID, body.SpoolTypesOnly)
		return answer(http.StatusOK, r, err)
	})
}
