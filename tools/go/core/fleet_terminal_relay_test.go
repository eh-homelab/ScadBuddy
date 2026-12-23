package main

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/origins"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

// Live terminals across core's pods (#11247; spec 2026-12-21-fleet-live-terminal-design §7.3):
// pods over one database, each with its own terminals and, with a KEK, a relay to the others.

const terminalAreas = "fleet, fleet-logins, credentials"

// relayKeys are the KEK newLogins seals with, and previous, when not nil, as the one before it.
func relayKeys(previous []byte) *seal.Keys {
	keys := &seal.Keys{Current: seal.NewKEK(make([]byte, 32))}
	if previous != nil {
		keys.Previous = seal.NewKEK(previous)
	}
	return keys
}

// pod is another of core's pods over l's database, as l's person and machine, serving terms (nil:
// terminals of its own, on one pod's relay).
func (l *logins) pod(keys *seal.Keys, terms *fleet.Terminals) *logins {
	l.t.Helper()
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	lookupEnv := func(name string) (string, bool) {
		if name == "SCADBUDDY_SERVICE_BOOTSTRAP_DIR" {
			return l.bootstrap, true
		}
		return "", false
	}
	var options []routerOption
	if terms != nil {
		options = append(options, withTerminals(terms))
	}
	router, err := newRouter(l.pool, next, keys, terminalAreas, "", callerPackages, nil, lookupEnv, nil, options...)
	if err != nil {
		l.t.Fatal(err)
	}
	server := httptest.NewServer(router)
	l.t.Cleanup(server.Close)
	a := *l.api
	a.url = server.URL
	return &logins{api: &a, token: l.token, cookie: l.cookie}
}

// relayPod is a pod whose terminals relay to the others under keys, and its relay's address.
func (l *logins) relayPod(keys *seal.Keys) (*logins, string) {
	l.t.Helper()
	listener := httptest.NewUnstartedServer(nil)
	terms := fleet.NewTerminals(l.pool, nil, origins.FromEnv(l.pool, func(string) string { return "" }))
	relay := fleet.NewPodRelay(keys, listener.Listener.Addr().String(), terms)
	terms.Relay = relay
	listener.Config.Handler = relay.Handler()
	listener.Start()
	l.t.Cleanup(listener.Close)
	return l.pod(keys, terms), relay.Self()
}

// relayMAC is a RelayHeader value under key, as the relay's spec writes it.
func relayMAC(key []byte, method, path string, expires int64) string {
	m := hmac.New(sha256.New, key)
	fmt.Fprintf(m, "%s\n%s\n%d", method, path, expires)
	return strconv.FormatInt(expires, 10) + "." + base64.RawURLEncoding.EncodeToString(m.Sum(nil))
}

