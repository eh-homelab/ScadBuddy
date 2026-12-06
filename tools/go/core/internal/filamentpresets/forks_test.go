package filamentpresets

import (
	"fmt"
	"net/http"
	"slices"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/jsonv"
)

// fork inserts a manual preset whose row and every version pin base at pin with own keys
// own, as preset_fork_writes.py writes a fork.
func (e *env) fork(name string, base int64, pin int, own []string, docs ...string) int64 {
	e.t.Helper()
	id := e.preset("manual", name, docs...)
	e.exec(`UPDATE filament_presets SET base_id = $2, base_version = $3, own_keys = $4 WHERE id = $1`, id, base, pin, own)
	e.exec(`UPDATE filament_preset_versions SET base_id = $2, base_version = $3, own_keys = $4 WHERE preset_id = $1`,
		id, base, pin, own)
	return id
}

// rowOf is the list's row of preset id.
func (e *env) rowOf(id int64) jsonv.Object {
	e.t.Helper()
	status, _, body := e.get(listPath)
	if status != http.StatusOK {
		e.t.Fatalf("%d %s", status, jsonv.Dumps(body))
	}
	for _, row := range body.([]any) {
		if number(row, "id") == fmt.Sprint(id) {
			return row.(jsonv.Object)
		}
	}
	e.t.Fatalf("no row %d in %s", id, jsonv.Dumps(body))
	return nil
}

// forkState is the row's fork members as JSON text, in a fixed order.
func forkState(row jsonv.Object) string {
	var out jsonv.Object
	for _, k := range []string{"base", "base_version", "own_keys", "behind", "changes", "conflicts", "changes_error"} {
		if !row.Has(k) {
			out = append(out, jsonv.Member{Key: k, Value: "MISSING"})
			continue
		}
		v, _ := row.Get(k)
		out = append(out, jsonv.Member{Key: k, Value: v})
	}
	return jsonv.Dumps(out)
}

func TestAForkIsListedWithItsBaseAndBehind(t *testing.T) {
	e := newEnv(t)
	atPin, now := `{"name":"Base","a":"1","b":"1"}`, `{"name":"Base","a":"2","b":"1"}`
	base := e.preset("3dfp", "Base", atPin, now)
	fork := e.fork("Fork", base, 1, []string{"name"}, `{"name":"Fork","a":"1","b":"1"}`)
	other := e.fork("Other", base, 1, []string{"b", "name"}, `{"name":"Other","a":"1","b":"9"}`)
	e.blobs.opened = nil

	row := e.rowOf(fork)
	want := fmt.Sprintf(`{"base":{"id":%d,"ref":"sb-%d","name":"Base","version":2},"base_version":1,"own_keys":["name"],`+
		`"behind":true,"changes":[{"key":"a","before":"1","after":"2"}],"conflicts":[],"changes_error":null}`, base, base)
	if got := forkState(row); got != want {
		t.Errorf("fork\n got %s\nwant %s", got, want)
	}
	// Other owns b, which the base did not change: no conflict.
	if o := e.rowOf(other); jsonv.Dumps(field(o, "changes")) != `[{"key":"a","before":"1","after":"2"}]` ||
		jsonv.Dumps(field(o, "conflicts")) != `[]` {
		t.Errorf("other %s", forkState(o))
	}
	if got, want := forkState(e.rowOf(base)), `{"base":null,"base_version":null,"own_keys":null,"behind":false,"changes":null,"conflicts":null,"changes_error":null}`; got != want {
		t.Errorf("base\n got %s\nwant %s", got, want)
	}

	// Each base blob is read once per list, however many forks pin it.
	e.blobs.opened = nil
	e.get(listPath)
	pinKey, _ := keyOf(atPin)
	nowKey, _ := keyOf(now)
	got := slices.Clone(e.blobs.opened)
	slices.Sort(got)
	wantKeys := []string{pinKey, nowKey}
	slices.Sort(wantKeys)
	if !slices.Equal(got, wantKeys) {
		t.Errorf("GETs %v, want %v", got, wantKeys)
	}
}

func TestAConflictIsAChangedKeyTheForkOwns(t *testing.T) {
	e := newEnv(t)
	base := e.preset("3dfp", "Base", `{"name":"Base","a":"1","b":"1"}`, `{"name":"Base","a":"2","b":"2"}`)
	fork := e.fork("Fork", base, 1, []string{"b", "name"}, `{"name":"Fork","a":"1","b":"9"}`)
	row := e.rowOf(fork)
	if got := jsonv.Dumps(field(row, "conflicts")); got != `["b"]` {
		t.Errorf("conflicts %s", got)
	}
	if got := jsonv.Dumps(field(row, "own_keys")); got != `["b","name"]` {
		t.Errorf("own_keys %s", got)
	}
}

