package fleet

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/origins"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/testdb"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

func TestMain(m *testing.M) { testdb.Main(m) }

// otherTerminal is a terminal id no row has.
const otherTerminal = "0b9e3c1a-6f1d-4c3e-9a2b-7d5e8f1a2b3c"

// servedRelay is a PodRelay of terms under keys, served over its mutual TLS.
func servedRelay(t *testing.T, keys *seal.Keys, terms *Terminals) *PodRelay {
	t.Helper()
	server := httptest.NewUnstartedServer(nil)
	p, err := NewPodRelay(keys, server.Listener.Addr().String(), terms)
	if err != nil {
		t.Fatal(err)
	}
	server.Config.Handler = p.Handler()
	server.Config.ErrorLog = p.ErrorLog()
	server.Listener = tls.NewListener(server.Listener, p.ServerTLS())
	server.Start()
	t.Cleanup(server.Close)
	return p
}

// callingRelay is a PodRelay under keys that only calls: nothing serves its address.
func callingRelay(t *testing.T, keys *seal.Keys) *PodRelay {
	t.Helper()
	p, err := NewPodRelay(keys, "127.0.0.1:1", NewTerminals(nil, nil, origins.Rule{}))
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// relayCall sends method path with body and the RelayHeader mac ("" for none) to the relay at
// to, through client, and answers the status.
func relayCall(t *testing.T, client *http.Client, method, to, path, mac string, body []byte) (int, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, method, "https://"+to+path, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if mac != "" {
		req.Header.Set(RelayHeader, mac)
	}
	res, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	_ = res.Body.Close()
	return res.StatusCode, nil
}

// base64URLAlphabet is base64url's alphabet, in order.
const base64URLAlphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"

// signedBy is a RelayHeader value under key.
func signedBy(key []byte, method, path, destination string, expires int64, body []byte) string {
	return strconv.FormatInt(expires, 10) + "." +
		base64.RawURLEncoding.EncodeToString(relayMAC(key, method, path, destination, expires, body))
}

func TestRelayRefusesBadMAC(t *testing.T) {
	keys := kekKeys(2, 1)
	server := servedRelay(t, keys, NewTerminals(nil, nil, origins.Rule{}))
	client := callingRelay(t, kekKeys(1, 0))
	to, now := server.Self(), time.Now().Unix()
	current, wrong := keys.Derive(RelayKeyInfo), kekKeys(9, 0).Derive(RelayKeyInfo)
	openPath, joinPath := "/relay/open", "/relay/terminals/"+otherTerminal
	body := []byte(`{"type":"open","terminal_id":"` + otherTerminal + `","cols":80,"rows":24}`)
	for _, c := range []struct {
		name, method, path, mac string
	}{
		{"no header", "POST", openPath, ""},
		{"no header on a join", "GET", joinPath, ""},
		{"another KEK's key", "POST", openPath, signedBy(wrong, "POST", openPath, to, now+20, body)},
		{"an altered MAC", "POST", openPath, signedBy(current, "POST", openPath, to, now+20, body) + "A"},
		{"expired", "POST", openPath, signedBy(current, "POST", openPath, to, now-60, body)},
		{"too far ahead", "POST", openPath, signedBy(current, "POST", openPath, to, now+3600, body)},
		{"another path's", "POST", openPath, signedBy(current, "POST", joinPath, to, now+20, body)},
		{"another method's", "POST", openPath, signedBy(current, "GET", openPath, to, now+20, body)},
		{"another pod's", "POST", openPath, signedBy(current, "POST", openPath, "10.0.0.9:8091", now+20, body)},
		{"another body's", "POST", openPath, signedBy(current, "POST", openPath, to, now+20, []byte(`{}`))},
		{"the open's on a join", "GET", joinPath, signedBy(current, "POST", openPath, to, now+20, body)},
	} {
		got, err := relayCall(t, client.client, c.method, to, c.path, c.mac, body)
		if err != nil || got != http.StatusForbidden {
			t.Errorf("%s: %d %v, want 403", c.name, got, err)
		}
	}
	// An authentic join passes the MAC, and then is no WebSocket handshake (426); only once.
	mac := client.header("GET", joinPath, to, nil).Get(RelayHeader)
	if got, err := relayCall(t, client.client, "GET", to, joinPath, mac, nil); err != nil || got != http.StatusUpgradeRequired {
		t.Errorf("authentic: %d %v, want 426", got, err)
	}
	if got, err := relayCall(t, client.client, "GET", to, joinPath, mac, nil); err != nil || got != http.StatusForbidden {
		t.Errorf("replayed: %d %v, want 403", got, err)
	}
	// The same MAC with another last character: a lenient decoder reads the same sum.
	last := mac[len(mac)-1]
	alternate := mac[:len(mac)-1] + string(base64URLAlphabet[strings.IndexByte(base64URLAlphabet, last)^1])
	if got, err := relayCall(t, client.client, "GET", to, joinPath, alternate, nil); err != nil || got != http.StatusForbidden {
		t.Errorf("replayed with another last character: %d %v, want 403", got, err)
	}
	// During a rotation, a MAC under either KEK's key passes (the client signs under the previous
	// one; their CAs: TestRelayLeafVerifiesUnderTheKEKsCA).
	mac = signedBy(current, "GET", joinPath, to, now+20, nil)
	if got, err := relayCall(t, client.client, "GET", to, joinPath, mac, nil); err != nil || got != http.StatusUpgradeRequired {
		t.Errorf("the current KEK: %d %v, want 426", got, err)
	}
	mac = signedBy(keys.DerivePrevious(RelayKeyInfo), "GET", joinPath, to, now+20, nil)
	if got, err := relayCall(t, client.client, "GET", to, joinPath, mac, nil); err != nil || got != http.StatusUpgradeRequired {
		t.Errorf("the previous KEK: %d %v, want 426", got, err)
	}
	// No leaf, or a leaf of another KEK's CA, does not reach the handler.
	bare := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: server.tls.trusted, MinVersion: tls.VersionTLS13}}}
	stranger := callingRelay(t, kekKeys(9, 0))
	for name, c := range map[string]*http.Client{"no leaf": bare, "another CA": stranger.client} {
		mac = client.header("GET", joinPath, to, nil).Get(RelayHeader)
		if got, err := relayCall(t, c, "GET", to, joinPath, mac, nil); err == nil {
			t.Errorf("%s: answered %d", name, got)
		}
	}
}

