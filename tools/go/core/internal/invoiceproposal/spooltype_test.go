package invoiceproposal

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/inventory/store"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/invoiceparse"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

// fixtureLine is line i (from 0) of the fixture's parse.
func fixtureLine(t *testing.T, i int) invoiceparse.Line {
	t.Helper()
	parsed, err := invoiceparse.Parse(fixturePages(t))
	if err != nil {
		t.Fatal(err)
	}
	return parsed.Lines[i]
}

// TestTheProposedTypeCarriesItsColourCode: the type a line proposes carries the line's code as
// its property colour_code (Ruling D2), and CreateSpoolType writes it on the type's item,
// where the candidates match it (store/candidates.go).
func TestTheProposedTypeCarriesItsColourCode(t *testing.T) {
	body := spoolTypeFor(fixtureLine(t, 2), fixtureColours().colours["13205"])
	var st struct {
		Properties map[string]string `json:"properties"`
	}
	if err := json.Unmarshal(body, &st); err != nil || st.Properties["colour_code"] != "13205" || len(st.Properties) != 1 {
		t.Fatalf("properties = %v, %v", st.Properties, err)
	}
	t.Run("stored", func(t *testing.T) {
		pool := testdb.New(t)
		ctx := context.Background()
		actor := store.Actor(`{"kind": "browser"}`)
		var id string
		if err := store.Tx(ctx, pool, actor, func(tx pgx.Tx) error {
			var err error
			id, err = store.Stock{}.CreateSpoolType(ctx, tx, body, actor)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		var code string
		if err := pool.QueryRow(ctx, `SELECT p.value #>> '{}' FROM entity_properties p
			JOIN entities e ON e.id = p.entity_id WHERE e.kind = 'item' AND e.ref = $1 AND p.key = 'colour_code'`,
			id).Scan(&code); err != nil || code != "13205" {
			t.Errorf("the item's colour_code = %q, %v", code, err)
		}
	})
}

// TestATypeCodeFoldsAccentsToASCII: a person's typed colour keeps its letters, accents
// folded first, so "Grün" is GRUN, not GR-N (the final review's Task 4 follow-up).
func TestATypeCodeFoldsAccentsToASCII(t *testing.T) {
	for words, want := range map[[2]string]string{
		{"PLA", "Grün"}:               "BAMBU-LAB-PLA-GRUN",
		{"PLA Silk+", "Crème Brûlée"}: "BAMBU-LAB-PLA-SILK-PLUS-CREME-BRULEE",
		{"PETG", "Ñandú Ø"}:           "BAMBU-LAB-PETG-NANDU",
		{"PLA", "Candy Red"}:          "BAMBU-LAB-PLA-CANDY-RED",
	} {
		if got := typeCode(words[0], words[1]); got != want {
			t.Errorf("typeCode(%q, %q) = %q, want %q", words[0], words[1], got, want)
		}
	}
}
