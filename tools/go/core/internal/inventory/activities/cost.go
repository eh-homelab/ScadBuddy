package activities

import (
	"context"
	"errors"

	"go.temporal.io/sdk/temporal"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/problem"
)

// CostInput is the Cost activity's input: one costing.Query per group of spools, the
// offers whose newest price point it answers, the invoice lines whose unit cost it answers,
// the order items whose parts it answers from their moves, and the parts queries whose unit
// cost it estimates.
type CostInput struct {
	Queries    []costing.Query      `json:"queries"`
	Offers     []string             `json:"offers,omitempty"`
	Lines      []string             `json:"lines,omitempty"`
	OrderItems []string             `json:"order_items,omitempty"`
	Parts      []costing.PartsQuery `json:"parts,omitempty"`
}

// CostOutput holds one costing.Answer per query, in the order of the queries, one
// costing.PricePoint per offer, in the order of the offers (nil for an offer with none),
// one costing.LineCost per line (nil for no such line), one costing.MovedParts per order
// item and one costing.PartsAnswer per parts query, each in the order asked.
type CostOutput struct {
	Answers   []costing.Answer      `json:"answers"`
	Prices    []*costing.PricePoint `json:"prices,omitempty"`
	LineCosts []*costing.LineCost   `json:"line_costs,omitempty"`
	Moved     []costing.MovedParts  `json:"moved,omitempty"`
	Parts     []costing.PartsAnswer `json:"parts,omitempty"`
}

// Cost answers each query's cost per kg, and a use query's cost, each offer's newest price
// point, each line's unit cost, each order item's parts and each parts query's unit cost
// (package costing). It only reads. Nothing asked, a query with no id, a bad id, an unknown
// method, a bad keep, bad grams, a use query of more than one spool or with a keep, a type
// query that names spools or grams, or a bad type, offer, line, order item or item id is
// the caller's fault (invalid_input). A part's estimate that refuses (bad_quantity where a
// take of it would be refused) fails with the refusal's code as its type. None of these is
// retried; a database error is.
func (a *Activities) Cost(ctx context.Context, in CostInput) (CostOutput, error) {
	if len(in.Queries) == 0 && len(in.Offers) == 0 && len(in.Lines) == 0 && len(in.OrderItems) == 0 &&
		len(in.Parts) == 0 {
		return CostOutput{}, temporal.NewNonRetryableApplicationError("nothing asked", "invalid_input", nil)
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
	if err == nil && len(in.Lines) > 0 {
		out.LineCosts, err = costing.LineCosts(ctx, a.Flow.Pool, in.Lines)
	}
	if err == nil && len(in.OrderItems) > 0 {
		out.Moved, err = costing.Moved(ctx, a.Flow.Pool, a.Shop, in.OrderItems)
	}
	if err == nil && len(in.Parts) > 0 {
		out.Parts, err = costing.PartsCosts(ctx, a.Flow.Pool, a.Shop, in.Parts, a.Flow.Estimate)
	}
	if errors.Is(err, costing.ErrNoSpools) || errors.Is(err, costing.ErrBadSpoolID) || errors.Is(err, costing.ErrMethod) ||
		errors.Is(err, costing.ErrBadKeep) || errors.Is(err, costing.ErrBadGrams) || errors.Is(err, costing.ErrUseQuery) ||
		errors.Is(err, costing.ErrBadOfferID) || errors.Is(err, costing.ErrTypeQuery) || errors.Is(err, costing.ErrBadTypeID) ||
		errors.Is(err, costing.ErrBadLineID) || errors.Is(err, costing.ErrBadOrderItemID) || errors.Is(err, costing.ErrBadItemID) {
		return CostOutput{}, temporal.NewNonRetryableApplicationError(err.Error(), "invalid_input", err)
	}
	var refused *problem.Refused
	if errors.As(err, &refused) {
		return CostOutput{}, temporal.NewNonRetryableApplicationError(refused.Error(), refused.Code, nil)
	}
	if err != nil {
		return CostOutput{}, err
	}
	return out, nil
}
