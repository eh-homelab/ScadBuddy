package pendingtasks

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
)

func TestMain(m *testing.M) { testdb.Main(m) }

const base = "/api/v1/internal/crud/agent"

type api struct {
	t     *testing.T
	pool  *pgxpool.Pool
	url   string
	token string
}

func newAPI(t *testing.T) *api {
	t.Helper()
	pool := testdb.New(t)
	router := &crud.Router{Resolver: &auth.Resolver{Pool: pool}, Next: http.NotFoundHandler()}
	router.Add("agent", Areas(pool, nil)[Area]...)
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	a := &api{t: t, pool: pool, url: server.URL}
	id, secret := make([]byte, 8), make([]byte, 32)
	_, _ = rand.Read(id)
	_, _ = rand.Read(secret)
	a.token = "sbsvc_" + hex.EncodeToString(id) + "." + base64.RawURLEncoding.EncodeToString(secret)
	hash := sha256.Sum256([]byte(a.token))
	a.exec(`INSERT INTO service_credentials (id, caller, scopes, secret_hash, expires_at, proof)
		VALUES ($1, 'agent', '{api,crud.agent}', $2, now() + interval '15 minutes', 'inprocess')`,
		hex.EncodeToString(id), hash[:])
	return a
}

func (a *api) exec(query string, args ...any) {
	a.t.Helper()
	if _, err := a.pool.Exec(context.Background(), query, args...); err != nil {
		a.t.Fatal(err)
	}
}

func (a *api) one(query string, args ...any) string {
	a.t.Helper()
	var out string
	if err := a.pool.QueryRow(context.Background(), query, args...).Scan(&out); err != nil {
		a.t.Fatal(err)
	}
	return out
}

type reply struct {
	status int
	body   map[string]any
}

func (a *api) call(method, path string, body any) reply {
	a.t.Helper()
	var reader io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = strings.NewReader(string(raw))
	}
	req, _ := http.NewRequest(method, a.url+base+path, reader)
	req.Header.Set("Authorization", "Bearer "+a.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		a.t.Fatal(err)
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(res.Body)
	out := reply{status: res.StatusCode}
	_ = json.Unmarshal(raw, &out.body)
	return out
}

// fence is the read_after a pass sends: the read_at of the answers read it starts with.
func (a *api) fence() string {
	a.t.Helper()
	got := a.call("GET", "/pending-tasks/answers", nil)
	at, ok := got.body["read_at"].(string)
	if got.status != 200 || !ok {
		a.t.Fatalf("no read_at: %d %v", got.status, got.body)
	}
	return at
}

var approval = map[string]any{
	"request_id": "durable:0b0e7f4e-0f43-4e4b-9b1a-2d6c1c3c6d10:run-1:toolu_1",
	"title":      "Approve print_output?",
	"schema": map[string]any{"type": "object", "required": []string{"decision"},
		"properties": map[string]any{"decision": map[string]any{"type": "string", "enum": []string{"approve", "deny"}}}},
	"context":    []any{map[string]any{"text": "print_output plate 1"}},
	"assignee":   "browser",
	"expires_at": "2099-01-01T00:00:00Z",
	"input_hash": strings.Repeat("ab", 32),
}

