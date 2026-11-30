package activities

import (
	"context"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The purchasing writes of K3 (#9006, plan Task 3): suppliers, offers and price points, for
// items of every kind.

// SupplierCreate is POST /filament/suppliers: 201 Supplier.
func (a *Activities) SupplierCreate(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.SupplierCreate", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var body wire.SupplierInput
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		s, err := store.CreateSupplier(ctx, tx, body)
		return answer(http.StatusCreated, s, err)
	})
}

// SupplierUpdate is PATCH /filament/suppliers/{supplier_id}, an archive or a restore too:
// Supplier.
func (a *Activities) SupplierUpdate(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.SupplierUpdate", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var patch wire.SupplierPatch
		if err := decode(in.Body, &patch); err != nil {
			return 0, nil, err
		}
		s, err := store.UpdateSupplier(ctx, tx, in.Params["supplier_id"], patch)
		return answer(http.StatusOK, s, err)
	})
}

// SupplierLinkBambuddy is the Bambuddy pull's supplier (body wire.SupplierLink): the one it
// is linked to, linked now by its name, or made. SupplierLinked, or 409 supplier_exists
// when another unarchived supplier holds the name.
func (a *Activities) SupplierLinkBambuddy(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.SupplierLinkBambuddy", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var body wire.SupplierLink
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		l, err := store.LinkSupplier(ctx, tx, body)
		return answer(http.StatusOK, l, err)
	})
}

// OfferCreate is POST /inventory/offers: 201 Offer.
func (a *Activities) OfferCreate(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.OfferCreate", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var body wire.OfferInput
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		o, err := store.CreateOffer(ctx, tx, body)
		return answer(http.StatusCreated, o, err)
	})
}

// OfferUpdate is PATCH /inventory/offers/{offer_id}, with an archive or a restore in the
// same write when the body names archived: Offer.
func (a *Activities) OfferUpdate(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.OfferUpdate", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var patch wire.OfferPatch
		if err := decode(in.Body, &patch); err != nil {
			return 0, nil, err
		}
		o, err := store.UpdateOffer(ctx, tx, in.Params["offer_id"], patch)
		return answer(http.StatusOK, o, err)
	})
}

// OfferArchive is POST /inventory/offers/{offer_id}/archive: Offer.
func (a *Activities) OfferArchive(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.OfferArchive", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		o, err := store.ArchiveOffer(ctx, tx, in.Params["offer_id"])
		return answer(http.StatusOK, o, err)
	})
}

// OfferRestore is POST /inventory/offers/{offer_id}/restore: Offer.
func (a *Activities) OfferRestore(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.OfferRestore", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		o, err := store.RestoreOffer(ctx, tx, in.Params["offer_id"])
		return answer(http.StatusOK, o, err)
	})
}

// PriceAdd is POST /inventory/offers/{offer_id}/prices, a manual pack price in the shop's
// currency unless the body names another: 201 PricePoint.
func (a *Activities) PriceAdd(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.PriceAdd", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		var body wire.PriceInput
		if err := decode(in.Body, &body); err != nil {
			return 0, nil, err
		}
		shop, err := store.ShopCurrency(ctx, tx, a.Shop)
		if err != nil {
			return 0, nil, err
		}
		p, err := store.AddPrice(ctx, tx, in.Params["offer_id"], body, shop)
		return answer(http.StatusCreated, p, err)
	})
}

// PriceDelete is DELETE /filament/prices/{price_id}, a manual price only: 200 with the
// point deleted (the public route answers 204), or 409 price_from_invoice.
func (a *Activities) PriceDelete(ctx context.Context, in Input) (store.Answer, error) {
	return a.write(ctx, "inventory.PriceDelete", in, func(tx pgx.Tx, _ store.Actor) (int, any, error) {
		p, err := store.DeletePrice(ctx, tx, in.Params["price_id"])
		return answer(http.StatusOK, p, err)
	})
}
