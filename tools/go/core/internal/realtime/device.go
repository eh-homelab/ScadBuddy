package realtime

import (
	"context"
	"log/slog"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

// The device path (#8244): a paired device holds the socket at DevicePath with its device
// token (Authorization: Bearer sbdev_…) to hear its calls. Only devices use that path, and
// only it may be public away from home: Path stays behind the SSO host's login. On
// DevicePath the token is checked in every auth mode, never by the gate, so a handshake with
// no token, with a person's credential, or with a revoked or expired token is refused even
// where the host runs observe or off. Path refuses a device token. A device follows its own
// topic, device:<id>, and the task topics tasks and task:<id> while device_task_answers and
// its own tasks_enabled are on (#8574); any other topic is refused. Its socket closes with
// SignedOut on device.revoked for it, and when its token is no longer live (read at each
// keepalive and at each resync).
//
// A person's page follows device:call:<id> for a call of a device it owns, to see the
// call's events. Device events are opaque to Python's model (no typed kind), so the topics
// and the frame's data are the event's own fields. A device may also follow the task topics
// tasks and task:<id> while it may answer tasks (#8574): their task.changed frames are ids only,
// and each is sent to a device only for a task it may read, or one it was already told of whose
// row is gone (taskFrameAllowed).

// DeviceTokens is the devices area as the socket uses it (devices.Store).
type DeviceTokens interface {
	// DeviceOf is the device the Authorization header's token names; it moves the token's
	// expiry, as every device request does.
	DeviceOf(ctx context.Context, authorization string) (string, error)
	// Live says whether the token is live now, without moving its expiry. An error is a
	// failed read, which says nothing about the token.
	Live(ctx context.Context, authorization string) (string, bool, error)
	// CallVisible says whether principal may follow the call's events.
	CallVisible(ctx context.Context, call, principal string) bool
	// TasksVisible says whether the device may follow the task topics now (#8574): the
	// setting device_task_answers and the device's own switch, and, for a task id, that the
	// device may read that task. task "" asks for the setting and the switch only. An error
	// is a failed read, which says nothing about the device: the answer is then false.
	TasksVisible(ctx context.Context, device, task string) (bool, error)
	// TasksFollowed is the ids of the open tasks the device follows now: the tasks its list
	// read shows. It is empty when the device may not read tasks. An error is a failed read.
	TasksFollowed(ctx context.Context, device string) ([]string, error)
	// TaskGone says whether the task has no row now (its run was deleted). An error is a
	// failed read: the answer is then false.
	TaskGone(ctx context.Context, task string) (bool, error)
}

// MaxKnownTasks is the most task ids one device socket keeps as known (knownTasks).
const MaxKnownTasks = 256

// DevicePath is the socket's route for a paired device.
const DevicePath = "/api/v1/devices/ws"

const (
	devicePrefix = "sbdev_"
	// DeviceTopicPrefix and CallTopicPrefix start the devices area's topics.
	DeviceTopicPrefix = "device:"
	CallTopicPrefix   = "device:call:"
)

var callTopic = regexp.MustCompile(`^device:call:` + uuidText + `$`)

// MaxCallTopics is the most distinct call and fleet session topics (fleet.go) one subscribe
// frame may name. Each distinct topic is one read of who may follow it, once per frame however
// often it is named.
const MaxCallTopics = 8

// deviceBearer says whether the handshake carries a device token.
func deviceBearer(r *http.Request) bool {
	scheme, token, _ := strings.Cut(r.Header.Get("Authorization"), " ")
	return strings.EqualFold(scheme, "bearer") && strings.HasPrefix(strings.TrimSpace(token), devicePrefix)
}

// openDevice serves a handshake on DevicePath: a live device token first, in every mode.
func (s *Socket) openDevice(w http.ResponseWriter, r *http.Request) {
	telemetry.SetRoute(r.Context(), DevicePath)
	if s.Devices == nil {
		refuse(w)
		return
	}
	if !deviceBearer(r) {
		unauthorized(w)
		return
	}
	authorization := r.Header.Get("Authorization")
	id, err := s.Devices.DeviceOf(r.Context(), authorization)
	if err != nil {
		unauthorized(w)
		return
	}
	s.accepted(w, r, caller{device: id, authorization: authorization})
}

// unauthorized refuses a handshake with 401 and no body.
func unauthorized(w http.ResponseWriter) {
	w.Header().Set("Content-Length", "0")
	w.WriteHeader(http.StatusUnauthorized)
}

// deviceEvent says whether e is a devices area event: opaque, of namespace device.
func deviceEvent(e *bus.Event) bool { return e.Opaque && strings.HasPrefix(e.Kind, "device.") }

// topicsOf is every topic e is news for on this socket: a typed event's (Event.Topics), or a
// device event's or a fleet session event's own.
func topicsOf(e *bus.Event) []string {
	if deviceEvent(e) || fleetEvent(e) {
		return e.OwnTopics()
	}
	return e.Topics()
}

// frameOf is e's socket frame for the matched topics.
func frameOf(e *bus.Event, matched []string) string {
	if deviceEvent(e) || fleetEvent(e) {
		return e.OpaqueFrame(matched)
	}
	return e.Frame(matched)
}

// deviceRevoked says whether e revokes this socket's device.
func (x *session) deviceRevoked(e *bus.Event) bool {
	return x.who.device != "" && e != nil && e.Kind == "device.revoked" &&
		slices.Contains(e.OwnTopics(), DeviceTopicPrefix+x.who.device)
}

// deviceLive says whether this socket's device token is still live; a person's socket is.
func (x *session) deviceLive(ctx context.Context) bool {
	if x.who.device == "" {
		return true
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	id, ok, err := x.s.Devices.Live(ctx, x.who.authorization)
	if err != nil {
		// A failed read is no proof of a revoked token: the socket stays, and the next
		// keepalive or resync reads again.
		slog.WarnContext(ctx, "could not read a device token", "error", err.Error())
		return true
	}
	return ok && id == x.who.device
}

// taskTopic says whether t is one of the task topics a device may follow (#8574): the list
// of every task, or one task. Never a place's list: a device's own places filter its reads.
func taskTopic(t bus.Value) bool {
	return t.Kind == 's' && (t.Str == "tasks" || strings.HasPrefix(t.Str, "task:") && ValidTopic(t))
}

// topicAllowed says whether this socket may follow t: a device its own topic and, while it
// may answer tasks, the task topics; a person
// the realtime topics, and the topic of a call whose device it owns or that it made. A failed
// read refuses the topic. A task:<id> becomes known only once frame follows it.
func (x *session) topicAllowed(ctx context.Context, t bus.Value) bool {
	if x.who.device != "" {
		if t.Kind == 's' && t.Str == DeviceTopicPrefix+x.who.device {
			return true
		}
		if !taskTopic(t) {
			return false
		}
		// Read at each subscribe, and again at each task frame (taskFrameAllowed): a setting
		// turned off refuses the next subscribe and stops the frames at once.
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		task := ""
		if t.Str != "tasks" {
			task = strings.TrimPrefix(t.Str, "task:")
		}
		ok, err := x.s.Devices.TasksVisible(ctx, x.who.device, task)
		return ok && err == nil
	}
	if t.Kind == 's' && callTopic.MatchString(t.Str) {
		if x.s.Devices == nil {
			return false
		}
		ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
		defer cancel()
		return x.s.Devices.CallVisible(ctx, strings.TrimPrefix(t.Str, CallTopicPrefix), x.who.person())
	}
	if fleetTopic(t) {
		return x.fleetAllowed(ctx, t)
	}
	return ValidTopic(t)
}

// taskFrameAllowed says whether a device socket may get e's frame. A task.changed frame goes
// only while the setting and the device's switch are on (read at each frame), so a setting
// turned off stops the frames at once. The device must also read the task now (its owner and
// its places), so the tasks topic tells it of no other task, and a place the device lost stops
// a known task's frames too. Only a known task (knownTasks) whose row is gone passes on the
// setting and the switch alone: its run was deleted, and its last frame must still reach the
// device. A failed read refuses the frame, but only a refusal the reads gave stops a known task
// being known. Any other event, and a person's socket, pass.
func (x *session) taskFrameAllowed(ctx context.Context, e *bus.Event) bool {
	if x.who.device == "" || e == nil || e.Kind != "task.changed" {
		return true
	}
	id := e.Text("task_id")
	if id == "" {
		return false
	}
	x.mu.Lock()
	known := x.knownTasks[id]
	x.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	ok, err := x.s.Devices.TasksVisible(ctx, x.who.device, id)
	failed := err != nil
	if !ok && known {
		on, err := x.s.Devices.TasksVisible(ctx, x.who.device, "")
		failed = failed || err != nil
		gone := false
		if on {
			gone, err = x.s.Devices.TaskGone(ctx, id)
			failed = failed || err != nil
		}
		ok = on && gone
	}
	if !ok {
		if !failed {
			x.mu.Lock()
			delete(x.knownTasks, id)
			x.mu.Unlock()
		}
		return false
	}
	// Only an open task's deletion is announced (tasks/store.py delete_for_run_in), so the
	// socket keeps only the open tasks it was told of.
	x.mu.Lock()
	if e.Text("state") == "open" {
		x.knowTask(ctx, id)
	} else {
		delete(x.knownTasks, id)
	}
	x.mu.Unlock()
	return true
}

// knowTask adds id to the tasks this socket knows, while there is room. Past MaxKnownTasks the
// task is not known, and the socket logs a warning once. x.mu is held.
func (x *session) knowTask(ctx context.Context, id string) {
	if x.knownTasks[id] {
		return
	}
	if len(x.knownTasks) < MaxKnownTasks {
		x.knownTasks[id] = true
		return
	}
	if !x.knownFull {
		x.knownFull = true
		slog.WarnContext(ctx, "a device socket knows the most tasks it keeps; a deleted task past them sends no last frame",
			"device", x.who.device, "max", MaxKnownTasks)
	}
}

// taskReadTimeout bounds each task read a resync makes (taskVisible), apart from the list read.
var taskReadTimeout = 5 * time.Second

// taskListTimeout bounds the list read of learnTasks (TasksFollowed).
const taskListTimeout = 5 * time.Second

// taskVisible is one TasksVisible read for id with a timeout of its own, so a slow database
// fails each read alone and not every read after the first that ran long.
func (x *session) taskVisible(ctx context.Context, id string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, taskReadTimeout)
	defer cancel()
	return x.s.Devices.TasksVisible(ctx, x.who.device, id)
}

// learnTasks reads the open tasks a device socket that follows the tasks topic is told of by
// its list read, as its known tasks: at the subscribe and at each resync. With reset (the
// resync, in pump's own goroutine) they replace the known tasks, and each task:<id> the socket
// follows stays known while the device may still read it (a failed read keeps one that was
// known), each read with its own timeout; without it (the subscribe, on the read goroutine) they are added, so a
// task pump learned meanwhile stays known. A failed read keeps what the socket knows.
func (x *session) learnTasks(ctx context.Context, reset bool) {
	if x.who.device == "" {
		return
	}
	x.mu.Lock()
	following := x.topics["tasks"]
	x.mu.Unlock()
	if !following {
		return
	}
	listCtx, cancel := context.WithTimeout(ctx, taskListTimeout)
	defer cancel()
	ids, err := x.s.Devices.TasksFollowed(listCtx, x.who.device)
	if err != nil {
		slog.WarnContext(ctx, "could not read a device's tasks", "error", err.Error())
		return
	}
	// A resync keeps each followed task:<id> known only while the device may still read it,
	// read now: a task the device lost (a place it no longer has) does not come back as known.
	var kept, topics []string
	if reset {
		x.mu.Lock()
		wasKnown := map[string]bool{}
		for t := range x.topics {
			if id, ok := strings.CutPrefix(t, "task:"); ok {
				topics = append(topics, id)
				wasKnown[id] = x.knownTasks[id]
			}
		}
		x.mu.Unlock()
		// A failed read keeps a task that was known before the resync.
		for _, id := range topics {
			if ok, err := x.taskVisible(ctx, id); ok && err == nil || err != nil && wasKnown[id] {
				kept = append(kept, id)
			}
		}
	}
	x.mu.Lock()
	if reset {
		// A task:<id> the read goroutine accepted during the reads above is not in the copy:
		// it was read then (topicAllowed), so it stays known.
		for t := range x.topics {
			if id, ok := strings.CutPrefix(t, "task:"); ok && !slices.Contains(topics, id) && x.knownTasks[id] {
				kept = append(kept, id)
			}
		}
		// knownFull stays as it was while the set is rebuilt: a set that stays full does not
		// warn again at each resync.
		clear(x.knownTasks)
		for _, id := range kept {
			x.knowTask(ctx, id)
		}
	}
	for _, id := range ids {
		x.knowTask(ctx, id)
	}
	// A set with room again warns again once it fills up.
	if len(x.knownTasks) < MaxKnownTasks {
		x.knownFull = false
	}
	x.mu.Unlock()
}

// topicShaped says whether t is a topic this socket may name in a check: a check reads no
// event's fields, only whether a topic changed, and it answers "changed" for every topic the
// socket does not follow. Only topicAllowed lets a socket follow a call's topic, so a check of
// another person's call tells nothing (devices TestCheckOfAnotherCallTellsNothing).
func (x *session) topicShaped(t bus.Value) bool {
	if x.who.device != "" {
		return t.Kind == 's' && t.Str == DeviceTopicPrefix+x.who.device || taskTopic(t)
	}
	return ValidTopic(t) || t.Kind == 's' && callTopic.MatchString(t.Str) || fleetTopic(t)
}
