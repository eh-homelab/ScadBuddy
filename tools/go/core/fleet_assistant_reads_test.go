package main

import (
	"encoding/json"
	"net/url"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// The assistant's reads of a session (#11773, internal/fleet/assistant_reads.go).

const reader = "token:one"

func (f *filesAPI) readAs(who, path string) answer {
	f.t.Helper()
	sep := "?"
	if strings.Contains(path, "?") {
		sep = "&"
	}
	return f.do("GET", base+"/fleet"+path+sep+"on_behalf_of="+url.QueryEscape(who), "", bearer(f.token))
}

// approval is an approval of tool with input (a JSON text) that the bearer asker used up ago ago, given by kind
// and who; "" for one not used yet. Its hash is the agent's own, under the tests' KEK.
func (a *api) approval(tool, input, asker, kind, who, ago string) string {
	a.t.Helper()
	hash, err := seal.InputHash(seal.InputHashKey(seal.NewKEK(make([]byte, 32))), tool, input)
	if err != nil {
		a.t.Fatal(err)
	}
	return a.approvalOf(tool, hash, asker, kind, who, ago)
}

// approvalOf is approval of the input that has hash.
func (a *api) approvalOf(tool, hash, asker, kind, who, ago string) string {
	a.t.Helper()
	id := uuid()
	if _, err := a.pool.Exec(a.t.Context(), `INSERT INTO ai_approvals (id, tool_use_id, tool, input_summary, input_hash, tier,
			requested_by_kind, requested_by_id, requested_by_label, expires_at, decision, decided_by_kind, decided_by_id, decided_by_label,
			decided_at, usable_until, consumed_at)
		VALUES ($1::uuid, 'mcp:x', $2, '', $7, 'outward', 'bearer', $3, 'X', now() + interval '1 hour', 'approved', $4, $5, 'Y', now(),
			now() + interval '1 hour', now() - nullif($6, '')::interval)`, id, tool, asker, kind, who, ago, hash); err != nil {
		a.t.Fatal(err)
	}
	return id
}

// ofSession is the input of a tool's unredacted read of session, with more fields of it.
func ofSession(session, more string) string {
	return `{"session_id":"` + session + `",` + more + `"unredacted":true}`
}

// shown is the query of an unredacted read of f's session by tool, with more input, that alice just approved
// for reader.
func (f *filesAPI) shown(tool, more string) string {
	return "approval=" + f.approval(tool, ofSession(f.session, more), reader, "browser", alice, "0")
}

func (f *filesAPI) letRead(who, cookieOf string) {
	f.t.Helper()
	expect(f.t, f.do("PUT", filesBase+"/search-readers", object("reader", who), cookie(cookieOf)).status, 200)
}

func (f *filesAPI) assistantReads() []string {
	s := "/sessions/" + f.session
	return []string{s + "/events", s + "/touches", s + "/edits?file=x", s + "/files", s + "/file?path=scratchpad/a.txt", s + "/chats", s + "/chat",
		"/ended-sessions"}
}

func TestAnAssistantReadsOnlyTheSessionsOfAPersonWhoLetItsPrincipal(t *testing.T) {
	f := newFilesAPI(t)
	f.uploadFixture()
	expect(t, f.upload("scratchpad/a.txt", 0, 0, []byte("needle"), "text/plain").status, 200)
	// A grant to the service is not a leave for each of its principals.
	expect(t, f.do("PUT", filesBase+"/transcript-grants/agent", "", cookie(f.cookie)).status, 200)
	bobby := signIn(f.api, "user:https://idp#bobby")
	f.letRead("token:two", bobby)
	for _, path := range f.assistantReads() {
		if got := f.do("GET", base+"/fleet"+path, "", bearer(f.token)); got.status != 422 {
			t.Errorf("%s with no asker: %d %s", path, got.status, got.raw)
		}
		for who, status := range map[string]int{"browser": 422, "anonymous:1": 422, reader: 403} {
			if got := f.readAs(who, path); got.status != status {
				t.Errorf("%s for %s: %d %s", path, who, got.status, got.raw)
			}
		}
		// Bobby's leave is for bobby's sessions.
		if got := f.readAs("token:two", path); got.status != 404 && strings.Contains(got.raw, f.session) {
			t.Errorf("%s for another person's reader: %d %s", path, got.status, got.raw)
		}
		if got := f.do("GET", base+"/fleet"+path+"?on_behalf_of="+reader, "", cookie(f.cookie)); got.status != 401 && got.status != 403 {
			t.Errorf("%s for a person: %d", path, got.status)
		}
	}
	f.letRead(reader, f.cookie)
	for _, path := range f.assistantReads() {
		if got := f.readAs(reader, path); got.status != 200 {
			t.Errorf("%s: %d %s", path, got.status, got.raw)
		}
	}
	events := f.readAs(reader, "/sessions/"+f.session+"/events?limit=2").body["events"].([]any)
	expect(t, len(events) >= 2, true)
	expect(t, f.do("PUT", filesBase+"/search-readers", object("reader", reader, "allowed", false), cookie(f.cookie)).status, 200)
	expect(t, f.readAs(reader, "/sessions/"+f.session+"/events").status, 403)
}

func TestAnAssistantsReadHoldsNoLoginAndNoCredential(t *testing.T) {
	f := newFilesAPI(t)
	f.uploadFixture()
	f.letRead(reader, f.cookie)
	touches := f.readAs(reader, "/sessions/"+f.session+"/touches")
	expect(t, touches.status, 200)
	host := touches.body["hosts"].([]any)[0].(map[string]any)
	expect(t, host["hostname"] != nil, true)
	for _, name := range []string{"credential", "credential_id", "config_dir", "rotations"} {
		if _, there := host[name]; there {
			t.Errorf("the touches name the host's %s", name)
		}
	}
	raw, err := os.ReadFile(fixtureTranscript)
	if err != nil {
		t.Fatal(err)
	}
	expect(t, strings.Contains(string(raw), "sk-ant-"), true)
	if got := f.readAs(reader, "/sessions/"+f.session+"/events?limit=500"); strings.Contains(got.raw, "sk-ant-") {
		t.Errorf("the events hold a credential")
	}

	token := "ghp_" + strings.Repeat("aB3", 12)
	f.sql(`INSERT INTO fleet_agents (session_id, handle) VALUES ($1, 'aaaaaaaa') ON CONFLICT DO NOTHING`, f.session)
	f.sql(`INSERT INTO fleet_messages (from_sender, to_session, text) VALUES ('github', $1, $2)`, f.session, "use "+token)
	f.sql(`INSERT INTO fleet_messages (from_sender, to_session, text) VALUES ('github', $1, $2)`, f.session, "use "+token[:9]+"\x1b[0m"+token[9:])
	chat := f.readAs(reader, "/sessions/"+f.session+"/chat")
	expect(t, len(chat.body["messages"].([]any)), 2)
	if strings.Contains(chat.raw, "aB3") || !strings.Contains(chat.raw, fleet.Withheld) || !strings.Contains(chat.raw, fleet.Redacted) {
		t.Errorf("the chat reads %s", chat.raw)
	}
}

func TestAnAssistantReadsAFileAsTextByPages(t *testing.T) {
	f := newFilesAPI(t)
	f.uploadFixture()
	f.letRead(reader, f.cookie)
	token := "ghp_" + strings.Repeat("aB3", 12)
	put := func(name, body string) string {
		t.Helper()
		path := "scratchpad/" + name
		expect(t, f.upload(path, 0, 0, []byte(body), "text/plain").status, 200)
		return "/sessions/" + f.session + "/file?path=" + path
	}
	// The credential stands across the first page's end.
	long := put("long.txt", strings.Repeat("é", 32<<10-10)+token+" end")
	first := f.readAs(reader, long)
	second := f.readAs(reader, long+"&offset="+js(first.body["next"]))
	expect(t, second.body["next"], nil)
	whole := first.body["text"].(string) + second.body["text"].(string)
	if !strings.HasSuffix(whole, "é"+fleet.Redacted+" end") {
		t.Errorf("the pages read …%s", whole[len(whole)-80:])
	}
	for name, body := range map[string]string{"nul": "a\x00b", "escape": token[:9] + "\x1b[0m" + token[9:], "bytes": "\xff\xfe", "zero-width": "a\u200bb"} {
		got := f.readAs(reader, put(name+".txt", body))
		expect(t, []any{got.status, got.body["reason"]}, []any{422, "not-text"})
	}
	expect(t, f.readAs(reader, "/sessions/"+f.session+"/file?path=transcript.jsonl").status, 422)
}

// A file whose path holds a credential is read by the path the asker was shown. The real path finds
// nothing, as a wrong guess does, and two files shown alike are refused.
func TestAnAssistantReadsAFileByThePathItWasShown(t *testing.T) {
	f := newFilesAPI(t)
	f.letRead(reader, f.cookie)
	name := func(c string) string { return "scratchpad/ghp_" + strings.Repeat(c, 36) + ".txt" }
	agent := "subagents/agent-ghp_" + strings.Repeat("c", 36) + ".jsonl"
	expect(t, f.upload(name("a"), 0, 0, []byte("held"), "text/plain").status, 200)
	expect(t, f.upload(agent, 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", "hello")), "").status, 200)
	read := func(route, path string, more ...string) answer {
		return f.readAs(reader, "/sessions/"+f.session+route+"?path="+url.QueryEscape(path)+strings.Join(more, ""))
	}
	got := read("/file", fleet.Redact(name("a")))
	expect(t, []any{got.status, got.body["text"], got.body["path"]}, []any{200, "held", fleet.Redact(name("a"))})
	expect(t, len(read("/events", fleet.Redact(agent)).body["events"].([]any)), 1)
	for _, got := range []answer{read("/file", name("a")), read("/file", name("b")), read("/events", agent)} {
		expect(t, []any{got.status, got.body["reason"], got.body["detail"]}, []any{404, "unknown-file", "no file you may read is there"})
	}
	expect(t, read("/events", fleet.Redact(name("a"))).status, 422)
	expect(t, read("/file", name("a"), "&"+f.shown("fleet_session_file_read", `"path":`+js(name("a"))+`,`)).body["text"], any("held"))
	expect(t, f.upload(name("b"), 0, 0, []byte("other"), "text/plain").status, 200)
	got = read("/file", fleet.Redact(name("a")))
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "ambiguous-path"})
}

// A filter on a text that the answer redacts would let the asker guess it piece by piece.
func TestNoAssistantsReadFiltersByAText(t *testing.T) {
	f := newFilesAPI(t)
	f.uploadFixture()
	f.letRead(reader, f.cookie)
	for _, path := range f.assistantReads() {
		sep := "?"
		if strings.Contains(path, "?") {
			sep = "&"
		}
		for _, filter := range []string{"q=ghp_a", "q=", "updated_since=2026-01-01T00:00:00Z", "session_id=" + f.session} {
			if got := f.readAs(reader, path+sep+filter); got.status != 422 {
				t.Errorf("%s with %s: %d %s", path, filter, got.status, got.raw)
			}
		}
	}
	// The page's own filters stay.
	expect(t, f.endedList("?q=nothing").status, 200)
	expect(t, f.page("/chat?q=nothing", cookie(f.cookie)).status, 200)
}

// A cut credential has no shape, and a cut can take away the character that shows a text hides one.
func TestAnAssistantsReadCutsNoTextBeforeItIsRedacted(t *testing.T) {
	f := newFilesAPI(t)
	token := "ghp_" + strings.Repeat("aB3", 12)
	split := token[:12] + "\x1b[0m" + token[12:]
	pad := func(max int) string { return strings.Repeat("x", max-13) + " " }
	call := func(name string, input map[string]any) string {
		return js(map[string]any{"type": "assistant", "uuid": uuid(), "timestamp": "2026-12-01T10:00:00Z", "message": map[string]any{
			"content": []any{map[string]any{"type": "tool_use", "id": "t", "name": name, "input": input}}}}) + "\n"
	}
	secretPath := "/home/me/" + token + "/a.go"
	lines := said("user", "2026-12-01T10:00:00Z", pad(32<<10)+split) +
		said("assistant", "2026-12-01T10:00:00Z", pad(32<<10)+split) +
		js(map[string]any{"type": "user", "uuid": uuid(), "timestamp": "2026-12-01T10:00:00Z", "message": map[string]any{"content": []any{
			map[string]any{"type": "tool_result", "tool_use_id": "t", "content": pad(2<<10) + split}}}}) + "\n" +
		call("Bash", map[string]any{"command": pad(300) + split}) +
		call("Write", map[string]any{"file_path": "/home/me/b.go", "content": pad(16<<10) + split}) +
		call("Edit", map[string]any{"file_path": secretPath, "old_string": "a", "new_string": "b"})
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte(lines), "").status, 200)
	f.letRead(reader, f.cookie)
	session := "/sessions/" + f.session
	hidden := func(path string) answer {
		t.Helper()
		got := f.readAs(reader, path)
		if got.status != 200 || strings.Contains(got.raw, "aB3") {
			t.Errorf("%s shows a part of the credential: %d …%s", path, got.status, got.raw[max(0, len(got.raw)-300):])
		}
		return got
	}
	for _, page := range []string{"/events", "/events?before=end"} {
		expect(t, strings.Count(hidden(session+page).raw, fleet.Withheld) >= 5, true)
	}
	expect(t, len(hidden(session + "/touches").body["touches"].([]any)), 2)
	expect(t, len(hidden(session + "/edits?file=/home/me/b.go").body["edits"].([]any)), 1)
	// A file is named by the path as it is shown; a guess of the real one is not confirmed.
	shown := strings.Replace(secretPath, token, fleet.Redacted, 1)
	expect(t, len(hidden(session + "/edits?file=" + url.QueryEscape(shown)).body["edits"].([]any)), 1)
	expect(t, len(f.readAs(reader, session+"/edits?file="+url.QueryEscape(secretPath)).body["edits"].([]any)), 0)

	f.sql(`INSERT INTO fleet_agents (session_id, handle) VALUES ($1, 'aaaaaaaa') ON CONFLICT DO NOTHING`, f.session)
	for i, text := range []string{strings.Repeat("x", 139) + " " + token, strings.Repeat("x", 147) + " " + split} {
		channel := "cut-" + string(rune('a'+i))
		f.sql(`INSERT INTO fleet_channels (name) VALUES ($1)`, channel)
		f.sql(`INSERT INTO fleet_messages (from_session, channel, text) VALUES ($1, $2, $3)`, f.session, channel, text)
	}
	expect(t, len(hidden(session + "/chats").body["channels"].([]any)), 2)
}

