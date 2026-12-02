package money

import (
	"encoding/json"
	"errors"
	"math/big"
	"os"
	"testing"
)

// cases is testdata/cases.json: the answers Python's invoice_money.py gave before its copy
// was removed (#9301). The file is Go's own fixture; nothing writes it.
type cases struct {
	Tolerance string `json:"tolerance"`
	Spread    []struct {
		Total   string   `json:"total"`
		Weights []string `json:"weights"`
		Shares  []string `json:"shares"`
		Error   string   `json:"error"`
	} `json:"spread"`
	TaxPerLine []struct {
		Subtotals []string  `json:"subtotals"`
		Given     []*string `json:"given"`
		Tax       string    `json:"tax"`
		Taxes     []string  `json:"taxes"`
		Basis     string    `json:"basis"`
		Error     string    `json:"error"`
	} `json:"tax_per_line"`
	Allocate []struct {
		Totals    []string `json:"totals"`
		Shipping  string   `json:"shipping"`
		Allocated []string `json:"allocated"`
		Error     string   `json:"error"`
	} `json:"allocate"`
	PricePerPack []struct {
		LineTotal string `json:"line_total"`
		Quantity  string `json:"quantity"`
		PackSize  string `json:"pack_size"`
		Price     string `json:"price"`
	} `json:"price_per_pack"`
	Difference []struct {
		Total      string   `json:"total"`
		Totals     []string `json:"totals"`
		Shipping   string   `json:"shipping"`
		Difference string   `json:"difference"`
	} `json:"difference"`
}

func load(t *testing.T) cases {
	t.Helper()
	raw, err := os.ReadFile("testdata/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var c cases
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func rat(t *testing.T, s string) *big.Rat {
	t.Helper()
	r, ok := new(big.Rat).SetString(s)
	if !ok {
		t.Fatalf("not a decimal: %q", s)
	}
	return r
}

func rats(t *testing.T, ss []string) []*big.Rat {
	t.Helper()
	out := make([]*big.Rat, len(ss))
	for i, s := range ss {
		out[i] = rat(t, s)
	}
	return out
}

func strs(rs []*big.Rat) []string {
	out := make([]string, len(rs))
	for i, r := range rs {
		out[i] = String(r)
	}
	return out
}

func errName(err error) string {
	switch {
	case err == nil:
		return ""
	case errors.Is(err, ErrMixedLineTax):
		return "mixed_line_tax"
	case errors.Is(err, ErrInvoiceMath):
		return "invoice_math"
	default:
		return err.Error()
	}
}

func same(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func TestMoneyMatchesPython(t *testing.T) {
	c := load(t)
	if got := Tolerance.FloatString(2); got != c.Tolerance {
		t.Errorf("Tolerance = %s, Python %s", got, c.Tolerance)
	}
	for _, tc := range c.Spread {
		shares, err := Spread(rat(t, tc.Total), rats(t, tc.Weights))
		if e := errName(err); e != tc.Error {
			t.Errorf("Spread(%s, %v) error %q, Python %q", tc.Total, tc.Weights, e, tc.Error)
			continue
		}
		if err == nil && !same(strs(shares), tc.Shares) {
			t.Errorf("Spread(%s, %v) = %v, Python %v", tc.Total, tc.Weights, strs(shares), tc.Shares)
		}
	}
	for _, tc := range c.TaxPerLine {
		given := make([]*big.Rat, len(tc.Given))
		for i, g := range tc.Given {
			if g != nil {
				given[i] = rat(t, *g)
			}
		}
		taxes, basis, err := TaxPerLine(rats(t, tc.Subtotals), given, rat(t, tc.Tax))
		if e := errName(err); e != tc.Error {
			t.Errorf("TaxPerLine(%v, %s) error %q, Python %q", tc.Subtotals, tc.Tax, e, tc.Error)
			continue
		}
		if err == nil && (!same(strs(taxes), tc.Taxes) || basis != tc.Basis) {
			t.Errorf("TaxPerLine(%v, %s) = %v %q, Python %v %q",
				tc.Subtotals, tc.Tax, strs(taxes), basis, tc.Taxes, tc.Basis)
		}
	}
	for _, tc := range c.Allocate {
		got, err := Allocate(rats(t, tc.Totals), rat(t, tc.Shipping))
		if e := errName(err); e != tc.Error {
			t.Errorf("Allocate(%v, %s) error %q, Python %q", tc.Totals, tc.Shipping, e, tc.Error)
			continue
		}
		if err == nil && !same(strs(got), tc.Allocated) {
			t.Errorf("Allocate(%v, %s) = %v, Python %v", tc.Totals, tc.Shipping, strs(got), tc.Allocated)
		}
	}
	for _, tc := range c.PricePerPack {
		price, err := PricePerPack(rat(t, tc.LineTotal), rat(t, tc.Quantity), rat(t, tc.PackSize))
		if err != nil {
			t.Errorf("PricePerPack(%s, %s, %s): %v", tc.LineTotal, tc.Quantity, tc.PackSize, err)
			continue
		}
		if got := String(price); got != tc.Price {
			t.Errorf("PricePerPack(%s, %s, %s) = %s, Python %s",
				tc.LineTotal, tc.Quantity, tc.PackSize, got, tc.Price)
		}
	}
	for _, tc := range c.Difference {
		got := String(Difference(rat(t, tc.Total), rats(t, tc.Totals), rat(t, tc.Shipping)))
		if got != tc.Difference {
			t.Errorf("Difference(%s, %v, %s) = %s, Python %s",
				tc.Total, tc.Totals, tc.Shipping, got, tc.Difference)
		}
	}
}

func TestPricePerPackRefusesAQuantityOrPackOfZeroOrLess(t *testing.T) {
	for _, tc := range [][2]string{{"0", "1"}, {"-1", "1"}, {"2", "0"}, {"2", "-1"}} {
		price, err := PricePerPack(rat(t, "10.00"), rat(t, tc[0]), rat(t, tc[1]))
		if !errors.Is(err, ErrInvoiceMath) || price != nil {
			t.Errorf("PricePerPack(10.00, %s, %s) = %v, %v; want ErrInvoiceMath", tc[0], tc[1], price, err)
		}
	}
}

func TestQuantizeRoundsHalfAwayFromZero(t *testing.T) {
	for in, want := range map[string]string{
		"0.00005":  "0.0001",
		"-0.00005": "-0.0001",
		"0.00004":  "0.0000",
		"-0.00004": "0.0000",
		"1.23456":  "1.2346",
	} {
		if got := String(rat(t, in)); got != want {
			t.Errorf("String(%s) = %s, want %s", in, got, want)
		}
	}
}

func TestSpreadDoesNotChangeItsInputs(t *testing.T) {
	total := rat(t, "5")
	weights := rats(t, []string{"1", "2"})
	if _, err := Spread(total, weights); err != nil {
		t.Fatal(err)
	}
	if total.RatString() != "5" || weights[0].RatString() != "1" || weights[1].RatString() != "2" {
		t.Errorf("inputs changed: %s %v", total.RatString(), strs(weights))
	}
}
