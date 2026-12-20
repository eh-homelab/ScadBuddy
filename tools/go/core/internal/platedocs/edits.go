package platedocs

// A plate edit (#6276, spec docs/superpowers/specs/2026-11-14-web-bambu-studio-design.md
// §4.5): POST /api/v1/plate-edits saves a source's plate document with an operation list
// applied as a new output, and POST /api/v1/plate-rules/check answers the warnings that save
// would give, writing nothing. Both run Python's activities (plate_edit_save and
// plate_edit_check, backend/scadbuddy/library/plate_edits.py) on the library queue through
// internal/libraryrun; Go checks the request and maps the answer.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"time"
	"unicode/utf8"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

const (
	editsPath = "/api/v1/plate-edits"
	checkPath = "/api/v1/plate-rules/check"

	editActivity  = "plate_edit_save"
	checkActivity = "plate_edit_check"
	// editTimeout is each activity's start-to-close timeout: the source's document may be
	// made first, a split or an arrange reads every mesh, and a save writes the 3MF and its
	// preview.
	editTimeout = 300 * time.Second

	// EditBodyLimit bounds an edit's body: plate_ops.MAX_OPS operations, each a few ids
	// and numbers.
	EditBodyLimit = 1 << 20
	// maxKeyChars bounds the Idempotency-Key, as the preset writes' does.
	maxKeyChars = 200

	keyRequiredProblem = "https://scadbuddy.dev/problems/plate-edits/idempotency_key_required"
)

// The edits' own problem codes: the activities' failure types, and Go's own.
const (
	invalidInput    = "invalid_input"
	slugRequired    = "slug_required"
	modelNotFound   = "model_not_found"
	opRefused       = "op_refused"
	itemNotFound    = "order_item_not_found"
	orderRefused    = "order_refused"
	editPending     = "edit_pending"
	serverOwnedKeys = "server_owned_keys"
)

var editProblems = map[string]int{
	outputNotFound:     http.StatusNotFound,
	outputHasNoModel:   http.StatusConflict,
	fileNotFound:       http.StatusNotFound,
	unreadable3MF:      http.StatusUnprocessableEntity,
	storeNotConfigured: http.StatusServiceUnavailable,
	invalidInput:       http.StatusUnprocessableEntity,
	slugRequired:       http.StatusUnprocessableEntity,
	modelNotFound:      http.StatusNotFound,
	opRefused:          http.StatusUnprocessableEntity,
	itemNotFound:       http.StatusNotFound,
	orderRefused:       http.StatusConflict,
	// The source's document or a mesh was gone after the edit made it: sent again, it is
	// made again.
	documentPending: http.StatusServiceUnavailable,
}

// editPublic are the edits' routes, of class api: the callers POST /outputs/arrange takes.
// A storefront credential holds no api scope, so the gate refuses it.
func editPublic(starter libraryrun.Starter) []auth.Public {
	e := &editor{starter: starter}
	return []auth.Public{
		{
			Pattern: "POST " + editsPath,
			Route:   auth.Route{Class: "api", Template: editsPath},
			Handler: http.HandlerFunc(e.save),
		},
		{
			Pattern: "POST " + checkPath,
			Route:   auth.Route{Class: "api", Template: checkPath},
			Handler: http.HandlerFunc(e.check),
		},
	}
}

type editor struct {
	starter libraryrun.Starter
}

// save runs plate_edit_save under the output id the caller, its Idempotency-Key and the body
// name: a save sent again joins its run, or answers the output it wrote, and the same key
// with another body is another save. 201 with {output_id, warnings}.
func (e *editor) save(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if e.starter == nil {
		writeCode(w, r, writesNotConfigured, "")
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	raw, body, ok := readEdit(w, r)
	if !ok {
		return
	}
	if body.Has("output_id") || body.Has("actor") {
		editProblem(w, r, http.StatusUnprocessableEntity, serverOwnedKeys,
			"output_id and actor are the server's to set; leave them out")
		return
	}
	actor := libraryrun.Actor(auth.CallerOf(r.Context()))
	outputID := editOutputID(actor, key, raw)
	input := append(jsonv.Object{
		{Key: "output_id", Value: outputID},
		{Key: "actor", Value: actor},
	}, body...)
	e.run(w, r, http.StatusCreated, libraryrun.Write{
		WorkflowID: "plate-edit-" + outputID,
		Activity:   editActivity,
		Input:      input,
		Timeout:    editTimeout,
	})
}

// check runs plate_edit_check; two checks of one body join one run. 200 with {warnings}.
func (e *editor) check(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if e.starter == nil {
		writeCode(w, r, writesNotConfigured, "")
		return
	}
	raw, body, ok := readEdit(w, r)
	if !ok {
		return
	}
	sum := sha256.Sum256(raw)
	e.run(w, r, http.StatusOK, libraryrun.Write{
		WorkflowID: "plate-edit-check-" + hex.EncodeToString(sum[:16]),
		Activity:   checkActivity,
		Input:      body,
		Timeout:    editTimeout,
	})
}

// editOutputID is the new output's id: 32 hex digits of the SHA-256 of the actor, the key
// and the body's bytes as sent. A resend must send the same bytes: the same JSON with its
// keys in another order or other spacing is another body, so another save.
func editOutputID(actor, key string, raw []byte) string {
	h := sha256.New()
	fmt.Fprintf(h, "%s\x1f%s\x1f", actor, key)
	h.Write(raw)
	return hex.EncodeToString(h.Sum(nil)[:16])
}

func (e *editor) run(w http.ResponseWriter, r *http.Request, status int, write libraryrun.Write) {
	ctx, cancel := context.WithTimeout(r.Context(), editTimeout+libraryrun.WaitMargin)
	defer cancel()
	result, err := e.starter.Run(ctx, write)
	if err != nil {
		editFailed(w, r, write.WorkflowID, err)
		return
	}
	if !json.Valid(result) {
		slog.ErrorContext(r.Context(), "a plate edit answered no JSON", "workflow_id", write.WorkflowID, "bytes", len(result))
		httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusInternalServerError, Detail: "The plate edit failed."})
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if _, err := w.Write(result); err != nil {
		slog.WarnContext(r.Context(), "a plate edit's answer was cut short", "error", err.Error())
	}
}

