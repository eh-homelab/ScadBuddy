package devices

import (
	"context"
	"testing"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
)

const taskID = "9b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c44"

func TestADeviceFollowsTaskTopicsWhenAllowed(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.task(taskID, "", "", "open", 0, "")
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

// changed publishes task.changed for id.
func (h *harness) changed(id string) {
	h.t.Helper()
	bus.Publish(context.Background(), h.pool, "task.changed", httpx.Field{Key: "task_id", Value: id},
		httpx.Field{Key: "run_id", Value: "r1"}, httpx.Field{Key: "state", Value: "open"})
}

// nextTask is the task_id of the next task.changed frame.
func nextTask(sock *ws) any {
	for {
		f := sock.frame()
		if f["kind"] == "task.changed" {
			return f["data"].(map[string]any)["task_id"]
		}
	}
}

// The tasks topic tells a device only of the tasks it may read: another person's task, and a
// task at a place outside its places, send no frame, and a device cannot follow such a task's
// own topic.
// The test tasks' ids: call ids, as prompt() makes them.
const (
	mine      = "1b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c41"
	theirs    = "2b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c42"
	elsewhere = "3b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c43"
	gone      = "4b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c45"
)

func TestADeviceHearsOnlyItsOwnTasks(t *testing.T) {
	h := newHarness(t, auth.Observe)
	d := h.pair(h.person(owner))
	h.sql(`UPDATE devices SET places = '{L-3}' WHERE id = $1::uuid`, d.id)
	h.task(mine, "", "L-3", "open", 0, "")
	h.task(theirs, "user:i#other", "", "open", 0, "")
	h.task(elsewhere, "", "L-9", "open", 0, "")
	sock := h.pods[0].device(d)
	for _, topic := range []string{"task:" + theirs, "task:" + elsewhere, "task:" + gone} {
		sock.send(`{"type":"subscribe","topics":["` + topic + `"]}`)
		expect(t, sock.frame()["type"], any("error"))
	}
	sock.send(`{"type":"subscribe","topics":["tasks","task:` + mine + `"]}`)
	expect(t, sock.frame()["type"], any("subscribed"))
	h.changed(theirs)
	h.changed(elsewhere)
	h.changed(mine)
	expect(t, nextTask(sock), any(mine))
}
