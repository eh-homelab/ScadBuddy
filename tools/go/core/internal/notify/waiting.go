package notify

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
)

const (
	// pushWindow is the agent's notify/dispatcher.ts WAITING_PUSH_WINDOW_MS: an older request
	// is not pushed, so it is not listed.
	pushWindow = 24 * time.Hour
	// grantRequestsMax is api/flow_triggers.py GRANT_REQUESTS_MAX.
	grantRequestsMax = 100
	// stillWait is how long a task with a camera block is held back for its printer's still
	// (#9925), while that printer has recent footage: core asks the recorders for it when the
	// task opens (internal/printrecordings still.go), and the push is sent once.
	stillWait = time.Minute
	// stillSince is how much older than its task a still may be: one the printer's still made
	// just before the task opened shows the printer as the task found it.
	stillSince = 2 * time.Minute
	// footageFresh is printrecordings' stillFresh: a printer whose newest segment ended
	// earlier gets no still.
	footageFresh = 2 * time.Minute
)

// terminal is flows/models.py TERMINAL, sorted as the query sends it.
var terminal = []string{"failed", "succeeded", "terminated"}

// waitingStill is a task's camera still (#9925): its printer and its blob, by name and media
// type, never its bytes. GET /api/v1/printers/{printer_id}/camera/stills/{name} serves them.
type waitingStill struct {
	PrinterID string `json:"printer_id"`
	Name      string `json:"name"`
	MediaType string `json:"mediaType"`
}

// waitingRequest is one request. A task's has its own id, its run's, for a task whose
// schema is one confirm button that field and its label (confirmOf), and for a task with a
// camera block the still of its first camera's printer.
type waitingRequest struct {
	ID           string        `json:"id"`
	Reason       string        `json:"reason"`
	Since        crud.Time     `json:"since"`
	TaskID       string        `json:"task_id,omitempty"`
	RunID        string        `json:"run_id,omitempty"`
	ConfirmField string        `json:"confirm_field,omitempty"`
	ConfirmLabel string        `json:"confirm_label,omitempty"`
	Still        *waitingStill `json:"still,omitempty"`
}

// confirmOf is the one boolean property with `x-sb-widget: confirm` of a task's schema, and
// its label (its title, else its name): empty when the schema has none or has any other
// property (backend api/crud_agent_notify.py `confirm_of`).
func confirmOf(schema []byte) (field, label string) {
	var s struct {
		Properties map[string]map[string]any `json:"properties"`
	}
	if json.Unmarshal(schema, &s) != nil || len(s.Properties) != 1 {
		return "", ""
	}
	for name, prop := range s.Properties {
		if prop["type"] != "boolean" || prop["x-sb-widget"] != "confirm" {
			return "", ""
		}
		label, _ = prop["title"].(string)
		if label == "" {
			label = name
		}
		return name, label
	}
	return "", ""
}

