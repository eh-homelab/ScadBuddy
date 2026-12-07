package filamentpresets

import (
	"fmt"
	"net/http"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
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
// preset_fork_writes.py PresetForkInput takes it, and answers as a copy does. The body's
// optional type_id, a spool type's UUID, is the fork's type; without one the fork has its
// base's.
func (x *writer) fork(w http.ResponseWriter, r *http.Request) {
	x.newPreset(w, r, "fork", forkActivity, func(body jsonv.Object) (jsonv.Object, *refusal) {
		v, ok := body.Get("type_id")
		if !ok || v == nil {
			return nil, nil
		}
		if s, isText := v.(string); !isText || !crud.IsUUID(s) {
			return nil, &refusal{code: invalidInput, detail: "type_id: a UUID"}
		}
		return jsonv.Object{{Key: "type_id", Value: v}}, nil
	})
}

// pull moves a fork's pin to its base's version base_version, taking the base's value of
// each key in take_base.
func (x *writer) pull(w http.ResponseWriter, r *http.Request) {
	x.keyedEdit(w, r, "pull", pullActivity, func(body jsonv.Object) (jsonv.Object, *refusal) {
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
	x.keyedEdit(w, r, "detach", detachActivity, func(body jsonv.Object) (jsonv.Object, *refusal) {
		expected, bad := expectedVersion(body)
		if bad != nil {
			return nil, bad
		}
		return jsonv.Object{{Key: "expected_version", Value: expected}}, nil
	})
}

// rebase pins a fork, or a manual preset, to the preset base_id at its current version.
func (x *writer) rebase(w http.ResponseWriter, r *http.Request) {
	x.keyedEdit(w, r, "rebase", rebaseActivity, func(body jsonv.Object) (jsonv.Object, *refusal) {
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

// takeBase is a pull's take_base: nil when it is missing, null or empty (Python leaves an
// empty one out of its ledger key), else a list of at most maxEditKeys strings, each an
// editKey, with no repeat.
func takeBase(body jsonv.Object) ([]any, *refusal) {
	v, ok := body.Get("take_base")
	if !ok || v == nil {
		return nil, nil
	}
	list, isList := v.([]any)
	if !isList {
		return nil, &refusal{code: invalidInput, detail: "take_base: not a list"}
	}
	if len(list) == 0 {
		return nil, nil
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
