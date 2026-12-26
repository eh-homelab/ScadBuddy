package main

import (
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// Core can start before the API has applied a migration that a fleet route needs. The route then
// says so, and a read leaves out what it cannot know.

// unmigrated takes the migration out of the API's ledger, as before the API applied it.
func (a *api) unmigrated(id string) {
	a.t.Helper()
	expect(a.t, a.count(`SELECT count(*) FROM scadbuddy_migrations WHERE id = $1`, id), 1)
	a.sql(`DELETE FROM scadbuddy_migrations WHERE id = $1`, id)
	fleet.ForgetMigrations()
}

func TestTheUnsentCountsWaitForTheirMigration(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.tellUnsent(true, unsentOf(f.session, 5, 3, 1)).status, 200)
	f.unmigrated("20261224T1733Z_fleet_session_unsent")

	for _, got := range []answer{f.rotator("GET", unsentPath, ""), f.tellUnsent(true, "")} {
		expect(t, []any{got.status, got.body["reason"]}, []any{503, "not-migrated"})
	}
	read := func(path string) map[string]any {
		t.Helper()
		got := f.do("GET", filesBase+path, "", cookie(f.cookie))
		expect(t, got.status, 200)
		return got.body
	}
	expect(t, read("/uploads")["uploads"], []any{})
	uploads, listed := onlyHost(t, read("/sessions/"+f.session+"/touches"))["uploads"]
	expect(t, []any{uploads, listed}, []any{nil, true})
	expect(t, f.rotator("PUT", onMachine+f.session, endedBody).status, 200)
	uploads, listed = read("/ended-sessions")["sessions"].([]any)[0].(map[string]any)["uploads"]
	expect(t, []any{uploads, listed}, []any{nil, true})
}

func TestAnAskToArchiveAndAShellsArchiveWaitForTheirMigration(t *testing.T) {
	s := newShells(t)
	shell := s.openShell()
	expect(t, s.start(shell).status, 200)
	expect(t, s.record(shell, "offset", 0, "text", castHead, "end", map[string]any{"exit_code": 0, "reason": "exited"}).status, 200)
	s.api.unmigrated("20261225T2035Z_fleet_shell_archive")

	session := filesBase + "/machines/" + machineID + "/sessions/" + s.files.session + "/archived"
	for _, got := range []answer{
		s.do("PUT", session, `{"archived": true, "when_ended": true}`, cookie(s.files.cookie)),
		s.person("PUT", "/shells/"+shell+"/archived", s.cookie, `{"archived": true}`),
	} {
		expect(t, []any{got.status, got.body["reason"]}, []any{503, "not-migrated"})
	}
	// Once the session ended, the same body is a plain archive, which needs no ask.
	expect(t, s.files.rotator("PUT", onMachine+s.files.session, endedBody).status, 200)
	got := s.do("PUT", session, `{"archived": true, "when_ended": true}`, cookie(s.files.cookie))
	expect(t, []any{got.status, got.body["archived"]}, []any{200, true})
}

// fleetd changes nothing without the key, where an empty list has it stop its servers.
func TestTheRescanReadLeavesOutTheFoldersBeforeTheirMigration(t *testing.T) {
	l := folderLogins(t)
	read := func() (any, bool) {
		t.Helper()
		folders, listed := l.rotator("GET", "/machines/"+machineID+"/rescan", "", 200).body["remote_folders"]
		return folders, listed
	}
	folders, listed := read()
	expect(t, []any{folders, listed}, []any{[]any{}, true})
	l.unmigrated("20261225T2037Z_fleet_remote_control_folders")
	folders, listed = read()
	expect(t, []any{folders, listed}, []any{nil, false})
}
