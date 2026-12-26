package main

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/fleet"
)

// The remote desktops (#11898, internal/fleet/desktops.go and desktop_connections.go), over a stand-in
// for a pod of the desktop service (tools/go/fleetdesktop).

const (
	desktopsPath = "/api/v1/fleet/desktops"
	remoteSecret = "correct horse hunter2"
	pictureBytes = "--frame\r\nContent-Type: image/jpeg\r\n\r\nJPEG\r\n--frame\r\n"
)

var firstCertificate = strings.Repeat("ab", 32)

// desktopPod is the stand-in: the opens it got, and what it answers.
type desktopPod struct {
	*httptest.Server
	mu     sync.Mutex
	opens  []map[string]any
	open   map[string]string // the open desktops' owners, by id
	refuse string            // the reason every open is refused with
	status int
	typed  chan string
}

func newDesktopPod(t *testing.T, files *serviceFiles) *desktopPod {
	t.Helper()
	p := &desktopPod{open: map[string]string{}, typed: make(chan string, 16)}
	mux := http.NewServeMux()
	reply := func(w http.ResponseWriter, status int, body any) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(body)
	}
	info := func(id string) map[string]any {
		return map[string]any{"id": id, "protocol": "rdp", "host": "devbox", "port": 3389, "width": 1280, "height": 800,
			"quality": "balanced", "certificate": firstCertificate, "opened_at": "2026-12-26T00:00:00Z", "viewers": 0}
	}
	mux.HandleFunc("POST /desktops", func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		defer p.mu.Unlock()
		var in map[string]any
		_ = json.NewDecoder(r.Body).Decode(&in)
		p.opens = append(p.opens, in)
		if p.refuse != "" {
			reply(w, p.status, map[string]any{"reason": p.refuse, "certificate": strings.Repeat("cd", 32)})
			return
		}
		id := fmt.Sprintf("desktop%d", len(p.opens))
		p.open[id] = r.Header.Get("X-ScadBuddy-Principal")
		reply(w, http.StatusCreated, info(id))
	})
	mux.HandleFunc("GET /desktops", func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		defer p.mu.Unlock()
		out := []any{}
		for id, owner := range p.open {
			if owner == r.Header.Get("X-ScadBuddy-Principal") {
				out = append(out, info(id))
			}
		}
		reply(w, 200, map[string]any{"desktops": out})
	})
	one := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			p.mu.Lock()
			owner, ok := p.open[r.PathValue("id")]
			p.mu.Unlock()
			if !ok || owner != r.Header.Get("X-ScadBuddy-Principal") {
				reply(w, 404, map[string]any{"reason": "unknown-desktop"})
				return
			}
			next(w, r)
		}
	}
	mux.HandleFunc("DELETE /desktops/{id}", one(func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		delete(p.open, r.PathValue("id"))
		p.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	mux.HandleFunc("GET /desktops/{id}/picture", one(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "multipart/x-mixed-replace; boundary=frame")
		_, _ = io.WriteString(w, pictureBytes)
		w.(http.Flusher).Flush()
		<-r.Context().Done()
	}))
	mux.HandleFunc("GET /desktops/{id}/still", one(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "image/jpeg")
		_, _ = io.WriteString(w, "JPEG")
	}))
	mux.HandleFunc("GET /desktops/{id}/input", one(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"type":"state","state":"open","width":1280,"height":800}`))
		for {
			_, data, err := conn.Read(r.Context())
			if err != nil {
				return
			}
			p.typed <- string(data)
			if strings.Contains(string(data), "no such key") {
				_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"type":"text-refused","missing":2}`))
			}
			if strings.Contains(string(data), "sign me off") {
				_ = conn.Write(r.Context(), websocket.MessageText, []byte(`{"type":"state","state":"ended","reason":"signed-off"}`))
				_ = conn.Close(websocket.StatusNormalClosure, "signed-off")
				return
			}
		}
	}))
	p.Server = files.serve(mux)
	return p
}

type desktops struct {
	*logins
	pod *desktopPod
}

func newDesktops(t *testing.T) *desktops {
	t.Helper()
	files := newServiceFiles(t)
	pod := newDesktopPod(t, files)
	d := &desktops{logins: newLogins(t, withDesktopURLs(pod.URL, files.dir(x509.ExtKeyUsageClientAuth))), pod: pod}
	d.storePublicURL()
	d.settingOn(fleet.DesktopsSetting)
	return d
}

