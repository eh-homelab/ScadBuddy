package printgroups

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

const (
	fileA = int64(1_000_000_001)
	fileB = int64(1_000_000_002)
)

// fileApp serves the library file routes as caller, over a database whose library is the
// native one, with the print of archive 373 imported onto fileA (as print #373 is on prod)
// and fileB beside it.
type fileApp struct {
	*seed
	mux    *http.ServeMux
	caller auth.Caller
	header http.Header
}

func newFileApp(t *testing.T) *fileApp {
	a := &fileApp{seed: newSeed(t), mux: http.NewServeMux(),
		caller: auth.Caller{Kind: auth.KindPerson, Principal: "user:test#shop", SessionKind: "login"}}
	for _, p := range (&PrintGroups{Pool: a.pool}).LibraryFileRoutes() {
		h := p.Handler
		a.mux.Handle(p.Pattern, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			h.ServeHTTP(w, r.WithContext(auth.WithCaller(r.Context(), a.caller)))
		}))
	}
	a.exec(`INSERT INTO settings (name, value) VALUES ('library_backend', '"native"')`)
	a.file(fileA, "elfdoha.3mf")
	a.file(fileB, "elfdoha-v2.3mf")
	a.link("library:1000000001", 373, "import", nil, 1)
	return a
}

func (a *fileApp) file(id int64, name string) {
	a.t.Helper()
	a.exec(`INSERT INTO library_files (id, name, size, sha256, blob_key, media_type) OVERRIDING SYSTEM VALUE
		VALUES ($1, $2, 1, 'x', $3, 'model/3mf')`, id, name, fmt.Sprintf("k-%d", id))
}

func (a *fileApp) call(method, path, body string) (int, map[string]any) {
	a.t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	for k, v := range a.header {
		req.Header[k] = v
	}
	w := httptest.NewRecorder()
	a.mux.ServeHTTP(w, req)
	out := map[string]any{}
	_ = json.Unmarshal(w.Body.Bytes(), &out)
	return w.Code, out
}

func (a *fileApp) put(archive, body string) (int, map[string]any) {
	return a.call("PUT", "/api/v1/prints/"+archive+"/library-file", body)
}

func (a *fileApp) count(sql string, args ...any) int {
	a.t.Helper()
	var n int
	if err := a.pool.QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		a.t.Fatal(err)
	}
	return n
}

func linked(body map[string]any) map[string]any {
	f, _ := body["library_file"].(map[string]any)
	return f
}

// A person links a print to a library file: the link is the file's association (the file is
// the source_of archive:<id>), and the GET answers it beside the file the print's own record
// names. The same PUT again writes nothing: the link keeps its id and who made it.
func TestAPersonLinksAPrintToALibraryFile(t *testing.T) {
	a := newFileApp(t)
	if code, body := a.call("GET", "/api/v1/prints/373/library-file", ""); code != 200 || body["library_file"] != nil ||
		body["recorded_library_file_id"] != float64(fileA) || body["native"] != true || body["recorded_linkable"] != true {
		t.Fatalf("before: %d %v", code, body)
	}
	code, body := a.put("373", `{"library_file_id": 1000000001}`)
	f := linked(body)
	if code != 200 || f == nil || f["id"] != float64(fileA) || f["name"] != "elfdoha.3mf" || body["archive_id"] != float64(373) {
		t.Fatalf("set: %d %v", code, body)
	}
	by, _ := f["linked_by"].(map[string]any)
	if by["kind"] != "browser" || by["principal"] != "user:test#shop" {
		t.Errorf("linked_by %v", by)
	}
	if n := a.count(`SELECT count(*) FROM library_file_associations
		WHERE library_file_id = $1 AND target = 'archive:373' AND relation = 'source_of' AND target_file_id IS NULL`, fileA); n != 1 {
		t.Errorf("%d association rows", n)
	}
	a.caller = auth.Caller{Kind: auth.KindPerson, Principal: "user:test#other", SessionKind: "login"}
	code, again := a.put("373", `{"library_file_id": 1000000001}`)
	g := linked(again)
	if code != 200 || g == nil || g["association_id"] != f["association_id"] || g["linked_at"] != f["linked_at"] ||
		g["linked_by"].(map[string]any)["principal"] != "user:test#shop" {
		t.Errorf("sent again: %d %v, first %v", code, again, body)
	}
	if code, read := a.call("GET", "/api/v1/prints/373/library-file", ""); code != 200 ||
		linked(read)["association_id"] != f["association_id"] {
		t.Errorf("read: %d %v", code, read)
	}
}