// With `unredacted` a person who may read a session, and a client they let, see all that it holds.
func TestAnUnredactedReadHidesNothing(t *testing.T) {
	f := newFilesAPI(t)
	f.letRead(reader, f.cookie)
	token := "ghp_" + strings.Repeat("aB3", 12)
	split := token[:12] + "\x1b[0m" + token[12:]
	lines := said("user", "2026-12-01T10:00:00Z", "key "+token) + said("assistant", "2026-12-01T10:00:00Z", split) +
		js(map[string]any{"type": "assistant", "uuid": uuid(), "timestamp": "2026-12-01T10:00:00Z", "message": map[string]any{
			"content": []any{map[string]any{"type": "tool_use", "id": "t", "name": "Edit",
				"input": map[string]any{"file_path": "/a/" + token, "old_string": "a", "new_string": token}}}}}) + "\n"
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte(lines), "").status, 200)
	session := "/sessions/" + f.session
	texts := func(got answer) (out []any) {
		t.Helper()
		expect(t, got.status, 200)
		for _, e := range got.body["events"].([]any)[:2] {
			out = append(out, e.(map[string]any)["text"])
		}
		return out
	}
	hidden := []any{"key " + fleet.Redacted, fleet.Withheld}
	shown := []any{"key " + token, split}
	page := func(path string) answer { return f.page(path, cookie(f.cookie)) }
	expect(t, texts(page("/events?unredacted=true")), shown)
	expect(t, texts(f.readAs(reader, session+"/events")), hidden)
	expect(t, texts(f.readAs(reader, session+"/events?before=end&"+f.shown("fleet_session_events", `"before":"end",`))), shown)
	// The agent's word is not enough.
	for _, query := range []string{"unredacted=true", "approval=perhaps"} {
		expect(t, f.readAs(reader, session+"/events?"+query).status, 422)
	}
	expect(t, page("/events?unredacted=perhaps").status, 422)
	expect(t, strings.Contains(page("/events").raw, token), false)
	file := "?file=" + url.QueryEscape("/a/"+token)
	for _, got := range []answer{page("/touches/edits" + file + "&unredacted=1"), f.readAs(reader, session+"/edits"+file+"&"+f.shown("fleet_session_edits", `"file":`+js("/a/"+token)+`,`))} {
		expect(t, got.body["edits"].([]any)[0].(map[string]any)["new"], any(token))
	}
	// The leave still counts.
	expect(t, f.readAs("token:other", session+"/events?approval="+f.approval("fleet_session_events", ofSession(f.session, ""), "token:other", "browser", alice, "0")).body["reason"], "not_granted")

	// A file reads whole in pages, whatever it holds, and so does a transcript.
	expect(t, f.upload("transcript.jsonl", 0, int64(len(lines)), []byte(said("user", "2026-12-01T10:00:00Z", strings.Repeat("é", 40<<10))), "").status, 200)
	raw := page("/files/content?path=transcript.jsonl").raw
	body := "a" + strings.Repeat("é", 40<<10) + "\x00" + token
	expect(t, f.upload("scratchpad/a.bin", 0, 0, []byte(body), "application/octet-stream").status, 200)
	for path, want := range map[string]string{"scratchpad/a.bin": body, "transcript.jsonl": raw} {
		read, next := "", any(float64(0))
		for next != nil {
			got := f.readAs(reader, session+"/file?"+f.shown("fleet_session_file_read", `"path":`+js(path)+`,"offset":`+js(next)+`,`)+"&path="+path+"&offset="+js(next))
			expect(t, got.status, 200)
			read, next = read+got.body["text"].(string), got.body["next"]
		}
		if read != want {
			t.Errorf("%s reads %d bytes, not the %d it holds", path, len(read), len(want))
		}
	}
}