func (d *desktops) as(cookie, method, path, body string) answer {
	d.t.Helper()
	return d.do(method, desktopsPath+path, body, personCookie(cookie))
}

func rdpTo(pairs ...any) string {
	return object(append([]any{"protocol", "rdp", "host", "devbox", "port", 3389, "username", "elan", "password", remoteSecret}, pairs...)...)
}

// opened opens a desktop as alice, and answers its id.
func (d *desktops) opened(pairs ...any) string {
	d.t.Helper()
	got := d.as(d.cookie, "POST", "", rdpTo(pairs...))
	if got.status != 200 {
		d.t.Fatalf("open: %d %s", got.status, got.raw)
	}
	return got.body["desktop"].(map[string]any)["id"].(string)
}

func (d *desktops) connections(cookie string) []map[string]any {
	d.t.Helper()
	got := d.as(cookie, "GET", "", "")
	expect(d.t, got.status, 200)
	var out []map[string]any
	for _, c := range got.body["connections"].([]any) {
		out = append(out, c.(map[string]any))
	}
	return out
}

func TestTheFleetsMachinesAreSavedDesktops(t *testing.T) {
	d := newDesktops(t)
	other := d.person(bob)
	expect(t, len(d.connections(other)), 0)
	all := d.connections(d.cookie)
	expect(t, len(all), 1)
	expect(t, []any{all[0]["id"], all[0]["machine_id"], all[0]["name"], all[0]["protocol"], all[0]["host"], all[0]["port"]},
		[]any{nil, machineID, "devbox", "rdp", "devbox", 3389.0})

	// The address that the machine reports takes the hostname's place.
	reported := func(address string) answer {
		return d.do("PUT", rotatorBase+"/machines/"+machineID, object("hostname", "devbox", "os", "linux", "os_user", "elan",
			"service_version", "0.1.0", "address", address), bearer(d.token))
	}
	expect(t, reported("10.0.0.7").status, 200)
	expect(t, reported("not an address").status, 422)
	expect(t, d.do("PUT", rotatorBase+"/machines/"+machineID, machineBody(), bearer(d.token)).status, 200)
	expect(t, d.connections(d.cookie)[0]["host"], "10.0.0.7")

	// An open keeps who signs in there, and the connection still follows the machine's address.
	d.opened("host", "10.0.0.7", "save", map[string]any{"machine_id": machineID})
	d.opened("host", "10.0.0.7", "save", map[string]any{"machine_id": machineID})
	expect(t, reported("10.0.0.8").status, 200)
	all = d.connections(d.cookie)
	expect(t, len(all), 1)
	expect(t, []any{all[0]["name"], all[0]["host"], all[0]["username"], all[0]["uses"], all[0]["certificate"]},
		[]any{"devbox", "10.0.0.8", "elan", 2.0, firstCertificate})

	// An edit is the person's; a delete goes back to the machine's own.
	id := all[0]["id"].(string)
	edit := object("name", "Big box", "protocol", "vnc", "host", "box.example", "port", 5901)
	expect(t, d.as(other, "PUT", "/connections/"+id, edit).body["reason"], "unknown-connection")
	put := d.as(d.cookie, "PUT", "/connections/"+id, edit)
	expect(t, []any{put.status, put.body["name"], put.body["host"], put.body["certificate"], put.body["uses"]},
		[]any{200, "Big box", "box.example", "", 2.0})
	expect(t, d.as(other, "DELETE", "/connections/"+id, "").body["reason"], "unknown-connection")
	expect(t, d.as(d.cookie, "DELETE", "/connections/"+id, "").status, 200)
	all = d.connections(d.cookie)
	expect(t, []any{len(all), all[0]["name"], all[0]["host"], all[0]["username"]}, []any{1, "devbox", "10.0.0.8", ""})

	// Another person's machine is not theirs to save, unless the setting shares every machine.
	theirs := object("name", "x", "protocol", "rdp", "host", "x", "port", 3389, "machine_id", machineID)
	expect(t, d.as(other, "POST", "/connections", theirs).body["reason"], "unknown-machine")
	d.settingOn(fleet.TmuxAnyPersonSetting)
	expect(t, len(d.connections(other)), 1)
	made := d.as(other, "POST", "/connections", theirs)
	expect(t, made.status, 200)
	// Shared no more, what they kept of it saves nothing new.
	d.sql(`DELETE FROM settings WHERE name = $1`, fleet.TmuxAnyPersonSetting)
	expect(t, d.as(other, "POST", "", rdpTo("save", map[string]any{"id": made.body["id"]})).body["reason"], "unknown-machine")
}

