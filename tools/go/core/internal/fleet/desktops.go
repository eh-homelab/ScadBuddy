package fleet

// Remote desktops (#11898): a person types a host and a port, or picks a saved connection, and sees
// that machine's desktop over RDP or VNC. The desktop service (tools/go/fleetdesktop) holds the
// connection and answers the picture as MJPEG; core says who may use it, keeps the saved
// connections (desktop_connections.go) and passes the picture and the person's input on.
//
// The setting DesktopsSetting gates every route that reaches the service: it opens a connection from
// inside the cluster to any address a person types. A password goes from the open's body to the
// service and nowhere else: no log, audit row, event, error or saved connection holds it.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"math/rand/v2"
	"mime"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/auth"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/bus"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/crud"
	"github.com/eh-homelab/ScadBuddy/tools/go/core/internal/httpx"
	"github.com/eh-homelab/ScadBuddy/tools/go/telemetry"
)

const (
	// DesktopsSetting: a person may open remote desktops. No row, or any value but true, is off.
	DesktopsSetting = "fleet_desktops"
	// DesktopsVariable names the desktop service's pods: a comma list of base URLs, one per pod, always
	// in the same order.
	DesktopsVariable = "SCADBUDDY_FLEET_DESKTOP_URL"
	// DesktopEvent is the bus event of a desktop or a saved connection, with its action: opened, closed,
	// saved or deleted.
	DesktopEvent = "fleet.desktop"

	desktopOwnerHeader = "X-ScadBuddy-Principal" // the service's PrincipalHeader
	desktopBodyMax     = 16 << 10
	desktopAnswerMax   = 1 << 20
	desktopEventMax    = 256 << 10 // the service's own bound is smaller
	desktopConnect     = 3 * time.Second
	// desktopOpening is longer than the service takes to give up on an open.
	desktopOpening = 60 * time.Second
	// desktopIdle ends a picture with no byte from the service; the service repeats a frame sooner.
	desktopIdle = 60 * time.Second
)

var (
	desktopID          = regexp.MustCompile(`^([0-9]{1,2})-([0-9a-zA-Z_-]{8,64})$`)
	desktopHost        = regexp.MustCompile(`^(?i:[a-z0-9_]([a-z0-9_.-]{0,251}[a-z0-9_])?|[0-9a-f:.]{2,45})$`)
	desktopCertificate = regexp.MustCompile(`^([0-9a-f]{64})?$`)
	desktopReason      = regexp.MustCompile(`^[a-z][a-z-]{0,39}$`)
	desktopText        = regexp.MustCompile(`^[^\x00-\x1f\x7f]*$`)
)

// Desktops serves the remote desktops.
type Desktops struct {
	Pool *pgxpool.Pool
	// Pods are the desktop service's pods. With none the routes answer 503 desktops-unset.
	Pods []*url.URL
	// Terminals gives the check that a caller is still signed in, the sockets' own origins and the end
	// of the process.
	Terminals *Terminals
}

// DesktopPods reads DesktopsVariable. A URL that is not a plain http(s) base is left out, so that a bad
// one gets no password.
func DesktopPods(value string) []*url.URL {
	var out []*url.URL
	for raw := range strings.SplitSeq(value, ",") {
		raw = strings.TrimRight(strings.TrimSpace(raw), "/")
		if raw == "" {
			continue
		}
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			slog.Warn("a URL in " + DesktopsVariable + " is not an http(s) base URL; it is left out")
			continue
		}
		out = append(out, u)
	}
	return out
}

