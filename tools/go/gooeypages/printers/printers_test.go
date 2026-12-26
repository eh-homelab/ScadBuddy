package printers

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/WonderForgeLabs/gooey/serve"
)

// answer is what the API gives, cut to what the page reads and one field it
// does not.
const answer = `{"printers": [
  {"id": "p1", "path": "bambuddy", "name": "Left", "activity": "paused", "job_name": "Bracket", "progress": 32.4,
   "layer": 9, "total_layers": 90, "remaining_minutes": 81, "awaiting_plate_clear": false, "error": null, "hms": [
     {"code": "0C008042", "description": "Spaghetti detected: check the print.", "listed": true, "table": true, "severity_label": "serious", "module": null},
     {"code": "0700220000020025", "description": null, "listed": false, "table": true, "severity_label": "serious", "module": "AMS"}]},
  {"id": "p2", "name": "Right", "activity": "finished", "job_name": "Nova", "progress": 100, "awaiting_plate_clear": true, "error": null, "hms": []},
  {"id": "p3", "name": "Back", "activity": "idle", "job_name": null, "progress": null, "layer": null, "awaiting_plate_clear": null, "error": null}
]}`

// host answers what the test sets, and counts.
type host struct {
	mu     sync.Mutex // guards hidden and reads
	status int
	body   string
	err    error
	hidden bool
	reads  []time.Time
	opened string
	news   chan struct{}
	shown  chan struct{}
}

func (h *host) page() *Page {
	h.news, h.shown = make(chan struct{}, 1), make(chan struct{}, 1)
	return New(hostOf(h))
}

func hostOf(h *host) Host {
	return Host{
		Get: func(_ context.Context, path string) (int, []byte, error) {
			if path != Path {
				return 404, nil, nil
			}
			h.mu.Lock()
			h.reads = append(h.reads, time.Now())
			h.mu.Unlock()
			return h.status, []byte(h.body), h.err
		},
		News: h.news, Shown: h.shown,
		Hidden: func() bool {
			h.mu.Lock()
			defer h.mu.Unlock()
			return h.hidden
		},
		Open:  func(id string) { h.opened = id },
		Clock: func(t time.Time) string { return t.UTC().Format("15:04") },
	}
}

// open opens the page for a client of the current role set, and gives what
// it shows after some values.
func open(t *testing.T, p *Page) (*serve.Session, func(map[string]any) string) {
	t.Helper()
	surface, config := p.Serve()
	s, err := serve.Open(surface, serve.Hello{Client: "test", RoleSetVersion: serve.RoleSetVersion}, config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s, func(values map[string]any) string {
		t.Helper()
		if _, err := s.SetValues(values); err != nil {
			t.Fatal(err)
		}
		tree, _ := s.Snapshot()
		b, err := json.Marshal(tree)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
}

func holds(t *testing.T, tree string, want ...string) {
	t.Helper()
	for _, w := range want {
		if !strings.Contains(tree, w) {
			t.Errorf("the page does not say %q:\n%s", w, tree)
		}
	}
}

func lacks(t *testing.T, tree string, not ...string) {
	t.Helper()
	for _, w := range not {
		if strings.Contains(tree, w) {
			t.Errorf("the page says %q:\n%s", w, tree)
		}
	}
}

func TestThePageShowsEachPrinter(t *testing.T) {
	p := (&host{status: 200, body: answer}).page()
	_, show := open(t, p)
	tree := show(p.read(t.Context()))
	holds(t, tree,
		"3 printers need a look.", "Read at ",
		"Left", "Paused", "Bracket", "Layer 9/90 · 1h 21m left",
		"Spaghetti detected: check the print. HMS 0C008042 (serious)", "Unknown code HMS 0700220000020025 (AMS, serious)",
		"Right", "Finished", "Clear the plate of Right before the next print.",
		"Back", "Idle", "could not tell whether the plate of Back is clear",
		"Open Left", "Open Right", "Open Back")
	lacks(t, tree, "Last seen", "Reading the printers")
	if n := strings.Count(tree, `"progress"`); n != 1 {
		t.Errorf("%d progress bars; only the job under way has one\n%s", n, tree)
	}
}

func TestAPrinterThatCannotBeReadKeepsItsLastCard(t *testing.T) {
	h := &host{status: 200, body: answer}
	p := h.page()
	_, show := open(t, p)
	show(p.read(t.Context()))
	h.body = `{"printers": [{"id": "p1", "name": "Left", "activity": "unknown", "error": "Bambuddy did not answer."},
	  {"id": "p3", "name": "Back", "activity": "idle", "awaiting_plate_clear": false}]}`
	tree := show(p.read(t.Context()))
	holds(t, tree, "Bracket", "Bambuddy did not answer.", "Last seen at ", "Right", unlisted)
	lacks(t, tree, "Unknown\"")

	h.body = `{"printers": [{"id": "p1", "name": "Left", "activity": "printing"}, {"id": "p3", "name": "Back", "activity": "idle"},
	  {"id": "p2", "name": "Right", "activity": "idle"}]}`
	tree = show(p.read(t.Context()))
	holds(t, tree, "One printer is printing, and nothing needs you.")
	lacks(t, tree, "Last seen")
}

func TestAFailedReadSaysSoAndKeepsWhatItShowed(t *testing.T) {
	for _, c := range []struct {
		name   string
		status int
		body   string
		err    error
		want   string
	}{
		{"no network", 0, "", errors.New("TypeError: Failed to fetch"), "The printers could not be read."},
		{"a login's redirect", 0, "", nil, "You are signed out."},
		{"signed out", 401, `{"detail": "Sign in."}`, nil, "You are signed out."},
		{"a problem", 503, `{"detail": "The API is starting."}`, nil, "The API is starting."},
		{"a proxy's page", 502, "<html>", nil, "The printers could not be read."},
		{"not JSON", 200, "<html>", nil, "The printers could not be read."},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := &host{status: c.status, body: c.body, err: c.err}
			p := h.page()
			_, show := open(t, p)
			holds(t, show(p.read(t.Context())), c.want, "Nothing to show yet.")

			h.status, h.body, h.err = 200, answer, nil
			tree := show(p.read(t.Context()))
			holds(t, tree, "Read at ")
			lacks(t, tree, c.want, "Last read at ")

			h.status, h.body, h.err = c.status, c.body, c.err
			holds(t, show(p.read(t.Context())), "Bracket", "Last seen at ", "Last read at ", c.want)
		})
	}
}