// waiting is #6399: the flow grants waiting for a person (a run's and a trigger's standing
// grant) requested within pushWindow, by id only, newest first, at most grantRequestsMax of
// each (flows/store.py _requested_grants, flow_triggers/store.py _requested_grant_ids), and
// the open tasks opened with notify in the same window (#9889), each with its camera still
// (#9925). A
// standing grant's id carries its requested_at in whole epoch seconds, as the page's does.
func (s *Store) waiting(r *http.Request, _ crud.Params) (any, error) {
	ctx := r.Context()
	newerThan := time.Now().Add(-pushWindow)
	requests := []waitingRequest{}
	runs, err := s.Pool.Query(ctx, `SELECT g.id::text, g.created_at FROM flow_grants g
		WHERE g.status = 'requested' AND g.revoked_at IS NULL
		AND EXISTS (SELECT 1 FROM workflow_runs r WHERE r.id = g.run_id AND NOT (r.status = ANY($1)))
		AND g.created_at > $2
		ORDER BY g.created_at DESC, g.id DESC LIMIT $3`, terminal, newerThan, grantRequestsMax)
	if err != nil {
		return nil, err
	}
	err = collect(runs, func(id string, at time.Time) {
		requests = append(requests, waitingRequest{ID: "run-grant:" + id, Reason: "grant", Since: crud.Time(at)})
	})
	if err != nil {
		return nil, err
	}
	standing, err := s.Pool.Query(ctx, `SELECT id::text, requested_at FROM flow_trigger_grants
		WHERE status = 'requested' AND revoked_at IS NULL AND requested_at > $1
		ORDER BY requested_at DESC, id DESC LIMIT $2`, newerThan, grantRequestsMax)
	if err != nil {
		return nil, err
	}
	err = collect(standing, func(id string, at time.Time) {
		epoch := at.Unix() // floored, as Math.floor(Date.parse(at) / 1000)
		requests = append(requests, waitingRequest{
			ID: "trigger-grant:" + id + ":" + strconv.FormatInt(epoch, 10), Reason: "grant", Since: crud.Time(at)})
	})
	if err != nil {
		return nil, err
	}
	// #9889: the open tasks a flow opened with notify, under the id the page's Needs you gives them.
	// A flow's task has a run_id (the table's CHECK); another source's has none, so it is left out.
	// #9925: a task's first camera block names a printer (tasks/widgets.py camera_printers); its
	// still is that printer's newest one made since stillSince before the task opened. A task
	// with no still yet is left out for stillWait while its printer has recent footage.
	tasks, err := s.Pool.Query(ctx, `SELECT t.id, t.run_id, t.schema, t.created_at, s.printer_id::text, s.blob_key, s.media_type
		FROM tasks t
		LEFT JOIN LATERAL (SELECT lower(b->'camera'->>'printer') AS printer
			FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.context) = 'array' THEN t.context ELSE '[]'::jsonb END)
				WITH ORDINALITY AS e(b, n)
			WHERE jsonb_typeof(b) = 'object' AND jsonb_typeof(b->'camera') = 'object'
			ORDER BY n LIMIT 1) c ON true
		LEFT JOIN LATERAL (SELECT cs.printer_id, cs.blob_key, cs.media_type FROM camera_stills cs
			WHERE cs.printer_id::text = c.printer AND cs.made_at >= t.created_at - $3::interval
			ORDER BY cs.taken_at DESC, cs.id DESC LIMIT 1) s ON true
		WHERE t.state = 'open' AND t.notify AND t.source = 'flow' AND t.created_at > $1
		AND NOT (s.blob_key IS NULL AND t.created_at > now() - $4::interval AND EXISTS (
			SELECT 1 FROM camera_segments g WHERE g.printer_id::text = c.printer
			AND g.started_at + g.duration_ms * interval '1 millisecond' > now() - $5::interval))
		ORDER BY t.created_at DESC, t.id DESC LIMIT $2`, newerThan, grantRequestsMax, stillSince, stillWait, footageFresh)
	if err != nil {
		return nil, err
	}
	err = func() error {
		defer tasks.Close()
		for tasks.Next() {
			var id, run string
			var schema []byte
			var at time.Time
			var printer, name, mediaType *string
			if err := tasks.Scan(&id, &run, &schema, &at, &printer, &name, &mediaType); err != nil {
				return err
			}
			field, label := confirmOf(schema)
			var still *waitingStill
			if printer != nil && name != nil && mediaType != nil {
				still = &waitingStill{PrinterID: *printer, Name: *name, MediaType: *mediaType}
			}
			requests = append(requests, waitingRequest{ID: "task:" + id, Reason: "task", Since: crud.Time(at),
				TaskID: id, RunID: run, ConfirmField: field, ConfirmLabel: label, Still: still})
		}
		return tasks.Err()
	}()
	if err != nil {
		return nil, err
	}
	return struct {
		Requests []waitingRequest `json:"requests"`
	}{requests}, nil
}

func collect(rows pgx.Rows, each func(string, time.Time)) error {
	defer rows.Close()
	for rows.Next() {
		var id string
		var at time.Time
		if err := rows.Scan(&id, &at); err != nil {
			return err
		}
		each(id, at)
	}
	return rows.Err()
}
