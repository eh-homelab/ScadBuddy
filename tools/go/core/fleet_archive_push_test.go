package main

import (
	"fmt"
	"testing"
)

// The push an archive asks for (#11410, internal/fleet/archive_push.go): fleetd reads which
// archived sessions still have files to send and answers how many it could not, and the person
// sees that beside the mark.

const pushesPath = "/machines/" + machineID + "/archive-pushes"

func (f *filesAPI) pushAsks(query string) []any {
	f.t.Helper()
	got := f.rotator("GET", pushesPath+query, "")
	expect(f.t, got.status, 200)
	return got.body["pushes"].([]any)
}

func (f *filesAPI) endedList(query string) answer {
	f.t.Helper()
	got := f.do("GET", filesBase+"/ended-sessions"+query, "", cookie(f.cookie))
	expect(f.t, got.status, 200)
	return got
}

func (f *filesAPI) answerPush(ask any, files, unsent int) answer {
	f.t.Helper()
	return f.rotator("PUT", fmt.Sprintf("%s/%.0f", pushesPath, ask.(map[string]any)["id"]), object("files", files, "unsent", unsent))
}

func TestAnArchiveAsksForTheSessionsUnsentFiles(t *testing.T) {
	f := newFilesAPI(t)
	person := filesBase + "/machines/" + machineID + "/sessions/" + f.session + "/archived"
	own := onMachine + f.session + "/archived"
	expect(t, len(f.pushAsks("")), 0)
	expect(t, f.rotator("PUT", onMachine+f.session, endedBody).status, 200)

	// The page's archive and the command's both ask, and neither has an answer yet.
	for _, archive := range []func() answer{
		func() answer { return f.do("PUT", person, `{"archived": true}`, cookie(f.cookie)) },
		func() answer { return f.rotator("PUT", own, `{"archived": true}`) },
	} {
		got := archive()
		expect(t, got.status, 200)
		push := got.body["push"].(map[string]any)
		expect(t, push["asked_at"] != nil, true)
		expect(t, push["answered_at"], nil)
		expect(t, push["unsent"], nil)
		expect(t, len(f.pushAsks("")), 1)
	}
	ask := f.pushAsks("")[0]
	expect(t, ask.(map[string]any)["session_id"], f.session)
	expect(t, len(f.pushAsks(fmt.Sprintf("?after=%.0f", ask.(map[string]any)["id"]))), 0)

	// Files left: the machine is asked again, and the person sees how many.
	expect(t, f.answerPush(ask, 5, 2).status, 200)
	expect(t, len(f.pushAsks("")), 1)
	list := f.endedList("?archived=true")
	row := list.body["sessions"].([]any)[0].(map[string]any)["push"].(map[string]any)
	expect(t, row["files"], 5.0)
	expect(t, row["unsent"], 2.0)
	expect(t, list.body["unsent"], 0.0) // asked just now
	f.sql(`UPDATE fleet_archive_pushes SET asked_at = now() - interval '3 minutes'`)
	expect(t, f.endedList("").body["unsent"], 1.0)
	expect(t, f.endedList("?machine_id=" + "6" + machineID[1:]).body["unsent"], 0.0)
	touches := f.do("GET", filesBase+"/sessions/"+f.session+"/touches", "", cookie(f.cookie))
	expect(t, touches.body["hosts"].([]any)[0].(map[string]any)["push"].(map[string]any)["unsent"], 2.0)

	// Every file sent: nothing is asked any more, and the answer stays.
	expect(t, f.answerPush(ask, 5, 0).status, 200)
	expect(t, len(f.pushAsks("")), 0)
	expect(t, f.endedList("").body["unsent"], 0.0)
	expect(t, f.rotator("GET", own, "").body["push"].(map[string]any)["unsent"], 0.0)

	// Another archive is another push, and an answer to the first changes nothing.
	expect(t, f.rotator("PUT", own, `{"archived": true}`).status, 200)
	expect(t, len(f.pushAsks("")), 1)
	got := f.answerPush(ask, 5, 0)
	expect(t, got.status, 404)
	expect(t, got.body["reason"], "unknown-push")
}

