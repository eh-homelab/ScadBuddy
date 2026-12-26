package desktop

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// fakeHelper is this test binary as deskview: main_test's stand-in, chosen by the password it is
// given, since a helper gets no argument and no environment of the test's.
//
//	"refuse <reason>"  answers that reason
//	"changed"          answers another certificate
//	"silent"           never answers
//	"garbage"          answers a broken message
//	any other          opens, and sends a frame "<n>:<quality>" at each F, the first at once and
//	                   the next ones after input. Input shows in the frame's text.
func fakeHelper() {
	in, out := bufio.NewReader(os.Stdin), os.Stdout
	kind, body, err := readMessage(in)
	if err != nil || kind != toConfig {
		os.Exit(3)
	}
	cfg := map[string]string{}
	parts := strings.Split(strings.TrimSuffix(string(body), "\x00"), "\x00")
	for i := 0; i+1 < len(parts); i += 2 {
		cfg[parts[i]] = parts[i+1]
	}
	if _, err := net.FileConn(os.NewFile(3, "socket")); err != nil {
		os.Exit(4)
	}
	// Nothing of the login is where another process could read it.
	for _, s := range append(os.Environ(), os.Args...) {
		if cfg["password"] != "" && strings.Contains(s, cfg["password"]) {
			os.Exit(5)
		}
	}
	reason, refused := strings.CutPrefix(cfg["password"], "refuse ")
	switch {
	case refused:
		_ = writeMessage(out, fromEnd, []byte(reason))
		return
	case cfg["password"] == "changed":
		_ = writeMessage(out, fromCertificate, []byte(strings.Repeat("b", 64)))
		_ = writeMessage(out, fromEnd, []byte(ReasonCertificate))
		return
	case cfg["password"] == "silent":
		_, _ = io.Copy(io.Discard, in)
		return
	case cfg["password"] == "garbage":
		_ = writeMessage(out, 'X', nil)
		_, _ = io.Copy(io.Discard, in)
		return
	}
	size := []byte{0x05, 0x00, 0x03, 0x20} // 1280 by 800
	_ = writeMessage(out, fromOpen, append(append(size, 1), cfg["certificate"]...))
	did, sent, asked, quality := "start", "", false, byte(0)
	for {
		kind, body, err := readMessage(in)
		if err != nil {
			return
		}
		switch kind {
		case toPointer:
			did = fmt.Sprintf("pointer %d,%d %d", binary.BigEndian.Uint16(body), binary.BigEndian.Uint16(body[2:]), body[4])
		case toKey:
			did += fmt.Sprintf(" %c%d:%x", body[0], body[1], binary.BigEndian.Uint32(body[2:]))
		case toFrame:
			asked, quality = true, body[0]
		}
		if strings.Contains(did, "k1:ffc9") || strings.Contains(did, "s1:58") { // F12
			_ = writeMessage(out, fromEnd, []byte(ReasonSignedOff))
			return
		}
		if asked && did != sent {
			asked, sent = false, did
			_ = writeMessage(out, fromFrame, append(append([]byte{}, size...), fmt.Sprintf("%s q%d", did, quality)...))
		}
	}
}

// TestMain runs the fake helper when the binary is started as one: with HOME as Hub.start sets it.
func TestMain(m *testing.M) {
	if os.Getenv("HOME") == "/nonexistent" {
		fakeHelper()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type names map[string][]netip.Addr

func (n names) LookupNetIP(_ context.Context, _, host string) ([]netip.Addr, error) {
	if a, ok := n[host]; ok {
		return a, nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: host, IsNotFound: true}
}

var localhost = netip.MustParseAddr("127.0.0.1")

// machine is a listener that a desktop's socket reaches.
func machine(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = l.Close() })
	return l.Addr().(*net.TCPAddr).Port
}

func quick() Limits {
	l := Defaults
	l.KeyPause = time.Millisecond
	return l
}

type world struct {
	*httptest.Server
	client *http.Client
	hub    *Hub
	port   int
	logs   *safeBuffer
}

type safeBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *safeBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *safeBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func newWorld(t *testing.T, limits Limits) *world {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	logs := &safeBuffer{}
	log := slog.New(slog.NewTextHandler(logs, nil))
	hub := &Hub{Helper: exe, Policy: Policy{Loopback: true}, Resolver: names{"tower": {localhost}}, Limits: limits, Log: log}
	srv, client := serve(t, &Server{Hub: hub, Log: log})
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := hub.Close(ctx); err != nil {
			t.Error(err)
		}
		srv.Close()
	})
	return &world{srv, client, hub, machine(t), logs}
}

