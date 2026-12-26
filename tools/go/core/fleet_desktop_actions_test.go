package main

import (
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// The assistant on a person's open remote desktop (#11901, internal/fleet/desktop_actions.go).

func newAssistedDesktops(t *testing.T) (*desktops, string) {
	t.Helper()
	d := newDesktops(t)
	d.personAlso(`["delegated"]`)
	return d, d.opened()
}

// looked is an approved look of alice's desktops.
func (d *desktops) looked(pairs ...any) string {
	d.t.Helper()
	id, got := d.approved(alice, actionBody("fleet_desktop_look", pairs...))
	if got.status != 200 || got.body["state"] != "done" {
		d.t.Fatalf("no look: %d %s", got.status, got.raw)
	}
	return id
}

func (d *desktops) seen(look, who, query string) answer {
	d.t.Helper()
	return d.agent("GET", actionsPath+"/"+look+"/picture?asked_by_kind=bearer&asked_by_id="+url.QueryEscape(who)+query, "")
}

func TestTheAssistantSeesADesktopOnceItsPersonApproved(t *testing.T) {
	d, desktop := newAssistedDesktops(t)
	id := d.ask(actionBody("fleet_desktop_look"))
	early := d.seen(id, "agent-1", "")
	expect(t, []any{early.status, early.body["reason"]}, []any{409, "look-over"})
	d.decide(id, "approved", "browser", alice)
	got := d.agent("POST", actionsPath+"/"+id+"/confirm", actionBody("fleet_desktop_look"))
	open := result(got)["desktops"].([]any)[0].(map[string]any)
	expect(t, []any{open["id"], open["at"], open["width"], open["height"]}, []any{desktop, "devbox:3389", 1280.0, 800.0})

	picture := d.seen(id, "agent-1", "")
	shown, _ := url.ParseQuery(picture.header.Get("X-ScadBuddy-Desktop"))
	expect(t, []any{picture.status, picture.raw, picture.header.Get("Content-Type"), shown.Get("id"), shown.Get("at"), shown.Get("width"), shown.Get("until") != ""},
		[]any{200, "JPEG", "image/jpeg", desktop, "devbox:3389", "1280", true})
	expect(t, d.seen(id, "agent-1", "&desktop_id="+desktop).status, 200)
	expect(t, d.seen(id, "agent-1", "&desktop_id=0-desktop9").status, 404)
	// It is that asker's look only, for its time, with the settings on.
	expect(t, d.seen(id, "agent-2", "").body["reason"], "look-over")
	d.sql(`DELETE FROM settings WHERE name = $1`, fleet.DesktopsSetting)
	expect(t, d.seen(id, "agent-1", "").body["reason"], "desktops-off")
	d.settingOn(fleet.DesktopsSetting)
	d.personAlso(`[]`)
	expect(t, d.seen(id, "agent-1", "").body["reason"], "assistant-not-allowed")
	d.personAlso(`["delegated"]`)
	d.sql(`UPDATE fleet_assistant_actions SET result = result || '{"until": "2026-01-01T00:00:00Z"}'`)
	expect(t, d.seen(id, "agent-1", "").body["reason"], "look-over")
	expect(t, d.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.desktop-look' AND principal_id = $1`, alice), 1)
}

func TestALookOfSeveralDesktopsNamesOne(t *testing.T) {
	d, first := newAssistedDesktops(t)
	d.opened()
	id := d.looked()
	expect(t, d.seen(id, "agent-1", "").status, 422)
	expect(t, d.seen(id, "agent-1", "&desktop_id="+first).status, 200)
	// One that names a desktop shows that one only, by its address once a look showed it.
	body := actionBody("fleet_desktop_look", "desktop_id", first)
	d.ask(body)
	if summary := d.text(`SELECT input_summary FROM ai_approvals ORDER BY created_at DESC LIMIT 1`); !strings.Contains(summary, "Desktop: devbox:3389") {
		t.Errorf("the approver does not see where: %s", summary)
	}
	_, one := d.approved(alice, body)
	expect(t, len(result(one)["desktops"].([]any)), 1)
}

func TestTheAssistantUsesADesktopStepByStep(t *testing.T) {
	d, desktop := newAssistedDesktops(t)
	unseen := d.agent("POST", actionsPath, actionBody("fleet_desktop_type", "desktop_id", desktop, "text", "ls"))
	expect(t, []any{unseen.status, unseen.body["reason"]}, []any{404, "unknown-desktop"})
	d.looked()
	for _, c := range []struct {
		body, shown string
		typed       []string
	}{
		{actionBody("fleet_desktop_type", "desktop_id", desktop, "text", "ls\n"), "The whole text:\nls\n", []string{`{"text":"ls\n","type":"text"}`}},
		{actionBody("fleet_desktop_press", "desktop_id", desktop, "keys", "Control+Shift+Escape"), "Press Control+Shift+Escape on", []string{
			`{"down":true,"key":"Control","type":"key"}`, `{"down":true,"key":"Shift","type":"key"}`, `{"down":true,"key":"Escape","type":"key"}`,
			`{"down":false,"key":"Escape","type":"key"}`, `{"down":false,"key":"Shift","type":"key"}`, `{"down":false,"key":"Control","type":"key"}`}},
		{actionBody("fleet_desktop_press", "desktop_id", desktop, "keys", "Space"), "Press Space on", []string{
			`{"down":true,"key":" ","type":"key"}`, `{"down":false,"key":" ","type":"key"}`}},
		{actionBody("fleet_desktop_click", "desktop_id", desktop, "x", 0, "y", 40), "Click the left button at 0, 40", []string{
			`{"buttons":0,"type":"pointer","x":0,"y":40}`, `{"buttons":1,"type":"pointer","x":0,"y":40}`, `{"buttons":0,"type":"pointer","x":0,"y":40}`}},
	} {
		id := d.ask(c.body)
		summary := d.text(`SELECT input_summary FROM ai_approvals WHERE id = $1::uuid`, id)
		for _, part := range []string{c.shown, "Desktop: devbox:3389", desktop} {
			if !strings.Contains(summary, part) {
				t.Errorf("the approver does not see %q: %s", part, summary)
			}
		}
		d.decide(id, "approved", "browser", alice)
		got := d.agent("POST", actionsPath+"/"+id+"/confirm", c.body)
		expect(t, []any{got.status, got.body["state"], result(got)["desktop_id"]}, []any{200, "done", desktop})
		for _, want := range c.typed {
			select {
			case typed := <-d.pod.typed:
				expect(t, typed, want)
			case <-time.After(5 * time.Second):
				t.Fatalf("%s never came", want)
			}
		}
		// The same call again does nothing more.
		expect(t, d.agent("POST", actionsPath+"/"+id+"/confirm", c.body).body["state"], "done")
	}
	expect(t, len(d.pod.typed), 0)
	expect(t, d.count(`SELECT count(*) FROM ai_audit WHERE action = 'fleet.desktop-input'`), 4)
	expect(t, d.count(`SELECT count(*) FROM ai_audit WHERE detail LIKE '%ls\n%'`), 0)
}

func TestARefusedDesktopStepDoesNothing(t *testing.T) {
	d, desktop := newAssistedDesktops(t)
	d.looked()
	wide := actionBody("fleet_desktop_click", "desktop_id", desktop, "x", 1280, "y", 1, "button", "right", "clicks", 2)
	_, got := d.approved(alice, wide)
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "outside-desktop"})
	// A character that the machine's keyboard lacks.
	_, got = d.approved(alice, actionBody("fleet_desktop_type", "desktop_id", desktop, "text", "no such key"))
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "text-refused"})
	<-d.pod.typed
	// Another person's approval opens nothing of alice's, and one not signed in is none.
	plain := actionBody("fleet_desktop_type", "desktop_id", desktop, "text", "ls")
	d.person(bob)
	_, got = d.approved(bob, plain)
	expect(t, []any{got.status, got.body["reason"]}, []any{404, "unknown-desktop"})
	d.personAlso(`["delegated", "anonymous"]`)
	_, got = d.approved("browser", plain)
	expect(t, []any{got.status, got.body["reason"]}, []any{403, "approver-signed-out"})
	expect(t, len(d.pod.typed), 0)

	for name, pairs := range map[string][]any{
		"a key that is none": {"fleet_desktop_press", "keys", "Hyper+x"},
		"a text for a key":   {"fleet_desktop_press", "keys", "ls"},
		"no point":           {"fleet_desktop_click", "x", 1},
		"a far point":        {"fleet_desktop_click", "x", -1, "y", 1},
		"three clicks":       {"fleet_desktop_click", "x", 1, "y", 1, "clicks", 3},
		"a password":         {"fleet_desktop_look", "password", "x"},
	} {
		body := actionBody(pairs[0].(string), append([]any{"desktop_id", desktop}, pairs[1:]...)...)
		if got := d.agent("POST", actionsPath, body); got.status != 422 {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, d.as(d.cookie, "DELETE", "/"+desktop, "").status, 200)
	_, got = d.approved(alice, actionBody("fleet_desktop_look"))
	expect(t, []any{got.status, got.body["reason"]}, []any{409, "no-desktop-open"})
}
