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
