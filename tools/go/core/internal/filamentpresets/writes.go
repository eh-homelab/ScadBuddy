package filamentpresets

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
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

// Write, Starter and Failure are libraryrun's: each write is one run of core's workflow
// LibraryRun, whose one step is the write's Python activity on the library queue.
type (
	Write   = libraryrun.Write
	Starter = libraryrun.Starter
	Failure = libraryrun.Failure
)

// timeoutFailure is a Failure's Type when Temporal timed the activity out: the write may
// have run, so the same key is sent again.
const timeoutFailure = libraryrun.TimeoutFailure

// The activities (filament/preset_writes.py PRESET_WRITE_ACTIVITIES) and their bounds on the
// mirror (R11): WRITE_MIRROR_TIMEOUT and preset_mirror.py RESEND_TIMEOUT.
const (
	copyActivity    = "filament_preset_copy"
	editActivity    = "filament_preset_edit"
	mirrorActivity  = "filament_preset_mirror_again"
	restoreActivity = "filament_preset_restore"
	deleteActivity  = "filament_preset_delete"

	writeMirrorBound = 30 * time.Second
	resendBound      = 60 * time.Second
	// deleteBound covers a delete's waits (#10123): preset_writes.py MIRROR_LOCK_WAIT and
	// BAMBUDDY_DELETE_TIMEOUT, then preset_history.py WRITE_COMMIT_TIMEOUT and
	// preset_writes.py COMMIT_READ_TIMEOUT.
	deleteBound = 45 * time.Second
	// An activity's start-to-close is its bound plus activityMargin, and the route waits for
	// it that plus waitMargin (R11).
	activityMargin = 30 * time.Second
	waitMargin     = libraryrun.WaitMargin
)

// R7's limits and a commit message's (MAX_MESSAGE, and core/gitrepo.py MAX_SUBJECT for its
// first line), as preset_writes.py has them, and the idempotency key's length
// (crud/idempotency.py MaybeIdempotencyKey).
const (
	maxEditKeys = 500
	maxName     = 200
	maxMessage  = 2000
	maxSubject  = 200
	shownKey    = 64
	maxKeyChars = 200
)

var (
	editKey = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)
	// processSubKey is the sub-key of a process value's key, process_overrides.<sub-key>
	// (preset_writes.py PROCESS_SUB_KEY), so the whole key fits editKey: 110 is editKey's 128 less len("process_overrides.").
	processSubKey = regexp.MustCompile(`^[A-Za-z0-9_]{1,110}$`)
)

// The problem types of crud/idempotency.py: KEY_REQUIRED_PROBLEM and KEY_PROBLEM.
const (
	keyRequiredProblem = "https://scadbuddy.dev/problems/crud/idempotency-key-required"
	keyReusedProblem   = "https://scadbuddy.dev/problems/crud/idempotency-key-reused"
)

// activityCodes are the failure types an activity raises that are a problem of their own.
var activityCodes = map[string]bool{
	presetNotFound: true, versionNotFound: true, documentMissing: true, notManual: true, versionMoved: true,
	keyRefused: true, keyReused: true, invalidInput: true, mirrorOff: true,
	notConfigured: true, instanceChanged: true, notMirrored: true,
	keyInherited: true, notAFork: true, baseMoved: true, cycle: true, depthExceeded: true, sameBase: true,
	notAConflict: true, baseNotFound: true, typeNotFound: true,
	noSystemPresets: true, systemPresetNotFound: true, kindMismatch: true, nameTaken: true,
	presetInUse: true, bambuddyFailed: true, mirrorBusy: true, presetBusy: true,
}

// Edited is the answer of an edit, a restore, a pull, a detach and a re-base: whether it
// made a version, and the preset now.
type Edited struct {
	Changed bool    `json:"changed"`
	Preset  *Detail `json:"preset"`
}

// MirrorAgainOutcome is the answer of a send again: the outcome (preset_mirror.py
// MirrorAgain) and the preset's row now.
type MirrorAgainOutcome struct {
	Outcome string `json:"outcome"`
	Preset  Row    `json:"preset"`
}

// writer serves the writes over starter. A nil starter is a core with no Temporal.
type writer struct {
	pool    *pgxpool.Pool
	blobs   Blobs
	starter Starter
}

// refusal is a body that Go refuses before the start: invalid_input, or key_refused with
// the key as a failure shows it.
type refusal struct {
	code, detail, key string
}

