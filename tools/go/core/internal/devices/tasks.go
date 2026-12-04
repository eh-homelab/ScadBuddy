package devices

// The phone's task routes (#8574, design docs/superpowers/specs/2026-11-28-native-task-screens-design.md
// §6.2): a paired device reads the open flow tasks its owner may answer. Tasks are Python's
// rows (backend/scadbuddy/tasks/store.py, table tasks); core reads them and writes none. An
// answer goes through Python's own answer route (assert.go). Nothing here logs a schema,
// a context or an answer.

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

// TaskAnswersSetting is the stored setting that lets paired devices read and answer tasks
// (backend/scadbuddy/library/settings_store.py device_task_answers). A missing row is on.
const TaskAnswersSetting = "device_task_answers"

// taskListMax is the most open tasks one read answers (api/tasks.py MAX_TASKS).
const taskListMax = 200

// DeviceTask is one task as the phone reads it: TaskQuestion's fields (tasks/models.py),
// whether the app draws it natively, and the web task screen's path for when it does not.
type DeviceTask struct {
	ID string `json:"id"`
	// RunID is nil for a task of an entry the assistant parked on a person (#9275).
	RunID  *string `json:"run_id"`
	Source string  `json:"source"`
	Title  string  `json:"title"`
	// Schema is the schema as core reads it. The phone gets SchemaText, the column's own
	// text, since the form draws its fields in the schema's order (#8522), which a map loses.
	Schema      map[string]any  `json:"-"`
	SchemaText  json.RawMessage `json:"schema"`
	Context     []any           `json:"context"`
	Place       *string         `json:"place"`
	UI          *string         `json:"ui"`
	Assignee    *string         `json:"assignee"`
	ExpiresAt   *crud.Time      `json:"expires_at"`
	State       string          `json:"state"`
	CreatedAt   crud.Time       `json:"created_at"`
	UpdatedAt   crud.Time       `json:"updated_at"`
	Native      bool            `json:"native"`
	FallbackURL string          `json:"fallback_url"`
}

// DeviceTaskView is GET /devices/task: the task and one view per context block, in order.
type DeviceTaskView struct {
	DeviceTask
	ContextView []*Card `json:"context_view"`
}

// Card is an entity context block as the phone draws it. Code, Title, Subtitle and RGBA are
// the row's when the kind is one a code names (spool, spool_type, item, item_kind,
// location) and the row is there; Label is the text the web block shows.
type Card struct {
	Ref      string  `json:"ref"`
	Kind     string  `json:"kind"`
	Label    string  `json:"label"`
	Code     *string `json:"code"`
	Title    *string `json:"title"`
	Subtitle *string `json:"subtitle"`
	RGBA     *string `json:"rgba"`
}

func tasksOff() error {
	return httpx.WithReason(http.StatusForbidden,
		"This device may not answer flow questions: Settings or the Devices page turned it off.", "device_tasks_off")
}

// answerer is the principal a device's owner answers as, the one prompt(assignee=…) and
// GET /tasks?assignee=me name: a device paired with auth off is the anonymous browser user's
// (core/authorship.py browser_principal).
func answerer(d Device) string {
	if d.Owner == "anonymous" {
		return "browser"
	}
	return d.Owner
}

// tasksAllowed says whether d may read and answer tasks now: the setting, then the device's
// own switch.
func (s *Store) tasksAllowed(ctx context.Context, d Device) (bool, error) {
	on, err := s.taskAnswersOn(ctx)
	return on && d.TasksEnabled, err
}

func (s *Store) taskAnswersOn(ctx context.Context) (bool, error) {
	var value []byte
	err := s.Pool.QueryRow(ctx, `SELECT value FROM settings WHERE name = $1`, TaskAnswersSetting).Scan(&value)
	if errors.Is(err, pgx.ErrNoRows) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return answersOn(value), nil
}

