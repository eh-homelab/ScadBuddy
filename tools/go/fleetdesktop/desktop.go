// Package desktop opens remote desktops for ScadBuddy's Fleet (#11897): over RDP or VNC, at a host
// and a port. A desktop's picture is multipart/x-mixed-replace JPEG frames, which a browser shows
// in an <img>: a car's browser plays no <video> in Drive. Its keys, pointer and text come over a
// WebSocket.
//
// Each desktop is a process of its own, helper/deskview.c, which parses what the remote machine
// sends. This server only holds desktops together: it decides which addresses it dials (Policy),
// hands the helper the connected socket and the login, passes the newest frame to who watches, and
// ends a desktop nobody uses. scadbuddy-core is the caller it is built for: core checks the person
// and names them in PrincipalHeader. It takes them only from a client certificate of
// its own CA (ServerTLS, `tls_test.go`), which the deploy issues to core.
//
// A desktop's password is in this process's memory until the helper has it. It is in no log, no
// answer, no argument and no environment variable.
package desktop

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"time"
)

// Open is a desktop to open.
type Open struct {
	Owner       string
	Protocol    Protocol
	Host        string
	Port        int
	Username    string
	Domain      string
	Password    string
	Certificate string
	// Width and Height are the size an RDP desktop gets. A VNC desktop has its own.
	Width, Height int
	Quality       Quality
}

// Quality is how much of the connection the picture may use.
type Quality string

// The qualities.
const (
	Sharp    Quality = "sharp"
	Balanced Quality = "balanced"
	Light    Quality = "light"
)

type picture struct {
	jpeg, width int
	every       time.Duration
}

// pictures are each quality's JPEG quality, the most pixels wide, and the least time between two
// frames.
var pictures = map[Quality]picture{
	Sharp:    {85, 2560, 80 * time.Millisecond},
	Balanced: {65, 1600, 125 * time.Millisecond},
	Light:    {45, 1024, 250 * time.Millisecond},
}

// Limits bound the desktops of one server.
type Limits struct {
	// Desktops is the most at once, and PerOwner the most of one person.
	Desktops, PerOwner int
	// Opening is how long a desktop may take to open.
	Opening time.Duration
	// Idle ends a desktop that nobody watched or used for this long. It is long enough to open a
	// desktop on one device and go on with it on another.
	Idle time.Duration
	// Lifetime is the longest a desktop stays open.
	Lifetime time.Duration
	// Repeat sends the last frame again when nothing changed for this long, so that no proxy on
	// the way takes a still desktop for a dead connection.
	Repeat time.Duration
	// Write is how long one frame's write to a viewer may take.
	Write time.Duration
	// KeyPause is the pause after each few keys of a text: a program that gets a long text at full
	// speed can lose some of it.
	KeyPause time.Duration
}

// Defaults are the production limits.
var Defaults = Limits{Desktops: 8, PerOwner: 4, Opening: 40 * time.Second, Idle: 30 * time.Minute,
	Lifetime: 12 * time.Hour, Repeat: 20 * time.Second, Write: 15 * time.Second, KeyPause: 16 * time.Millisecond}

// Hub holds the open desktops.
type Hub struct {
	// Helper is the path of deskview.
	Helper   string
	Policy   Policy
	Resolver Resolver
	Limits   Limits
	Log      *slog.Logger

	mu       sync.Mutex
	desktops map[string]*Desktop
	// opening counts the desktops that are not in desktops yet, by owner.
	opening map[string]int
	closed  bool
	all     sync.WaitGroup
}

// Desktop is one open desktop.
type Desktop struct {
	ID          string
	Owner       string
	Protocol    Protocol
	Host        string
	Port        int
	Certificate string
	Opened      time.Time

	hub    *Hub
	cmd    *exec.Cmd
	stdin  io.WriteCloser
	send   sync.Mutex // one message at a time to stdin
	input  chan func()
	ctx    context.Context
	cancel context.CancelCauseFunc
	done   chan struct{} // the helper has ended

	mu            sync.Mutex
	width, height int
	quality       Quality
	frame         []byte
	seq           uint64
	changed       chan struct{} // closed at each change of what is above, and at the end
	viewers       int
	used          time.Time
	ended         Reason

	// The input goroutine's alone: the keys, and where the pointer was last and what it held.
	keys    *keyboard
	x, y    int
	buttons byte
}

// ended is the cause a desktop's context is cancelled with.
type ended Reason

func (e ended) Error() string { return string(e) }

