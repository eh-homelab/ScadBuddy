package devices

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"slices"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/authorship"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/find"
)

const boxEAN = "6975337032946"

// typedSpools makes a spool type with the box's GTIN and n spools of it.
func (h *harness) typedSpools(n int) {
	h.t.Helper()
	var typeID string
	if err := h.pool.QueryRow(context.Background(), `INSERT INTO filament_spool_types (code, material_id, rgba, label_weight_g, colour_name)
		SELECT '10101', id, '#64748BFF', 1000, 'Blue Gray' FROM filament_materials WHERE name = 'PLA'
		RETURNING id::text`).Scan(&typeID); err != nil {
		h.t.Fatal(err)
	}
	h.sql(`WITH e AS (INSERT INTO entities (kind, ref) VALUES ('spool_type', $1) RETURNING id)
		INSERT INTO entity_properties (entity_id, key, value, updated_by)
		SELECT id, 'gtin', '["06975337032946"]', '{"kind": "browser"}' FROM e`, typeID)
	for range n {
		h.sql(`INSERT INTO filament_spools (material_id, type_id)
			SELECT material_id, id FROM filament_spool_types WHERE id = $1::uuid`, typeID)
	}
}

func (h *harness) scanTask(field string) {
	h.t.Helper()
	h.task("t1", "", "", "open", 10, `{"type":"object","properties":{"s":`+field+`}}`)
}

// tagOf is a task scan's body: a tag with one text record for each text.
func tagOf(texts ...string) string {
	records := make([]string, len(texts))
	for i, text := range texts {
		records[i] = `{"record_type":"text","encoding":"utf-8","data_hex":"` + hex.EncodeToString([]byte(text)) + `"}`
	}
	return `{"tag":{"uid":"","tech":"ndef","blocks":[],"records":[` + strings.Join(records, ",") + `]}}`
}

const (
	scanPath  = "/api/v1/devices/task-scan?id=t1&field=s"
	spoolScan = `{"type":"string","x-sb-widget":"scan","expects":{"kinds":["spool"]}}`
)

func firstSection(t *testing.T, a answer) map[string]any {
	t.Helper()
	expectStatus(t, a, 200)
	reply, ok := a.body["find"].(map[string]any)
	if !ok {
		reply = a.body
	}
	return reply["groups"].([]any)[0].(map[string]any)["sections"].([]any)[0].(map[string]any)
}

func filledNothing(t *testing.T, a answer) {
	t.Helper()
	if a.body["code"] != nil || a.body["resolved"] != nil || a.body["fits"] != false {
		t.Fatalf("an app that draws no hits would fill the field: %s", a.raw)
	}
}

// The owner's report (2026-11-29): the box's EAN finds the type's spools on the phone.
func TestTaskScanOfAnEANFindsTheTypesSpools(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.scanTask(spoolScan)
	h.typedSpools(2)
	got := h.do("POST", scanPath, d.token, tagOf(boxEAN))
	sec := firstSection(t, got)
	expect(t, sec["kind"], any("spool"))
	expect(t, sec["count"], any(2.0))
	expect(t, sec["hits"].([]any)[0].(map[string]any)["match"].(map[string]any)["field"], any("gtin"))
	filledNothing(t, got)
	// A photo of the box finds the same.
	h.store.Decode = func(context.Context, []byte) ([]find.CodeRef, string) {
		return []find.CodeRef{{Format: "ean_13", Text: boxEAN}}, ""
	}
	photo := h.send("POST", scanPath, d.token, "image/png", pngBytes)
	expect(t, firstSection(t, photo)["count"], any(2.0))
}

func TestTaskScanWithOneFittingSpoolAccepts(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.scanTask(spoolScan)
	h.typedSpools(1)
	got := h.do("POST", scanPath, d.token, tagOf(boxEAN))
	expectStatus(t, got, 200)
	expect(t, got.body["code"], any("S-1"))
	expect(t, got.body["fits"], any(true))
	if got.body["find"].(map[string]any)["accept"] == nil {
		t.Fatal(got.raw)
	}
}

func TestTaskScanOfTwoLabelsFillsNothing(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.scanTask(spoolScan)
	h.typedSpools(2)
	got := h.do("POST", scanPath, d.token, tagOf("S-1", "S-2"))
	expectStatus(t, got, 200)
	expect(t, len(got.body["find"].(map[string]any)["groups"].([]any)), 2)
	filledNothing(t, got)
}

// A text that is only a part of one spool's name is listed, and fills nothing by itself.
func TestTaskScanOfAPartOfANameFillsNothing(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.scanTask(spoolScan)
	h.typedSpools(1)
	got := h.do("POST", scanPath, d.token, tagOf("gray"))
	expect(t, firstSection(t, got)["count"], any(1.0))
	filledNothing(t, got)
}

