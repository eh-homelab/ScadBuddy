package activities

import (
	"context"
	"errors"

	"go.temporal.io/sdk/temporal"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
)

// CostInput is the Cost activity's input: one costing.Query per group of spools, and the
// offers whose newest price point it answers.
type CostInput struct {
	Queries []costing.Query `json:"queries"`
	Offers  []string        `json:"offers,omitempty"`
}

// CostOutput holds one costing.Answer per query, in the order of the queries, and one
// costing.PricePoint per offer, in the order of the offers (nil for an offer with none).
type CostOutput struct {
	Answers []costing.Answer      `json:"answers"`
	Prices  []*costing.PricePoint `json:"prices,omitempty"`
}

// Cost answers each query's cost per kg, and a use query's cost, and each offer's newest
// price point (package costing). It only reads. No query and no offer, a query with no
// id, a bad id, an unknown method, a bad keep, bad grams, a use query of more than one
// spool or with a keep, a type query that names spools or grams, a bad type id, or a bad offer id is the caller's fault and is not retried; a
// database error is retried.
func (a *Activities) Cost(ctx context.Context, in CostInput) (CostOutput, error) {
	if len(in.Queries) == 0 && len(in.Offers) == 0 {
		return CostOutput{}, temporal.NewNonRetryableApplicationError("no queries and no offers", "invalid_input", nil)
	}
	var out CostOutput
	var err error
	if len(in.Queries) > 0 {
		out.Answers, err = costing.Costs(ctx, a.Flow.Pool, costing.Defaults{Shop: a.Shop,
			DefaultCostPerKg: a.DefaultCostPerKg, Method: a.SpoolCostMethod}, in.Queries)
	}
	if err == nil && len(in.Offers) > 0 {
		out.Prices, err = costing.NewestPrices(ctx, a.Flow.Pool, in.Offers)
	}
	if errors.Is(err, costing.ErrNoSpools) || errors.Is(err, costing.ErrBadSpoolID) || errors.Is(err, costing.ErrMethod) ||
		errors.Is(err, costing.ErrBadKeep) || errors.Is(err, costing.ErrBadGrams) || errors.Is(err, costing.ErrUseQuery) ||
		errors.Is(err, costing.ErrBadOfferID) || errors.Is(err, costing.ErrTypeQuery) || errors.Is(err, costing.ErrBadTypeID) {
		return CostOutput{}, temporal.NewNonRetryableApplicationError(err.Error(), "invalid_input", err)
	}
	if err != nil {
		return CostOutput{}, err
	}
	return out, nil
}
