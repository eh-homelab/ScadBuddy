package desktop

import (
	"bytes"
	"context"
	"image"
	"image/jpeg"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

// These tests run the real deskview against real servers: TigerVNC's Xvnc, and FreeRDP's shadow
// server, with a network-level login, on that same X screen. They run where DESKVIEW names a
// built helper and the servers are installed (README, "Tests").

const realPassword = "Pa55 w0" // VNC reads 8 characters

func program(t *testing.T, names ...string) string {
	t.Helper()
	for _, n := range names {
		if p, err := exec.LookPath(n); err == nil {
			return p
		}
	}
	t.Skipf("%s is not installed", names[0])
	return ""
}

func run(t *testing.T, env []string, name string, args ...string) {
	t.Helper()
	cmd := exec.Command(name, args...)
	cmd.Env = append(os.Environ(), env...)
	said := &tail{limit: 4096}
	cmd.Stdout, cmd.Stderr = said, said
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		if t.Failed() {
			t.Logf("%s said:\n%s", filepath.Base(name), said)
		}
	})
}

func freePort(t *testing.T) int {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	return l.Addr().(*net.TCPAddr).Port
}

func answers(t *testing.T, port int) {
	t.Helper()
	for end := time.Now().Add(15 * time.Second); time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		if c, err := net.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port))); err == nil {
			_ = c.Close()
			return
		}
	}
	t.Fatalf("nothing answers on port %d", port)
}

// screen is an X screen with a terminal over the whole of it, and the VNC port it is served on.
func screen(t *testing.T) (display string, port int) {
	t.Helper()
	xvnc, xterm := program(t, "Xtigervnc", "Xvnc"), program(t, "xterm")
	hash := exec.Command(program(t, "tigervncpasswd", "vncpasswd"), "-f")
	hash.Stdin = strings.NewReader(realPassword + "\n")
	secret, err := hash.Output()
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "passwd")
	if err := os.WriteFile(file, secret, 0o600); err != nil {
		t.Fatal(err)
	}
	port = freePort(t)
	display = ":" + strconv.Itoa(port%50000+100)
	run(t, nil, xvnc, display, "-geometry", "1000x700", "-depth", "24", "-rfbport", strconv.Itoa(port), "-rfbauth", file, "-SecurityTypes", "VncAuth", "-localhost")
	answers(t, port)
	run(t, []string{"DISPLAY=" + display, "PS1=> "}, xterm, "-geometry", "160x55+0+0", "-bg", "white", "-e", "sh")
	return display, port
}

func realWorld(t *testing.T) *world {
	t.Helper()
	helper := os.Getenv("DESKVIEW")
	if helper == "" {
		t.Skip("DESKVIEW names no built deskview")
	}
	logs := &safeBuffer{}
	log := slog.New(slog.NewTextHandler(logs, nil))
	hub := &Hub{Helper: helper, Policy: Policy{Loopback: true}, Resolver: names{"tower": {localhost}}, Limits: Defaults, Log: log}
	srv, client := serve(t, &Server{Hub: hub, Log: log})
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := hub.Close(ctx); err != nil {
			t.Error(err)
		}
		srv.Close()
		if t.Failed() {
			t.Logf("the server said:\n%s", logs)
		}
	})
	return &world{srv, client, hub, 0, logs}
}

func (w *world) stillOf(t *testing.T, id string) image.Image {
	t.Helper()
	req, _ := http.NewRequest("GET", w.URL+"/desktops/"+id+"/still", nil)
	req.Header.Set(PrincipalHeader, "ann")
	res, err := w.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	img, err := jpeg.Decode(bytes.NewReader(data))
	if err != nil {
		t.Fatalf("the still (%d) is no JPEG: %v", res.StatusCode, err)
	}
	return img
}

// dark is how many of the picture's pixels are nearly black: the terminal's text.
func dark(img image.Image) int {
	n, b := 0, img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Min.X+b.Dx()*9/10; x++ {
			if r, g, bl, _ := img.At(x, y).RGBA(); r+g+bl < 3*0x5000 {
				n++
			}
		}
	}
	return n
}

// use types a command into the desktop's terminal, with every kind of character in it, and checks
// that the machine ran it as it was typed and that the picture shows more text than before.
func (w *world) use(t *testing.T, id string) {
	t.Helper()
	v := w.watch(t, id)
	v.frame()
	conn := w.socket(t, id)
	hear(t, conn)
	// Keys go to the window under the pointer: no window manager runs.
	say(t, conn, `{"type":"pointer","x":300,"y":300,"buttons":0}`)
	time.Sleep(500 * time.Millisecond)
	before := dark(w.stillOf(t, id))
	const typed = "aZ09 ~!@#%^&*()_+-={}|[]:;<>?,./"
	file := filepath.Join(t.TempDir(), "out")
	for _, e := range []string{
		`{"type":"text","text":"rubbish"}`,
		// Ctrl+U clears the line.
		`{"type":"key","key":"Control","down":true}`, `{"type":"key","key":"u","down":true}`, `{"type":"key","key":"u","down":false}`, `{"type":"key","key":"Control","down":false}`,
		`{"type":"text","text":"echo '` + typed + `' > ` + file + `\n"}`,
	} {
		say(t, conn, e)
	}
	got := ""
	for end := time.Now().Add(10 * time.Second); got == "" && time.Now().Before(end); time.Sleep(50 * time.Millisecond) {
		b, _ := os.ReadFile(file)
		got = string(b)
	}
	if got != typed+"\n" {
		t.Errorf("the machine got %q, want %q", got, typed)
	}
	say(t, conn, `{"type":"wheel","x":300,"y":300,"dy":2}`)
	time.Sleep(500 * time.Millisecond)
	if after := dark(w.stillOf(t, id)); after <= before {
		t.Errorf("the picture has %d dark pixels after typing, %d before", after, before)
	}
}

