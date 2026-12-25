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

// #11673: the transcript reads back from its end, a page at a time, and on from there.
func TestASessionTranscriptReadsBackFromItsEnd(t *testing.T) {
	f := newFilesAPI(t)
	one, two := fixtureChunks(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, one, "").status, 200)
	whole := kindsOf(f.page("/events", cookie(f.cookie)).body["events"].([]any))

	var back []string
	before, next := "end", ""
	for range 10 {
		page := f.page("/events?limit=2&before="+before, cookie(f.cookie))
		expect(t, page.status, 200)
		if next == "" {
			next = page.body["next"].(string)
			expect(t, next, "0:"+strconv.Itoa(len(one)))
			expect(t, page.body["more"], false)
		}
		back = append(kindsOf(page.body["events"].([]any)), back...)
		before = page.body["prev"].(string)
		if page.body["earlier"] == false {
			break
		}
	}
	expect(t, back, whole)
	expect(t, before, "0:0")

	// What comes in later reads on from the first page's end.
	expect(t, f.upload("transcript.jsonl", 0, int64(len(one)), two, "").status, 200)
	rest := f.page("/events?after="+next, cookie(f.cookie))
	expect(t, kindsOf(rest.body["events"].([]any)), []string{"tool_call:Agent", "tool_result:", "person:", "notice:"})
	expect(t, kindsOf(f.page("/events?before=end&limit=1", cookie(f.cookie)).body["events"].([]any)), []string{"notice:"})

	// A cursor of another generation starts at the end.
	expect(t, f.page("/events?before=7:10", cookie(f.cookie)).body["restarted"], true)
	expect(t, f.page("/events?before=nope", cookie(f.cookie)).status, 422)
	expect(t, f.page("/events?before=end&after=0:0", cookie(f.cookie)).status, 422)
}

