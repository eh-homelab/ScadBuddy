package fleet

// The relay between core's pods (#11247; spec 2026-12-21-fleet-live-terminal-design §7.3). A
// pod that does not hold the machine's control socket posts the "open" to the pod that does,
// and a pod that takes fleetd's stream for a browser on another pod dials that pod and joins the
// two sockets (forward). Each pod serves the relay on an internal listener that the ingress does
// not route, and signs each call with a key derived from the KEK, which only core's pods hold.
// No byte of a terminal passes through the database or reaches a log.

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// RelayHeader carries a relay call's MAC: "<expires unix>.<base64url HMAC-SHA256>" over
	// "<method>\n<path>\n<expires unix>".
	RelayHeader = "X-ScadBuddy-Relay"
	// RelayKeyInfo is the HKDF info of the relay's MAC key, derived from the KEK.
	RelayKeyInfo = "scadbuddy fleet terminal relay v1"
	// relayMACLife is how long after it is signed a relay call is accepted.
	relayMACLife = 30 * time.Second
	// relaySkew is how far ahead of the receiver's clock a sender's may run.
	relaySkew = 5 * time.Second
	// relayWait bounds one relay call's open post, and the dial of a joined stream.
	relayWait = 10 * time.Second
)

// PodRelay is the Relay between core's pods: self is the address other pods reach this pod's
// relay listener by (host:port), and Handler serves that listener.
type PodRelay struct {
	self string
	t    *Terminals
	// current signs; previous, during a KEK rotation, is also accepted.
	current, previous []byte
	client            *http.Client
}

// NewPodRelay is the relay of the pod at self, for t's terminals, keyed from keys' KEKs.
func NewPodRelay(keys *seal.Keys, self string, t *Terminals) *PodRelay {
	return &PodRelay{self: self, t: t,
		current: keys.Derive(RelayKeyInfo), previous: keys.DerivePrevious(RelayKeyInfo),
		client: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
}

// Self is the address this pod's relay listener is reached by.
func (p *PodRelay) Self() string { return p.self }

// Open posts f to the relay of pod, which writes it on the machine's control socket. A pod that
// names no relay address (a pod that runs without one) is errRelayOff.
func (p *PodRelay) Open(ctx context.Context, pod string, f openFrame) error {
	if !relayAddress(pod) {
		return errRelayOff
	}
	body, err := json.Marshal(f)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, relayWait)
	defer cancel()
	const path = "/relay/open"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+pod+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header = p.header(http.MethodPost, path)
	req.Header.Set("Content-Type", "application/json")
	res, err := p.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, smallBodyMax))
	if res.StatusCode != http.StatusNoContent {
		return fmt.Errorf("the relay's open answered %d", res.StatusCode)
	}
	return nil
}

// Join dials the relay of pod for terminal terminalID's browser half. The joined socket reads at
// most streamMessageMax a message.
func (p *PodRelay) Join(ctx context.Context, pod, terminalID string) (*websocket.Conn, error) {
	if !relayAddress(pod) {
		return nil, errRelayOff
	}
	path := "/relay/terminals/" + terminalID
	// The context bounds the handshake only.
	dial, cancel := context.WithTimeout(ctx, relayWait)
	defer cancel()
	conn, _, err := websocket.Dial(dial, "ws://"+pod+path,
		&websocket.DialOptions{HTTPClient: p.client, HTTPHeader: p.header(http.MethodGet, path)})
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(streamMessageMax)
	return conn, nil
}

// relayAddress says pod is a host:port, as a pod with a relay listener records itself; localRelay's
// id is not one.
func relayAddress(pod string) bool {
	host, port, err := net.SplitHostPort(pod)
	return err == nil && host != "" && port != ""
}

// header is a relay call's header: its MAC under the current key, for relayMACLife.
func (p *PodRelay) header(method, path string) http.Header {
	expires := p.t.Now().Add(relayMACLife).Unix()
	mac := relayMAC(p.current, method, path, expires)
	return http.Header{RelayHeader: {strconv.FormatInt(expires, 10) + "." + base64.RawURLEncoding.EncodeToString(mac)}}
}