// Another file replaces the link, so a print has one; null removes it and leaves the print's
// own record as it was.
func TestALinkIsChangedAndRemoved(t *testing.T) {
	a := newFileApp(t)
	a.put("373", `{"library_file_id": 1000000001}`)
	code, body := a.put("373", `{"library_file_id": 1000000002}`)
	if code != 200 || linked(body)["id"] != float64(fileB) {
		t.Fatalf("change: %d %v", code, body)
	}
	if n := a.count(`SELECT count(*) FROM library_file_associations WHERE target = 'archive:373'`); n != 1 {
		t.Errorf("%d rows after the change", n)
	}
	code, body = a.put("373", `{"library_file_id": null}`)
	if code != 200 || body["library_file"] != nil || body["recorded_library_file_id"] != float64(fileA) {
		t.Fatalf("remove: %d %v", code, body)
	}
	if n := a.count(`SELECT count(*) FROM library_file_associations WHERE target = 'archive:373'`); n != 0 {
		t.Errorf("%d rows after the remove", n)
	}
	if n := a.count(`SELECT count(*) FROM print_links WHERE archive_id = 373 AND subject = 'library:1000000001'`); n != 1 {
		t.Errorf("the print's own link went: %d", n)
	}
	// A remove with nothing linked answers the same.
	if code, body := a.put("373", `{"library_file_id": null}`); code != 200 || body["library_file"] != nil {
		t.Errorf("remove again: %d %v", code, body)
	}
}

// Each refusal is a typed problem, and none writes a row.
func TestALinkIsRefused(t *testing.T) {
	a := newFileApp(t)
	a.file(1_000_000_003, "trashed.3mf")
	a.exec(`UPDATE library_files SET deleted_at = now() WHERE id = 1000000003`)
	a.file(1_000_000_004, "copy.3mf")
	a.exec(`UPDATE library_files SET print_subject = 'output:o1' WHERE id = 1000000004`)
	for _, c := range []struct {
		name, archive, body string
		code                int
		reason              string
	}{
		{"no print", "374", `{"library_file_id": 1000000001}`, 404, "print_not_found"},
		{"no file", "373", `{"library_file_id": 1000000099}`, 422, "library_file_not_found"},
		{"a Bambuddy file's id", "373", `{"library_file_id": 6}`, 422, "library_file_not_found"},
		{"a trashed file", "373", `{"library_file_id": 1000000003}`, 422, "library_file_not_found"},
		{"a per-print copy", "373", `{"library_file_id": 1000000004}`, 422, "library_file_per_print"},
		{"no field", "373", `{}`, 422, ""},
		{"a text", "373", `{"library_file_id": "1000000001"}`, 422, ""},
		{"another field", "373", `{"library_file_id": 1000000001, "note": "x"}`, 422, ""},
		{"a bad archive", "0", `{"library_file_id": 1000000001}`, 422, ""},
	} {
		code, body := a.put(c.archive, c.body)
		if code != c.code || (c.reason != "" && body["reason"] != c.reason) {
			t.Errorf("%s: %d %v", c.name, code, body)
		}
	}
	if code, body := a.call("GET", "/api/v1/prints/374/library-file", ""); code != 404 || body["reason"] != "print_not_found" {
		t.Errorf("GET of no print: %d %v", code, body)
	}
	a.exec(`UPDATE settings SET value = '"bambuddy"' WHERE name = 'library_backend'`)
	if code, body := a.put("373", `{"library_file_id": 1000000001}`); code != 409 || body["reason"] != "library_not_native" {
		t.Errorf("on Bambuddy's library: %d %v", code, body)
	}
	if n := a.count(`SELECT count(*) FROM library_file_associations`); n != 0 {
		t.Errorf("a refusal wrote %d rows", n)
	}
	// The page reads native to leave the section out on Bambuddy's library.
	if code, body := a.call("GET", "/api/v1/prints/373/library-file", ""); code != 200 || body["native"] != false {
		t.Errorf("GET on Bambuddy's library: %d %v", code, body)
	}
}

// A trashed file's link is hidden, as every association of a trashed file is, and shows
// again once the file is restored.
func TestATrashedFilesLinkIsHidden(t *testing.T) {
	a := newFileApp(t)
	a.put("373", `{"library_file_id": 1000000001}`)
	a.exec(`UPDATE library_files SET deleted_at = now() WHERE id = $1`, fileA)
	if code, body := a.call("GET", "/api/v1/prints/373/library-file", ""); code != 200 || body["library_file"] != nil {
		t.Errorf("trashed: %d %v", code, body)
	}
	a.exec(`UPDATE library_files SET deleted_at = NULL WHERE id = $1`, fileA)
	if code, body := a.call("GET", "/api/v1/prints/373/library-file", ""); code != 200 || linked(body)["id"] != float64(fileA) {
		t.Errorf("restored: %d %v", code, body)
	}
}