// Only the owner's own approval of this read, by this asker, just used, shows a session's credentials
// (#11837). Bobby let the asker as well, and his approval shows none of alice's sessions.
func TestOnlyTheOwnersOwnApprovalShowsCredentials(t *testing.T) {
	f := newFilesAPI(t)
	f.letRead(reader, f.cookie)
	const bobby = "user:https://idp#bobby"
	token := "ghp_" + strings.Repeat("aB3", 12)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte(said("user", "2026-12-01T10:00:00Z", token)), "").status, 200)
	const tool = "fleet_session_events"
	input := ofSession(f.session, "")
	read := func(approval string) answer {
		return f.readAs(reader, "/sessions/"+f.session+"/events?approval="+approval)
	}
	ofKind := func(id, kind string) string {
		f.sql(`UPDATE ai_approvals SET requested_by_kind = $2 WHERE id = $1::uuid`, id, kind)
		return id
	}
	for _, c := range []struct{ id, reason string }{
		{f.approval(tool, input, reader, "browser", bobby, "0"), "approver-not-owner"},
		{f.approval(tool, input, reader, "browser", "browser", "0"), "approver-signed-out"},
		{f.approval(tool, input, reader, "bearer", alice, "0"), "approver-signed-out"},
		{f.approval(tool, input, "token:other", "browser", alice, "0"), "approval-not-used"},
		{f.approval("fleet_session_files", input, reader, "browser", alice, "0"), "approval-not-used"},
		{f.approval(tool, input, reader, "browser", alice, ""), "approval-not-used"},
		{f.approval(tool, input, reader, "browser", alice, "3 minutes"), "approval-not-used"},
		{f.approval(tool, ofSession(uuid(), ""), reader, "browser", alice, "0"), "approval-mismatch"},
		{ofKind(f.approval(tool, input, reader, "browser", alice, "0"), "oidc"), "approval-not-used"},
		{uuid(), "approval-not-used"},
	} {
		got := read(c.id)
		if got.status != 403 || got.body["reason"] != c.reason || strings.Contains(got.raw, token) {
			t.Errorf("want %s: %d %s", c.reason, got.status, got.raw)
		}
	}
	f.letRead(reader, signIn(f.api, bobby))
	expect(t, read(f.approval(tool, input, reader, "browser", bobby, "0")).status, 404)
	expect(t, strings.Contains(read(f.approval(tool, input, reader, "browser", alice, "0")).raw, token), true)
}

