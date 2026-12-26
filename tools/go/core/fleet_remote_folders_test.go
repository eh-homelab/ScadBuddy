package main

import (
	"fmt"
	"net/http"
	"testing"
)

// The folders in which a machine's fleetd keeps a Remote Control server (#11803): a person writes the
// list, fleetd reads it with its rescan poll and reports how each server stands.

const remoteFoldersRead = "/api/v1/fleet/remote-folders"

func remoteFoldersPath(machine string) string {
	return "/api/v1/fleet/machines/" + machine + "/remote-folders"
}

// folderLogins has the spawn setting on and a session in knownDir.
func folderLogins(t *testing.T) *logins {
	l := newLogins(t)
	l.settingOn("fleet_tmux_spawn")
	l.inTmux(uuid())
	return l
}

func (l *logins) setFolder(cookie string, pairs ...any) answer {
	l.t.Helper()
	return l.do("PUT", remoteFoldersPath(machineID), object(pairs...), personCookie(cookie))
}

func (l *logins) folders() []any {
	l.t.Helper()
	got := l.do("GET", remoteFoldersRead, "", personCookie(l.cookie))
	expect(l.t, got.status, 200)
	return got.body["folders"].([]any)
}

func (l *logins) polledFolders() []any {
	l.t.Helper()
	return l.rotator("GET", "/machines/"+machineID+"/rescan", "", 200).body["remote_folders"].([]any)
}

func TestAPersonSetsAFolderAndFleetdReadsAndReportsIt(t *testing.T) {
	l := folderLogins(t)
	expect(t, l.polledFolders(), []any{})

	added := l.setFolder(l.cookie, "dir", knownDir)
	expect(t, []any{added.status, added.body["dir"], added.body["mode"], added.body["state"]},
		[]any{200, knownDir, "same-dir", nil})
	id := added.body["id"].(string)
	changed := l.setFolder(l.cookie, "dir", knownDir, "mode", "worktree")
	expect(t, []any{changed.status, changed.body["id"], changed.body["mode"]}, []any{200, id, "worktree"})
	expect(t, l.polledFolders(), []any{map[string]any{"id": id, "dir": knownDir, "mode": "worktree", "paused": false}})
	expect(t, l.audits("fleet.remote-folder-set"), 2)

	// fleetd's report shows on the page. A folder no longer on the list is left out.
	got := l.rotator("PUT", "/machines/"+machineID+"/remote-folders", mustJSON(map[string]any{"folders": []any{
		map[string]any{"id": id, "state": "waiting-for-person", "reason": "folder-trust"},
		map[string]any{"id": uuid(), "state": "connected"},
	}}), 200)
	expect(t, got.body["recorded"], 1.0)
	row := l.folders()[0].(map[string]any)
	expect(t, []any{row["state"], row["reason"], row["reported_at"] != nil}, []any{"waiting-for-person", "folder-trust", true})
	bad := l.rotator("PUT", "/machines/"+machineID+"/remote-folders",
		mustJSON(map[string]any{"folders": []any{map[string]any{"id": id, "state": "happy"}}}), 422)
	expect(t, bad.status, 422)

	// Taken off with the setting off too: a person can always end what the list keeps running.
	l.sql(`DELETE FROM settings WHERE name = 'fleet_tmux_spawn'`)
	one := remoteFoldersPath(machineID) + "/" + id
	expect(t, l.do("DELETE", one, "", personCookie(l.cookie)).status, 200)
	again := l.do("DELETE", one, "", personCookie(l.cookie))
	expect(t, []any{again.status, again.body["reason"]}, []any{404, "unknown-folder"})
	expect(t, l.polledFolders(), []any{})
	expect(t, l.audits("fleet.remote-folder-remove"), 1)
}

