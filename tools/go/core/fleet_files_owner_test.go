package main

import (
	"net/url"
	"strings"
	"testing"
)

// An ended session (#8612) makes no fleet chat agent: no fleet_agents row, so the agents'
// list, their liveness and the handle space stay fleet chat's, and a handle clash never
// keeps an ended row out. A live one makes its agent as before.
func TestAnEndedSessionMakesNoAgent(t *testing.T) {
	f := newFilesAPI(t)
	agents := f.count(`SELECT count(*) FROM fleet_agents`)
	// An ended session whose handle (its first 8 characters) another session has.
	ended := f.session[:8] + uuid()[8:]
	got := f.rotator("PUT", onMachine+ended, object("config_dir", "/home/elan/.claude", "live", false))
	expect(t, got.status, 200)
	expect(t, got.body["handle"], nil)
	expect(t, f.count(`SELECT count(*) FROM fleet_agents`), agents)
	listed := f.do("GET", fleetBase+"/agents", "", bearer(f.credential("fleet", "crud.fleet")))
	expect(t, len(listed.body["agents"].([]any)), agents)
	// Its files go up all the same.
	f.session = ended
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte("{}\n"), "").status, 200)
	// A live session with a taken handle is refused as before.
	clash := f.rotator("PUT", onMachine+ended[:8]+uuid()[8:], sessionBody())
	expect(t, clash.status, 409)
	expect(t, clash.body["reason"], "handle-taken")
}

// A session is its first writer's person's: another person's machine neither writes it nor
// takes its files over, and a read follows that person, not the machine that wrote last.
// The same person's other machine writes it (a session moves).
func TestASessionIsItsFirstPersons(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte("{\"alice\":1}\n"), "").status, 200)

	bobToken, _ := accessTokenOf(f.api, "fleet", "user:https://idp.example#bob")
	bobMachine := "7" + machineID[1:]
	expect(t, f.do("PUT", rotatorBase+"/machines/"+bobMachine, machineBody(), bearer(bobToken)).status, 200)
	got := f.do("PUT", rotatorBase+"/machines/"+bobMachine+"/sessions/"+f.session, sessionBody(), bearer(bobToken))
	expect(t, got.status, 403)
	expect(t, got.body["reason"], "session-of-another-person")
	// A row of bob's machine made some other way still writes nothing of alice's session.
	f.sql(`INSERT INTO fleet_session_hosts (session_id, machine_id, config_dir, live)
		VALUES ($1, $2, '/c', false)`, f.session, bobMachine)
	body := []byte("{\"bob\":1}\n")
	begin := object("path", "scratchpad/x.txt", "size", len(body), "sha256", sum(body), "media_type", "text/plain")
	got = f.do("POST", rotatorBase+"/machines/"+bobMachine+"/sessions/"+f.session+"/files/uploads", begin, bearer(bobToken))
	expect(t, got.status, 403)
	expect(t, got.body["reason"], "session-of-another-person")
	bob := signIn(f.api, "user:https://idp.example#bob")
	expect(t, f.do("GET", filesBase+"/sessions/"+f.session+"/files/content?path=transcript.jsonl", "", cookie(bob)).status, 404)
	// A read follows the session's person, not the machine that wrote the file last: even a
	// file row naming bob's machine is alice's to read.
	f.sql(`UPDATE fleet_session_files SET machine_id = $1 WHERE session_id = $2`, bobMachine, f.session)
	expect(t, f.do("GET", filesBase+"/sessions/"+f.session+"/files/content?path=transcript.jsonl", "", cookie(bob)).status, 404)
	expect(t, len(f.do("GET", filesBase+"/sessions", "", cookie(bob)).body["sessions"].([]any)), 0)
	expect(t, f.read("content", "?path=transcript.jsonl", cookie(f.cookie)).status, 200)
	f.sql(`UPDATE fleet_session_files SET machine_id = $1 WHERE session_id = $2`, machineID, f.session)

	// Alice's second machine writes it, and alice still reads it.
	second, _ := accessToken(f.api, "fleet")
	other := "8" + machineID[1:]
	expect(t, f.do("PUT", rotatorBase+"/machines/"+other, machineBody(), bearer(second)).status, 200)
	expect(t, f.do("PUT", rotatorBase+"/machines/"+other+"/sessions/"+f.session, sessionBody("pid", 99), bearer(second)).status, 200)
	more := []byte("{\"moved\":1}\n")
	begin = object("path", "transcript.jsonl", "generation", 0, "offset", 12, "size", len(more), "sha256", sum(more))
	expect(t, f.do("POST", rotatorBase+"/machines/"+other+"/sessions/"+f.session+"/files/uploads", begin, bearer(second)).status, 200)
	expect(t, f.read("content", "?path=transcript.jsonl", cookie(f.cookie)).status, 200)
}