// desktopClient follows no redirect, which could carry a password elsewhere, and uses no proxy.
var desktopClient = &http.Client{
	Transport: &http.Transport{
		DialContext:           (&net.Dialer{Timeout: desktopConnect}).DialContext,
		ResponseHeaderTimeout: desktopOpening,
		MaxIdleConnsPerHost:   4,
		IdleConnTimeout:       90 * time.Second,
		DisableCompression:    true,
	},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// Public are the routes. As a shell's, they take only a person signed in themselves. A picture is an
// <img> and the input a WebSocket, which send no header of the page's: they are Scriptless, and the
// socket opens only from ScadBuddy's own origins.
func (d *Desktops) Public() []auth.Public {
	const all = "/api/v1/fleet/desktops"
	route := func(method, path string, handler http.Handler, scriptless bool) auth.Public {
		return auth.Public{Pattern: method + " " + path, Handler: handler,
			Route: auth.Route{Class: "person", Template: path, Scriptless: scriptless}}
	}
	return []auth.Public{
		route("GET", all, crud.Serve(d.list, 0), false),
		route("POST", all, crud.Serve(d.open, desktopBodyMax), false),
		route("POST", all+"/connections", crud.Serve(d.create, desktopBodyMax), false),
		route("PUT", all+"/connections/{connection_id}", crud.Serve(d.update, desktopBodyMax), false),
		route("DELETE", all+"/connections/{connection_id}", crud.Serve(d.remove, 0), false),
		route("DELETE", all+"/{desktop_id}", crud.Serve(d.end, 0), false),
		route("GET", all+"/{desktop_id}/picture", http.HandlerFunc(d.picture), true),
		route("GET", all+"/{desktop_id}/still", http.HandlerFunc(d.still), true),
		route("GET", all+"/{desktop_id}/input", http.HandlerFunc(d.input), true),
	}
}

// openDesktop is a desktop the service holds. Its id names the pod too: <pod>-<the service's id>.
type openDesktop struct {
	ID          string `json:"id"`
	Protocol    string `json:"protocol"`
	Host        string `json:"host"`
	Port        int    `json:"port"`
	Width       int    `json:"width"`
	Height      int    `json:"height"`
	Quality     string `json:"quality"`
	Certificate string `json:"certificate"`
	OpenedAt    string `json:"opened_at"`
	Viewers     int    `json:"viewers"`
}

func unknownDesktop() error {
	return httpx.WithReason(http.StatusNotFound, "no open desktop of yours has that id", "unknown-desktop")
}

func desktopsUnset() error {
	return httpx.WithReason(http.StatusServiceUnavailable, "no desktop service is set up: "+DesktopsVariable+" names none", "desktops-unset")
}

func desktopsUnreachable() error {
	return httpx.WithReason(http.StatusBadGateway, "the desktop service did not answer", "desktops-unreachable")
}

// mayUse is nil while the setting is on.
func (d *Desktops) mayUse(ctx context.Context, q rowQuerier) error {
	on, err := SettingOn(ctx, q, DesktopsSetting)
	if err != nil {
		return err
	}
	if !on {
		return httpx.WithReason(http.StatusConflict, "the setting "+DesktopsSetting+" is off", "desktops-off")
	}
	return nil
}

// ask sends a request to a pod, as owner.
func (d *Desktops) ask(ctx context.Context, pod int, owner, method, path string, body []byte) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, d.Pods[pod].JoinPath(path).String(), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set(desktopOwnerHeader, owner)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	return desktopClient.Do(req)
}

// openOnes are the owner's open desktops on every pod that answers. all is false when a pod did not.
func (d *Desktops) openOnes(ctx context.Context, owner string) (out []openDesktop, all bool) {
	ctx, cancel := context.WithTimeout(ctx, desktopConnect)
	defer cancel()
	found := make([][]openDesktop, len(d.Pods))
	answered := make([]bool, len(d.Pods))
	var wg sync.WaitGroup
	for pod := range d.Pods {
		wg.Go(func() {
			res, err := d.ask(ctx, pod, owner, http.MethodGet, "/desktops", nil)
			if err != nil {
				return
			}
			defer res.Body.Close()
			var in struct {
				Desktops []openDesktop `json:"desktops"`
			}
			if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, desktopAnswerMax)).Decode(&in) != nil {
				return
			}
			for i := range in.Desktops {
				in.Desktops[i].ID = strconv.Itoa(pod) + "-" + in.Desktops[i].ID
			}
			found[pod], answered[pod] = in.Desktops, true
		})
	}
	wg.Wait()
	out, all = []openDesktop{}, true
	for pod := range d.Pods {
		out, all = append(out, found[pod]...), all && answered[pod]
	}
	return out, all
}