func (x *writer) copy(w http.ResponseWriter, r *http.Request) {
	x.newPreset(w, r, "copy", copyActivity, nil)
}

func (x *writer) edit(w http.ResponseWriter, r *http.Request) {
	x.keyedEdit(w, r, "edit", editActivity, editFields)
}

// restore makes an old version's document the preset's next version (#9989), as
// preset_writes.py PresetRestoreInput takes it, and answers as an edit does.
func (x *writer) restore(w http.ResponseWriter, r *http.Request) {
	x.keyedEdit(w, r, "restore", restoreActivity, func(body jsonv.Object) (jsonv.Object, *refusal) {
		version, bad := positiveField(body, "version")
		if bad != nil {
			return nil, bad
		}
		expected, bad := expectedVersion(body)
		if bad != nil {
			return nil, bad
		}
		return jsonv.Object{{Key: "version", Value: version}, {Key: "expected_version", Value: expected}}, nil
	})
}

// newPreset runs a write that makes a manual preset from the path's preset, a copy or a
// fork: the preset id, the name, the message, the actor and the key, keyed by op. It
// answers the new preset with 201. A write's own fields come from extra, when it has any.
func (x *writer) newPreset(w http.ResponseWriter, r *http.Request, op, activity string, extra func(jsonv.Object) (jsonv.Object, *refusal)) {
	id, key, body, ok := x.begin(w, r, true)
	if !ok {
		return
	}
	name, bad := nameOf(body, true)
	if bad != nil {
		refuse(w, r, bad)
		return
	}
	input := jsonv.Object{{Key: "preset_id", Value: id}, {Key: "name", Value: name}}
	if extra != nil {
		more, bad := extra(body)
		if bad != nil {
			refuse(w, r, bad)
			return
		}
		input = append(input, more...)
	}
	result, ok := x.keyedRun(w, r, op, activity, id, key, body, input)
	if !ok {
		return
	}
	var out struct {
		PresetID int64 `json:"preset_id"`
	}
	if err := json.Unmarshal(result, &out); err != nil || out.PresetID <= 0 {
		unreadable(w, r, result)
		return
	}
	answerDetail(w, r, x.pool, x.blobs, out.PresetID, http.StatusCreated)
}

// keyedEdit runs a write that answers Edited: the preset id, the body's fields, the
// message, the actor and the key, keyed by op.
func (x *writer) keyedEdit(w http.ResponseWriter, r *http.Request, op, activity string, fieldsOf func(jsonv.Object) (jsonv.Object, *refusal)) {
	id, key, body, ok := x.begin(w, r, true)
	if !ok {
		return
	}
	fields, bad := fieldsOf(body)
	if bad != nil {
		refuse(w, r, bad)
		return
	}
	result, ok := x.keyedRun(w, r, op, activity, id, key, body, append(jsonv.Object{{Key: "preset_id", Value: id}}, fields...))
	if ok {
		x.answerEdited(w, r, id, result)
	}
}

// keyedRun adds the body's message, the actor and the key to input, and runs activity
// under the workflow id keyedID gives for op.
func (x *writer) keyedRun(w http.ResponseWriter, r *http.Request, op, activity string, id int64, key string, body, input jsonv.Object) (json.RawMessage, bool) {
	input, bad := withMessage(input, body)
	if bad != nil {
		refuse(w, r, bad)
		return nil, false
	}
	caller := libraryrun.Actor(auth.CallerOf(r.Context()))
	input = append(input, jsonv.Member{Key: "actor", Value: caller}, jsonv.Member{Key: "idempotency_key", Value: key})
	return x.run(w, r, Write{WorkflowID: keyedID(op, caller, key, id, input), Activity: activity, Input: input}, writeMirrorBound, "")
}

// answerEdited answers the result of a write that answers Edited: whether it made a version,
// and the preset read again, whose versions carry each one's commit.
func (x *writer) answerEdited(w http.ResponseWriter, r *http.Request, id int64, result json.RawMessage) {
	var out struct {
		Changed *bool `json:"changed"`
	}
	if err := json.Unmarshal(result, &out); err != nil || out.Changed == nil {
		unreadable(w, r, result)
		return
	}
	detail, err := detailOf(r, x.pool, x.blobs, id)
	if errors.Is(err, errNoPreset) {
		writeCode(w, r, presetNotFound)
		return
	}
	if err != nil {
		failed(w, r, err)
		return
	}
	answer(w, r, Edited{Changed: *out.Changed, Preset: detail})
}

