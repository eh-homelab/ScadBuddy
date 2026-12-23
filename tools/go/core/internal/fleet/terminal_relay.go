package fleet

// The relay between core's pods (#11247; spec 2026-12-21-fleet-live-terminal-design §7.3). A
// pod that does not hold the machine's control socket posts the "open" and the "close" to the pod
// that does, and a pod that takes fleetd's stream for a browser on another pod dials that pod and
// joins the two sockets (forward). Each pod serves the relay on an internal listener that the
// ingress must not route, over mutual TLS (terminal_relay_tls.go), and signs each call with a key
// derived from the KEK, which only core's pods hold. No byte of a terminal passes through the
// database or reaches a log.

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/pgkit/seal"
)

const (
	// RelayHeader carries a relay call's MAC: "<expires unix>.<base64url HMAC-SHA256>" over
	// "<method>\n<path>\n<destination>\n<expires unix>\n<hex SHA-256 of the body>", where the
	// destination is the receiving pod's relay address.
	RelayHeader = "X-ScadBuddy-Relay"
	// RelayKeyInfo is the HKDF info of the relay's MAC key, derived from the KEK.
	RelayKeyInfo = "scadbuddy fleet terminal relay v1"
	// relayMACLife is how long after it is signed a relay call is accepted.
	relayMACLife = 30 * time.Second
	// relaySkew is how far ahead of the receiver's clock a sender's may run.
	relaySkew = 5 * time.Second
	// relayWait bounds one relay call's post, and the dial of a joined stream.
	relayWait = 10 * time.Second
	// relayRefusedLogEvery is how often a refused relay call is logged.
	relayRefusedLogEvery = time.Minute
)

// PodRelay is the Relay between core's pods: self is the address other pods reach this pod's
// relay listener by (host:port), Handler serves that listener, ServerTLS is its TLS and ErrorLog
// its server's error log.
type PodRelay struct {
	self string
	t    *Terminals
	// current and previous are the MAC keys of the current KEK and, during a rotation, the
	// previous one; both are accepted. signing is previous while it is set, else current, so a pod
	// that holds only the previous KEK accepts this pod's calls.
	current, previous, signing []byte
	tls                        *relayTLS
	client                     *http.Client

	mu sync.Mutex
	// seen are the MACs this pod accepted, by their decoded sum and expiry: each is accepted once,
	// and forgotten after its expiry.
	seen map[relaySeen]struct{}
	// refusedLogged is when a refused call was last logged.
	refusedLogged time.Time
}

// NewPodRelay is the relay of the pod at self, for t's terminals, keyed from keys' KEKs.
func NewPodRelay(keys *seal.Keys, self string, t *Terminals) (*PodRelay, error) {
	host, port, err := net.SplitHostPort(self)
	if err != nil || host == "" || port == "" {
		return nil, errors.New("the relay's address is host:port")
	}
	current := keys.Derive(RelayKeyInfo)
	if current == nil {
		return nil, errors.New("the relay needs the KEK")
	}
	rt, err := newRelayTLS(keys, host, t.Now)
	if err != nil {
		return nil, err
	}
	transport := &http.Transport{Proxy: nil, TLSClientConfig: rt.client(), TLSHandshakeTimeout: relayWait}
	previous, signing := keys.DerivePrevious(RelayKeyInfo), current
	if previous != nil {
		signing = previous
	}
	return &PodRelay{self: self, t: t, current: current, previous: previous, signing: signing, tls: rt,
		client: &http.Client{Transport: transport,
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		seen: map[relaySeen]struct{}{}}, nil
}

// relaySeen is an accepted MAC: its decoded sum and its expiry (unix seconds).
type relaySeen struct {
	mac     string
	expires int64
}

// Self is the address this pod's relay listener is reached by.
func (p *PodRelay) Self() string { return p.self }

// ServerTLS is the relay listener's TLS: it asks each caller for a leaf of the relay's CA.
func (p *PodRelay) ServerTLS() *tls.Config { return p.tls.server() }

// Open posts f to the relay of pod, which writes it on the machine's control socket.
func (p *PodRelay) Open(ctx context.Context, pod string, f openFrame) error {
	return p.post(ctx, pod, "/relay/open", f)
}

// Close posts a close of terminal terminalID to the relay of pod, which writes it on the
// machine's control socket.
func (p *PodRelay) Close(ctx context.Context, pod, terminalID string) error {
	return p.post(ctx, pod, "/relay/close", closeFrame{Type: "close", TerminalID: terminalID})
}

// post posts frame to path on pod's relay: nil on 204, errNoControl on 409. A pod that names no
// relay address (a pod that runs without one) is errRelayOff.
func (p *PodRelay) post(ctx context.Context, pod, path string, frame any) error {
	if !relayAddress(pod) {
		return errRelayOff
	}
	body, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, relayWait)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://"+pod+path, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header = p.header(http.MethodPost, path, pod, body)
	req.Header.Set("Content-Type", "application/json")
	res, err := p.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, smallBodyMax))
	switch res.StatusCode {
	case http.StatusNoContent:
		return nil
	case http.StatusConflict:
		return errNoControl
	}
	return fmt.Errorf("the relay's %s answered %d", path, res.StatusCode)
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
	conn, _, err := websocket.Dial(dial, "wss://"+pod+path,
		&websocket.DialOptions{HTTPClient: p.client, HTTPHeader: p.header(http.MethodGet, path, pod, nil)})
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