// Open opens a desktop and waits until its picture is there. A desktop that does not open is a
// *Refusal.
func (h *Hub) Open(ctx context.Context, o Open) (*Desktop, error) {
	if err := h.reserve(o.Owner); err != nil {
		return nil, err
	}
	reserved := true
	defer func() {
		if reserved {
			h.mu.Lock()
			h.unreserve(o.Owner)
			h.mu.Unlock()
		}
	}()
	ctx, cancel := context.WithTimeout(ctx, h.Limits.Opening)
	defer cancel()
	d, err := h.start(ctx, o)
	if err != nil {
		return nil, err
	}
	h.mu.Lock()
	h.unreserve(o.Owner)
	reserved = false
	closing := h.closed
	if !closing {
		h.desktops[d.ID] = d
		// Under the lock: Close waits for all once it has set closed.
		h.all.Go(d.serve)
	}
	h.mu.Unlock()
	if closing {
		d.end(ReasonRestarting)
		return nil, refuse(ReasonRestarting)
	}
	h.Log.Info("desktop: opened", "desktop", d.short(), "protocol", string(d.Protocol))
	return d, nil
}

func (h *Hub) reserve(owner string) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return refuse(ReasonRestarting)
	}
	if h.desktops == nil {
		h.desktops, h.opening = map[string]*Desktop{}, map[string]int{}
	}
	mine, all := h.opening[owner], len(h.desktops)
	for _, n := range h.opening {
		all += n
	}
	for _, d := range h.desktops {
		if d.Owner == owner {
			mine++
		}
	}
	if all >= h.Limits.Desktops || mine >= h.Limits.PerOwner {
		return refuse(ReasonBusy)
	}
	h.opening[owner]++
	h.all.Add(1) // until unreserve, so that Close, which has not begun, waits for what start runs
	return nil
}

func (h *Hub) unreserve(owner string) {
	h.all.Done()
	if h.opening[owner]--; h.opening[owner] <= 0 {
		delete(h.opening, owner)
	}
}

// start dials, runs the helper on the socket and reads until it says that the desktop is open.
func (h *Hub) start(ctx context.Context, o Open) (*Desktop, error) {
	conn, err := dial(ctx, h.Resolver, h.Policy, o.Host, o.Port)
	if err != nil {
		return nil, err
	}
	socket, err := conn.File()
	_ = conn.Close() // socket is a copy of it
	if err != nil {
		return nil, err
	}
	defer socket.Close()
	id := make([]byte, 16)
	_, _ = rand.Read(id) // it never fails (crypto/rand)
	life, cancel := context.WithCancelCause(context.Background())
	d := &Desktop{ID: hex.EncodeToString(id), Owner: o.Owner, Protocol: o.Protocol, Host: o.Host, Port: o.Port,
		Opened: time.Now(), hub: h, ctx: life, cancel: cancel, done: make(chan struct{}), input: make(chan func(), 256),
		quality: o.Quality, changed: make(chan struct{}), used: time.Now()}
	d.cmd = exec.CommandContext(life, h.Helper)
	// FreeRDP makes the paths of its files from HOME, and reads and writes none here.
	d.cmd.Env = []string{"HOME=/nonexistent", "LANG=C.UTF-8", "PATH=/usr/bin:/bin", "WLOG_LEVEL=OFF"}
	d.cmd.ExtraFiles = []*os.File{socket}
	said := &tail{limit: 2048}
	d.cmd.Stderr = said
	d.cmd.WaitDelay = 5 * time.Second
	if d.stdin, err = d.cmd.StdinPipe(); err != nil {
		cancel(nil)
		return nil, err
	}
	stdout, err := d.cmd.StdoutPipe()
	if err != nil {
		cancel(nil)
		return nil, err
	}
	if err := d.cmd.Start(); err != nil {
		cancel(nil)
		return nil, err
	}
	opened := make(chan error, 1)
	h.all.Go(func() {
		reason := d.read(stdout, opened)
		d.finish(reason)
		cancel(ended(reason))
		_ = d.stdin.Close()
		err := d.cmd.Wait()
		close(d.done)
		if text := said.String(); text != "" {
			// The helper's own words: it never writes a login or a key there.
			h.Log.Info("desktop: the client ended", "desktop", d.short(), "reason", string(reason), "said", text)
		} else if err != nil && reason == ReasonFailed {
			h.Log.Warn("desktop: the client failed", "desktop", d.short(), "error", err.Error())
		}
	})
	if err := d.tell(toConfig, configBody(o)); err != nil {
		h.Log.Warn("desktop: the client took no configuration", "error", err.Error())
	}
	select {
	case err := <-opened:
		if err != nil {
			<-d.done
			return nil, err
		}
		return d, nil
	case <-ctx.Done():
		cancel(ended(ReasonNoAnswer))
		<-d.done
		return nil, refuse(ReasonNoAnswer)
	}
}