func TestAForkThatIsNotBehindHasNoChanges(t *testing.T) {
	e := newEnv(t)
	base := e.preset("3dfp", "Base", `{"name":"Base","a":"1"}`)
	fork := e.fork("Fork", base, 1, []string{"a", "name"}, `{"name":"Fork","a":"9"}`)
	e.blobs.opened = nil
	want := fmt.Sprintf(`{"base":{"id":%d,"ref":"sb-%d","name":"Base","version":1},"base_version":1,"own_keys":["a","name"],`+
		`"behind":false,"changes":[],"conflicts":[],"changes_error":null}`, base, base)
	if got := forkState(e.rowOf(fork)); got != want {
		t.Errorf("\n got %s\nwant %s", got, want)
	}
	if len(e.blobs.opened) != 0 {
		t.Errorf("GETs %v", e.blobs.opened)
	}
}

func TestARenamedBaseIsBehindWithNoChange(t *testing.T) {
	e := newEnv(t)
	base := e.preset("3dfp", "B2", `{"name":"B","a":"1"}`, `{"name":"B2","a":"1"}`)
	fork := e.fork("Fork", base, 1, []string{"name"}, `{"name":"Fork","a":"1"}`)
	row := e.rowOf(fork)
	if field(row, "behind") != true || jsonv.Dumps(field(row, "changes")) != `[]` ||
		jsonv.Dumps(field(row, "conflicts")) != `[]` || field(row, "changes_error") != nil {
		t.Errorf("%s", forkState(row))
	}
	if got := field(field(row, "base"), "name"); got != "B2" {
		t.Errorf("base name %v", got)
	}
}

func TestALostBaseBlobIsAChangesError(t *testing.T) {
	e := newEnv(t)
	atPin := `{"name":"Base","a":"1"}`
	base := e.preset("3dfp", "Base", atPin, `{"name":"Base","a":"2"}`)
	fork := e.fork("Fork", base, 1, []string{"name"}, `{"name":"Fork","a":"1"}`)
	key, _ := keyOf(atPin)
	e.blobs.drop(key)
	row := e.rowOf(fork)
	if field(row, "behind") != true || field(row, "changes") != nil || field(row, "conflicts") != nil ||
		field(row, "changes_error") != "document_missing" || !row.Has("changes") || !row.Has("conflicts") {
		t.Errorf("list %s", forkState(row))
	}
	status, _, detail := e.get(fmt.Sprintf("%s/%d", listPath, fork))
	if status != http.StatusOK || field(detail, "changes") != nil || field(detail, "changes_error") != "document_missing" ||
		field(detail, "document_error") != nil {
		t.Errorf("detail %d %s", status, jsonv.Dumps(detail))
	}
}

func TestDetailListsTheForksAndEachVersionsPin(t *testing.T) {
	e := newEnv(t)
	base := e.preset("3dfp", "Base", `{"name":"Base","a":"1"}`, `{"name":"Base","a":"2"}`)
	behind := e.fork("z fork", base, 1, []string{"name"}, `{"name":"z fork","a":"1"}`)
	level := e.fork("A fork", base, 1, []string{"name"}, `{"name":"A fork","a":"1"}`, `{"name":"A fork","a":"2"}`)
	e.exec(`UPDATE filament_presets SET base_version = 2 WHERE id = $1`, level)
	e.exec(`UPDATE filament_preset_versions SET base_version = 2, pulled = true WHERE preset_id = $1 AND version = 2`, level)

	_, _, detail := e.get(fmt.Sprintf("%s/%d", listPath, base))
	want := fmt.Sprintf(`[{"id":%d,"ref":"sb-%d","name":"A fork","base_version":2,"behind":false},`+
		`{"id":%d,"ref":"sb-%d","name":"z fork","base_version":1,"behind":true}]`, level, level, behind, behind)
	if got := jsonv.Dumps(field(detail, "forks")); got != want {
		t.Errorf("forks\n got %s\nwant %s", got, want)
	}
	for _, v := range field(detail, "versions").([]any) {
		if got := jsonv.Dumps(jsonv.Object{{Key: "base_id", Value: field(v, "base_id")},
			{Key: "base_version", Value: field(v, "base_version")}, {Key: "pulled", Value: field(v, "pulled")}}); got != `{"base_id":null,"base_version":null,"pulled":false}` {
			t.Errorf("base's version %s", got)
		}
	}

	_, _, detail = e.get(fmt.Sprintf("%s/%d", listPath, level))
	var pins []string
	for _, v := range field(detail, "versions").([]any) {
		pins = append(pins, fmt.Sprintf("%s %s %s %v", number(v, "version"), number(v, "base_id"), number(v, "base_version"), field(v, "pulled")))
	}
	if want := []string{fmt.Sprintf("2 %d 2 true", base), fmt.Sprintf("1 %d 1 false", base)}; !slices.Equal(pins, want) {
		t.Errorf("pins %q, want %q", pins, want)
	}
	if got := jsonv.Dumps(field(detail, "forks")); got != `[]` {
		t.Errorf("a fork's forks %s", got)
	}
	if field(detail, "behind") != false || jsonv.Dumps(field(detail, "changes")) != `[]` {
		t.Errorf("fork %s", jsonv.Dumps(detail))
	}

	_, _, detail = e.get(fmt.Sprintf("%s/%d", listPath, behind))
	if field(detail, "behind") != true || jsonv.Dumps(field(detail, "changes")) != `[{"key":"a","before":"1","after":"2"}]` {
		t.Errorf("behind fork %s", jsonv.Dumps(detail))
	}
}
