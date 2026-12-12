package filamentpresets

import (
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

// vectors is backend/tests/fixtures/filament-preset-vectors.json, which Python's own
// is_credential, strip_credentials and `_changed_keys` rule write
// (tests/filament/test_filament_preset_vectors.py), read with its members' order kept.
func vectors(t *testing.T) jsonv.Object {
	t.Helper()
	return fixture(t, "filament-preset-vectors.json")
}

// forkVectors is backend/tests/fixtures/preset-fork-vectors.json, which Python's own
// filament/preset_forks.py rules write (tests/filament/test_preset_fork_vectors.py).
func forkVectors(t *testing.T) jsonv.Object {
	t.Helper()
	return fixture(t, "preset-fork-vectors.json")
}

// fixture is backend/tests/fixtures/<name>, read with its members' order kept.
func fixture(t *testing.T, name string) jsonv.Object {
	t.Helper()
	_, file, _, _ := runtime.Caller(0)
	raw, err := os.ReadFile(filepath.Join(filepath.Dir(file), "../../../../../backend/tests/fixtures", name))
	if err != nil {
		t.Fatal(err)
	}
	v, err := jsonv.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return v.(jsonv.Object)
}

func cases(t *testing.T, name string) []jsonv.Object {
	t.Helper()
	return casesOf(t, vectors(t), name)
}

func casesOf(t *testing.T, all jsonv.Object, name string) []jsonv.Object {
	t.Helper()
	list, _ := all.Get(name)
	var out []jsonv.Object
	for _, c := range list.([]any) {
		out = append(out, c.(jsonv.Object))
	}
	if len(out) == 0 {
		t.Fatalf("no %s vectors", name)
	}
	return out
}

func member(c jsonv.Object, key string) any {
	v, _ := c.Get(key)
	return v
}

func TestIsCredentialMatchesPython(t *testing.T) {
	for _, c := range cases(t, "credential_keys") {
		key, want := member(c, "key").(string), member(c, "credential").(bool)
		if got := IsCredential(key); got != want {
			t.Errorf("IsCredential(%q) = %v, Python says %v", key, got, want)
		}
	}
}

// hostSideKeys is Python's HOST_SIDE_KEYS, and each key is host-side as Python's
// is_host_side says (#10069).
func TestIsHostSideMatchesPython(t *testing.T) {
	want := []string{}
	for _, k := range member(vectors(t), "host_side_list").([]any) {
		want = append(want, k.(string))
	}
	if got := slices.Sorted(maps.Keys(hostSideKeys)); !slices.Equal(got, want) {
		t.Errorf("hostSideKeys = %v, Python's HOST_SIDE_KEYS = %v", got, want)
	}
	for _, c := range cases(t, "host_side_keys") {
		key, want := member(c, "key").(string), member(c, "host_side").(bool)
		if got := isHostSide(key); got != want {
			t.Errorf("isHostSide(%q) = %v, Python says %v", key, got, want)
		}
	}
}

func TestStripCredentialsMatchesPython(t *testing.T) {
	for _, c := range cases(t, "documents") {
		in, out := member(c, "in").(jsonv.Object), member(c, "out").(jsonv.Object)
		if got, want := jsonv.Dumps(StripCredentials(in)), jsonv.Dumps(out); got != want {
			t.Errorf("StripCredentials(%s)\n got %s\nwant %s", jsonv.Dumps(in), got, want)
		}
	}
}

func TestChangedKeysMatchPython(t *testing.T) {
	for _, c := range cases(t, "diffs") {
		old, nu := member(c, "old").(jsonv.Object), member(c, "new").(jsonv.Object)
		want := []string{}
		for _, k := range member(c, "changed").([]any) {
			want = append(want, k.(string))
		}
		got := []string{}
		for _, ch := range ChangedKeys(StripCredentials(old), StripCredentials(nu)) {
			got = append(got, ch.Key)
		}
		if !slices.Equal(got, want) {
			t.Errorf("ChangedKeys(%s, %s) = %v, Python says %v", jsonv.Dumps(old), jsonv.Dumps(nu), got, want)
		}
	}
}

// changesText is changes as Python's json.dumps writes a list of KeyChange.
func changesText(changes []KeyChange) string {
	if changes == nil {
		return "null"
	}
	out := []any{}
	for _, ch := range changes {
		out = append(out, jsonv.Object{{Key: "key", Value: ch.Key}, {Key: "before", Value: ch.Before}, {Key: "after", Value: ch.After}})
	}
	return jsonv.Dumps(out)
}

func TestForkChangesMatchPython(t *testing.T) {
	for _, c := range casesOf(t, forkVectors(t), "behind") {
		atPin, now := member(c, "at_pin").(jsonv.Object), member(c, "now").(jsonv.Object)
		if got, want := changesText(ForkChanges(atPin, now)), jsonv.Dumps(member(c, "changes")); got != want {
			t.Errorf("%s: ForkChanges\n got %s\nwant %s", member(c, "name"), got, want)
		}
	}
}

func TestConflictsMatchPython(t *testing.T) {
	for _, c := range casesOf(t, forkVectors(t), "behind") {
		atPin, now := member(c, "at_pin").(jsonv.Object), member(c, "now").(jsonv.Object)
		// The vectors' own keys are Python's sorted({*flat(clean(own)), "name"}).
		own := []string{"name"}
		for _, m := range Flat(StripCredentials(member(c, "own").(jsonv.Object))) {
			if m.Key != "name" && m.Key != headerKey {
				own = append(own, m.Key)
			}
		}
		slices.Sort(own)
		want := []string{}
		for _, k := range member(c, "conflicts").([]any) {
			want = append(want, k.(string))
		}
		if got := Conflicts(ForkChanges(atPin, now), own); got == nil || !slices.Equal(got, want) {
			t.Errorf("%s: Conflicts = %#v, Python says %v", member(c, "name"), got, want)
		}
	}
}

func TestChangedKeysGiveBeforeAndAfter(t *testing.T) {
	old := jsonv.MustParse(`{"a":"1","b":["2"],"c":"3"}`).(jsonv.Object)
	nu := jsonv.MustParse(`{"a":"1","b":["4"],"d":"5"}`).(jsonv.Object)
	got := ChangedKeys(old, nu)
	want := `[{"key":"b","before":["2"],"after":["4"]},{"key":"c","before":"3","after":null},{"key":"d","before":null,"after":"5"}]`
	var gotText []any
	for _, ch := range got {
		gotText = append(gotText, jsonv.Object{{Key: "key", Value: ch.Key}, {Key: "before", Value: ch.Before}, {Key: "after", Value: ch.After}})
	}
	if s := jsonv.Dumps(gotText); s != want {
		t.Errorf("\n got %s\nwant %s", s, want)
	}
}

func TestMirrorStateCoversEachCase(t *testing.T) {
	s, other := "aa", "bb"
	failure, note := "Bambuddy: 500", "Bambuddy also holds a preset of this name"
	for _, c := range []struct {
		kind     string
		source   string
		mirrored *string
		err      *string
		want     string
	}{
		{"filament", "bambuddy", &s, nil, "bambuddy_owned"},
		{"filament", "manual", nil, nil, "pending"},
		{"filament", "manual", &other, &failure, "failed"},
		{"filament", "3dfp", &s, nil, "sent"},
		{"filament", "3dfp", &s, &note, "sent"},
		{"process", "manual", nil, nil, "none"},
	} {
		if got := MirrorState(c.kind, c.source, s, c.mirrored, c.err); got != c.want {
			t.Errorf("MirrorState(%s, %s, %v, %v) = %s, want %s", c.kind, c.source, c.mirrored, c.err, got, c.want)
		}
	}
}