// read reads the helper's messages until it ends, and answers why it did. opened gets nil when
// the desktop is open, or why it is not.
func (d *Desktop) read(r io.Reader, opened chan<- error) Reason {
	open := false
	certificate := ""
	over := func(reason Reason) Reason {
		// A desktop this server ends has its own reason.
		if own, is := context.Cause(d.ctx).(ended); is {
			reason = Reason(own)
		}
		if !open {
			opened <- &Refusal{Reason: reason, Certificate: certificate}
		}
		return reason
	}
	for {
		kind, body, err := readMessage(r)
		if err != nil {
			return over(ReasonFailed)
		}
		switch {
		case kind == fromOpen && !open && len(body) >= 5:
			d.width, d.height = int(binary.BigEndian.Uint16(body)), int(binary.BigEndian.Uint16(body[2:]))
			d.keys = newKeyboard(d.Protocol, body[4] == 1)
			d.Certificate = string(body[5:])
			open = true
			opened <- nil
		case kind == fromFrame && open && len(body) > 4:
			d.publish(int(binary.BigEndian.Uint16(body)), int(binary.BigEndian.Uint16(body[2:])), body[4:])
		case kind == fromCertificate:
			certificate = string(body)
		case kind == fromEnd && fromHelper[Reason(body)]:
			return over(Reason(body))
		default:
			d.hub.Log.Warn("desktop: a broken message from the client", "desktop", d.short())
			return over(ReasonFailed)
		}
	}
}

// short is enough of the id to find a desktop's log lines, and not the id, which opens it.
func (d *Desktop) short() string { return d.ID[:8] }

func (d *Desktop) tell(kind byte, body []byte) error {
	d.send.Lock()
	defer d.send.Unlock()
	return writeMessage(d.stdin, kind, body)
}

func (d *Desktop) publish(width, height int, frame []byte) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.width, d.height, d.frame, d.seq = width, height, frame, d.seq+1
	d.wake()
}

// wake tells who waits on changed. d.mu is held.
func (d *Desktop) wake() {
	close(d.changed)
	d.changed = make(chan struct{})
}

func (d *Desktop) finish(reason Reason) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.ended = reason
	d.frame = nil
	d.wake()
}

// end ends the desktop, and waits for its process.
func (d *Desktop) end(reason Reason) {
	d.cancel(ended(reason))
	<-d.done
}

// serve runs an open desktop: its frames, its input and its end.
func (d *Desktop) serve() {
	defer func() {
		<-d.done
		h := d.hub
		h.mu.Lock()
		delete(h.desktops, d.ID)
		h.mu.Unlock()
		h.Log.Info("desktop: closed", "desktop", d.short(), "after", time.Since(d.Opened).Round(time.Second).String())
	}()
	var wg sync.WaitGroup
	wg.Go(d.frames)
	wg.Go(func() {
		for {
			select {
			case do := <-d.input:
				do()
			case <-d.ctx.Done():
				return
			}
		}
	})
	check := time.NewTicker(max(min(d.hub.Limits.Idle/10, 15*time.Second), 10*time.Millisecond))
	defer check.Stop()
	for d.ctx.Err() == nil {
		select {
		case now := <-check.C:
			d.mu.Lock()
			idle := d.viewers == 0 && now.Sub(d.used) > d.hub.Limits.Idle
			d.mu.Unlock()
			if idle {
				d.cancel(ended(ReasonIdle))
			} else if now.Sub(d.Opened) > d.hub.Limits.Lifetime {
				d.cancel(ended(ReasonTooLong))
			}
		case <-d.ctx.Done():
		}
	}
	wg.Wait()
}

