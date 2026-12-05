// Package pendingtasks is the agent's area pending-tasks (#9275): the tasks of the entries the
// assistant parks on a person (an approval, a question, an attention request), so the Tasks
// page and the phone list them. The agent has no SQL client: it sends the open entries' forms
// here, and takes back the answers people gave, which it gives to each entry through its one
// respond path (agent/src/routes/pendingInput.ts `respond`). Python's answer route keeps an
// answer on the task (backend/scadbuddy/api/tasks.py `_answer_pending`). Nothing here logs a
// schema, a context or an answer.
package pendingtasks

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/seal"
)

// Area is the area's name in SCADBUDDY_CORE_AREAS's agent areas.
const Area = "pending-tasks"

const (
	// tasksMax is the most entries one sync names: the pending-input read's 500 and the
	// approvals list's 500.
	tasksMax = 1000
	// requestIDMax is the gate's REQUEST_ID_MAX.
	requestIDMax = 2048
	// titleMax is tasks/models.py TASK_TITLE_MAX.
	titleMax = 500
	// principalMax is tasks/models.py MAX_BY_CHARS.
	principalMax = 200
	// jsonMax is tasks/models.py MAX_JSON_BYTES, for a schema and a context each.
	jsonMax = 16 * 1024
	// answersMax is the most answers one read hands over.
	answersMax = 100
	bodyMax    = 8 * 1024 * 1024
	// syncLock serialises syncs. The fence (read_after) is what keeps an older list from
	// closing a task a newer list opened: syncs from two replicas can arrive in either order.
	syncLock = int64(0x5343_5054_4153_4b53)
)

var (
	inputHash = regexp.MustCompile(`^[0-9a-f]{64}$`)
	// principal is TaskFields.assignee's pattern (core/events.py TASK_PLACE_CHAR): no control
	// character.
	principal = regexp.MustCompile(`^[^\x00-\x1f\x7f-\x9f]+$`)
)

// TaskID is the task id of an entry: a UUID made from the request id's SHA-256 (version 8),
// so every sync and every replica names the same row, and the task routes, which take a
// UUID, reach it.
func TaskID(requestID string) string {
	sum := sha256.Sum256([]byte("pending_input:" + requestID))
	b := sum[:16]
	b[6] = b[6]&0x0f | 0x80
	b[8] = b[8]&0x3f | 0x80
	h := hex.EncodeToString(b)
	return h[0:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:32]
}

// Tasks is the area's routes.
type Tasks struct{ Pool *pgxpool.Pool }

// Areas are the package's routes by area name.
func Areas(pool *pgxpool.Pool, _ *seal.Keys) map[string][]crud.Route {
	t := &Tasks{Pool: pool}
	return map[string][]crud.Route{Area: {
		{Method: "POST", Path: "/pending-tasks/sync", Handle: t.sync, MaxBody: bodyMax},
		{Method: "GET", Path: "/pending-tasks/answers", Handle: t.answers},
		{Method: "POST", Path: "/pending-tasks/relayed", Handle: t.relayed, MaxBody: 64 * 1024},
	}}
}

type opened struct {
	requestID, title, schema, context string
	assignee, expires, hash           *string
}

// moved is a task whose state a write changed, for its task.changed event.
type moved struct {
	id, state string
	place     *string
}

func (t *Tasks) announce(ctx context.Context, rows []moved) {
	for _, m := range rows {
		var place any
		if m.place != nil {
			place = *m.place
		}
		bus.Publish(ctx, t.Pool, "task.changed", httpx.Field{Key: "task_id", Value: m.id},
			httpx.Field{Key: "run_id", Value: nil}, httpx.Field{Key: "state", Value: m.state},
			httpx.Field{Key: "place", Value: place})
	}
}