// header is a relay call's header to the pod at destination: its MAC under the signing key, for
// relayMACLife.
func (p *PodRelay) header(method, path, destination string, body []byte) http.Header {
	expires := p.t.Now().Add(relayMACLife).Unix()
	mac := relayMAC(p.signing, method, path, destination, expires, body)
	header := http.Header{}
	header.Set(RelayHeader, strconv.FormatInt(expires, 10)+"."+base64.RawURLEncoding.EncodeToString(mac))
	return header
}

func relayMAC(key []byte, method, path, destination string, expires int64, body []byte) []byte {
	sum := sha256.Sum256(body)
	m := hmac.New(sha256.New, key)
	_, _ = fmt.Fprintf(m, "%s\n%s\n%s\n%d\n%s", method, path, destination, expires, hex.EncodeToString(sum[:]))
	return m.Sum(nil)
}

// authentic says r, with body, carries a MAC of its own method, path and body to this pod, under
// the current or the previous key, that has not expired, expires no later than relayMACLife (and
// relaySkew) from now, and was not accepted before.
func (p *PodRelay) authentic(r *http.Request, body []byte) bool {
	header := r.Header.Get(RelayHeader)
	text, encoded, ok := strings.Cut(header, ".")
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
	sum, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil {
		return false
	}
	valid := false
	for _, key := range [][]byte{p.current, p.previous} {
		if key != nil && hmac.Equal(sum, relayMAC(key, r.Method, r.URL.Path, p.self, expires, body)) {
			valid = true
		}
	}
	if !valid {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	for old := range p.seen {
		if old.expires < now {
			delete(p.seen, old)
		}
	}
	seen := relaySeen{mac: string(sum), expires: expires}
	if _, replayed := p.seen[seen]; replayed {
		return false
	}
	p.seen[seen] = struct{}{}
	return true
}

// Handler serves the relay listener: POST /relay/open, POST /relay/close and GET
// /relay/terminals/{terminal_id}, each refused 403 without an authentic RelayHeader. It serves
// nothing else.
func (p *PodRelay) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /relay/open", p.signed(p.open))
	mux.HandleFunc("POST /relay/close", p.signed(p.close))
	mux.HandleFunc("GET /relay/terminals/{terminal_id}", p.signed(p.join))
	return mux
}

// signed reads a call's body, at most smallBodyMax, and passes it on only with an authentic MAC
// over it.
func (p *PodRelay) signed(next func(http.ResponseWriter, *http.Request, []byte)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, smallBodyMax))
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			http.Error(w, "the body is too large", http.StatusRequestEntityTooLarge)
			return
		}
		if err != nil {
			http.Error(w, "the body could not be read", http.StatusBadRequest)
			return
		}
		if !p.authentic(r, body) {
			p.refused(r)
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		next(w, r, body)
	}
}

// refused logs a refused call, at most once each relayRefusedLogEvery.
func (p *PodRelay) refused(r *http.Request) {
	if p.logNow() {
		slog.WarnContext(r.Context(), "refused a relay call without an authentic "+RelayHeader, "source", r.RemoteAddr)
	}
}

// logNow says a refusal may be logged now: none was in the last relayRefusedLogEvery.
func (p *PodRelay) logNow() bool {
	now := time.Now()
	p.mu.Lock()
	defer p.mu.Unlock()
	if now.Sub(p.refusedLogged) < relayRefusedLogEvery {
		return false
	}
	p.refusedLogged = now
	return true
}

// ErrorLog is the relay listener's http.Server.ErrorLog: a failed TLS handshake, such as a caller
// with no leaf of the relay's CA, is logged as a refused call is, at most once each
// relayRefusedLogEvery.
func (p *PodRelay) ErrorLog() *log.Logger {
	return log.New(writerFunc(func(line []byte) (int, error) {
		if p.logNow() {
			slog.Warn("the relay listener refused a connection", "error", strings.TrimSpace(string(line)))
		}
		return len(line), nil
	}), "", 0)
}

type writerFunc func([]byte) (int, error)

func (f writerFunc) Write(b []byte) (int, error) { return f(b) }

