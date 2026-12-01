package rotator

import (
	"context"
	"os"
	"strings"
	"testing"
)

// A login's identity is its account and its organization, never its email: one Claude account
// can sign in to a Team seat and to a personal Max plan, and each sign-in is a login of its own.

const (
	teamLogin = `{"accessToken":"team-access-tok","refreshToken":"team-refresh-tok","accountUuid":"acct-a",` +
		`"organizationUuid":"org-team","subscriptionType":"team"}`
	maxLogin = `{"accessToken":"max-access-tok","refreshToken":"max-refresh-tok","accountUuid":"acct-a",` +
		`"organizationUuid":"org-max","subscriptionType":"max"}`
)

// A capture sends the login's organization, and its name tells the subscription apart.
func TestACaptureNamesTheLoginsOrganizationAndSubscription(t *testing.T) {
	e := newEnv(t, false)
	e.personDir("acct-a")
	e.setLogin(maxLogin)
	e.opts.CaptureLogins, e.opts.Hostname = true, "devbox"
	r := e.rotator()
	r.Step(context.Background(), e.rows())
	bodies := e.core.bodies("POST /machines/" + machineID + "/logins")
	if len(bodies) != 1 {
		t.Fatalf("calls %v", e.core.keys())
	}
	for k, want := range map[string]any{"name": "Ann (max) on devbox", "account_uuid": "acct-a",
		"organization_uuid": "org-max"} {
		if bodies[0].body[k] != want {
			t.Errorf("%s = %v, want %v", k, bodies[0].body[k], want)
		}
	}
}

func TestACaptureNameCutsThePersonFirst(t *testing.T) {
	long := "Annabelle Wilhelmina Featherstonehaugh-Cholmondeley the Third"
	got := captureName(long, "", "team", "devbox")
	if n := len([]rune(got)); n > nameMax {
		t.Fatalf("%q is %d runes", got, n)
	}
	if want := " (team) on devbox"; got[len(got)-len(want):] != want {
		t.Errorf("name %q", got)
	}
	if got := captureName("Ann", "", "", "devbox"); got != "Ann on devbox" {
		t.Errorf("name %q", got)
	}
}

// A dir that held the Team login and now holds a Max login of the same account (a person ran
// /login) holds another login: fleetd writes nothing back over the Team row, releases it, and
// leaves the dir's login as it is.
func TestADirLoggedInToAnotherOrganizationIsReleasedNotWrittenBack(t *testing.T) {
	e := newEnv(t, true)
	e.setLogin(teamLogin)
	st := e.state0()
	st.Lease.AccountUUID, st.Lease.OrganizationUUID = "acct-a", "org-team"
	if err := writeJSON(statePath(e.state, e.cfg), st); err != nil {
		t.Fatal(err)
	}
	r := e.rotator()
	e.start(r)
	e.setLogin(maxLogin)
	r.Step(context.Background(), e.rows())
	if n := len(e.core.bodies("PUT /leases/old")); n != 0 {
		t.Fatalf("a Max login was written back over the Team row: calls %v", e.core.keys())
	}
	if n := len(e.core.bodies("DELETE /leases/old")); n != 1 {
		t.Fatalf("calls %v", e.core.keys())
	}
	if st := e.state0(); st.Lease != nil {
		t.Fatalf("state %+v", st.Lease)
	}
	if e.login() != maxLogin {
		t.Fatalf("file %s", e.login())
	}
}

// A state file that an earlier fleetd wrote holds the lease's account but no organization. The
// lease's row then names no organization to fleetd, so a refreshed login of that account is
// written back.
func TestAStateFileWithNoOrganizationStillWritesBack(t *testing.T) {
	e := newEnv(t, true)
	e.setLogin(teamLogin)
	st := e.state0()
	st.Lease.AccountUUID, st.Lease.OrganizationUUID = "acct-a", ""
	if err := writeJSON(statePath(e.state, e.cfg), st); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(statePath(e.state, e.cfg))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "organization_uuid") {
		t.Fatalf("state file %s", raw)
	}
	r := e.rotator()
	e.start(r)
	refreshed := `{"accessToken":"team-access-tok-2","refreshToken":"team-refresh-tok-2","accountUuid":"acct-a",` +
		`"organizationUuid":"org-team","subscriptionType":"team"}`
	e.setLogin(refreshed)
	r.Step(context.Background(), e.rows())
	wb := e.core.bodies("PUT /leases/old")
	if len(wb) != 1 {
		t.Fatalf("calls %v", e.core.keys())
	}
	if l := loginOf(t, wb[0]); l["refreshToken"] != "team-refresh-tok-2" || l["organizationUuid"] != "org-team" {
		t.Errorf("write-back login %v", l)
	}
	if n := len(e.core.bodies("DELETE /leases/old")); n != 0 {
		t.Fatalf("the lease was released: calls %v", e.core.keys())
	}
}
