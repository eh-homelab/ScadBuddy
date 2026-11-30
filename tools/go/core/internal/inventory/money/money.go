// Package money is the invoice arithmetic of backend/scadbuddy/filament/invoice_money.py,
// ported to Go with math/big (#9006): tax per line, shipping by value, the price of a pack
// and the difference to the invoice total. Every result has four decimal places, rounded
// half away from zero (Python's ROUND_HALF_UP), to match the numeric(12,4) money columns.
// testdata/cases.json holds the answers Python gives; the tests check that Go gives the
// same decimal strings.
package money

import (
	"errors"
	"fmt"
	"math/big"
	"sort"
)

var (
	// ErrInvoiceMath means the numbers of an invoice cannot be worked out.
	ErrInvoiceMath = errors.New("invoice math")
	// ErrMixedLineTax means some lines of an invoice give a tax and others do not.
	ErrMixedLineTax = errors.New("some lines give a tax and others do not")
)

// Tolerance is the largest difference between an invoice's total and its lines plus
// shipping that a confirm accepts (Python's RECONCILE_TOLERANCE).
var Tolerance = big.NewRat(5, 100)

var (
	unit       = big.NewRat(1, 10000)
	scale      = big.NewInt(10000)
	half       = big.NewRat(1, 2)
	ratePlaces = big.NewInt(10)
)

// roundHalfUp rounds r to a multiple of 1/den, halves away from zero.
func roundHalfUp(r *big.Rat, den *big.Int) *big.Rat {
	abs := new(big.Rat).Abs(r)
	abs.Mul(abs, new(big.Rat).SetInt(den))
	abs.Add(abs, half)
	n := new(big.Int).Quo(abs.Num(), abs.Denom())
	if r.Sign() < 0 {
		n.Neg(n)
	}
	return new(big.Rat).SetFrac(n, den)
}

// truncate rounds r to four places toward zero (Python's ROUND_DOWN).
func truncate(r *big.Rat) *big.Rat {
	n := new(big.Int).Mul(r.Num(), scale)
	n.Quo(n, r.Denom())
	return new(big.Rat).SetFrac(n, scale)
}

// Quantize rounds r to four places, half away from zero (Python's `_q`).
func Quantize(r *big.Rat) *big.Rat {
	return roundHalfUp(r, scale)
}

// String is r at four places, rounded as Quantize, as a plain decimal string. A result
// that rounds to zero from below prints "0.0000", where Python's str prints "-0.0000";
// the two values are equal.
func String(r *big.Rat) string {
	return Quantize(r).FloatString(4)
}

func sum(values []*big.Rat) *big.Rat {
	s := new(big.Rat)
	for _, v := range values {
		s.Add(s, v)
	}
	return s
}

// Spread shares total by weights with the largest remainder at 0.0001, so the shares sum
// to total at four places. All-zero weights share equally. Ties go to the lowest index.
// A negative total is ErrInvoiceMath. Go divides exactly, and Python's Decimal keeps 28
// significant digits; the two agree because numeric(12,4) amounts stay far below that
// limit.
func Spread(total *big.Rat, weights []*big.Rat) ([]*big.Rat, error) {
	if total.Sign() < 0 {
		return nil, fmt.Errorf("%w: cannot share a negative total", ErrInvoiceMath)
	}
	if len(weights) == 0 {
		return []*big.Rat{}, nil
	}
	t := Quantize(total)
	ws := weights
	weightSum := sum(weights)
	if weightSum.Sign() == 0 {
		ws = make([]*big.Rat, len(weights))
		for i := range ws {
			ws[i] = big.NewRat(1, 1)
		}
		weightSum = big.NewRat(int64(len(ws)), 1)
	}
	exact := make([]*big.Rat, len(ws))
	floors := make([]*big.Rat, len(ws))
	rems := make([]*big.Rat, len(ws))
	for i, w := range ws {
		e := new(big.Rat).Mul(t, w)
		exact[i] = e.Quo(e, weightSum)
		floors[i] = truncate(exact[i])
		rems[i] = new(big.Rat).Sub(exact[i], floors[i])
	}
	left := new(big.Rat).Sub(t, sum(floors))
	left.Quo(left, unit)
	leftover := new(big.Int).Quo(left.Num(), left.Denom()).Int64()
	order := make([]int, len(ws))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(a, b int) bool {
		return rems[order[a]].Cmp(rems[order[b]]) > 0
	})
	for k := int64(0); k < leftover && k < int64(len(order)); k++ {
		i := order[k]
		floors[i].Add(floors[i], unit)
	}
	return floors, nil
}