func TestClearingTheMarkEndsThePush(t *testing.T) {
	f := newFilesAPI(t)
	own := onMachine + f.session + "/archived"
	for _, clear := range []func() answer{
		func() answer { return f.rotator("PUT", own, `{"archived": false}`) },
		func() answer { return f.rotator("PUT", onMachine+f.session, sessionBody()) },
	} {
		expect(t, f.rotator("PUT", onMachine+f.session, endedBody).status, 200)
		expect(t, f.rotator("PUT", own, `{"archived": true}`).status, 200)
		f.sql(`UPDATE fleet_archive_pushes SET asked_at = now() - interval '3 minutes'`)
		ask := f.pushAsks("")[0]
		expect(t, clear().status, 200)
		expect(t, len(f.pushAsks("")), 0)
		expect(t, f.rotator("GET", own, "").body["push"], nil)
		expect(t, f.endedList("").body["unsent"], 0.0)
		expect(t, f.answerPush(ask, 1, 0).status, 404)
	}
}

func TestAMachineAnswersItsOwnPushes(t *testing.T) {
	f := newFilesAPI(t)
	own := onMachine + f.session + "/archived"
	expect(t, f.rotator("PUT", onMachine+f.session, endedBody).status, 200)
	expect(t, f.rotator("PUT", own, `{"archived": true}`).status, 200)
	path := fmt.Sprintf("%s/%.0f", pushesPath, f.pushAsks("")[0].(map[string]any)["id"])
	other := "6" + machineID[1:]
	token, _ := accessToken(f.api, "fleet")
	expect(t, f.do("PUT", rotatorBase+"/machines/"+other, machineBody(), bearer(token)).status, 200)
	expect(t, f.do("GET", rotatorBase+pushesPath, "", bearer(token)).status, 403)
	expect(t, f.do("GET", rotatorBase+own, "", bearer(token)).status, 403)
	expect(t, f.do("PUT", rotatorBase+path, `{"files": 1, "unsent": 0}`, bearer(token)).status, 403)
	for _, bad := range []string{`{"files": 1, "unsent": 2}`, `{"files": -1, "unsent": 0}`, `{"files": 1}`} {
		expect(t, f.rotator("PUT", path, bad).status, 422)
	}
	expect(t, f.rotator("GET", pushesPath+"?limit=0", "").status, 422)
}

// A file fleetd cannot send keeps a push open. Once the retention deletes the session's uploads
// the push is not listed, so fleetd does not send them again; a machine that has not answered
// yet is still asked, and so is one whose session is archived again.
func TestASweepEndsAnAnsweredPush(t *testing.T) {
	f := newFilesAPI(t)
	own := onMachine + f.session + "/archived"
	expect(t, f.rotator("PUT", onMachine+f.session, endedBody).status, 200)
	expect(t, f.rotator("PUT", own, `{"archived": true}`).status, 200)
	sweep := func() {
		f.sql(`INSERT INTO fleet_swept_sessions (session_id) VALUES ($1::uuid)
			ON CONFLICT (session_id) DO UPDATE SET swept_at = now()`, f.session)
	}
	sweep()
	expect(t, len(f.pushAsks("")), 1)
	expect(t, f.answerPush(f.pushAsks("")[0], 3, 1).status, 200)
	expect(t, len(f.pushAsks("")), 1)
	sweep()
	expect(t, len(f.pushAsks("")), 0)
	expect(t, f.rotator("GET", own, "").body["push"].(map[string]any)["unsent"], 1.0)
	expect(t, f.rotator("PUT", own, `{"archived": true}`).status, 200)
	expect(t, len(f.pushAsks("")), 1)
}
