package codes

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

// #8778 Ruling 14: a scanned T- label gives a line its item; no other thing names one.
func TestASpoolTypeCodeResolvesWithItsItem(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	var typeID, itemID string
	var number int
	if err := pool.QueryRow(ctx, `INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name)
		SELECT '10101', id, '#FFFFFFFF', 1000, 'White' FROM filament_materials WHERE name = 'PLA'
		RETURNING id::text, item_id::text, number`).
		Scan(&typeID, &itemID, &number); err != nil {
		t.Fatal(err)
	}
	got, err := Resolve(ctx, pool, "T-"+strconv.Itoa(number))
	if err != nil || got == nil || got.Kind != "spool_type" || got.ID != typeID || got.ItemID == nil || *got.ItemID != itemID {
		t.Fatalf("%+v %v", got, err)
	}
	// The item's own code names no item: the field is left out of its JSON.
	item, err := Resolve(ctx, pool, "I-"+strconv.Itoa(number))
	if err != nil || item == nil || item.Kind != "item" || item.ItemID != nil {
		t.Fatalf("%+v %v", item, err)
	}
	raw, _ := json.Marshal(item)
	if strings.Contains(string(raw), "item_id") {
		t.Fatalf("%s", raw)
	}
}
