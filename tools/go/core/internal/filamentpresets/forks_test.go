package filamentpresets

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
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

func TestTheMirrorAnswerCarriesABehindForksChanges(t *testing.T) {
	e := newEnv(t)
	base := e.preset("3dfp", "Base", `{"name":"Base","a":"1"}`, `{"name":"Base","a":"2"}`)
	fork := e.fork("Fork", base, 1, []string{"a", "name"}, `{"name":"Fork","a":"9"}`)
	e.starter.answer = func(Write) (json.RawMessage, error) { return json.RawMessage(`"sent"`), nil }
	status, outcome := e.send(person, http.MethodPost, fmt.Sprintf("%s/%d/mirror", listPath, fork), "", ``)
	if status != http.StatusOK {
		t.Fatalf("%d %s", status, jsonv.Dumps(outcome))
	}
	if got, want := forkState(field(outcome, "preset").(jsonv.Object)), forkState(e.rowOf(fork)); got != want ||
		!strings.Contains(got, `"conflicts":["a"]`) {
		t.Errorf("mirror\n got %s\nlist %s", got, want)
	}
}

// gaugeBlobs is fakeBlobs whose OpenKey waits for release, counting the reads open at once.
type gaugeBlobs struct {
	*fakeBlobs
	mu        sync.Mutex
	open, max int
	release   chan struct{}
}

func (g *gaugeBlobs) OpenKey(ctx context.Context, key string) (io.ReadCloser, blobstore.Ref, error) {
	g.mu.Lock()
	g.open++
	g.max = max(g.max, g.open)
	g.mu.Unlock()
	<-g.release
	g.mu.Lock()
	g.open--
	g.mu.Unlock()
	return g.fakeBlobs.OpenKey(ctx, key)
}

func (g *gaugeBlobs) counts() (open, most int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.open, g.max
}

// Plan ruling 14: the fork reads of one request open at most forkReads base blobs at once.
func TestTheForkReadsHoldTheirBound(t *testing.T) {
	g := &gaugeBlobs{fakeBlobs: newFake(), release: make(chan struct{})}
	var rows []Row
	for i := range 3 * forkReads {
		pin, now := fmt.Sprintf(`{"name":"B%d","a":"1"}`, i), fmt.Sprintf(`{"name":"B%d","a":"2"}`, i)
		pinKey, _ := keyOf(pin)
		nowKey, _ := keyOf(now)
		g.put(pinKey, blob{body: packed(t, map[string]string{"file": pin})})
		g.put(nowKey, blob{body: packed(t, map[string]string{"file": now})})
		rows = append(rows, Row{Behind: true, OwnKeys: []string{"name"}, pinKey: pinKey, baseKey: nowKey})
	}
	// done holds the answer, and the cleanup closes release, so the goroutine ends on a
	// failed test too.
	done := make(chan []Row, 1)
	go func() { done <- withForkState(context.Background(), g, rows) }()
	var once sync.Once
	release := func() { once.Do(func() { close(g.release) }) }
	t.Cleanup(release)
	for deadline := time.Now().Add(10 * time.Second); ; {
		if open, _ := g.counts(); open == forkReads {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the reads never reached the bound")
		}
		time.Sleep(time.Millisecond)
	}
	// A read past the bound would start in this time.
	time.Sleep(50 * time.Millisecond)
	if _, most := g.counts(); most != forkReads {
		t.Errorf("%d reads at once, want %d", most, forkReads)
	}
	release()
	for _, r := range <-done {
		if changes, _ := json.Marshal(r.Changes); r.ChangesError != nil || string(changes) != `[{"key":"a","before":"1","after":"2"}]` {
			t.Errorf("%v %s", r.ChangesError, changes)
		}
	}
	if _, most := g.counts(); most != forkReads {
		t.Errorf("%d reads at once, want %d", most, forkReads)
	}
}

// A read cut short by the request's end is no store fault: it logs nothing. The same failure
// on a live request logs a warning per blob.
func TestAReadOfAGoneRequestLogsNothing(t *testing.T) {
	var logged bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logged, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	blobs := newFake()
	pin, now := `{"name":"B","a":"1"}`, `{"name":"B","a":"2"}`
	pinKey, _ := keyOf(pin)
	nowKey, _ := keyOf(now)
	for _, key := range []string{pinKey, nowKey} {
		blobs.put(key, blob{body: []byte("x"), openErr: errors.New("the store's connection broke")})
	}
	rows := []Row{{Behind: true, OwnKeys: []string{"name"}, pinKey: pinKey, baseKey: nowKey}}

	gone, cancel := context.WithCancel(context.Background())
	cancel()
	if got := withForkState(gone, blobs, slices.Clone(rows)); got[0].ChangesError == nil {
		t.Fatalf("a failed read set no changes_error")
	}
	if logged.Len() != 0 {
		t.Errorf("a gone request logged %q", logged.String())
	}
	withForkState(context.Background(), blobs, slices.Clone(rows))
	if n := strings.Count(logged.String(), "a fork's base document was not read"); n != 2 || !strings.Contains(logged.String(), "blob_key=") {
		t.Errorf("a live request logged %q", logged.String())
	}
}

// Plan ruling 12: ForkChanges names each process value by its dotted key, as Python's
// fork_changes does in the vectors.
func TestForkChangesFlattensProcessValues(t *testing.T) {
	seen := false
	for _, c := range casesOf(t, forkVectors(t), "behind") {
		atPin, now := member(c, "at_pin").(jsonv.Object), member(c, "now").(jsonv.Object)
		if !atPin.Has(processOverrides) && !now.Has(processOverrides) {
			continue
		}
		seen = true
		got, want := changesText(ForkChanges(atPin, now)), jsonv.Dumps(member(c, "changes"))
		if got != want || !strings.Contains(want, `"key":"`+processPrefix) {
			t.Errorf("%s: ForkChanges\n got %s\nwant %s", member(c, "name"), got, want)
		}
	}
	if !seen {
		t.Fatal("no fork vector holds process values")
	}
	doc := jsonv.MustParse(`{"name":"F","process_overrides":{"outer_wall_speed":"200","wall_loops":["2"]},"a":"1"}`).(jsonv.Object)
	want := `{"name":"F","process_overrides.outer_wall_speed":"200","process_overrides.wall_loops":["2"],"a":"1"}`
	if got := jsonv.Dumps(Flat(doc)); got != want {
		t.Errorf("Flat\n got %s\nwant %s", got, want)
	}
}