// A print of an output has no recorded library file; a person still links one.
func TestAnOutputsPrintIsLinked(t *testing.T) {
	a := newFileApp(t)
	a.output("o1", "keychain", "Keychain")
	a.link("output:o1", 101, "content_hash", nil, 1)
	code, body := a.put("101", `{"library_file_id": 1000000002}`)
	if code != 200 || body["recorded_library_file_id"] != nil || linked(body)["id"] != float64(fileB) {
		t.Fatalf("%d %v", code, body)
	}
}

// The agent's call names the agent principal and session its author headers give, as
// orders/actor.py current_actor does; a person's or another service's request cannot name
// one, and a malformed header is refused from any caller, as core/authorship.py author_from
// refuses it before the caller is read.
func TestTheAgentsLinkNamesTheAgent(t *testing.T) {
	a := newFileApp(t)
	person := a.caller
	a.header = http.Header{}
	a.header.Set("X-ScadBuddy-Agent-Author", "token:p1")
	a.header.Set("X-ScadBuddy-Agent-Author-Session", "s-1")
	code, body := a.put("373", `{"library_file_id": 1000000001}`)
	by, _ := linked(body)["linked_by"].(map[string]any)
	if code != 200 || by["kind"] != "browser" || by["principal"] != "user:test#shop" {
		t.Errorf("a person's request: %d %v", code, body)
	}
	a.put("373", `{"library_file_id": null}`)
	a.caller = auth.Caller{Kind: auth.KindService, Service: &auth.Service{Caller: "agent"}}
	code, body = a.put("373", `{"library_file_id": 1000000001}`)
	by, _ = linked(body)["linked_by"].(map[string]any)
	if code != 200 || by["kind"] != "agent" || by["principal"] != "token:p1" || by["session"] != "s-1" || by["run_id"] != nil {
		t.Errorf("the agent's: %d %v", code, body)
	}
	// Another service's headers name no author (auth/authorship_rule.py: only the agent's
	// stand here).
	a.put("373", `{"library_file_id": null}`)
	a.caller = auth.Caller{Kind: auth.KindService, Service: &auth.Service{Caller: "projects"}}
	code, body = a.put("373", `{"library_file_id": 1000000001}`)
	by, _ = linked(body)["linked_by"].(map[string]any)
	if code != 200 || by["kind"] != "browser" || by["principal"] != nil {
		t.Errorf("another service's: %d %v", code, body)
	}
	// A malformed header, an empty one included, is a 400 that writes nothing, from any
	// caller.
	a.put("373", `{"library_file_id": null}`)
	callers := map[string]auth.Caller{
		"a person":        person,
		"the agent":       {Kind: auth.KindService, Service: &auth.Service{Caller: "agent"}},
		"another service": {Kind: auth.KindService, Service: &auth.Service{Caller: "projects"}},
	}
	for who, caller := range callers {
		a.caller = caller
		for name, value := range map[string]string{
			"X-ScadBuddy-Agent-Author":         "token p1",
			"X-ScadBuddy-Agent-Tool":           "a tool",
			"X-ScadBuddy-Agent-Author-Session": "s.1",
			"X-ScadBuddy-Flow-Run":             "",
		} {
			a.header = http.Header{}
			a.header.Set("X-ScadBuddy-Agent-Author", "token:p1")
			a.header.Set(name, value)
			if code, body := a.put("373", `{"library_file_id": 1000000001}`); code != 400 || body["reason"] != "invalid_author" {
				t.Errorf("%s, malformed %s: %d %v", who, name, code, body)
			}
			if code, body := a.call("GET", "/api/v1/prints/373/library-file", ""); code != 400 || body["reason"] != "invalid_author" {
				t.Errorf("%s's GET, malformed %s: %d %v", who, name, code, body)
			}
		}
	}
	if n := a.count(`SELECT count(*) FROM library_file_associations`); n != 0 {
		t.Errorf("a malformed header wrote %d rows", n)
	}
	// The headers are read before the route's own checks: a bad body, a print no row names
	// and a GET are each a 400 too.
	a.caller = person
	a.header = http.Header{}
	a.header.Set("X-ScadBuddy-Agent-Author", "token p1")
	for name, call := range map[string]func() (int, map[string]any){
		"a bad body":    func() (int, map[string]any) { return a.put("373", `{"library_file_id": "x"}`) },
		"another print": func() (int, map[string]any) { return a.put("999999", `{"library_file_id": 1000000001}`) },
		"a GET":         func() (int, map[string]any) { return a.call("GET", "/api/v1/prints/373/library-file", "") },
	} {
		if code, body := call(); code != 400 || body["reason"] != "invalid_author" {
			t.Errorf("%s with a malformed header: %d %v", name, code, body)
		}
	}
	// A tool alone labels nothing, so it is not read; a session alone names the agent.
	a.caller = callers["the agent"]
	a.header = http.Header{}
	a.header.Set("X-ScadBuddy-Agent-Tool", "a tool")
	code, body = a.put("373", `{"library_file_id": 1000000001}`)
	by, _ = linked(body)["linked_by"].(map[string]any)
	if code != 200 || by["kind"] != "browser" {
		t.Errorf("a tool alone: %d %v", code, body)
	}
	a.put("373", `{"library_file_id": null}`)
	a.header = http.Header{}
	a.header.Set("X-ScadBuddy-Agent-Author-Session", "s-2")
	code, body = a.put("373", `{"library_file_id": 1000000001}`)
	by, _ = linked(body)["linked_by"].(map[string]any)
	if code != 200 || by["kind"] != "agent" || by["principal"] != nil || by["session"] != "s-2" {
		t.Errorf("a session alone: %d %v", code, body)
	}
}