// An archived spool's label still names it, as before the finder; the finder accepts none.
func TestTaskScanOfAnArchivedSpoolStillNamesIt(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.scanTask(spoolScan)
	h.typedSpools(1)
	h.sql(`UPDATE filament_spools SET archived_at = now()`)
	got := h.do("POST", scanPath, d.token, tagOf("S-1"))
	expectStatus(t, got, 200)
	expect(t, got.body["code"], any("S-1"))
	expect(t, got.body["fits"], any(true))
	if got.body["find"].(map[string]any)["accept"] != nil {
		t.Fatal(got.raw)
	}
}

// A field may name its finder: a load task lists the oldest purchase first.
func TestTaskScanRunsTheFieldsDefinition(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.scanTask(`{"type":"string","x-sb-widget":"scan","expects":{"kinds":["spool"]},"x-find":{"definition":"task.load_spool"}}`)
	h.typedSpools(2)
	sec := firstSection(t, h.do("POST", scanPath, d.token, tagOf(boxEAN)))
	expect(t, sec["sort"].(map[string]any)["current"], any("oldest_purchase"))
}

func TestDevicesFindListsSpoolsForAnEmptyQuery(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.typedSpools(2)
	const body = `{"definition":"pick","query":"","overrides":{"filter":{"kinds":["spool"]}}}`
	sec := firstSection(t, h.do("POST", "/api/v1/devices/find", d.token, body))
	expect(t, sec["kind"], any("spool"))
	expect(t, sec["count"], any(2.0))
	expectStatus(t, h.do("POST", "/api/v1/devices/find", "", body), 401)
	expectStatus(t, h.do("POST", "/api/v1/devices/find", d.token, `{"definition":"nope"}`), 422)
}

// A field that names a picker, no definition at all or a stored one that no longer runs still scans.
func TestTaskScanOfAFieldWithAnUnusableDefinitionStillScans(t *testing.T) {
	for _, id := range []string{"pick", "nope", "broken"} {
		t.Run(id, func(t *testing.T) {
			h := newHarness(t, auth.Observe)
			d := h.pair(h.person(owner))
			h.scanTask(`{"type":"string","x-sb-widget":"scan","expects":{"kinds":["spool"]},"x-find":{"definition":"` + id + `"}}`)
			h.sql(`INSERT INTO finder_definitions (id, body, updated_by) VALUES ('broken', '{}', '{"kind": "browser"}')`)
			h.typedSpools(1)
			got := h.do("POST", scanPath, d.token, tagOf(boxEAN))
			expectStatus(t, got, 200)
			expect(t, got.body["code"], any("S-1"))
		})
	}
}

// refuseStep is the seed id with step's handler refuse.
func refuseStep(t *testing.T, id string, step find.Step) find.Definition {
	t.Helper()
	d := find.Seeds()[id]
	refuse := find.StepConfig{Handler: find.Refuse}
	switch step {
	case find.Decode:
		d.Steps.Decode = refuse
	case find.Resolve:
		d.Steps.Resolve = []find.StepConfig{refuse}
	case find.Filter:
		d.Steps.Filter = refuse
	case find.Rank:
		d.Steps.Rank = refuse
	case find.GroupBy:
		d.Steps.Group = refuse
	case find.Present:
		d.Steps.Present = refuse
	default:
		t.Fatalf("no case for the step %q", step)
	}
	return d
}

func (h *harness) define(id string, d find.Definition) {
	h.t.Helper()
	if err := (find.Store{Pool: h.pool}).Put(h.t.Context(), id, d, authorship.Actor{Kind: "browser"}); err != nil {
		h.t.Fatal(err)
	}
}

// A field whose definition, or whose edited task.scan, refuses a step that a scan goes through
// still scans.
func TestTaskScanOfADefinitionThatRefusesAStepStillScans(t *testing.T) {
	for _, id := range []string{find.LoadSpool, find.TaskScan} {
		for _, step := range []find.Step{find.Resolve, find.Filter, find.Rank, find.GroupBy, find.Present} {
			t.Run(id+" "+string(step), func(t *testing.T) {
				h := newHarness(t, auth.Observe)
				d := h.pair(h.person(owner))
				h.scanTask(`{"type":"string","x-sb-widget":"scan","expects":{"kinds":["spool"]},"x-find":{"definition":"` + id + `"}}`)
				h.define(id, refuseStep(t, id, step))
				h.typedSpools(1)
				got := h.do("POST", scanPath, d.token, tagOf(boxEAN))
				expectStatus(t, got, 200)
				expect(t, got.body["code"], any("S-1"))
			})
		}
	}
}

