package devices

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const taskID = "9b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c44"

func TestADeviceFollowsTaskTopicsWhenAllowed(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	sock := h.pods[0].device(d)
	sock.send(`{"type":"subscribe","topics":["tasks","task:` + taskID + `"]}`)
	expect(t, sock.frame()["type"], any("subscribed"))
	bus.Publish(context.Background(), h.pool, "task.changed", httpx.Field{Key: "task_id", Value: taskID},
		httpx.Field{Key: "run_id", Value: "r1"}, httpx.Field{Key: "state", Value: "open"})
	for {
		f := sock.frame()
		if f["type"] == "subscribed" {
			continue
		}
		expect(t, f["kind"], any("task.changed"))
		break
	}
}

func TestADeviceIsRefusedTaskTopicsWhenOff(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	sock := h.pods[0].device(d)
	h.sql(`INSERT INTO settings (name, value) VALUES ('device_task_answers', 'false')`)
	for _, topic := range []string{"tasks", "task:" + taskID} {
		sock.send(`{"type":"subscribe","topics":["` + topic + `"]}`)
		expect(t, sock.frame()["type"], any("error"))
	}
	h.sql(`UPDATE settings SET value = 'true' WHERE name = 'device_task_answers'`)
	h.sql(`UPDATE devices SET tasks_enabled = false WHERE id = $1::uuid`, d.id)
	sock.send(`{"type":"subscribe","topics":["tasks"]}`)
	expect(t, sock.frame()["type"], any("error"))
	// Another place's list, or a person's topic, is never a device's.
	h.sql(`UPDATE devices SET tasks_enabled = true WHERE id = $1::uuid`, d.id)
	for _, topic := range []string{"tasks:L-7", "models"} {
		sock.send(`{"type":"subscribe","topics":["` + topic + `"]}`)
		expect(t, sock.frame()["type"], any("error"))
	}
}

func TestAPhoneBehindIsNotOnlineForCalls(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	h.clock.add(2 * time.Minute)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":false}`), 204)
	got := h.do("POST", "/api/v1/devices/"+d.id+"/calls", "", `{"method":"nfc.read"}`)
	expectStatus(t, got, 409)
	expect(t, got.body["error"], any("offline"))
	if online, _ := h.store.Online(context.Background(), d.id); online {
		t.Fatal("a phone behind is online for calls")
	}
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":true}`), 204)
	got = h.do("POST", "/api/v1/devices/"+d.id+"/calls", "", `{"method":"nfc.read"}`)
	if got.status != 200 && got.status != 202 {
		t.Fatalf("a call to a phone in front: %d %s", got.status, got.raw)
	}
}

func TestAnEmptyHeartbeatIsInFront(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	h.clock.add(2 * time.Minute)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, ""), 204)
	if online, _ := h.store.Online(context.Background(), d.id); !online {
		t.Fatal("an empty heartbeat is not in front")
	}
	got := h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":"yes"}`)
	expectStatus(t, got, 422)
	if !strings.Contains(got.raw, "foreground") {
		t.Fatalf("a bad heartbeat: %s", got.raw)
	}
}