// The owner migration gave machine:<id> to a session whose machine's token row was gone
// (#8755). No person is known for it, and a machine id is not a secret, so no caller takes it:
// not the token that owns that machine now, not one that registers the machine id again, and
// not another person's machine. Its files stay unread.
func TestAMachineBackfilledSessionIsNobodysToTake(t *testing.T) {
	f := newFilesAPI(t)
	owner := func(session string) string {
		return f.text(`SELECT principal FROM fleet_session_owners WHERE session_id = $1`, session)
	}
	backfilled := func(machine string) string {
		session := uuid()
		f.sql(`INSERT INTO fleet_session_owners (session_id, principal) VALUES ($1, $2)`, session, "machine:"+machine)
		return session
	}

	// The token that owns the machine now: neither the session's write nor a file's write.
	session := backfilled(machineID)
	got := f.rotator("PUT", onMachine+session, sessionBody("pid", 77))
	expect(t, got.status, 403)
	expect(t, got.body["reason"], "session-of-another-person")
	f.sql(`INSERT INTO fleet_session_hosts (session_id, machine_id, config_dir, live)
		VALUES ($1, $2, '/c', false)`, session, machineID)
	f.session = session
	got = f.upload("transcript.jsonl", 0, 0, []byte("{\"alice\":1}\n"), "")
	expect(t, got.status, 403)
	expect(t, got.body["reason"], "session-of-another-person")
	expect(t, owner(session), "machine:"+machineID)

	// A machine id registered again (its old row forgotten with DELETE /api/v1/fleet/machines/{machine_id}), by alice's new token and
	// by bob's: neither takes the sessions of that id.
	other := "9" + machineID[1:]
	kept := backfilled(other)
	second, _ := accessToken(f.api, "fleet")
	expect(t, f.do("PUT", rotatorBase+"/machines/"+other, machineBody(), bearer(second)).status, 200)
	got = f.do("PUT", rotatorBase+"/machines/"+other+"/sessions/"+kept, sessionBody(), bearer(second))
	expect(t, got.status, 403)
	expect(t, owner(kept), "machine:"+other)
	bobToken, _ := accessTokenOf(f.api, "fleet", "user:https://idp.example#bob")
	bobMachine := "b" + machineID[1:]
	bobs := backfilled(bobMachine)
	expect(t, f.do("PUT", rotatorBase+"/machines/"+bobMachine, machineBody(), bearer(bobToken)).status, 200)
	got = f.do("PUT", rotatorBase+"/machines/"+bobMachine+"/sessions/"+bobs, sessionBody(), bearer(bobToken))
	expect(t, got.status, 403)
	expect(t, owner(bobs), "machine:"+bobMachine)
	expect(t, f.read("content", "?path=transcript.jsonl", cookie(f.cookie)).status, 404)
}

// A file is served inert on the API's origin: an attachment, sandboxed, never sniffed, and
// only an inert type is named; any other type is application/octet-stream.
func TestAFileIsServedInert(t *testing.T) {
	f := newFilesAPI(t)
	html := []byte("<script>alert(document.cookie)</script>")
	cases := map[string]struct{ path, given, served string }{
		"html":       {"uploads/x.html", "text/html", "application/octet-stream"},
		"svg":        {"uploads/x.svg", "image/svg+xml", "application/octet-stream"},
		"png":        {"uploads/x.png", "image/png", "image/png"},
		"transcript": {"transcript.jsonl", "", "application/x-ndjson"},
	}
	for name, c := range cases {
		expect(t, f.upload(c.path, 0, 0, html, c.given).status, 200)
		got := f.read("content", "?path="+c.path, cookie(f.cookie))
		if got.status != 200 {
			t.Fatalf("%s: %d %s", name, got.status, got.raw)
		}
		h := got.header
		if h.Get("Content-Type") != c.served || !strings.HasPrefix(h.Get("Content-Disposition"), "attachment") ||
			h.Get("Content-Security-Policy") != "sandbox; default-src 'none'" || h.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("%s: headers %v", name, h)
		}
		urls := f.read("urls", "?path="+c.path, cookie(f.cookie))
		signed, err := url.Parse(urls.body["objects"].([]any)[0].(map[string]any)["url"].(string))
		if err != nil {
			t.Fatal(err)
		}
		q := signed.Query()
		if q.Get("response-content-disposition") != "attachment" || q.Get("response-content-type") != c.served {
			t.Fatalf("%s: presigned %s", name, signed)
		}
	}
}
