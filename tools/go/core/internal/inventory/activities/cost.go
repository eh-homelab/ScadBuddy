package activities

import (
	"context"
	"errors"

	"go.temporal.io/sdk/temporal"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
)

// CostInput is the Cost activity's input: one costing.Query per group of spools.
type CostInput struct {
	Queries []costing.Query `json:"queries"`
}

// CostOutput holds one costing.Answer per query, in the order of the queries.
type CostOutput struct {
	Answers []costing.Answer `json:"answers"`
}

// Cost answers each query's cost per kg, and a use query's cost (package costing). It only
// reads. An empty list, a query with no id, a bad id, an unknown method, a bad keep, bad
// grams, or a use query of more than one spool or with a keep is the caller's fault and is
// not retried; a database error is retried.
func (a *Activities) Cost(ctx context.Context, in CostInput) (CostOutput, error) {
	if len(in.Queries) == 0 {
		return CostOutput{}, temporal.NewNonRetryableApplicationError("no queries", "invalid_input", nil)
	}
	answers, err := costing.Costs(ctx, a.Flow.Pool, costing.Defaults{Shop: a.Shop, DefaultCostPerKg: a.DefaultCostPerKg,
		Method: a.SpoolCostMethod}, in.Queries)
	if errors.Is(err, costing.ErrNoSpools) || errors.Is(err, costing.ErrBadSpoolID) || errors.Is(err, costing.ErrMethod) ||
		errors.Is(err, costing.ErrBadKeep) || errors.Is(err, costing.ErrBadGrams) || errors.Is(err, costing.ErrUseQuery) {
		return CostOutput{}, temporal.NewNonRetryableApplicationError(err.Error(), "invalid_input", err)
	}
	if err != nil {
		return CostOutput{}, err
	}
	return CostOutput{Answers: answers}, nil
}