func (x *writer) mirror(w http.ResponseWriter, r *http.Request) {
	id, _, _, ok := x.begin(w, r, false)
	if !ok {
		return
	}
	write := Write{WorkflowID: fmt.Sprintf("filament-preset-mirror-%d", id), Activity: mirrorActivity,
		Input: jsonv.Object{{Key: "preset_id", Value: id}}}
	result, ok := x.run(w, r, write, resendBound, mirrorPendingDetail)
	if !ok {
		return
	}
	var outcome string
	if err := json.Unmarshal(result, &outcome); err != nil || outcome == "" {
		unreadable(w, r, result)
		return
	}
	stored, err := read(r.Context(), x.pool, id, false)
	if errors.Is(err, errNoPreset) {
		writeCode(w, r, presetNotFound)
		return
	}
	if err != nil {
		failed(w, r, err)
		return
	}
	// The row carries a behind fork's changes and conflicts, as the list and the detail do.
	answer(w, r, MirrorAgainOutcome{Outcome: outcome, Preset: withForkState(r.Context(), x.blobs, []Row{stored.Row})[0]})
}

// begin checks what every write on a preset checks before its body: the path's preset id,
// then beginBody. ok is false when it has answered.
func (x *writer) begin(w http.ResponseWriter, r *http.Request, keyed bool) (id int64, key string, body jsonv.Object, ok bool) {
	id, ok = presetID(r)
	if !ok {
		writeCode(w, r, presetNotFound)
		return 0, "", nil, false
	}
	key, body, ok = x.beginBody(w, r, keyed)
	return id, key, body, ok
}

// beginBody checks what a write with no path id checks: a Temporal, and (keyed) the
// Idempotency-Key, 428 when it is missing (R12). Then it reads the body as a JSON object,
// when keyed. ok is false when it has answered.
func (x *writer) beginBody(w http.ResponseWriter, r *http.Request, keyed bool) (key string, body jsonv.Object, ok bool) {
	if x.starter == nil {
		writeCode(w, r, writesNotConfigured)
		return "", nil, false
	}
	if !keyed {
		return "", nil, true
	}
	key, ok = idempotencyKey(w, r)
	if !ok {
		return "", nil, false
	}
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, DocumentLimit))
	if err != nil {
		refuse(w, r, &refusal{code: invalidInput, detail: "the body is not readable, or larger than 1 MiB"})
		return "", nil, false
	}
	v, err := jsonv.Parse(raw)
	body, isObject := v.(jsonv.Object)
	if err != nil || !isObject {
		refuse(w, r, &refusal{code: invalidInput, detail: "the body is not a JSON object"})
		return "", nil, false
	}
	return key, body, true
}

// idempotencyKey is the request's Idempotency-Key: 428 when it is missing (R12), 422 when
// it is not 1 to maxKeyChars characters. ok is false when it has answered.
func idempotencyKey(w http.ResponseWriter, r *http.Request) (string, bool) {
	values := r.Header.Values("Idempotency-Key")
	if len(values) == 0 {
		httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusPreconditionRequired, Type: keyRequiredProblem,
			Detail: "This write needs an Idempotency-Key header. Nothing was done."})
		return "", false
	}
	key := values[0]
	if n := utf8.RuneCountInString(key); n < 1 || n > maxKeyChars {
		refuse(w, r, &refusal{code: invalidInput, detail: fmt.Sprintf("the Idempotency-Key is 1 to %d characters", maxKeyChars)})
		return "", false
	}
	return key, true
}

// Deleted is the answer of a delete (#10123): the preset, the version it was at, what came
// of its Bambuddy copy (preset_writes.py BambuddyCopy) and the commit that removed its file
// from the presets' repository, null while git has not taken it.
type Deleted struct {
	PresetID int64   `json:"preset_id"`
	Ref      string  `json:"ref"`
	Version  int32   `json:"version"`
	Bambuddy string  `json:"bambuddy"`
	Commit   *string `json:"commit"`
}

