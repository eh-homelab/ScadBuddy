package devices

import (
	"context"
	"encoding/binary"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
)

func TestHeartbeatMarksOnline(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	ctx := context.Background()
	h.clock.add(2 * time.Minute)
	if online, err := h.store.Online(ctx, d.id); err != nil || online {
		t.Fatalf("2 minutes after the claim: online %v, %v", online, err)
	}
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, ""), 204)
	if online, _ := h.store.Online(ctx, d.id); !online {
		t.Fatal("not online after a heartbeat")
	}
	h.clock.add(74 * time.Second)
	if online, _ := h.store.Online(ctx, d.id); !online {
		t.Fatal("not online 74 s after a heartbeat")
	}
	h.clock.add(2 * time.Second)
	if online, _ := h.store.Online(ctx, d.id); online {
		t.Fatal("online 76 s after a heartbeat")
	}
	list := h.do("GET", "/api/v1/devices", "", "")
	expect(t, list.body["devices"].([]any)[0].(map[string]any)["online"], any(false))
}

func TestAnEmptyHeartbeatIsInFront(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	h.clock.add(2 * time.Minute)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, ""), 204)
	if online, _ := h.store.Online(context.Background(), d.id); !online {
		t.Fatal("an empty heartbeat is not in front")
	}
	expect(t, h.count(`SELECT count(*) FROM devices WHERE front_at IS NOT NULL`), 1)
}

func TestAHeartbeatBehindClearsFrontAt(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":true}`), 204)
	if online, _ := h.store.Online(context.Background(), d.id); !online {
		t.Fatal("not in front after a foreground heartbeat")
	}
	// At once, well inside OnlineWindow: the app went behind.
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, `{"foreground":false}`), 204)
	expect(t, h.count(`SELECT count(*) FROM devices WHERE front_at IS NULL`), 1)
	if online, _ := h.store.Online(context.Background(), d.id); online {
		t.Fatal("a phone behind is online for calls")
	}
	// The list still shows it online, but not in front.
	row := h.do("GET", "/api/v1/devices", "", "").body["devices"].([]any)[0].(map[string]any)
	expect(t, row["online"], any(true))
	expect(t, row["in_front"], any(false))
}

func TestABadHeartbeatIs422(t *testing.T) {
	h := newHarness(t, auth.Off)
	d := h.pair("")
	for _, body := range []string{`{"foreground":"yes"}`, `{}`, `{"foreground":null}`, `[true]`, `not json`} {
		got := h.do("POST", "/api/v1/devices/heartbeat", d.token, body)
		expectStatus(t, got, 422)
		if !strings.Contains(got.raw, "foreground") {
			t.Fatalf("%s: %s", body, got.raw)
		}
	}
	// A refused heartbeat leaves front_at as the claim set it.
	expect(t, h.count(`SELECT count(*) FROM devices WHERE front_at IS NOT NULL`), 1)
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, strings.Repeat(" ", 2<<10)), 413)
}

// Review focus 3: revoking a device closes its realtime socket at once, and its next
// heartbeat, event, upload or socket gets 401.
func TestRevokeClosesSocket(t *testing.T) {
	h := newHarness(t, auth.Observe)
	me := h.person("user:i#me")
	d := h.pair(me)
	sock := h.pods[0].device(d)
	expectStatus(t, h.do("DELETE", "/api/v1/devices/"+d.id, me, ""), 204)
	for {
		op, payload := sock.next()
		if op == 1 {
			continue // a ping
		}
		expect(t, op, byte(8))
		expect(t, int(binary.BigEndian.Uint16([]byte(payload))), 4401)
		break
	}
	expectStatus(t, h.do("POST", "/api/v1/devices/heartbeat", d.token, ""), 401)
	expectStatus(t, h.do("POST", "/api/v1/devices/calls/"+uuidZero+"/events", d.token, `{"events":[]}`), 401)
	expectStatus(t, h.do("POST", "/api/v1/devices/uploads?call="+uuidZero+"&kind=tag_dump", d.token, `{}`), 401)
	_, res := h.pods[0].dialDevice(map[string]string{"Authorization": "Bearer " + d.token})
	expect(t, res.StatusCode, 401)
}