func TestRelayForwardsStream(t *testing.T) {
	l, s := newTerminals(t)
	keys := relayKeys(nil)
	pod1, _ := l.relayPod(keys)
	pod2, _ := l.relayPod(keys)
	// The control socket on pod 1, the browser on pod 2: pod 2 relays the open to pod 1.
	f := pod1.fleetd()
	b := pod2.openTerminal(l.cookie, s)
	expect(t, readState(t, b)["state"], "connecting")
	open := f.next()
	expect(t, []any{open["type"], open["session_id"]}, []any{"open", s})
	// fleetd's stream on pod 1, which forwards it to pod 2.
	stream, res, err := f.dialStream(open["terminal_id"].(string), open["secret"].(string))
	if err != nil {
		t.Fatalf("the stream did not open: %v %v", err, res)
	}
	if err := stream.Write(waitCtx(t), websocket.MessageBinary, []byte(fleetdHello)); err != nil {
		t.Fatal(err)
	}
	expect(t, readState(t, b)["state"], "open")
	expect(t, readBytes(t, b), fleetdHello)
	if err := b.Write(waitCtx(t), websocket.MessageBinary, []byte("ls -la\r")); err != nil {
		t.Fatal(err)
	}
	kind, data := readFrame(t, stream)
	expect(t, []any{kind, string(data)}, []any{websocket.MessageBinary, "ls -la\r"})
	if err := b.Write(waitCtx(t), websocket.MessageText, []byte(`{"type":"resize","cols":120,"rows":40}`)); err != nil {
		t.Fatal(err)
	}
	kind, data = readFrame(t, stream)
	var resize map[string]any
	_ = json.Unmarshal(data, &resize)
	expect(t, []any{kind, resize}, []any{websocket.MessageText, map[string]any{"type": "resize", "cols": 120.0, "rows": 40.0}})
	if err := stream.Write(waitCtx(t), websocket.MessageText, []byte(`{"type":"history","text":"old"}`)); err != nil {
		t.Fatal(err)
	}
	kind, data = readFrame(t, b)
	expect(t, []any{kind, string(data)}, []any{websocket.MessageText, `{"text":"old","type":"history"}`})

	// The session's window closes: the browser on pod 2 gets pane-gone through pod 1.
	go func() { _ = stream.Close(4000, "pane-gone") }()
	closedWith(t, b, "pane-gone")
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE id = $1 AND close_reason = 'pane-gone'`, 1, open["terminal_id"])
}

func TestRelayRefusesBadMAC(t *testing.T) {
	l, _ := newTerminals(t)
	before := bytes.Repeat([]byte{7}, 32)
	keys := relayKeys(before)
	_, address := l.relayPod(keys)
	current := keys.Derive(fleet.RelayKeyInfo)
	previous := keys.DerivePrevious(fleet.RelayKeyInfo)
	other := relayKeys(nil)
	other.Current = seal.NewKEK(bytes.Repeat([]byte{9}, 32))
	wrong := other.Derive(fleet.RelayKeyInfo)
	now := time.Now().Unix()
	openPath, joinPath := "/relay/open", "/relay/terminals/"+uuid()
	body := `{"type":"open","terminal_id":"` + uuid() + `"}`

	call := func(method, path, mac string) int {
		t.Helper()
		req, err := http.NewRequestWithContext(waitCtx(t), method, "http://"+address+path, strings.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		if mac != "" {
			req.Header.Set(fleet.RelayHeader, mac)
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = res.Body.Close()
		return res.StatusCode
	}
	for _, c := range []struct {
		name, method, path, mac string
	}{
		{"no header", "POST", openPath, ""},
		{"no header on a join", "GET", joinPath, ""},
		{"a wrong key", "POST", openPath, relayMAC(wrong, "POST", openPath, now+20)},
		{"an altered MAC", "POST", openPath, relayMAC(current, "POST", openPath, now+20) + "A"},
		{"expired", "POST", openPath, relayMAC(current, "POST", openPath, now-60)},
		{"too far ahead", "POST", openPath, relayMAC(current, "POST", openPath, now+3600)},
		{"another path's", "POST", openPath, relayMAC(current, "POST", joinPath, now+20)},
		{"another method's", "POST", openPath, relayMAC(current, "GET", openPath, now+20)},
		{"the open's on a join", "GET", joinPath, relayMAC(current, "POST", openPath, now+20)},
	} {
		if got := call(c.method, c.path, c.mac); got != http.StatusForbidden {
			t.Errorf("%s: %d, want 403", c.name, got)
		}
	}
	// The current key and, during a rotation, the previous one pass: no terminal of that id waits.
	for name, key := range map[string][]byte{"current": current, "previous": previous} {
		if got := call("POST", openPath, relayMAC(key, "POST", openPath, now+20)); got != http.StatusNotFound {
			t.Errorf("%s key: %d, want 404", name, got)
		}
	}
}

func TestRelayOffClosesCrossPod(t *testing.T) {
	l, s := newTerminals(t)
	keys := relayKeys(nil)
	// Two pods without a relay: the control socket on one, the browser on the other.
	pod1, pod2 := l.pod(keys, nil), l.pod(keys, nil)
	pod1.fleetd()
	b := pod2.openTerminal(l.cookie, s)
	expect(t, readState(t, b)["state"], "connecting")
	closedWith(t, b, "relay-off")
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE closed_at IS NOT NULL AND close_reason = 'relay-off'`, 1)

	// fleetd's stream reaches a pod without a relay, for a browser on another pod.
	raw := make([]byte, 32)
	secret := hex.EncodeToString(raw)
	sum := sha256.Sum256([]byte(secret))
	var id string
	if err := l.pool.QueryRow(context.Background(), `INSERT INTO fleet_terminals (id, session_id, machine_id,
		requested_by, browser_pod, secret_sha256, opened_at, seen_at)
		VALUES (gen_random_uuid(), $1, $2, $3, 'another-pod', $4, now(), now()) RETURNING id::text`,
		s, machineID, alice, sum[:]).Scan(&id); err != nil {
		t.Fatal(err)
	}
	stream, res, err := pod1.dialStream(l.token, machineID, id, secret)
	if err != nil {
		t.Fatalf("the stream did not open: %v %v", err, res)
	}
	_, _, err = stream.Read(waitCtx(t))
	var ce websocket.CloseError
	if !errors.As(err, &ce) || ce.Code != websocket.StatusNormalClosure || ce.Reason != "relay-off" {
		t.Fatalf("the stream ended with %v, want 1000 relay-off", err)
	}
	l.sql(`UPDATE fleet_terminals SET closed_at = now(), close_reason = 'closed' WHERE id = $1`, id)
}

func TestRelayEnv(t *testing.T) {
	keys := relayKeys(nil)
	for _, c := range []struct {
		name, listen, addr string
		keys               *seal.Keys
		relay, fails       bool
	}{
		{name: "neither", keys: keys},
		{name: "both", listen: ":8091", addr: "10.0.0.7:8091", keys: keys, relay: true},
		{name: "the listen address alone", listen: ":8091", keys: keys, fails: true},
		{name: "the advertised address alone", addr: "10.0.0.7:8091", keys: keys, fails: true},
		{name: "no KEK", listen: ":8091", addr: "10.0.0.7:8091", fails: true},
		{name: "an address with no port", listen: ":8091", addr: "10.0.0.7", keys: keys, fails: true},
	} {
		env := map[string]string{relayListenVariable: c.listen, relayAddrVariable: c.addr}
		terms, relay, listen, err := liveTerminals(nil, c.keys, func(name string) string { return env[name] })
		switch {
		case c.fails:
			if err == nil {
				t.Errorf("%s: started", c.name)
			}
		case err != nil:
			t.Errorf("%s: %v", c.name, err)
		case (relay != nil) != c.relay || listen != c.listen:
			t.Errorf("%s: relay %v on %q", c.name, relay != nil, listen)
		case c.relay && terms.Relay.Self() != c.addr:
			t.Errorf("%s: the relay is %q", c.name, terms.Relay.Self())
		case !c.relay && !strings.HasPrefix(terms.Relay.Self(), "local-"):
			t.Errorf("%s: the relay is %q", c.name, terms.Relay.Self())
		}
	}
}