func relayMAC(key []byte, method, path string, expires int64) []byte {
	m := hmac.New(sha256.New, key)
	_, _ = fmt.Fprintf(m, "%s\n%s\n%d", method, path, expires)
	return m.Sum(nil)
}

// authentic says r carries a MAC of its own method and path, under the current or the previous
// key, that has not expired and expires no later than relayMACLife (and relaySkew) from now.
func (p *PodRelay) authentic(r *http.Request) bool {
	text, encoded, ok := strings.Cut(r.Header.Get(RelayHeader), ".")
	if !ok {
		return false
	}
	expires, err := strconv.ParseInt(text, 10, 64)
	if err != nil || strconv.FormatInt(expires, 10) != text {
		return false
	}
	now := p.t.Now().Unix()
	if expires < now || expires > now+int64((relayMACLife+relaySkew)/time.Second) {
		return false
	}
	sum, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return false
	}
	for _, key := range [][]byte{p.current, p.previous} {
		if key != nil && hmac.Equal(sum, relayMAC(key, r.Method, r.URL.Path, expires)) {
			return true
		}
	}
	return false
}

// Handler serves the relay listener: POST /relay/open and GET /relay/terminals/{terminal_id}, each
// refused 403 without an authentic RelayHeader. It serves nothing else.
func (p *PodRelay) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /relay/open", p.signed(p.open))
	mux.HandleFunc("GET /relay/terminals/{terminal_id}", p.signed(p.join))
	return mux
}

func (p *PodRelay) signed(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !p.authentic(r) {
			slog.WarnContext(r.Context(), "refused a relay call without an authentic "+RelayHeader)
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next(w, r)
	}
}

// open writes another pod's "open" on the control socket this pod holds, for a terminal that is
// open and whose stream has not attached: 204, or 409 when this pod holds no control socket of
// its machine.
func (p *PodRelay) open(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	var f openFrame
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, smallBodyMax)).Decode(&f); err != nil || f.Type != "open" {
		http.Error(w, "the body is an open frame", http.StatusBadRequest)
		return
	}
	id, err := crud.Params{"terminal_id": f.TerminalID}.UUID("terminal_id")
	if err != nil {
		http.Error(w, "the body is an open frame", http.StatusBadRequest)
		return
	}
	var machine string
	err = p.t.Pool.QueryRow(ctx, `SELECT machine_id FROM fleet_terminals WHERE id = $1 AND closed_at IS NULL
		AND NOT secret_used`, id).Scan(&machine)
	if errors.Is(err, pgx.ErrNoRows) {
		http.Error(w, "no such terminal waits for its stream", http.StatusNotFound)
		return
	}
	if err != nil {
		slog.WarnContext(ctx, "a relayed open failed", "terminal_id", id, "error", err.Error())
		http.Error(w, "the open failed", http.StatusInternalServerError)
		return
	}
	err = p.t.deliver(ctx, machine, f)
	if errors.Is(err, errNoControl) {
		http.Error(w, "this pod holds no control socket of that machine", http.StatusConflict)
		return
	}
	if err != nil {
		slog.WarnContext(ctx, "a relayed open did not reach fleetd", "terminal_id", id)
		http.Error(w, "the open did not reach fleetd", http.StatusBadGateway)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// join is another pod's end of fleetd's stream: it is handed to the browser's half this pod
// holds, as a local stream is.
func (p *PodRelay) join(w http.ResponseWriter, r *http.Request) {
	id, err := crud.Params{"terminal_id": r.PathValue("terminal_id")}.UUID("terminal_id")
	if err != nil {
		http.Error(w, "not a terminal id", http.StatusNotFound)
		return
	}
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	defer conn.CloseNow()
	conn.SetReadLimit(streamMessageMax)
	p.t.hand(conn, id)
}