func (w *world) call(t *testing.T, person, method, path string, body any) (int, map[string]any) {
	t.Helper()
	data, _ := json.Marshal(body)
	req, _ := http.NewRequest(method, w.URL+path, bytes.NewReader(data))
	if person != "" {
		req.Header.Set(PrincipalHeader, person)
	}
	res, err := w.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	out := map[string]any{}
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

func (w *world) open(t *testing.T, person string, more map[string]any) (int, map[string]any) {
	t.Helper()
	body := map[string]any{"protocol": "vnc", "host": "tower", "port": w.port}
	for k, v := range more {
		body[k] = v
	}
	return w.call(t, person, "POST", "/desktops", body)
}

func (w *world) opened(t *testing.T, more map[string]any) string {
	t.Helper()
	status, got := w.open(t, "ann", more)
	if status != http.StatusCreated {
		t.Fatalf("open answered %d %v", status, got)
	}
	return got["id"].(string)
}

func TestAnOpenDesktopIsItsOwnersAlone(t *testing.T) {
	w := newWorld(t, quick())
	id := w.opened(t, map[string]any{"password": "s3cret-word"})
	if status, got := w.call(t, "ann", "GET", "/desktops/"+id, nil); status != 200 || got["width"] != 1280.0 || got["height"] != 800.0 || got["host"] != "tower" {
		t.Fatalf("its owner got %d %v", status, got)
	}
	for _, person := range []string{"bob", ""} {
		for _, path := range []string{"", "/picture", "/still", "/input"} {
			if status, _ := w.call(t, person, "GET", "/desktops/"+id+path, nil); status != 404 && status != 401 {
				t.Errorf("%q got %d of %s", person, status, path)
			}
		}
		if status, _ := w.call(t, person, "DELETE", "/desktops/"+id, nil); status != 404 && status != 401 {
			t.Errorf("%q ended it", person)
		}
	}
	if _, got := w.call(t, "bob", "GET", "/desktops", nil); len(got["desktops"].([]any)) != 0 {
		t.Errorf("bob lists %v", got)
	}
	if _, got := w.call(t, "ann", "GET", "/desktops", nil); len(got["desktops"].([]any)) != 1 {
		t.Errorf("ann lists %v", got)
	}
	if status, _ := w.call(t, "ann", "DELETE", "/desktops/"+id, nil); status != 204 {
		t.Errorf("the owner's end answered %d", status)
	}
	if status, _ := w.call(t, "ann", "GET", "/desktops/"+id, nil); status != 404 {
		t.Errorf("an ended desktop answers %d", status)
	}
	if logs := w.logs.String(); strings.Contains(logs, "s3cret-word") || strings.Contains(logs, id) {
		t.Errorf("the log holds a password or a whole id:\n%s", logs)
	}
}

func TestADesktopThatDoesNotOpenSaysWhy(t *testing.T) {
	limits := quick()
	limits.Opening = 300 * time.Millisecond
	w := newWorld(t, limits)
	closed, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	gone := closed.Addr().(*net.TCPAddr).Port
	_ = closed.Close()
	for name, c := range map[string]struct {
		more   map[string]any
		status int
		reason Reason
	}{
		"wrong login":        {map[string]any{"password": "refuse login-failed"}, 502, ReasonLoginFailed},
		"a reason of no one": {map[string]any{"password": "refuse whatever"}, 502, ReasonFailed},
		"changed":            {map[string]any{"password": "changed"}, 502, ReasonCertificate},
		"silent":             {map[string]any{"password": "silent"}, 504, ReasonNoAnswer},
		"garbage":            {map[string]any{"password": "garbage"}, 502, ReasonFailed},
		"no such name":       {map[string]any{"host": "nowhere"}, 502, ReasonUnknownHost},
		"nothing listens":    {map[string]any{"port": gone}, 502, ReasonRefused},
		"link-local":         {map[string]any{"host": "169.254.169.254"}, 403, ReasonAddress},
		"no protocol":        {map[string]any{"protocol": "ssh"}, 422, "bad-request"},
		"no host":            {map[string]any{"host": "a b"}, 422, "bad-request"},
		"a NUL":              {map[string]any{"password": "a\x00host\x00evil"}, 422, "bad-request"},
		"an unknown field":   {map[string]any{"command": "x"}, 422, "bad-request"},
	} {
		status, got := w.open(t, "ann", c.more)
		if status != c.status || got["reason"] != string(c.reason) {
			t.Errorf("%s: %d %v, want %d %s", name, status, got, c.status, c.reason)
		}
		if name == "changed" && got["certificate"] != strings.Repeat("b", 64) {
			t.Errorf("changed: no certificate in %v", got)
		}
	}
	if w.hub.Count() != 0 {
		t.Errorf("%d desktops are left", w.hub.Count())
	}
}

func TestDesktopsAreBounded(t *testing.T) {
	limits := quick()
	limits.Desktops, limits.PerOwner = 3, 2
	w := newWorld(t, limits)
	for _, c := range []struct {
		person string
		status int
	}{{"ann", 201}, {"ann", 201}, {"ann", 503}, {"bob", 201}, {"cy", 503}} {
		if status, got := w.open(t, c.person, nil); status != c.status {
			t.Fatalf("%s: %d %v, want %d", c.person, status, got, c.status)
		}
	}
}

type viewer struct {
	t     *testing.T
	parts *multipart.Reader
	part  *multipart.Part // the one whose headers have come
	stop  func()
}

func (w *world) watch(t *testing.T, id string) *viewer {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, "GET", w.URL+"/desktops/"+id+"/picture", nil)
	req.Header.Set(PrincipalHeader, "ann")
	res, err := w.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if got := res.Header.Get("Content-Type"); got != "multipart/x-mixed-replace; boundary="+Boundary {
		t.Fatalf("the picture is %q", got)
	}
	stop := func() { cancel(); _ = res.Body.Close() }
	t.Cleanup(stop)
	return &viewer{t: t, parts: multipart.NewReader(res.Body, Boundary), stop: stop}
}