// list is what the page shows: whether the setting is on and the service set up, the person's
// connections with their fleet machines, and their open desktops.
func (d *Desktops) list(r *http.Request) (any, error) {
	ctx := r.Context()
	owner, err := person(ctx)
	if err != nil {
		return nil, err
	}
	if err := desktopsMigrated(ctx, d.Pool); err != nil {
		return nil, err
	}
	on, err := SettingOn(ctx, d.Pool, DesktopsSetting)
	if err != nil {
		return nil, err
	}
	connections, err := d.connections(ctx, d.Pool, owner)
	if err != nil {
		return nil, err
	}
	desktops, all := []openDesktop{}, true
	if on && len(d.Pods) > 0 {
		desktops, all = d.openOnes(ctx, owner)
	}
	return map[string]any{"enabled": on, "available": len(d.Pods) > 0, "complete": all,
		"connections": connections, "desktops": desktops}, nil
}

// opened is the service's answer to an open.
type opened struct {
	openDesktop
	Reason string `json:"reason"`
}

// open connects to {protocol, host, port, username, domain, password} for a screen of {width,
// height}. {certificate} is the one the person accepted; with none, a saved connection's to the same
// place counts. {save} keeps the connection once it is open. The answer is the desktop and the saved
// connection, or a problem whose reason says why it did not open.
func (d *Desktops) open(r *http.Request) (any, error) {
	ctx := r.Context()
	owner, err := person(ctx)
	if err != nil {
		return nil, err
	}
	b, err := crud.ReadBody(r, "protocol", "host", "port", "username", "domain", "password", "certificate",
		"width", "height", "quality", "save")
	if err != nil {
		return nil, err
	}
	c := readConnection(b)
	password := b.TextOr("password", "", 0, 1024)
	width, height := b.IntOr("width", 1280, 200, 8192), b.IntOr("height", 800, 200, 8192)
	quality := b.ChoiceOr("quality", "balanced", "sharp", "balanced", "light")
	var save *connection
	if n := b.Object("save", "id", "machine_id", "name"); n != nil {
		save = readSave(&n.Body)
		n.Done()
	}
	if !desktopText.MatchString(password) {
		// The message holds no part of the password.
		b.Fail([]string{"password"}, "a password has no control characters")
	}
	if err := b.Err(); err != nil {
		return nil, err
	}
	if err := desktopsMigrated(ctx, d.Pool); err != nil {
		return nil, err
	}
	if err := d.mayUse(ctx, d.Pool); err != nil {
		return nil, err
	}
	if len(d.Pods) == 0 {
		return nil, desktopsUnset()
	}
	if save != nil {
		save.Protocol, save.Host, save.Port, save.Username, save.Domain = c.Protocol, c.Host, c.Port, c.Username, c.Domain
		if err := d.maySave(ctx, owner, save); err != nil {
			return nil, err
		}
	}
	if c.Certificate == "" {
		if c.Certificate, err = d.knownCertificate(ctx, owner, c); err != nil {
			return nil, err
		}
	}
	body, err := json.Marshal(map[string]any{"protocol": c.Protocol, "host": c.Host, "port": c.Port, "username": c.Username,
		"domain": c.Domain, "password": password, "certificate": c.Certificate, "width": width, "height": height, "quality": quality})
	if err != nil {
		return nil, err
	}
	// Recorded before the attempt too: whatever comes of it, the service reached for that address.
	fields := map[string]any{"protocol": c.Protocol, "host": c.Host, "port": c.Port, "username": c.Username}
	if err := d.audited(ctx, owner, "fleet.desktop-open", fields); err != nil {
		return nil, err
	}
	got, err := d.start(ctx, owner, body)
	if err != nil {
		var p *httpx.Problem
		if errors.As(err, &p) {
			fields["result"] = reasonOf(ctx, err)
			if err := d.audited(ctx, owner, "fleet.desktop-refused", fields); err != nil {
				return nil, err
			}
		}
		return nil, err
	}
	out := map[string]any{"desktop": got, "connection": nil}
	name := net.JoinHostPort(c.Host, strconv.FormatInt(c.Port, 10))
	if save != nil {
		save.Certificate = got.Certificate
		saved, err := d.used(ctx, owner, save)
		if err != nil {
			// The desktop is open: the person gets it, with nothing saved.
			slog.WarnContext(ctx, "a desktop's connection was not saved", "error", err.Error())
		} else {
			out["connection"], name = saved, saved.Name
		}
	}
	d.told(ctx, "opened", httpx.Field{Key: "desktop_id", Value: got.ID}, httpx.Field{Key: "name", Value: name})
	return out, nil
}