func TestATypedHostIsKeptAsAConnection(t *testing.T) {
	d := newDesktops(t)
	body := func(name string) string {
		return object("name", name, "protocol", "vnc", "host", "tv.lan", "port", 5900)
	}
	made := d.as(d.cookie, "POST", "/connections", body("TV"))
	expect(t, []any{made.status, made.body["name"], made.body["uses"], made.body["machine_id"]}, []any{200, "TV", 0.0, nil})
	expect(t, d.as(d.cookie, "POST", "/connections", body("tv")).body["reason"], "connection-name")
	expect(t, d.as(d.person(bob), "POST", "/connections", body("TV")).status, 200)

	// A taken name is refused before anything opens.
	taken := d.as(d.cookie, "POST", "", rdpTo("save", map[string]any{"name": "tv"}))
	expect(t, []any{taken.status, taken.body["reason"], len(d.pod.opens)}, []any{409, "connection-name", 0})
	got := d.as(d.cookie, "POST", "", rdpTo("host", "tv.lan", "save", map[string]any{"id": made.body["id"]}))
	kept := got.body["connection"].(map[string]any)
	expect(t, []any{kept["id"], kept["name"], kept["protocol"], kept["username"], kept["uses"]}, []any{made.body["id"], "TV", "rdp", "elan", 1.0})
	expect(t, d.connections(d.cookie)[0]["name"], "TV")
	// The same place under the same name again is that connection.
	again := d.as(d.cookie, "POST", "", rdpTo("host", "TV.lan", "username", "sam", "save", map[string]any{"name": "tv"}))
	kept, _ = again.body["connection"].(map[string]any)
	expect(t, []any{again.status, kept["id"], kept["name"], kept["username"], kept["uses"], len(d.connections(d.cookie))}, []any{got.status, made.body["id"], "TV", "sam", 2.0, 2})
	// The next open to that place carries the certificate it had, with nothing saved.
	d.opened("host", "TV.lan")
	expect(t, []any{d.pod.opens[0]["certificate"], d.pod.opens[1]["certificate"]}, []any{"", firstCertificate})
	expect(t, d.as(d.cookie, "POST", "", rdpTo("save", map[string]any{"id": "7f8b3a52-0000-4000-8000-000000000000"})).body["reason"], "unknown-connection")
}

func TestNoPasswordIsKept(t *testing.T) {
	d := newDesktops(t)
	id := d.opened("save", map[string]any{"name": "Box"})
	expect(t, d.pod.opens[0]["password"], remoteSecret)
	d.pod.refuse, d.pod.status = "login-failed", 502
	refused := d.as(d.cookie, "POST", "", rdpTo())
	expect(t, []any{refused.status, refused.body["reason"]}, []any{502, "login-failed"})
	bad := d.as(d.cookie, "POST", "", rdpTo("password", remoteSecret+"\n"))
	expect(t, []any{bad.status, strings.Contains(bad.raw+refused.raw, "hunter2")}, []any{422, false})
	expect(t, d.as(d.cookie, "DELETE", "/"+id, "").status, 200)
	for _, table := range []string{"ai_audit", "events", "fleet_desktop_connections"} {
		expect(t, d.count(`SELECT count(*) FROM `+table+` t WHERE t::text LIKE '%hunter2%'`), 0)
	}
	expect(t, strings.Join(d.rows(`SELECT action || ' ' || COALESCE(detail::jsonb->>'result', '') FROM ai_audit
		WHERE action LIKE 'fleet.desktop-%' ORDER BY action, 1`), ","),
		"fleet.desktop-close ,fleet.desktop-open ,fleet.desktop-open ,fleet.desktop-refused login-failed")
	expect(t, strings.Join(d.rows(`SELECT payload->>'action' FROM events WHERE kind = $1 ORDER BY seq`, fleet.DesktopEvent), ","), "saved,opened,closed")
}

