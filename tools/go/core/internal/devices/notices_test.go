package devices

import (
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

func TestNoticesAreThePrintersAsTheDevicesOwner(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	py := h.python(200, `{"printers": [
		{"id": "p/1", "name": "Left", "activity": "printing", "job_name": "Bracket", "progress": 32},
		{"id": "p2", "name": "Right", "activity": "paused", "job_name": "Nova", "progress": 50},
		{"id": "p3", "name": "Back", "activity": "idle"}]}`)
	got := h.do("GET", "/api/v1/devices/notices", d.token, "")
	expectStatus(t, got, 200)
	b, _ := json.Marshal(got.body["notices"])
	var notices []DeviceNotice
	if err := json.Unmarshal(b, &notices); err != nil || len(notices) != 2 {
		t.Fatalf("%v: %s", err, b)
	}
	right, left := notices[0], notices[1]
	expect(t, right.ID, "print-notice:p2")
	expect(t, right.Attention, true)
	expect(t, right.Path, "/printers/p2")
	expect(t, left.Attention, false)
	expect(t, left.Path, "/printers/p%2F1")
	for _, want := range []string{`"kind":"notification"`, `"name":"Left: Printing"`, `"name":"Bracket"`, `"intValue":"32"`} {
		if !strings.Contains(string(left.Snapshot), want) {
			t.Errorf("the notice lacks %s: %s", want, left.Snapshot)
		}
	}

	if len(py.requests) != 1 {
		t.Fatalf("%d requests to Python", len(py.requests))
	}
	asked := py.requests[0]
	expect(t, asked.Method+" "+asked.URL.Path, "GET /api/v1/print/printers/now")
	expect(t, asked.Header.Get("Authorization"), "")
	expect(t, asked.Header.Get(AssertionHeader), Assertion(h.store.Keys.Derive(AssertionKeyInfo), RoutePrinters, d.id,
		assertedPrinters, owner, h.clock.now().Add(AssertionTTL)))
}

// The app's tests read this file: what core answers for the printers in it.
const noticesFixture = "../../../../../app/ScadBuddy.Tests/fixtures/notices.json"

func TestTheAppsFixtureIsWhatCoreAnswers(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.python(200, `{"printers": [
		{"id": "p1", "name": "Left", "activity": "printing", "job_name": "Bracket", "progress": 32.4, "layer": 9, "total_layers": 90, "remaining_minutes": 81},
		{"id": "p2", "name": "Right", "activity": "paused", "job_name": "Nova", "progress": 50, "layer": 3, "total_layers": 6,
		 "hms": [{"code": "0C008042", "description": "Spaghetti detected.", "severity_label": "serious"}]},
		{"id": "p3", "name": "Back", "activity": "finished"},
		{"id": "p4", "name": "Attic", "activity": "unknown", "error": "Bambuddy did not answer."}]}`)
	got := h.do("GET", "/api/v1/devices/notices", d.token, "")
	expectStatus(t, got, 200)
	b, err := json.MarshalIndent(got.body, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	b = append(b, '\n')
	if os.Getenv("UPDATE_FIXTURES") != "" {
		if err := os.WriteFile(noticesFixture, b, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	want, err := os.ReadFile(noticesFixture)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != string(want) {
		t.Errorf("run with UPDATE_FIXTURES=1; core answers\n%s", b)
	}
}

func TestNoticesThatCannotBeRead(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.python(502, `<html>`)
	got := h.do("GET", "/api/v1/devices/notices", d.token, "")
	expectStatus(t, got, 503)
	expect(t, got.body["reason"], any("printers_unread"))
	expectStatus(t, h.do("GET", "/api/v1/devices/notices", "sbdev_none", ""), 401)
}