// The link goes with the print's last link (a model's delete, a library file's purge), and
// stays while another link names the print. The table holds at most one link per print and
// only as source_of.
func TestTheLinkGoesWithThePrint(t *testing.T) {
	a := newFileApp(t)
	a.link("model:elf", 373, "import", nil, 1)
	a.put("373", `{"library_file_id": 1000000002}`)
	a.exec(`DELETE FROM print_links WHERE archive_id = 373 AND subject = 'model:elf'`)
	if n := a.count(`SELECT count(*) FROM library_file_associations WHERE target = 'archive:373'`); n != 1 {
		t.Fatalf("one link of two went: %d rows", n)
	}
	a.exec(`DELETE FROM print_links WHERE archive_id = 373`)
	if n := a.count(`SELECT count(*) FROM library_file_associations WHERE target = 'archive:373'`); n != 0 {
		t.Errorf("the last link went: %d rows", n)
	}
	ctx := context.Background()
	if _, err := a.pool.Exec(ctx, `INSERT INTO library_file_associations (library_file_id, target, relation, created_by)
		VALUES ($1, 'archive:5', 'related_to', '{"kind":"browser"}')`, fileA); err == nil {
		t.Error("a print target took related_to")
	}
	a.exec(`INSERT INTO library_file_associations (library_file_id, target, relation, created_by)
		VALUES ($1, 'archive:5', 'source_of', '{"kind":"browser"}')`, fileA)
	if _, err := a.pool.Exec(ctx, `INSERT INTO library_file_associations (library_file_id, target, relation, created_by)
		VALUES ($1, 'archive:5', 'source_of', '{"kind":"browser"}')`, fileB); err == nil {
		t.Error("a print took a second library file")
	}
	if _, err := a.pool.Exec(ctx, `INSERT INTO library_file_associations (library_file_id, target, target_file_id, relation, created_by)
		VALUES ($1, 'archive:6', $2, 'source_of', '{"kind":"browser"}')`, fileA, fileB); err == nil {
		t.Error("a print target took a target file")
	}
}

// The recorded file is linkable only while a PUT would take it: not in the trash, and not
// the copy one print run laid out, which the page then does not suggest.
func TestTheRecordedFileIsLinkableOnlyWhenAPutTakesIt(t *testing.T) {
	a := newFileApp(t)
	linkable := func(name string, want bool) {
		t.Helper()
		code, body := a.call("GET", "/api/v1/prints/373/library-file", "")
		if code != 200 || body["recorded_library_file_id"] != float64(fileA) || body["recorded_linkable"] != want {
			t.Errorf("%s: %d %v", name, code, body)
		}
	}
	a.exec(`UPDATE library_files SET print_subject = 'output:o1' WHERE id = $1`, fileA)
	linkable("a print run's copy", false)
	if code, body := a.put("373", `{"library_file_id": 1000000001}`); code != 422 || body["reason"] != "library_file_per_print" {
		t.Errorf("the PUT of a print run's copy: %d %v", code, body)
	}
	a.exec(`UPDATE library_files SET print_subject = NULL, deleted_at = now() WHERE id = $1`, fileA)
	linkable("a trashed file", false)
	a.exec(`UPDATE library_files SET deleted_at = NULL WHERE id = $1`, fileA)
	linkable("the live file", true)
	// On another backend a PUT links nothing (409 library_not_native), so the file is not
	// offered.
	a.exec(`UPDATE settings SET value = '"bambuddy"' WHERE name = 'library_backend'`)
	linkable("another backend", false)
}