func TestADesktopIsItsPersonsAlone(t *testing.T) {
	d := newDesktops(t)
	id, other := d.opened(), d.person(bob)
	mine := d.as(d.cookie, "GET", "", "")
	expect(t, []any{mine.body["enabled"], mine.body["available"], mine.body["complete"]}, []any{true, true, true})
	expect(t, mine.body["desktops"].([]any)[0].(map[string]any)["id"], id)
	expect(t, len(d.as(other, "GET", "", "").body["desktops"].([]any)), 0)
	for _, path := range []string{"/still", "/picture"} {
		expect(t, d.as(other, "GET", "/"+id+path, "").body["reason"], "unknown-desktop")
	}
	expect(t, d.as(other, "DELETE", "/"+id, "").body["reason"], "unknown-desktop")
	for _, wrong := range []string{"desktop1", "7-desktop1", "0-..x.....", "0-desktop9"} {
		expect(t, d.as(d.cookie, "GET", "/"+wrong+"/still", "").status, 404)
	}
	// An <img> sends the cookie and no header of the page's.
	still := d.do("GET", desktopsPath+"/"+id+"/still", "", func(r *http.Request) {
		r.Header.Del("Authorization")
		r.Header.Set("Cookie", d.cookie)
	})
	expect(t, []any{still.status, still.raw, still.header.Get("Cache-Control")}, []any{200, "JPEG", "no-store"})
	// A token or a service is no person signed in themselves.
	expect(t, d.do("GET", desktopsPath, "", bearer(d.token)).status == 200, false)
	expect(t, d.do("GET", desktopsPath, "").status == 200, false)
}

func TestTheDesktopsSettingGatesThem(t *testing.T) {
	t.Cleanup(fleet.SetTerminalRecheck(30 * time.Millisecond))
	d := newDesktops(t)
	id := d.opened()
	picture := d.picture(id)
	conn := d.dialInput(d.cookie, ownOrigin, id)
	readFrame(t, conn)
	d.sql(`DELETE FROM settings WHERE name = $1`, fleet.DesktopsSetting)
	// What is open ends within a check.
	if _, err := io.ReadAll(picture.Body); err == nil {
		t.Log("the picture ended cleanly")
	}
	_, last := readFrame(t, conn)
	expect(t, string(last), `{"type":"state","state":"ended","reason":"desktops-off"}`)
	expect(t, d.as(d.cookie, "POST", "", rdpTo()).body["reason"], "desktops-off")
	expect(t, d.as(d.cookie, "GET", "/"+id+"/still", "").body["reason"], "desktops-off")
	off := d.as(d.cookie, "GET", "", "")
	expect(t, []any{off.body["enabled"], len(off.body["desktops"].([]any)), len(off.body["connections"].([]any))}, []any{false, 0, 1})
	expect(t, d.as(d.cookie, "DELETE", "/"+id, "").status, 200)
}

func (d *desktops) picture(id string) *http.Response {
	d.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	d.t.Cleanup(cancel)
	req, _ := http.NewRequestWithContext(ctx, "GET", d.url+desktopsPath+"/"+id+"/picture", nil)
	req.Header.Set("Cookie", d.cookie)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		d.t.Fatal(err)
	}
	d.t.Cleanup(func() { _ = res.Body.Close() })
	expect(d.t, []any{res.StatusCode, res.Header.Get("Content-Type"), res.Header.Get("X-Accel-Buffering")},
		[]any{200, "multipart/x-mixed-replace; boundary=frame", "no"})
	// The frame comes while the stream goes on.
	first := make([]byte, len(pictureBytes))
	if _, err := io.ReadFull(res.Body, first); err != nil || string(first) != pictureBytes {
		d.t.Fatalf("the picture: %q %v", first, err)
	}
	return res
}

func (d *desktops) dialInput(cookie, origin, id string) *websocket.Conn {
	d.t.Helper()
	conn, _, err := d.dialTerminal(cookie, origin, desktopsPath+"/"+id+"/input")
	if err != nil {
		d.t.Fatal(err)
	}
	return conn
}

