package main

import (
	"net/http"
	"testing"
)

// The setting allow_anonymous (#9412, #9453) lets a caller with no credential use the person
// routes of the areas it names, or of every area with "all", as the principal
// person_routes_anonymous_as names, else user:anonymous. Off by default; it never lets a
// service through.

// allowAnonymous stores allow_anonymous as the API does: a JSON list.
func allowAnonymous(a *api, value string) {
	a.t.Helper()
	a.sql(`INSERT INTO settings (name, value) VALUES ('allow_anonymous', $1::jsonb)
		ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, value)
}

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
		if got.status != 401 && got.status != 403 || got.body["reason"] == "rescan-not-allowed" {
			t.Fatalf("%s: %d %s", label, got.status, got.raw)
		}
	}

	refused("the default")
	anonymousAs(l.api, `"`+alice+`"`)
	refused("a principal with no area")
	allowAnonymous(l.api, `[]`)
	refused("an empty list")
	allowAnonymous(l.api, `["tmux", "settings", "accounts", "money", "flows"]`)
	refused("every area but the fleet")
	allowAnonymous(l.api, `"fleet"`)
	refused("a value that is not a list")

	for _, allow := range []string{`["fleet"]`, `["all"]`} {
		allowAnonymous(l.api, allow)
		if got := rescan(signedOut); got.status != 200 {
			t.Fatalf("%s: rescan as alice: %d %s", allow, got.status, got.raw)
		}
		l.rotator("POST", "/machines/"+machineID+"/rescan", `{"seq": `+jsonNumber(float64(l.count(`SELECT rescan_seq FROM fleet_machines WHERE id = $1`, machineID)))+`}`, 200)
	}
	// Another site's page cannot send the header: without it the caller stays anonymous.
	noHeader := rescan(func(r *http.Request) { r.Header.Del("Authorization"); r.Header.Del("X-ScadBuddy-Request") })
	expect(t, noHeader.status, 403)
	// A service, and a read token, are still refused.
	expect(t, rescan(bearer(l.api.token)).status, 403)
	read, _ := accessToken(l.api, "read")
	expect(t, rescan(bearer(read)).status, 403)
	label := alice + " | anonymous caller (acting as " + alice + ")"
	expect(t, l.rescanLabels(), []string{label, label})

	// Acting as a principal whose token did not register the machine is that principal's
	// refusal, as for a person signed in themselves.
	anonymousAs(l.api, `"user:https://idp.example#bob"`)
	expect(t, rescan(signedOut).body["reason"], "rescan-not-allowed")
	// No principal, or one that is not a principal, is user:anonymous, which registered nothing.
	for _, value := range []string{`""`, `"has a space"`, `null`, `["` + alice + `"]`} {
		anonymousAs(l.api, value)
		expect(t, rescan(signedOut).body["reason"], "rescan-not-allowed")
	}
	l.sql(`DELETE FROM settings WHERE name = 'person_routes_anonymous_as'`)
	expect(t, rescan(signedOut).body["reason"], "rescan-not-allowed")
}

func TestAnAnonymousCallerWithNoPrincipalActsAsUserAnonymous(t *testing.T) {
	l := newLogins(t)
	allowAnonymous(l.api, `["fleet"]`)
	l.settingOn("fleet_forget_any_machine")
	got := l.do("DELETE", "/api/v1/fleet/machines/"+machineID, "", signedOut)
	if got.status != 204 {
		t.Fatalf("forget as user:anonymous: %d %s", got.status, got.raw)
	}
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.forget-machine' AND principal_id = $1
		AND principal_label = $2`, "user:anonymous", "anonymous caller (acting as user:anonymous)"), 1)
}

func TestAllowAnonymousReachesEveryPersonRouteOfItsArea(t *testing.T) {
	l := newLogins(t)
	path := "/api/v1/fleet/sessions/00000000-0000-4000-8000-000000000001/summary"
	refused := func(label string) {
		t.Helper()
		if got := l.do("PUT", path, object("text", "x"), signedOut); got.status != 401 && got.status != 403 {
			t.Fatalf("summary as anonymous, %s: %d %s", label, got.status, got.raw)
		}
	}
	refused("the default")
	allowAnonymous(l.api, `["tmux"]`)
	refused("tmux only")
	anonymousAs(l.api, `"`+alice+`"`)
	for _, allow := range []string{`["fleet"]`, `["all"]`} {
		allowAnonymous(l.api, allow)
		// Past the gate: the handler answers for alice, who owns no such session.
		if got := l.do("PUT", path, object("text", "x"), signedOut); got.status == 401 || got.status == 403 {
			t.Fatalf("summary as alice, %s: %d %s", allow, got.status, got.raw)
		}
	}
}

func TestTheSettingLetsAnAnonymousCallerAddAFleetLogin(t *testing.T) {
	l := newLogins(t)
	body := object("kind", "claude_login", "secret", loginOf(accountA, "a1"))
	expect(t, l.do("POST", fleetLoginsPath, body, signedOut).status, 401)
	allowAnonymous(l.api, `["tmux"]`)
	expect(t, l.do("POST", fleetLoginsPath, body, signedOut).status, 401)
	allowAnonymous(l.api, `["fleet"]`)
	anonymousAs(l.api, `"`+alice+`"`)
	got := l.do("POST", fleetLoginsPath, body, signedOut)
	if got.status != 200 {
		t.Fatalf("add as anonymous: %d %s", got.status, got.raw)
	}
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.add' AND principal_id = $1
		AND principal_label = $2`, alice, "anonymous caller (acting as "+alice+")"), 1)
}

func TestTheSettingLetsAnAnonymousCallerReadItsPrincipalsTranscripts(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte("{\"secret\":1}\n"), "").status, 200)
	content := filesBase + "/sessions/" + f.session + "/files/content?path=transcript.jsonl"
	urls := filesBase + "/sessions/" + f.session + "/files/urls?path=transcript.jsonl"
	expect(t, f.do("GET", content, "", signedOut).status, 403)
	allowAnonymous(f.api, `["tmux"]`)
	anonymousAs(f.api, `"`+alice+`"`)
	expect(t, f.do("GET", content, "", signedOut).status, 403)
	allowAnonymous(f.api, `["fleet"]`)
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
	allowAnonymous(a, `["money"]`)
	expect(t, a.do("GET", "/fleet/api/sessions", "", signedOut).status, 403)
	allowAnonymous(a, `["all"]`)
	anonymousAs(a, `"`+alice+`"`)
	expect(t, a.do("GET", "/fleet/api/sessions", "", signedOut).status, 200)
	expect(t, a.do("GET", "/fleet/api/sessions", "", bearer(a.token)).status, 403)
	// Fleet chat's reads (#9465) pass the same way.
	for _, path := range []string{"/fleet/api/channels", "/fleet/api/messages?channel=ops"} {
		expect(t, a.do("GET", path, "", signedOut).status, 200)
		expect(t, a.do("GET", path, "", bearer(a.token)).status, 403)
	}
}