// start opens the desktop on a pod: any of them first, and the next one when that one is full, going
// away or not there.
func (d *Desktops) start(ctx context.Context, owner string, body []byte) (openDesktop, error) {
	ctx, cancel := context.WithTimeout(ctx, desktopOpening)
	defer cancel()
	first := rand.IntN(len(d.Pods))
	var last error
	for i := range d.Pods {
		pod := (first + i) % len(d.Pods)
		res, err := d.ask(ctx, pod, owner, http.MethodPost, "/desktops", body)
		if err != nil {
			if ctx.Err() != nil {
				return openDesktop{}, httpx.WithReason(http.StatusGatewayTimeout, "the desktop did not open in time", "no-answer")
			}
			slog.WarnContext(ctx, "a pod of the desktop service did not answer", "pod", pod)
			if last == nil {
				last = desktopsUnreachable()
			}
			var op *net.OpError
			if errors.As(err, &op) && op.Op == "dial" {
				continue
			}
			// It may have opened it: a second open could take the first one's place on the machine.
			return openDesktop{}, desktopsUnreachable()
		}
		var in opened
		err = json.NewDecoder(io.LimitReader(res.Body, desktopAnswerMax)).Decode(&in)
		_ = res.Body.Close()
		if err != nil {
			return openDesktop{}, desktopsUnreachable()
		}
		if res.StatusCode == http.StatusCreated {
			in.ID = strconv.Itoa(pod) + "-" + in.ID
			return in.openDesktop, nil
		}
		if !desktopReason.MatchString(in.Reason) {
			in.Reason = "failed"
		}
		status := res.StatusCode
		if status < 400 || status == http.StatusInternalServerError {
			status = http.StatusBadGateway
		}
		p := httpx.WithReason(status, "the desktop did not open: "+in.Reason, in.Reason)
		if in.Certificate != "" {
			p.Extensions = append(p.Extensions, httpx.Field{Key: "certificate", Value: in.Certificate})
		}
		last = p
		if res.StatusCode != http.StatusServiceUnavailable {
			break
		}
	}
	return openDesktop{}, last
}

// audited writes an audit row of its own.
func (d *Desktops) audited(ctx context.Context, owner, action string, fields map[string]any) error {
	return pgx.BeginFunc(ctx, d.Pool, func(tx pgx.Tx) error { return auditShell(ctx, tx, owner, action, fields, nil) })
}

func (d *Desktops) told(ctx context.Context, action string, more ...httpx.Field) {
	bus.Publish(ctx, d.Pool, DesktopEvent, append([]httpx.Field{{Key: "action", Value: action}}, more...)...)
}

// place is the request's desktop: its pod and the service's id.
func (d *Desktops) place(r *http.Request) (pod int, id string, err error) {
	return d.placeOf(r.PathValue("desktop_id"))
}

func (d *Desktops) placeOf(whole string) (pod int, id string, err error) {
	m := desktopID.FindStringSubmatch(whole)
	if m == nil {
		return 0, "", unknownDesktop()
	}
	if pod, err = strconv.Atoi(m[1]); err != nil || pod >= len(d.Pods) {
		return 0, "", unknownDesktop()
	}
	return pod, m[2], nil
}

