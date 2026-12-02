package main

import (
	"bytes"
	"net/http"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

// The session page's reads (#9414, internal/fleet/session.go, touches.go): a session's
// transcript as paged events, what it touched and named, and an edited file's changes.

const (
	fixtureTranscript = "internal/fleet/testdata/session-transcript.jsonl"
	fixtureSubagent   = "internal/fleet/testdata/session-subagent.jsonl"
	subagentPath      = "subagents/agent-a1b2c3d4.jsonl"
)

// fixtureChunks is the fixture transcript as two line-ended chunks, cut after its sixth line.
func fixtureChunks(t *testing.T) ([]byte, []byte) {
	t.Helper()
	raw, err := os.ReadFile(fixtureTranscript)
	if err != nil {
		t.Fatal(err)
	}
	lines := bytes.SplitAfter(raw, []byte("\n"))
	return bytes.Join(lines[:6], nil), bytes.Join(lines[6:], nil)
}

// uploadFixture uploads the fixture transcript (two chunks) and its subagent's.
func (f *filesAPI) uploadFixture() {
	f.t.Helper()
	one, two := fixtureChunks(f.t)
	expect(f.t, f.upload("transcript.jsonl", 0, 0, one, "").status, 200)
	expect(f.t, f.upload("transcript.jsonl", 0, int64(len(one)), two, "").status, 200)
	sub, err := os.ReadFile(fixtureSubagent)
	if err != nil {
		f.t.Fatal(err)
	}
	expect(f.t, f.upload(subagentPath, 0, 0, sub, "").status, 200)
}

func (f *filesAPI) page(path string, with func(*http.Request)) answer {
	f.t.Helper()
	return f.do("GET", filesBase+"/sessions/"+f.session+path, "", with)
}

func kindsOf(events []any) []string {
	out := make([]string, 0, len(events))
	for _, e := range events {
		m := e.(map[string]any)
		name, _ := m["name"].(string)
		out = append(out, m["kind"].(string)+":"+name)
	}
	return out
}

// Pages follow each other by cursor, and a cursor stays good after more chunks come: the next
// page starts where the last one ended. No page carries a credential.
func TestASessionTranscriptReadsAsPagedEvents(t *testing.T) {
	f := newFilesAPI(t)
	one, two := fixtureChunks(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, one, "").status, 200)

	var all []any
	after := ""
	for range 10 {
		page := f.page("/events?limit=2&after="+after, cookie(f.cookie))
		expect(t, page.status, 200)
		all = append(all, page.body["events"].([]any)...)
		after = page.body["next"].(string)
		if page.body["more"] == false {
			break
		}
	}
	expect(t, kindsOf(all), []string{"person:", "assistant:", "tool_call:Read", "tool_call:Bash", "tool_result:",
		"tool_result:", "tool_call:Edit", "tool_result:"})
	expect(t, after, "0:"+strconv.Itoa(len(one)))

	// The next chunk: the old cursor reads on from it.
	expect(t, f.upload("transcript.jsonl", 0, int64(len(one)), two, "").status, 200)
	rest := f.page("/events?after="+after, cookie(f.cookie))
	expect(t, rest.status, 200)
	expect(t, kindsOf(rest.body["events"].([]any)), []string{"tool_call:Agent", "tool_result:", "person:", "notice:"})
	expect(t, rest.body["more"], false)
	expect(t, rest.body["next"], "0:"+strconv.Itoa(len(one)+len(two)))

	whole := f.page("/events", cookie(f.cookie))
	if strings.Contains(whole.raw, "sk-ant-") || strings.Contains(whole.raw, "hunter2") {
		t.Fatalf("a credential reached the page: %s", whole.raw)
	}
	if !strings.Contains(whole.raw, "[redacted]") {
		t.Fatalf("nothing was redacted: %s", whole.raw)
	}

	// A cursor of another generation starts over; a cursor past the end or of no shape is refused.
	again := f.page("/events?after=7:10", cookie(f.cookie))
	expect(t, again.body["restarted"], true)
	expect(t, len(again.body["events"].([]any)), 12)
	expect(t, f.page("/events?after=0:999999", cookie(f.cookie)).status, 416)
	expect(t, f.page("/events?after=nope", cookie(f.cookie)).status, 422)
	expect(t, f.page("/events?path=uploads/x.png", cookie(f.cookie)).status, 422)
}

// The agent's tool result names its subagent's transcript, which reads with ?path=.
func TestASubagentTranscriptReadsUnderItsCall(t *testing.T) {
	f := newFilesAPI(t)
	f.uploadFixture()
	events := f.page("/events", cookie(f.cookie)).body["events"].([]any)
	var sub map[string]any
	for _, e := range events {
		if s, ok := e.(map[string]any)["subagent"].(map[string]any); ok {
			sub = s
			expect(t, e.(map[string]any)["tool_use_id"], "toolu_agent")
		}
	}
	expect(t, sub["path"], subagentPath)
	page := f.page("/events?path="+sub["path"].(string), cookie(f.cookie))
	expect(t, page.status, 200)
	expect(t, kindsOf(page.body["events"].([]any)), []string{"person:", "tool_call:Write"})
}

func touchesOf(t *testing.T, body map[string]any) map[string]float64 {
	t.Helper()
	out := map[string]float64{}
	for _, x := range body["touches"].([]any) {
		m := x.(map[string]any)
		out[m["tool"].(string)+" "+m["path"].(string)] = m["count"].(float64)
	}
	return out
}