// delete deletes the path's preset at the query's expected_version (#10123) through the
// activity filament_preset_delete, keyed as the other writes are. It takes no body.
func (x *writer) delete(w http.ResponseWriter, r *http.Request) {
	id, ok := presetID(r)
	if !ok {
		writeCode(w, r, presetNotFound)
		return
	}
	if x.starter == nil {
		writeCode(w, r, writesNotConfigured)
		return
	}
	key, ok := idempotencyKey(w, r)
	if !ok {
		return
	}
	expected := r.URL.Query().Get("expected_version")
	if !positive.MatchString(expected) {
		refuse(w, r, &refusal{code: invalidInput, detail: "expected_version: the query's version, an integer above 0"})
		return
	}
	caller := libraryrun.Actor(auth.CallerOf(r.Context()))
	input := jsonv.Object{
		{Key: "preset_id", Value: id}, {Key: "expected_version", Value: json.Number(expected)},
		{Key: "actor", Value: caller}, {Key: "idempotency_key", Value: key},
	}
	write := Write{WorkflowID: keyedID("delete", caller, key, id, input), Activity: deleteActivity, Input: input}
	result, ok := x.run(w, r, write, deleteBound, "")
	if !ok {
		return
	}
	var out Deleted
	if err := json.Unmarshal(result, &out); err != nil || out.PresetID != id || out.Bambuddy == "" {
		unreadable(w, r, result)
		return
	}
	out.Ref = ref(out.PresetID)
	answer(w, r, out)
}

// run starts write with its timeout, its bound plus activityMargin, and waits for it at most
// that plus waitMargin. ok is false when it has answered the failure.
func (x *writer) run(w http.ResponseWriter, r *http.Request, write Write, bound time.Duration, pendingDetail string) (json.RawMessage, bool) {
	write.Timeout = bound + activityMargin
	ctx, cancel := context.WithTimeout(r.Context(), write.Timeout+waitMargin)
	defer cancel()
	result, err := x.starter.Run(ctx, write)
	if err == nil {
		return result, true
	}
	var f *Failure
	switch {
	case !errors.As(err, &f):
		slog.WarnContext(r.Context(), "a filament preset write did not answer", "workflow_id", write.WorkflowID, "error", err.Error())
		writeCodeDetail(w, r, writePending, pendingDetail)
	case f.Type == timeoutFailure:
		writeCodeDetail(w, r, writePending, pendingDetail)
	case activityCodes[f.Type]:
		var extra []httpx.Field
		switch f.Type {
		case versionMoved, baseMoved:
			name := "current_version"
			if f.Type == baseMoved {
				name = "current_base_version"
			}
			var current int64
			if json.Unmarshal(f.Detail, &current) == nil {
				extra = append(extra, httpx.Field{Key: name, Value: current})
			}
		case keyRefused, keyInherited, notAConflict:
			var key string
			if json.Unmarshal(f.Detail, &key) == nil {
				extra = append(extra, httpx.Field{Key: "key", Value: key})
			}
		case nameTaken:
			var ref string
			if json.Unmarshal(f.Detail, &ref) == nil {
				extra = append(extra, httpx.Field{Key: "preset_ref", Value: ref})
			}
		case presetInUse:
			if used, err := jsonv.Parse(f.Detail); err == nil {
				extra = append(extra, httpx.Field{Key: "used_by", Value: used})
			}
		}
		writeCodeDetail(w, r, f.Type, f.Message, extra...)
	default:
		slog.ErrorContext(r.Context(), "a filament preset write failed", "workflow_id", write.WorkflowID,
			"type", f.Type, "message", f.Message)
		httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusInternalServerError, Detail: "The preset write failed."})
	}
	return nil, false
}

func unreadable(w http.ResponseWriter, r *http.Request, result json.RawMessage) {
	slog.ErrorContext(r.Context(), "a filament preset write answered what Go cannot read", "bytes", len(result))
	httpx.WriteProblem(w, r, &httpx.Problem{Status: http.StatusInternalServerError, Detail: "The preset write failed."})
}

func refuse(w http.ResponseWriter, r *http.Request, bad *refusal) {
	if bad.code == keyRefused {
		detail := bad.detail
		if detail == "" {
			detail = "the key " + bad.key + " cannot be set or unset"
		}
		writeCodeDetail(w, r, keyRefused, detail, httpx.Field{Key: "key", Value: bad.key})
		return
	}
	writeCodeDetail(w, r, bad.code, bad.detail)
}

// keyedID is R12's workflow id: the op, then the SHA-256 of the actor, the key and the
// preset id and the activity's input, so two sends of one key and one body join one run, and
// one key with another body runs apart (plan ruling P24).
func keyedID(op, caller, key string, id int64, input jsonv.Object) string {
	sum := sha256.Sum256(fmt.Appendf(nil, "%s\x1f%s\x1f%d\x1f%s", caller, key, id, jsonv.Dumps(input)))
	return "filament-preset-" + op + "-" + hex.EncodeToString(sum[:])
}