// end closes a desktop. It works with the setting off: turning it off leaves none that its person
// cannot close.
func (d *Desktops) end(r *http.Request) (any, error) {
	ctx := r.Context()
	owner, err := person(ctx)
	if err != nil {
		return nil, err
	}
	pod, id, err := d.place(r)
	if err != nil {
		return nil, err
	}
	res, err := d.ask(ctx, pod, owner, http.MethodDelete, "/desktops/"+id, nil)
	if err != nil {
		return nil, desktopsUnreachable()
	}
	_ = res.Body.Close()
	switch res.StatusCode {
	case http.StatusNoContent:
	case http.StatusNotFound:
		return nil, unknownDesktop()
	default:
		return nil, desktopsUnreachable()
	}
	whole := r.PathValue("desktop_id")
	if err := d.audited(ctx, owner, "fleet.desktop-close", map[string]any{"desktop_id": whole}); err != nil {
		return nil, err
	}
	d.told(ctx, "closed", httpx.Field{Key: "desktop_id", Value: whole})
	return map[string]any{"closed": whole}, nil
}

// viewer is a request that watches or uses a desktop, checked again for as long as it lasts.
type viewer struct {
	opening
	pod int
	id  string
}

func (d *Desktops) viewer(r *http.Request) (viewer, error) {
	owner, err := person(r.Context())
	if err != nil {
		return viewer{}, err
	}
	v := viewer{opening: opening{principal: owner, caller: auth.CallerOf(r.Context())}}
	if v.pod, v.id, err = d.place(r); err != nil {
		return v, err
	}
	if v.caller.SessionKind == auth.SessionFrontDoor {
		v.assertion = r.Header.Get(auth.FrontDoorHeader)
	}
	return v, d.mayUse(r.Context(), d.Pool)
}

// watch checks every terminalRecheck that v's caller is still signed in and the setting on. It
// answers why it no longer is, or "restarting" when the process ends, or "" when ctx does.
func (d *Desktops) watch(ctx context.Context, v viewer) string {
	tick := time.NewTicker(recheckPeriod())
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ""
		case <-d.Terminals.base.Done():
			return "restarting"
		case <-tick.C:
		}
		err := pgx.BeginTxFunc(ctx, d.Pool, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
			if err := d.Terminals.callerLive(ctx, tx, v.opening); err != nil {
				return err
			}
			return d.mayUse(ctx, tx)
		})
		if err != nil && ctx.Err() == nil {
			return reasonOf(ctx, err)
		}
	}
}

