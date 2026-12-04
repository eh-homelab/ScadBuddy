package costing

import (
	"context"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

// refusalVectorFile holds the refusal texts that backend/scadbuddy/orders/price_book_activity.py
// OLD_CORE_REFUSAL tells an old core by; backend/tests/orders/test_price_book_activity.py reads
// it too.
const refusalVectorFile = "../../../../../backend/tests/fixtures/cost-refusal-vectors.json"

// TestErrNoSpoolsIsTheVectorsText pins what Costs answers a query that names no spool or type.
// The price book import raises this refusal, and takes only the old core's text for a core
// without type queries. A change to ErrNoSpools must change the vectors, and so the Python test.
func TestErrNoSpoolsIsTheVectorsText(t *testing.T) {
	raw, err := os.ReadFile(refusalVectorFile)
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		NoSpools        string `json:"no_spools"`
		OldCoreNoSpools string `json:"old_core_no_spools"`
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatal(err)
	}
	_, err = Costs(context.Background(), nil, usd, []Query{{}})
	if err == nil || err.Error() != v.NoSpools {
		t.Fatalf("err = %v, want %q", err, v.NoSpools)
	}
	if old := strings.TrimPrefix(v.OldCoreNoSpools, "query 0: "); strings.HasSuffix(err.Error(), old) {
		t.Fatalf("%q ends as the old core's %q: the import would take this core for an old one", err, old)
	}
}