// nameOf is the body's name as preset_writes.py PresetName checks it: a string of 1 to
// maxName characters once stripped, with no NUL (Postgres cannot store one). Pydantic's
// strip_whitespace trims Unicode White_Space, as strings.TrimSpace does. It gives the string
// as sent; the activity strips it.
func nameOf(body jsonv.Object, required bool) (any, *refusal) {
	v, ok := body.Get("name")
	if !ok || v == nil {
		if required {
			return nil, &refusal{code: invalidInput, detail: "name: the field is required"}
		}
		return nil, nil
	}
	s, isText := v.(string)
	if !isText {
		return nil, &refusal{code: invalidInput, detail: "name: not a string"}
	}
	if n := utf8.RuneCountInString(strings.TrimSpace(s)); n < 1 || n > maxName {
		return nil, &refusal{code: invalidInput, detail: fmt.Sprintf("name: 1 to %d characters", maxName)}
	}
	if strings.ContainsRune(s, 0) {
		return nil, &refusal{code: invalidInput, detail: "name: holds a NUL character"}
	}
	return s, nil
}

// processKeyAllowed is false for the bare processOverrides, and for a process value's key
// (processPrefix and a sub-key) whose sub-key is outside processSubKey, names a credential
// (plan ruling 11) or is host-side (isHostSide), as preset_writes.py _key_allowed refuses
// it. Any other key passes.
func processKeyAllowed(key string) bool {
	if key == processOverrides {
		return false
	}
	sub, isProcess := strings.CutPrefix(key, processPrefix)
	return !isProcess || processSubKey.MatchString(sub) && !IsCredential(sub) && !isHostSide(sub)
}

// editFields are the edit's fields in PresetEditInput's order, checked as its validators
// check them (R7): a refused key of set, then of unset, first; then each field's shape;
// then the edit as a whole.
func editFields(body jsonv.Object) (jsonv.Object, *refusal) {
	set, hasSet := body.Get("set")
	unset, hasUnset := body.Get("unset")
	for _, v := range []any{set, unset} {
		for _, key := range keysOf(v) {
			if !editKey.MatchString(key) || key == nameKey || key == headerKey || IsCredential(key) || !processKeyAllowed(key) {
				return nil, &refusal{code: keyRefused, key: shown(key)}
			}
		}
	}
	version, bad := expectedVersion(body)
	if bad != nil {
		return nil, bad
	}
	fields := jsonv.Object{{Key: "expected_version", Value: version}}
	name, bad := nameOf(body, false)
	if bad != nil {
		return nil, bad
	}
	if name != nil {
		fields = append(fields, jsonv.Member{Key: "name", Value: name})
	}
	setKeys := 0
	if hasSet {
		o, isObject := set.(jsonv.Object)
		if !isObject {
			return nil, &refusal{code: invalidInput, detail: "set: not an object"}
		}
		for _, m := range o {
			if !textOrTexts(m.Value) {
				return nil, &refusal{code: invalidInput, detail: "set." + shown(m.Key) + ": not a string or a list of strings"}
			}
			if holdsNUL(m.Value) {
				return nil, &refusal{code: invalidInput, detail: "set." + shown(m.Key) + ": holds a NUL character"}
			}
		}
		setKeys = len(o)
		fields = append(fields, jsonv.Member{Key: "set", Value: o})
	}
	var unsetKeys []string
	if hasUnset {
		list, isList := unset.([]any)
		if !isList {
			return nil, &refusal{code: invalidInput, detail: "unset: not a list"}
		}
		for _, item := range list {
			s, isText := item.(string)
			if !isText {
				return nil, &refusal{code: invalidInput, detail: "unset: not a list of strings"}
			}
			unsetKeys = append(unsetKeys, s)
		}
		fields = append(fields, jsonv.Member{Key: "unset", Value: list})
	}
	if setKeys+len(unsetKeys) > maxEditKeys {
		return nil, &refusal{code: invalidInput, detail: fmt.Sprintf("an edit sets and unsets at most %d keys", maxEditKeys)}
	}
	var both []string
	if o, isObject := set.(jsonv.Object); isObject {
		for _, key := range unsetKeys {
			if o.Has(key) {
				both = append(both, key)
			}
		}
	}
	if len(both) > 0 {
		slices.Sort(both)
		return nil, &refusal{code: keyRefused, key: shown(both[0]), detail: "the key " + shown(both[0]) + " is both set and unset"}
	}
	if name == nil && setKeys == 0 && len(unsetKeys) == 0 {
		return nil, &refusal{code: invalidInput, detail: "an edit needs a name, a key to set or a key to unset"}
	}
	return fields, nil
}