func TestTheTaskIdIsAUuidOfTheRequestId(t *testing.T) {
	id := TaskID("approval:7c1f")
	if !regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`).MatchString(id) {
		t.Fatalf("not a version 8 UUID: %s", id)
	}
	if TaskID("approval:7c1f") != id || TaskID("approval:7c1e") == id {
		t.Fatal("the id must be the request id's, and only its")
	}
}

func TestASyncOpensEachEntryOnceAndClosesTheGoneOnes(t *testing.T) {
	a := newAPI(t)
	id := TaskID(approval["request_id"].(string))
	got := a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": a.fence()})
	if got.status != 200 || len(got.body["opened"].([]any)) != 1 {
		t.Fatalf("%d %v", got.status, got.body)
	}
	if a.one(`SELECT concat_ws(',', source, state, assignee, (run_id IS NULL)::text, (input_hash IS NOT NULL)::text) FROM tasks WHERE id = $1`, id) !=
		"pending_input,open,browser,true,true" {
		t.Fatal("the task is not the entry's")
	}
	// The same list again opens nothing.
	got = a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": a.fence()})
	if len(got.body["opened"].([]any)) != 0 || len(got.body["closed"].([]any)) != 0 {
		t.Fatalf("%v", got.body)
	}
	// A list that is not whole closes nothing.
	got = a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{}, "complete": false})
	if a.one(`SELECT state FROM tasks WHERE id = $1`, id) != "open" {
		t.Fatal("a partial list closed a task")
	}
	got = a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{}, "complete": true, "read_after": a.fence()})
	if got.status != 200 || a.one(`SELECT state FROM tasks WHERE id = $1`, id) != "cancelled" {
		t.Fatalf("the gone entry's task stays open: %v", got.body)
	}
	if a.one(`SELECT count(*)::text FROM events WHERE kind = 'task.changed' AND payload->>'task_id' = $1
		AND payload->'run_id' = 'null'::jsonb`, id) != "2" {
		t.Fatal("each move publishes task.changed with no run")
	}
	// A closed task is never opened again by a stale list.
	a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": a.fence()})
	if a.one(`SELECT state FROM tasks WHERE id = $1`, id) != "cancelled" {
		t.Fatal("a stale list opened a closed task again")
	}
}

// #8522: the form draws the fields in the schema's order, so the task keeps the text sent.
func TestATaskKeepsItsSchemasPropertyOrder(t *testing.T) {
	a := newAPI(t)
	entry := map[string]any{}
	for k, v := range approval {
		entry[k] = v
	}
	schema := `{"type":"object","properties":{"name":{"type":"string"},"due":{"type":"string"},"base_colour":{"type":"string"}}}`
	entry["schema"] = json.RawMessage(schema)
	got := a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{entry}, "complete": true, "read_after": a.fence()})
	if got.status != 200 {
		t.Fatalf("%d %v", got.status, got.body)
	}
	if stored := a.one(`SELECT schema::text FROM tasks WHERE id = $1`, TaskID(approval["request_id"].(string))); stored != schema {
		t.Fatalf("the schema's text changed: %s", stored)
	}
}

func TestAStaleListNeverClosesATaskOpenedAfterIt(t *testing.T) {
	a := newAPI(t)
	id := TaskID(approval["request_id"].(string))
	// Replica A reads its list before the entry opens.
	stale := a.fence()
	// Replica B reads after, and opens the entry's task.
	a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": a.fence()})
	// A's list, without the entry, arrives last.
	got := a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{}, "complete": true, "read_after": stale})
	if got.status != 200 || len(got.body["closed"].([]any)) != 0 || a.one(`SELECT state FROM tasks WHERE id = $1`, id) != "open" {
		t.Fatalf("a list read before the task opened closed it: %v", got.body)
	}
	// A complete list needs its fence.
	if got := a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{}, "complete": true}); got.status != 422 {
		t.Fatalf("a complete list with no read_after: %d", got.status)
	}
	// A list read after it opened closes it.
	a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{}, "complete": true, "read_after": a.fence()})
	if a.one(`SELECT state FROM tasks WHERE id = $1`, id) != "cancelled" {
		t.Fatal("a list read after the task opened did not close it")
	}
}

func TestAnAnswerIsHandedOverOnce(t *testing.T) {
	a := newAPI(t)
	id := TaskID(approval["request_id"].(string))
	a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": a.fence()})
	if got := a.call("GET", "/pending-tasks/answers", nil); len(got.body["answers"].([]any)) != 0 {
		t.Fatalf("an open task has no answer: %v", got.body)
	}
	a.exec(`UPDATE tasks SET state = 'answered', answer = '{"decision":"approve"}', answered_by = 'browser',
		responder = 'browser' WHERE id = $1`, id)
	got := a.call("GET", "/pending-tasks/answers", nil)
	answers := got.body["answers"].([]any)
	if len(answers) != 1 {
		t.Fatalf("%v", got.body)
	}
	one := answers[0].(map[string]any)
	if one["request_id"] != approval["request_id"] || one["responder"] != "browser" ||
		one["input_hash"] != approval["input_hash"] || one["answer"].(map[string]any)["decision"] != "approve" {
		t.Fatalf("%v", one)
	}
	got = a.call("POST", "/pending-tasks/relayed", map[string]any{"task_id": id, "taken": true})
	if got.status != 200 || got.body["state"] != "answered" {
		t.Fatalf("%d %v", got.status, got.body)
	}
	if got := a.call("GET", "/pending-tasks/answers", nil); len(got.body["answers"].([]any)) != 0 {
		t.Fatal("a relayed answer is handed over again")
	}
	// Sent again: the state as it stands.
	if got := a.call("POST", "/pending-tasks/relayed", map[string]any{"task_id": id, "taken": false}); got.body["state"] != "answered" {
		t.Fatalf("%v", got.body)
	}
	missing := a.call("POST", "/pending-tasks/relayed", map[string]any{"task_id": TaskID("nothing"), "taken": true})
	if missing.status != 404 {
		t.Fatalf("%d", missing.status)
	}
}

func TestARefusedAnswerCancelsTheTask(t *testing.T) {
	a := newAPI(t)
	id := TaskID(approval["request_id"].(string))
	a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": a.fence()})
	a.exec(`UPDATE tasks SET state = 'answered', answer = '{"decision":"deny"}', answered_by = 'browser',
		responder = 'browser' WHERE id = $1`, id)
	got := a.call("POST", "/pending-tasks/relayed", map[string]any{"task_id": id, "taken": false})
	if got.status != 200 || got.body["state"] != "cancelled" {
		t.Fatalf("%d %v", got.status, got.body)
	}
	if a.one(`SELECT (answer IS NULL AND relayed_at IS NOT NULL)::text FROM tasks WHERE id = $1`, id) != "true" {
		t.Fatal("a refused answer stays on the task")
	}
}

func TestARefusedAnswersTaskOpensAgainWhileItsEntryWaits(t *testing.T) {
	a := newAPI(t)
	id := TaskID(approval["request_id"].(string))
	a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": a.fence()})
	a.exec(`UPDATE tasks SET state = 'answered', answer = '{"decision":"deny"}', answered_by = 'browser',
		responder = 'browser' WHERE id = $1`, id)
	before := a.fence()
	a.call("POST", "/pending-tasks/relayed", map[string]any{"task_id": id, "taken": false})
	// A list read before the refusal leaves it cancelled.
	a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": before})
	if a.one(`SELECT state FROM tasks WHERE id = $1`, id) != "cancelled" {
		t.Fatal("a list read before the refusal opened the task again")
	}
	// A list read after it, still naming the entry, opens it again with no answer.
	got := a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": a.fence()})
	if len(got.body["opened"].([]any)) != 1 || a.one(`SELECT concat_ws(',', state, (answer IS NULL AND responder IS NULL
		AND relayed_at IS NULL)::text) FROM tasks WHERE id = $1`, id) != "open,true" {
		t.Fatalf("the refused answer's task did not open again: %v", got.body)
	}
	// A list without the entry closes it as before.
	a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{}, "complete": true, "read_after": a.fence()})
	if a.one(`SELECT state FROM tasks WHERE id = $1`, id) != "cancelled" {
		t.Fatal("the reopened task stayed open after its entry ended")
	}
}

// An answer given on the phone while the panel answered the entry: the agent's respond is a
// 409, so it sends ended. The entry can still be in the next list (its row has not gone yet),
// and that list must not open the task again, or the phone is notified once more.
func TestAnAnswerToAnEndedEntryNeverOpensItsTaskAgain(t *testing.T) {
	a := newAPI(t)
	id := TaskID(approval["request_id"].(string))
	a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": a.fence()})
	a.exec(`UPDATE tasks SET state = 'answered', answer = '{"decision":"approve"}', answered_by = 'browser',
		responder = 'browser' WHERE id = $1`, id)
	got := a.call("POST", "/pending-tasks/relayed", map[string]any{"task_id": id, "taken": false, "ended": true})
	if got.status != 200 || got.body["state"] != "cancelled" {
		t.Fatalf("%d %v", got.status, got.body)
	}
	if a.one(`SELECT (answer IS NULL AND relayed_at IS NULL)::text FROM tasks WHERE id = $1`, id) != "true" {
		t.Fatal("an ended entry's answer stays on the task")
	}
	if got := a.call("GET", "/pending-tasks/answers", nil); len(got.body["answers"].([]any)) != 0 {
		t.Fatal("an ended entry's answer is handed over again")
	}
	got = a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{approval}, "complete": true, "read_after": a.fence()})
	if len(got.body["opened"].([]any)) != 0 || a.one(`SELECT state FROM tasks WHERE id = $1`, id) != "cancelled" {
		t.Fatalf("a list that still names an ended entry opened its task again: %v", got.body)
	}
	// Sent again: the state as it stands.
	if got := a.call("POST", "/pending-tasks/relayed", map[string]any{"task_id": id, "taken": false, "ended": true}); got.body["state"] != "cancelled" {
		t.Fatalf("%v", got.body)
	}
	// Taken and ended at once is no outcome.
	if got := a.call("POST", "/pending-tasks/relayed", map[string]any{"task_id": id, "taken": true, "ended": true}); got.status != 422 {
		t.Fatalf("%d %v", got.status, got.body)
	}
}

func TestABadSyncIsRefused(t *testing.T) {
	a := newAPI(t)
	bad := map[string]any{}
	for k, v := range approval {
		bad[k] = v
	}
	bad["input_hash"] = "nope"
	if got := a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{bad}, "complete": true, "read_after": a.fence()}); got.status != 422 {
		t.Fatalf("%d", got.status)
	}
	// #9810, #9922: what Python's TaskOpen refuses as unstorable, sent as escapes that
	// encoding/json would read as U+FFFD or keep as NUL.
	for _, c := range []struct{ field, raw string }{
		{"schema", `{"type":"object","title":"a\u0000b"}`},
		{"schema", `{"type":"object","properties":{"a\u0000":{}}}`},
		{"schema", `{"type":"object","title":"\ud800"}`},
		{"schema", `{"type":"object","properties":{"\udc00":{}}}`},
		{"schema", `{"type":"object","default":1e400}`},
		{"title", `"a\ud800"`},
		{"title", `"a\u0000"`},
		{"context", `[{"text":"\udfff"}]`},
		{"assignee", `"b\ud800"`},
	} {
		bad = map[string]any{}
		for k, v := range approval {
			bad[k] = v
		}
		bad[c.field] = json.RawMessage(c.raw)
		got := a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{bad}, "complete": true, "read_after": a.fence()})
		if got.status != 422 {
			t.Fatalf("%s %s: %d", c.field, c.raw, got.status)
		}
	}
	if got := a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{}}); got.status != 422 {
		t.Fatalf("%d", got.status)
	}
	if a.one(`SELECT count(*)::text FROM tasks`) != "0" {
		t.Fatal("a refused sync wrote")
	}
}

// TestASurrogatePairIsStored sends U+1F600 as UTF-8 and as an escaped surrogate pair, which
// jsonv.Unstorable takes while it refuses a lone surrogate: each is stored as the character.
func TestASurrogatePairIsStored(t *testing.T) {
	a := newAPI(t)
	for i, char := range []string{"😀", `\` + `ud83d` + `\` + `ude00`} {
		task := map[string]any{}
		for k, v := range approval {
			task[k] = v
		}
		task["request_id"] = fmt.Sprintf("%s-%d", approval["request_id"], i)
		task["schema"] = json.RawMessage(`{"type":"object","title":"` + char + `"}`)
		task["title"] = json.RawMessage(`"` + char + `"`)
		got := a.call("POST", "/pending-tasks/sync", map[string]any{"tasks": []any{task}, "read_after": a.fence(), "complete": false})
		if got.status != 200 || len(got.body["opened"].([]any)) != 1 {
			t.Fatalf("%s: %d %v", char, got.status, got.body)
		}
		id := TaskID(task["request_id"].(string))
		if a.one(`SELECT title FROM tasks WHERE id = $1`, id) != "\U0001f600" ||
			a.one(`SELECT schema->>'title' FROM tasks WHERE id = $1`, id) != "\U0001f600" {
			t.Fatalf("%s: the pair was not stored as its character", char)
		}
	}
}

// TestAnAssigneeHasOneIssue holds the assignee to Python's TaskOpen, which checks its length
// and pattern before `_can_be_stored` and stops at the first problem.
func TestAnAssigneeHasOneIssue(t *testing.T) {
	pattern := "String should match pattern '^[^\\x00-\\x1f\\x7f-\\x9f]+$'"
	for _, c := range []struct{ raw, msg string }{
		{`"\u0000"`, pattern},
		{`"a\u0000b"`, pattern},
		{`"a\u0085"`, pattern},
		{`"b\ud800"`, "Value error, holds a character that cannot be stored"},
		{`"` + strings.Repeat("x", principalMax) + `\u0000"`, "String should have at most 200 characters"},
	} {
		task := map[string]any{}
		for k, v := range approval {
			task[k] = v
		}
		task["assignee"] = json.RawMessage(c.raw)
		raw, _ := json.Marshal(map[string]any{"tasks": []any{task}, "complete": false})
		r := httptest.NewRequest("POST", "/", strings.NewReader(string(raw)))
		_, err := (&Tasks{}).sync(r, crud.Params{})
		var problem *httpx.Problem
		if !errors.As(err, &problem) || problem.Status != 422 {
			t.Fatalf("%s: %v", c.raw, err)
		}
		issues := problem.Extensions[0].Value.([]httpx.Issue)
		if len(issues) != 1 || strings.Join(issues[0].Loc, ".") != "body.tasks.0.assignee" || issues[0].Msg != c.msg {
			t.Fatalf("%s: %+v", c.raw, issues)
		}
	}
}