// answersOn is the setting's stored value as a switch: no value, or a value that is not true
// or false, is on.
func answersOn(value []byte) bool {
	var on *bool
	if json.Unmarshal(value, &on) != nil || on == nil {
		return true
	}
	return *on
}

// TasksVisible says whether the device's socket may follow the task topics now
// (realtime.DeviceTokens): the setting and the device's switch, and, for a task id, that the
// device follows that task in any state (forDevice: its owner's or nobody's, at one of its
// places). task "" asks for the setting and the switch only, in one read. An error is a failed
// read, and the answer is then false.
func (s *Store) TasksVisible(ctx context.Context, deviceID, task string) (bool, error) {
	if strings.Contains(task, ".") || len(task) > 64 {
		return false, nil
	}
	d, ok, err := s.taskDevice(ctx, deviceID)
	if err != nil || !ok || task == "" {
		return ok, err
	}
	var seen bool
	err = s.Pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM tasks WHERE id = $3 AND `+forDevice+`)`,
		answerer(d), devicePlaces(d), task).Scan(&seen)
	if err != nil {
		logFailed(ctx, "could not read whether a device follows a task", err)
		return false, err
	}
	return seen, nil
}

// TaskGone says whether the task has no row now (realtime.DeviceTokens): its run was deleted.
// An error is a failed read, and the answer is then false.
func (s *Store) TaskGone(ctx context.Context, task string) (bool, error) {
	var gone bool
	err := s.Pool.QueryRow(ctx, `SELECT NOT EXISTS (SELECT 1 FROM tasks WHERE id = $1)`, task).Scan(&gone)
	if err != nil {
		logFailed(ctx, "could not read whether a task is gone", err)
		return false, err
	}
	return gone, nil
}

// TasksFollowed is the ids of the open tasks the device follows now, at most as many as one
// list read answers (realtime.DeviceTokens). It is empty when the device may not read tasks.
// An error is a failed read.
func (s *Store) TasksFollowed(ctx context.Context, deviceID string) ([]string, error) {
	d, ok, err := s.taskDevice(ctx, deviceID)
	if err != nil || !ok {
		return nil, err
	}
	rows, err := s.Pool.Query(ctx, `SELECT id FROM tasks WHERE `+followed+` ORDER BY created_at, id LIMIT $3`,
		answerer(d), devicePlaces(d), taskListMax)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}

// taskDevice is the live device deviceID names, and whether it may read tasks now: the
// setting and the device's switch, in one read. No live device answers false. An error is a
// failed read; it is logged, and the answer is then false.
func (s *Store) taskDevice(ctx context.Context, deviceID string) (Device, bool, error) {
	var (
		d     Device
		value []byte
	)
	if !crud.IsUUID(deviceID) {
		return d, false, nil
	}
	err := s.Pool.QueryRow(ctx, `SELECT owner, tasks_enabled, places, (SELECT value FROM settings WHERE name = $2)
		FROM devices WHERE id = $1::uuid AND revoked_at IS NULL`, deviceID, TaskAnswersSetting).
		Scan(&d.Owner, &d.TasksEnabled, &d.Places, &value)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return d, false, nil
		}
		logFailed(ctx, "could not read whether a device follows tasks", err)
		return d, false, err
	}
	return d, d.TasksEnabled && answersOn(value), nil
}

// guardTasks refuses a device that may not read tasks.
func (s *Store) guardTasks(ctx context.Context, d Device) error {
	ok, err := s.tasksAllowed(ctx, d)
	if err != nil {
		return err
	}
	if !ok {
		return tasksOff()
	}
	return nil
}

const taskColumns = `id, run_id, source, title, schema, context, place, ui, assignee, expires_at, state, created_at, updated_at`

// followed is the SQL rule of the tasks d follows: open, for nobody or its owner, at no
// place or one of its places (none: every place). $1 is the owner, $2 the places.
const followed = `state = 'open' AND ` + forDevice

// forDevice is followed in any state: a task answered elsewhere meanwhile is still the
// device's to send an answer for, and Python's answer route then says 409 not-open.
const forDevice = `(assignee IS NULL OR assignee = $1)
	AND (place IS NULL OR cardinality($2::text[]) = 0 OR place = ANY($2::text[]))`

func scanTask(row pgx.Row) (DeviceTask, error) {
	var (
		t                DeviceTask
		schema, context_ []byte
		expires          *time.Time
		created, updated time.Time
	)
	err := row.Scan(&t.ID, &t.RunID, &t.Source, &t.Title, &schema, &context_, &t.Place, &t.UI, &t.Assignee, &expires,
		&t.State, &created, &updated)
	if err != nil {
		return t, err
	}
	if err := json.Unmarshal(schema, &t.Schema); err != nil {
		return t, err
	}
	t.SchemaText = schema
	if err := json.Unmarshal(context_, &t.Context); err != nil {
		return t, err
	}
	if t.Context == nil {
		t.Context = []any{}
	}
	t.ExpiresAt, t.CreatedAt, t.UpdatedAt = crud.TimeOf(expires), crud.Time(created), crud.Time(updated)
	t.Native = Native(t.Schema, t.UI)
	t.FallbackURL = "/station"
	if t.Place != nil {
		t.FallbackURL += "/" + url.PathEscape(*t.Place)
	}
	return t, nil
}

// devicePlaces is d's places, each also as tasks/models.py folds a location's code.
func devicePlaces(d Device) []string {
	out := []string{}
	for _, p := range d.Places {
		out = append(out, p)
		if f := bus.FoldedPlace(p); f != p {
			out = append(out, f)
		}
	}
	return out
}

// tasks is GET /api/v1/devices/tasks: the open tasks d follows, the oldest first.
func (s *Store) tasks(r *http.Request, d Device) (any, error) {
	ctx := r.Context()
	if err := s.guardTasks(ctx, d); err != nil {
		return nil, err
	}
	rows, err := s.Pool.Query(ctx, `SELECT `+taskColumns+` FROM tasks WHERE `+followed+`
		ORDER BY created_at, id LIMIT $3`, answerer(d), devicePlaces(d), taskListMax)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DeviceTask{}
	for rows.Next() {
		t, err := scanTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return map[string]any{"tasks": out}, nil
}

// followedTask is the task id names when d follows it, else a 404 as for a task that is not
// there.
func (s *Store) followedTask(ctx context.Context, d Device, id string) (DeviceTask, error) {
	return s.taskFor(ctx, d, id, followed)
}

// taskFor is the task id names when it matches rule for d, else a 404.
func (s *Store) taskFor(ctx context.Context, d Device, id, rule string) (DeviceTask, error) {
	if err := s.guardTasks(ctx, d); err != nil {
		return DeviceTask{}, err
	}
	// A "." would break the device assertion's fields (assert.go): no prompt's call id has one.
	if id == "" || len(id) > 64 || strings.Contains(id, ".") {
		return DeviceTask{}, notFound("task")
	}
	t, err := scanTask(s.Pool.QueryRow(ctx, `SELECT `+taskColumns+` FROM tasks WHERE id = $3 AND `+rule,
		answerer(d), devicePlaces(d), id))
	if errors.Is(err, pgx.ErrNoRows) {
		return DeviceTask{}, notFound("task")
	}
	return t, err
}

// task is GET /api/v1/devices/task?id=: one task d follows, with its context's view.
func (s *Store) task(r *http.Request, d Device) (any, error) {
	ctx := r.Context()
	t, err := s.followedTask(ctx, d, r.URL.Query().Get("id"))
	if err != nil {
		return nil, err
	}
	view := DeviceTaskView{DeviceTask: t, ContextView: make([]*Card, len(t.Context))}
	for i, block := range t.Context {
		if view.ContextView[i], err = s.card(ctx, block); err != nil {
			return nil, err
		}
	}
	return view, nil
}

// cardSQL reads a coded row's card by id: its code, title, subtitle and colour. The SQL is
// fixed per kind; only the id comes from the task.
var cardSQL = map[string]string{
	"spool": `SELECT 'S-' || s.number, coalesce(s.colour_name, t.colour_name), m.name, coalesce(s.rgba, t.rgba)
		FROM filament_spools s LEFT JOIN filament_spool_types t ON t.id = s.type_id
		LEFT JOIN filament_materials m ON m.id = coalesce(s.material_id, t.material_id) WHERE s.id = $1::uuid`,
	"spool_type": `SELECT 'T-' || t.number, concat_ws(' ', t.code, t.colour_name), m.name, t.rgba
		FROM filament_spool_types t LEFT JOIN filament_materials m ON m.id = t.material_id WHERE t.id = $1::uuid`,
	"location":  `SELECT 'L-' || number, name, identifier, NULL::text FROM filament_locations WHERE id = $1::uuid`,
	"item":      `SELECT 'I-' || number, name, manufacturer, NULL::text FROM items WHERE id = $1::uuid`,
	"item_kind": `SELECT 'K-' || number, name, NULL::text, NULL::text FROM item_kinds WHERE id = $1`,
}

// card is a context block's view: a card for an entity block, nil for any other.
func (s *Store) card(ctx context.Context, block any) (*Card, error) {
	m, ok := block.(map[string]any)
	if !ok || len(m) != 1 {
		return nil, nil
	}
	ref, ok := m["entity"].(string)
	if !ok {
		return nil, nil
	}
	kind, id, found := strings.Cut(ref, ":")
	if !found || kind == "" || id == "" {
		return nil, nil
	}
	c := &Card{Ref: ref, Kind: kind, Label: strings.ReplaceAll(kind, "_", " ") + " " + id}
	query, ok := cardSQL[kind]
	if !ok || (kind != "item_kind" && !crud.IsUUID(id)) {
		return c, nil
	}
	err := s.Pool.QueryRow(ctx, query, id).Scan(&c.Code, &c.Title, &c.Subtitle, &c.RGBA)
	if errors.Is(err, pgx.ErrNoRows) {
		return c, nil
	}
	return c, err
}

// nativeWidgets are the x-sb-widget values the app draws (spec §6.4).
var nativeWidgets = map[string]bool{"confirm": true, "scan": true, "photo": true, "weight": true}

// nativeFormats are the string formats the app has a keyboard or picker for.
var nativeFormats = map[string]bool{"email": true, "date": true, "date-time": true}

var scalarTypes = map[string]bool{"string": true, "number": true, "integer": true, "boolean": true}

// Native says whether the app draws a task of this schema and ui itself (spec §6.4): no ui
// module, and every property one the table names. Any other opens the web task screen.
func Native(schema map[string]any, ui *string) bool {
	if ui != nil && *ui != "" {
		return false
	}
	props, _ := schema["properties"].(map[string]any)
	for _, raw := range props {
		prop, ok := raw.(map[string]any)
		if !ok || !nativeProperty(prop) {
			return false
		}
	}
	return true
}

func nativeProperty(prop map[string]any) bool {
	if raw, ok := prop["x-sb-widget"]; ok {
		widget, _ := raw.(string)
		if widget == "entity" {
			kind, _ := prop["kind"].(string)
			return kind == "spool" || kind == "location"
		}
		return nativeWidgets[widget]
	}
	typ, _ := prop["type"].(string)
	switch typ {
	case "string":
		format, has := prop["format"]
		if !has {
			return true
		}
		f, _ := format.(string)
		return nativeFormats[f]
	case "boolean", "number", "integer":
		return true
	case "array":
		items, _ := prop["items"].(map[string]any)
		itemType, _ := items["type"].(string)
		return scalarTypes[itemType]
	}
	return false
}
