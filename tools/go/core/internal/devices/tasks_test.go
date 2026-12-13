package devices

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

const owner = "user:i#me"

func decodeJSON(t *testing.T, text string) map[string]any {
	t.Helper()
	var v map[string]any
	if err := json.Unmarshal([]byte(text), &v); err != nil {
		t.Fatal(err)
	}
	return v
}

// taskRun makes the run the tests' tasks belong to.
func (h *harness) taskRun() {
	h.t.Helper()
	h.sql(`INSERT INTO workflow_definitions (id, name, version, created_by) VALUES ('d1', 'f', 1, '{}')
		ON CONFLICT DO NOTHING`)
	h.sql(`INSERT INTO workflow_runs (id, definition_id, version, name, status, workflow_id, workflow_run_id,
		started_by) VALUES ('r1', 'd1', 1, 'f', 'waiting', 'r1', 'r1', '{}') ON CONFLICT DO NOTHING`)
}

// task opens a task of run r1, age seconds old. assignee and place are "" for none.
func (h *harness) task(id, assignee, place, state string, age int, schema string) {
	h.t.Helper()
	h.taskRun()
	if schema == "" {
		schema = `{"type":"object","properties":{"ok":{"type":"boolean","x-sb-widget":"confirm"}}}`
	}
	h.sql(`INSERT INTO tasks (id, run_id, title, schema, place, assignee, state, created_at, updated_at)
		VALUES ($1, 'r1', 'Q '||$1, $2::json, nullif($3, ''), nullif($4, ''), $5,
		now() - make_interval(secs => $6), now() - make_interval(secs => $6))`,
		id, schema, place, assignee, state, age)
}

func taskIDs(t *testing.T, a answer) []string {
	t.Helper()
	expectStatus(t, a, 200)
	out := []string{}
	for _, one := range a.body["tasks"].([]any) {
		out = append(out, one.(map[string]any)["id"].(string))
	}
	return out
}

func TestDeviceTasksListsOnlyTheOwnersOpenTasks(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t-mine", owner, "", "open", 10, "")
	h.task("t-anyone", "", "", "open", 20, "")
	h.task("t-other", "user:i#you", "", "open", 30, "")
	h.task("t-done", owner, "", "answered", 40, "")
	got := h.do("GET", "/api/v1/devices/tasks", d.token, "")
	expectIDs(t, taskIDs(t, got), "t-anyone", "t-mine")
	first := got.body["tasks"].([]any)[0].(map[string]any)
	expect(t, first["run_id"], any("r1"))
	expect(t, first["state"], any("open"))
	expect(t, first["native"], any(true))
	expect(t, first["fallback_url"], any("/station"))
}

// #9275: an entry the assistant parked on the owner is a task with no run, listed as a
// flow's is.
func TestDeviceTasksListsTheAssistantsEntries(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.sql(`INSERT INTO tasks (id, run_id, source, source_id, title, schema, assignee)
		VALUES ('t-entry', NULL, 'pending_input', 'approval:x', 'Approve?',
		'{"type":"object","properties":{"decision":{"type":"string","enum":["approve","deny"]}}}', $1)`, owner)
	got := h.do("GET", "/api/v1/devices/tasks", d.token, "")
	expectIDs(t, taskIDs(t, got), "t-entry")
	first := got.body["tasks"].([]any)[0].(map[string]any)
	expect(t, first["run_id"], nil)
	expect(t, first["source"], any("pending_input"))
	expect(t, first["native"], any(true))
}

func TestDeviceTasksFollowsThePlaces(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.sql(`UPDATE devices SET places = '{L-7}' WHERE id = $1::uuid`, d.id)
	h.task("t-here", "", "L-7", "open", 10, "")
	h.task("t-nowhere", "", "", "open", 20, "")
	h.task("t-there", "", "L-8", "open", 30, "")
	got := h.do("GET", "/api/v1/devices/tasks", d.token, "")
	expectIDs(t, taskIDs(t, got), "t-nowhere", "t-here")
	for _, one := range got.body["tasks"].([]any) {
		if task := one.(map[string]any); task["id"] == "t-here" {
			expect(t, task["fallback_url"], any("/station/L-7"))
		}
	}
	expectStatus(t, h.do("GET", "/api/v1/devices/task?id=t-there", d.token, ""), 404)
}

func TestDeviceTasksOffAnswers403(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t1", "", "", "open", 10, "")
	h.sql(`INSERT INTO settings (name, value) VALUES ('device_task_answers', 'false')`)
	for _, path := range []string{"/api/v1/devices/tasks", "/api/v1/devices/task?id=t1"} {
		got := h.do("GET", path, d.token, "")
		expectStatus(t, got, 403)
		expect(t, got.body["reason"], any("device_tasks_off"))
	}
	h.sql(`UPDATE settings SET value = 'true' WHERE name = 'device_task_answers'`)
	expectStatus(t, h.do("GET", "/api/v1/devices/tasks", d.token, ""), 200)
	h.sql(`UPDATE devices SET tasks_enabled = false WHERE id = $1::uuid`, d.id)
	got := h.do("GET", "/api/v1/devices/tasks", d.token, "")
	expectStatus(t, got, 403)
	expect(t, got.body["reason"], any("device_tasks_off"))
}

func TestDeviceTaskOfAnotherPersonIs404(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t-other", "user:i#you", "", "open", 10, "")
	h.task("t-closed", owner, "", "cancelled", 10, "")
	for _, id := range []string{"t-other", "t-closed", "nope"} {
		got := h.do("GET", "/api/v1/devices/task?id="+id, d.token, "")
		expectStatus(t, got, 404)
		expect(t, got.body["reason"], any("task_not_found"))
	}
	expectStatus(t, h.do("GET", "/api/v1/devices/task", d.token, ""), 404)
}

