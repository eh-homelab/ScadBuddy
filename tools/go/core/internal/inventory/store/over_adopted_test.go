package store

import (
	"errors"
	"strings"
	"testing"
)

// TestAnUnnamedOverAdoptedLineShowsNoSQL: the browser adds the detail to its message, so the
// detail of a refusal that cannot name the line holds no SQL (#9182).
func TestAnUnnamedOverAdoptedLineShowsNoSQL(t *testing.T) {
	var r *Refused
	if !errors.As(overAdopted(""), &r) {
		t.Fatal("overAdopted is not a *Refused")
	}
	if r.Status != 409 || r.Code != "invoice_line_over_adopted" {
		t.Errorf("got %d %s, want 409 invoice_line_over_adopted", r.Status, r.Code)
	}
	if r.Detail != unnamedOverAdopted {
		t.Errorf("detail %q, want %q", r.Detail, unnamedOverAdopted)
	}
	for _, sql := range []string{"invoice_lines", "cardinality", "adopt_ids", overAdoptedSQL} {
		if strings.Contains(r.Detail, sql) {
			t.Errorf("detail %q holds %q", r.Detail, sql)
		}
	}
	if _, ok := r.Fields["line_id"]; ok {
		t.Errorf("an unnamed refusal names a line: %v", r.Fields)
	}
}

// TestANamedOverAdoptedLineNamesIt: with a line id the refusal names the line.
func TestANamedOverAdoptedLineNamesIt(t *testing.T) {
	var r *Refused
	if !errors.As(overAdopted("abc"), &r) {
		t.Fatal("overAdopted is not a *Refused")
	}
	if r.Fields["line_id"] != "abc" || !strings.Contains(r.Detail, "line abc ") {
		t.Errorf("got detail %q, fields %v", r.Detail, r.Fields)
	}
}