// A page reads back past lines longer than its first read, over chunks (each holds whole lines).
func TestATranscriptReadsBackOverLongLinesAndChunks(t *testing.T) {
	f := newFilesAPI(t)
	line := func(text string) string {
		return `{"type":"assistant","uuid":"` + uuid() + `","timestamp":"2026-12-01T00:00:00Z","message":{"role":"assistant","content":[{"type":"text","text":"` + text + `"}]}}` + "\n"
	}
	at := int64(0)
	for _, chunk := range []string{line("first") + line("second"), line("long " + strings.Repeat("x", 600<<10)), line("fourth"), line("last")} {
		expect(t, f.upload("transcript.jsonl", 0, at, []byte(chunk), "").status, 200)
		at += int64(len(chunk))
	}
	texts := func(page answer) []string {
		out := []string{}
		for _, e := range page.body["events"].([]any) {
			out = append(out, strings.Fields(e.(map[string]any)["text"].(string))[0])
		}
		return out
	}
	page := f.page("/events?before=end&limit=2", cookie(f.cookie))
	expect(t, texts(page), []string{"fourth", "last"})
	expect(t, page.body["earlier"], true)
	expect(t, page.body["next"], "0:"+strconv.FormatInt(at, 10))
	page = f.page("/events?limit=1&before="+page.body["prev"].(string), cookie(f.cookie))
	expect(t, texts(page), []string{"long"})
	expect(t, page.body["more"], true)
	page = f.page("/events?limit=500&before="+page.body["prev"].(string), cookie(f.cookie))
	expect(t, texts(page), []string{"first", "second"})
	expect(t, page.body["earlier"], false)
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

// The touches read names each host's context: its config dir, its login and that dir's
// rotations, each with the session's check result. A login is named by a fleet row's
// non-secret columns only; an agent-only credential is not named: a host keeps its
// `credential_id`, and a rotation's login is null.
func TestTheTouchesReadNamesTheSessionsContext(t *testing.T) {
	f := newFilesAPI(t)
	f.uploadFixture()
	f.sql(`INSERT INTO ai_credentials (id, priority, kind, name, secret_sealed, dek_sealed, kek_id, last4, scope)
		VALUES ('login-a', 1, 'claude_oauth_token', 'Work', '\x01', '\x02', 'kek', 'aaaa', 'fleet'),
			('login-b', 2, 'claude_oauth_token', 'Home', '\x01', '\x02', 'kek', 'bbbb', 'both'),
			('agent-cred', 3, 'claude_oauth_token', 'Agent only', '\x01', '\x02', 'kek', 'zzzz', 'agent')`)
	f.sql(`UPDATE fleet_session_hosts SET credential_id = 'login-b', tmux_pane = '%4',
		kind = 'interactive', entrypoint = 'cli', status = 'idle' WHERE session_id = $1`, f.session)
	told := `[{"session_id": "` + f.session + `", "result": "passed", "at": "2026-12-01T10:00:05Z"},
		{"session_id": "` + uuid() + `", "result": "failed", "at": "2026-12-01T10:00:05Z"}]`
	f.sql(`INSERT INTO fleet_rotations (id, machine_id, config_dir, from_credential_id, to_credential_id, reason,
			rotated_at, sessions, verified_at, remote_control) VALUES
		($1, $2, '/home/elan/.claude', 'login-a', 'login-b', 'rate_limit', '2026-12-01T10:00:00Z', $3::jsonb, '2026-12-01T10:00:06Z', $6::jsonb),
		($4, $2, '/home/elan/.claude', 'agent-cred', 'login-a', 'permanent', '2026-11-30T10:00:00Z', '[]', NULL, '[]'),
		($5, $2, '/home/elan/.claude-other', 'login-a', 'login-b', 'rate_limit', '2026-12-01T11:00:00Z', '[]', NULL, '[]')`,
		uuid(), machineID, told, uuid(), uuid(), `[{"session_id": "`+uuid()+`", "result": "failed", "at": null},
			{"session_id": "`+f.session+`", "result": "sent", "at": "2026-12-01T10:00:07Z"}]`)

	got := f.page("/touches", cookie(f.cookie))
	expect(t, got.status, 200)
	for _, secret := range []string{"Agent only", "zzzz", "kek"} {
		if strings.Contains(got.raw, secret) {
			t.Fatalf("the touches read names %q: %s", secret, got.raw)
		}
	}
	host := got.body["hosts"].([]any)[0].(map[string]any)
	expect(t, host["config_dir"], "/home/elan/.claude")
	expect(t, host["tmux_pane"], "%4")
	expect(t, []any{host["kind"], host["entrypoint"], host["status"]}, []any{"interactive", "cli", "idle"})
	expect(t, host["credential_id"], "login-b")
	expect(t, host["credential"], map[string]any{"id": "login-b", "name": "Home", "kind": "claude_oauth_token", "last4": "bbbb"})
	if _, ok := host["first_seen"].(string); !ok {
		t.Fatalf("no first_seen: %v", host)
	}
	expect(t, host["rotations_more"], false)
	rotations := host["rotations"].([]any)
	expect(t, len(rotations), 2)
	latest := rotations[0].(map[string]any)
	expect(t, latest["reason"], "rate_limit")
	expect(t, latest["from_credential"].(map[string]any)["name"], "Work")
	expect(t, latest["to_credential"].(map[string]any)["name"], "Home")
	expect(t, latest["check"], map[string]any{"session_id": f.session, "result": "passed", "at": "2026-12-01T10:00:05Z"})
	expect(t, latest["remote_control"], map[string]any{"session_id": f.session, "result": "sent", "at": "2026-12-01T10:00:07Z"})
	if _, ok := latest["sessions"]; ok {
		t.Fatalf("a rotation names the other sessions it told: %v", latest)
	}
	older := rotations[1].(map[string]any)
	expect(t, []any{older["from_credential"], older["check"], older["verified_at"], older["remote_control"]}, []any{nil, nil, nil, nil})

	// An anonymous caller with the allowance reads it as the stored principal's, and only then.
	expect(t, f.page("/touches", signedOut).status, 403)
	f.sql(`INSERT INTO settings (name, value) VALUES ('person_routes_also_allow', '["anonymous"]'::jsonb)`)
	anonymousAs(f.api, `"`+alice+`"`)
	anon := f.page("/touches", signedOut)
	expect(t, anon.status, 200)
	expect(t, len(anon.body["hosts"].([]any)[0].(map[string]any)["rotations"].([]any)), 2)
	anonymousAs(f.api, `"user:https://idp.example#bob"`)
	expect(t, f.page("/touches", signedOut).status, 404)
}

// Each host's rotations stop at the most a read answers, the latest first, and rotations_more says
// that older ones wait, per host: a host with fewer has none waiting.
func TestEachHostsRotationsSayWhetherMoreWait(t *testing.T) {
	f := newFilesAPI(t)
	f.uploadFixture()
	const rotationsMax = 20 // internal/fleet hostRotationsMax
	other := "6" + machineID[1:]
	f.sql(`INSERT INTO fleet_machines (id, token_id, hostname, os, os_user, service_version)
		VALUES ($1, 'a1b2c3d4e5f60718', 'builder', 'linux', 'me', '1')`, other)
	f.sql(`INSERT INTO fleet_session_hosts (session_id, machine_id, cwd, config_dir, live, last_seen)
		VALUES ($1, $2, '/repo', '/home/elan/.claude', false, now() - interval '1 hour')`, f.session, other)
	f.sql(`INSERT INTO fleet_rotations (id, machine_id, config_dir, reason, rotated_at, sessions, remote_control)
		SELECT gen_random_uuid(), $1, '/home/elan/.claude', 'rate_limit',
			'2026-12-01T00:00:00Z'::timestamptz + n * interval '1 minute', '[]', '[]'
		FROM generate_series(1, $2::int) n`, machineID, rotationsMax+1)
	f.sql(`INSERT INTO fleet_rotations (id, machine_id, config_dir, reason, rotated_at, sessions, remote_control)
		SELECT gen_random_uuid(), $1, '/home/elan/.claude', 'permanent',
			'2026-12-02T00:00:00Z'::timestamptz + n * interval '1 minute', '[]', '[]'
		FROM generate_series(1, 2) n`, other)

	got := f.page("/touches", cookie(f.cookie))
	expect(t, got.status, 200)
	hosts := got.body["hosts"].([]any)
	expect(t, len(hosts), 2)
	byMachine := map[string]map[string]any{}
	for _, h := range hosts {
		byMachine[h.(map[string]any)["machine_id"].(string)] = h.(map[string]any)
	}
	full, few := byMachine[machineID], byMachine[other]
	expect(t, full["rotations_more"], true)
	rotations := full["rotations"].([]any)
	expect(t, len(rotations), rotationsMax)
	expect(t, rotations[0].(map[string]any)["rotated_at"], "2026-12-01T00:21:00Z")
	expect(t, rotations[rotationsMax-1].(map[string]any)["rotated_at"], "2026-12-01T00:02:00Z")
	expect(t, few["rotations_more"], false)
	theirs := few["rotations"].([]any)
	expect(t, len(theirs), 2)
	expect(t, theirs[0].(map[string]any)["reason"], "permanent")
	expect(t, theirs[0].(map[string]any)["rotated_at"], "2026-12-02T00:02:00Z")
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
