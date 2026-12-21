package activity

import (
	"context"
	"encoding/json"
	"os"
	"testing"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

func TestTitleIsPythonsCapitalizedKindAndSubject(t *testing.T) {
	raw, err := os.ReadFile("../../../../../backend/tests/fixtures/activity-title-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct{ Kind, Subject, Title string }
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) == 0 {
		t.Fatal("no vectors")
	}
	for _, c := range cases {
		if got := Title(c.Kind, c.Subject); got != c.Title {
			t.Errorf("Title(%q, %q) = %q, want %q", c.Kind, c.Subject, got, c.Title)
		}
	}
}

// The attribution's flow run is set once, as Python's upsert_in sets it (#11073): a later
// write that names none keeps it, and the run's own row as the parent (#11115).
func TestUpsertKeepsTheAttributionsFlowRun(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	run := "run-1"
	write := func(row *Row) {
		t.Helper()
		if err := pgx.BeginFunc(ctx, pool, func(tx pgx.Tx) error {
			written, err := upsert(ctx, tx, row)
			if err == nil && !written {
				t.Error("the write was refused")
			}
			return err
		}); err != nil {
			t.Fatal(err)
		}
	}
	row := &Row{
		ID: "agent_operation:op1", Kind: "agent.fetch_asset", Status: "running", Title: "Fetch asset",
		SourceID: "op1", WorkflowID: "w1", RunID: "r1", Detail: "{}", Principal: "user:a", FlowRun: &run,
	}
	write(row)
	row.Status, row.FlowRun = "succeeded", nil
	write(row)
	var got, parent *string
	if err := pool.QueryRow(ctx, `SELECT flow_run, parent_id FROM activity WHERE id = $1`,
		row.ID).Scan(&got, &parent); err != nil {
		t.Fatal(err)
	}
	if got == nil || *got != run {
		t.Fatalf("flow_run = %v, want %q", got, run)
	}
	if parent == nil || *parent != "flow_run:"+run {
		t.Fatalf("parent_id = %v, want %q", parent, "flow_run:"+run)
	}
}