// open writes another pod's "open" on the control socket this pod holds: 204, 404 unless the
// frame names a terminal that is open and unattached, with that terminal's session and secret, or
// 409 when this pod holds no control socket of its machine.
func (p *PodRelay) open(w http.ResponseWriter, r *http.Request, body []byte) {
	ctx := r.Context()
	var f openFrame
	within := func(n int) bool { return n >= 1 && n <= terminalSizeMax }
	if json.Unmarshal(body, &f) != nil || f.Type != "open" || !within(f.Cols) || !within(f.Rows) {
		http.Error(w, "the body is an open frame", http.StatusBadRequest)
		return
	}
	id, err := crud.Params{"terminal_id": f.TerminalID}.UUID("terminal_id")
	if err != nil {
		http.Error(w, "the body is an open frame", http.StatusBadRequest)
		return
	}
	var machine, session string
	var secret []byte
	err = p.t.Pool.QueryRow(ctx, `SELECT machine_id, session_id::text, secret_sha256 FROM fleet_terminals
		WHERE id = $1 AND closed_at IS NULL AND NOT secret_used`, id).Scan(&machine, &session, &secret)
	sum := sha256.Sum256([]byte(f.Secret))
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && (f.SessionID != session || subtle.ConstantTimeCompare(sum[:], secret) != 1)) {
		http.Error(w, "no such terminal waits for its stream", http.StatusNotFound)
		return
	}
	if err != nil {
		slog.WarnContext(ctx, "a relayed open failed", "terminal_id", id, "error", err.Error())
		http.Error(w, "the open failed", http.StatusInternalServerError)
		return
	}
	p.deliver(w, r, machine, id, f)
}

// close writes another pod's "close" of a terminal on its machine's control socket, which this pod
// holds: 204, 404 for no such terminal, or 409 when this pod holds no control socket of its
// machine.
func (p *PodRelay) close(w http.ResponseWriter, r *http.Request, body []byte) {
	ctx := r.Context()
	var f closeFrame
	if json.Unmarshal(body, &f) != nil || f.Type != "close" {
		http.Error(w, "the body is a close frame", http.StatusBadRequest)
		return
	}
	id, err := crud.Params{"terminal_id": f.TerminalID}.UUID("terminal_id")
	if err != nil {
		http.Error(w, "the body is a close frame", http.StatusBadRequest)
		return
	}
	var machine string
	err = p.t.Pool.QueryRow(ctx, `SELECT machine_id FROM fleet_terminals WHERE id = $1`, id).Scan(&machine)
	if errors.Is(err, pgx.ErrNoRows) {
		http.Error(w, "no such terminal", http.StatusNotFound)
		return
	}
	if err != nil {
		slog.WarnContext(ctx, "a relayed close failed", "terminal_id", id, "error", err.Error())
		http.Error(w, "the close failed", http.StatusInternalServerError)
		return
	}
	p.deliver(w, r, machine, id, closeFrame{Type: "close", TerminalID: id})
}

// deliver writes frame on machine's control socket and answers how that went.
func (p *PodRelay) deliver(w http.ResponseWriter, r *http.Request, machine, id string, frame any) {
	err := p.t.deliver(r.Context(), machine, frame)
	switch {
	case errors.Is(err, errNoControl):
		http.Error(w, "this pod holds no control socket of that machine", http.StatusConflict)
	case err != nil:
		slog.WarnContext(r.Context(), "a relayed frame did not reach fleetd", "terminal_id", id)
		http.Error(w, "the frame did not reach fleetd", http.StatusBadGateway)
	default:
		w.WriteHeader(http.StatusNoContent)
	}
}

// join is another pod's end of fleetd's stream: it is handed to the browser's half this pod
// holds, as a local stream is, and pinged while it lasts.
func (p *PodRelay) join(w http.ResponseWriter, r *http.Request, _ []byte) {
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
	pinging, stop := context.WithCancel(r.Context())
	pinged := make(chan struct{})
	go func() {
		defer close(pinged)
		keepAlive(pinging, conn)
	}()
	p.t.hand(conn, id)
	stop()
	<-pinged
}

// keepAlive pings conn every controlPing (pingPeriod) until ctx ends, and closes conn at the first ping that
// fails while ctx goes on. Another goroutine must read conn, for the pongs. A ping is not bound
// by ctx: the socket library closes a connection whose write context ends mid-write, and the
// end of ctx must leave conn to its owner's close.
func keepAlive(ctx context.Context, conn *websocket.Conn) {
	every := pingPeriod()
	tick := time.NewTicker(every)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			wait, cancel := context.WithTimeout(context.WithoutCancel(ctx), every)
			err := conn.Ping(wait)
			cancel()
			if err != nil {
				if ctx.Err() == nil {
					_ = conn.CloseNow()
				}
				return
			}
		}
	}
}