// picture passes the desktop's MJPEG stream on, until either side ends or watch says so.
func (d *Desktops) picture(w http.ResponseWriter, r *http.Request) {
	v, err := d.viewer(r)
	if err != nil {
		writeProblem(w, r, err)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	res, err := d.ask(ctx, v.pod, v.principal, http.MethodGet, "/desktops/"+v.id+"/picture", nil)
	if err != nil {
		writeProblem(w, r, desktopsUnreachable())
		return
	}
	defer res.Body.Close()
	media, params, _ := mime.ParseMediaType(res.Header.Get("Content-Type"))
	if res.StatusCode != http.StatusOK || media != "multipart/x-mixed-replace" || params["boundary"] == "" {
		writeProblem(w, r, pictureProblem(res.StatusCode))
		return
	}
	pictureHeaders(w, res.Header.Get("Content-Type"))
	w.WriteHeader(http.StatusOK)
	telemetry.Streaming(ctx)
	go func() {
		d.watch(ctx, v)
		cancel()
	}()
	quiet := time.AfterFunc(desktopIdle, cancel)
	defer quiet.Stop()
	rc := http.NewResponseController(w)
	buf := make([]byte, 64<<10)
	for {
		n, err := res.Body.Read(buf)
		if n > 0 {
			quiet.Reset(desktopIdle)
			_ = rc.SetWriteDeadline(time.Now().Add(desktopIdle))
			if _, err := w.Write(buf[:n]); err != nil || rc.Flush() != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func pictureProblem(status int) error {
	if status == http.StatusNotFound {
		return unknownDesktop()
	}
	return desktopsUnreachable()
}

func pictureHeaders(w http.ResponseWriter, kind string) {
	h := w.Header()
	h.Set("Content-Type", kind)
	h.Set("Cache-Control", "no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("X-Accel-Buffering", "no")
}

// still is the desktop as it is now, one JPEG.
func (d *Desktops) still(w http.ResponseWriter, r *http.Request) {
	v, err := d.viewer(r)
	if err != nil {
		writeProblem(w, r, err)
		return
	}
	jpeg, err := d.frame(r.Context(), v.pod, v.principal, v.id)
	if err != nil {
		writeProblem(w, r, err)
		return
	}
	pictureHeaders(w, "image/jpeg")
	w.Header().Set("Content-Length", strconv.Itoa(len(jpeg)))
	_, _ = w.Write(jpeg)
}

// frame is one JPEG of the desktop id on pod.
func (d *Desktops) frame(ctx context.Context, pod int, owner, id string) ([]byte, error) {
	res, err := d.ask(ctx, pod, owner, http.MethodGet, "/desktops/"+id+"/still", nil)
	if err != nil {
		return nil, desktopsUnreachable()
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK || res.Header.Get("Content-Type") != "image/jpeg" {
		return nil, pictureProblem(res.StatusCode)
	}
	jpeg, err := io.ReadAll(io.LimitReader(res.Body, 32<<20))
	if err != nil {
		return nil, desktopsUnreachable()
	}
	return jpeg, nil
}

// dialInput is the service's own input socket of a desktop.
func (d *Desktops) dialInput(ctx context.Context, pod int, owner, id string) (*websocket.Conn, error) {
	target := *d.Pods[pod].JoinPath("/desktops/" + id + "/input")
	target.Scheme = map[string]string{"http": "ws", "https": "wss"}[target.Scheme]
	ctx, cancel := context.WithTimeout(ctx, desktopConnect)
	defer cancel()
	conn, res, err := websocket.Dial(ctx, target.String(), &websocket.DialOptions{HTTPClient: desktopClient,
		HTTPHeader: http.Header{desktopOwnerHeader: {owner}}})
	if err != nil {
		if res != nil && res.StatusCode == http.StatusNotFound {
			return nil, unknownDesktop()
		}
		return nil, desktopsUnreachable()
	}
	conn.SetReadLimit(desktopAnswerMax)
	return conn, nil
}

// input joins the page's socket to the desktop's: the page's events in, the desktop's states out. A
// refusal after the upgrade is a state ended with its reason, since a page cannot read a refused
// upgrade's status.
func (d *Desktops) input(w http.ResponseWriter, r *http.Request) {
	if !d.Terminals.Origins.Own(r) {
		writeProblem(w, r, httpx.WithReason(http.StatusForbidden, "a desktop takes input only from a page on ScadBuddy's own origin", "foreign-origin"))
		return
	}
	v, gate := d.viewer(r)
	if gate != nil && v.principal == "" {
		writeProblem(w, r, gate)
		return
	}
	// Origins.Own, above, is stricter than Accept's own check.
	b, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer b.CloseNow()
	b.SetReadLimit(desktopEventMax)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	ended := func(reason string) {
		_ = writeFrame(context.WithoutCancel(ctx), b, stateFrame{Type: "state", State: "ended", Reason: reason})
		_ = b.Close(websocket.StatusNormalClosure, reason)
	}
	if gate != nil {
		ended(reasonOf(ctx, gate))
		return
	}
	s, err := d.dialInput(ctx, v.pod, v.principal, v.id)
	if err != nil {
		ended(reasonOf(ctx, err))
		return
	}
	defer s.CloseNow()
	over := make(chan string, 3)
	pass := func(from, to *websocket.Conn) {
		for {
			kind, data, err := from.Read(ctx)
			if err != nil || writeMessage(ctx, to, kind, data) != nil {
				// The desktop's own end was its last message.
				over <- ""
				return
			}
		}
	}
	go pass(b, s)
	go pass(s, b)
	go func() { over <- d.watch(ctx, v) }()
	if reason := <-over; reason != "" {
		ended(reason)
		return
	}
	_ = b.Close(websocket.StatusNormalClosure, "")
}