// editFailed answers an activity's failure: its type as the code and its message as the
// detail (each is written to hold no input value), with order_refused's slug as refusal.
func editFailed(w http.ResponseWriter, r *http.Request, workflowID string, err error) {
	var f *libraryrun.Failure
	switch {
	case !errors.As(err, &f) || f.Type == libraryrun.TimeoutFailure:
		if f == nil {
			slog.WarnContext(r.Context(), "a plate edit did not answer", "workflow_id", workflowID, "error", err.Error())
		}
		editProblem(w, r, http.StatusServiceUnavailable, editPending,
			"The plate edit did not answer in time. Send it again with the same Idempotency-Key.")
	case editProblems[f.Type] != 0:
		p := &httpx.Problem{Status: editProblems[f.Type], Detail: f.Message,
			Extensions: []httpx.Field{{Key: "code", Value: f.Type}}}
		var refusal string
		if f.Type == orderRefused && json.Unmarshal(f.Detail, &refusal) == nil {
			p.Extensions = append(p.Extensions, httpx.Field{Key: "refusal", Value: refusal})
		}
		httpx.WriteProblem(w, r, p)
	default:
		slog.ErrorContext(r.Context(), "a plate edit failed", "workflow_id", workflowID,
			"type", f.Type, "message", f.Message)
		httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusInternalServerError, Detail: "The plate edit failed."})
	}
}

// readEdit reads the body as a JSON object of at most EditBodyLimit bytes; ok is false when
// it has answered.
func readEdit(w http.ResponseWriter, r *http.Request) (raw []byte, body jsonv.Object, ok bool) {
	raw, err := readAll(http.MaxBytesReader(w, r.Body, EditBodyLimit), EditBodyLimit)
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) || errors.Is(err, ErrTooLarge) || errors.Is(err, io.ErrUnexpectedEOF) {
			editProblem(w, r, http.StatusRequestEntityTooLarge, invalidInput, "The body is larger than 1 MiB.")
			return nil, nil, false
		}
		editProblem(w, r, http.StatusUnprocessableEntity, invalidInput, "The body is not readable.")
		return nil, nil, false
	}
	v, err := jsonv.Parse(raw)
	body, isObject := v.(jsonv.Object)
	if err != nil || !isObject {
		editProblem(w, r, http.StatusUnprocessableEntity, invalidInput, "The body is not a JSON object.")
		return nil, nil, false
	}
	return raw, body, true
}

// idempotencyKey is the request's Idempotency-Key: 428 when it is missing, 422 when it is
// not 1 to maxKeyChars characters. ok is false when it has answered.
func idempotencyKey(w http.ResponseWriter, r *http.Request) (string, bool) {
	values := r.Header.Values("Idempotency-Key")
	if len(values) == 0 {
		httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusPreconditionRequired, Type: keyRequiredProblem,
			Detail: "A plate edit needs an Idempotency-Key header. Nothing was saved."})
		return "", false
	}
	key := values[0]
	if n := utf8.RuneCountInString(key); n < 1 || n > maxKeyChars {
		editProblem(w, r, http.StatusUnprocessableEntity, invalidInput,
			fmt.Sprintf("The Idempotency-Key is 1 to %d characters.", maxKeyChars))
		return "", false
	}
	return key, true
}

func editProblem(w http.ResponseWriter, r *http.Request, status int, code, detail string) {
	httpx.WriteProblem(w, r, &httpx.Problem{Status: status, Detail: detail,
		Extensions: []httpx.Field{{Key: "code", Value: code}}})
}