// taskRoutes are every device task route, with a query that names a task.
var taskRoutes = [][2]string{{"GET", "/api/v1/devices/tasks"}, {"GET", "/api/v1/devices/task?id=t1"},
	{"POST", "/api/v1/devices/task-answer?id=t1"}, {"POST", "/api/v1/devices/task-photo?id=t1"},
	{"POST", "/api/v1/devices/task-scan?id=t1&field=f"}, {"GET", "/api/v1/devices/task-image?id=t1&attachment=a"},
	{"GET", "/api/v1/devices/task-photos?id=t1&field=p"}, {"POST", "/api/v1/devices/task-labels?id=t1&block=0"}}

func TestARevokedDeviceGets401(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person(owner)
	d := h.pair(me)
	h.task("t1", "", "", "open", 10, "")
	expectStatus(t, h.do("DELETE", "/api/v1/devices/"+d.id, me, ""), 204)
	for _, req := range taskRoutes {
		got := h.do(req[0], req[1], d.token, "")
		expectStatus(t, got, 401)
		expect(t, got.body["reason"], any("device_unauthorized"))
	}
}

// #8522: the app draws the fields in the schema's order, so the schema goes out as stored.
func TestDeviceTaskKeepsItsSchemasPropertyOrder(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	schema := `{"type":"object","properties":{"name":{"type":"string"},"due":{"type":"string"},"base_colour":{"type":"string"}}}`
	h.task("t1", "", "", "open", 10, schema)
	for _, path := range []string{"/api/v1/devices/task?id=t1", "/api/v1/devices/tasks"} {
		got := h.do("GET", path, d.token, "")
		expectStatus(t, got, 200)
		if !strings.Contains(got.raw, `"schema":`+schema) {
			t.Fatalf("%s: the schema is not as stored: %s", path, got.raw)
		}
	}
}

func TestDeviceTaskHasItsContextView(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task("t1", "", "", "open", 10, "")
	var spool, place string
	ctx := context.Background()
	if err := h.pool.QueryRow(ctx, `INSERT INTO filament_materials (name) VALUES ('Test PLA') RETURNING id::text`).
		Scan(&place); err != nil {
		t.Fatal(err)
	}
	if err := h.pool.QueryRow(ctx, `INSERT INTO filament_spools (material_id, colour_name, rgba)
		VALUES ($1::uuid, 'Jade White', '#FFFFFFFF') RETURNING id::text`, place).Scan(&spool); err != nil {
		t.Fatal(err)
	}
	h.sql(`UPDATE tasks SET context = jsonb_build_array(jsonb_build_object('entity', 'spool:'||$1::text),
		jsonb_build_object('text', 'Hold it up'), jsonb_build_object('entity', 'order:o-1')) WHERE id = 't1'`, spool)
	got := h.do("GET", "/api/v1/devices/task?id=t1", d.token, "")
	expectStatus(t, got, 200)
	view := got.body["context_view"].([]any)
	if len(view) != 3 {
		t.Fatalf("context_view %v", view)
	}
	card := view[0].(map[string]any)
	expect(t, card["ref"], any("spool:"+spool))
	expect(t, card["kind"], any("spool"))
	expect(t, card["label"], any("spool "+spool))
	expect(t, card["code"], any("S-1"))
	expect(t, card["title"], any("Jade White"))
	expect(t, card["subtitle"], any("Test PLA"))
	expect(t, card["rgba"], any("#FFFFFFFF"))
	if view[1] != nil {
		t.Fatalf("a text block's view %v", view[1])
	}
	order := view[2].(map[string]any)
	expect(t, order["label"], any("order o-1"))
	if order["code"] != nil {
		t.Fatalf("an order's card %v", order)
	}
}

func TestNative(t *testing.T) {
	prop := func(p string) map[string]any {
		return map[string]any{"type": "object", "properties": map[string]any{"f": decodeJSON(t, p)}}
	}
	ui := "module.js"
	for _, c := range []struct {
		prop string
		want bool
	}{
		{`{"type":"string"}`, true},
		{`{"type":"string","format":"email"}`, true},
		{`{"type":"string","format":"date"}`, true},
		{`{"type":"string","format":"date-time"}`, true},
		{`{"type":"string","format":"uri"}`, false},
		{`{"type":"string","enum":["a","b"]}`, true},
		{`{"type":"boolean"}`, true},
		{`{"type":"number","minimum":0}`, true},
		{`{"type":"integer"}`, true},
		{`{"type":"array","items":{"type":"string"}}`, true},
		{`{"type":"array","items":{"type":"object"}}`, false},
		{`{"type":"object"}`, false},
		{`{"type":"boolean","x-sb-widget":"confirm"}`, true},
		{`{"type":"string","x-sb-widget":"scan","expects":{"kinds":["spool"]}}`, true},
		{`{"type":"string","x-sb-widget":"photo"}`, true},
		{`{"type":"number","x-sb-widget":"weight"}`, true},
		{`{"type":"string","x-sb-widget":"entity","kind":"spool"}`, true},
		{`{"type":"string","x-sb-widget":"entity","kind":"location"}`, true},
		{`{"type":"string","x-sb-widget":"entity","kind":"library_file"}`, false},
		{`{"type":"string","x-sb-widget":"file"}`, false},
		{`{"type":"string","x-sb-widget":"colour-wheel"}`, false},
	} {
		if got := Native(prop(c.prop), nil); got != c.want {
			t.Errorf("%s: native %v, want %v", c.prop, got, c.want)
		}
	}
	if Native(prop(`{"type":"string"}`), &ui) {
		t.Error("a task with a ui module is native")
	}
}