// A scan goes through one resolve step that works, and not through decode (core has read the
// photo's codes by then): the field's own definition runs, as it does from POST /api/v1/find.
func TestTaskScanRunsADefinitionThatRefusesNoStepOfTheScan(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.scanTask(`{"type":"string","x-sb-widget":"scan","expects":{"kinds":["spool"]},"x-find":{"definition":"task.load_spool"}}`)
	mixed := find.Seeds()[find.LoadSpool]
	mixed.Steps.Resolve = append([]find.StepConfig{{Handler: find.Refuse}}, mixed.Steps.Resolve...)
	h.typedSpools(2)
	for name, def := range map[string]find.Definition{
		"one resolve step refuses": mixed,
		"decode refuses":           refuseStep(t, find.LoadSpool, find.Decode),
	} {
		t.Run(name, func(t *testing.T) {
			h.define(find.LoadSpool, def)
			sec := firstSection(t, h.do("POST", scanPath, d.token, tagOf(boxEAN)))
			expect(t, sec["sort"].(map[string]any)["current"], any("oldest_purchase"))
		})
	}
}

// The same holds for the edited task.scan, both named by the field and in place of a definition
// that does not scan.
func TestTaskScanRunsAnEditedTaskScanWhoseDecodeRefuses(t *testing.T) {
	edited := refuseStep(t, find.TaskScan, find.Decode)
	edited.Steps.Rank = find.Seeds()[find.LoadSpool].Steps.Rank
	for _, field := range []string{find.TaskScan, "pick"} {
		t.Run(field, func(t *testing.T) {
			h := newHarness(t, auth.Observe)
			d := h.pair(h.person(owner))
			h.scanTask(`{"type":"string","x-sb-widget":"scan","expects":{"kinds":["spool"]},"x-find":{"definition":"` + field + `"}}`)
			h.define(find.TaskScan, edited)
			h.typedSpools(2)
			sec := firstSection(t, h.do("POST", scanPath, d.token, tagOf(boxEAN)))
			expect(t, sec["sort"].(map[string]any)["current"], any("oldest_purchase"))
		})
	}
}

// loads counts the definitions it reads.
type loads struct {
	find.Definitions
	ids []string
}

func (l *loads) Load(ctx context.Context, id string) (find.Definition, bool, error) {
	l.ids = append(l.ids, id)
	return l.Definitions.Load(ctx, id)
}

// The log names each definition that does not scan, and task.scan is read once when the field
// names it.
func TestTaskScanLogsTheDefinitionThatDoesNotScan(t *testing.T) {
	h := newHarness(t, auth.Observe)
	h.define(find.TaskScan, refuseStep(t, find.TaskScan, find.Rank))
	for field, want := range map[string][]string{find.TaskScan: {find.TaskScan}, "pick": {"pick", find.TaskScan}} {
		t.Run(field, func(t *testing.T) {
			var logs bytes.Buffer
			previous := slog.Default()
			slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
			t.Cleanup(func() { slog.SetDefault(previous) })
			defs := &loads{Definitions: find.Store{Pool: h.pool}}
			d, err := scannable(t.Context(), defs, field, find.Request{Codes: []find.Code{{Text: boxEAN}}})
			if err != nil {
				t.Fatal(err)
			}
			expect(t, d.Steps.Rank.Handler, find.Seeds()[find.TaskScan].Steps.Rank.Handler)
			var warned []string
			for line := range strings.Lines(logs.String()) {
				var entry struct {
					Msg        string `json:"msg"`
					Definition string `json:"definition"`
				}
				if err := json.Unmarshal([]byte(line), &entry); err != nil {
					t.Fatal(err)
				}
				if strings.Contains(entry.Msg, "does not scan") {
					warned = append(warned, entry.Definition)
				}
			}
			if !slices.Equal(warned, want) || !slices.Equal(defs.ids, want) {
				t.Errorf("warned of %v and read %v, want %v", warned, defs.ids, want)
			}
		})
	}
}

// A box's EAN in a field that takes places names the spool type and says that it does not fit.
func TestTaskScanOfAnEANTheFieldDoesNotTakeSaysWhatItIs(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.scanTask(`{"type":"string","x-sb-widget":"scan","expects":{"kinds":["location"]}}`)
	h.typedSpools(0)
	got := h.do("POST", scanPath, d.token, tagOf(boxEAN))
	expectStatus(t, got, 200)
	expect(t, got.body["fits"], any(false))
	resolved, _ := got.body["resolved"].(map[string]any)
	if got.body["code"] == nil || resolved["kind"] != "spool_type" {
		t.Fatal(got.raw)
	}
}

// An archived spool that only its box's EAN names fills nothing by itself.
func TestTaskScanOfAnArchivedSpoolsEANFillsNothing(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.scanTask(spoolScan)
	h.typedSpools(1)
	h.sql(`UPDATE filament_spools SET archived_at = now()`)
	filledNothing(t, h.do("POST", scanPath, d.token, tagOf(boxEAN)))
}

// A photo of a spool shows its label and its box's EAN, which more spools of the type have: the
// label fills the field.
func TestTaskScanOfALabelAndItsBoxFillsTheLabelsSpool(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.scanTask(spoolScan)
	h.typedSpools(2)
	got := h.do("POST", scanPath, d.token, tagOf("S-1", boxEAN))
	expectStatus(t, got, 200)
	expect(t, got.body["code"], any("S-1"))
	expect(t, got.body["fits"], any(true))
}