// frame is the next frame, once the headers of the part after it have come: a browser shows it no
// sooner, so this also holds the server to sending them with the frame.
func (v *viewer) frame() string {
	v.t.Helper()
	got := make(chan string, 1)
	go func() {
		var b []byte
		var err error
		if v.part == nil {
			v.part, err = v.parts.NextRawPart()
		}
		if err == nil {
			b, err = io.ReadAll(v.part)
		}
		if err == nil {
			v.part, err = v.parts.NextRawPart()
		}
		if err != nil {
			got <- "error: " + err.Error()
			return
		}
		got <- string(b)
	}()
	select {
	case s := <-got:
		return s
	case <-time.After(5 * time.Second):
		v.t.Fatal("no frame came")
		return ""
	}
}

// until reads frames until one is want.
func (v *viewer) until(want string) {
	v.t.Helper()
	last := ""
	for range 50 {
		if last = v.frame(); last == want {
			return
		}
	}
	v.t.Fatalf("the frame %q never came; the last was %q", want, last)
}

func (w *world) socket(t *testing.T, id string) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.Dial(context.Background(), w.URL+"/desktops/"+id+"/input",
		&websocket.DialOptions{HTTPClient: w.client, HTTPHeader: http.Header{PrincipalHeader: {"ann"}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = conn.CloseNow() })
	return conn
}

func say(t *testing.T, conn *websocket.Conn, body string) {
	t.Helper()
	if err := conn.Write(context.Background(), websocket.MessageText, []byte(body)); err != nil {
		t.Fatal(err)
	}
}

func hear(t *testing.T, conn *websocket.Conn) map[string]any {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]any{}
	_ = json.Unmarshal(data, &out)
	return out
}

func TestThePictureFollowsTheInputAndAStillOneStays(t *testing.T) {
	limits := quick()
	limits.Repeat = 150 * time.Millisecond
	w := newWorld(t, limits)
	id := w.opened(t, nil)
	v := w.watch(t, id)
	v.until("start q65")
	conn := w.socket(t, id)
	if got := hear(t, conn); got["state"] != "open" || got["width"] != 1280.0 {
		t.Fatalf("the socket first said %v", got)
	}
	say(t, conn, `{"type":"pointer","x":10,"y":20,"buttons":1}`)
	v.until("pointer 10,20 1 q65")
	// Nothing changes: the same frame comes again, so the connection never falls silent.
	if got := v.frame(); got != "pointer 10,20 1 q65" {
		t.Errorf("a still desktop sent %q", got)
	}
	say(t, conn, `{"type":"quality","quality":"light"}`)
	say(t, conn, `{"type":"pointer","x":11,"y":20,"buttons":0}`)
	say(t, conn, `{"type":"pointer","x":12,"y":20,"buttons":0}`)
	v.until("pointer 12,20 0 q45")
	// A second viewer, on another device, gets the picture at once.
	w.watch(t, id).until("pointer 12,20 0 q45")
	if _, got := w.call(t, "ann", "GET", "/desktops/"+id, nil); got["viewers"] != 2.0 || got["quality"] != "light" {
		t.Errorf("the desktop says %v", got)
	}
	req, _ := http.NewRequest("GET", w.URL+"/desktops/"+id+"/still", nil)
	req.Header.Set(PrincipalHeader, "ann")
	res, err := w.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if body, _ := io.ReadAll(res.Body); string(body) != "pointer 12,20 0 q45" || res.Header.Get("Content-Type") != "image/jpeg" {
		t.Errorf("the still is %q", body)
	}
}