func TestADesktopTakesInputFromThePage(t *testing.T) {
	t.Cleanup(fleet.SetTerminalRecheck(30 * time.Millisecond))
	d := newDesktops(t)
	id := d.opened()
	d.refusedTerminalPath("another site", d.cookie, "https://evil.example", desktopsPath+"/"+id+"/input")
	d.refusedTerminalPath("no one", "", ownOrigin, desktopsPath+"/"+id+"/input")
	conn := d.dialInput(d.cookie, ownOrigin, id)
	_, first := readFrame(t, conn)
	expect(t, string(first), `{"type":"state","state":"open","width":1280,"height":800}`)
	for _, event := range []string{`{"type":"text","text":"héllo"}`, `{"type":"text","text":"sign me off"}`} {
		if err := conn.Write(waitCtx(t), websocket.MessageText, []byte(event)); err != nil {
			t.Fatal(err)
		}
		expect(t, <-d.pod.typed, event)
	}
	_, last := readFrame(t, conn)
	expect(t, string(last), `{"type":"state","state":"ended","reason":"signed-off"}`)

	_, gone := readFrame(t, d.dialInput(d.cookie, ownOrigin, "0-desktop9"))
	expect(t, string(gone), `{"type":"state","state":"ended","reason":"unknown-desktop"}`)

	// A session that is signed out loses its desktops' sockets and pictures.
	conn, picture := d.dialInput(d.cookie, ownOrigin, id), d.picture(id)
	readFrame(t, conn)
	d.sql(`UPDATE auth_sessions SET revoked_at = now()`)
	_, last = readFrame(t, conn)
	expect(t, string(last), `{"type":"state","state":"ended","reason":"signed-out"}`)
	_, _ = io.ReadAll(picture.Body)
}

func TestAnOpenTriesThePodsInTurn(t *testing.T) {
	files := newServiceFiles(t)
	full, free := newDesktopPod(t, files), newDesktopPod(t, files)
	full.refuse, full.status = "too-many-desktops", 503
	l := newLogins(t, withDesktopURLs(strings.Join([]string{full.URL, "https://127.0.0.1:1", " ", "http://x", free.URL + "/"}, ","),
		files.dir(x509.ExtKeyUsageClientAuth)))
	d := &desktops{logins: l, pod: free}
	d.settingOn(fleet.DesktopsSetting)
	for range 6 {
		if id := d.opened(); !strings.HasPrefix(id, "2-") {
			t.Fatalf("the desktop %s is on another pod", id)
		}
	}
	list := d.as(d.cookie, "GET", "", "")
	expect(t, []any{len(list.body["desktops"].([]any)), list.body["complete"]}, []any{6, false})
	// A refusal that is the machine's own is not tried again on another pod.
	free.refuse, free.status, full.refuse, full.status = "certificate-changed", 502, "certificate-changed", 502
	before := len(free.opens) + len(full.opens)
	got := d.as(d.cookie, "POST", "", rdpTo())
	expect(t, []any{got.status, got.body["reason"], got.body["certificate"], len(free.opens) + len(full.opens) - before},
		[]any{502, "certificate-changed", strings.Repeat("cd", 32), 1})
}

func TestWithNoDesktopServiceTheRoutesSaySo(t *testing.T) {
	l := newLogins(t)
	l.settingOn(fleet.DesktopsSetting)
	d := &desktops{logins: l}
	expect(t, d.as(d.cookie, "GET", "", "").body["available"], false)
	got := d.as(d.cookie, "POST", "", rdpTo())
	expect(t, []any{got.status, got.body["reason"]}, []any{503, "desktops-unset"})
}

func TestADesktopsRequestIsChecked(t *testing.T) {
	d := newDesktops(t)
	for name, pairs := range map[string][]any{
		"a protocol":      {"protocol", "ssh"},
		"no host":         {"host", ""},
		"a URL for one":   {"host", "http://x/"},
		"port 0":          {"port", 0},
		"port 70000":      {"port", 70000},
		"a user's code":   {"username", "a\x1b"},
		"a certificate":   {"certificate", "abc"},
		"a tiny screen":   {"width", 10},
		"a quality":       {"quality", "best"},
		"a nameless save": {"save", map[string]any{}},
		"an extra field":  {"owner", "bob"},
	} {
		if got := d.as(d.cookie, "POST", "", rdpTo(pairs...)); got.status != 422 {
			t.Errorf("%s: %d %s", name, got.status, got.raw)
		}
	}
	expect(t, len(d.pod.opens), 0)
	d.sql(`INSERT INTO fleet_desktop_connections (id, owner, name, protocol, host, port)
		SELECT gen_random_uuid(), $1, 'many ' || n, 'rdp', 'x', 3389 FROM generate_series(1, 200) n`, alice)
	expect(t, d.as(d.cookie, "POST", "/connections", object("name", "one more", "protocol", "rdp", "host", "x", "port", 1)).body["reason"], "too-many-connections")
}