// TaxPerLine is the tax of each line and the basis text that says where it came from. A
// nil entry of given is a line with no tax given. When every line gives one, the basis is
// "line"; when some do and others do not, ErrMixedLineTax. Else a positive invoice tax is
// spread by subtotal, with the basis "receipt-wide <rate>%" (the rate at one place), and
// ErrInvoiceMath when the subtotals sum to zero; else every line's tax is zero and the
// basis is "none".
func TaxPerLine(subtotals []*big.Rat, given []*big.Rat, tax *big.Rat) ([]*big.Rat, string, error) {
	set := 0
	for _, g := range given {
		if g != nil {
			set++
		}
	}
	if set > 0 && set == len(given) {
		out := make([]*big.Rat, len(given))
		for i, g := range given {
			out[i] = Quantize(g)
		}
		return out, "line", nil
	}
	if set > 0 {
		return nil, "", ErrMixedLineTax
	}
	if tax.Sign() > 0 {
		subtotalSum := sum(subtotals)
		if subtotalSum.Sign() == 0 {
			return nil, "", fmt.Errorf("%w: tax on a receipt whose lines cost nothing", ErrInvoiceMath)
		}
		rate := new(big.Rat).Quo(tax, subtotalSum)
		rate.Mul(rate, big.NewRat(100, 1))
		shares, err := Spread(tax, subtotals)
		if err != nil {
			return nil, "", err
		}
		return shares, "receipt-wide " + roundHalfUp(rate, ratePlaces).FloatString(1) + "%", nil
	}
	out := make([]*big.Rat, len(subtotals))
	for i := range out {
		out[i] = new(big.Rat)
	}
	return out, "none", nil
}

// Allocate is each line total plus its share of shipping, shared by value. A negative
// shipping is ErrInvoiceMath, as Spread.
func Allocate(totals []*big.Rat, shipping *big.Rat) ([]*big.Rat, error) {
	shares, err := Spread(shipping, totals)
	if err != nil {
		return nil, err
	}
	out := make([]*big.Rat, len(totals))
	for i, t := range totals {
		out[i] = Quantize(new(big.Rat).Add(t, shares[i]))
	}
	return out, nil
}

// CostPerKg is invoice_money.py spool_cost_per_kg for one spool: what it cost over its
// grams in kilograms, at four places. grams must be above 0.
func CostPerKg(cost *big.Rat, grams int64) *big.Rat {
	return Quantize(new(big.Rat).Quo(new(big.Rat).Mul(cost, big.NewRat(1000, 1)), big.NewRat(grams, 1)))
}

// PricePerPack is the price of one pack: lineTotal over qty units, times pack. A qty or
// pack of 0 or less is ErrInvoiceMath, not a division by zero.
func PricePerPack(lineTotal *big.Rat, qty, pack *big.Rat) (*big.Rat, error) {
	if qty.Sign() <= 0 || pack.Sign() <= 0 {
		return nil, fmt.Errorf("%w: a pack price needs a quantity and a pack size above 0", ErrInvoiceMath)
	}
	p := new(big.Rat).Quo(lineTotal, qty)
	return Quantize(p.Mul(p, pack)), nil
}

// Difference is what the invoice total is above the line totals plus shipping.
func Difference(total *big.Rat, totals []*big.Rat, shipping *big.Rat) *big.Rat {
	d := sum(totals)
	d.Add(d, shipping)
	return Quantize(d.Sub(total, d))
}