// expectedVersion is the body's expected_version: a JSON integer above 0.
func expectedVersion(body jsonv.Object) (json.Number, *refusal) {
	return positiveField(body, "expected_version")
}

// positiveField is the body's field name: a JSON integer above 0.
func positiveField(body jsonv.Object, name string) (json.Number, *refusal) {
	v, _ := body.Get(name)
	n, isNumber := v.(json.Number)
	if !isNumber {
		return "", &refusal{code: invalidInput, detail: name + ": the field is required, as an integer"}
	}
	i, err := strconv.ParseInt(string(n), 10, 64)
	if err != nil || i < 1 {
		return "", &refusal{code: invalidInput, detail: name + ": an integer above 0"}
	}
	return json.Number(strconv.FormatInt(i, 10)), nil
}

// withMessage is input with the body's message after it, as preset_writes.py CommitMessage
// checks it: a string of 1 to maxMessage characters, with no NUL (Postgres cannot store one),
// whose first line, the commit subject, is not blank and at most maxSubject characters. A
// missing or null message is left out, so the input and its workflow id are what they were
// before writes took one.
func withMessage(input, body jsonv.Object) (jsonv.Object, *refusal) {
	v, ok := body.Get("message")
	if !ok || v == nil {
		return input, nil
	}
	s, isText := v.(string)
	if !isText {
		return nil, &refusal{code: invalidInput, detail: "message: not a string"}
	}
	if n := utf8.RuneCountInString(s); n < 1 || n > maxMessage {
		return nil, &refusal{code: invalidInput, detail: fmt.Sprintf("message: 1 to %d characters", maxMessage)}
	}
	if strings.ContainsRune(s, 0) {
		return nil, &refusal{code: invalidInput, detail: "message: holds a NUL character"}
	}
	// preset_history.py split_message: the text before the first "\n", less one "\r".
	subject, _, _ := strings.Cut(s, "\n")
	subject = strings.TrimSuffix(subject, "\r")
	if strings.TrimFunc(subject, pythonSpace) == "" {
		return nil, &refusal{code: invalidInput, detail: "message: the first line, its subject, is blank"}
	}
	if utf8.RuneCountInString(subject) > maxSubject {
		return nil, &refusal{code: invalidInput, detail: fmt.Sprintf("message: the first line, its subject, is over %d characters", maxSubject)}
	}
	return append(input, jsonv.Member{Key: "message", Value: s}), nil
}

// pythonSpace is Python's str.isspace, which str.strip strips: unicode.IsSpace and the
// separators U+001C to U+001F (measured 2026-12-06: every code point's str.isspace in Python
// 3.12.3 against unicode.IsSpace in Go 1.26).
func pythonSpace(r rune) bool {
	return unicode.IsSpace(r) || r >= 0x1c && r <= 0x1f
}

// keysOf are the keys _keys_allowed looks at: an object's keys, or a list's strings.
func keysOf(v any) []string {
	var keys []string
	switch v := v.(type) {
	case jsonv.Object:
		for _, m := range v {
			keys = append(keys, m.Key)
		}
	case []any:
		for _, item := range v {
			if s, ok := item.(string); ok {
				keys = append(keys, s)
			}
		}
	}
	return keys
}

func textOrTexts(v any) bool {
	switch v := v.(type) {
	case string:
		return true
	case []any:
		for _, item := range v {
			if _, ok := item.(string); !ok {
				return false
			}
		}
		return true
	}
	return false
}

// holdsNUL says whether a set value (a string or a list of strings) holds a NUL, which
// preset_writes.py PresetEditInput._values_fit refuses.
func holdsNUL(v any) bool {
	switch v := v.(type) {
	case string:
		return strings.ContainsRune(v, 0)
	case []any:
		for _, item := range v {
			if s, ok := item.(string); ok && strings.ContainsRune(s, 0) {
				return true
			}
		}
	}
	return false
}

// shown is preset_writes.py _shown: the key's first shownKey characters, then an ellipsis.
func shown(key string) string {
	if utf8.RuneCountInString(key) <= shownKey {
		return key
	}
	return string([]rune(key)[:shownKey]) + "…"
}
