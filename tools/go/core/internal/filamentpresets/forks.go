package filamentpresets

import (
	"context"
	"slices"
	"sync"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

const (
	// headerKey is filament/preset_forks.py HEADER_KEY: the fork header of a fork version's
	// git file, which no blob holds.
	headerKey = "_scadbuddy"
	// nameKey is filament/preset_forks.py NAME: a key every fork owns (plan ruling 3).
	nameKey = "name"
	// forkReads bounds the base blobs one request reads at once (plan ruling 14).
	forkReads = 8
	// processOverrides and processPrefix are slicing/own_presets.py PROCESS_OVERRIDES and
	// filament/preset_forks.py PROCESS_PREFIX: a document's map of process values, and the
	// prefix that names one of them as a key of its own.
	processOverrides = "process_overrides"
	processPrefix    = processOverrides + "."
)

// Flat is filament/preset_forks.py flat: doc with each member of its processOverrides map as
// a key of its own, processPrefix and the member's key, in the map's place and in Python's
// member order. A key met again keeps its first place and takes the later value, as a Python
// dict does.
func Flat(doc jsonv.Object) jsonv.Object {
	out := jsonv.Object{}
	at := map[string]int{}
	put := func(key string, v any) {
		if i, seen := at[key]; seen {
			out[i].Value = v
			return
		}
		at[key] = len(out)
		out = append(out, jsonv.Member{Key: key, Value: v})
	}
	for _, m := range doc {
		if values, isObject := m.Value.(jsonv.Object); isObject && m.Key == processOverrides {
			for _, v := range values {
				put(processPrefix+v.Key, v.Value)
			}
			continue
		}
		put(m.Key, m.Value)
	}
	return out
}

// BaseRef is a fork's base preset at its current version.
type BaseRef struct {
	ID      int64  `json:"id"`
	Ref     string `json:"ref"`
	Name    string `json:"name"`
	Version int32  `json:"version"`
}

// ForkRow is one of a preset's forks in its Detail.
type ForkRow struct {
	ID          int64  `json:"id"`
	Ref         string `json:"ref"`
	Name        string `json:"name"`
	BaseVersion int32  `json:"base_version"`
	Behind      bool   `json:"behind"`
}

// ForkChanges is filament/preset_forks.py fork_changes: the keys that differ between the
// base at the pin and the base now, by ChangedKeys over the Flat of both without credential
// keys, less the name and the fork header (plan ruling 3).
func ForkChanges(atPin, now jsonv.Object) []KeyChange {
	out := []KeyChange{}
	for _, ch := range ChangedKeys(Flat(StripCredentials(atPin)), Flat(StripCredentials(now))) {
		if ch.Key != nameKey && ch.Key != headerKey {
			out = append(out, ch)
		}
	}
	return out
}

// Conflicts is filament/preset_forks.py conflicts: the changed keys the fork owns, sorted.
func Conflicts(changes []KeyChange, own []string) []string {
	out := []string{}
	for _, ch := range changes {
		if slices.Contains(own, ch.Key) {
			out = append(out, ch.Key)
		}
	}
	slices.Sort(out)
	return out
}

// forkState sets a fork row's Behind, and its Changes and Conflicts as empty when it is not
// behind. A behind fork's Changes and Conflicts stay nil until withForkState reads them.
func (r *Row) forkState() {
	if r.Base == nil || r.BaseVersion == nil {
		return
	}
	r.Behind = r.Base.Version > *r.BaseVersion
	if !r.Behind {
		r.Changes, r.Conflicts = []KeyChange{}, []string{}
	}
}

// readResult is one blob's document, or the code it was not read for.
type readResult struct {
	doc  jsonv.Object
	code string
}

// withForkState sets Changes and Conflicts on each fork in rows that is behind, from its
// base's documents at the pin and now. Each blob key is read once, at most forkReads at
// once. A fork whose base document was not read gets ChangesError, the document's code
// (readDocument), and keeps nil Changes and Conflicts.
func withForkState(ctx context.Context, blobs Blobs, rows []Row) []Row {
	var wanted []string
	seen := map[string]bool{}
	for _, r := range rows {
		if !r.Behind {
			continue
		}
		for _, key := range []string{r.pinKey, r.baseKey} {
			if !seen[key] {
				seen[key] = true
				wanted = append(wanted, key)
			}
		}
	}
	if len(wanted) == 0 {
		return rows
	}
	results := make([]readResult, len(wanted))
	slots := make(chan struct{}, forkReads)
	var wg sync.WaitGroup
	for i, key := range wanted {
		wg.Add(1)
		slots <- struct{}{}
		go func() {
			defer wg.Done()
			defer func() { <-slots }()
			results[i] = readBase(ctx, blobs, key)
		}()
	}
	wg.Wait()
	docs := make(map[string]readResult, len(wanted))
	for i, key := range wanted {
		docs[key] = results[i]
	}
	for i := range rows {
		r := &rows[i]
		if !r.Behind {
			continue
		}
		atPin, now := docs[r.pinKey], docs[r.baseKey]
		if code := firstCode(atPin.code, now.code); code != "" {
			r.ChangesError = &code
			continue
		}
		r.Changes = ForkChanges(atPin.doc, now.doc)
		r.Conflicts = Conflicts(r.Changes, r.OwnKeys)
	}
	return rows
}

// firstCode is the first non-empty code.
func firstCode(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// readBase is readDocument of key. A failed read of the blob's size, which has no code of
// its own, is store_unavailable here: the fork's row is still answered.
func readBase(ctx context.Context, blobs Blobs, key string) readResult {
	doc, code, err := readDocument(ctx, blobs, key)
	if code == "" && err != nil {
		code = storeUnavailable
	}
	logDocument(ctx, "a fork's base document was not read", code, err, "blob_key", key)
	if code != "" {
		return readResult{code: code}
	}
	return readResult{doc: doc}
}
