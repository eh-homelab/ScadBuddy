package main

import (
	"net/http"
	"testing"
)

// The entry "anonymous" of person_routes_also_allow (#9453) lets a caller with no credential
// use the fleet's routes as the principal person_routes_anonymous_as names. Off by default; on
// with no principal it lets no one through; it never reaches a route that does not set
// auth.Route.PersonAlso, and never a service.

// anonymousAs stores person_routes_anonymous_as as the API does: a JSON string.
func anonymousAs(a *api, value string) {
	a.t.Helper()
	a.sql(`INSERT INTO settings (name, value) VALUES ('person_routes_anonymous_as', $1::jsonb)
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, value)
}

// signedOut is a request with no credential that carries X-ScadBuddy-Request: 1, as the page's.
func signedOut(r *http.Request) {
	r.Header.Del("Authorization")
	r.Header.Del("Cookie")
	r.Header.Set("X-ScadBuddy-Request", "1")
}

func TestTheSettingLetsAnAnonymousCallerRescanAsItsPrincipal(t *testing.T) {
	l := newLogins(t)
	rescan := func(with func(*http.Request)) answer { return l.do("POST", rescanPath(machineID), "", with) }
	refused := func(label string) {
		t.Helper()
		got := rescan(signedOut)
		if got.status != 401 && got.status != 403 {
			t.Fatalf("%s: %d %s", label, got.status, got.raw)
		}
	}

	refused("the default")
	anonymousAs(l.api, `"`+alice+`"`)
	refused("a principal with the entry off")
	l.personAlso(`["anonymous"]`)
	for _, value := range []string{`""`, `"has a space"`, `null`, `["` + alice + `"]`} {
		anonymousAs(l.api, value)
		refused("the entry on, principal " + value)
	}
	l.sql(`DELETE FROM settings WHERE name = 'person_routes_anonymous_as'`)
	refused("the entry on, no principal row")

	anonymousAs(l.api, `"`+alice+`"`)
	got := rescan(signedOut)
	if got.status != 200 {
		t.Fatalf("rescan as alice: %d %s", got.status, got.raw)
	}
	// Another site's page cannot send the header: without it the caller stays anonymous.
	noHeader := rescan(func(r *http.Request) { r.Header.Del("Authorization"); r.Header.Del("X-ScadBuddy-Request") })
	expect(t, noHeader.status, 403)
	// A service, and a read token, are still refused.
	expect(t, rescan(bearer(l.api.token)).status, 403)
	read, _ := accessToken(l.api, "read")
	expect(t, rescan(bearer(read)).status, 403)
	expect(t, l.rescanLabels(), []string{alice + " | anonymous caller acting as " + alice})

	// Acting as a principal whose token did not register the machine is that principal's
	// refusal, as for a person signed in themselves.
	anonymousAs(l.api, `"user:https://idp.example#bob"`)
	expect(t, rescan(signedOut).body["reason"], "rescan-not-allowed")
}

func TestTheAnonymousEntryLeavesAPersonRouteThatDoesNotNameIt(t *testing.T) {
	l := newLogins(t)
	l.personAlso(`["anonymous", "delegated", "write_token"]`)
	anonymousAs(l.api, `"`+alice+`"`)
	path := "/api/v1/fleet/sessions/00000000-0000-4000-8000-000000000001/summary"
	got := l.do("PUT", path, object("text", "x"), signedOut)
	if got.status != 401 && got.status != 403 {
		t.Fatalf("summary as anonymous: %d %s", got.status, got.raw)
	}
}

func TestTheSettingLetsAnAnonymousCallerAddAFleetLogin(t *testing.T) {
	l := newLogins(t)
	body := object("kind", "claude_login", "secret", loginOf(accountA, "a1"))
	expect(t, l.do("POST", fleetLoginsPath, body, signedOut).status, 401)
	l.personAlso(`["anonymous"]`)
	anonymousAs(l.api, `"`+alice+`"`)
	got := l.do("POST", fleetLoginsPath, body, signedOut)
	if got.status != 200 {
		t.Fatalf("add as anonymous: %d %s", got.status, got.raw)
	}
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.add' AND principal_id = $1
		AND principal_label = $2`, alice, "anonymous caller acting as "+alice), 1)
}

func TestTheSettingLetsAnAnonymousCallerReadItsPrincipalsTranscripts(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte("{\"secret\":1}\n"), "").status, 200)
	content := filesBase + "/sessions/" + f.session + "/files/content?path=transcript.jsonl"
	urls := filesBase + "/sessions/" + f.session + "/files/urls?path=transcript.jsonl"
	expect(t, f.do("GET", content, "", signedOut).status, 403)
	f.sql(`INSERT INTO settings (name, value) VALUES ('person_routes_also_allow', '["anonymous"]'::jsonb)`)
	expect(t, f.do("GET", content, "", signedOut).status, 403)
	anonymousAs(f.api, `"`+alice+`"`)
	expect(t, f.do("GET", content, "", signedOut).raw, "{\"secret\":1}\n")
	expect(t, f.do("GET", urls, "", signedOut).status, 200)
	list := f.do("GET", filesBase+"/sessions", "", signedOut)
	expect(t, len(list.body["sessions"].([]any)), 1)
	expect(t, f.do("GET", filesBase+"/transcript-grants", "", signedOut).status, 200)
	// Acting as another principal, alice's session is not readable.
	anonymousAs(f.api, `"user:https://idp.example#bob"`)
	expect(t, f.do("GET", content, "", signedOut).status, 404)
}

func TestTheSettingLetsAnAnonymousCallerReachTheFleetThroughCore(t *testing.T) {
	fleet, _ := fakeFleet(t)
	a, _ := newFleetProxyAPI(t, fleet.URL)
	expect(t, a.do("GET", "/fleet/api/sessions", "", signedOut).status, 403)
	(&logins{api: a}).personAlso(`["anonymous"]`)
	anonymousAs(a, `"`+alice+`"`)
	expect(t, a.do("GET", "/fleet/api/sessions", "", signedOut).status, 200)
	expect(t, a.do("GET", "/fleet/api/sessions", "", bearer(a.token)).status, 403)
	// Fleet chat's reads (#9465) pass the same way.
	for _, path := range []string{"/fleet/api/channels", "/fleet/api/messages?channel=ops"} {
		expect(t, a.do("GET", path, "", signedOut).status, 200)
		expect(t, a.do("GET", path, "", bearer(a.token)).status, 403)
	}
}
