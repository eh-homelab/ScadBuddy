package store

import (
	"context"
	"math/big"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// estimateUnits is EstimateUnits of qty of item: the cost per unit as a wire decimal, and
// whether some of it is unknown.
func estimateUnits(t *testing.T, pool *pgxpool.Pool, item string, qty string) (string, bool, error) {
	t.Helper()
	var unit *big.Rat
	unknown, err := inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (bool, error) {
		var unknown bool
		var err error
		unit, unknown, err = Stock{}.EstimateUnits(ctx, tx, item, rat(qty))
		return unknown, err
	})
	if err != nil {
		return "", false, err
	}
	return text(unit), unknown, nil
}

func wantEstimate(t *testing.T, pool *pgxpool.Pool, item wire.Item, qty, cost string, unknown bool) {
	t.Helper()
	got, gotUnknown, err := estimateUnits(t, pool, item.ID, qty)
	if err != nil {
		t.Fatalf("%s of %s: %v", qty, item.Name, err)
	}
	if got != cost || gotUnknown != unknown {
		t.Errorf("%s of %s: %s a unit, unknown %v; want %s, %v", qty, item.Name, got, gotUnknown, cost, unknown)
	}
}

// The estimate of a unit item is the average of its oldest units in stock, each at its own
// cost, over the quantity asked.
func TestTheUnitEstimateTakesTheOldestUnitsInStock(t *testing.T) {
	pool := testdb.New(t)
	brass, steel := unitItem(t, pool, "0.4 brass"), unitItem(t, pool, "0.4 steel")
	day := func(n int) *time.Time { return ptr(time.Date(2026, 12, n, 0, 0, 0, 0, time.UTC)) }
	receive := func(item wire.Item, on int, cost *wire.Decimal) string {
		return receivedUnits(t, pool, item, wire.ReceiveUnits{Count: 1, CostMinor: cost, ReceivedAt: day(on)})[0].ID
	}

	wantEstimate(t, pool, brass, "1", "0", true) // nothing in stock

	// Received out of order, so the order of the rows is not their age.
	receive(brass, 9, dec("1000"))
	oldest := receive(brass, 1, dec("100"))
	receive(brass, 5, dec("250"))
	receive(steel, 1, dec("9999"))
	wantEstimate(t, pool, brass, "1", "100", false)
	wantEstimate(t, pool, brass, "2", "175", false)
	wantEstimate(t, pool, brass, "3", "450", false)
	// Past the stock, the units there are count for part of it, and the rest is unknown.
	wantEstimate(t, pool, brass, "4", "337.5", true)

	// A unit in service is not taken again.
	must(inTx(t, pool, func(ctx context.Context, tx pgx.Tx) (wire.Unit, error) {
		return Stock{}.SetUnitStatus(ctx, tx, oldest, wire.UnitStatusInput{Status: "in_service"}, Actor(browser))
	}))
	wantEstimate(t, pool, brass, "1", "250", false)

	// A unit whose cost nobody knows adds no cost and makes the estimate unknown; one that cost nothing does not.
	receive(brass, 2, nil)
	wantEstimate(t, pool, brass, "1", "0", true)
	wantEstimate(t, pool, brass, "2", "125", true)
	receive(steel, 2, dec("0"))
	receive(steel, 3, dec("0"))
	wantEstimate(t, pool, steel, "3", "3333", false)
	receive(steel, 4, dec("1"))
	wantEstimate(t, pool, steel, "4", "2500", false)
	receive(steel, 5, dec("0"))
	receive(steel, 6, dec("0"))
	wantEstimate(t, pool, steel, "6", "1666.666667", false)
}

func TestAUnitEstimateIsRefused(t *testing.T) {
	pool := testdb.New(t)
	brass := unitItem(t, pool, "0.4 brass")
	for _, qty := range []string{"0", "-1", "1.5"} {
		_, _, err := estimateUnits(t, pool, brass.ID, qty)
		refusal(t, err, 422, "bad_quantity")
	}
	_, _, err := estimateUnits(t, pool, nobody, "1")
	refusal(t, err, 404, "item_not_found")
}