// sync is POST /pending-tasks/sync: {tasks: [{request_id, title, schema, context, assignee,
// expires_at, input_hash}], complete, read_after}. Each entry's task is opened once: an entry
// whose task is there is left as it is, so a sync never opens again what was answered or
// closed, with one exception: a task whose answer the entry refused (not ended) before the list was read
// opens again while the list still names its entry. With complete, every open task of an entry not named is closed (expired
// when its expires_at has passed, else cancelled), but only a task opened before read_after:
// the database time `answers` gave before the agent read its list, so a list never closes a
// task opened after it was read. A list the agent could not read whole is not complete, and
// closes nothing.
func (t *Tasks) sync(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "tasks", "complete", "read_after")
	if err != nil {
		return nil, err
	}
	items := b.Objects("tasks", false, tasksMax,
		"request_id", "title", "schema", "context", "assignee", "expires_at", "input_hash")
	complete := b.RequiredBool("complete")
	// A complete list closes tasks, so it must say when it was read.
	readAfter := b.Datetime("read_after", !complete)
	var asked []opened
	for _, n := range items {
		o := opened{
			requestID: n.Text("request_id", 1, requestIDMax),
			title:     n.Text("title", 1, titleMax),
			schema:    string(n.RawObject("schema")),
			assignee:  n.OptText("assignee", 1, principalMax, principal),
			expires:   n.Datetime("expires_at", true),
			hash:      n.OptText("input_hash", 64, 64, inputHash),
		}
		ctx := n.List("context", true, 100)
		if ctx == nil {
			o.context = "[]"
		} else if raw, err := json.Marshal(ctx); err == nil {
			o.context = string(raw)
		}
		// What Python's TaskOpen refuses as unstorable (tasks/models.py `_can_be_stored`, and
		// tasks/schema.py prompt_schema_problems for the schema), read from the text as sent,
		// and only from a value that passed its type and size checks.
		unstorable := func(field string, text []byte) {
			if problem := jsonv.Unstorable(text); problem != "" {
				n.Fail([]string{field}, problem)
			}
		}
		if raw, ok := n.Raw("title"); ok && o.title != "" && jsonv.Chars(o.title) <= titleMax {
			unstorable("title", raw)
		}
		// Pydantic checks the assignee's length and pattern before `_can_be_stored`, and stops
		// at the first problem: one issue for the field.
		if raw, ok := n.Raw("assignee"); ok && o.assignee != nil &&
			jsonv.Chars(*o.assignee) <= principalMax && principal.MatchString(*o.assignee) {
			unstorable("assignee", raw)
		}
		if len(o.schema) > jsonMax {
			n.Fail([]string{"schema"}, "the schema is more than 16384 bytes of JSON")
		} else if problem := jsonv.Unstorable([]byte(o.schema)); problem != "" {
			n.Fail([]string{"schema"}, "the schema "+problem)
		}
		if len(o.context) > jsonMax {
			n.Fail([]string{"context"}, "the context is more than 16384 bytes of JSON")
		} else {
			// The items as sent, compacted: their escapes are kept.
			unstorable("context", []byte(o.context))
		}
		n.Done()
		asked = append(asked, o)
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var changed []moved
	names := make([]string, 0, len(asked))
	err = pgx.BeginFunc(ctx, t.Pool, func(tx pgx.Tx) error {
		changed = nil
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, syncLock); err != nil {
			return err
		}
		for _, o := range asked {
			names = append(names, o.requestID)
			var m moved
			err := tx.QueryRow(ctx, `INSERT INTO tasks (id, run_id, source, source_id, title, schema,
				context, assignee, expires_at, input_hash)
				VALUES ($1, NULL, 'pending_input', $2, $3, $4::json, $5::jsonb, $6, $7::timestamptz, $8)
				ON CONFLICT DO NOTHING RETURNING id, state, place`,
				TaskID(o.requestID), o.requestID, o.title, o.schema, o.context, o.assignee, o.expires,
				o.hash).Scan(&m.id, &m.state, &m.place)
			if err == nil {
				changed = append(changed, m)
				continue
			} else if err != pgx.ErrNoRows {
				return err
			}
			if readAfter == nil {
				continue
			}
			// An answer the entry refused (relayed, cancelled) before this list was read, while
			// the list still names the entry: it waits on a person again, so its task opens again
			// with no answer.
			err = tx.QueryRow(ctx, `UPDATE tasks SET state = 'open', answer = NULL, answered_by = NULL,
				responder = NULL, relayed_at = NULL, updated_at = now()
				WHERE id = $1 AND source = 'pending_input' AND state = 'cancelled'
				AND relayed_at IS NOT NULL AND updated_at < $2::timestamptz
				AND (expires_at IS NULL OR expires_at > now())
				RETURNING id, state, place`, TaskID(o.requestID), readAfter).Scan(&m.id, &m.state, &m.place)
			if err == nil {
				changed = append(changed, m)
			} else if err != pgx.ErrNoRows {
				return err
			}
		}
		if !complete {
			return nil
		}
		rows, err := tx.Query(ctx, `UPDATE tasks SET updated_at = now(),
			state = CASE WHEN expires_at <= now() THEN 'expired' ELSE 'cancelled' END
			WHERE source = 'pending_input' AND state = 'open' AND source_id <> ALL($1::text[])
			AND created_at < $2::timestamptz
			RETURNING id, state, place`, names, readAfter)
		if err != nil {
			return err
		}
		closed, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (moved, error) {
			var m moved
			return m, row.Scan(&m.id, &m.state, &m.place)
		})
		changed = append(changed, closed...)
		return err
	})
	if err != nil {
		return nil, err
	}
	t.announce(ctx, changed)
	out := struct {
		Opened []string `json:"opened"`
		Closed []string `json:"closed"`
	}{Opened: []string{}, Closed: []string{}}
	for _, m := range changed {
		if m.state == "open" {
			out.Opened = append(out.Opened, m.id)
		} else {
			out.Closed = append(out.Closed, m.id)
		}
	}
	return out, nil
}

