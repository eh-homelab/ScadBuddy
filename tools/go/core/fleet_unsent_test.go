package main

import (
	"fmt"
	"testing"
)

// How many of a session's files are only on its machine (#11588, internal/fleet/unsent.go): fleetd
// tells core the sessions whose count changed, and the person sees it on the Fleet page's rows and on
// the session's page.

const unsentPath = "/machines/" + machineID + "/unsent-files"

func unsentOf(session string, files, unsent, held int) string {
	return fmt.Sprintf(`{"session_id": %q, "files": %d, "unsent": %d, "held": %d}`, session, files, unsent, held)
}

func (f *filesAPI) tellUnsent(done bool, sessions string) answer {
	f.t.Helper()
	return f.rotator("PUT", unsentPath, fmt.Sprintf(`{"sessions": [%s], "done": %t}`, sessions, done))
}

// uploads is the live session's in the list the Fleet page reads, its ended row's, or its page's.
func (f *filesAPI) uploadsIn(where string) map[string]any {
	f.t.Helper()
	at := map[string][2]string{"live": {"/uploads", "uploads"}, "ended": {"/ended-sessions", "sessions"},
		"page": {"/sessions/" + f.session + "/touches", "hosts"}}[where]
	got := f.do("GET", filesBase+at[0], "", cookie(f.cookie))
	expect(f.t, got.status, 200)
	for _, row := range got.body[at[1]].([]any) {
		if id := row.(map[string]any)["session_id"]; id == nil || id == f.session {
			return row.(map[string]any)["uploads"].(map[string]any)
		}
	}
	f.t.Fatalf("no row of the session in %s", where)
	return nil
}

func TestAPersonSeesWhatIsOnlyOnTheMachine(t *testing.T) {
	f := newFilesAPI(t)

	// The machine never told: nothing is known, and that is no "every file is sent".
	for _, where := range []string{"live", "page"} {
		expect(t, f.uploadsIn(where)["counted_at"], nil)
	}

	expect(t, f.tellUnsent(false, unsentOf(f.session, 5, 3, 1)).status, 200)
	expect(t, f.uploadsIn("live")["counted_at"], nil) // more of the write is to come
	expect(t, f.tellUnsent(true, "").status, 200)
	for _, where := range []string{"live", "page"} {
		got := f.uploadsIn(where)
		expect(t, got["counted_at"] != nil, true)
		expect(t, got["files"], 5.0)
		expect(t, got["unsent"], 3.0)
		expect(t, got["held"], 1.0)
	}

	// It ends, and leaves the live list for the ended ones.
	expect(t, f.rotator("PUT", onMachine+f.session, endedBody).status, 200)
	expect(t, f.uploadsIn("ended")["unsent"], 3.0)
	expect(t, len(f.do("GET", filesBase+"/uploads", "", cookie(f.cookie)).body["uploads"].([]any)), 0)

	// Every file sent: no row is kept, and the time says that it is known.
	expect(t, f.tellUnsent(true, unsentOf(f.session, 5, 0, 0)).status, 200)
	expect(t, f.count(`SELECT count(*) FROM fleet_session_unsent`), 0)
	got := f.uploadsIn("ended")
	expect(t, got["counted_at"] != nil, true)
	expect(t, got["files"], nil)
	expect(t, got["unsent"], 0.0)
}

func TestFleetdReadsTheCountsCoreHolds(t *testing.T) {
	f := newFilesAPI(t)
	other := uuid()
	expect(t, f.rotator("PUT", onMachine+other, endedBody).status, 200)
	missing := uuid()
	got := f.tellUnsent(true, unsentOf(f.session, 2, 1, 0)+","+unsentOf(other, 9, 9, 9)+","+unsentOf(missing, 1, 1, 0))
	expect(t, got.status, 200)
	unknown := got.body["unknown"].([]any)
	expect(t, len(unknown), 1)
	expect(t, unknown[0], missing)

	first := f.rotator("GET", unsentPath+"?limit=1", "")
	expect(t, first.status, 200)
	expect(t, first.body["more"], true)
	id := first.body["sessions"].([]any)[0].(map[string]any)["session_id"].(string)
	second := f.rotator("GET", unsentPath+"?after="+id, "")
	expect(t, second.body["more"], false)
	expect(t, len(second.body["sessions"].([]any)), 1)

	// A count replaces the one before it, and the session's row takes its count with it.
	expect(t, f.tellUnsent(true, unsentOf(f.session, 3, 2, 2)).status, 200)
	expect(t, f.count(`SELECT unsent FROM fleet_session_unsent WHERE files = 3`), 2)
	f.sql(`DELETE FROM fleet_session_hosts WHERE session_id = $1::uuid`, other)
	expect(t, f.count(`SELECT count(*) FROM fleet_session_unsent`), 1)
}

func TestAMachineTellsItsOwnCounts(t *testing.T) {
	f := newFilesAPI(t)
	token, _ := accessToken(f.api, "fleet")
	expect(t, f.do("PUT", rotatorBase+"/machines/6"+machineID[1:], machineBody(), bearer(token)).status, 200)
	expect(t, f.do("GET", rotatorBase+unsentPath, "", bearer(token)).status, 403)
	expect(t, f.do("PUT", rotatorBase+unsentPath, `{"sessions": [], "done": true}`, bearer(token)).status, 403)
	for _, bad := range []string{unsentOf(f.session, 1, 2, 0), unsentOf(f.session, 2, 1, 2), unsentOf(f.session, -1, 0, 0),
		unsentOf("nope", 1, 1, 0), unsentOf(f.session, 1, 1, 0) + "," + unsentOf(f.session, 1, 1, 0)} {
		expect(t, f.tellUnsent(true, bad).status, 422)
	}
	expect(t, f.rotator("PUT", unsentPath, `{"sessions": []}`).status, 422)
	expect(t, f.count(`SELECT count(*) FROM fleet_unsent_counts`), 0)

	// Another person's Fleet page names none of them.
	expect(t, f.tellUnsent(true, unsentOf(f.session, 1, 1, 0)).status, 200)
	theirs := f.do("GET", filesBase+"/uploads", "", cookie(signIn(f.api, alice+"-other")))
	expect(t, theirs.status, 200)
	expect(t, len(theirs.body["uploads"].([]any)), 0)
}