func TestRelayRotationMeetsBothWays(t *testing.T) {
	old, rotated := kekKeys(1, 0), kekKeys(2, 1)
	joinPath := "/relay/terminals/" + otherTerminal
	for name, pair := range map[string][2]*seal.Keys{
		"old to rotated": {old, rotated},
		"rotated to old": {rotated, old},
	} {
		server := servedRelay(t, pair[1], NewTerminals(nil, nil, origins.Rule{}))
		client := callingRelay(t, pair[0])
		mac := client.header("GET", joinPath, server.Self(), nil).Get(RelayHeader)
		// Both TLS ends verify, and the MAC passes: the join reaches the handler (426, no WebSocket).
		if got, err := relayCall(t, client.client, "GET", server.Self(), joinPath, mac, nil); err != nil ||
			got != http.StatusUpgradeRequired {
			t.Errorf("%s: %d %v, want 426", name, got, err)
		}
	}
}

func TestRelayOpenAndCloseCheckTheirRow(t *testing.T) {
	pool := testdb.New(t)
	ctx := context.Background()
	const machine = "5f1c0e7d2b9a8c4e3f6d1a0b9c8e7f6a5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a"
	const session = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d"
	token := randomHex(32)
	sum := sha256.Sum256([]byte(token))
	if _, err := pool.Exec(ctx, `INSERT INTO fleet_machines (id, token_id, hostname, os, os_user, service_version)
		VALUES ($1, 'a1b2c3d4e5f60718', 'h', 'linux', 'u', 'v')`, machine); err != nil {
		t.Fatal(err)
	}
	var id string
	if err := pool.QueryRow(ctx, `INSERT INTO fleet_terminals (id, session_id, machine_id, requested_by, browser_pod,
		secret_sha256) VALUES (gen_random_uuid(), $1, $2, 'alice', '10.0.0.9:8091', $3) RETURNING id::text`,
		session, machine, sum[:]).Scan(&id); err != nil {
		t.Fatal(err)
	}
	keys := kekKeys(1, 0)
	server := servedRelay(t, keys, NewTerminals(pool, nil, origins.Rule{}))
	client := callingRelay(t, keys)
	to := server.Self()
	post := func(path string, frame any) int {
		t.Helper()
		body, _ := json.Marshal(frame)
		got, err := relayCall(t, client.client, "POST", to, path, client.header("POST", path, to, body).Get(RelayHeader), body)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	open := func(terminal, session, token string, cols, rows int) openFrame {
		return openFrame{Type: "open", TerminalID: terminal, SessionID: session, Secret: token, Cols: cols, Rows: rows}
	}
	for _, c := range []struct {
		name  string
		frame openFrame
		want  int
	}{
		// The row matches: this pod holds no control socket of its machine.
		{"its own", open(id, session, token, 80, 24), http.StatusConflict},
		{"another session", open(id, "8a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", token, 80, 24), http.StatusNotFound},
		{"another secret", open(id, session, randomHex(32), 80, 24), http.StatusNotFound},
		{"no columns", open(id, session, token, 0, 24), http.StatusBadRequest},
		{"too many rows", open(id, session, token, 80, terminalSizeMax+1), http.StatusBadRequest},
		{"another terminal", open(otherTerminal, session, token, 80, 24), http.StatusNotFound},
	} {
		if got := post("/relay/open", c.frame); got != c.want {
			t.Errorf("open, %s: %d, want %d", c.name, got, c.want)
		}
	}
	if _, err := pool.Exec(ctx, `UPDATE fleet_terminals SET secret_used = true WHERE id = $1`, id); err != nil {
		t.Fatal(err)
	}
	if got := post("/relay/open", open(id, session, token, 81, 24)); got != http.StatusNotFound {
		t.Errorf("open, attached: %d, want 404", got)
	}
	for _, c := range []struct {
		name  string
		frame closeFrame
		want  int
	}{
		{"its own", closeFrame{Type: "close", TerminalID: id}, http.StatusConflict},
		{"another terminal", closeFrame{Type: "close", TerminalID: otherTerminal}, http.StatusNotFound},
		{"an open frame", closeFrame{Type: "open", TerminalID: id}, http.StatusBadRequest},
	} {
		if got := post("/relay/close", c.frame); got != c.want {
			t.Errorf("close, %s: %d, want %d", c.name, got, c.want)
		}
	}
}
