package main

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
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
	relay, err := fleet.NewPodRelay(keys, listener.Listener.Addr().String(), terms)
	if err != nil {
		l.t.Fatal(err)
	}
	terms.Relay = relay
	listener.Config.Handler = relay.Handler()
	listener.Config.ErrorLog = relay.ErrorLog()
	// The relay listener's own TLS, as run serves it: not httptest's certificate.
	listener.Listener = tls.NewListener(listener.Listener, relay.ServerTLS())
	listener.Start()
	l.t.Cleanup(listener.Close)
	return l.pod(keys, terms), relay.Self()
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
	expect(t, f.next(), map[string]any{"type": "close", "terminal_id": open["terminal_id"]})
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE id = $1 AND close_reason = 'pane-gone'`, 1, open["terminal_id"])
}

func TestRelayForwardedStreamEndsWithRestartingWhenCoreStops(t *testing.T) {
	l, s := newTerminals(t)
	keys := relayKeys(nil)
	// Pod 1, the stream's pod, as relayPod builds it, with its terminals in hand to stop.
	listener := httptest.NewUnstartedServer(nil)
	terms := fleet.NewTerminals(l.pool, nil, origins.FromEnv(l.pool, func(string) string { return "" }))
	relay, err := fleet.NewPodRelay(keys, listener.Listener.Addr().String(), terms)
	if err != nil {
		t.Fatal(err)
	}
	terms.Relay = relay
	listener.Config.Handler = relay.Handler()
	listener.Config.ErrorLog = relay.ErrorLog()
	listener.Listener = tls.NewListener(listener.Listener, relay.ServerTLS())
	listener.Start()
	t.Cleanup(listener.Close)
	pod1 := l.pod(keys, terms)
	pod2, _ := l.relayPod(keys)
	// The control socket and the stream on pod 1, the browser on pod 2: pod 1 forwards the stream.
	f := pod1.fleetd()
	b := pod2.openTerminal(l.cookie, s)
	expect(t, readState(t, b)["state"], "connecting")
	open := f.next()
	stream, res, err := f.dialStream(open["terminal_id"].(string), open["secret"].(string))
	if err != nil {
		t.Fatalf("the stream did not open: %v %v", err, res)
	}
	if err := stream.Write(waitCtx(t), websocket.MessageBinary, []byte(fleetdHello)); err != nil {
		t.Fatal(err)
	}
	expect(t, readState(t, b)["state"], "open")
	expect(t, readBytes(t, b), fleetdHello)

	// Pod 1 stops: fleetd's stream ends with 1000 restarting, the browser on pod 2 with restarting.
	terms.Stop()
	_, _, err = stream.Read(waitCtx(t))
	var ce websocket.CloseError
	if !errors.As(err, &ce) || ce.Code != websocket.StatusNormalClosure || ce.Reason != "restarting" {
		t.Fatalf("the stream ended with %v, want 1000 restarting", err)
	}
	closedWith(t, b, "restarting")
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE id = $1 AND close_reason = 'restarting'`, 1, open["terminal_id"])
}

func TestRelayClosesAcrossPods(t *testing.T) {
	l, s := newTerminals(t)
	keys := relayKeys(nil)
	pod1, _ := l.relayPod(keys)
	pod2, _ := l.relayPod(keys)
	f := pod1.fleetd()
	b := pod2.openTerminal(l.cookie, s)
	expect(t, readState(t, b)["state"], "connecting")
	open := f.next()
	// The person closes the tab while fleetd builds the viewer: pod 2 relays the close to pod 1.
	_ = b.Close(websocket.StatusNormalClosure, "")
	expect(t, f.next(), map[string]any{"type": "close", "terminal_id": open["terminal_id"]})
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE id = $1 AND closed_at IS NOT NULL`, 1, open["terminal_id"])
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
		unserved           bool
	}{
		{name: "neither", keys: keys},
		{name: "both", listen: ":8091", addr: "10.0.0.7:8091", keys: keys, relay: true},
		{name: "the listen address alone", listen: ":8091", keys: keys, fails: true},
		{name: "the advertised address alone", addr: "10.0.0.7:8091", keys: keys, fails: true},
		{name: "no KEK", listen: ":8091", addr: "10.0.0.7:8091", fails: true},
		{name: "an address with no port", listen: ":8091", addr: "10.0.0.7", keys: keys, fails: true},
		{name: "terminals not served", listen: ":8091", addr: "10.0.0.7:8091", keys: keys, unserved: true},
	} {
		env := map[string]string{relayListenVariable: c.listen, relayAddrVariable: c.addr}
		terms, relay, listen, err := liveTerminals(nil, c.keys, func(name string) string { return env[name] }, !c.unserved)
		if c.unserved {
			c.listen = ""
		}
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

func TestNoRelayStreamOnAnotherPodEndsMachineOffline(t *testing.T) {
	t.Cleanup(fleet.SetTerminalSecretAge(5 * time.Second))
	l, s := newTerminals(t)
	keys := relayKeys(nil)
	// Two pods without a relay: the control socket and the browser on pod 2, the stream on pod 1.
	pod1, pod2 := l.pod(keys, nil), l.pod(keys, nil)
	f := pod2.fleetd()
	b := pod2.openTerminal(l.cookie, s)
	expect(t, readState(t, b)["state"], "connecting")
	open := f.next()
	stream, res, err := pod1.dialStream(l.token, machineID, open["terminal_id"].(string), open["secret"].(string))
	if err != nil {
		t.Fatalf("the stream did not open: %v %v", err, res)
	}
	_, _, err = stream.Read(waitCtx(t))
	var ce websocket.CloseError
	if !errors.As(err, &ce) || ce.Code != websocket.StatusNormalClosure || ce.Reason != "relay-off" {
		t.Fatalf("the stream ended with %v, want 1000 relay-off", err)
	}
	// The browser waits out the secret's age.
	closedWith(t, b, "machine-offline")
	expect(t, f.next(), map[string]any{"type": "close", "terminal_id": open["terminal_id"]})
	l.waitFor(`SELECT count(*) FROM fleet_terminals WHERE id = $1 AND close_reason = 'machine-offline'`, 1, open["terminal_id"])
}
