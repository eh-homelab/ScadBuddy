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

// changed publishes task.changed for id, open.
func (h *harness) changed(id string) {
	h.t.Helper()
	h.moved(id, "open")
}

// moved publishes task.changed for id in state.
func (h *harness) moved(id, state string) {
	h.t.Helper()
	bus.Publish(context.Background(), h.pool, "task.changed", httpx.Field{Key: "task_id", Value: id},
		httpx.Field{Key: "run_id", Value: "r1"}, httpx.Field{Key: "state", Value: state})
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

// Turning off the setting, or the device's switch, after the subscribe stops the task frames
// at once: the call sent after the task's change is the next frame.
func TestTaskFramesStopWhenTurnedOff(t *testing.T) {
	for name, off := range map[string]func(h *harness, d paired){
		"setting": func(h *harness, _ paired) {
			h.sql(`INSERT INTO settings (name, value) VALUES ('device_task_answers', 'false')`)
		},
		"switch": func(h *harness, d paired) {
			h.sql(`UPDATE devices SET tasks_enabled = false WHERE id = $1::uuid`, d.id)
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, auth.Observe)
			me := h.person(owner)
			d := h.pair(me)
			h.task(mine, "", "", "open", 0, "")
			sock := h.pods[0].device(d)
			sock.send(`{"type":"subscribe","topics":["tasks","task:` + mine + `"]}`)
			expect(t, sock.frame()["type"], any("subscribed"))
			off(h, d)
			h.changed(mine)
			call := h.start(me, d, `{"method":"nfc.read","args":{},"timeout_s":30}`)
			requestedOn(t, sock, call)
		})
	}
}

// A task whose run was deleted has no row, but its last frame reaches a device that was told
// of it: by its list read at the subscribe, or by an earlier frame. A deleted task the device
// was never told of sends no frame.
// A known task at a place the device no longer has sends no frame: only a known task whose
// row is gone passes without its read.
func TestAKnownTaskAtAPlaceTheDeviceLostSendsNoFrame(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person(owner)
	d := h.pair(me)
	h.sql(`UPDATE devices SET places = '{L-3}' WHERE id = $1::uuid`, d.id)
	h.task(mine, "", "L-3", "open", 0, "")
	sock := h.pods[0].device(d)
	sock.send(`{"type":"subscribe","topics":["tasks"]}`)
	expect(t, sock.frame()["type"], any("subscribed"))
	h.changed(mine)
	expect(t, nextTask(sock), any(mine))
	h.sql(`UPDATE devices SET places = '{L-9}' WHERE id = $1::uuid`, d.id)
	h.changed(mine)
	call := h.start(me, d, `{"method":"nfc.read","args":{},"timeout_s":30}`)
	requestedOn(t, sock, call)
}

func TestADeviceHearsOfItsDeletedTask(t *testing.T) {
	const later = "5b2e7c10-1d4f-4a8b-b6c3-5e0f2a7d9c46"
	h := newHarness(t, auth.Observe)
	me := h.person(owner)
	d := h.pair(me)
	h.task(mine, "", "", "open", 0, "")
	h.task(theirs, "user:i#other", "", "open", 0, "")
	sock := h.pods[0].device(d)
	sock.send(`{"type":"subscribe","topics":["tasks"]}`)
	expect(t, sock.frame()["type"], any("subscribed"))
	h.task(later, "", "", "open", 0, "")
	h.changed(later)
	expect(t, nextTask(sock), any(later))
	h.sql(`DELETE FROM tasks`)
	h.moved(theirs, "cancelled")
	h.moved(gone, "cancelled")
	h.moved(mine, "cancelled")
	expect(t, nextTask(sock), any(mine))
	h.moved(later, "cancelled")
	expect(t, nextTask(sock), any(later))
	// A task that is no longer open is no longer known, and its row is gone: no frame.
	h.moved(mine, "cancelled")
	h.changed(gone)
	call := h.start(me, d, `{"method":"nfc.read","args":{},"timeout_s":30}`)
	requestedOn(t, sock, call)
}