func TestNoPrinters(t *testing.T) {
	p := (&host{status: 200, body: `{"printers": []}`}).page()
	_, show := open(t, p)
	holds(t, show(p.read(t.Context())), "ScadBuddy knows no printer yet.")
}

// find is the id of the node named name.
func find(n *serve.Node, name string) string {
	if n.Name == name {
		return n.ID
	}
	for _, c := range n.Children {
		if id := find(c, name); id != "" {
			return id
		}
	}
	return ""
}

func TestTheButtons(t *testing.T) {
	h := &host{status: 200, body: answer}
	p := h.page()
	s, show := open(t, p)
	show(p.read(t.Context()))
	tree, _ := s.Snapshot()
	press := func(name string) {
		t.Helper()
		if _, err := s.Apply(serve.Act{SurfaceID: Surface, NodeID: find(tree, name), Invoke: "Click"}); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
	}
	press("Open Right")
	if h.opened != "p2" {
		t.Errorf("it opened %q", h.opened)
	}
	press("Read again")
	if len(p.again) != 1 {
		t.Error("nothing is read again")
	}
}

func TestWhenThePageReads(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		h := &host{status: 200, body: answer}
		p := h.page()
		ctx, cancel := context.WithCancel(t.Context())
		done := make(chan error)
		go func() { done <- p.Run(ctx, func(map[string]any) error { return nil }) }()
		start := time.Now()
		// after waits d, then checks when each read so far began.
		after := func(d time.Duration, what string, want ...time.Duration) {
			t.Helper()
			time.Sleep(d)
			synctest.Wait()
			h.mu.Lock()
			defer h.mu.Unlock()
			if len(h.reads) != len(want) {
				t.Fatalf("%s: %d reads, want %d", what, len(h.reads), len(want))
			}
			for i, w := range want {
				if got := h.reads[i].Sub(start); got != w {
					t.Errorf("%s: read %d began at %v, want %v", what, i, got, w)
				}
			}
		}
		after(0, "as it opens", 0)
		// News every 100 ms gives a read every Least, and no more.
		for range 10 {
			h.news <- struct{}{}
			time.Sleep(100 * time.Millisecond)
		}
		after(time.Second, "news", 0, 2*time.Second)
		after(13*time.Second, "a poll", 0, 2*time.Second, 15*time.Second)
		h.news <- struct{}{}
		synctest.Wait()
		signal(p.again)
		after(4*time.Second, "one read answers the person and the news that waits", 0, 2*time.Second, 15*time.Second, 15*time.Second)

		hide := func(hidden bool) {
			h.mu.Lock()
			h.hidden = hidden
			h.mu.Unlock()
			h.shown <- struct{}{} // the browser's event comes for both
		}
		hide(true) // news and the polls read nothing
		h.news <- struct{}{}
		after(40*time.Second, "hidden", 0, 2*time.Second, 15*time.Second, 15*time.Second)
		hide(false)
		after(0, "seen again", 0, 2*time.Second, 15*time.Second, 15*time.Second, 59*time.Second)
		cancel()
		if err := <-done; err != nil {
			t.Error(err)
		}
	})
}