// unwatched changes the desktop again and again while nobody watches it: a still shows the last change.
func (w *world) unwatched(t *testing.T, id string) {
	t.Helper()
	conn := w.socket(t, id)
	hear(t, conn)
	say(t, conn, `{"type":"text","text":"clear\n"}`)
	time.Sleep(500 * time.Millisecond)
	empty := dark(w.stillOf(t, id))
	for range 5 {
		say(t, conn, `{"type":"text","text":"echo WWWWWWWWWW\n"}`)
		time.Sleep(200 * time.Millisecond)
	}
	five := dark(w.stillOf(t, id))
	time.Sleep(500 * time.Millisecond)
	if again := dark(w.stillOf(t, id)); five <= empty || five < again*99/100 {
		t.Errorf("the still has %d dark pixels, %d when cleared and %d a moment later", five, empty, again)
	}
}

func TestARealVNCServer(t *testing.T) {
	w := realWorld(t)
	_, w.port = screen(t)
	if _, got := w.open(t, "ann", map[string]any{"password": "wrong"}); got["reason"] != string(ReasonLoginFailed) {
		t.Errorf("a wrong password: %v", got)
	}
	if _, got := w.open(t, "ann", nil); got["reason"] != string(ReasonLoginNeeded) {
		t.Errorf("no password: %v", got)
	}
	status, got := w.open(t, "ann", map[string]any{"password": realPassword, "quality": "sharp"})
	if status != 201 || got["width"] != 1000.0 || got["height"] != 700.0 {
		t.Fatalf("it answered %d %v", status, got)
	}
	id := got["id"].(string)
	// The first picture is the terminal's, not a buffer that is black still.
	if n, b := dark(w.stillOf(t, id)), w.stillOf(t, id).Bounds(); n > b.Dx()*b.Dy()/2 {
		t.Errorf("the first picture has %d dark pixels of %v", n, b)
	}
	w.use(t, id)
	w.unwatched(t, id)
	// A smaller picture has the desktop's own shape.
	w.hub.Find("ann", id).SetQuality(Light)
	if b := w.stillOf(t, id).Bounds(); b.Dx()*7 != b.Dy()*10 {
		t.Errorf("the picture is %v", b)
	}
}

func TestARealRDPServer(t *testing.T) {
	w := realWorld(t)
	shadow, hash := program(t, "freerdp-shadow-cli3", "freerdp-shadow-cli"), program(t, "winpr-hash3", "winpr-hash")
	display, _ := screen(t)
	nt, err := exec.Command(hash, "-u", "ann", "-p", realPassword).Output()
	if err != nil {
		t.Fatal(err)
	}
	sam := filepath.Join(t.TempDir(), "sam")
	if err := os.WriteFile(sam, []byte("ann:::"+strings.TrimSpace(string(nt))+":::\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	w.port = freePort(t)
	run(t, []string{"DISPLAY=" + display, "HOME=" + t.TempDir()}, shadow, "/port:"+strconv.Itoa(w.port), "/sam-file:"+sam, "/sec:nla")
	answers(t, w.port)
	login := func(more map[string]any) map[string]any {
		body := map[string]any{"protocol": "rdp", "username": "ann", "password": realPassword}
		for k, v := range more {
			body[k] = v
		}
		return body
	}
	for reason, more := range map[Reason]map[string]any{
		ReasonLoginFailed: {"password": "wrong"},
		ReasonLoginNeeded: {"username": "", "password": ""},
		ReasonCertificate: {"certificate": strings.Repeat("a", 64)},
	} {
		if _, got := w.open(t, "ann", login(more)); got["reason"] != string(reason) {
			t.Errorf("want %s: %v", reason, got)
		} else if reason == ReasonCertificate && len(got["certificate"].(string)) != 64 {
			t.Errorf("no certificate in %v", got)
		}
	}
	status, got := w.open(t, "ann", login(map[string]any{"quality": "sharp"}))
	if status != 201 {
		t.Fatalf("it answered %d %v", status, got)
	}
	w.use(t, got["id"].(string))
	if status, got := w.open(t, "ann", login(map[string]any{"certificate": got["certificate"]})); status != 201 {
		t.Errorf("the certificate it showed is refused: %d %v", status, got)
	}

	// Standard RDP security shows no certificate to compare, so the login must not go out over it.
	w.port = freePort(t)
	run(t, []string{"DISPLAY=" + display, "HOME=" + t.TempDir()}, shadow, "/port:"+strconv.Itoa(w.port), "/sam-file:"+sam, "/sec:rdp", "-auth")
	answers(t, w.port)
	if status, got := w.open(t, "ann", login(nil)); got["reason"] != string(ReasonSecurity) {
		t.Errorf("with standard security it answered %d %v", status, got)
	}
}