type answer struct {
	TaskID    string  `json:"task_id"`
	RequestID string  `json:"request_id"`
	Answer    any     `json:"answer"`
	Schema    any     `json:"schema"`
	Responder string  `json:"responder"`
	InputHash *string `json:"input_hash"`
}

// answers is GET /pending-tasks/answers: the answers people gave that the agent has not
// taken yet, the oldest first, each with the schema it answers (whose titles name the
// entry's questions), and read_at, the database time before they were read, which the
// agent's next sync sends as its read_after.
func (t *Tasks) answers(r *http.Request, _ crud.Params) (any, error) {
	var readAt time.Time
	if err := t.Pool.QueryRow(r.Context(), `SELECT now()`).Scan(&readAt); err != nil {
		return nil, err
	}
	rows, err := t.Pool.Query(r.Context(), `SELECT id, source_id, answer::text, schema::text, responder, input_hash
		FROM tasks WHERE source = 'pending_input' AND state = 'answered' AND relayed_at IS NULL
		AND responder IS NOT NULL ORDER BY updated_at, id LIMIT $1`, answersMax)
	if err != nil {
		return nil, err
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (answer, error) {
		var a answer
		var text, schema string
		if err := row.Scan(&a.TaskID, &a.RequestID, &text, &schema, &a.Responder, &a.InputHash); err != nil {
			return a, err
		}
		if err := json.Unmarshal([]byte(schema), &a.Schema); err != nil {
			return a, err
		}
		return a, json.Unmarshal([]byte(text), &a.Answer)
	})
	if err != nil {
		return nil, err
	}
	if out == nil {
		out = []answer{}
	}
	return struct {
		Answers []answer `json:"answers"`
		ReadAt  string   `json:"read_at"`
	}{out, readAt.UTC().Format(time.RFC3339Nano)}, nil
}

// relayed is POST /pending-tasks/relayed: {task_id, taken, ended}. The agent gave the task's
// answer to its entry: taken, the task stays answered; refused, the task is cancelled with no
// answer, and a later sync opens it again while the list still names the entry. With ended
// (the entry had already ended, such as when it was answered in the panel at the same time),
// the task is cancelled with no answer and relayed_at stays NULL, as a sync closes the task of
// an entry that is no longer open, so no sync opens it again. Sent again, it answers the task's
// state as it stands; a task that is no entry's is 404.
func (t *Tasks) relayed(r *http.Request, _ crud.Params) (any, error) {
	b, err := crud.ReadBody(r, "task_id", "taken", "ended")
	if err != nil {
		return nil, err
	}
	id := b.UUID("task_id")
	taken := b.RequiredBool("taken")
	ended := b.Bool("ended", false)
	if taken && ended {
		b.Fail([]string{"ended"}, "taken and ended cannot both be true")
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	ctx := r.Context()
	var m moved
	err = t.Pool.QueryRow(ctx, `UPDATE tasks SET relayed_at = CASE WHEN $3 THEN NULL ELSE now() END,
		updated_at = now(), state = CASE WHEN $2 THEN state ELSE 'cancelled' END,
		answer = CASE WHEN $2 THEN answer END,
		answered_by = CASE WHEN $2 THEN answered_by END
		WHERE id = $1 AND source = 'pending_input' AND state = 'answered' AND relayed_at IS NULL
		RETURNING id, state, place`, id, taken, ended).Scan(&m.id, &m.state, &m.place)
	if err == pgx.ErrNoRows {
		var state string
		err = t.Pool.QueryRow(ctx, `SELECT state FROM tasks WHERE id = $1 AND source = 'pending_input'`,
			id).Scan(&state)
		if err == pgx.ErrNoRows {
			return nil, httpx.WithReason(http.StatusNotFound, "No such task.", "task-not-found")
		}
		if err != nil {
			return nil, err
		}
		return map[string]string{"task_id": id, "state": state}, nil
	}
	if err != nil {
		return nil, err
	}
	if !taken {
		t.announce(ctx, []moved{m})
	}
	return map[string]string{"task_id": m.id, "state": m.state}, nil
}
