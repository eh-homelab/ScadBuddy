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

// #8419: a unit's U- code names it, with its item's name and serial, and archived once it
// left stock; a spool's unit keeps the spool's S- code, so its U- code names nothing.
func TestAUnitCodeResolvesAndASpoolsUnitDoesNot(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	var typeID, itemID string
	if err := pool.QueryRow(ctx, `INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name)
		SELECT '10102', id, '#000000FF', 1000, 'Black' FROM filament_materials WHERE name = 'PLA'
		RETURNING id::text, item_id::text`).Scan(&typeID, &itemID); err != nil {
		t.Fatal(err)
	}
	var unitID string
	var number int
	if err := pool.QueryRow(ctx, `INSERT INTO stock_units (item_id, serial, cost_minor, origin, created_by)
		VALUES ($1::uuid, 'SN7', 0, 'manual', '{}') RETURNING id::text, number`, itemID).Scan(&unitID, &number); err != nil {
		t.Fatal(err)
	}
	var itemName string
	if err := pool.QueryRow(ctx, `SELECT name FROM items WHERE id = $1::uuid`, itemID).Scan(&itemName); err != nil {
		t.Fatal(err)
	}
	got, err := Resolve(ctx, pool, "U-"+strconv.Itoa(number))
	if err != nil || got == nil || got.Kind != "unit" || got.ID != unitID || got.Archived ||
		got.Name == nil || *got.Name != itemName+" SN7" || got.Code != "U-"+strconv.Itoa(number) {
		t.Fatalf("%+v %v", got, err)
	}
	// #11244: an ended service term counts as gone, as a sold unit does.
	if _, err := pool.Exec(ctx, `UPDATE stock_units SET status = 'ended' WHERE id = $1::uuid`, unitID); err != nil {
		t.Fatal(err)
	}
	if got, err := Resolve(ctx, pool, "U-"+strconv.Itoa(number)); err != nil || got == nil || !got.Archived {
		t.Fatalf("ended: %+v %v", got, err)
	}
	if _, err := pool.Exec(ctx, `UPDATE stock_units SET status = 'sold' WHERE id = $1::uuid`, unitID); err != nil {
		t.Fatal(err)
	}
	if got, err := Resolve(ctx, pool, "U"+strconv.Itoa(number)); err != nil || got == nil || !got.Archived {
		t.Fatalf("%+v %v", got, err)
	}
	var spoolID string
	if err := pool.QueryRow(ctx, `INSERT INTO filament_spools (material_id, type_id)
		SELECT material_id, id FROM filament_spool_types WHERE id = $1::uuid RETURNING id::text`, typeID).Scan(&spoolID); err != nil {
		t.Fatal(err)
	}
	var spoolUnit int
	if err := pool.QueryRow(ctx, `SELECT u.number FROM filament_spools s JOIN stock_units u ON u.id = s.unit_id
		WHERE s.id = $1::uuid`, spoolID).Scan(&spoolUnit); err != nil {
		t.Fatal(err)
	}
	if got, err := Resolve(ctx, pool, "U-"+strconv.Itoa(spoolUnit)); err != nil || got != nil {
		t.Fatalf("a spool's unit resolved as a unit: %+v %v", got, err)
	}
}