func TestAFolderTakesASpawnsRules(t *testing.T) {
	l := newLogins(t)
	l.inTmux(uuid())
	off := l.setFolder(l.cookie, "dir", knownDir)
	expect(t, []any{off.status, off.body["reason"]}, []any{409, "tmux-off"})
	l.settingOn("fleet_tmux_spawn")
	unknown := l.setFolder(l.cookie, "dir", "/etc")
	expect(t, []any{unknown.status, unknown.body["reason"]}, []any{422, "unknown-dir"})
	expect(t, l.setFolder(l.cookie, "dir", knownDir, "mode", "session").status, 422)

	other := l.person("mallory")
	refused := l.setFolder(other, "dir", knownDir)
	expect(t, []any{refused.status, refused.body["reason"]}, []any{403, "tmux-not-allowed"})
	added := l.setFolder(l.cookie, "dir", knownDir)
	expect(t, added.status, 200)
	gone := l.do("DELETE", remoteFoldersPath(machineID)+"/"+added.body["id"].(string), "", personCookie(other))
	expect(t, []any{gone.status, gone.body["reason"]}, []any{403, "tmux-not-allowed"})

	write, _ := accessToken(l.api, "write")
	for name, with := range map[string]func(*http.Request){
		"a write token":       bearer(write),
		"a delegated session": personCookie(l.delegated(alice)),
		"the machine's token": bearer(l.token),
		"the agent service":   bearer(l.api.token),
	} {
		got := l.do("PUT", remoteFoldersPath(machineID), object("dir", knownDir), with)
		if got.status != 401 && got.status != 403 {
			t.Errorf("%s sets a folder: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, len(l.folders()), 1)
}

func TestAFolderIsPausedWhileItsPersonMayNotSpawn(t *testing.T) {
	l := folderLogins(t)
	l.settingOn("fleet_tmux_any_person")
	expect(t, l.setFolder(l.person("mallory"), "dir", knownDir).status, 200)
	paused := func() any { return l.polledFolders()[0].(map[string]any)["paused"] }
	expect(t, paused(), false)
	l.sql(`DELETE FROM settings WHERE name = 'fleet_tmux_any_person'`)
	expect(t, paused(), true)
	expect(t, l.setFolder(l.cookie, "dir", knownDir).status, 200)
	expect(t, paused(), false)
	l.sql(`DELETE FROM settings WHERE name = 'fleet_tmux_spawn'`)
	expect(t, paused(), true)
}

func TestFleetdReadsWhetherItMayReopenSessions(t *testing.T) {
	l := folderLogins(t)
	reopen := func() any {
		return l.rotator("GET", "/machines/"+machineID+"/rescan", "", 200).body["reopen_sessions"]
	}
	expect(t, reopen(), true)
	l.sql(`DELETE FROM settings WHERE name = 'fleet_tmux_spawn'`)
	expect(t, reopen(), false)
}

func TestAMachineReportsOnlyItsOwnFolders(t *testing.T) {
	l := folderLogins(t)
	id := l.setFolder(l.cookie, "dir", knownDir).body["id"]
	report := mustJSON(map[string]any{"folders": []any{map[string]any{"id": id, "state": "connected"}}})
	laptop, token := l.laptop()
	expect(t, l.do("PUT", rotatorBase+"/machines/"+machineID+"/remote-folders", report, bearer(token)).status, 403)
	own := l.do("PUT", rotatorBase+"/machines/"+laptop+"/remote-folders", report, bearer(token))
	expect(t, []any{own.status, own.body["recorded"]}, []any{200, 0.0})
	expect(t, l.folders()[0].(map[string]any)["state"], nil)
}

func TestAMachineHoldsABoundedNumberOfFolders(t *testing.T) {
	l := folderLogins(t)
	for i := range 20 {
		l.sql(`INSERT INTO fleet_remote_folders (id, machine_id, dir, set_by) VALUES (gen_random_uuid(), $1, $2, 'x')`,
			machineID, fmt.Sprintf("/home/elan/%d", i))
	}
	full := l.setFolder(l.cookie, "dir", knownDir)
	expect(t, []any{full.status, full.body["reason"]}, []any{409, "too-many-folders"})
	// One on the list still changes, also when its directory is no longer known.
	expect(t, l.setFolder(l.cookie, "dir", "/home/elan/3", "mode", "worktree").status, 200)
}