func TestKeysTextAndTheEnd(t *testing.T) {
	w := newWorld(t, quick())
	id := w.opened(t, nil)
	v := w.watch(t, id)
	v.until("start q65")
	conn := w.socket(t, id)
	hear(t, conn)
	say(t, conn, `{"type":"text","text":"a\r\n"}`)
	v.until("start k1:61 k0:61 k1:ff0d k0:ff0d q65")
	say(t, conn, `{"type":"key","key":"Control","down":true}`)
	v.until("start k1:61 k0:61 k1:ff0d k0:ff0d k1:ffe3 q65")
	// The browser goes away with a key held: the desktop lets go of it.
	_ = conn.CloseNow()
	v.until("start k1:61 k0:61 k1:ff0d k0:ff0d k1:ffe3 k0:ffe3 q65")
	conn = w.socket(t, id)
	hear(t, conn)
	say(t, conn, `{"type":"key","key":"F12","down":true}`)
	if got := hear(t, conn); got["state"] != "ended" || got["reason"] != string(ReasonSignedOff) {
		t.Errorf("the end said %v", got)
	}
	if got := v.frame(); !strings.HasPrefix(got, "error: ") {
		t.Errorf("the picture went on with %q", got)
	}
}

// A drag whose browser goes away, or that is let go of, ends where the pointer was.
func TestAReleaseIsWhereThePointerWas(t *testing.T) {
	w := newWorld(t, quick())
	id := w.opened(t, nil)
	v := w.watch(t, id)
	v.until("start q65")
	conn := w.socket(t, id)
	hear(t, conn)
	say(t, conn, `{"type":"pointer","x":10,"y":20,"buttons":1}`)
	v.until("pointer 10,20 1 q65")
	say(t, conn, `{"type":"release"}`)
	v.until("pointer 10,20 0 q65")
	say(t, conn, `{"type":"pointer","x":300,"y":200,"buttons":1}`)
	v.until("pointer 300,200 1 q65")
	_ = conn.CloseNow()
	v.until("pointer 300,200 0 q65")
}

func TestABadInputMessageClosesTheSocket(t *testing.T) {
	w := newWorld(t, quick())
	id := w.opened(t, nil)
	for _, bad := range []string{`{`, `{"type":"run"}`, `{"type":"pointer","x":-1,"y":0}`, `{"type":"pointer","x":1,"y":0,"buttons":9}`,
		`{"type":"key"}`, `{"type":"quality","quality":"best"}`, `{"type":"text","text":"` + strings.Repeat("x", TextMax+1) + `"}`} {
		conn := w.socket(t, id)
		hear(t, conn)
		say(t, conn, bad)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, _, err := conn.Read(ctx)
		cancel()
		if websocket.CloseStatus(err) != websocket.StatusPolicyViolation {
			t.Errorf("%.40s: %v", bad, err)
		}
	}
}

func TestADesktopNobodyUsesEnds(t *testing.T) {
	limits := quick()
	limits.Idle = 200 * time.Millisecond
	w := newWorld(t, limits)
	watched, left := w.opened(t, nil), w.opened(t, nil)
	v := w.watch(t, watched)
	v.until("start q65")
	gone := func(id string) bool {
		status, _ := w.call(t, "ann", "GET", "/desktops/"+id, nil)
		return status == 404
	}
	for end := time.Now().Add(5 * time.Second); !gone(left); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("a desktop nobody watches stayed open")
		}
	}
	if gone(watched) {
		t.Error("a watched desktop ended")
	}
}

