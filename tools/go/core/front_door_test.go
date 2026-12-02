package main

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"testing"
)

// Pomerium's signed identity (#9444): with the setting on, a browser with no session whose
// X-Pomerium-Jwt-Assertion verifies is a person signed in, whose principal the setting maps
// from its email. Mapped to the principal that owns a machine's fleet token, it passes the
// machine-owner checks of the person routes and reads that person's transcripts.

const authVectors = "../../../backend/tests/fixtures/auth-vectors.json"

type frontDoorFixture struct {
	JWKS     json.RawMessage `json:"jwks"`
	Live     string          `json:"live"`
	Settings struct {
		Issuer   string `json:"issuer"`
		Audience string `json:"audience"`
		JWKSURL  string `json:"jwks_url"`
	} `json:"settings"`
}

func loadFrontDoorFixture(t *testing.T) frontDoorFixture {
	t.Helper()
	raw, err := os.ReadFile(authVectors)
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		FrontDoor frontDoorFixture `json:"front_door"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	return doc.FrontDoor
}

// frontDoorJWKS answers the vectors' test JWKS for any URL.
func frontDoorJWKS(t *testing.T) func(context.Context, string) ([]byte, error) {
	jwks := loadFrontDoorFixture(t).JWKS
	return func(context.Context, string) ([]byte, error) { return jwks, nil }
}

// frontDoorOn stores the settings that map the vectors' owner@example.com to principal.
func frontDoorOn(a *api, principal string) {
	a.t.Helper()
	f := loadFrontDoorFixture(a.t)
	for name, value := range map[string]any{
		"front_door_identity": true, "front_door_issuer": f.Settings.Issuer,
		"front_door_audience": f.Settings.Audience, "front_door_jwks_url": f.Settings.JWKSURL,
		"front_door_people": []string{"owner@example.com=" + principal},
	} {
		raw, _ := json.Marshal(value)
		a.sql(`INSERT INTO settings (name, value) VALUES ($1, $2::jsonb)
			ON CONFLICT (name) DO UPDATE SET value = EXCLUDED.value`, name, string(raw))
	}
}

func frontDoor(token string) func(*http.Request) {
	return func(r *http.Request) {
		r.Header.Del("Authorization")
		r.Header.Del("Cookie")
		r.Header.Set("X-Pomerium-Jwt-Assertion", token)
		r.Header.Set("X-ScadBuddy-Request", "1")
	}
}

// The machine's owner, signed in by the front door, asks it for a rescan and forgets it; the
// setting fleet_rescan_any_machine and fleet_forget_any_machine stay off, so only the
// machine-owner check lets them through.
func TestTheFrontDoorsOwnerPassesTheMachineOwnerChecks(t *testing.T) {
	l := newLogins(t)
	live := loadFrontDoorFixture(t).Live
	// The setting off: the header is no one.
	expect(t, l.do("POST", rescanPath(machineID), "", frontDoor(live)).body["reason"], "not_a_person")

	frontDoorOn(l.api, bob)
	// Mapped to another person: not the machine's owner.
	expect(t, l.do("POST", rescanPath(machineID), "", frontDoor(live)).body["reason"], "rescan-not-allowed")

	frontDoorOn(l.api, alice)
	expect(t, l.do("POST", rescanPath(machineID), "", frontDoor(live)).status, 200)
	// A forged header is no one.
	forged := live[:len(live)-6] + "AAAAAA"
	expect(t, l.do("DELETE", forgetPath(machineID), "", frontDoor(forged)).body["reason"], "signed_out")
	expect(t, l.machines(), 1)
	expect(t, l.do("DELETE", forgetPath(machineID), "", frontDoor(live)).status, 204)
	expect(t, l.machines(), 0)
	expect(t, l.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.forget-machine' AND principal_id = $1`, alice), 1)
}

// The transcripts' reads (fleet.transcripts) take a front-door person as their own person.
func TestTheFrontDoorsOwnerReadsTheirTranscripts(t *testing.T) {
	f := newFilesAPI(t)
	expect(t, f.upload("transcript.jsonl", 0, 0, []byte("{\"a\":1}\n"), "").status, 200)
	live := loadFrontDoorFixture(t).Live
	expect(t, f.read("content", "?path=transcript.jsonl", frontDoor(live)).status, 403)
	frontDoorOn(f.api, alice)
	expect(t, f.read("content", "?path=transcript.jsonl", frontDoor(live)).status, 200)
	frontDoorOn(f.api, bob)
	expect(t, f.read("content", "?path=transcript.jsonl", frontDoor(live)).status, 404)
}
