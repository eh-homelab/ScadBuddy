package filamentpresets

import (
	"encoding/json"
	"fmt"
	"net/http"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/libraryrun"
)

// The fork writes' activities (filament/preset_fork_writes.py), each bounded on the mirror
// as a copy is.
const (
	forkActivity   = "filament_preset_fork"
	pullActivity   = "filament_preset_pull"
	detachActivity = "filament_preset_detach"
	rebaseActivity = "filament_preset_rebase"
)

// fork makes a manual preset that pins the path's preset as its base, as
// preset_fork_writes.py PresetForkInput takes it, and answers as a copy does.
func (x *writer) fork(w http.ResponseWriter, r *http.Request) {
	id, key, body, ok := x.begin(w, r, true)
	if !ok {
		return
	}
	name, bad := nameOf(body, true)
	if bad != nil {
		refuse(w, r, bad)
		return
	}
	input, bad := withMessage(jsonv.Object{{Key: "preset_id", Value: id}, {Key: "name", Value: name}}, body)
	if bad != nil {
		refuse(w, r, bad)
		return
	}
	caller := libraryrun.Actor(auth.CallerOf(r.Context()))
	input = append(input, jsonv.Member{Key: "actor", Value: caller}, jsonv.Member{Key: "idempotency_key", Value: key})
	result, ok := x.run(w, r, Write{WorkflowID: keyedID("fork", caller, key, id, input), Activity: forkActivity, Input: input}, writeMirrorBound, "")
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

// pull moves a fork's pin to its base's version base_version, taking the base's value of
// each key in take_base.
func (x *writer) pull(w http.ResponseWriter, r *http.Request) {
	x.forkEdit(w, r, "pull", pullActivity, func(body jsonv.Object) (jsonv.Object, *refusal) {
		expected, bad := expectedVersion(body)
		if bad != nil {
			return nil, bad
		}
		base, bad := positiveField(body, "base_version")
		if bad != nil {
			return nil, bad
		}
		fields := jsonv.Object{{Key: "expected_version", Value: expected}, {Key: "base_version", Value: base}}
		take, bad := takeBase(body)
		if bad != nil {
			return nil, bad
		}
		if take != nil {
			fields = append(fields, jsonv.Member{Key: "take_base", Value: take})
		}
		return fields, nil
	})
}

// detach makes a fork a plain manual preset that keeps its merged document.
func (x *writer) detach(w http.ResponseWriter, r *http.Request) {
	x.forkEdit(w, r, "detach", detachActivity, func(body jsonv.Object) (jsonv.Object, *refusal) {
		expected, bad := expectedVersion(body)
		if bad != nil {
			return nil, bad
		}
		return jsonv.Object{{Key: "expected_version", Value: expected}}, nil
	})
}

// rebase pins a fork, or a manual preset, to the preset base_id at its current version.
func (x *writer) rebase(w http.ResponseWriter, r *http.Request) {
	x.forkEdit(w, r, "rebase", rebaseActivity, func(body jsonv.Object) (jsonv.Object, *refusal) {
		base, bad := positiveField(body, "base_id")
		if bad != nil {
			return nil, bad
		}
		expected, bad := expectedVersion(body)
		if bad != nil {
			return nil, bad
		}
		return jsonv.Object{{Key: "base_id", Value: base}, {Key: "expected_version", Value: expected}}, nil
	})
}

// forkEdit runs a fork write that answers Edited: the preset id, the body's fields, its
// message, the actor and the key, keyed by op.
func (x *writer) forkEdit(w http.ResponseWriter, r *http.Request, op, activity string, fieldsOf func(jsonv.Object) (jsonv.Object, *refusal)) {
	id, key, body, ok := x.begin(w, r, true)
	if !ok {
		return
	}
	fields, bad := fieldsOf(body)
	if bad != nil {
		refuse(w, r, bad)
		return
	}
	input, bad := withMessage(append(jsonv.Object{{Key: "preset_id", Value: id}}, fields...), body)
	if bad != nil {
		refuse(w, r, bad)
		return
	}
	caller := libraryrun.Actor(auth.CallerOf(r.Context()))
	input = append(input, jsonv.Member{Key: "actor", Value: caller}, jsonv.Member{Key: "idempotency_key", Value: key})
	result, ok := x.run(w, r, Write{WorkflowID: keyedID(op, caller, key, id, input), Activity: activity, Input: input}, writeMirrorBound, "")
	if ok {
		x.answerEdited(w, r, id, result)
	}
}

// takeBase is a pull's take_base: nil when it is missing or null, else a list of at most
// maxEditKeys strings, each an editKey, with no repeat.
func takeBase(body jsonv.Object) ([]any, *refusal) {
	v, ok := body.Get("take_base")
	if !ok || v == nil {
		return nil, nil
	}
	list, isList := v.([]any)
	if !isList {
		return nil, &refusal{code: invalidInput, detail: "take_base: not a list"}
	}
	if len(list) > maxEditKeys {
		return nil, &refusal{code: invalidInput, detail: fmt.Sprintf("take_base: at most %d keys", maxEditKeys)}
	}
	seen := make(map[string]bool, len(list))
	for _, item := range list {
		s, isText := item.(string)
		if !isText {
			return nil, &refusal{code: invalidInput, detail: "take_base: not a list of strings"}
		}
		if !editKey.MatchString(s) {
			return nil, &refusal{code: invalidInput, detail: "take_base: " + shown(s) + " is not a key"}
		}
		if seen[s] {
			return nil, &refusal{code: invalidInput, detail: "take_base: " + shown(s) + " is named twice"}
		}
		seen[s] = true
	}
	return list, nil
}
