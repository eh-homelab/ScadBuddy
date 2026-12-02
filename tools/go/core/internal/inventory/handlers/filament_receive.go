package handlers

import (
	"context"
	"math/big"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/assistantcost"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/costing"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// filamentReceive is filament.receive (#9006 K3, plan Task 7; handlers.yaml): receive.units,
// then one spool per unit, in the same transaction (R-K3-3). Each spool is of the item's
// spool type (the item's id is the type's), holds its label grams, and costs the unit's
// cost over those grams (cost_per_kg, R-K3-4; label grams until the first weighing, spec
// §6.7). A unit of unknown cost gets a spool with no cost_per_kg. Units received on an
// invoice line book their `created` events with that line as the ref and the invoice as
// the actor, as invoices.py confirm does; others name the person.
type filamentReceive struct{ st Stock }

func (h filamentReceive) Receive(ctx context.Context, tx pgx.Tx, in ReceiveIn) (ReceiveOut, error) {
	out, err := receiveUnits(h).Receive(ctx, tx, in)
	if err != nil {
		return out, err
	}
	typeID, label, err := h.st.SpoolTypeOf(ctx, tx, in.Item.ID)
	if err != nil {
		return ReceiveOut{}, err
	}
	ref := wire.SpoolRef{Actor: wire.ActorText(in.By)}
	if line := in.Units.Line; line != nil {
		ref = wire.SpoolRef{Kind: "invoice_line", ID: line.LineID, Actor: "invoice:" + line.InvoiceID}
	}
	grams := wire.Decimal(strconv.FormatInt(label, 10))
	for _, unit := range out.Units {
		if _, err := h.st.CreateSpool(ctx, tx, unit, typeID, &grams, UnitCostPerKg(unit, in.Shop, label), ref, in.By); err != nil {
			return ReceiveOut{}, err
		}
	}
	return out, nil
}

// UnitCostPerKg is a unit's cost per kg over grams: its cost_minor in the major units of
// currency, over grams in kilograms (costing.PerKg of one pack); nil for a unit of unknown
// cost.
func UnitCostPerKg(unit wire.Unit, currency string, grams int64) *wire.Decimal {
	minor, ok := new(big.Rat).SetString(unit.CostMinor)
	if unit.CostUnknown || grams <= 0 || !ok {
		return nil
	}
	scale := new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(assistantcost.MinorExponent(currency))), nil)
	major := new(big.Rat).Quo(minor, new(big.Rat).SetInt(scale))
	d := wire.Decimal(costing.PerKg(major, big.NewRat(1, 1), grams))
	return &d
}