// Each chunk is counted once, whether its commit or a read counts it, and a session's chunks
// stored before the index are counted by the touches read (the backfill).
func TestTheTouchesIndexCountsEachChunkOnce(t *testing.T) {
	f := newFilesAPI(t)
	f.uploadFixture()
	want := map[string]float64{"Read /repo/a.go": 1, "Edit /repo/a.go": 1, "Bash /repo/b.txt": 1,
		"Bash notes.md": 1, "Write /repo/new.go": 1}

	first := f.page("/touches", cookie(f.cookie))
	expect(t, first.status, 200)
	expect(t, first.body["pending_chunks"], float64(0))
	expect(t, touchesOf(t, first.body), want)
	refs := map[string]bool{}
	for _, r := range first.body["refs"].([]any) {
		m := r.(map[string]any)
		refs[m["repo"].(string)+"#"+strconv.Itoa(int(m["number"].(float64)))] = true
	}
	expect(t, refs, map[string]bool{"eh-homelab/ScadBuddy#9414": true, "eh-homelab/clusters#4616": true,
		"eh-homelab/ScadBuddy#9500": true})
	hosts := first.body["hosts"].([]any)
	expect(t, len(hosts), 1)
	expect(t, hosts[0].(map[string]any)["machine_id"], machineID)
	expect(t, touchesOf(t, f.page("/touches", cookie(f.cookie)).body), want)

	// The rows as a database migrated before the index has them: none. A read counts them all.
	f.sql(`DELETE FROM fleet_session_indexed_chunks`)
	f.sql(`DELETE FROM fleet_session_touches`)
	f.sql(`DELETE FROM fleet_session_refs`)
	again := f.page("/touches", cookie(f.cookie))
	expect(t, again.body["pending_chunks"], float64(0))
	expect(t, touchesOf(t, again.body), want)
	expect(t, f.count(`SELECT count(*) FROM fleet_session_indexed_chunks`), 3)
	if strings.Contains(again.raw, "package a") {
		t.Fatalf("the index holds a file's bytes: %s", again.raw)
	}
}

// An edited file's changes come from the edit calls' input, of every transcript that edited it.
func TestAnEditedFileShowsItsChanges(t *testing.T) {
	f := newFilesAPI(t)
	f.uploadFixture()
	expect(t, f.page("/touches", cookie(f.cookie)).status, 200)

	a := f.page("/touches/edits?file=/repo/a.go", cookie(f.cookie))
	expect(t, a.status, 200)
	expect(t, a.body["complete"], true)
	edits := a.body["edits"].([]any)
	expect(t, len(edits), 1)
	e := edits[0].(map[string]any)
	expect(t, e["tool"], "Edit")
	expect(t, e["old"], "package a\n")
	expect(t, e["source"], "transcript.jsonl")
	if strings.Contains(e["new"].(string), "hunter2") {
		t.Fatalf("a credential reached the diff: %v", e["new"])
	}
	written := f.page("/touches/edits?file=/repo/new.go", cookie(f.cookie)).body["edits"].([]any)
	expect(t, len(written), 1)
	expect(t, written[0].(map[string]any)["source"], subagentPath)
	expect(t, written[0].(map[string]any)["new"], "package newpkg\n")
	expect(t, len(f.page("/touches/edits?file=/repo/b.txt", cookie(f.cookie)).body["edits"].([]any)), 0)
	expect(t, f.page("/touches/edits", cookie(f.cookie)).status, 422)
}

// The page's reads follow files/content's rule: the person, their transcripts token, or a
// service they granted; another person's session is a 404.
func TestOnlyTheSessionsReadersReadItsPage(t *testing.T) {
	f := newFilesAPI(t)
	f.uploadFixture()
	reader, _ := accessToken(f.api, "transcripts")
	agent := f.credential("agent", "api", "crud.agent")
	bob := signIn(f.api, "user:https://idp.example#bob")
	for _, path := range []string{"/events", "/touches", "/touches/edits?file=/repo/a.go"} {
		expect(t, f.page(path, cookie(f.cookie)).status, 200)
		expect(t, f.page(path, bearer(reader)).status, 200)
		expect(t, f.page(path, cookie(bob)).status, 404)
		expect(t, f.page(path, bearer(agent)).status, 403)
		expect(t, f.page(path, bearer(f.fleetToken)).status, 403)
	}
}

// Each commit tells the session's page through the bus: a fleet.session_files event on the
// session's topic, with the path and where its upload stands, and no byte.
func TestACommitTellsTheSessionsTopic(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte("{\"type\":\"user\"}\n"), "").status, 200)
	topic := "fleet:session:" + f.session
	deadline := time.Now().Add(10 * time.Second)
	for f.count(`SELECT count(*) FROM events WHERE kind = 'fleet.session_files' AND payload->'topics' ? $1`, topic) == 0 {
		if time.Now().After(deadline) {
			t.Fatal("no fleet.session_files event")
		}
		time.Sleep(50 * time.Millisecond)
	}
	payload := f.text(`SELECT payload::text FROM events WHERE kind = 'fleet.session_files'`)
	for _, field := range []string{`"path": "transcript.jsonl"`, `"uploaded_bytes": 16`, `"generation": 0`} {
		if !strings.Contains(payload, field) {
			t.Fatalf("%s lacks %s", payload, field)
		}
	}
}