func TestPolicy(t *testing.T) {
	p, err := ParsePolicy("10.42.0.0/16, 10.43.0.0/16,fd00:42::/56")
	if err != nil {
		t.Fatal(err)
	}
	for addr, want := range map[string]bool{
		"192.168.10.4": true, "172.16.1.178": true, "10.41.0.1": true, "100.64.1.2": true, "203.0.113.9": true, "fd00:1::5": true,
		"10.42.3.4": false, "10.43.0.1": false, "::ffff:10.43.0.1": false, "127.0.0.1": false, "::1": false, "::ffff:127.0.0.1": false,
		"169.254.169.254": false, "fe80::1": false, "0.0.0.0": false, "0.1.2.3": false, "::": false, "224.0.0.1": false, "255.255.255.255": false,
		"fd00:42::1": false, "64:ff9b::a2b:1": false, "2002:a2b:1::": false, "::7f00:1": false,
	} {
		if got := p.Allows(netip.MustParseAddr(addr)); got != want {
			t.Errorf("%s: %v, want %v", addr, got, want)
		}
	}
	if _, err := ParsePolicy("10.42.0.0"); err == nil {
		t.Error("an address passed as a network")
	}
}

func TestANameIsCheckedByWhatItAnswers(t *testing.T) {
	port := machine(t)
	res := names{"mixed": {netip.MustParseAddr("169.254.169.254"), localhost}, "inside": {netip.MustParseAddr("10.43.0.1")}}
	deny, _ := ParsePolicy("10.43.0.0/16")
	deny.Loopback = true
	conn, err := dial(context.Background(), res, deny, "mixed", port)
	if err != nil {
		t.Fatal(err)
	}
	if got := conn.RemoteAddr().(*net.TCPAddr).IP.String(); got != "127.0.0.1" {
		t.Errorf("it dialled %s", got)
	}
	_ = conn.Close()
	if _, err := dial(context.Background(), res, deny, "inside", port); err == nil || err.(*Refusal).Reason != ReasonAddress {
		t.Errorf("a name for the cluster: %v", err)
	}
}

func strokesOf(list []stroke) string {
	var b strings.Builder
	for _, s := range list {
		d := "-"
		if s.down {
			d = "+"
		}
		fmt.Fprintf(&b, "%s%c%x ", d, s.kind, s.code)
	}
	return strings.TrimSpace(b.String())
}

func TestTheKeyboard(t *testing.T) {
	type press struct {
		key  string
		down bool
	}
	for _, c := range []struct {
		name     string
		protocol Protocol
		unicode  bool
		keys     []press
		want     string
	}{
		{"a VNC character", VNC, true, []press{{"é", true}, {"é", false}, {"€", true}}, "+ke9 -ke9 +k10020ac"},
		{"an RDP letter", RDP, true, []press{{"a", true}, {"a", false}}, "+s1e -s1e"},
		{"a capital with no Shift held", RDP, true, []press{{"A", true}, {"A", false}}, "+s2a +s1e -s2a -s1e"},
		{"a capital with Shift held", RDP, true, []press{{"Shift", true}, {"A", true}, {"A", false}, {"Shift", false}}, "+s2a +s1e -s1e -s2a"},
		{"a small letter with Shift held", RDP, true, []press{{"Shift", true}, {"a", true}}, "+s2a -s2a +s1e +s2a"},
		{"a shortcut", RDP, true, []press{{"Control", true}, {"Shift", true}, {"c", true}}, "+s1d +s2a +s2e"},
		{"a character past a US keyboard", RDP, true, []press{{"é", true}, {"é", false}}, "+ue9 -ue9"},
		{"the same on a machine without Unicode", RDP, false, []press{{"é", true}, {"é", false}}, ""},
		{"an extended key", RDP, true, []press{{"ArrowLeft", true}, {"ArrowLeft", false}}, "+s14b -s14b"},
		{"a key that never went down", RDP, true, []press{{"a", false}}, ""},
		{"a name that is no key", RDP, true, []press{{"Dead", true}, {"\x01", true}}, ""},
	} {
		k := newKeyboard(c.protocol, c.unicode)
		var got []stroke
		for _, p := range c.keys {
			s, _ := k.key(p.key, p.down)
			got = append(got, s...)
		}
		if s := strokesOf(got); s != c.want {
			t.Errorf("%s: %q, want %q", c.name, s, c.want)
		}
	}
	for r, want := range map[rune]string{'~': "+s2a +s29 -s2a -s29", '\\': "+s2b -s2b", '_': "+s2a +sc -s2a -sc", ' ': "+s39 -s39", '"': "+s2a +s28 -s2a -s28"} {
		if s, ok := newKeyboard(RDP, false).text(r); !ok || strokesOf(s) != want {
			t.Errorf("%c: %q, want %q", r, strokesOf(s), want)
		}
	}
}