// Core takes the agent's own request for each approved read as the call that the agent hashed for the approval.
// The agent's test (agent/test/fleetReads.test.ts) holds its tools to the same file.
func TestCoreMakesTheHashOfTheAgentsApprovedReads(t *testing.T) {
	raw, err := os.ReadFile("../../../test-fixtures/fleet/approved-reads.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Asker string
		Cases []struct {
			Tool, Request, Hash string
			Args                map[string]any
		}
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	expect(t, len(fixture.Cases) > 0, true)
	f := newFilesAPIIn(t, "fleet,fleet-files,fleet-logins,credentials,approvals")
	f.letRead(fixture.Asker, f.cookie)
	for _, c := range fixture.Cases {
		if id, ok := c.Args["session_id"].(string); ok && id != f.session {
			f.session = id
			expect(t, f.rotator("PUT", onMachine+id, sessionBody()).status, 200)
			f.uploadFixture()
			expect(t, f.upload("scratchpad/a.txt", 0, 0, []byte("needle"), "text/plain").status, 200)
		}
		want := []any{200, nil}
		if c.Tool == "fleet_action_get" {
			// The approval is checked first, and no one asked for that action.
			want = []any{404, "unknown-action"}
		}
		approval := f.approvalOf(c.Tool, c.Hash, fixture.Asker, "browser", alice, "0")
		if got := f.do("GET", base+"/fleet"+c.Request+"&approval="+approval, "", bearer(f.token)); !slices.Equal([]any{got.status, got.body["reason"]}, want) {
			t.Errorf("%s with %v: %d %s", c.Tool, c.Args, got.status, got.raw)
		}
	}
}

// An approval shows the call that the approver read, sent again too, and no other session, file or page.
func TestAnApprovalShowsTheCallItWasGivenFor(t *testing.T) {
	f := newFilesAPI(t)
	f.letRead(reader, f.cookie)
	f.uploadFixture()
	expect(t, f.upload("scratchpad/a.txt", 0, 0, []byte("needle"), "text/plain").status, 200)
	other := uuid()
	expect(t, f.rotator("PUT", onMachine+other, sessionBody()).status, 200)
	of := func(session, what string) string { return "/sessions/" + session + "/" + what + "&" }
	for tool, c := range map[string]struct {
		input, path string
		not         []string
	}{
		// A repeated parameter names two calls, and one that is no JSON names none.
		"fleet_session_events": {ofSession(f.session, `"before":"end","limit":20,`), of(f.session, "events?before=end&limit=20"),
			[]string{of(f.session, "events?before=end&limit=21"), of(f.session, "events?before=end&limit=20&limit=21"),
				of(f.session, "events?before=end&limit=%7B"), of(other, "events?before=end&limit=20")}},
		"fleet_session_touches": {ofSession(f.session, ""), of(f.session, "touches?"), []string{of(other, "touches?")}},
		"fleet_session_edits": {ofSession(f.session, `"file":"/a/<b> & \"c\".go",`),
			of(f.session, "edits?file="+url.QueryEscape(`/a/<b> & "c".go`)), []string{of(f.session, "edits?file=x")}},
		"fleet_session_files": {ofSession(f.session, ""), of(f.session, "files?"), []string{of(other, "files?")}},
		"fleet_session_file_read": {ofSession(f.session, `"offset":2,"path":"scratchpad/a.txt",`),
			of(f.session, "file?path=scratchpad/a.txt&offset=2"), []string{of(f.session, "file?path=transcript.jsonl&offset=2")}},
		"fleet_session_chats": {ofSession(f.session, ""), of(f.session, "chats?"), []string{of(other, "chats?")}},
		"fleet_session_chat": {ofSession(f.session, `"direct":true,"before":7,"limit":20,`),
			of(f.session, "chat?direct=true&before=7&limit=20"), []string{of(f.session, "chat?direct=false&before=7&limit=20")}},
		"fleet_ended_sessions": {`{"archived":false,"limit":20,"machine_id":"` + machineID + `","unredacted":true}`,
			"/ended-sessions?archived=false&limit=20&machine_id=" + machineID + "&", []string{"/ended-sessions?archived=false&limit=20&"}},
	} {
		approval := "approval=" + f.approval(tool, c.input, reader, "browser", alice, "0")
		for range 2 {
			if got := f.readAs(reader, c.path+approval); got.status != 200 {
				t.Errorf("%s: %d %s", tool, got.status, got.raw)
			}
		}
		for _, path := range c.not {
			if got := f.readAs(reader, path+approval); got.status != 403 || got.body["reason"] != "approval-mismatch" {
				t.Errorf("%s shows %s: %d %s", tool, path, got.status, got.raw)
			}
		}
	}
}
