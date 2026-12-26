package main

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/blobstore"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// A session's files (#8612, internal/fleet/files.go): fleetd writes transcripts and session
// files to the bucket at readable keys, in plain text; a person, their transcripts token, or a
// service they granted reads them; the fleet token never reads a byte back.

const filesBase = "/api/v1/fleet"

type filesAPI struct {
	*api
	bucket *objects
	// fleetToken is alice's machine's fleet token; cookie is alice signed in herself.
	fleetToken, cookie string
	session            string
	// blobs is the blob store the routes write, for the retention's tests (#9617).
	blobs *blobstore.Blobs
}

func newFilesAPI(t *testing.T) *filesAPI {
	t.Helper()
	return newFilesAPIIn(t, "fleet,fleet-files")
}

// newFilesAPIIn is newFilesAPI with core's areas.
func newFilesAPIIn(t *testing.T, areas string) *filesAPI {
	t.Helper()
	pool := testdb.New(t)
	key := filepath.Join(t.TempDir(), "kek")
	if err := os.WriteFile(key, []byte(base64.StdEncoding.EncodeToString(make([]byte, 32))+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	keys, err := seal.LoadKeys(func(name string) string { return map[string]string{seal.Variable: key}[name] })
	if err != nil {
		t.Fatal(err)
	}
	bucket := &objects{kept: map[string][]byte{}}
	store := httptest.NewServer(bucket)
	t.Cleanup(store.Close)
	env := map[string]string{
		"SCADBUDDY_STORE_BACKEND": "s3", "SCADBUDDY_STORE_S3_ENDPOINT": store.URL,
		"SCADBUDDY_STORE_S3_BUCKET": "b", "SCADBUDDY_STORE_S3_PREFIX": "t",
		"SCADBUDDY_STORE_S3_ACCESS_KEY_ID": "k", "SCADBUDDY_STORE_S3_SECRET_ACCESS_KEY": "s",
	}
	lookupEnv := func(name string) (string, bool) { v, ok := env[name]; return v, ok }
	router, err := newRouter(pool, http.NotFoundHandler(), keys, areas, "", callerPackages, nil, lookupEnv, nil,
		withJWKSFetch(frontDoorJWKS(t)))
	if err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	a := &api{t: t, pool: pool, url: server.URL}
	a.token = a.credential("agent", "api", "crud.agent")
	f := &filesAPI{api: a, bucket: bucket, session: uuid(), blobs: blobstore.New(pool, keys, lookupEnv, nil)}
	f.fleetToken, _ = accessToken(a, "fleet")
	f.cookie = signIn(a, alice)
	// Uploads are off by default (fleet_session_files_upload); these tests turn them on.
	f.uploads(true)
	expect(t, f.rotator("PUT", "/machines/"+machineID, machineBody()).status, 200)
	expect(t, f.rotator("PUT", onMachine+f.session, sessionBody()).status, 200)
	return f
}

// signIn is a live login session of principal, as its cookie's value.
func signIn(a *api, principal string) string {
	a.t.Helper()
	token := strings.Repeat(string(rune('a'+len(principal)%26)), 43)
	a.sql(`INSERT INTO auth_sessions (id_hash, principal, issuer, subject, kind, created_at, last_seen_at,
		idle_expires_at, absolute_expires_at) VALUES (sha256($1::bytea), $2, 'i', 's', 'login', now(), now(),
		now() + interval '1 day', now() + interval '2 days')`, []byte(token), principal)
	return token
}

func cookie(value string) func(*http.Request) {
	return func(r *http.Request) {
		r.Header.Del("Authorization")
		r.Header.Set("Cookie", "__Host-scadbuddy_session="+value)
	}
}

// uploads writes the setting fleet_session_files_upload as the API does.
func (f *filesAPI) uploads(on bool) {
	f.t.Helper()
	f.sql(`INSERT INTO settings (name, value) VALUES ('fleet_session_files_upload', to_jsonb($1::boolean))
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, on)
}

func (f *filesAPI) rotator(method, path, body string) answer {
	f.t.Helper()
	return f.do(method, rotatorBase+path, body, bearer(f.fleetToken))
}

func sum(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

// upload sends one chunk or file of the session as fleetd does: begin, PUT, commit. It
// answers the commit, or the begin when that already says recorded or refuses.
func (f *filesAPI) upload(path string, generation, offset int64, body []byte, mediaType string) answer {
	f.t.Helper()
	files := onMachine + f.session + "/files"
	begin := f.rotator("POST", files+"/uploads", object("path", path, "generation", generation, "offset", offset,
		"size", len(body), "sha256", sum(body), "media_type", mediaType))
	if begin.status != 200 || begin.body["recorded"] == true {
		return begin
	}
	up := begin.body["upload"].(map[string]any)
	req, _ := http.NewRequest("PUT", up["url"].(string), strings.NewReader(string(body)))
	for k, v := range up["headers"].(map[string]any) {
		req.Header.Set(k, v.(string))
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	res.Body.Close()
	return f.rotator("POST", files+"/commits", object("path", path, "generation", generation, "offset", offset,
		"upload_id", up["upload_id"]))
}

func (f *filesAPI) object(name string) (string, bool) {
	f.bucket.mu.Lock()
	defer f.bucket.mu.Unlock()
	b, ok := f.bucket.kept["/b/t/"+name]
	return string(b), ok
}

func (f *filesAPI) read(path, query string, with func(*http.Request)) answer {
	f.t.Helper()
	return f.do("GET", filesBase+"/sessions/"+f.session+"/files/"+path+query, "", with)
}

func TestATranscriptIsStoredAsReadableJSONLChunks(t *testing.T) {
	f := newFilesAPI(t)
	one, two := []byte("{\"a\":1}\n{\"b\":2}\n"), []byte("{\"c\":3}\n")
	got := f.upload("transcript.jsonl", 0, 0, one, "")
	expect(t, got.status, 200)
	expect(t, got.body["uploaded_bytes"], float64(len(one)))
	expect(t, f.upload("transcript.jsonl", 0, int64(len(one)), two, "").status, 200)
	sub := []byte("{\"agent\":true}\n")
	expect(t, f.upload("subagents/agent-a1b2.jsonl", 0, 0, sub, "").status, 200)

	// The objects are plain JSONL at readable keys: a consumer globs the session's dir.
	for name, want := range map[string][]byte{
		"fleet/sessions/" + f.session + "/transcript/0/00000000000000000000.jsonl":           one,
		"fleet/sessions/" + f.session + "/transcript/0/00000000000000000016.jsonl":           two,
		"fleet/sessions/" + f.session + "/subagents/agent-a1b2/0/00000000000000000000.jsonl": sub,
	} {
		if got, ok := f.object(name); !ok || got != string(want) {
			t.Fatalf("%s: %q %v", name, got, ok)
		}
	}
	expect(t, f.count(`SELECT count(*) FROM fleet_session_file_chunks`), 3)

	// The owner reads it whole, and from an offset to follow it.
	whole := f.read("content", "?path=transcript.jsonl", cookie(f.cookie))
	expect(t, whole.status, 200)
	expect(t, whole.raw, string(one)+string(two))
	expect(t, whole.header.Get("X-Fleet-Generation"), "0")
	tail := f.read("content", "?path=transcript.jsonl&offset=8", cookie(f.cookie))
	expect(t, tail.raw, string(one[8:])+string(two))
	expect(t, f.read("content", "?path=transcript.jsonl&offset=999", cookie(f.cookie)).status, 416)

	// And gets a presigned GET of each object.
	urls := f.read("urls", "?path=transcript.jsonl", cookie(f.cookie))
	expect(t, urls.status, 200)
	objs := urls.body["objects"].([]any)
	expect(t, len(objs), 2)
	res, err := http.Get(objs[1].(map[string]any)["url"].(string))
	if err != nil {
		t.Fatal(err)
	}
	b, _ := io.ReadAll(res.Body)
	res.Body.Close()
	expect(t, string(b), string(two))

	list := f.do("GET", filesBase+"/sessions?session_id="+f.session, "", cookie(f.cookie))
	expect(t, list.status, 200)
	sessions := list.body["sessions"].([]any)
	expect(t, len(sessions), 1)
	expect(t, len(sessions[0].(map[string]any)["files"].([]any)), 2)
}

// A live session's transcript is many small chunks (#11472): an events page fetches them in
// parallel, within a bound, and still answers the events in the transcript's order.
func TestAnEventsPageFetchesSmallChunksInParallel(t *testing.T) {
	const chunks = 40
	f := newFilesAPI(t)
	offset := int64(0)
	for i := range chunks {
		line := []byte(fmt.Sprintf(`{"type":"user","uuid":"%s","timestamp":"2026-11-29T23:41:00.000Z",`+
			`"message":{"role":"user","content":"message %d"}}`+"\n", uuid(), i))
		expect(t, f.upload("transcript.jsonl", 0, offset, line, "").status, 200)
		offset += int64(len(line))
	}
	// Each GET waits until another one is in flight; one at a time, the first gives up.
	var (
		mu         sync.Mutex
		now, most  int
		inParallel = make(chan struct{})
	)
	f.bucket.mu.Lock()
	f.bucket.onGet = func() func() {
		mu.Lock()
		now++
		if now == 2 && most < 2 {
			close(inParallel)
		}
		most = max(most, now)
		mu.Unlock()
		select {
		case <-inParallel:
		case <-time.After(5 * time.Second):
		}
		return func() {
			mu.Lock()
			now--
			mu.Unlock()
		}
	}
	f.bucket.mu.Unlock()

	page := func(query string) ([]string, answer) {
		got := f.do("GET", filesBase+"/sessions/"+f.session+"/events"+query, "", cookie(f.cookie))
		expect(t, got.status, 200)
		var texts []string
		for _, e := range got.body["events"].([]any) {
			texts = append(texts, e.(map[string]any)["text"].(string))
		}
		return texts, got
	}
	first, got := page("?limit=25")
	mu.Lock()
	if most < 2 || most > blobstore.IdleConns {
		t.Errorf("%d chunks were fetched at once", most)
	}
	mu.Unlock()
	expect(t, got.body["more"], true)
	rest, end := page("?limit=25&after=" + got.body["next"].(string))
	expect(t, end.body["more"], false)
	expect(t, len(first), 25)
	all := append(first, rest...)
	expect(t, len(all), chunks)
	for i, text := range all {
		expect(t, text, fmt.Sprintf("message %d", i))
	}
}

// A chunk whose object is other bytes fails the page alike, whether it is small enough to be fetched
// ahead or is streamed, and whether the page starts at the chunk or inside it (#11476). The page reads
// to the chunk's end: the store's check is told only there.
func TestAnEventsPageOfAWrongObjectFailsAlikeAtAnySize(t *testing.T) {
	line := said("user", "2026-12-01T10:00:00Z", strings.Repeat("a word ", 1000))
	for name, lines := range map[string]int{"small": 2, "large": 100} {
		f := newFilesAPI(t)
		body := strings.Repeat(line, lines)
		expect(t, len(body) > 256<<10, name == "large")
		expect(t, f.upload("transcript.jsonl", 0, 0, []byte(body), "").status, 200)
		events := filesBase + "/sessions/" + f.session + "/events"
		whole := "?limit=500"
		inside := fmt.Sprintf("%s&after=0:%d", whole, len(line))
		for _, query := range []string{whole, inside} {
			expect(t, f.do("GET", events+query, "", cookie(f.cookie)).status, 200)
		}
		f.bucket.mu.Lock()
		for key, kept := range f.bucket.kept {
			f.bucket.kept[key] = []byte(strings.ReplaceAll(string(kept), "word", "wave"))
		}
		f.bucket.mu.Unlock()
		for _, query := range []string{whole, inside} {
			got := f.do("GET", events+query, "", cookie(f.cookie))
			if got.status != 500 {
				t.Errorf("%s chunk, %q: status %d", name, query, got.status)
			}
		}
	}
}

func TestATranscriptChunkIsIdempotentAndInOrder(t *testing.T) {
	f := newFilesAPI(t)
	one := []byte("{\"a\":1}\n")
	expect(t, f.upload("transcript.jsonl", 0, 0, one, "").status, 200)
	// The same chunk again is recorded as it is.
	again := f.upload("transcript.jsonl", 0, 0, one, "")
	expect(t, again.status, 200)
	expect(t, again.body["recorded"], true)
	// Other bytes at a recorded offset, or a gap, are refused.
	other := f.upload("transcript.jsonl", 0, 0, []byte("{\"z\":9}\n"), "")
	expect(t, other.status, 409)
	expect(t, other.body["reason"], "chunk-differs")
	gap := f.upload("transcript.jsonl", 0, 100, []byte("{}\n"), "")
	expect(t, gap.status, 409)
	expect(t, gap.body["reason"], "offset-mismatch")
	skip := f.upload("transcript.jsonl", 2, 0, []byte("{}\n"), "")
	expect(t, skip.body["reason"], "offset-mismatch")
	expect(t, f.count(`SELECT count(*) FROM fleet_session_file_chunks`), 1)

	// A file that shrank or was rewritten starts the next generation at 0; the old stays.
	rewritten := []byte("{\"new\":1}\n")
	gen := f.upload("transcript.jsonl", 1, 0, rewritten, "")
	expect(t, gen.status, 200)
	expect(t, gen.body["generation"], float64(1))
	expect(t, f.read("content", "?path=transcript.jsonl", cookie(f.cookie)).raw, string(rewritten))
	if _, ok := f.object("fleet/sessions/" + f.session + "/transcript/0/00000000000000000000.jsonl"); !ok {
		t.Fatal("the old generation's object is gone")
	}

	// A restart resumes from core's states: where each upload stands, and never a byte.
	states := f.rotator("GET", "/machines/"+machineID+"/files", "")
	expect(t, states.status, 200)
	list := states.body["files"].([]any)
	expect(t, len(list), 1)
	s := list[0].(map[string]any)
	expect(t, s["generation"], float64(1))
	expect(t, s["uploaded_bytes"], float64(len(rewritten)))
	expect(t, s["last_chunk"].(map[string]any)["sha256"], sum(rewritten))
	if strings.Contains(states.raw, "new") {
		t.Fatalf("a state carries the file's bytes: %s", states.raw)
	}
	// One session's alone, for a session that a person archives or refreshes.
	countOf := func(session string) int {
		got := f.rotator("GET", "/machines/"+machineID+"/files?session_id="+session, "")
		expect(t, got.status, 200)
		return len(got.body["files"].([]any))
	}
	expect(t, countOf(f.session), 1)
	expect(t, countOf("ffffffff-ffff-4fff-8fff-ffffffffffff"), 0)
	expect(t, f.rotator("GET", "/machines/"+machineID+"/files?session_id=x", "").status, 422)
}

func TestASessionFileIsOneObjectWithItsType(t *testing.T) {
	f := newFilesAPI(t)
	png := []byte("\x89PNG not really")
	got := f.upload("uploads/0deb3e38-image.png", 0, 0, png, "image/png")
	expect(t, got.status, 200)
	if obj, ok := f.object("fleet/sessions/" + f.session + "/files/uploads/0deb3e38-image.png"); !ok || obj != string(png) {
		t.Fatal(obj, ok)
	}
	// The same bytes again are recorded; new bytes replace the object.
	expect(t, f.upload("uploads/0deb3e38-image.png", 0, 0, png, "image/png").body["recorded"], true)
	changed := []byte("\x89PNG changed")
	again := f.upload("uploads/0deb3e38-image.png", 0, 0, changed, "image/png")
	expect(t, again.status, 200)
	expect(t, again.body["file_sha256"], sum(changed))
	content := f.read("content", "?path=uploads/0deb3e38-image.png", cookie(f.cookie))
	expect(t, content.raw, string(changed))
	expect(t, content.header.Get("Content-Type"), "image/png")
	// What Claude Code keeps beside a session (#11879).
	for _, dir := range []string{"tool-results", "images", "plans", "task-lists", "mcp-tasks", "set-aside", "memory", "remote-control"} {
		for _, path := range []string{dir + "/toolu_01.txt", dir + "/topics/go.md"} {
			expect(t, f.upload(path, 0, 0, []byte(path), "text/plain").status, 200)
			expect(t, f.read("content", "?path="+path, cookie(f.cookie)).raw, path)
		}
	}
	for _, bad := range []string{"uploads/../x", "file-history/x", "scratchpad/a\x01b", "/etc/passwd", "memory", "plans/", "images/../x", "memory/sub/../x", "xplans/a"} {
		expect(t, f.upload(bad, 0, 0, png, "image/png").status, 422)
	}
}

func TestTheFleetTokenWritesAndNeverReads(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte("{}\n"), "").status, 200)
	for _, path := range []string{"/sessions", "/sessions/" + f.session + "/files/content?path=transcript.jsonl",
		"/sessions/" + f.session + "/files/urls?path=transcript.jsonl"} {
		got := f.do("GET", filesBase+path, "", bearer(f.fleetToken))
		expect(t, got.status, 403)
		expect(t, got.body["reason"], "out_of_scope")
	}
	// Nor does the in-cluster worker's credential.
	worker := f.credential("fleet-rotator", "crud.fleet-rotator")
	expect(t, f.do("GET", filesBase+"/sessions", "", bearer(worker)).status, 403)
}

func TestOnlyThePersonAndThoseTheyGrantRead(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte("{\"secret\":1}\n"), "").status, 200)
	content := "/sessions/" + f.session + "/files/content?path=transcript.jsonl"
	agent := f.credential("agent", "api", "crud.agent")
	chat := f.credential("fleet", "crud.fleet")
	read, _ := accessToken(f.api, "read")
	write, _ := accessToken(f.api, "write")
	for name, who := range map[string]func(*http.Request){
		"agent": bearer(agent), "fleet chat": bearer(chat), "read token": bearer(read), "write token": bearer(write),
		"signed out": func(r *http.Request) { r.Header.Del("Authorization") },
	} {
		got := f.do("GET", filesBase+content, "", who)
		if got.status != 403 {
			t.Fatalf("%s: %d %s", name, got.status, got.raw)
		}
	}
	// Another person reads none of alice's sessions.
	bob := signIn(f.api, "user:https://idp.example#bob")
	expect(t, f.do("GET", filesBase+content, "", cookie(bob)).status, 404)
	list := f.do("GET", filesBase+"/sessions", "", cookie(bob))
	expect(t, len(list.body["sessions"].([]any)), 0)

	// Alice's transcripts token reads; it reaches nothing else.
	reader, _ := accessToken(f.api, "transcripts")
	expect(t, f.do("GET", filesBase+content, "", bearer(reader)).status, 200)
	got := f.rotator("GET", "/machines/"+machineID+"/files", "")
	expect(t, got.status, 200)
	expect(t, f.do("GET", rotatorBase+"/machines/"+machineID+"/files", "", bearer(reader)).status, 403)
	expect(t, f.do("GET", filesBase+"/transcript-grants", "", bearer(reader)).status, 403)
	expect(t, f.do("GET", fleetBase+"/agents", "", bearer(reader)).status, 403)

	// Alice grants the agent; it reads hers, and loses it when she takes the grant back.
	expect(t, f.do("PUT", filesBase+"/transcript-grants/agent", "", cookie(f.cookie)).status, 200)
	expect(t, f.do("PUT", filesBase+"/transcript-grants/agent", "", bearer(agent)).status, 403)
	expect(t, f.do("GET", filesBase+content, "", bearer(agent)).raw, "{\"secret\":1}\n")
	expect(t, f.do("GET", filesBase+content, "", bearer(chat)).status, 403)
	grants := f.do("GET", filesBase+"/transcript-grants", "", cookie(f.cookie))
	expect(t, len(grants.body["grants"].([]any)), 1)
	expect(t, f.do("PUT", filesBase+"/transcript-grants/fleet-rotator", "", cookie(f.cookie)).status, 422)
	expect(t, f.do("DELETE", filesBase+"/transcript-grants/agent", "", cookie(f.cookie)).status, 200)
	expect(t, f.do("GET", filesBase+content, "", bearer(agent)).status, 403)
}

func TestAnotherMachineWritesNoFileOfASessionItDoesNotHave(t *testing.T) {
	f := newFilesAPI(t)
	other := "6" + machineID[1:]
	token, _ := accessToken(f.api, "fleet")
	expect(t, f.do("PUT", rotatorBase+"/machines/"+other, machineBody(), bearer(token)).status, 200)
	begin := object("path", "transcript.jsonl", "generation", 0, "offset", 0, "size", 3, "sha256", sum([]byte("{}\n")))
	// Alice's machine's own path, with another machine's token.
	got := f.do("POST", rotatorBase+onMachine+f.session+"/files/uploads", begin, bearer(token))
	expect(t, got.status, 403)
	got = f.do("POST", rotatorBase+"/machines/"+other+"/sessions/"+f.session+"/files/uploads", begin, bearer(token))
	expect(t, got.status, 404)
	expect(t, got.body["reason"], "unknown-session")
}

func TestTheArchiveMarkIsThePersons(t *testing.T) {
	f := newFilesAPI(t)
	path := filesBase + "/machines/" + machineID + "/sessions/" + f.session + "/archived"
	// A session that still runs is not archived.
	got := f.do("PUT", path, `{"archived": true}`, cookie(f.cookie))
	expect(t, got.status, 409)
	expect(t, got.body["reason"], "session-live")
	expect(t, f.rotator("PUT", onMachine+f.session, endedBody).status, 200)
	got = f.do("PUT", path, `{"archived": true}`, cookie(f.cookie))
	expect(t, got.status, 200)
	expect(t, got.body["archived"], true)
	// An ended session's PUT keeps it, and a machine's token does not reach the person's route.
	expect(t, f.rotator("PUT", onMachine+f.session, endedBody).status, 200)
	expect(t, f.count(`SELECT count(*) FROM fleet_session_hosts WHERE archived_at IS NOT NULL`), 1)
	expect(t, f.do("PUT", path, `{"archived": false}`, bearer(f.fleetToken)).status, 403)
	reader, _ := accessToken(f.api, "transcripts")
	expect(t, f.do("PUT", path, `{"archived": false}`, bearer(reader)).status, 403)
	bob := signIn(f.api, "user:https://idp.example#bob")
	expect(t, f.do("PUT", path, `{"archived": false}`, cookie(bob)).status, 404)
	got = f.do("PUT", path, `{"archived": false}`, cookie(f.cookie))
	expect(t, got.body["archived"], false)
	expect(t, f.count(`SELECT count(*) FROM fleet_session_hosts WHERE archived_at IS NOT NULL`), 0)
}

// endedBody is the row fleetd sends of a session whose process has ended.
const endedBody = `{"config_dir": "/home/elan/.claude", "live": false}`

func TestAMachineArchivesItsOwnSessions(t *testing.T) {
	f := newFilesAPI(t)
	path := onMachine + f.session + "/archived"
	marked := func(want int) {
		t.Helper()
		expect(t, f.count(`SELECT count(*) FROM fleet_session_hosts WHERE archived_at IS NOT NULL AND archived_by = $1`, alice), want)
	}

	// Refused while the session runs, and clearing a mark that is not there is no failure.
	got := f.rotator("PUT", path, `{"archived": true}`)
	expect(t, got.status, 409)
	expect(t, got.body["reason"], "session-live")
	expect(t, f.rotator("PUT", path, `{"archived": false}`).status, 200)
	marked(0)

	// Ended: archived for the token's person, and a second archive keeps the first time.
	expect(t, f.rotator("PUT", onMachine+f.session, endedBody).status, 200)
	first := f.rotator("PUT", path, `{"archived": true}`)
	expect(t, first.status, 200)
	expect(t, first.body["archived"], true)
	expect(t, f.rotator("PUT", path, `{"archived": true}`).body["archived_at"], first.body["archived_at"])
	marked(1)

	// Another machine's token reaches neither this machine's row nor, on its own, this session.
	other := "6" + machineID[1:]
	token, _ := accessToken(f.api, "fleet")
	expect(t, f.do("PUT", rotatorBase+"/machines/"+other, machineBody(), bearer(token)).status, 200)
	got = f.do("PUT", rotatorBase+path, `{"archived": false}`, bearer(token))
	expect(t, got.status, 403)
	expect(t, got.body["reason"], "machine-of-another-proof")
	got = f.do("PUT", rotatorBase+"/machines/"+other+"/sessions/"+f.session+"/archived", `{"archived": false}`, bearer(token))
	expect(t, got.status, 404)
	expect(t, got.body["reason"], "unknown-session")
	marked(1)

	none := func() {
		t.Helper()
		expect(t, f.count(`SELECT count(*) FROM fleet_session_hosts WHERE archived_at IS NOT NULL OR archived_by IS NOT NULL`), 0)
	}
	got = f.rotator("PUT", path, `{"archived": false}`)
	expect(t, got.status, 200)
	expect(t, got.body["archived"], false)
	expect(t, got.body["archived_at"], nil)
	none()

	// A session that runs again is back in use: its live row clears the mark.
	expect(t, f.rotator("PUT", path, `{"archived": true}`).status, 200)
	marked(1)
	expect(t, f.rotator("PUT", onMachine+f.session, sessionBody()).status, 200)
	none()
	expect(t, f.rotator("PUT", path, `{"archived": "yes"}`).status, 422)
}

func TestAPersonListsTheEndedSessionsOfTheirMachines(t *testing.T) {
	f := newFilesAPI(t)
	const base = filesBase + "/ended-sessions"
	list := func(query, as string) []string {
		t.Helper()
		got := f.do("GET", base+query, "", cookie(as))
		expect(t, got.status, 200)
		ids := []string{}
		for _, row := range got.body["sessions"].([]any) {
			ids = append(ids, row.(map[string]any)["session_id"].(string))
		}
		return ids
	}
	// The fixture's session runs, so it is not listed.
	expect(t, len(list("", f.cookie)), 0)

	older, newer := uuid(), uuid()
	for _, id := range []string{older, newer} {
		expect(t, f.rotator("PUT", onMachine+id, sessionBody("pid", 7, "name", "n-"+id[:4])).status, 200)
		expect(t, f.rotator("PUT", onMachine+id, endedBody).status, 200)
	}
	f.sql(`UPDATE fleet_session_hosts SET last_seen = now() - interval '2 hours' WHERE session_id = $1`, older)
	f.sql(`UPDATE fleet_session_owners SET summary = 'the older one' WHERE session_id = $1`, older)
	expect(t, strings.Join(list("", f.cookie), " "), newer+" "+older)
	got := f.do("GET", base+"?limit=1", "", cookie(f.cookie))
	expect(t, got.body["more"], true)
	row := got.body["sessions"].([]any)[0].(map[string]any)
	expect(t, row["session_id"], newer)
	expect(t, row["machine_id"], machineID)
	expect(t, row["hostname"], "devbox")
	expect(t, row["name"], "n-"+newer[:4])
	expect(t, row["cwd"], "/home/elan/repos/ScadBuddy")
	expect(t, row["archived_at"], nil)
	// #11662: how many of each kind there are, past the page too, for the machine and the words.
	counts := func(query string, open, archived float64) {
		t.Helper()
		got := f.do("GET", base+query, "", cookie(f.cookie)).body["counts"].(map[string]any)
		expect(t, got["open"], open)
		expect(t, got["archived"], archived)
	}
	counts("?limit=1", 2, 0)

	// An archived one moves to the archived list, and back.
	archive := func(value string) {
		t.Helper()
		expect(t, f.do("PUT", filesBase+"/machines/"+machineID+"/sessions/"+older+"/archived", `{"archived": `+value+`}`, cookie(f.cookie)).status, 200)
	}
	archive("true")
	expect(t, strings.Join(list("", f.cookie), " "), newer)
	expect(t, strings.Join(list("?archived=true", f.cookie), " "), older)
	counts("", 1, 1)
	counts("?archived=true", 1, 1)
	counts("?q="+newer, 1, 0)
	counts("?machine_id=6"+machineID[1:], 0, 0)
	got = f.do("GET", base+"?archived=true", "", cookie(f.cookie))
	row = got.body["sessions"].([]any)[0].(map[string]any)
	expect(t, row["summary"], "the older one")
	expect(t, row["archived_at"] != nil, true)
	expect(t, got.body["more"], false)
	touches := f.do("GET", filesBase+"/sessions/"+older+"/touches", "", cookie(f.cookie))
	expect(t, touches.body["hosts"].([]any)[0].(map[string]any)["archived_at"], row["archived_at"])
	archive("false")
	expect(t, len(list("?archived=true", f.cookie)), 0)

	// One machine's only; another person sees none; a fleet token is no person.
	other := "6" + machineID[1:]
	expect(t, len(list("?machine_id="+machineID, f.cookie)), 2)
	expect(t, len(list("?machine_id="+other, f.cookie)), 0)
	bob := signIn(f.api, "user:https://idp.example#bob")
	expect(t, len(list("", bob)), 0)
	expect(t, f.do("GET", base, "", bearer(f.fleetToken)).status, 403)
	for _, bad := range []string{"?limit=0", "?limit=201", "?archived=maybe", "?machine_id=nope", "?q=%00", "?q=%ff", "?q=" + strings.Repeat("a+", 17)} {
		expect(t, f.do("GET", base+bad, "", cookie(f.cookie)).status, 422)
	}

	// #11597: a search reads both lists, by the whole id, its handle or any other words of the row.
	archive("true")
	for _, q := range []string{older, strings.ToUpper(older[:8]), "older+devbox", "n-" + older[:4] + "+scadbuddy"} {
		expect(t, strings.Join(list("?q="+q, f.cookie), " "), older)
	}
	// The most recently seen first, whichever of them is archived.
	expect(t, strings.Join(list("?q=devbox", f.cookie), " "), newer+" "+older)
	expect(t, len(list("?q=devbox+nowhere", f.cookie)), 0)
	expect(t, len(list("?q=%25", f.cookie)), 0)
	expect(t, len(list("?archived=false&q="+older, f.cookie)), 0)
	expect(t, len(list("?q="+older, bob)), 0)
	archive("false")

	// A session that runs again leaves the list.
	expect(t, f.rotator("PUT", onMachine+newer, sessionBody("pid", 7)).status, 200)
	expect(t, strings.Join(list("", f.cookie), " "), older)
}

// #11416: a session that ended on two of the person's machines is two rows, each with its own
// archive mark, as endedSession says.
func TestASessionEndedOnTwoMachinesIsTwoRows(t *testing.T) {
	f := newFilesAPI(t)
	other := "6" + machineID[1:]
	expect(t, f.rotator("PUT", "/machines/"+other, machineBody()).status, 200)
	for _, machine := range []string{machineID, other} {
		expect(t, f.rotator("PUT", "/machines/"+machine+"/sessions/"+f.session, sessionBody()).status, 200)
		expect(t, f.rotator("PUT", "/machines/"+machine+"/sessions/"+f.session, endedBody).status, 200)
	}
	expect(t, f.do("PUT", filesBase+"/machines/"+other+"/sessions/"+f.session+"/archived", `{"archived": true}`, cookie(f.cookie)).status, 200)

	// A search reads both lists (#11597).
	rows := f.do("GET", filesBase+"/ended-sessions?q="+f.session, "", cookie(f.cookie)).body["sessions"].([]any)
	expect(t, len(rows), 2)
	archived := map[any]bool{}
	for _, row := range rows {
		one := row.(map[string]any)
		expect(t, one["session_id"], f.session)
		archived[one["machine_id"]] = one["archived_at"] != nil
	}
	expect(t, len(archived), 2)
	expect(t, archived[machineID], false)
	expect(t, archived[other], true)

	// So each list holds the row of its machine only.
	for query, machine := range map[string]string{"": machineID, "?archived=true": other} {
		rows := f.do("GET", filesBase+"/ended-sessions"+query, "", cookie(f.cookie)).body["sessions"].([]any)
		expect(t, len(rows), 1)
		expect(t, rows[0].(map[string]any)["machine_id"], machine)
	}
}

func TestSessionFileUploadsAreOffUntilTheSettingIsOn(t *testing.T) {
	f := newFilesAPI(t)
	f.sql(`DELETE FROM settings WHERE name = 'fleet_session_files_upload'`)
	body := []byte("{}\n")
	files := onMachine + f.session + "/files"

	// No row: off. The upload and the commit are refused, and the fleet token reads off.
	got := f.upload("transcript.jsonl", 0, 0, body, "")
	expect(t, got.status, 409)
	expect(t, got.body["reason"], "uploads-off")
	got = f.rotator("POST", files+"/commits", object("path", "transcript.jsonl", "upload_id", "x"))
	expect(t, got.status, 409)
	expect(t, got.body["reason"], "uploads-off")
	got = f.rotator("GET", "/settings", "")
	expect(t, got.status, 200)
	expect(t, len(got.body), 3)
	expect(t, got.body["session_files_upload"], false)
	// #9413: and whether fleetd types /remote-control after a rotation; off until its row is true.
	expect(t, got.body["remote_control_after_rotation"], false)
	f.sql(`INSERT INTO settings (name, value) VALUES ('fleet_remote_control_after_rotation', 'true'::jsonb)`)
	expect(t, f.rotator("GET", "/settings", "").body["remote_control_after_rotation"], true)
	// #9063: the same answer names whether fleetd captures logins; off until its row is true.
	expect(t, got.body["capture_logins"], false)
	f.sql(`INSERT INTO settings (name, value) VALUES ('fleet_capture_logins', 'true'::jsonb)`)
	expect(t, f.rotator("GET", "/settings", "").body["capture_logins"], true)
	f.sql(`UPDATE settings SET value = '"yes"'::jsonb WHERE name = 'fleet_capture_logins'`)
	expect(t, f.rotator("GET", "/settings", "").body["capture_logins"], false)

	// On: accepted at once, with no restart.
	f.uploads(true)
	expect(t, f.rotator("GET", "/settings", "").body["session_files_upload"], true)
	expect(t, f.upload("transcript.jsonl", 0, 0, body, "").status, 200)

	// Off again: refused at once.
	f.uploads(false)
	got = f.upload("transcript.jsonl", 0, int64(len(body)), body, "")
	expect(t, got.status, 409)
	expect(t, got.body["reason"], "uploads-off")
	expect(t, f.rotator("GET", "/settings", "").body["session_files_upload"], false)

	// The setting route is the fleet token's and the machine's: a transcripts token, the
	// agent and a person signed in read none of it.
	transcripts, _ := accessToken(f.api, "transcripts")
	expect(t, f.do("GET", rotatorBase+"/settings", "", bearer(transcripts)).status, 403)
	expect(t, f.do("GET", rotatorBase+"/settings", "", bearer(f.token)).status, 403)
	got = f.do("GET", rotatorBase+"/settings", "", cookie(f.cookie))
	expect(t, got.status, 401)
	expect(t, got.body["reason"], "no_credential")
	// The fleet token still reads no file.
	expect(t, f.read("content", "?path=transcript.jsonl", bearer(f.fleetToken)).status, 403)
}

// stage begins a file's upload and PUTs its bytes, as fleetd does, and answers the upload id
// for a commit later.
func (f *filesAPI) stage(path string, body []byte, mediaType string) string {
	f.t.Helper()
	begin := f.rotator("POST", onMachine+f.session+"/files/uploads", object("path", path,
		"size", len(body), "sha256", sum(body), "media_type", mediaType))
	if begin.status != 200 || begin.body["recorded"] != false {
		f.t.Fatalf("begin %s: %d %s", path, begin.status, begin.raw)
	}
	up := begin.body["upload"].(map[string]any)
	req, _ := http.NewRequest("PUT", up["url"].(string), strings.NewReader(string(body)))
	for k, v := range up["headers"].(map[string]any) {
		req.Header.Set(k, v.(string))
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		f.t.Fatal(err)
	}
	res.Body.Close()
	return up["upload_id"].(string)
}

// commitAsync commits a staged upload from any goroutine: it never calls t.Fatal.
func (f *filesAPI) commitAsync(path, upload string) (int, error) {
	req, err := http.NewRequest("POST", f.url+rotatorBase+onMachine+f.session+"/files/commits",
		strings.NewReader(object("path", path, "upload_id", upload)))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+f.fleetToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	_, _ = io.ReadAll(res.Body)
	return res.StatusCode, nil
}

// A commit that stored a transcript's chunk and ended before it recorded it leaves an object no chunk
// names. The transcript grows, and its next chunk at that offset replaces the object. An object that a
// chunk names is never replaced.
func TestAChunkReplacesTheObjectALostCommitLeft(t *testing.T) {
	f := newFilesAPI(t)
	first, lost, grown := []byte("{\"n\":1}\n"), []byte("{\"n\":2}\n"), []byte("{\"n\":2}\n{\"n\":3}\n")
	at := int64(len(first))
	expect(t, f.upload("transcript.jsonl", 0, 0, first, "").status, 200)
	expect(t, f.upload("transcript.jsonl", 0, at, lost, "").status, 200)
	name := fleet.ChunkName(f.session, "transcript.jsonl", 0, at)
	lose := func() {
		f.sql(`DELETE FROM fleet_session_file_chunks WHERE blob_key = $1`, name)
		f.sql(`UPDATE fleet_session_files SET uploaded_bytes = $1 WHERE session_id = $2`, at, f.session)
	}
	lose()
	got := f.upload("transcript.jsonl", 0, at, grown, "")
	expect(t, got.status, 200)
	expect(t, got.body["uploaded_bytes"], float64(at)+float64(len(grown)))
	object, _ := f.object(name)
	expect(t, object, string(grown))
	expect(t, f.text(`SELECT sha256 FROM store_blobs WHERE key = $1`, name), sum(grown))
	expect(t, f.text(`SELECT sha256 FROM fleet_session_file_chunks WHERE blob_key = $1`, name), sum(grown))
	expect(t, f.read("content", "?path=transcript.jsonl", cookie(f.cookie)).raw, string(first)+string(grown))

	// Another file's chunk names the object: it stays as it is.
	lose()
	f.sql(`INSERT INTO fleet_session_files (session_id, machine_id, path, kind, media_type)
		VALUES ($1, $2, 'subagents/agent-x.jsonl', 'transcript', 'application/x-ndjson')`, f.session, machineID)
	f.sql(`INSERT INTO fleet_session_file_chunks (file_id, generation, byte_offset, size, sha256, blob_key)
		SELECT id, 0, 0, $2, $3, $4 FROM fleet_session_files WHERE session_id = $1 AND path = 'subagents/agent-x.jsonl'`,
		f.session, len(grown), sum(grown), name)
	got = f.upload("transcript.jsonl", 0, at, []byte("{\"n\":4}\n"), "")
	expect(t, got.status, 409)
	expect(t, got.body["reason"], blobstore.ObjectMismatch)
	object, _ = f.object(name)
	expect(t, object, string(grown))
}

// Two commits of other bytes to one path (#8753) end as one of them: the object, its
// store_blobs row and the file's file_sha256 name the same bytes.
func TestTwoCommitsToOneFileEndAsOne(t *testing.T) {
	f := newFilesAPI(t)
	path := "scratchpad/notes.txt"
	one, two := []byte("the first machine's notes"), []byte("the second machine's notes, longer")
	ids := []string{f.stage(path, one, "text/plain"), f.stage(path, two, "text/plain")}
	var wg sync.WaitGroup
	statuses := make([]int, len(ids))
	errs := make([]error, len(ids))
	for i, id := range ids {
		wg.Add(1)
		go func() {
			defer wg.Done()
			statuses[i], errs[i] = f.commitAsync(path, id)
		}()
	}
	wg.Wait()
	for i := range ids {
		if errs[i] != nil || statuses[i] != 200 {
			t.Fatalf("commit %d: %d %v", i, statuses[i], errs[i])
		}
	}
	name := "fleet/sessions/" + f.session + "/files/" + path
	obj, ok := f.object(name)
	if !ok || (obj != string(one) && obj != string(two)) {
		t.Fatalf("object: %q %v", obj, ok)
	}
	want := sum([]byte(obj))
	expect(t, f.text(`SELECT file_sha256 FROM fleet_session_files WHERE session_id = $1 AND path = $2`,
		f.session, path), want)
	expect(t, f.text(`SELECT sha256 FROM store_blobs WHERE key = $1`, name), want)
	expect(t, f.read("content", "?path="+path, cookie(f.cookie)).raw, obj)
}

// A file's commit records the upload's own media type (#8753), and a file sent again with
// another type takes it: with new bytes at the commit, with the same bytes at the begin.
func TestAFileKeepsTheMediaTypeItWasSentWith(t *testing.T) {
	f := newFilesAPI(t)
	path := "uploads/picture"
	mediaType := func() string {
		return f.text(`SELECT media_type FROM fleet_session_files WHERE session_id = $1 AND path = $2`, f.session, path)
	}
	png := []byte("\x89PNG not really")
	// A begin that is never committed leaves its type; the commit records its own upload's.
	f.stage(path, png, "text/plain")
	expect(t, f.upload(path, 0, 0, png, "image/png").status, 200)
	expect(t, mediaType(), "image/png")
	expect(t, f.read("content", "?path="+path, cookie(f.cookie)).header.Get("Content-Type"), "image/png")

	// New bytes with another type take that type at their commit.
	webp := []byte("RIFF not really WEBP")
	expect(t, f.upload(path, 0, 0, webp, "image/webp").status, 200)
	expect(t, mediaType(), "image/webp")

	// The same bytes with another type are recorded, and take that type.
	again := f.upload(path, 0, 0, webp, "image/jpeg")
	expect(t, again.status, 200)
	expect(t, again.body["recorded"], true)
	expect(t, mediaType(), "image/jpeg")
}

// commitNow commits a staged upload of path and answers the commit.
func (f *filesAPI) commitNow(path, upload string) answer {
	f.t.Helper()
	return f.rotator("POST", onMachine+f.session+"/files/commits", object("path", path, "upload_id", upload))
}

// shorten sets *v to d for the test. It is called before newFilesAPI, so the new server's
// handlers start after the write, and the old value comes back after that server closes.
func shorten(t *testing.T, v *time.Duration, d time.Duration) {
	t.Helper()
	old := *v
	*v = d
	t.Cleanup(func() { *v = old })
}

// A commit whose file row another transaction holds (#8927) is a 409 file-busy at once,
// with no wait for the row. A commit to another path is not stalled meanwhile: the busy
// commit holds no slot. The same upload commits once the row is free.
func TestACommitWhoseRowIsHeldIsBusyAtOnce(t *testing.T) {
	f := newFilesAPI(t)
	path, other := "scratchpad/busy.txt", "scratchpad/other.txt"
	body, otherBody := []byte("the notes"), []byte("other notes")
	upload := f.stage(path, body, "text/plain")
	otherUpload := f.stage(other, otherBody, "text/plain")

	ctx := context.Background()
	tx, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM fleet_session_files WHERE session_id = $1 AND path = $2 FOR UPDATE`,
		f.session, path); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	busy := f.commitNow(path, upload)
	took := time.Since(start)
	expect(t, busy.status, 409)
	expect(t, busy.body["reason"], "file-busy")
	expect(t, busy.body["detail"], "another commit of that file is running: commit the upload again")
	if took >= fleet.FileCommitWait/2 {
		t.Fatalf("the busy commit took %s; it must not wait for the row", took)
	}
	// The row of path is still held: a commit to another path gets the slot and commits.
	expect(t, f.commitNow(other, otherUpload).status, 200)
	got, _ := f.object("fleet/sessions/" + f.session + "/files/" + other)
	expect(t, got, string(otherBody))

	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	expect(t, f.commitNow(path, upload).status, 200)
	obj, _ := f.object("fleet/sessions/" + f.session + "/files/" + path)
	expect(t, obj, string(body))
	expect(t, f.text(`SELECT file_sha256 FROM fleet_session_files WHERE session_id = $1 AND path = $2`,
		f.session, path), sum(body))
}

// A commit that gets no slot in FileCommitSlots within FileCommitWait (#8927) is a 409
// file-busy before it takes a pool connection, and the same upload commits once a slot is
// free.
func TestACommitWithNoFreeSlotIsBusy(t *testing.T) {
	shorten(t, &fleet.FileCommitWait, 100*time.Millisecond)
	f := newFilesAPI(t)
	path := "scratchpad/slots.txt"
	body := []byte("more notes")
	upload := f.stage(path, body, "text/plain")

	for range cap(fleet.FileCommitSlots) {
		fleet.FileCommitSlots <- struct{}{}
	}
	freed := false
	free := func() {
		if !freed {
			freed = true
			for range cap(fleet.FileCommitSlots) {
				<-fleet.FileCommitSlots
			}
		}
	}
	defer free()
	busy := f.commitNow(path, upload)
	expect(t, busy.status, 409)
	expect(t, busy.body["reason"], "file-busy")
	expect(t, busy.body["detail"], "another file commit is running on this server: commit the upload again")

	free()
	expect(t, f.commitNow(path, upload).status, 200)
	obj, _ := f.object("fleet/sessions/" + f.session + "/files/" + path)
	expect(t, obj, string(body))
}

// Two uploads of other bytes at one offset: the second commit is a 409 chunk-differs without a slot.
func TestARecordedChunkRefusesOtherBytesWithoutASlot(t *testing.T) {
	shorten(t, &fleet.FileCommitWait, 100*time.Millisecond)
	f := newFilesAPI(t)
	one := f.stage("transcript.jsonl", []byte("{\"n\":1}\n"), "")
	two := f.stage("transcript.jsonl", []byte("{\"n\":2}\n"), "")
	expect(t, f.commitNow("transcript.jsonl", one).status, 200)
	for range cap(fleet.FileCommitSlots) {
		fleet.FileCommitSlots <- struct{}{}
	}
	defer func() {
		for range cap(fleet.FileCommitSlots) {
			<-fleet.FileCommitSlots
		}
	}()
	got := f.commitNow("transcript.jsonl", two)
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "chunk-differs"})
}

// A commit kept waiting past fileInsertLockTimeout by a write to its machine's row (#8949) is
// a 409 file-busy that names no other commit of that file, and the same upload commits after.
func TestACommitThatTimesOutOnItsMachineIsBusy(t *testing.T) {
	f := newFilesAPI(t)
	path, body := "scratchpad/machine.txt", []byte("the notes")
	upload := f.stage(path, body, "text/plain")

	ctx := context.Background()
	tx, err := f.pool.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	if _, err := tx.Exec(ctx, `SELECT 1 FROM fleet_machines WHERE id = $1 FOR UPDATE`, machineID); err != nil {
		t.Fatal(err)
	}
	busy := f.commitNow(path, upload)
	expect(t, busy.status, 409)
	expect(t, busy.body["reason"], "file-busy")
	expect(t, busy.body["detail"], "another write kept the commit waiting: commit the upload again")

	if err := tx.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	expect(t, f.commitNow(path, upload).status, 200)
}