// frames asks the helper for one frame at a time, while somebody watches: the next one once the
// last one came and its time has passed. So the newest picture is always the one sent, and a
// desktop that does not change costs nothing.
func (d *Desktop) frames() {
	watched := true // the helper starts so
	for {
		d.mu.Lock()
		viewers, seq, changed, p := d.viewers, d.seq, d.changed, pictures[d.quality]
		d.mu.Unlock()
		if d.ctx.Err() != nil {
			return
		}
		if on := viewers > 0; on != watched {
			watched = on
			b := byte(0)
			if on {
				b = 1
			}
			if d.tell(toVisible, []byte{b}) != nil {
				return
			}
		}
		if watched {
			if d.tell(toFrame, binary.BigEndian.AppendUint16([]byte{byte(p.jpeg)}, uint16(p.width))) != nil {
				return
			}
			asked := time.Now()
			// Until the frame comes, or nobody watches any more.
			for {
				select {
				case <-changed:
				case <-d.ctx.Done():
					return
				}
				d.mu.Lock()
				over := d.seq != seq || d.viewers == 0
				changed = d.changed
				d.mu.Unlock()
				if over {
					break
				}
			}
			select {
			case <-time.After(time.Until(asked.Add(p.every))):
			case <-d.ctx.Done():
				return
			}
			continue
		}
		select {
		case <-changed:
		case <-d.ctx.Done():
			return
		}
	}
}

// next is the newest frame when it is newer than seq, else a channel that is closed at the next
// change.
func (d *Desktop) next(seq uint64) (frame []byte, at uint64, changed <-chan struct{}, over Reason) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.ended == "" && d.seq > seq {
		return d.frame, d.seq, nil, ""
	}
	return nil, seq, d.changed, d.ended
}

// watch counts a viewer until the answer is called.
func (d *Desktop) watch() (leave func()) {
	count := func(n int) {
		d.mu.Lock()
		defer d.mu.Unlock()
		d.viewers += n
		d.used = time.Now()
		d.wake()
	}
	count(1)
	return sync.OnceFunc(func() { count(-1) })
}

// SetQuality changes the picture's quality for everyone who watches.
func (d *Desktop) SetQuality(q Quality) {
	d.mu.Lock()
	defer d.mu.Unlock()
	d.quality = q
}

// Info is what a person sees of a desktop.
type Info struct {
	ID          string    `json:"id"`
	Protocol    Protocol  `json:"protocol"`
	Host        string    `json:"host"`
	Port        int       `json:"port"`
	Width       int       `json:"width"`
	Height      int       `json:"height"`
	Quality     Quality   `json:"quality"`
	Certificate string    `json:"certificate"`
	Opened      time.Time `json:"opened_at"`
	Viewers     int       `json:"viewers"`
}

// Info is the desktop now.
func (d *Desktop) Info() Info {
	d.mu.Lock()
	defer d.mu.Unlock()
	return Info{ID: d.ID, Protocol: d.Protocol, Host: d.Host, Port: d.Port, Width: d.width, Height: d.height,
		Quality: d.quality, Certificate: d.Certificate, Opened: d.Opened.UTC(), Viewers: d.viewers}
}

// Find is owner's open desktop id, or nil.
func (h *Hub) Find(owner, id string) *Desktop {
	h.mu.Lock()
	defer h.mu.Unlock()
	if d := h.desktops[id]; d != nil && d.Owner == owner {
		return d
	}
	return nil
}

// List is owner's open desktops, the oldest first.
func (h *Hub) List(owner string) []Info {
	h.mu.Lock()
	var mine []*Desktop
	for _, d := range h.desktops {
		if d.Owner == owner {
			mine = append(mine, d)
		}
	}
	h.mu.Unlock()
	out := make([]Info, 0, len(mine))
	for _, d := range mine {
		out = append(out, d.Info())
	}
	slices.SortFunc(out, func(a, b Info) int {
		if c := a.Opened.Compare(b.Opened); c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	return out
}

// Count is how many desktops are open.
func (h *Hub) Count() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.desktops)
}

// Close ends every desktop and refuses new ones. It waits for their processes until ctx ends.
func (h *Hub) Close(ctx context.Context) error {
	h.mu.Lock()
	h.closed = true
	for _, d := range h.desktops {
		d.cancel(ended(ReasonRestarting))
	}
	h.mu.Unlock()
	done := make(chan struct{})
	go func() {
		h.all.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return errors.Join(errors.New("a desktop's client did not end"), ctx.Err())
	}
}

// tail keeps the last limit bytes written to it.
type tail struct {
	mu    sync.Mutex
	limit int
	buf   []byte
}

func (t *tail) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.buf = append(t.buf, p...)
	if over := len(t.buf) - t.limit; over > 0 {
		t.buf = append(t.buf[:0], t.buf[over:]...)
	}
	return len(p), nil
}

func (t *tail) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return strings.TrimSpace(string(t.buf))
}
