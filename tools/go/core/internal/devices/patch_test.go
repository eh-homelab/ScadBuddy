package devices

import (
	"strings"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

func TestPatchDeviceTasks(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person(owner)
	d := h.pair(me)
	listed := h.do("GET", "/api/v1/devices", me, "").body["devices"].([]any)[0].(map[string]any)
	expect(t, listed["tasks_enabled"], any(true))
	expect(t, len(listed["places"].([]any)), 0)

	got := h.do("PATCH", "/api/v1/devices/"+d.id, me, `{"tasks_enabled":false,"places":["l7"," Bench ","L-07"]}`)
	expectStatus(t, got, 200)
	expect(t, got.body["tasks_enabled"], any(false))
	places := got.body["places"].([]any)
	if len(places) != 2 || places[0] != "L-7" || places[1] != "Bench" {
		t.Fatalf("places %v", places)
	}
	// A field left out stays.
	got = h.do("PATCH", "/api/v1/devices/"+d.id, me, `{"tasks_enabled":true}`)
	expect(t, got.body["tasks_enabled"], any(true))
	expect(t, len(got.body["places"].([]any)), 2)
	expect(t, h.count(`SELECT count(*) FROM devices WHERE places = '{L-7,Bench}'`), 1)

	// Another person's device is not there for them.
	expectStatus(t, h.do("PATCH", "/api/v1/devices/"+d.id, h.person("user:i#you"), `{"tasks_enabled":false}`), 404)
	expect(t, h.count(`SELECT count(*) FROM devices WHERE tasks_enabled`), 1)

	many := `{"places":["` + strings.Repeat(`a","`, 20) + `a"]}`
	for _, body := range []string{`{"places":["\u0007"]}`, `{"places":[""]}`,
		`{"places":["` + strings.Repeat("x", 101) + `"]}`, many, `{"tasks_enabled":"no"}`, `{"name":"x"}`} {
		expectStatus(t, h.do("PATCH", "/api/v1/devices/"+d.id, me, body), 422)
	}
}
