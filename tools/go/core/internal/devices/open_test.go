package devices

import (
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

const openPath = "/api/v1/devices/calls/open"

// openOf is the ids GET /api/v1/devices/calls/open answers d, in order.
func (h *harness) openOf(d paired) []string {
	h.t.Helper()
	got := h.do("GET", openPath, d.token, "")
	expectStatus(h.t, got, 200)
	out := []string{}
	for _, c := range got.body["calls"].([]any) {
		out = append(out, c.(map[string]any)["call"].(string))
	}
	return out
}

// inFront sends d's foreground heartbeat. Open calls go only to a device in front (front_at,
// #8624). Each test that lists calls sends this beat itself, so it does not rest on the claim
// setting front_at. A test that moves the clock OnlineWindow or more past this beat must beat again.
func (h *harness) inFront(d paired) {
	h.t.Helper()
	expectStatus(h.t, h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":true}`), 204)
}

func expectIDs(t *testing.T, got []string, want ...string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("calls %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("calls %v, want %v", got, want)
		}
	}
}

// #8263: a device whose socket was down reads the calls it missed, with the fields of
// device.call_requested, the first sent first, as often as it asks.
func TestOpenCallsOldestFirst(t *testing.T) {
	h := newHarness(t, auth.Enforce)
	me := h.person("user:i#me")
	d := h.pair(me)
	h.inFront(d)
	expectIDs(t, h.openOf(d))
	first := h.start(me, d, `{"method":"nfc.read","args":{},"timeout_s":60}`)
	h.clock.add(time.Second)
	second := h.start(me, d, `{"method":"nfc.write","args":{"records":[{"recordType":"text","text":"hi"}]},"timeout_s":60}`)
	expectIDs(t, h.openOf(d), first, second)
	// Idempotent: a second read answers the same, and changes no call.
	expectIDs(t, h.openOf(d), first, second)
	got := h.do("GET", openPath, d.token, "")
	item := got.body["calls"].([]any)[1].(map[string]any)
	expect(t, item["device"], any(d.id))
	expect(t, item["method"], any("nfc.write"))
	expect(t, item["args"].(map[string]any)["records"].([]any)[0].(map[string]any)["text"], any("hi"))
	view := h.view(me, second)
	expect(t, item["deadline"], view.body["call"].(map[string]any)["deadline"])
	expect(t, outcome(view), nil)
}

// A device never reads another device's calls, not even its owner's other device's.
func TestOpenCallsOnlyTheDevicesOwn(t *testing.T) {
	h := newHarness(t, auth.Enforce)
	me, you := h.person("user:i#me"), h.person("user:i#you")
	mine, other, yours := h.pair(me), h.pair(me), h.pair(you)
	for _, d := range []paired{mine, other, yours} {
		h.inFront(d)
	}
	call := h.start(me, mine, `{"method":"nfc.read","args":{},"timeout_s":60}`)
	yourCall := h.start(you, yours, `{"method":"nfc.read","args":{},"timeout_s":60}`)
	expectIDs(t, h.openOf(mine), call)
	expectIDs(t, h.openOf(other))
	expectIDs(t, h.openOf(yours), yourCall)
}

// A call that ended (its result came) or whose deadline passed is not open.
func TestOpenCallsLeaveEndedAndExpired(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	h.inFront(d)
	done := h.start("", d, `{"method":"nfc.read","args":{},"timeout_s":60}`)
	expectStatus(t, h.post(d, done, "result", `{"outcome":"error","error":"no_tag"}`), 204)
	short := h.start("", d, `{"method":"code.scan","args":{},"timeout_s":5}`)
	// A second apart, so the open calls' order (sent_at, then id) does not tie (#8761).
	h.clock.add(time.Second)
	long := h.start("", d, `{"method":"camera.capture","args":{},"timeout_s":60}`)
	expectIDs(t, h.openOf(d), short, long)
	// Past short's deadline, before any timer or read has ended it.
	h.clock.add(5 * time.Second)
	expectIDs(t, h.openOf(d), long)
	h.clock.add(time.Minute)
	expectIDs(t, h.openOf(d))
}

// An assistant's nfc.write that waits for its approval was not sent: the device has nothing
// to run yet.
func TestOpenCallsLeaveUnsent(t *testing.T) {
	h := newHarness(t, auth.Enforce)
	me := h.person("user:i#me")
	d := h.pair(me)
	h.inFront(d)
	h.start(h.assistant("user:i#me"), d, `{"method":"nfc.write","args":{"records":[{"recordType":"text","text":"hi"}]}}`)
	expectIDs(t, h.openOf(d))
}

// The route takes a live device token only, in every mode: a person's cookie, a person's
// access token, a service credential or no credential is a 401.
func TestOpenCallsRefuseAllButADevice(t *testing.T) {
	for _, mode := range []auth.Mode{auth.Off, auth.Observe, auth.Enforce} {
		t.Run(string(mode), func(t *testing.T) {
			h := newHarness(t, mode)
			me := h.person("user:i#me")
			d := h.pair(me)
			for _, who := range []string{"", me, h.assistant("user:i#me"), h.service("agent", DelegateScope),
				TokenPrefix + "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"} {
				got := h.do("GET", openPath, who, "")
				expectStatus(t, got, 401)
				expect(t, got.body["reason"], any("device_unauthorized"))
			}
			expectStatus(t, h.do("DELETE", "/api/v1/devices/"+d.id, me, ""), 204)
			expectStatus(t, h.do("GET", openPath, d.token, ""), 401)
		})
	}
}

// #8624: open calls follow the call route's online rule, front_at. A device in front reads
// its open calls. A device behind reads none, though each request moves its last_seen_at.
func TestOpenCallsOnlyInFront(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":true}`), 204)
	call := h.start("", d, `{"method":"nfc.read","args":{},"timeout_s":60}`)
	expectIDs(t, h.openOf(d), call)
	// The app went behind: front_at is null, last_seen_at is fresh.
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":false}`), 204)
	expect(t, h.count(`SELECT count(*) FROM devices WHERE front_at IS NULL`), 1)
	expectIDs(t, h.openOf(d))
	// Back in front: the call is listed again.
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":true}`), 204)
	expectIDs(t, h.openOf(d), call)
}

// A front_at older than OnlineWindow is behind too, even with a fresh last_seen_at.
func TestOpenCallsNoneWhenFrontAtIsOld(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":true}`), 204)
	call := h.start("", d, `{"method":"nfc.read","args":{},"timeout_s":120}`)
	h.clock.add(OnlineWindow - time.Second)
	expectIDs(t, h.openOf(d), call)
	h.clock.add(2 * time.Second)
	// This read moves last_seen_at to now, but front_at stays older than OnlineWindow.
	expectIDs(t, h.openOf(d))
	expect(t, h.count(`SELECT count(*) FROM devices WHERE last_seen_at > front_at`), 1)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":true}`), 204)
	expectIDs(t, h.openOf(d), call)
}
