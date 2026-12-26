package store

import (
	"errors"
	"math/big"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/money"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/wire"
)

// The database keeps a line's quantity and an offer's pack above 0, so only this test
// reaches the refusal for a price that cannot be worked out (#9115).
func TestLinePrice(t *testing.T) {
	l := wire.InvoiceLine{Position: 3, LineTotal: "10.00"}
	got, err := linePrice(l, big.NewRat(4, 1), big.NewRat(2, 1))
	if want := money.String(big.NewRat(5, 1)); err != nil || got != want {
		t.Errorf("linePrice(10.00, 4, 2) = %q, %v; want %q", got, err, want)
	}
	for _, tc := range [][2]int64{{4, 0}, {4, -1}, {0, 2}, {-1, 2}} {
		_, err := linePrice(l, big.NewRat(tc[0], 1), big.NewRat(tc[1], 1))
		var r *Refused
		if !errors.As(err, &r) || r.Status != 409 || r.Code != "invoice_line_refused" || r.Fields["position"] != 3 {
			t.Errorf("billed %d, pack %d: %#v; want a 409 invoice_line_refused at position 3", tc[0], tc[1], err)
		}
	}
}

// A line's refusal names its line once, whether the confirm or one of its steps made it.
func TestAtLineNamesTheLineOnce(t *testing.T) {
	for _, tc := range []struct {
		err          error
		code, detail string
	}{
		{lineRefused(3, "it names no item"), "invoice_line_refused", "line 3: it names no item"},
		{spoolTypeRefused("no such colour"), "spool_type_refused", "line 3: no such colour"},
	} {
		var r *Refused
		if err := atLine(3, tc.err); !errors.As(err, &r) || r.Status != 409 || r.Code != tc.code || r.Detail != tc.detail ||
			r.Fields["position"] != 3 {
			t.Errorf("%#v; want %s %q at position 3", err, tc.code, tc.detail)
		}
	}
	if err := errors.New("the database is gone"); atLine(3, err) != err {
		t.Error("an error that is no refusal changed")
	}
}
